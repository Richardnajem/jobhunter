/*
 * Content script orchestrator.
 * - Scans the page for form fields and classifies them (CV / memory / question)
 * - Fills fields from the saved profile and the answer memory
 * - Learns answers the user types (and reuses them later)
 * - Answers open questions via the local LLM (through the background worker)
 * - Renders the floating widget and answers popup messages
 */
(function () {
  'use strict';

  // Clean up stale handlers from a previous IIFE run (e.g. after extension
  // reload + ensureContent re-injection).
  if (window.__jafPostMessageHandler) {
    window.removeEventListener('message', window.__jafPostMessageHandler);
    window.__jafPostMessageHandler = null;
  }
  if (window.__jafOnMessageHandler) {
    try { (typeof chrome !== 'undefined' ? chrome : browser).runtime.onMessage.removeListener(window.__jafOnMessageHandler); } catch (_) {}
    window.__jafOnMessageHandler = null;
  }

  if (window.__jafLoaded) {
    // Already running in this frame — just clean up any stale widget element
    // from a previous extension reload, then bail out.  Re-executing would
    // re-register onMessage listeners, causing duplicate / broken handling.
    try { const old = document.getElementById('jaf-root'); if (old) old.remove(); } catch (_) {}
    return;
  }
  window.__jafLoaded = true;

  const S = globalThis.SchemaLib;
  const D = globalThis.DetectorLib;
  const W = globalThis.WidgetLib;
  const St = globalThis.StorageLib;

  /* Promise that resolves once the first reloadData() in init() finishes.
   * Message handlers await this so they never operate on null settings. */
  let initReady = null;

  let settings = null;
  /* The saved profile as stored (all CVs). `profile` is the copy the fill
   * engine uses: its resume fields may be replaced by the CV variant that
   * matches the job on this page (lib/jobcontext.js chooseProfile). */
  let baseProfile = null;
  let profile = null;
  let jobInfo = null;
  let memory = [];
  let widget = null;
  let lastRenderSig = ''; // signature of the last widget render (skip identical re-renders)
  let fields = [];
  let radioGroups = [];
  let checkboxGroups = [];
  /* (labelKey|value) → when it was last saved. Used to ignore a duplicate
   * capture of the same answer, NOT to rate-limit learning across fields. */
  const recentSaves = new Map();
  const RECENT_SAVE_MS = 1500;
  let scanTimer = null;
  let lastAutoFillAt = 0; // cooldown for auto-fill so mutations don't retrigger it constantly

  /* ------------------------------ frame bridge ------------------------------ */
  /*
   * With all_frames:true every frame — including cross-origin iframes
   * (Workday, Greenhouse widgets…) — runs this script. Only the top frame
   * shows the widget and talks to the popup. Child frames report their
   * detected fields up and receive fill/learn/AI actions down over
   * postMessage, which works across origins.
   */
  const MSG = '__jafBridge';
  const isTopFrame = window.top === window;
  let framePath = isTopFrame ? '0' : null; // e.g. '0-1' = first child of the top frame
  let frameBound = isTopFrame;
  const frameWindows = {}; // direct child path -> WindowProxy
  const childRows = {};    // direct child path -> array of serialized rows (merged subtree)
  const aggregating = new Map(); // action id -> { expected, merged, timer, resolve }
  let actionSeq = 0;
  let lastBindAt = 0;
  let rowsTimer = null;

  // Stable ids for rows so the top frame can route Fill/Learn/AI back to the
  // exact field in the frame that owns it.
  const rowIds = typeof WeakMap !== 'undefined' ? new WeakMap() : null;
  let rowCounter = 0;
  function rowIdFor(el) {
    if (!rowIds || !el) return null;
    let id = rowIds.get(el);
    if (!id) {
      id = 'r' + (++rowCounter);
      rowIds.set(el, id);
    }
    return id;
  }

  function postTo(win, msg) {
    try {
      win.postMessage(msg, '*');
    } catch (e) {}
  }
  function postUp(msg) {
    try {
      window.parent.postMessage(msg, '*');
    } catch (e) {}
  }

  /* Assign paths to our direct children and remember their windows. */
  function bindChildren() {
    let n = 0;
    try {
      n = window.frames.length;
    } catch (e) {}
    const known = new Set(Object.keys(frameWindows));
    for (let i = 0; i < n; i++) {
      const win = window.frames[i];
      const path = framePath + '-' + i;
      const isNew = !frameWindows[path];
      frameWindows[path] = win;
      known.delete(path);
      // Only send bind to frames that haven't received it yet, to avoid
      // duplicate row reports from the same iframe.
      if (isNew) {
        postTo(win, { __jaf: MSG, type: 'bind', path });
      }
    }
    for (const stale of known) {
      delete frameWindows[stale];
      delete childRows[stale];
    }
    if (isTopFrame && widget) renderMerged();
  }

  function mergePayload(a, b) {
    for (const k of Object.keys(b || {})) {
      if (typeof b[k] === 'number') a[k] = (a[k] || 0) + b[k];
      else if (typeof b[k] === 'string' && !a[k]) a[k] = b[k];
    }
  }

  function deadlineForAction(action) {
    return action === 'ai-answer' || action === 'ai-one' ? 30000 : 5000;
  }

  function nextActionId() {
    return 'a' + (++actionSeq).toString(36) + Date.now().toString(36);
  }

  function startAggregate(id, expected, resolve, deadlineMs) {
    const agg = { expected, merged: {}, resolve, timer: null };
    agg.timer = setTimeout(() => {
      if (aggregating.has(id)) {
        aggregating.delete(id);
        resolve(agg.merged);
      }
    }, deadlineMs);
    aggregating.set(id, agg);
    return agg;
  }

  function onResult(id, payload) {
    const agg = aggregating.get(id);
    if (!agg) return; // stale result (timeout already fired)
    mergePayload(agg.merged, payload);
    agg.expected--;
    if (agg.expected <= 0) {
      clearTimeout(agg.timer);
      aggregating.delete(id);
      agg.resolve(agg.merged);
    }
  }

  function finishResult(id, payload) {
    if (isTopFrame) onResult(id, payload);
    else postUp({ __jaf: MSG, type: 'result', id, payload });
  }

  const postMessageHandler = (e) => {
    const m = e.data;
    if (!m || m.__jaf !== MSG) return;
    switch (m.type) {
      case 'bind':
        framePath = m.path;
        frameBound = true;
        postUp({ __jaf: MSG, type: 'hello', path: framePath });
        bindChildren();
        reportRowsUp();
        break;
      case 'hello':
        // A child announced itself; if it isn't bound yet (unknown path or
        // after extension reload), re-bind. Debounce to avoid bind storms
        // when many iframes all load at once.
        if (!m.path || !frameWindows[m.path]) {
          const now = Date.now();
          if (now - lastBindAt > 300) {
            lastBindAt = now;
            bindChildren();
          }
        }
        break;
      case 'rows': {
        if (!m.path || !frameWindows[m.path]) break; // only bound direct children
        childRows[m.path] = m.rows || [];
        if (isTopFrame) {
          renderMerged();
          reportBadge();
        } else {
          reportRowsUp();
        }
        break;
      }
      case 'action':
        handleAction(m);
        break;
      case 'result':
        if (aggregating.has(m.id)) onResult(m.id, m.payload || {});
        else if (!isTopFrame) postUp(m); // pass a targeted result up to the top
        break;
    }
  };
  window.addEventListener('message', postMessageHandler);
  window.__jafPostMessageHandler = postMessageHandler;

  /* Send an action to the whole subtree below this frame and collect results. */
  function broadcastAction(action, args, deadlineMs) {
    const childPaths = Object.keys(frameWindows);
    return new Promise((resolve) => {
      if (!childPaths.length) {
        resolve({});
        return;
      }
      const id = nextActionId();
      startAggregate(id, childPaths.length, resolve, deadlineMs || 5000);
      for (const p of childPaths) {
        postTo(frameWindows[p], { __jaf: MSG, type: 'action', id, targetPath: '*', action, args });
      }
    });
  }

  /* Send an action to one specific frame (by its tree path). */
  function sendActionToPath(path, action, args) {
    return new Promise((resolve) => {
      if (!path || path === framePath) {
        resolve({});
        return;
      }
      const childPath = Object.keys(frameWindows).find(
        (p) => path === p || path.startsWith(p + '-')
      );
      if (!childPath) {
        resolve({});
        return;
      }
      const id = nextActionId();
      startAggregate(id, 1, resolve, 6000);
      postTo(frameWindows[childPath], {
        __jaf: MSG, type: 'action', id, targetPath: path, action, args,
      });
    });
  }

  function handleAction(m) {
    const { id, targetPath, action, args } = m;
    if (targetPath === '*') {
      const childPaths = Object.keys(frameWindows);
      if (!childPaths.length) {
        runLocalAction(action, args).then((payload) => finishResult(id, payload));
        return;
      }
      if (!aggregating.has(id)) {
        // +1 for the local frame's own fill — it contributes to the merged
        // result just like a child, so it must be counted in the expected tally.
        // Previously, expected === childPaths.length and the local result was
        // merged outside onResult; if children resolved first the aggregate
        // fired before the local fill even finished, silently dropping it.
        startAggregate(id, childPaths.length + 1, (merged) => finishResult(id, merged), deadlineForAction(action));
      }
      runLocalAction(action, args).then((payload) => onResult(id, payload));
      for (const p of childPaths) postTo(frameWindows[p], m);
      return;
    }
    if (targetPath === framePath) {
      runLocalAction(action, args).then((payload) => finishResult(id, payload));
      return;
    }
    if (targetPath && targetPath.startsWith(framePath + '-')) {
      const childPath = Object.keys(frameWindows).find(
        (p) => targetPath === p || targetPath.startsWith(p + '-')
      );
      if (childPath) postTo(frameWindows[childPath], m);
      else finishResult(id, {});
      return;
    }
    // Not for this frame — ignore.
  }

  function findRow(rowId) {
    if (!rowId) return null;
    for (const f of fields) if (f.rowId === rowId) return f;
    for (const g of radioGroups) if (g.rowId === rowId) return g;
    for (const g of checkboxGroups) if (g.rowId === rowId) return g;
    return null;
  }

  function runLocalAction(action, args) {
    switch (action) {
      case 'fill-all':
        return fillAll(true).then((filled) => ({ filled }));
      case 'fill-one': {
        const row = findRow(args && args.rowId);
        return Promise.resolve({ filled: row ? fillOne(row) : 0 });
      }
      case 'ai-answer':
        return _answerQuestions().then((r) => ({ filled: r.filled, skipped: r.skipped }));
      case 'ai-one': {
        const row = findRow(args && args.rowId);
        if (!row) return Promise.resolve({ filled: 0 });
        return answerOne(row).then((n) => ({ filled: n }));
      }
      case 'learn-all':
        return learnLocalAll().then((n) => ({ learned: n }));
      case 'vision-apply':
        return applyVisionAnswers((args && args.answers) || [], (args && args.labels) || [])
          .then((filled) => ({ filled }));
      /* Learn the values the page already carries (see learnPrefilled). */
      case 'learn-prefilled': {
        (initReady || Promise.resolve()).then(() => {
          learnPrefilled().then((n) => sendResponse({ learned: n }));
        });
        return true; // async
      }
      case 'learn-one': {
        const row = findRow(args && args.rowId);
        if (!row) return Promise.resolve({ learned: 0 });
        return learnField(row).then((n) => ({ learned: n }));
      }
      case 'teach-one': {
        const row = findRow(args && args.rowId);
        if (!row) return Promise.resolve({ filled: 0 });
        return teachField(row, args && args.value).then((n) => ({ filled: n }));
      }
      default:
        return Promise.resolve({});
    }
  }

  /* Rows (including from child frames) merged for display/counts. */
  function mergedRows() {
    const out = [];
    for (const f of fields) out.push(f);
    for (const g of radioGroups) out.push(g);
    for (const g of checkboxGroups) out.push(g);
    for (const p of Object.keys(childRows)) out.push(...childRows[p]);
    /* The page's own search/filter boxes are not questions in this form: they
     * can never be filled, and they made the popup count fields that are not
     * there (LinkedIn's top-bar search showed as two extra "Search" rows). */
    return out.filter((r) => r.kind !== 'search');
  }

  /* DOM refs can't cross postMessage — send plain metadata instead. */
  function serializeRow(r) {
    return {
      kind: r.kind,
      label: r.label,
      labelKey: r.labelKey,
      profileKey: r.profileKey,
      profileValue: r.profileValue,
      memoryValue: r.memoryValue,
      autocomplete: r.autocomplete,
      sensitive: r.sensitive,
      rowId: r.rowId,
      framePath: r.framePath,
      isRadio: !!r.radios,
      isCheckbox: !!r.boxes,
    };
  }

  function reportRowsUp() {
    if (!frameBound) return;
    const rows = mergedRows().map(serializeRow);
    postUp({ __jaf: MSG, type: 'rows', path: framePath, rows });
  }

  function scheduleRowsUp() {
    clearTimeout(rowsTimer);
    rowsTimer = setTimeout(reportRowsUp, 250);
  }

  function renderMerged() {
    if (!isTopFrame) return;
    // Site blocked (popup/widget "Don't run on this site"), or a page that is not
    // a job page → never render, even if stale child-frame rows are cached.
    if (settings && isBlockedSite()) return;
    if (!activeHere()) return;
    const rows = mergedRows();
    // Skip identical re-renders — busy SPA pages mutate constantly, and
    // rebuilding the field list on every mutation makes the widget flicker
    // and churn through renders far too often. Compare a cheap row signature.
    const sig = rows.map((r) => `${r.kind}|${r.label || r.labelKey || ''}|${r.rowId || ''}`).join('\u0001');
    if (widget && sig === lastRenderSig) {
      reportBadge();
      return;
    }
    lastRenderSig = sig;
    if (rows.length && !widget) widget = createWidget();
    if (widget) {
      widget.setRows(rows);
      reportBadge();
    }
  }

  /* ------------------------------ data ------------------------------ */

  /* ---- Persistent logging ---- */
  /* Writes a log entry to the DevTools console AND persists it to storage
   * so Settings → Logs tab can display it without requiring DevTools.
   * Delegates to the shared JafLog (lib/jaflog.js) which also rate-limits
   * duplicate messages so a noisy page can't flood the ring buffer. */
  function jafLog(level, msg) {
    if (globalThis.JafLog) {
      JafLog.raw(level, msg);
    } else if (level === 'error') console.error('[JAF]', msg);
    /* A skip explains why nothing was done ("already filled") — debug, never
     * warn: the browser lists warnings in its extension Errors panel. */
    else if (level === 'skip') console.debug('[JAF]', msg);
    else console.info('[JAF]', msg);
  }

  /*
   * Read the posting on this page and pick the CV that belongs to it.
   *
   * Recognition is keyword-based (lib/jobcontext.js): a known board, JSON-LD
   * JobPosting, or the page's own wording ("Job description", "Apply now",
   * "Requirements"…). The chosen CV replaces this page's resume text/file, so
   * the same fill engine, AI answers and upload control all use it.
   */
  function refreshJobContext() {
    if (!baseProfile) return;
    try {
      jobInfo = globalThis.JobContextLib
        ? globalThis.JobContextLib.extractJobFromDocument(document, location.href)
        : null;
    } catch (err) {
      jobInfo = null;
      jafLog('skip', 'Job context: could not read this page — ' + (err && err.message ? err.message : String(err)));
    }
    let chosen = { profile: baseProfile, cv: null, reason: 'the main resume' };
    try {
      if (globalThis.JobContextLib) chosen = globalThis.JobContextLib.chooseProfile(baseProfile, jobInfo);
    } catch (_) {}
    profile = chosen.profile;
    if (jobInfo && jobInfo.isJob) {
      const cvName = chosen.cv ? chosen.cv.name : 'main resume';
      jafLog('info', `Job recognised: "${jobInfo.title || 'untitled'}"${jobInfo.company ? ' at ' + jobInfo.company : ''} ` +
        `[${(jobInfo.signals || []).slice(0, 3).join(', ')}] — CV: ${cvName} (${chosen.reason})`);
    }
  }

  /*
   * A posting can carry its own word-only CV copy (Settings → Resume → Tailor
   * CV words). It replaces the TEXT used for "paste your resume" boxes and the
   * AI, on that one posting — the saved CV and the attached file never change,
   * so the design of the CV that goes out is exactly the one the user made.
   */
  let tailoredCache = { url: '', text: '' };

  async function applyTailoredResume() {
    try {
      const url = location.href;
      if (tailoredCache.url !== url) {
        tailoredCache = { url, text: '' };
        const api = globalThis.extApi || globalThis.chrome;
        if (api && api.runtime && api.runtime.sendMessage) {
          const res = await api.runtime.sendMessage({ type: 'job.tailored', url });
          tailoredCache.text = res && res.resumeText ? String(res.resumeText) : '';
        }
      }
      if (!tailoredCache.text || !profile) return false;
      profile = Object.assign({}, profile, { resumeText: tailoredCache.text });
      tailorNote = 'saved words';
      jafLog('info', `Tailored CV words for this posting are loaded (${tailoredCache.text.length} chars) — the attached CV file is unchanged`);
      return true;
    } catch (_) {
      return false;
    }
  }

  /* What the CV text on this page is, for the popup: '' · 'saved words' ·
   * 'words tailored'. Reset on every reload so it always describes this page. */
  let tailorNote = '';

  /*
   * Tailor the CV words for the posting on this page, automatically.
   *
   * Every posting is read as it opens (refreshJobContext), the best CV is
   * chosen for it (JobContextLib.chooseProfile), and this pass then puts the
   * posting's own vocabulary at the top of that CV's TEXT — using only words
   * the CV already contains. Nothing is invented: no skill, tool, employer or
   * date appears that the user did not write. The CV file and its design are
   * never touched (lib/tailor.js autoTailor returns plain text with one line).
   *
   * A word copy saved for this one posting wins; then nothing is rewritten.
   */
  function applyAutoTailor() {
    try {
      if (!settings || !settings.autofill || settings.autofill.autoTailor === false) return;
      if (!profile || !jobInfo || !jobInfo.isJob) return;
      if (!globalThis.TailorLib || typeof globalThis.TailorLib.autoTailor !== 'function') return;
      const jobText = [jobInfo.title, jobInfo.company, jobInfo.description, (jobInfo.keywords || []).join(' ')]
        .filter(Boolean).join('\n');
      const res = globalThis.TailorLib.autoTailor(profile.resumeText, jobText);
      if (!res.added.length) {
        jafLog('skip', `Auto-tailor: left the CV words as they are — ${res.reason}`);
        return;
      }
      profile = Object.assign({}, profile, { resumeText: res.text });
      tailorNote = 'words tailored';
      jafLog('info', `Auto-tailored CV words for "${jobInfo.title || 'this posting'}": ` +
        `${res.added.length} word(s) the posting uses are now at the top (${res.added.slice(0, 6).join(', ')}) — ` +
        'every one of them was already in the CV, and the attached CV file is unchanged');
    } catch (_) {}
  }

  async function reloadData() {
    settings = await St.getSettings();
    baseProfile = await St.getProfile();
    tailorNote = '';
    refreshJobContext();
    const usedSavedWords = await applyTailoredResume();
    if (!usedSavedWords) applyAutoTailor();
    memory = await St.getMemory();
    if (widget) widget.setLearn(settings.autofill.learn);

    const basicKeys = Object.keys((profile && profile.basics) || {});
    const filledKeys = basicKeys.filter((k) => String((profile.basics || {})[k] || '').trim());
    const profileStatus = `profile: ${filledKeys.length}/${basicKeys.length} fields filled (${filledKeys.join(', ') || 'NONE — go to Settings → My CV!'}) | memory: ${memory.length} | enabled: ${!!(settings.autofill && settings.autofill.enabled)}`;
    jafLog('info', 'reloadData — ' + profileStatus);

    if (filledKeys.length === 0) {
      jafLog('skip', '⚠ Profile is EMPTY — fill in your details at Settings → My CV to enable autofill');
    }
  }

  function isBlockedSite() {
    const host = location.hostname || '';
    return globalThis.jafBlockedHostMatch
      ? globalThis.jafBlockedHostMatch(host, settings.blockedSites)
      : (settings.blockedSites || []).some((b) => String(b).trim().toLowerCase() === String(host).toLowerCase());
  }

  /*
   * "Never run on these sites" has to mean never.
   *
   * scan() and autopilot already honoured it, but every action that reaches the
   * content script directly (the popup's Fill button, on-load autofill, the AI
   * passes, learning) skipped the check and ran on a blocked page anyway. This
   * is the single gate they all consult now.
   */
  /*
   * Is this page a job-RESULTS list (LinkedIn's jobs search, Indeed's results)?
   *
   * A results list is a queue of postings to read, never a form. The filter panel
   * is full of real controls — "Easy Apply", "Date posted", "Experience level",
   * sort order — and an on-load fill used to tick and change them, which quietly
   * replaces the search the user picked. Nothing here is a question about the
   * user, so nothing is filled, answered or learned on one.
   */
  function isResultsListPage() {
    try {
      const JB = globalThis.JobBoards;
      if (JB && typeof JB.isSearchResults === 'function') return !!JB.isSearchResults(location.href);
    } catch (_) {}
    return false;
  }

  /*
   * Is this page a place JobHunter should act on at all?
   *
   * "Never run on these sites" stopped automatic work on a blocked host, but the
   * extension still watched every page that had an input on it — a news comment
   * box, a webmail subject line, a shop's checkout — and filled it. This gate
   * restricts the AUTOMATIC work (scan, widget, on-load fill, on-load AI,
   * learning) to:
   *
   *   - a known job board on a posting, application or results address
   *     (LinkedIn, Indeed, Bayt, Greenhouse, Workday… — lib/jobboards.js),
   *   - any page that publishes a JobPosting or reads like one ("Job
   *     description", "Responsibilities", "Apply now"… — lib/jobcontext.js),
   *     so an unknown employer careers page still works, and
   *   - a job-results list, which is read and never filled.
   *
   * The user's own press (popup Fill / AI / Learn, the ⚡ toggle) still works on
   * any page that is not blocked — that is a request, not a guess. Setting
   * `autofill.jobPagesOnly` to false restores the old everywhere behaviour.
   */
  let jobPageCache = { url: '', value: null };
  let userAskedHere = false;
  /** Signature of the last scanned field set, so a new form step is noticed. */
  let lastFieldSig = '';

  function jobPageHere() {
    const url = location.href;
    if (jobPageCache.url === url && jobPageCache.value) return jobPageCache.value;
    let job = false;
    let why = '';
    try {
      if (globalThis.JobBoards && globalThis.JobBoards.isSearchResults(url)) {
        job = true;
        why = 'a job-results list';
      }
    } catch (_) {}
    try {
      if (globalThis.JobContextLib && globalThis.JobContextLib.isJobPlaceUrl(url)) {
        job = true;
        if (!why) why = 'a job posting on a known board';
      }
    } catch (_) {}
    if (!job && globalThis.JobContextLib) {
      try {
        const info = globalThis.JobContextLib.extractJobFromDocument(document, url);
        if (info && info.isJob) {
          job = true;
          why = `a posting (${(info.signals || []).slice(0, 3).join(', ')})`;
        }
      } catch (_) {}
    }
    const value = { job, why };
    jobPageCache = { url, value };
    return value;
  }

  /* Automatic work happens only on a job page (or anywhere, when the user turned
   * the restriction off); an explicit request works anywhere it is not blocked. */
  function activeHere() {
    if (blockedHere()) return false;
    if (userAskedHere) return true;
    if (settings && settings.autofill && settings.autofill.jobPagesOnly === false) return true;
    return jobPageHere().job;
  }

  /* The reason automatic work stayed idle — shown in the log so "nothing
   * happened" is never a mystery. */
  function idleReason() {
    const blocked = blockedHere();
    if (blocked) return blocked.reason;
    const host = location.hostname || 'this page';
    return `${host} is not a job page — open a posting, an application form or a results list, ` +
      'or press Fill in the popup to use it here anyway';
  }

  function blockedHere() {
    if (isResultsListPage()) {
      const host = location.hostname || location.host || 'this page';
      return {
        blocked: true,
        host,
        reason: 'this is a job-results list — JobHunter reads it and opens postings from it; it never fills it or changes its sort/filters',
      };
    }
    if (!settings || !isBlockedSite()) return null;
    const host = location.hostname || location.host || 'this page';
    return { blocked: true, host, reason: `${host} is on the block list — allow it again from the popup` };
  }

  function isEnabled() {
    return !!(settings && settings.autofill && settings.autofill.enabled);
  }

  function hasCandidates() {
    if (document.querySelectorAll('input, textarea, select, [contenteditable="true"]').length > 0) return true;
    // Shadow DOM: widgets can render their whole form inside a shadow root.
    return D.collectRoots(document).some((r) =>
      r.querySelector('input:not([type=hidden]), textarea, select, [contenteditable="true"]')
    );
  }

  /* ------------------------------ scanning ------------------------------ */

  function scan() {
    if (!isEnabled() || !settings || isBlockedSite()) return;
    if (hasCandidates()) {
      const ctx = { profile, memory };
      fields = D.collectCandidates(document).map((el) => {
        const r = D.classify(el, ctx);
        r.rowId = rowIdFor(el);
        r.framePath = framePath;
        return r;
      });
      radioGroups = D.collectRadioGroups(document, ctx).map((g) => {
        g.rowId = rowIdFor(g.radios && g.radios[0]);
        g.framePath = framePath;
        return g;
      });
      checkboxGroups = D.collectCheckboxGroups(document, ctx).map((g) => {
        g.rowId = rowIdFor(g.boxes && g.boxes[0] && g.boxes[0].el);
        g.framePath = framePath;
        return g;
      });
    } else {
      fields = [];
      radioGroups = [];
      checkboxGroups = [];
    }
    bindChildren(); // pick up iframes that loaded after us
    lastFieldSig = fieldSig();
    if (isTopFrame) renderMerged();
    else scheduleRowsUp();
  }

  /* Identity of the form currently on screen: labels + field names. */
  function fieldSig() {
    const part = (r) => `${r.label || r.labelKey || ''}#${(r.el && (r.el.name || r.el.id)) || ''}`;
    return [...fields.map(part), ...radioGroups.map(part), ...checkboxGroups.map(part)].join('|');
  }

  function counts() {
    const list = isTopFrame ? mergedRows() : [...fields, ...radioGroups, ...checkboxGroups];
    let profileN = 0, memoryN = 0, questionN = 0, unknownN = 0;
    for (const r of list) {
      if (r.kind === 'profile' || r.kind === 'select-profile' || r.kind === 'radio-profile' || r.kind === 'checkbox-profile') profileN++;
      else if (r.kind === 'memory' || r.kind === 'radio-memory' || r.kind === 'checkbox-memory') memoryN++;
      else if (r.kind === 'question') questionN++;
      else if (S.isQuestionRow && S.isQuestionRow(r)) questionN++;
      else if (!r.sensitive && !/^(resume|consent|checkbox-consent|search)$/.test(r.kind)) unknownN++;
    }
    return {
      profile: profileN,
      memory: memoryN,
      questions: questionN,
      unknown: unknownN,
      total: list.length,
      llmConfigured: !!(settings.llm.enabled && settings.llm.endpoint && settings.llm.model),
      /* The popup shows whether this page is one the extension works on by
       * itself, and whether a site block applies. */
      jobPage: jobPageHere().job,
      restricted: !!(settings && settings.autofill && settings.autofill.jobPagesOnly !== false),
      siteBlocked: !!(settings && isBlockedSite()),
      /* Which CV is attached here, and whether its words were tailored for this
       * posting — the popup shows it, so the choice is never invisible. */
      cv: (profile && profile.activeCv && profile.activeCv.name) ? String(profile.activeCv.name) : '',
      tailored: tailorNote,
    };
  }

  /*
   * Field probe — a READ-ONLY report of what this page has and what the engine
   * would do with each field. Used by the desktop console's "is this page
   * fillable?" test.
   *
   * It writes nothing, clicks nothing and submits nothing: it runs the same
   * collector and the same value resolution as a real fill and reports the
   * outcome per field (including the reason a field is skipped). That makes
   * "the country dropdown does not fill" answerable without guessing — the row
   * says whether the control is a picker, how many options it currently has,
   * and whether a profile value matched.
   */
  function probeFields() {
    const ctx = { profile, memory };
    const rows = [];
    const common = (el) => ({
      tag: el && el.tagName ? el.tagName : '',
      type: el && el.type ? String(el.type).toLowerCase() : '',
      id: (el && el.id) || '',
      name: (el && el.name) || '',
      disabled: !!(el && el.disabled),
      readOnly: !!(el && el.readOnly),
    });

    let candidates = [];
    try { candidates = D.collectCandidates(document); } catch (_) { candidates = []; }
    for (const el of candidates) {
      let r = {};
      try { r = D.classify(el, ctx) || {}; } catch (_) { r = {}; }
      const options = (() => { try { return D.getAvailableOptions({ el }) || []; } catch (_) { return []; } })();
      let engineValue = r.profileValue || r.memoryValue || '';
      if (!engineValue && r.profileKey && D.resolveProfileValue) {
        try { engineValue = D.resolveProfileValue(r.profileKey, profile) || ''; } catch (_) {}
      }
      if (!engineValue) {
        try { engineValue = findProfileValueForOptions({ el, label: r.label }) || ''; } catch (_) {}
      }
      rows.push(Object.assign(common(el), {
        label: String(r.label || r.labelKey || '').slice(0, 140),
        kind: r.kind || 'unknown',
        value: String(el.value == null ? '' : el.value).slice(0, 80),
        engineValue: String(engineValue).slice(0, 80),
        options: options.slice(0, 12),
        optionCount: options.length,
        picker: !!(D.isPicker && D.isPicker(el)),
        date: !!(D.isDateField && D.isDateField(el)),
        lazy: !!(D.isLazyPicker && D.isLazyPicker(el)),
        sensitive: !!r.sensitive,
      }));
    }

    const groups = [
      ['radio', (() => { try { return D.collectRadioGroups(document, ctx) || []; } catch (_) { return []; } })()],
      ['checkbox', (() => { try { return D.collectCheckboxGroups(document, ctx) || []; } catch (_) { return []; } })()],
    ];
    for (const [kind, list] of groups) {
      for (const g of list) {
        const options = (() => { try { return D.getAvailableOptions(g) || []; } catch (_) { return []; } })();
        rows.push({
          label: String(g.label || g.labelKey || '').slice(0, 140),
          kind: g.kind || kind,
          tag: kind === 'radio' ? 'INPUT' : 'INPUT',
          type: kind === 'radio' ? 'radio' : 'checkbox',
          id: '', name: '',
          value: '',
          engineValue: String(g.profileValue || g.memoryValue || '').slice(0, 80),
          options: options.slice(0, 12),
          optionCount: options.length,
          picker: false, date: false, lazy: false,
          sensitive: !!g.sensitive,
          disabled: false, readOnly: false,
        });
      }
    }

    return {
      ok: true,
      url: location.href,
      title: String(document.title || '').slice(0, 200),
      profileLoaded: !!profile,
      rows,
      counts: (() => { try { return counts(); } catch (_) { return null; } })(),
    };
  }

  function reportBadge() {
    const c = counts();
    const n = c.profile + c.memory + c.questions;
    extApi.runtime.sendMessage({ type: 'badge', count: n }).catch(() => {});
  }

  /* ------------------------------ filling ------------------------------ */

  /*
   * Elements *this page session* put a value into. "Overwrite" means "refresh
   * what I wrote" — never "replace what the user or the site already had".
   * Without this, turning overwrite on let the CV clobber a pre-filled answer
   * ("2 months" notice period became the profile's "1 month") and the real
   * answer was lost before it could ever be learned.
   */
  const filledByUs = new WeakSet();

  /*
   * Facts the CV does not contain must never be guessed — by the profile or by
   * the model. "What is your current salary" is not "expected salary": filling
   * 20,000 AED into it states a fact about the user that is not true. Leave it
   * blank and name it in the log instead.
   */
  const NEVER_GUESS_RE = /current\s+(salary|pay|ctc)|present\s+(salary|pay|ctc)|last\s+salary|previous\s+salary/i;

  /*
   * A refusal is not an answer, and neither is a repeated blob.
   *
   * The local model happily returns "I'm unable to provide an answer for X
   * without specific…" and page chrome ("Select product M-Audio…") as if they
   * were answers. Those were typed into real forms and saved into memory as if
   * the user had written them, so the junk came back on later applications.
   * Anything that smells like either is now treated as "no answer".
   */
  /* The one definition lives in lib/schema.js (junkAnswerReason), so the page,
   * the settings page and the storage layer all refuse the same values. */
  function junkAnswer(text) {
    const S = globalThis.SchemaLib;
    if (S && typeof S.junkAnswerReason === 'function') return S.junkAnswerReason(text);
    return String(text == null ? '' : text).trim() ? '' : 'empty';
  }

  function looksLikeJunkAnswer(text) {
    return junkAnswer(text) !== '';
  }

  /* The question side: a label of "asdfgh" or "test" is not a question. */
  function junkLabel(text) {
    const S = globalThis.SchemaLib;
    if (S && typeof S.junkLabelReason === 'function') return S.junkLabelReason(text);
    return '';
  }

  function shouldFill(el, overwrite) {
    if (!el || el.disabled) return false;
    // readOnly pickers AND readOnly masked date inputs (Oracle HCM) are
    // still fillable programmatically.
    if (el.readOnly && !(D.isPicker && D.isPicker(el)) && !(D.isDateField && D.isDateField(el))) return false;
    const cur = String(el.value || '').trim();
    if (!cur) return true;

    /* A placeholder is not an answer, so it never blocks a fill. This is checked
     * before the "real value" decision below, otherwise a selected "Please
     * Select" option (value "-1") would look like an answered field. */
    const ph = el.getAttribute && el.getAttribute('placeholder');
    if (ph && cur === String(ph).trim()) return true;
    if (el.tagName === 'SELECT' && D.isPlaceholderSelect(el)) return true;

    /* Any other non-empty value is a real answer: the user's, the site's, or a
     * copy of the profile. Only a value **we** wrote may be replaced, so
     * "overwrite" refreshes our own fills instead of clobbering their data — and
     * whatever was already there is learned instead (learnPrefilled). */
    return !!(overwrite && filledByUs.has(el));
  }

  /* Every non-empty value we can draw from to fill a form. */
  function profileValues() {
    const out = [];
    const b = (profile && profile.basics) || {};
    for (const k of Object.keys(b)) {
      const v = String(b[k] || '').trim();
      if (v) out.push(v);
    }
    if (profile && profile.resumeText) out.push(String(profile.resumeText).trim());
    return out;
  }

  /*
   * Some fields' labels don't match the CV dictionary at all, but their
   * options still contain one of our profile values — e.g. a "Location"
   * dropdown whose options include "United States" while the CV says "USA".
   * Returns the profile value that matches an option, or ''.
   *
   * Guard: generic Yes/No profile values are only used when the question
   * itself is about eligibility/authorization — otherwise every unrelated
   * Yes/No question ("Have you applied here before?") would be answered
   * with a random "Yes" from the CV.
   */
  function findProfileValueForOptions(elOrGroup) {
    const options = D.getAvailableOptions(elOrGroup);
    if (!options.length) return '';
    const labelEl = elOrGroup && (elOrGroup.el || (elOrGroup.radios && elOrGroup.radios[0]) || (elOrGroup.boxes && elOrGroup.boxes[0] && elOrGroup.boxes[0].el));
    const label = (elOrGroup && elOrGroup.label) || (labelEl ? D.getLabelFor(labelEl) : '');
    const eligibility = /authoriz|entitl|eligib|right to work|citizen|visa|sponsor|work permit|permanent resident|legally|clearance|based in|reside|live in|located in/i.test(label);
    const isLocationField = /location|country|city|state|residence|based in/i.test(label);

    // Yes/No groups: ask the boolean reasoner FIRST — it answers standard
    // application questions (authorization, sponsorship, experience years,
    // education, willingness…) from CV facts, without burning an AI call.
    // The reasoner only answers when it is confident; unknown → fall through.
    const isYesNoGroup = options.length <= 4 && options.every((o) => D.optionCanon(o) === 'yes' || D.optionCanon(o) === 'no');
    if (isYesNoGroup && label) {
      const bool = D.boolAnswerFor(label, profile);
      if (bool) return bool;
      // Not a recognized question family: fall back to a stored profile value
      // ONLY for eligibility/authorization questions (the old, conservative
      // behavior) so a random Yes/No from the CV never leaks elsewhere.
      if (eligibility) {
        for (const v of profileValues()) {
          const canon = D.optionCanon(v);
          if ((canon === 'yes' || canon === 'no') && options.some((o) => D.matchesOption(o, v))) return v;
        }
      }
      return '';
    }

    // Build candidate values list, prioritizing location facets if label is location-related
    const candidates = [];
    const b = (profile && profile.basics) || {};
    if (isLocationField) {
      /*
       * A "Country" list only holds countries and a "City" list only holds
       * cities, so the facet the label names is tried first. Offering "Dubai"
       * to a country list wasted the one candidate that could match, and the
       * fall-through then picked whatever else happened to look close.
       */
      const wantsCountry = /country|nationality|citizenship/i.test(label);
      const wantsCity = /city|town|emirate|state|region|province|residence/i.test(label);
      if (wantsCountry && b.country) candidates.push(b.country);
      if (wantsCity && b.city) candidates.push(b.city);
      if (b.location) candidates.push(b.location);
      if (b.city) candidates.push(b.city);
      if (b.country) candidates.push(b.country);
      if (b.address) candidates.push(b.address);
      if (b.city && b.country) candidates.push(`${b.city}, ${b.country}`);
      if (b.location && b.location.includes(',')) {
        b.location.split(',').forEach((part) => {
          const p = part.trim();
          if (p && !candidates.includes(p)) candidates.push(p);
        });
      }
    }
    // Append all other profile values
    for (const val of profileValues()) {
      if (!candidates.includes(val)) candidates.push(val);
    }

    for (const v of candidates) {
      const canon = D.optionCanon(v);
      const isBool = canon === 'yes' || canon === 'no';
      // Generic Yes/No answers must only fill eligibility/residency questions
      if (isBool && !eligibility) continue;
      for (const o of options) {
        if (D.matchesOption(o, v)) return v;
      }
    }
    return '';
  }

  function fillOne(row) {
    let filled = 0;
    if (row.radios) {
      let value = row.value || row.profileValue || row.memoryValue || '';
      const opts = D.getAvailableOptions(row);
      const isYesNo = opts.length && opts.length <= 4 && opts.every((o) => D.optionCanon(o) === 'yes' || D.optionCanon(o) === 'no');
      /*
       * A whole number is not an option. For "3+ years of experience?" the
       * profile resolves yearsExperience to "6", and handing that to the group
       * made it fall through to substring matching, which can tick the wrong
       * radio. A Yes/No group is answered by the boolean reasoner — it compares
       * the threshold against the real dated history — or not at all.
       */
      if (isYesNo && D.optionCanon(value) !== 'yes' && D.optionCanon(value) !== 'no') value = '';
      // Yes/No group with no deterministic value: ask the boolean reasoner
      // (answers authorization / sponsorship / experience / education …
      // questions from CV facts) before giving up.
      if (!value && isYesNo) value = D.boolAnswerFor(row.label || row.labelKey || '', profile) || '';
      if (value && D.fillRadioGroup(row, value)) {
        filled = 1;
        if (settings.autofill.highlight) row.radios.forEach((r) => D.highlight(r));
      }
    } else if (row.boxes) {
      if (row.kind === 'checkbox-consent') {
        /* "I agree to the terms/privacy policy" is the user's decision, always:
         * ticking it for them is the one thing this engine documents it will
         * never do (a legal statement is not a form field to guess). */
        jafLog('skip', `checkbox "${row.label}" SKIP: consent — left for you`);
        return 0;
      }
      let value = row.value || row.profileValue || row.memoryValue || '';
      // A number is not a checkbox option — same rule as the radio groups.
      if (row.boxes.length <= 2 && D.optionCanon(value) !== 'yes' && D.optionCanon(value) !== 'no') value = '';
      /*
       * A multi-answer tool/skill group ("Which of these have you used?"):
       * tick the options that are already on the CV. Only an option whose text
       * appears verbatim in the skills/certifications the user saved is ticked,
       * so nothing is claimed that the CV does not say.
       */
      if (!value && row.boxes.length > 2) {
        const pool = [profile.basics && profile.basics.skills, profile.basics && profile.basics.certifications]
          .filter(Boolean).join(', ');
        const normPool = ' ' + S.normalizeText(pool) + ' ';
        if (normPool.trim()) {
          const hits = row.boxes
            .map((b) => String(b.text || '').trim())
            .filter((t) => t && normPool.includes(' ' + S.normalizeText(t) + ' '));
          if (hits.length) value = hits.join(', ');
        }
      }
      // Single Yes/No checkbox ("Do you have 3 years of experience? ☐Yes ☐No"):
      // reasoner answers from CV facts.
      if (!value && row.boxes.length <= 2) {
        const boxTexts = row.boxes.map((b) => String(b.text || '')).filter(Boolean);
        const isYesNoBoxes = boxTexts.length && boxTexts.every((t) => {
          const c = D.optionCanon(t);
          return c === 'yes' || c === 'no';
        });
        if (isYesNoBoxes) value = D.boolAnswerFor(row.label || row.labelKey || '', profile) || '';
      }
      if (value && D.fillCheckboxGroup(row, value)) {
        filled = 1;
        if (settings.autofill.highlight) row.boxes.forEach((b) => D.highlight(b.el));
      }
    } else {
      const value = row.profileValue || row.memoryValue;
      if (value && shouldFill(row.el, settings.autofill.overwrite) && D.fillElement(row.el, value)) {
        filledByUs.add(row.el);
        filled = 1;
        if (settings.autofill.highlight) D.highlight(row.el);
      }
    }
    if (filled) {
      W.toast('Filled 1 field');
      scan();
    }
    return filled;
  }

  /*
   * silent=true is used by the on-load autofill so we don't toast "nothing
   * matched" on every page with a form. Manual fills (widget/popup) get
   * feedback either way.
   */
  /* Fill only this frame's fields. Callers decide on toasting. */
  async function fillLocal(silent, onlyEmpty) {
    if (!isEnabled()) {
      console.warn('[JAF] fillLocal: SKIP — extension is disabled');
      return 0;
    }
    if (!profile) {
      jafLog('skip', 'fillLocal: SKIP — profile is null (CV not set up in Settings → My CV)');
      return 0;
    }
    /* Pass 2 only catches fields that were still rendering in pass 1. If it
     * treated our own pass-1 fills as overwritable it cleared and re-typed
     * every box (slow, and half-typed values were visible while it ran). */
    const overwrite = onlyEmpty ? false : settings.autofill.overwrite;
    let filled = 0;
    const touched = [];

    /* Snapshot the rows: a page that reveals fields mid-fill ("+ Add experience")
     * triggers a rescan, and scan() replaces these arrays. Iterating the live
     * array stopped the loop early and left the rest of the form empty. */
    const fieldSnap = fields.slice();
    const radioSnap = radioGroups.slice();
    const checkboxSnap = checkboxGroups.slice();
    jafLog('info', `fillLocal — scanning ${fieldSnap.length} fields, ${radioSnap.length} radio groups, overwrite=${overwrite}`);

    for (const f of fieldSnap) {
      if (onlyEmpty && filledByUs.has(f.el)) continue; // already filled in pass 1 (a div combobox has no .value to test)
      const lbl = f.label || f.labelKey || '(no label)';
      /* The question text is not always in f.label (some widgets keep it in the
       * placeholder or in the aria-label), so test every place it could live
       * before deciding a field is safe to answer. */
      const lblAll = [lbl, f.labelKey, f.el && f.el.placeholder, f.el && f.el.getAttribute && f.el.getAttribute('aria-label')]
        .filter(Boolean).join(' ');
      if (f.sensitive) { jafLog('skip', `field "${lbl}" SKIP: sensitive`); continue; }
      if (NEVER_GUESS_RE.test(lblAll)) { jafLog('skip', `field "${lbl}" SKIP: not in your CV — answer this one yourself`); continue; }
      if (f.kind === 'resume') {
        if (D.fillResumeUpload) {
          try {
            const ok = await D.fillResumeUpload(f.el, profile);
            if (ok) {
              jafLog('ok', `field "${lbl}" OK: uploaded resume file`);
              filled++;
              touched.push(f.el);
            } else {
              jafLog('skip', `field "${lbl}" SKIP: could not upload resume file`);
            }
          } catch (err) {
            jafLog('error', `field "${lbl}" ERROR: resume upload failed: ${err && err.message ? err.message : String(err)}`);
          }
        }
        continue;
      }
      if (f.kind === 'consent') { jafLog('skip', `field "${lbl}" SKIP: consent checkbox`); continue; }
      /* The page's own search box / filter / sort control: filling it would
       * replace the query the user picked. Read-only by policy, like a results
       * list — see isResultsListPage/blockedHere. */
      if (f.kind === 'search') { jafLog('skip', `field "${lbl}" SKIP: site search/filter control`); continue; }

      let value = f.profileValue || f.memoryValue || '';
      if (!value && f.profileKey) {
        value = D.resolveProfileValue ? D.resolveProfileValue(f.profileKey, profile) : '';
      }
      if (!value && f.kind === 'question' && f.profileKey === 'resumeText') {
        value = (profile && profile.resumeText) || '';
      }
      if (!value) {
        value = findProfileValueForOptions({ el: f.el });
      }
      if (!value) {
        jafLog('skip', `field "${lbl}" (kind=${f.kind}) SKIP: no value in profile/memory`);
        continue;
      }
      /* A number question only takes a number: "No" typed into "How many years
       * of work experience…" was a wrong answer on a real LinkedIn form. */
      if (D.isNumberQuestion && D.isNumberQuestion(lblAll, f.el)) {
        const num = D.numericAnswer ? D.numericAnswer(value) : '';
        if (!num) {
          jafLog('skip', `field "${lbl}" SKIP: asks for a number, "${String(value).slice(0, 30)}" is not one`);
          continue;
        }
        value = num;
      }
      if (!shouldFill(f.el, overwrite)) {
        const cur = String(f.el && f.el.value || '').trim().slice(0, 40);
        jafLog('skip', `field "${lbl}" SKIP: already filled (current="${cur}", overwrite=${overwrite})`);
        continue;
      }
      /*
       * Await the fill. A native input is synchronous, but a combobox has to
       * open, wait for its options and then be read back — and a date field may
       * reject the first format. Using the sync call here reported "no matching
       * option" for menus that simply had not rendered yet, which is the exact
       * "my dropdowns never fill" complaint.
       */
      const apply = (val) => (D.fillElementAsync
        ? D.fillElementAsync(f.el, val, { human: !settings || !settings.autopilot || settings.autopilot.humanize !== false })
        : Promise.resolve(D.fillElement(f.el, val)));
      let applied = await apply(value);
      /*
       * The CV stores "Dubai, UAE"; the list offers "United Arab Emirates". The
       * first attempt uses the raw profile value, and if the control refused it
       * we ask the option matcher for a value that genuinely matches one of
       * THIS control's options and try that once. Nothing is guessed: the
       * second value is chosen from the field's own list.
       */
      if (!applied) {
        const alt = findProfileValueForOptions({ el: f.el, label: f.label });
        if (alt && alt !== value) {
          applied = await apply(alt);
          if (applied) value = alt;
        }
      }
      if (applied) {
        filledByUs.add(f.el);
        jafLog('ok', `field "${lbl}" OK: filled with "${String(value).slice(0, 50)}"`);
        filled++;
        touched.push(f.el);
      } else if (D.isLazyPicker && D.isLazyPicker(f.el)) {
        /* The page hasn't rendered the options yet (server-populated select).
         * Naming that is useful; calling it an error is not. */
        jafLog('skip', `field "${lbl}" SKIP: the list has no options yet — open it and pick "${String(value).slice(0, 40)}" by hand`);
      } else {
        jafLog('error', `field "${lbl}" ERROR: fillElement returned false for value "${String(value).slice(0, 50)}"`);
      }
    }
    for (const g of radioSnap) {
      if (onlyEmpty && (g.radios || []).some((r) => r.el && filledByUs.has(r.el))) continue;
      if (g.sensitive) { jafLog('skip', `radio "${g.label}" SKIP: sensitive`); continue; }
      let value = g.value;
      if (!value && g.profileKey) {
        value = D.resolveProfileValue ? D.resolveProfileValue(g.profileKey, profile) : '';
      }
      if (!value && g.kind === 'radio-other') {
        value = findProfileValueForOptions({ label: g.label, radios: g.radios });
      }
      // Still nothing? Ask the boolean reasoner — most remaining "other"
      // radio groups are Yes/No questions ("Do you have 3 years of
      // experience?") that the CV can answer deterministically.
      if (!value) {
        const opts = D.getAvailableOptions(g);
        const isYesNo = opts.length && opts.length <= 4 && opts.every((o) => D.optionCanon(o) === 'yes' || D.optionCanon(o) === 'no');
        if (isYesNo) value = D.boolAnswerFor(g.label || g.labelKey || '', profile) || '';
      }
      if (!value) { jafLog('skip', `radio "${g.label}" SKIP: no value`); continue; }
      const alreadyChecked = g.radios.some((r) => r.checked);
      if (alreadyChecked && !overwrite) { jafLog('skip', `radio "${g.label}" SKIP: already checked`); continue; }
      let ok = D.fillRadioGroup(g, value);
      if (!ok) {
        // The profile value isn't literal option text (e.g. location
        // "Abu Dhabi, UAE" for a Yes/No residency question). Try to match
        // an option from the full profile value list instead.
        const optValue = findProfileValueForOptions({ label: g.label, radios: g.radios });
        if (optValue) ok = D.fillRadioGroup(g, optValue);
      }
      if (ok) {
        const chosen = (g.radios || []).find((r) => r.checked);
        if (chosen) filledByUs.add(chosen);
        jafLog('ok', `radio "${g.label}" OK: selected "${value}"`);
        filled++;
        touched.push(...g.radios);
      } else {
        jafLog('error', `radio "${g.label}" ERROR: fillRadioGroup returned false for "${value}"`);
      }
    }
    for (const g of checkboxSnap) {
      if (onlyEmpty && (g.boxes || []).some((b) => b.el && filledByUs.has(b.el))) continue;
      if (g.sensitive) { jafLog('skip', `checkbox "${g.label}" SKIP: sensitive`); continue; }
      if (g.kind === 'checkbox-consent') {
        /* Never auto-tick an agreement / consent / terms box. The user ticks it;
         * the run reports it as left for them rather than faking agreement. */
        jafLog('skip', `checkbox "${g.label}" SKIP: consent — left for you`);
        continue;
      }
      let value = g.value;
      if (!value && g.profileKey) {
        value = D.resolveProfileValue ? D.resolveProfileValue(g.profileKey, profile) : '';
      }
      if (!value && (g.kind === 'checkbox-other' || g.kind === 'checkbox-consent')) {
        // Try to answer from profile values matching the box option texts.
        value = findProfileValueForOptions({ label: g.label, boxes: g.boxes.map((b) => ({ el: null, text: b.text })) });
      }
      /* Single Yes/No checkbox ("…experience? ☐Yes ☐No" or one Yes-only box):
       * let the boolean reasoner answer from CV facts. */
      if (!value && g.boxes.length <= 2) {
        const boxTexts = g.boxes.map((b) => String(b.text || '')).filter(Boolean);
        const isYesNoBoxes = boxTexts.length && boxTexts.every((t) => {
          const c = D.optionCanon(t);
          return c === 'yes' || c === 'no';
        });
        if (isYesNoBoxes) value = D.boolAnswerFor(g.label || g.labelKey || '', profile) || '';
      }
      if (!value) { jafLog('skip', `checkbox "${g.label}" SKIP: no value`); continue; }
      const already = g.boxes.some((b) => b.el.checked);
      const wantsOff = /^(false|no|n|uncheck|unchecked|skip|decline)$/i.test(String(value).trim());
      if (already && !overwrite && !wantsOff) { jafLog('skip', `checkbox "${g.label}" SKIP: already checked`); continue; }
      if (D.fillCheckboxGroup(g, value)) {
        for (const b of g.boxes || []) if (b.el && b.el.checked) filledByUs.add(b.el);
        jafLog('ok', `checkbox "${g.label}" OK: ${wantsOff ? 'unchecked' : 'checked'} (answer: "${String(value).slice(0, 40)}")`);
        filled++;
        touched.push(...g.boxes.map((b) => b.el));
      } else {
        jafLog('error', `checkbox "${g.label}" ERROR: fillCheckboxGroup returned false for "${value}"`);
      }
    }

    /* Learn what the page already had (the prefilled fields we deliberately left
     * alone). This runs after filling, so a value the site pre-filled in one box
     * cannot change what we fill in another box on the same page. */
    try { await learnPrefilled(); } catch (_) {}

    // Fallback: check if there is an unattached resume file input on the page (Greenhouse etc.)
    if (D.fillResumeUpload) {
      try {
        const resumeInput = document.querySelector('input[type="file"][id*="resume" i], input[type="file"][name*="resume" i], input[type="file"][data-qa*="resume" i], #resume_fieldset input[type="file"], [class*="resume" i] input[type="file"]') || pickBareResumeInput();
        if (resumeInput && (!resumeInput.files || resumeInput.files.length === 0)) {
          D.fillResumeUpload(resumeInput, profile).then((ok) => {
            if (ok) jafLog('ok', 'Fallback: attached resume file to page input');
          });
        }
      } catch (_) {}
    }

    jafLog(filled > 0 ? 'ok' : 'skip', `fillLocal — TOTAL: ${filled} fields filled`);
    if (settings.autofill.highlight) touched.forEach((t) => D.highlight(t));
    scan();
    return filled;
  }

  /*
   * silent=true is used by the on-load autofill so we don't toast "nothing
   * matched" on every page with a form. Manual fills (widget/popup) get
   * feedback either way. The top frame also fans out to every iframe and
   * aggregates the counts.
   */
  /*
   * Some ATSes ship a bare `<input type="file">` inside a dropzone with no
   * resume-ish id, name or class — Workable's is `input_files_input_J5ji…`.
   * The attribute selector above misses it, so a real application went out of
   * the door with no CV attached while the run reported success. Any empty
   * file input is the resume upload unless it is a picture/signature control.
   */
  function pickBareResumeInput() {
    for (const el of document.querySelectorAll('input[type="file"]')) {
      if (el.files && el.files.length) continue;
      const holder = el.closest('[class*="avatar" i], [class*="photo" i], [class*="logo" i], [class*="signature" i]');
      const signature = [el.id, el.name, el.getAttribute('accept') || '', holder ? holder.className : ''].join(' ').toLowerCase();
      if (/avatar|photo|logo|signature|profile.?pic/.test(signature)) continue;
      return el;
    }
    return null;
  }

  /* One fill at a time: the auto-fill, a late-step rescan and a manual Fill
   * click used to run three overlapping fills on the same boxes, which is how a
   * field ended up half-typed ("richard" instead of the full email). */
  let fillInFlight = null;
  function fillAll(silent) {
    const blocked = blockedHere();
    if (blocked) {
      jafLog('skip', `fillAll: SKIP — ${blocked.reason}`);
      if (!silent) W.toast(blocked.reason);
      return Promise.resolve(0);
    }
    if (fillInFlight) return fillInFlight;
    fillInFlight = fillAllNow(silent).finally(() => { fillInFlight = null; });
    return fillInFlight;
  }

  async function fillAllNow(silent) {
    jafLog('info', `fillAll: START on ${location.hostname}${location.pathname}`);
    // Always reload profile/settings before filling so the popup fill button
    // works even when the content script loaded before the user saved their CV,
    // or when settings were changed since the last scan.
    await reloadData();
    scan(); // re-classify fields with fresh data
    jafLog('info', `fillAll: after scan — ${fields.length} input fields, ${radioGroups.length} radio groups`);

    // ── Pass 1: fill from profile/memory ─────────────────────────────────────
    // fillLocal is async: without await, `n` became a Promise and every
    // reported fill count concatenated as "[object Promise]…".
    let n = await fillLocal(silent);
    jafLog(n > 0 ? 'ok' : 'skip', `fillAll: pass-1 filled ${n} fields`);

    // ── Pass 2: re-fill after 400 ms — catches fields that were still rendering
    // (custom dropdowns, React-mounted inputs, SPA step transitions) and were
    // skipped on pass 1. We skip the toast here; the final total is toasted.
    await new Promise((resolve) => setTimeout(resolve, 400));
    scan(); // re-classify so any newly revealed fields are included
    const n2 = await fillLocal(true /* silent */, true /* empty boxes only */);
    n += n2;
    jafLog(n2 > 0 ? 'ok' : 'skip', `fillAll: pass-2 filled ${n2} more fields`);

    // ── Pass 3: AI answers everything that is still unfilled ──────────────────
    // (_answerQuestions itself runs its own 3-sub-pass strategy)
    if (settings && settings.llm && settings.llm.enabled && settings.llm.endpoint && settings.llm.model) {
      const aiRes = await _answerQuestions();
      n += (aiRes && aiRes.filled) || 0;
    }

    if (!isTopFrame) return n;
    const childRes = await broadcastAction('fill-all', { silent: true });
    const total = n + (childRes.filled || 0);
    jafLog(total > 0 ? 'ok' : 'skip', `fillAll: DONE — total=${total} (local=${n}, iframes=${childRes.filled || 0})`);
    if (total) {
      W.toast(`Filled ${total} field${total > 1 ? 's' : ''}`);
    } else if (!silent) {
      W.toast(
        profileValues().length
          ? 'Nothing matched on this page — check Settings has your CV, or re-scan (↻)'
          : 'Nothing to fill yet — save your details in JobHunter Settings first'
      );
    }
    logApplication(total);
    return total;
  }

  /* ------------------------------ tracker ------------------------------ */

  /*
   * Log the application when the user fills a form. Title/company are
   * scraped heuristically from the page (og:title, <h1>, meta tags) — good
   * enough to remember where you applied; edit later in the Tracker tab.
   */
  let lastLogged = { url: '', at: 0 };
  function logApplication(filled) {
    try {
      if (!filled) return;
      const url = location.href;
      const now = Date.now();
      if (lastLogged.url === url && now - lastLogged.at < 10 * 60 * 1000) return; // dedupe 10 min
      lastLogged = { url, at: now };
      const meta = document.querySelector('meta[property="og:title"]');
      let title =
        (meta && meta.content) ||
        (document.querySelector('h1') && document.querySelector('h1').textContent) ||
        document.title ||
        '';
      title = String(title).split(/ [\u2014\u2013] | \| /)[0].trim().slice(0, 200);
      const desc = document.querySelector('meta[name="description"]');
      const company =
        (document.querySelector('meta[property="og:site_name"]') &&
          document.querySelector('meta[property="og:site_name"]').content) ||
        (desc && /at ([\w .,&-]+)$/i.test(desc.content || '') ? desc.content.match(/at ([\w .,&-]+)$/i)[1] : '');
      extApi.runtime
        .sendMessage({
          type: 'track-application',
          payload: {
            title,
            company: String(company || '').trim(),
            url,
            host: location.hostname,
            filled,
          },
        })
        .catch(() => {});
    } catch (e) {
      /* tracking must never break filling */
    }
  }

  /* ------------------------------ learning ------------------------------ */

  function setLearn(on) {
    settings.autofill.learn = on;
    St.setSettings(settings);
    if (widget) widget.setLearn(on);
  }

  /*
   * Automatic learning:
   * - focusout catches text the user typed and left (most common).
   * - change catches selects/radios and fields that never blur.
   * - pagehide flushes every pending capture when the user submits/closes,
   *   so the answers they typed last are never lost.
   * The manual Learn buttons (widget + popup) always work, independent of
   * the "Learn my answers" checkbox.
   */
  /*
   * One pending capture per field, not one for the page.
   *
   * There used to be a single `pendingCaptureEl` slot and a single timer, so
   * tabbing from First name to Email to Phone within a second kept replacing
   * the pending field: only the last one was ever saved. On a LinkedIn Easy
   * Apply that is most of the form lost. Each field now has its own timer, and
   * the pagehide flush writes every field still waiting.
   */
  const pendingCaptures = new Map(); // element → timer id

  /*
   * Only learn what the user actually changed.
   *
   * Capturing whatever a field held when it lost focus also captured values the
   * page had already filled and the user only tabbed past — a live Greenhouse
   * form had the same "Website" answer saved nine times. The value a field had
   * when it gained focus is the baseline: no change means nothing to learn
   * (learnPrefilled already records what the page shipped). This is the "only
   * an explicit edit is an answer" rule used by other open-source autofillers
   * (e.g. github.com/berellevy/job_app_filler, mazentalsam/csjobs-autofill).
   */
  const valueAtFocus = new WeakMap();

  function scheduleCapture(el) {
    if (!el || el.nodeType !== 1) return;
    const tag = el.tagName;
    /*
     * Not just <input>: a rich-text cover-letter box (contenteditable) and a
     * custom combobox (role="combobox" on a div/button) are ordinary modern
     * application fields, and what the user types in them is exactly the
     * answer worth remembering next time.
     */
    const editable = el.isContentEditable === true || el.getAttribute('contenteditable') != null;
    const role = String(el.getAttribute('role') || '').toLowerCase();
    const widget = role === 'combobox' || role === 'textbox';
    const picker = D.isPicker && D.isPicker(el);
    if (!editable && !widget && !picker && tag !== 'INPUT' && tag !== 'TEXTAREA' && tag !== 'SELECT') return;
    if (isBlockedSite()) return;
    const type = String(el.type || '').toLowerCase();
    if (type === 'password' || type === 'checkbox' || type === 'radio') return;
    /* A file input's `change` fires the moment the resume is attached, and its
     * value is a fake path (`C:\\fakepath\\Richard_Najem_Resume.pdf`). That was
     * saved as the answer to the question "Attach" — a live Greenhouse run left
     * it in the memory. It is a chosen file, not an answer. */
    if (type === 'file') return;
    if ((el.getAttribute('autocomplete') || '').includes('password')) return;
    if (window.__jafFilling) return; // our own programmatic fill
    const prev = pendingCaptures.get(el);
    if (prev) clearTimeout(prev);
    pendingCaptures.set(el, setTimeout(() => {
      pendingCaptures.delete(el);
      capture(el).catch(() => {});
    }, 1000));
  }

  /* Write every field that is still waiting (page unload). */
  function flushPendingCaptures() {
    const els = Array.from(pendingCaptures.keys());
    for (const [el, timer] of pendingCaptures) clearTimeout(timer);
    pendingCaptures.clear();
    for (const el of els) capture(el, true).catch(() => {});
    return els.length;
  }

  /* Find the detected row that owns this element (for the exact question text). */
  function findRowForElement(el) {
    if (!el) return null;
    for (const f of fields) if (f.el === el || (f.el && f.el.contains && f.el.contains(el))) return f;
    for (const g of radioGroups) if ((g.radios || []).some((r) => r === el || (r.contains && r.contains(el)))) return g;
    for (const g of checkboxGroups) if ((g.boxes || []).some((b) => b.el === el || (b.el && b.el.contains && b.el.contains(el)))) return g;
    return null;
  }

  /* What a custom dropdown currently SHOWS as its chosen answer. */
  function pickerShownText(el) {
    try {
      const chosen = D.pickerChosenText ? D.pickerChosenText(el) : (D.comboboxText ? D.comboboxText(el) : '');
      return String(chosen || '').replace(/\s+/g, ' ').trim();
    } catch (_) { return ''; }
  }
  function isPickerPlaceholder(text) {
    return !text || /^(select|choose|please select|select an option|choose an option|pick|none|--|[\u2013\u2014-])/i.test(text);
  }
  function pickerTriggerIn(path) {
    for (const node of (path && path.length ? path : [])) {
      if (!node || node.nodeType !== 1) continue;
      if (node.tagName === 'SELECT') return null; // native select uses focusout/change
      if (D.isPicker && D.isPicker(node)) return node;
    }
    return null;
  }
  let activePicker = null;
  function notePickerOpen(el) {
    if (!el || el.tagName === 'SELECT') return;
    activePicker = { el, before: pickerShownText(el) };
  }
  function savePickerChoice(el, value) {
    const row = findRowForElement(el);
    const label = (row && (row.label || row.labelKey)) || D.getLabelFor(el) || '';
    const text = String(value || '').replace(/\s+/g, ' ').trim();
    if (!label || !text || text.length > 300) return;
    if (S.isSensitiveLabel(label) || S.isSensitiveLabel(text)) return;
    if (D.isPlaceholderSelect && el.tagName === 'SELECT' && D.isPlaceholderSelect(el)) return;
    if (D.isLocaleSelector && D.isLocaleSelector(el, label)) return;
    if (D.isHoneypot && D.isHoneypot(el)) return;
    const badQuestion = junkLabel(label);
    if (badQuestion) return;
    const junk = junkAnswer(text);
    if (junk) return;
    const key = `${S.normalizeText(label)}|${text.toLowerCase()}`;
    const now = Date.now();
    if (now - (recentSaves.get(key) || 0) < RECENT_SAVE_MS) return;
    recentSaves.set(key, now);
    if (recentSaves.size > 200) {
      const oldest = Array.from(recentSaves.keys()).slice(0, 100);
      for (const k of oldest) recentSaves.delete(k);
    }
    St.saveMemoryEntry({ labelKey: S.normalizeText(label), label, value: text, source: 'captured' })
      .then(() => St.getMemory())
      .then((list) => {
        memory = list;
        jafLog('ok', `learned dropdown "${String(label).slice(0, 60)}" = "${text}"`);
      })
      .catch(() => {});
  }
  function checkPickerChoice() {
    if (!activePicker) return;
    const { el, before } = activePicker;
    if (!el || !el.isConnected) { activePicker = null; return; }
    if (isBlockedSite() || !settings || !settings.autofill || settings.autofill.learn === false) return;
    const after = pickerShownText(el);
    if (isPickerPlaceholder(after) || after === before) return;
    savePickerChoice(el, after);
    activePicker = { el, before: after };
  }
  function canLearn() {
    return !!(settings && settings.autofill && settings.autofill.learn !== false
      && !isBlockedSite() && !window.__jafFilling);
  }

  let learningAttached = false;
  function attachLearning() {
    if (learningAttached) return;
    learningAttached = true;
    document.addEventListener(
      'focusin',
      (e) => {
        if (isBlockedSite()) return;
        const path = e.composedPath ? e.composedPath() : null;
        const el = path && path.length ? path[0] : e.target;
        if (el && el.nodeType === 1) {
          valueAtFocus.set(el, capturedValue(el));
          if (D.isPicker && D.isPicker(el)) notePickerOpen(el);
        }
      },
      true
    );
    // Focus events are composed: for a field inside a shadow root,
    // e.target is retargeted to the host element. composedPath()[0] is
    // the real field the user just left.
    document.addEventListener(
      'focusout',
      (e) => {
        if (!canLearn()) return;
        const path = e.composedPath ? e.composedPath() : null;
        scheduleCapture(path && path.length ? path[0] : e.target);
      },
      true
    );
    document.addEventListener(
      'change',
      (e) => {
        if (!canLearn()) return;
        const path = e.composedPath ? e.composedPath() : null;
        const target = path && path.length ? path[0] : e.target;
        if (target && String(target.type || '').toLowerCase() === 'radio') {
          captureRadio(target);
          return;
        }
        scheduleCapture(target);
      },
      true
    );
    /*
     * Custom dropdowns (react-select, Radix, MUI, ARIA listbox) do NOT fire
     * change on the trigger: the user clicks an option in a menu that lives in
     * a portal. Record the trigger when it opens, then read the chosen text
     * shortly after any click; save it when it changed. This is how chosen
     * answers in modern dropdowns reach the memory for the next form.
     */
    document.addEventListener(
      'pointerdown',
      (e) => {
        if (!canLearn()) return;
        const path = e.composedPath ? e.composedPath() : null;
        const trigger = pickerTriggerIn(path);
        if (trigger) notePickerOpen(trigger);
      },
      true
    );
    document.addEventListener(
      'keydown',
      (e) => {
        if (!canLearn()) return;
        if (!['Enter', ' ', 'ArrowDown', 'ArrowUp'].includes(e.key)) return;
        const path = e.composedPath ? e.composedPath() : null;
        const trigger = pickerTriggerIn(path);
        if (!trigger) return;
        notePickerOpen(trigger);
        for (const delay of [150, 450]) setTimeout(checkPickerChoice, delay);
      },
      true
    );
    document.addEventListener(
      'click',
      (e) => {
        if (!canLearn()) return;
        const path = e.composedPath ? e.composedPath() : null;
        const trigger = pickerTriggerIn(path);
        if (trigger) notePickerOpen(trigger);
        if (!activePicker) return;
        for (const delay of [120, 350, 700]) setTimeout(checkPickerChoice, delay);
      },
      true
    );
    window.addEventListener('pagehide', () => {
      /* fire immediately — timers will not run during unload */
      if (!isBlockedSite()) flushPendingCaptures();
    });
  }

  function capture(el, force) {
    return doCapture(el, force);
  }

  /* What an element actually holds, for the types that have no `.value`. */
  /*
   * The text of the answer a radio/checkbox shows. LinkedIn puts it in a
   * sibling `label[for=id]`, not in a wrapping label, so the old read fell
   * through to the input's `value` and every Yes/No was learned as "on".
   */
  function optionTextFor(el) {
    if (!el) return '';
    const doc = el.ownerDocument || document;
    const clean = (s) => String(s || '').replace(/\s+/g, ' ').trim();
    let lab = el.closest ? el.closest('label') : null;
    if (!lab && el.id) {
      try { lab = doc.querySelector('label[for="' + CSS.escape(el.id) + '"]'); } catch (_) {}
    }
    let text = lab ? clean(D.stripControlText(lab)) : '';
    if (!text) {
      const by = el.getAttribute && el.getAttribute('aria-labelledby');
      if (by) {
        try {
          const n = doc.getElementById(by.split(/\s+/)[0]);
          if (n) text = clean(n.textContent);
        } catch (_) {}
      }
    }
    if (!text) {
      /*
       * LinkedIn's Yes/No radio has an EMPTY label[for] and puts the word in a
       * <p> beside the control:
       *   <div><input type=radio aria-label="Do you have a degree?"><label for=…></label></div>
       *   <div><p>Yes</p></div>
       * so read the next sibling's short text while walking up from the input.
       */
      let node = el;
      for (let i = 0; i < 4 && node && !text; i++, node = node.parentElement) {
        const sib = node.nextElementSibling;
        const t = sib ? clean(sib.textContent) : '';
        if (t && t.length <= 24) text = t;
      }
    }
    if (!text) {
      /* aria-label is the option only when there is no question group around
       * it. Inside a group LinkedIn makes it the QUESTION, so never use it. */
      const own = clean(el.getAttribute && el.getAttribute('aria-label'));
      const inGroup = el.closest && el.closest('fieldset, [role="radiogroup"], [role="group"]');
      if (own && !inGroup) text = own;
    }
    if (/^(on|off)$/i.test(text)) return '';
    return text.length > 60 ? '' : text;
  }

  function capturedValue(el) {
    if (!el) return '';
    if (el.isContentEditable === true || el.getAttribute('contenteditable') != null) {
      return String(el.textContent || '').trim();
    }
    /*
     * A <select>'s value is often an internal id, not the answer the user
     * picked. LinkedIn's Easy Apply dropdowns use
     * `value="urn:li:fsd_formElementOption:1"` for the visible option “Yes”,
     * so learning saved that id as the remembered answer. The visible option
     * text is the answer.
     */
    if (el.tagName === 'SELECT' && el.multiple) {
      /* A multi-select holds every chosen option; save all of them, not one. */
      const picked = Array.from(el.selectedOptions || [])
        .map((opt) => String((opt && (opt.textContent || opt.text)) || '').replace(/\s+/g, ' ').trim())
        .filter((txt) => txt && !/^(please select|select|choose|none)$/i.test(txt));
      if (picked.length) return picked.join(', ');
    }
    if (el.tagName === 'SELECT' && el.options && el.selectedIndex >= 0) {
      const opt = el.options[el.selectedIndex];
      const txt = String((opt && (opt.textContent || opt.text)) || '').replace(/\s+/g, ' ').trim();
      if (txt && !/^(select|choose|pick|please select|select an option|choose an option|none|--+|[\u2013\u2014-])/i.test(txt)) return txt;
    }
    /* A custom dropdown trigger (button/div/input combobox) holds the chosen
     * option as visible text, not as .value. */
    if (el.tagName !== 'SELECT' && D.isPicker && D.isPicker(el)) {
      const chosen = D.pickerChosenText ? D.pickerChosenText(el) : (D.comboboxText ? D.comboboxText(el) : '');
      const txt = String(chosen || '').replace(/\s+/g, ' ').trim();
      if (txt && !/^(select|choose|pick|please select|select an option|choose an option|none|--+|[\u2013\u2014-])/i.test(txt)) return txt;
      if (el.tagName === 'INPUT') return String(el.value || '').trim();
    }
    /*
     * A radio or checkbox stores "on", not the answer: LinkedIn's resume list
     * and its Yes/No groups keep the chosen text in the label, so learning
     * saved "on" for every one of them.
     */
    if (el.type === 'radio' || el.type === 'checkbox') {
      const v = String(el.value == null ? '' : el.value).trim();
      if (!v || /^(on|off|true|false|1|0)$/i.test(v)) {
        /* The input's own value is just "on": return the option's word, or
         * nothing at all — never "on", which was being saved as an answer. */
        return optionTextFor(el);
      }
    }
    if (el.value != null && String(el.value).trim()) return String(el.value).trim();
    return String(el.textContent || '').trim();
  }

  /*
   * A radio choice is the answer to its GROUP's question, and it is learned
   * the same way a typed answer is: pick Yes on "Do you hold a UAE driving
   * licence?" once and the next form asking that exact question gets Yes.
   * scheduleCapture skips radio inputs (their value is "on"), so a manual
   * Yes/No choice was never remembered unless the user pressed "Learn
   * answers".
   */
  async function captureRadio(el) {
    if (!settings || !settings.autofill || settings.autofill.learn === false) return;
    if (window.__jafFilling) return;
    try {
      const name = el.name || el.id;
      if (!name) return;
      const doc = el.ownerDocument || document;
      const group = Array.from(doc.querySelectorAll('input[type="radio"]')).filter((r) => (r.name || r.id) === name);
      if (!group.length) return;
      const label = D.getRadioGroupLabel ? D.getRadioGroupLabel(group) : '';
      const value = el.checked ? optionTextFor(el) : '';
      if (!label || !value) return;
      if (S.isSensitiveLabel(label) || S.isSensitiveLabel(value)) return;
      if (D.isHoneypot(el)) return;
      if (D.isSiteSearchControl(el, label)) return;
      if (junkLabel(label)) return;
      const junk = junkAnswer(value);
      if (junk) return;
      const key = `${S.normalizeText(label)}|${value.toLowerCase()}`;
      const now = Date.now();
      if (now - (recentSaves.get(key) || 0) < RECENT_SAVE_MS) return;
      recentSaves.set(key, now);
      await St.saveMemoryEntry({ labelKey: S.normalizeText(label), label, value, source: 'captured' });
      memory = await St.getMemory();
      jafLog('ok', `learned "${String(label).slice(0, 60)}" = "${value}"`);
      scan();
    } catch (_) {}
  }

  async function doCapture(el, force) {
    if (isBlockedSite()) return;
    const row = findRowForElement(el);
    const label = (row && (row.label || row.labelKey)) || D.getLabelFor(el);
    const value = capturedValue(el);
    if (!label || !value) return;
    if (S.isSensitiveLabel(label)) return;
    if (S.isSensitiveLabel(value)) return;
    /*
     * A field the user is still typing in is not answered yet. Some sites fire
     * `change` on every keystroke (or as an autocomplete updates the box), and
     * the 1 s timer then saved a half-typed value ("R", "Ric") over a complete
     * saved answer ("Richard Najem"). The field's own focusout schedules the
     * capture again once the user leaves it; a page unload flushes with force.
     */
    const type = String(el.type || '').toLowerCase();
    const typing = el.isContentEditable === true
      || (el.tagName === 'TEXTAREA')
      || (el.tagName === 'SELECT')
      || (el.tagName === 'INPUT' && !['checkbox', 'radio', 'file', 'button', 'submit', 'reset', 'range', 'color', 'hidden'].includes(type));
    if (!force && typing && (el.ownerDocument || document).activeElement === el) return;
    /*
     * Things that are not answers, and were being remembered as if they were:
     *
     * - a bot trap ("leave this field blank"): typing in it is what makes an ATS
     *   throw the application away, and remembering it is worse;
     * - the site's own search / filter box: "python" in a job-board search is
     *   not an answer to a question about the user;
     * - a <select> still on "-- Please select --": the field fires `focusout` as
     *   soon as the user clicks it and moves on, which saved "-1" (or the
     *   placeholder's text) as the answer to that question — overwriting the real
     *   answer that was already in the memory.
     */
    if (D.isHoneypot(el)) return;
    if (D.isSiteSearchControl(el, label)) return;
    if (D.isPlaceholderSelect(el)) return;
    if (String(el.type || '').toLowerCase() === 'file') return;
    /* The site's own language switcher ("Select language" = ar_AE) is page
     * chrome, not a question about the user. */
    if (D.isLocaleSelector(el, label)) return;
    /* Nothing typed here since it got focus: the page's own value, already
     * learned by learnPrefilled — not an answer the user gave. */
    const atFocus = valueAtFocus.get(el);
    if (atFocus !== undefined && atFocus === value) return;
    valueAtFocus.delete(el);
    /* Junk is not an answer. Typing "diididi" and tabbing out used to save it
     * as the answer to that question, and it came back on real forms. */
    const junk = junkAnswer(value);
    if (junk) {
      jafLog('skip', `not learned: "${String(value).slice(0, 40)}" is ${junk}`);
      /* Say it out loud: a refused value must not look like it was saved. */
      W.toast(`Not saved — "${String(value).slice(0, 20)}" is ${junk}`);
      return;
    }
    const badQuestion = junkLabel(label);
    if (badQuestion) {
      jafLog('skip', `not learned: the question "${String(label).slice(0, 40)}" is ${badQuestion}`);
      W.toast(`Not saved — the question "${String(label).slice(0, 20)}" is ${badQuestion}`);
      return;
    }
    /*
     * Only an identical (label, value) saved moments ago is skipped — the same
     * field fires both `change` and `focusout`. The old guard dropped every
     * capture within 300 ms of the previous one, whichever field it came from,
     * so filling a form quickly saved one answer out of several.
     */
    const key = `${S.normalizeText(label)}|${String(value).toLowerCase()}`;
    const now = Date.now();
    if (now - (recentSaves.get(key) || 0) < RECENT_SAVE_MS) return;
    recentSaves.set(key, now);
    if (recentSaves.size > 200) {
      const oldest = Array.from(recentSaves.keys()).slice(0, 100);
      for (const k of oldest) recentSaves.delete(k);
    }
    await St.saveMemoryEntry({ labelKey: S.normalizeText(label), label, value, source: 'captured' });
    memory = await St.getMemory();
  }

  /* ------------------------------ manual learning ------------------------------ */

  /* Build the memory row for one detected field, or null when it must not be learned. */
  function learnEntryFor(row) {
    const label = row.label || row.labelKey || '';
    if (!label) return null;
    if (S.isSensitiveLabel(label)) return null;
    let value = '';
    if (row.radios) {
      const checked = row.radios.find((r) => r.checked);
      if (checked) {
        value = optionTextFor(checked);
        /* Never learn "on": an input's default value is not an answer. */
        if (!value) return null;
      }
    } else if (row.boxes) {
      const picked = (row.boxes || []).filter((b) => b.el.checked).map((b) => b.text || b.el.value || 'Yes');
      value = picked.join(', ');
      if (!picked.length) return null;
    } else if (row.el) {
      value = capturedValue(row.el);
    }
    value = String(value || '').trim();
    if (!value || S.isSensitiveLabel(value)) return null;
    /* A checkbox/radio input's default value is not an answer. */
    if (/^(on|off)$/i.test(value)) return null;
    /* A number question remembers a number, not "No" (and learns "6 years" as "6"). */
    if (D.isNumberQuestion && D.isNumberQuestion(label)) {
      const num = D.numericAnswer ? D.numericAnswer(value) : '';
      if (!num) {
        jafLog('skip', `not learned: "${value.slice(0, 40)}" is not a number for a number question`);
        return null;
      }
      value = num;
    }
    const junk = junkAnswer(value);
    if (junk) {
      jafLog('skip', `not learned: "${value.slice(0, 40)}" is ${junk}`);
      return null;
    }
    const badQuestion = junkLabel(label);
    if (badQuestion) {
      jafLog('skip', `not learned: the question "${label.slice(0, 40)}" is ${badQuestion}`);
      return null;
    }
    return { labelKey: S.normalizeText(label), label, value, source: 'learned' };
  }

  /* Save the current value of one detected field into the answer memory. */
  async function learnField(row) {
    const entry = learnEntryFor(row);
    if (!entry) return 0;
    await St.saveMemoryEntry(entry);
    memory = await St.getMemory();
    return 1;
  }

  /* Learn every answer typed into THIS frame's fields, in one storage write. */
  async function learnLocalAll() {
    /* Read the page again first: a form opened a moment ago (a modal, a next
     * step) is not in the list yet, and learning from a stale list is how
     * "Learn my answers" said "Nothing to learn" over a filled form. */
    scan();
    const entries = [];
    for (const f of fields) {
      if (f.sensitive) continue;
      const entry = learnEntryFor(f);
      if (entry) entries.push(entry);
    }
    for (const g of radioGroups) {
      if (g.sensitive) continue;
      const entry = learnEntryFor(g);
      if (entry) entries.push(entry);
    }
    for (const g of checkboxGroups) {
      if (g.sensitive) continue;
      const entry = learnEntryFor(g);
      if (entry) entries.push(entry);
    }
    if (!entries.length) return 0;
    await St.saveMemoryEntries(entries);
    memory = await St.getMemory();
    return entries.length;
  }

  /* Learn everything, including answers typed inside iframes. */
  /*
   * Learn the answers a page already carries.
   *
   * An application usually arrives pre-filled: the site copies the phone/email
   * from the user's profile, and screening answers typed on an earlier visit are
   * still sitting there. Those are the user's own words, so they are exactly
   * what should be remembered — and since a field that already has a value is
   * never overwritten (`shouldFill`), this is the only way those answers ever
   * reach the memory.
   *
   * Deliberately narrow: never a secret, never consent, never the resume upload,
   * never a search/filter box (that is what filled memory with "search by
   * keyword" noise) and never a paragraph — a cover letter is not an answer.
   */
  const PREFILL_SKIP_RE = /^(search|query|find|filter|typeahead)\b|search by|keyword|^q$|search a |search jobs|search job title/i;

  async function learnPrefilled() {
    if (!settings || !settings.autofill || settings.autofill.learn === false) return 0;
    if (!isTopFrame && !fields.length) return 0;
    const fresh = [];
    const remember = (label, value) => {
      const text = String(value || '').trim();
      if (!label || !text || text.length > 300) return;
      if (/^(on|off)$/i.test(text)) return; // a checkbox's default value is not an answer
      if (looksLikeJunkAnswer(text)) return; // a refusal or a repeated blob is not an answer
      if (junkLabel(label)) return; // "asdfgh" is not a question
      if (S.isSensitiveLabel(label) || S.isSensitiveLabel(text)) return;
      if (PREFILL_SKIP_RE.test(label)) return;
      fresh.push({ labelKey: S.normalizeText(label), label, value: text, source: 'prefilled' });
    };

    for (const f of fields) {
      if (f.sensitive || f.kind === 'consent' || f.kind === 'resume' || f.kind === 'search') continue;
      if (f.profileKey === 'resumeText' || f.profileKey === 'coverLetter') continue;
      /* A chosen file is not an answer, and neither is the site's language
       * switcher — a live Greenhouse form taught the memory both
       * (`C:\\fakepath\\…Resume.pdf` for "Attach", `ar_AE` for "Select
       * language"). */
      if (f.el && String(f.el.type || '').toLowerCase() === 'file') continue;
      if (D.isLocaleSelector(f.el, f.label || f.labelKey)) continue;
      if (shouldFill(f.el, false)) continue; // empty — nothing to learn here
      /* Never learn our own output: we wrote it, so it is not an answer the
       * user gave. Without this, filling a field and learning it back fed
       * itself — the Address box accumulated "…, Yes, Yes, Richard Najem" run
       * after run and then that blob became the remembered answer. */
      if (filledByUs.has(f.el)) continue;
      remember(f.label || f.labelKey, capturedValue(f.el));
    }
    for (const g of radioGroups) {
      if (g.sensitive) continue;
      const chosen = (g.radios || []).find((r) => r.checked);
      if (!chosen) continue;
      /* Never learn our own output: a radio we ticked is not the user's answer.*/
      if (filledByUs.has(chosen)) continue;
      /* The option's visible word ("Yes"/"No"), never the input's "on". */
      const txt = optionTextFor(chosen);
      if (txt) remember(g.label, txt);
    }
    for (const g of checkboxGroups) {
      if (g.sensitive || g.kind === 'checkbox-consent') continue;
      const picked = (g.boxes || []).filter((b) => b.el && b.el.checked && !filledByUs.has(b.el))
        .map((b) => String(b.text || (b.el && b.el.value) || '').trim())
        .filter(Boolean);
      if (!picked.length) continue;
      remember(g.label, picked.join(', '));
    }

    const n = fresh.length;
    if (n) {
      await St.saveMemoryEntries(fresh);
      memory = await St.getMemory();
      jafLog('ok', `Learned ${n} answer(s) the page already had: ` +
        fresh.slice(0, 4).map((e) => e.label).join(' | '));
      scan(); // the memory now covers these labels
    }
    return n;
  }

  async function learnAll() {
    const blocked = blockedHere();
    if (blocked) { jafLog('skip', `learnAll: SKIP — ${blocked.reason}`); W.toast(blocked.reason); return 0; }
    const n = await learnLocalAll();
    if (!isTopFrame) return n;
    const childRes = await broadcastAction('learn-all', {}, 3000);
    const total = n + (childRes.learned || 0);
    if (total) {
      W.toast(`Learned ${total} answer${total > 1 ? 's' : ''} — will auto-fill next time`);
      scan(); // re-classify: memory now matches these labels
    } else {
      W.toast('Nothing to learn — type an answer into a field first');
    }
    return total;
  }

  /* ------------------------------ widget position ------------------------------ */

  function saveWidgetPos(pos) {
    if (!settings) return;
    settings.widgetPos = pos;
    St.setSettings(settings);
  }

  /* ------------------------------ AI answers ------------------------------ */

  function getPageJobContext() {
    try {
      if (jobInfo && jobInfo.title) {
        return { title: jobInfo.title, company: jobInfo.company || '' };
      }
      const meta = document.querySelector('meta[property="og:title"]');
      let title =
        (meta && meta.content) ||
        (document.querySelector('h1') && document.querySelector('h1').textContent) ||
        document.title ||
        '';
      title = String(title).split(/ [\u2014\u2013] | \| /)[0].trim().slice(0, 200);
      const desc = document.querySelector('meta[name="description"]');
      const company =
        (document.querySelector('meta[property="og:site_name"]') &&
          document.querySelector('meta[property="og:site_name"]').content) ||
        (desc && /at ([\w .,&-]+)$/i.test(desc.content || '') ? desc.content.match(/at ([\w .,&-]+)$/i)[1] : '');
      return { title, company: String(company || '').trim() };
    } catch (_) {
      return { title: '', company: '' };
    }
  }

  function findSimilarAnswer(label) {
    const m = S.bestMemoryFor(label, memory);
    return m ? [m] : [];
  }

  async function askCoverLetterLLM() {
    const { title, company } = getPageJobContext();
    const messages = globalThis.PromptLib.buildCoverLetterPrompt(title, company, profile, jobInfo);
    try {
      const resp = await extApi.runtime.sendMessage({
        type: 'llm.complete',
        payload: { messages, settings: settings.llm },
      });
      return resp || { ok: false, error: 'No response from background' };
    } catch (e) {
      return { ok: false, error: e && e.message ? e.message : String(e) };
    }
  }

  async function askLLM(question, options, profileKey) {
    if (profileKey === 'coverLetter' || /cover letter|motivation letter/i.test(question)) {
      return askCoverLetterLLM();
    }
    const messages = (options && options.length)
      ? globalThis.PromptLib.buildChoiceQuestionMessages(question, options, profile, jobInfo)
      : globalThis.PromptLib.buildQuestionMessages(
          question,
          profile,
          findSimilarAnswer(question),
          jobInfo
        );
    try {
      const resp = await extApi.runtime.sendMessage({
        type: 'llm.complete',
        payload: { messages, settings: settings.llm },
      });
      return resp || { ok: false, error: 'No response from background' };
    } catch (e) {
      return { ok: false, error: e && e.message ? e.message : String(e) };
    }
  }

  async function answerOne(row) {
    const label = row.label || row.labelKey;
    if (!label) return 0;
    if (!settings.llm.enabled || !settings.llm.endpoint || !settings.llm.model) {
      W.toast('AI is not configured — open Settings');
      return 0;
    }
    if (widget) widget.setBusy('Asking AI\u2026');
    const options = D.getAvailableOptions(row);
    const res = await askLLM(label, options, row.profileKey);
    if (widget) widget.setBusy('');
    if (!res.ok) {
      W.toast('AI error: ' + (res.error || 'unknown'));
      return 0;
    }
    const content = String(res.content || '').trim();
    if (globalThis.PromptLib.isNeedsInput(content)) {
      W.toast('AI needs your input for this one — check the field');
      return 0;
    }
    if (looksLikeJunkAnswer(content)) {
      jafLog('skip', `AI answer rejected for "${String(label).slice(0, 40)}" — refusal or repeated text: "${content.slice(0, 60)}"`);
      W.toast('AI answer looked like a refusal — left for you');
      return 0;
    }

    if (row.radios) {
      if (D.fillRadioGroup(row, content)) {
        await St.saveMemoryEntry({
          labelKey: S.normalizeText(label),
          label,
          value: content,
          source: 'ai',
        });
        memory = await St.getMemory();
        if (settings.autofill.highlight) row.radios.forEach((r) => D.highlight(r));
        scan();
        return 1;
      }
      W.toast('AI chose: ' + content + ' (please select option)');
      return 0;
    }

    if (row.boxes) {
      if (D.fillCheckboxGroup(row, content)) {
        await St.saveMemoryEntry({
          labelKey: S.normalizeText(label),
          label,
          value: content,
          source: 'ai',
        });
        memory = await St.getMemory();
        if (settings.autofill.highlight) row.boxes.forEach((b) => D.highlight(b.el));
        scan();
        return 1;
      }
      W.toast('AI chose: ' + content + ' (please tick the box)');
      return 0;
    }

    if (row.el && D.fillElement(row.el, content)) {
      filledByUs.add(row.el);
      await St.saveMemoryEntry({
        labelKey: S.normalizeText(label),
        label,
        value: content,
        source: 'ai',
      });
      memory = await St.getMemory();
      if (settings.autofill.highlight) D.highlight(row.el);
      scan();
      return 1;
    }
    return 0;
  }

  async function _answerQuestions() {
    if (!settings) return { filled: 0, skipped: 0, error: 'not-ready' };
    if (!settings.llm.enabled || !settings.llm.endpoint || !settings.llm.model) {
      W.toast('AI is not configured — open Settings');
      jafLog('skip', 'AI pass: SKIPPED — AI is not configured (Settings → AI Settings)');
      return { filled: 0, skipped: 0, error: 'not-configured' };
    }
    /* SPA postings often render the title and body after the first scan; read
     * them again so the AI answers against this job, not a stale page. */
    refreshJobContext();

    /** Helper: collect all targets that are still unfilled right now.
     *  AI never re-answers a field that already has a value — even with
     *  overwrite on — otherwise a generic model answer could clobber the
     *  user's profile data (e.g. "First Name" ← "No"). */
    function collectUnfilledTargets() {
      const list = [];
      for (const f of fields) {
        if (f.sensitive || f.kind === 'consent' || f.kind === 'resume' || f.kind === 'search') continue;
        if (NEVER_GUESS_RE.test([f.label, f.labelKey, f.el && f.el.placeholder].filter(Boolean).join(' '))) continue;
        const isCoverLetter = f.profileKey === 'coverLetter' || /cover letter|motivation letter/i.test(f.label || '');
        const isUnfilled = shouldFill(f.el, false);
        if (isUnfilled && (
            f.kind === 'question' ||
            f.kind === 'select-other' ||
            f.kind === 'select-profile' ||
            f.kind === 'profile' ||
            f.kind === 'unknown' ||
            isCoverLetter ||
            f.el.tagName === 'SELECT' ||
            f.el.tagName === 'TEXTAREA' ||
            (f.label && String(f.label).includes('?'))
        )) {
          list.push(f);
        }
      }
      for (const g of radioGroups) {
        if (g.sensitive) continue;
        const alreadyChecked = g.radios && g.radios.some((r) => r.checked);
        if (!alreadyChecked) list.push(g);
      }
      for (const g of checkboxGroups) {
        if (g.sensitive) continue;
        const alreadyChecked = g.boxes && g.boxes.some((b) => b.el.checked);
        if (!alreadyChecked) list.push(g);
      }
      return list;
    }

    /** Helper: try filling a single target with an AI-provided value string.
     *  Returns true when the field was successfully filled. */
    async function applyAiValue(target, val) {
      const v = String(val == null ? '' : val).trim();
      if (!v) return false;
      if (looksLikeJunkAnswer(v)) {
        jafLog('skip', `AI answer rejected for "${(target.label || target.labelKey || '?').slice(0, 40)}" — refusal or repeated text: "${v.slice(0, 60)}"`);
        return false;
      }
      /* A one-line input wants one line. The model's answer to "Address" was a
       * paragraph stitched from the CV header and the Yes/No answers; nothing
       * like that belongs in a 60-character box. */
      if (target.el && target.el.tagName === 'INPUT' && v.length > 60) {
        jafLog('skip', `AI answer rejected for "${(target.label || target.labelKey || '?').slice(0, 40)}" — ${v.length} chars will not fit a one-line field`);
        return false;
      }
      if (target.radios) return D.fillRadioGroup(target, v);
      if (target.boxes) return D.fillCheckboxGroup(target, v);
      if (target.el) return fillHuman(target.el, v);
      return false;
    }

    /*
     * Fill one control the way a person does: a real click into the box and the
     * answer typed at human speed (detector.typeHuman), then — only if typing
     * left the box empty — the normal instant fill. Every apply path goes
     * through here, so a run on LinkedIn and a run on an unknown careers site
     * produce the same event stream.
     */
    async function fillHuman(el, value) {
      if (!el) return false;
      const human = !settings || !settings.autopilot || settings.autopilot.humanize !== false;
      if (D.fillElementAsync) {
        return D.fillElementAsync(el, value, { human });
      }
      return D.fillElement(el, value);
    }

    const initialTargets = collectUnfilledTargets();
    if (!initialTargets.length) {
      jafLog('info', 'AI pass: nothing to answer — 0 unfilled AI-eligible fields');
      return { filled: 0, skipped: 0 };
    }
    jafLog('info', `AI pass: START — ${initialTargets.length} target(s): ` +
      initialTargets.map((t) => t.label || t.labelKey || '?').join(' | ').slice(0, 300));

    if (widget) widget.setBusy(`Answering ${initialTargets.length} question${initialTargets.length > 1 ? 's' : ''} with AI\u2026`);

    let filled = 0;
    let skipped = 0;

    // ── PASS 1: Fast Batch AI (single LLM call for all questions) ─────────────
    try {
      const batchList = initialTargets.map((t, i) => ({
        index: i + 1,
        label: t.label || t.labelKey || 'Question',
        options: D.getAvailableOptions(t),
      }));

      const batchMessages = globalThis.PromptLib.buildBatchQuestionMessages(batchList, profile, jobInfo);
      // Batch answers many questions in one JSON payload — the default small
      // max_tokens would truncate the JSON mid-array, losing later answers.
      const batchSettings = Object.assign({}, settings.llm, {
        maxTokens: Math.max(settings.llm.maxTokens || 600, 200 + 150 * initialTargets.length),
      });
      const batchRes = await extApi.runtime.sendMessage({
        type: 'llm.complete',
        payload: { messages: batchMessages, settings: batchSettings },
      });

      if (batchRes && batchRes.ok && batchRes.content) {
        const answers = globalThis.PromptLib.parseBatchAnswers(batchRes.content);
        jafLog('ok', `AI batch: got ${answers.length} answer(s) in one request`);
        for (let i = 0; i < initialTargets.length; i++) {
          const target = initialTargets[i];
          const label = target.label || target.labelKey || '';
          let ans = answers.find((a) => a.index === i + 1);
          if (!ans) {
            ans = answers.find(
              (a) => a.label && (D.matchesOptionStrict(label, a.label) || S.normalizeText(label) === S.normalizeText(a.label))
            );
          }
          if (!ans) { jafLog('skip', `AI batch: no answer for "${label}"`); continue; }
          if (!ans.value) { jafLog('skip', `AI batch: empty value for "${label}"`); continue; }
          if (globalThis.PromptLib.isNeedsInput(ans.value)) { jafLog('skip', `AI batch: NEEDS_INPUT for "${label}" — CV has no answer`); continue; }
          const val = String(ans.value).trim().replace(/^[\"']|[\"']$/g, '');
          if (await applyAiValue(target, val)) {
            filled++;
            jafLog('ok', `AI batch: "${label}" ← "${String(val).slice(0, 60)}"`);
            await St.saveMemoryEntry({ labelKey: S.normalizeText(label), label, value: val, source: 'ai' });
            if (settings.autofill.highlight) {
              if (target.radios) target.radios.forEach((r) => D.highlight(r));
              else if (target.boxes) target.boxes.forEach((b) => D.highlight(b.el));
              else if (target.el) D.highlight(target.el);
            }
          } else {
            jafLog('error', `AI batch: could not apply "${String(val).slice(0, 40)}" to "${label}" (no matching option?)`);
          }
        }
      } else if (batchRes && !batchRes.ok) {
        jafLog('error', `AI batch request failed: ${String(batchRes.error || 'unknown').slice(0, 160)} — falling back to per-field requests`);
      } else {
        jafLog('error', 'AI batch request returned no content — falling back to per-field requests');
      }
    } catch (err) {
      jafLog('error', 'AI batch pass crashed: ' + (err && err.message ? err.message : String(err)) + ' — falling back to per-field requests');
    }

    // ── PASS 2: Individual AI retry for anything missed/skipped in pass 1 ─────
    // Re-collect so we only process truly still-unfilled fields (skip fields
    // that the batch already filled). This avoids re-asking and overwriting.
    let pass2Targets = collectUnfilledTargets();
    if (pass2Targets.length > 0) {
      jafLog('info', `AI pass 2: retrying ${pass2Targets.length} field(s) individually: ` +
        pass2Targets.map((t) => t.label || t.labelKey || '?').join(' | ').slice(0, 300));
      if (widget) widget.setBusy(`Retrying ${pass2Targets.length} unanswered field${pass2Targets.length > 1 ? 's' : ''}\u2026`);
      let i = 0;
      for (const target of pass2Targets) {
        i++;
        if (widget) widget.setBusy(`Pass 2 — field ${i}/${pass2Targets.length}\u2026`);
        const label = target.label || target.labelKey;
        if (!label) { jafLog('skip', 'AI pass 2: skipping unlabeled field'); continue; }
        const options = D.getAvailableOptions(target);
        let res;
        try {
          res = await askLLM(label, options, target.profileKey);
        } catch (e) {
          jafLog('error', `AI pass 2: request for "${label}" threw: ${e && e.message ? e.message : String(e)}`);
          continue;
        }
        if (!res || !res.ok) { jafLog('error', `AI pass 2: "${label}" request failed: ${String(res && res.error || 'no response').slice(0, 160)}`); continue; }
        const content = String(res.content || '').trim().replace(/^[\"']|[\"']$/g, '');
        if (globalThis.PromptLib.isNeedsInput(content)) { jafLog('skip', `AI pass 2: NEEDS_INPUT for "${label}"`); continue; }
        if (await applyAiValue(target, content)) {
          filled++;
          jafLog('ok', `AI pass 2: "${label}" ← "${content.slice(0, 60)}"`);
          await St.saveMemoryEntry({ labelKey: S.normalizeText(label), label, value: content, source: 'ai' });
          if (settings.autofill.highlight) {
            if (target.radios) target.radios.forEach((r) => D.highlight(r));
            else if (target.boxes) target.boxes.forEach((b) => D.highlight(b.el));
            else if (target.el) D.highlight(target.el);
          }
        } else {
          jafLog('error', `AI pass 2: could not apply "${content.slice(0, 40)}" to "${label}"`);
        }
      }
    }

    // ── PASS 3: Final AI sweep with re-scan for anything STILL unfilled ───────
    // Wait briefly so the DOM/React state can settle after pass-1+2 fills,
    // then do one final scan + individual AI call per remaining field.
    await new Promise((resolve) => setTimeout(resolve, 600));
    scan(); // re-classify fields so newly filled ones drop out of "unknown"

    const pass3Targets = collectUnfilledTargets();
    if (pass3Targets.length > 0) {
      jafLog('info', `AI pass 3: final sweep for ${pass3Targets.length} field(s): ` +
        pass3Targets.map((t) => t.label || t.labelKey || '?').join(' | ').slice(0, 300));
      if (widget) widget.setBusy(`Pass 3 — AI fixing ${pass3Targets.length} remaining field${pass3Targets.length > 1 ? 's' : ''}\u2026`);
      let i = 0;
      for (const target of pass3Targets) {
        i++;
        if (widget) widget.setBusy(`Pass 3 — ${i}/${pass3Targets.length}\u2026`);
        const label = target.label || target.labelKey;
        if (!label) { skipped++; jafLog('skip', 'AI pass 3: skipping unlabeled field'); continue; }
        const options = D.getAvailableOptions(target);
        let res;
        try {
          res = await askLLM(label, options, target.profileKey);
        } catch (e) {
          skipped++;
          jafLog('error', `AI pass 3: request for "${label}" threw: ${e && e.message ? e.message : String(e)}`);
          continue;
        }
        if (!res || !res.ok) { skipped++; jafLog('error', `AI pass 3: "${label}" request failed: ${String(res && res.error || 'no response').slice(0, 160)}`); continue; }
        const content = String(res.content || '').trim().replace(/^[\"']|[\"']$/g, '');
        if (globalThis.PromptLib.isNeedsInput(content)) { skipped++; jafLog('skip', `AI pass 3: NEEDS_INPUT for "${label}" — left for the user`); continue; }
        if (await applyAiValue(target, content)) {
          filled++;
          jafLog('ok', `AI pass 3: "${label}" ← "${content.slice(0, 60)}"`);
          await St.saveMemoryEntry({ labelKey: S.normalizeText(label), label, value: content, source: 'ai' });
          if (settings.autofill.highlight) {
            if (target.radios) target.radios.forEach((r) => D.highlight(r));
            else if (target.boxes) target.boxes.forEach((b) => D.highlight(b.el));
            else if (target.el) D.highlight(target.el);
          }
        } else {
          skipped++;
          jafLog('error', `AI pass 3: could not apply "${content.slice(0, 40)}" to "${label}"`);
        }
      }
    }

    memory = await St.getMemory();
    if (widget) widget.setBusy('');
    scan();
    jafLog(filled > 0 ? 'ok' : 'skip', `AI pass: DONE — filled ${filled}, skipped ${skipped}`);
    return { filled, skipped };
  }

  /*
   * Unified unfilled-field collection for the AI passes. `detailed` adds
   * options/currentValue for prompts; plain shape is just the fill targets.
   * Excludes kinds the text fillers own (resume upload, consent) — the AI
   * can't attach files and consent is governed by its own setting.
   *
   * AI is only spent on fields the profile/memory could NOT fill: existing
   * values are never re-answered here even when `overwrite` is on, so a
   * Vision/AI run never burns tokens (or overwrites good data) on fields
   * that are already done.
   */
  function getUnfilledTargets(detailed) {
    const list = [];
    for (const f of fields) {
      if (f.sensitive || f.kind === 'consent' || f.kind === 'resume' || f.kind === 'search') continue;
      if (NEVER_GUESS_RE.test([f.label, f.labelKey, f.el && f.el.placeholder].filter(Boolean).join(' '))) continue;
      if (!shouldFill(f.el, false)) continue;
      if (!detailed) { list.push(f); continue; }
      list.push({
        label: f.label || f.labelKey || (f.el && (f.el.name || f.el.id)) || 'unlabeled',
        type: (f.el && (f.el.type || f.el.tagName.toLowerCase())) || 'input',
        tag: f.el ? f.el.tagName : 'INPUT',
        options: D.getAvailableOptions(f),
        currentValue: f.el && f.el.value ? f.el.value : '',
      });
    }
    for (const g of radioGroups) {
      if (g.sensitive) continue;
      const checked = g.radios && g.radios.some((r) => r.checked);
      if (checked) continue;
      list.push(detailed
        ? { label: g.label || g.labelKey || 'unlabeled radio group', type: 'radio', tag: 'RADIO', options: D.getAvailableOptions(g), currentValue: '' }
        : g);
    }
    for (const g of checkboxGroups) {
      if (g.sensitive) continue;
      const checked = g.boxes && g.boxes.some((b) => b.el.checked);
      if (checked) continue;
      list.push(detailed
        ? { label: g.label || g.labelKey || 'unlabeled checkbox group', type: 'checkbox', tag: 'CHECKBOX', options: D.getAvailableOptions(g), currentValue: '' }
        : g);
    }
    return list;
  }

  async function askVisionAssist() {
    if (!settings) return { ok: false, error: 'not-ready' };
    const blockedVision = blockedHere();
    if (blockedVision) {
      jafLog('skip', `vision-assist: SKIP — ${blockedVision.reason}`);
      return { ok: false, error: 'blocked', reason: blockedVision.reason };
    }
    if (!settings.llm.enabled || !settings.llm.endpoint || !settings.llm.model) {
      W.toast('AI is not configured — open Settings');
      return { ok: false, error: 'not-configured' };
    }

    const unfilledTargets = getUnfilledTargets(false);
    const unfilledSummaries = getUnfilledTargets(true);
    if (!unfilledTargets.length) {
      W.toast('Nothing to fill — every detected field already has a value 🎉');
      jafLog('info', 'Vision AI: SKIPPED — 0 unfilled fields, nothing for the AI to answer');
      return { ok: true, filled: 0 };
    }
    jafLog('info', `Vision AI: START — ${unfilledTargets.length} unfilled field(s): ` +
      unfilledSummaries.map((s) => s.label).join(' | ').slice(0, 300));
    if (widget) widget.setBusy(`Capturing screenshot & analyzing ${unfilledTargets.length} field${unfilledTargets.length > 1 ? 's' : ''} with Vision AI\u2026`);

    let screenshotDataUrl = null;
    try {
      // Already downscaled/re-encoded by the background worker.
      const shotRes = await extApi.runtime.sendMessage({ type: 'capture-tab-screenshot' });
      if (shotRes && shotRes.ok && shotRes.dataUrl) {
        screenshotDataUrl = shotRes.dataUrl;
        jafLog('ok', `Vision AI: screenshot captured (~${Math.round(screenshotDataUrl.length / 1024)} KB after downscale)`);
      } else {
        jafLog('skip', 'Vision AI: screenshot capture failed — ' + ((shotRes && shotRes.error) || 'no data') + ' (continuing text-only)');
      }
    } catch (e) {
      jafLog('skip', 'Vision AI: screenshot capture threw: ' + (e && e.message ? e.message : String(e)) + ' (continuing text-only)');
      console.warn('[JAF] Screenshot capture notice:', e);
    }

    const messages = globalThis.PromptLib.buildVisionAssistMessages(unfilledSummaries, profile, screenshotDataUrl);

    try {
      const resp = await extApi.runtime.sendMessage({
        type: 'llm.complete',
        payload: { messages, settings: settings.llm },
      });
      if (widget) widget.setBusy('');
      if (!resp || !resp.ok) {
        W.toast('Vision AI error: ' + ((resp && resp.error) || 'unknown'));
        jafLog('error', 'Vision AI: LLM request failed — ' + ((resp && resp.error) || 'unknown'));
        return { ok: false, error: (resp && resp.error) || 'unknown' };
      }
      const content = String(resp.content || '').trim();
      const parsed = globalThis.PromptLib.parseVisionAnswers(content);
      const answers = parsed.answers || [];
      jafLog(answers.length ? 'ok' : 'skip', `Vision AI: model returned ${answers.length} answer(s)` +
        (answers.length ? ': ' + answers.map((a) => `"${String(a.label || a.index)}" ← "${String(a.value || '').slice(0, 40)}"`).join(', ').slice(0, 400) : ' — check the model supports vision input'));
      let visionFilled = 0;

      for (let idx = 0; idx < unfilledTargets.length; idx++) {
        const target = unfilledTargets[idx];
        const label = target.label || target.labelKey || '';
        // Find the answer for THIS field: exact index match first (the field
        // list order is authoritative), then a strict label match. Loose
        // option-matching here sends "notice period" answers to "current
        // salary" — different questions, 3 shared words.
        let ans = answers.find((a) => a.index === idx + 1);
        if (!ans) {
          ans = answers.find(
            (a) => a.label && (D.matchesOptionStrict(label, a.label) || S.normalizeText(label) === S.normalizeText(a.label))
          );
        }
        if (!ans || !ans.value || globalThis.PromptLib.isNeedsInput(ans.value)) continue;
        const val = String(ans.value).trim().replace(/^[\"']|[\"']$/g, '');
        if (!val) continue;
        let filledOne = false;
        if (target.radios) {
          filledOne = D.fillRadioGroup(target, val);
          if (filledOne && settings.autofill.highlight) target.radios.forEach((r) => D.highlight(r));
        } else if (target.boxes) {
          filledOne = D.fillCheckboxGroup(target, val);
          if (filledOne && settings.autofill.highlight) target.boxes.forEach((b) => D.highlight(b.el));
        } else if (target.el) {
          filledOne = await (D.fillElementAsync
            ? D.fillElementAsync(target.el, val, { human: !settings || !settings.autopilot || settings.autopilot.humanize !== false })
            : Promise.resolve(D.fillElement(target.el, val)));
          if (filledOne && settings.autofill.highlight) D.highlight(target.el);
        }
        if (filledOne) {
          visionFilled++;
          jafLog('ok', `Vision AI: "${label}" ← "${val.slice(0, 60)}"`);
          await St.saveMemoryEntry({
            labelKey: S.normalizeText(label || ans.label),
            label: label || ans.label,
            value: val,
            source: 'ai-vision',
          });
        } else {
          jafLog('error', `Vision AI: could not apply "${val.slice(0, 40)}" to "${label}" (no matching option?)`);
        }
      }

      memory = await St.getMemory();
      scan();
      // Fields that live in iframes: broadcast the same vision answers down
      // (Workday/Greenhouse render the real form in a cross-origin iframe —
      // a top-frame screenshot sees it, so the answers apply there too).
      if (isTopFrame) {
        const childRes = await broadcastAction('vision-apply', { answers, labels: unfilledSummaries.map((s) => s.label) });
        if ((childRes && childRes.filled) || 0 > 0) {
          jafLog('ok', `Vision AI: iframes filled ${(childRes && childRes.filled) || 0} more field(s)`);
          visionFilled += (childRes && childRes.filled) || 0;
        }
      }
      if (visionFilled > 0) {
        W.toast(`Vision AI answered & filled ${visionFilled} field${visionFilled > 1 ? 's' : ''}!`);
      } else {
        W.toast('Vision AI found no additional answers — review the summary');
      }
      W.showAiVisionModal(parsed.summary || content, () => {
        _answerQuestions().then(() => scan());
      });
      return { ok: true, filled: visionFilled, content };
    } catch (err) {
      if (widget) widget.setBusy('');
      W.toast('Vision AI error: ' + (err && err.message ? err.message : String(err)));
      return { ok: false, error: String(err) };
    }
  }

  /*
   * Apply vision answers to THIS frame's fields. The top frame captures one
   * screenshot of the whole page (iframes included), asks the LLM once, then
   * fans the resulting answers out to every frame through the bridge.
   */
  async function applyVisionAnswers(answers, labels) {
    let n = 0;
    for (let idx = 0; idx < (labels || []).length; idx++) {
      const label = labels[idx] || '';
      const target = findVisionTargetByLabel(label);
      if (!target) continue;
      let ans = (answers || []).find((a) => a.index === idx + 1);
      if (!ans) {
        ans = (answers || []).find(
          (a) => a.label && (D.matchesOptionStrict(label, a.label) || S.normalizeText(label) === S.normalizeText(a.label))
        );
      }
      if (!ans || !ans.value || globalThis.PromptLib.isNeedsInput(ans.value)) continue;
      const val = String(ans.value).trim().replace(/^[\"']|[\"']$/g, '');
      if (!val) continue;
      let filledOne = false;
      if (target.radios) {
        filledOne = D.fillRadioGroup(target, val);
        if (filledOne && settings.autofill.highlight) target.radios.forEach((r) => D.highlight(r));
      } else if (target.boxes) {
        filledOne = D.fillCheckboxGroup(target, val);
        if (filledOne && settings.autofill.highlight) target.boxes.forEach((b) => D.highlight(b.el));
      } else if (target.el) {
        filledOne = D.fillElement(target.el, val);
        if (filledOne && settings.autofill.highlight) D.highlight(target.el);
      }
      if (filledOne) {
        n++;
        jafLog('ok', `Vision AI (iframe): "${label}" ← "${val.slice(0, 60)}"`);
        await St.saveMemoryEntry({
          labelKey: S.normalizeText(label || ans.label),
          label: label || ans.label,
          value: val,
          source: 'ai-vision',
        });
      }
    }
    if (n) {
      memory = await St.getMemory();
      scan();
    }
    return n;
  }

  /* This frame's unfilled row whose label best matches `label`. */
  function findVisionTargetByLabel(label) {
    const nl = S.normalizeText(label);
    if (!nl) return null;
    let best = null;
    let bestScore = 0;
    const consider = (t) => {
      const tl = S.normalizeText(t.label || t.labelKey || '');
      if (!tl) return;
      if (tl === nl) { best = t; bestScore = 1; return; }
      const sim = S.labelSimilarity(nl, tl);
      if (sim > bestScore) { best = t; bestScore = sim; }
    };
    for (const f of fields) {
      if (f.sensitive || f.kind === 'consent' || f.kind === 'resume' || f.kind === 'search') continue;
      if (!shouldFill(f.el, settings.autofill.overwrite)) continue;
      consider(f);
    }
    for (const g of radioGroups) {
      if (g.sensitive) continue;
      if (g.radios && g.radios.some((r) => r.checked) && !settings.autofill.overwrite) continue;
      consider(g);
    }
    for (const g of checkboxGroups) {
      if (g.sensitive) continue;
      if (g.boxes && g.boxes.some((b) => b.el.checked) && !settings.autofill.overwrite) continue;
      consider(g);
    }
    return bestScore >= 0.5 ? best : null;
  }

  async function answerQuestions() {
    const blockedAi = blockedHere();
    if (blockedAi) {
      jafLog('skip', `ai-answer: SKIP — ${blockedAi.reason}`);
      return { filled: 0, skipped: 0, error: 'blocked', reason: blockedAi.reason };
    }
    if (!isEnabled()) return { filled: 0, skipped: 0, error: 'disabled' };
    const local = await _answerQuestions();
    if (!isTopFrame) return local;
    const childRes = await broadcastAction('ai-answer', {}, 40000);
    const filled = local.filled + (childRes.filled || 0);
    const skipped = local.skipped + (childRes.skipped || 0);
    if (filled) W.toast(`AI answered ${filled} question${filled > 1 ? 's' : ''}`);
    return { filled, skipped };
  }

  /* ------------------------------ widget wiring ------------------------------ */

  function isChildRow(r) {
    return !!(r && r.framePath && r.framePath !== framePath);
  }

  function handleFillField(r) {
    if (isChildRow(r)) {
      sendActionToPath(r.framePath, 'fill-one', { rowId: r.rowId });
      return;
    }
    fillOne(r);
  }

  async function handleAiField(r) {
    if (isChildRow(r)) {
      await sendActionToPath(r.framePath, 'ai-one', { rowId: r.rowId });
      scan();
      return;
    }
    answerOne(r);
  }

  /*
   * "Answer" in the widget: the user types the value once.
   *
   * It fills the field immediately and is stored against that exact question
   * (labelKey), so the same question fills itself next time — no model involved.
   * This is the path for anything the CV cannot know: a site-specific question,
   * "Province", a board's own wording of a field. The answer is not shared with
   * a merely similar question (SchemaLib.sameQuestionLabel), so teaching
   * "Years of experience with Python" never answers the Java one.
   */
  async function teachField(r, value) {
    const text = String(value == null ? '' : value).trim();
    if (!text) return 0;
    const label = String(r.label || r.labelKey || '').trim();
    if (!label) {
      W.toast('This field has no label — JobHunter cannot remember an answer without one');
      return 0;
    }
    /* Even a deliberate answer is checked: "diididi" typed by hand is still not
     * an answer, and it would come back on every application that asks this. */
    const junk = junkAnswer(text);
    if (junk) {
      W.toast(`Not saved — "${text.slice(0, 20)}" is ${junk}`);
      jafLog('skip', `taught value refused for "${label.slice(0, 40)}": ${junk}`);
      return 0;
    }
    const badQuestion = junkLabel(label);
    if (badQuestion) {
      W.toast(`Not saved — the question "${label.slice(0, 20)}" is ${badQuestion}`);
      jafLog('skip', `taught question refused: "${label.slice(0, 40)}" is ${badQuestion}`);
      return 0;
    }
    let filled = 0;
    if (r.el && D.fillElement(r.el, text)) {
      filledByUs.add(r.el);
      if (settings && settings.autofill && settings.autofill.highlight) D.highlight(r.el);
      filled = 1;
    }
    await St.saveMemoryEntry({
      labelKey: S.normalizeText(label),
      label,
      value: text,
      source: 'user',
    });
    memory = await St.getMemory();
    jafLog('ok', `taught "${label.slice(0, 60)}" = "${text.slice(0, 40)}"${filled ? ' (field filled)' : ' (saved, field not writable)'}`);
    W.toast(filled
      ? 'Answer saved — this question fills itself next time'
      : 'Answer saved for this question');
    scan();
    return filled;
  }

  async function handleTeachField(r, value) {
    if (isChildRow(r)) {
      const res = await sendActionToPath(r.framePath, 'teach-one', { rowId: r.rowId, value });
      scan();
      return (res && res.filled) || 0;
    }
    return teachField(r, value);
  }

  async function handleLearnField(r) {
    let n = 0;
    if (isChildRow(r)) {
      const res = await sendActionToPath(r.framePath, 'learn-one', { rowId: r.rowId });
      n = (res && res.learned) || 0;
    } else {
      n = await learnField(r);
    }
    if (n) {
      W.toast('Learned — will auto-fill next time');
      scan();
    } else {
      W.toast('Nothing to learn here — type an answer first');
    }
  }

  function createWidget() {
    return W.createWidget({
      pos: settings.widgetPos,
      onFill: () => {
        fillAll().catch((err) => {
          console.error('JobHunter fill failed:', err);
          W.toast('Fill failed — try re-scan (↻) or reload the page');
        });
      },
      onAi: () => answerQuestions(),
      onVision: () => askVisionAssist(),
      onLearn: () => learnAll(),
      onRescan: () => scan(),
      onOptions: () => extApi.runtime.sendMessage({ type: 'open-options' }),
      onToggleLearn: (on) => setLearn(on),
      onBlockSite: () => blockSite(),
      onMove: (pos) => saveWidgetPos(pos),
      onFillField: (r) => handleFillField(r),
      onAiField: (r) => handleAiField(r),
      onLearnField: (r) => handleLearnField(r),
      onTeachField: (r, value) => handleTeachField(r, value),
    });
  }

  /* ------------------------------ site controls ------------------------------ */

  function blockSite() {
    const host = location.hostname || location.host || '';
    if (!host) return;
    settings.blockedSites = settings.blockedSites || [];
    if (!settings.blockedSites.includes(host)) settings.blockedSites.push(host);
    St.setSettings(settings);
    /* A block must stop everything now: observers, pending captures, auto-fill,
     * widget and any explicit opt-in from earlier on this page. */
    userAskedHere = false;
    activePicker = null;
    pendingCaptures.forEach((timer) => clearTimeout(timer));
    pendingCaptures.clear();
    stopWatching();
    W.toast(`JobHunter disabled on ${host}`);
  }

  function toggleEnabled() {
    if (!settings) return;
    settings.autofill.enabled = !settings.autofill.enabled;
    St.setSettings(settings);
    if (!settings.autofill.enabled) {
      // Remove widget and observers when turning off.
      if (widget) {
        if (widget.root) widget.root.remove();
        widget = null;
      }
      W.toast('JobHunter turned off');
    } else {
      W.toast('JobHunter turned on');
      reloadData().then(() => {
        if (isBlockedSite()) {
          stopWatching();
          return;
        }
        if (activeHere() && hasCandidates()) {
          widget = createWidget();
        }
        if (activeHere()) startWatching({ autoFill: false });
        attachLearning();
        scan();
      });
    }
  }

  /* ------------------------------ init ------------------------------ */

  function debounce(fn, ms) {
    let t = null;
    return (...args) => {
      clearTimeout(t);
      t = setTimeout(() => fn(...args), ms);
    };
  }

  function init() {
    initReady = reloadData().then(() => {
      // Child frames announce themselves so the parent can bind a path for
      // them (cross-origin frames can't read each other's DOM, so all
      // coordination happens over postMessage).
      if (!isTopFrame) {
        postUp({ __jaf: MSG, type: 'hello', path: framePath });
      } else {
        bindChildren();
      }
      if (!isEnabled()) {
        // When disabled, still allow toggle messages and site blocking,
        // but do not scan, fill, learn, or observe the page.
        return;
      }
      /*
       * Automatic work is restricted to job pages (see jobPageHere). Everywhere
       * else the page is left completely alone: no observer, no scan, no widget,
       * no on-load fill. The message listener stays live above, so a press in the
       * popup still works on this tab.
       */
      if (!activeHere()) {
        jafLog('skip', `idle — ${idleReason()}`);
        /*
         * A single-page app can turn this tab into a job page WITHOUT a
         * reload: LinkedIn's job list swaps the address to /jobs/view/… and
         * draws the posting (and its Easy Apply modal) beside the list. The
         * old code decided once at load and then stayed idle for the life of
         * the tab — no scan, no widget, 0 fields in the popup, and “Nothing to
         * learn” on a form full of answers. Keep watching the address so the
         * tab wakes up when it becomes a job page.
         */
        watchUrlChanges();
        return;
      }
      watchUrlChanges();
      startWatching();
    });
    return initReady;
  }

  /* ---------------------- automatic work lifecycle ----------------------
   * The observer, the learning hooks and the first scan were written straight
   * into init(), so they could only ever start once, at load. They live here
   * now, so a client-side navigation into a job page can start them late and a
   * navigation away can stop them.
   */

  let watching = false;
  let pageObservers = [];
  let lastFieldCount = 0;

  /* Ignore mutations inside our own widget/toasts — without this guard, every
   * render/toast re-triggers the observer and we rescan in an endless 900 ms
   * loop for the whole page lifetime. */
  function isOwnMutation(m) {
    const t = m.target;
    if (!t || t.nodeType !== 1) return true;
    const root = widget && widget.root;
    return (
      t.id === 'jaf-root' ||
      (root && (t === root || root.contains(t))) ||
      (t.classList && t.classList.contains('jaf-toast'))
    );
  }

  function rescan(mutations) {
    if (mutations && mutations.length && mutations.every(isOwnMutation)) return;
    if (!hasCandidates()) return;
    const prevSig = lastFieldSig;
    scan();
    lastFieldCount = fields.length + radioGroups.length;
    // Auto-fill when a NEW form appears (a wizard step), even if it has the
    // same number of fields as the old step. The signature only changes when
    // the questions or field names do, so filling cannot loop on our own DOM
    // change. A short cooldown still protects busy SPA pages.
    if (settings && settings.autofill && settings.autofill.onLoad && lastFieldSig && lastFieldSig !== prevSig) {
      const now = Date.now();
      if (now - lastAutoFillAt < 1200) return;
      lastAutoFillAt = now;
      fillAll(true).then((n) => {
        if (n) W.toast(`JobHunter filled ${n} field${n > 1 ? 's' : ''} — review before submitting`);
      }).catch(() => {});
    }
  }

  const debouncedRescan = debounce(rescan, 900);

  /* Attach the observer, learn from the page and scan. Safe to call twice. */
  function startWatching(opts) {
    if (watching || isBlockedSite()) return;
    const autoFill = !opts || opts.autoFill !== false;
    watching = true;
    attachLearning();
    const observeRoot = (root) => {
      try {
        const obs = new MutationObserver(debouncedRescan);
        obs.observe(root, { childList: true, subtree: true });
        pageObservers.push(obs);
      } catch (_) {}
    };
    observeRoot(document.documentElement);
    // Shadow roots: widgets add/remove fields inside their shadow tree when
    // you navigate wizard steps, so watch each discovered root too.
    for (const r of D.collectRoots(document)) observeRoot(r);

    if (hasCandidates() || !isTopFrame) {
      scan();
      if (isTopFrame && autoFill && settings.autofill.onLoad) {
        lastAutoFillAt = Date.now();
        setTimeout(() => {
          fillAll(true).then((n) => {
            if (n) W.toast(`JobHunter filled ${n} field${n > 1 ? 's' : ''} — review before submitting`);
          }).catch(() => {});
        }, 700);
        if (settings.autofill.autoAnswerAI && settings.llm.enabled && settings.llm.model) {
          setTimeout(() => answerQuestions(), 1800);
        }
      }
    }
  }

  /*
   * An explicit press (popup Fill / Learn / AI) opts this page in on ANY page
   * that is not blocked. It must also start the learning hooks: on a page the
   * job-page gate does not recognise, init() left them off, so answers typed
   * after a Fill were never remembered and the next form came up blank.
   */
  function ensureUserWatching() {
    if (!isEnabled() || blockedHere()) return;
    if (!watching) startWatching({ autoFill: false });
    else attachLearning();
  }

  /* The tab left the job page (or got blocked): stop looking and clear the stale
   * rows, so the popup and the widget never show another page's fields. */
  function stopWatching() {
    if (!watching) return;
    watching = false;
    for (const obs of pageObservers) { try { obs.disconnect(); } catch (_) {} }
    pageObservers = [];
    fields = [];
    radioGroups = [];
    checkboxGroups = [];
    lastFieldCount = 0;
    lastRenderSig = '';
    if (widget) {
      try { widget.root.remove(); } catch (_) {}
      widget = null;
    }
  }

  /*
   * Address watch. LinkedIn's two-pane jobs view opens a posting by client-side
   * routing: the address becomes /jobs/view/<id> and the posting (plus its
   * Easy Apply modal) is drawn into the page, with no reload and therefore no
   * fresh init(). Nothing in the extension used to notice, so it stayed idle on
   * a page it should fill and learn on. pushState/replaceState are wrapped, and
   * a slow poll covers the SPAs that swap content without touching history.
   */
  let lastSeenUrl = '';
  let urlWatchStarted = false;

  function checkUrlChange() {
    if (location.href === lastSeenUrl) return;
    lastSeenUrl = location.href;
    if (!settings || !isEnabled()) return;
    if (activeHere()) {
      startWatching();
      scan();
      return;
    }
    if (watching) {
      stopWatching();
      jafLog('skip', `idle — ${idleReason()}`);
    }
  }

  function watchUrlChanges() {
    if (urlWatchStarted) return;
    urlWatchStarted = true;
    lastSeenUrl = location.href;
    try {
      for (const name of ['pushState', 'replaceState']) {
        const original = history[name];
        if (typeof original !== 'function') continue;
        history[name] = function () {
          const out = original.apply(this, arguments);
          try { checkUrlChange(); } catch (_) {}
          return out;
        };
      }
    } catch (_) {}
    window.addEventListener('popstate', checkUrlChange);
    window.addEventListener('hashchange', checkUrlChange);
    setInterval(checkUrlChange, 1500);
  }

  /* ------------------------------ login walls ------------------------------ */
  /*
   * Logins are the ONE place JobHunter touches a password field, and only when
   * the user asks for that specific site (popup → Log in). The value comes from
   * the encrypted vault in the background (lib/credentials.js), is never given to
   * the fill engine's profile/memory, is never sent to a model, and is only
   * submitted when the caller explicitly passes submit:true.
   *
   * This is also why the extension still refuses to read Opera's/Chrome's own
   * saved passwords: no such API exists for extensions, and the vault is the
   * supported path.
   */

  function isVisibleEl(el) {
    if (!el) return false;
    if (typeof D.isVisible === 'function') return D.isVisible(el);
    const r = el.getBoundingClientRect ? el.getBoundingClientRect() : null;
    return !!(r && r.width > 0 && r.height > 0);
  }

  /** The password box plus the username box and submit control that belong with it. */
  function detectLoginFields() {
    const passwords = Array.from(document.querySelectorAll('input[type="password"]')).filter(isVisibleEl);
    const password = passwords.find((el) => !el.disabled && !el.readOnly) || passwords[0] || null;

    let username = null;
    let submit = null;
    if (password) {
      const scope = password.form || document;
      username = Array.from(scope.querySelectorAll(
        'input[type="email"], input[type="text"], input[type="tel"], ' +
        'input[autocomplete="username"], input[name*="user" i], input[name*="email" i], ' +
        'input[id*="user" i], input[id*="email" i]'
      )).find((el) => el !== password && isVisibleEl(el) && !el.disabled && !el.readOnly) || null;

      submit = Array.from(scope.querySelectorAll('button, input[type="submit"]'))
        .filter(isVisibleEl)
        .find((el) => /log\s*in|sign\s*in|submit|continue|next/i.test(
          `${el.textContent || ''} ${el.value || ''} ${el.id || ''} ${el.name || ''}`
        )) || null;
    }

    return { password, username, submit };
  }

  function loginStatus() {
    const d = detectLoginFields();
    return {
      ok: true,
      host: location.hostname,
      isLogin: !!d.password,
      usernameFound: !!d.username,
      usernamePreFilled: !!(d.username && d.username.value),
      submitFound: !!d.submit,
    };
  }

  /* Fill the credentials the background handed over. Never logs the values. */
  function applyLogin(creds, submit) {
    const d = detectLoginFields();
    if (!d.password) return { ok: false, error: 'no password field on this page' };

    const out = { ok: true, host: location.hostname, usernameFilled: false, passwordFilled: false, submitted: false };
    /*
     * Everything the fill engine logs while a credential is being typed is
     * redacted (lib/jaflog.js). The engine logs the value it set, which would
     * otherwise write the password into the log ring buffer in storage.local.
     */
    const redact = (fn) => (globalThis.JafLog && globalThis.JafLog.withRedaction
      ? globalThis.JafLog.withRedaction(fn)
      : fn());
    redact(() => {
      if (d.username && creds.username) out.usernameFilled = !!D.fillElement(d.username, creds.username);
      out.passwordFilled = !!D.fillElement(d.password, creds.password);
    });

    if (!out.passwordFilled) {
      return { ok: false, error: 'the password field would not accept a value', host: location.hostname };
    }

    if (submit) {
      const control = d.submit;
      if (!control) {
        return Object.assign(out, { ok: false, error: 'no sign-in button found to submit with', submitted: false });
      }
      try {
        control.click();
        out.submitted = true;
      } catch (e) {
        return Object.assign(out, { ok: false, error: 'could not press the sign-in button: ' + ((e && e.message) || e) });
      }
    }
    return out;
  }

  /* ------------------------------ messages ------------------------------ */

  const onMessageHandler = (msg, sender, sendResponse) => {
    // Every frame reloads its own data when settings change, but only the
    // top frame responds to (and coordinates) the rest.
    switch (msg && msg.type) {
      /* Read-only field report for the console's page test. Answered from any
       * frame; the top frame is the one the console asks. */
      case 'probe-fields': {
        /* Only the top frame answers. `chrome.tabs.sendMessage` with no frameId
         * reaches every frame, so on a page with a reCAPTCHA or an analytics
         * iframe the console was handed *that* frame's empty report (a live
         * Greenhouse form: 12 inputs on the page, "0 rows detected"). The top
         * document is the page the user is looking at. */
        if (!isTopFrame) return false;
        if (isBlockedSite()) {
          sendResponse({ ok: false, rows: [], error: 'blocked', reason: `${location.hostname || 'this site'} is on the block list` });
          return false;
        }
        (initReady || Promise.resolve()).then(() => {
          try { sendResponse(probeFields()); } catch (e) { sendResponse({ ok: false, error: (e && e.message) || String(e) }); }
        });
        return true;
      }
      case 'settings-updated': {
        reloadData().then(() => {
          // A newly blocked site stops at once: observers, captures, auto-fill
          // and the widget all go, so nothing keeps running on it.
          if (isBlockedSite()) {
            userAskedHere = false;
            activePicker = null;
            pendingCaptures.forEach((timer) => clearTimeout(timer));
            pendingCaptures.clear();
            stopWatching();
            if (isTopFrame) sendResponse({ ok: true, blocked: true });
            return;
          }
          if (!isEnabled()) {
            stopWatching();
            if (isTopFrame) sendResponse({ ok: true });
            return;
          }
          // Unblocked again (or other settings changed): start watching when
          // this page may run, and refresh a running watcher's hooks.
          if (!watching && activeHere()) startWatching({ autoFill: false });
          scan();
          if (isTopFrame) sendResponse({ ok: true });
        });
        return isTopFrame;
      }
      case 'toggle-enabled': {
        if (!isTopFrame) {
          // Keep child frames in sync when the master switch flips.
          reloadData().then(() => scan());
          return false;
        }
        (initReady || Promise.resolve()).then(() => {
          toggleEnabled();
          sendResponse({ ok: true, enabled: settings ? settings.autofill.enabled : false });
        });
        return true;
      }
    }
    if (!isTopFrame) return false;

    switch (msg && msg.type) {
      case 'ping':
        sendResponse({ ok: true });
        return false;
      case 'scan':
        (initReady || Promise.resolve()).then(() => {
          scan();
          sendResponse(counts());
        }).catch((e) => sendResponse({ error: (e && e.message) || String(e) }));
        return true;
      case 'fill': {
        /* An explicit press is the user's opt-in on this page. */
        userAskedHere = true;
        (initReady || Promise.resolve()).then(() => {
          ensureUserWatching();
          return fillAll();
        }).then((n) => sendResponse({ filled: n, profileCount: profileValues().length }))
          .catch((e) => {
            jafLog('error', `fill message failed: ${(e && e.message) || e}`);
            sendResponse({ filled: 0, profileCount: profileValues().length, error: (e && e.message) || String(e) });
          });
        return true; // async
      }
      case 'ai-answer': {
        userAskedHere = true;
        (initReady || Promise.resolve()).then(() => {
          ensureUserWatching();
          return answerQuestions();
        }).then((r) => sendResponse(r || {}))
          .catch((e) => sendResponse({ filled: 0, error: (e && e.message) || String(e) }));
        return true; // async
      }
      case 'vision-assist': {
        userAskedHere = true;
        (initReady || Promise.resolve()).then(() => {
          ensureUserWatching();
          return askVisionAssist();
        }).then((r) => sendResponse(r || {}))
          .catch((e) => sendResponse({ ok: false, error: (e && e.message) || String(e) }));
        return true; // async
      }
      case 'toggle-widget': {
        userAskedHere = true;
        (initReady || Promise.resolve()).then(() => {
          ensureUserWatching();
          if (widget) widget.toggle();
          else if (hasCandidates()) scan();
          sendResponse({ ok: true });
        }).catch((e) => sendResponse({ ok: false, error: (e && e.message) || String(e) }));
        return true;
      }
      case 'learn': {
        userAskedHere = true;
        (initReady || Promise.resolve()).then(() => {
          ensureUserWatching();
          return learnAll();
        }).then((n) => sendResponse({ learned: n }))
          .catch((e) => {
            jafLog('error', `learn message failed: ${(e && e.message) || e}`);
            sendResponse({ learned: 0, error: (e && e.message) || String(e) });
          });
        return true; // async
      }
      /* Is this page a sign-in wall? (popup asks before offering Log in) */
      case 'login-status':
        sendResponse(loginStatus());
        return false;
      /* Type the credentials the background read from the vault. The password
       * only ever travels from the vault to this one page. */
      case 'autofill-login': {
        /* A blocked host never receives a credential, whatever the popup did. */
        if (isBlockedSite()) {
          sendResponse({ ok: false, error: 'blocked', reason: `${location.hostname || 'this site'} is on the block list` });
          return false;
        }
        const payload = (msg && msg.payload) || {};
        sendResponse(applyLogin(payload.credentials || {}, !!payload.submit));
        return false;
      }
      default:
        return false;
    }
  };

  /* ------------------------ automation action API ------------------------ */
  /*
   * Public surface for content/autopilot.js (and any future driver). Keeping
   * the actual work here means the autopilot sequences the fill engine instead
   * of re-implementing it, so detector fixes automatically reach autopilot.
   * Every entry point waits for initReady so a click-driven run that starts
   * before the first scan can't operate on an undefined profile.
   */
  globalThis.JafActions = {
    scan: () => { scan(); return counts(); },
    counts: () => counts(),
    fillAll: (silent) => (initReady || Promise.resolve()).then(() => { userAskedHere = true; ensureUserWatching(); return fillAll(silent); }),
    answerQuestions: () => (initReady || Promise.resolve()).then(() => answerQuestions()),
    learnAll: () => (initReady || Promise.resolve()).then(() => { userAskedHere = true; ensureUserWatching(); return learnAll(); }),
    learnPrefilled: () => (initReady || Promise.resolve()).then(() => learnPrefilled()),
    askVisionAssist: () => (initReady || Promise.resolve()).then(() => askVisionAssist()),
    reloadData: () => reloadData(),
    probeFields: () => probeFields(),
    hasCandidates: () => hasCandidates(),
    isBlockedSite: () => isBlockedSite(),
  };

  extApi.runtime.onMessage.addListener(onMessageHandler);
  window.__jafOnMessageHandler = onMessageHandler;

  init();
})();
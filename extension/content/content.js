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
  let profile = null;
  let memory = [];
  let widget = null;
  let lastRenderSig = ''; // signature of the last widget render (skip identical re-renders)
  let fields = [];
  let radioGroups = [];
  let checkboxGroups = [];
  let lastLearned = 0;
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
        return reloadData().then(async () => {
          scan();
          return { filled: await fillLocal(true) };
        });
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
      case 'learn-one': {
        const row = findRow(args && args.rowId);
        if (!row) return Promise.resolve({ learned: 0 });
        return learnField(row).then((n) => ({ learned: n }));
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
    return out;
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
    // Site blocked (popup/widget "Don't run on this site") → never render,
    // even if stale child-frame rows are still cached in childRows.
    if (settings && isBlockedSite()) return;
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
    else if (level === 'skip') console.warn('[JAF]', msg);
    else console.info('[JAF]', msg);
  }

  async function reloadData() {
    settings = await St.getSettings();
    profile = await St.getProfile();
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
    return (settings.blockedSites || []).some((b) => {
      const blk = String(b).trim().toLowerCase();
      if (!blk) return false;
      return host === blk || host.endsWith('.' + blk) || host.includes(blk);
    });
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
    if (isTopFrame) renderMerged();
    else scheduleRowsUp();
  }

  function counts() {
    const list = isTopFrame ? mergedRows() : [...fields, ...radioGroups, ...checkboxGroups];
    let profileN = 0, memoryN = 0, questionN = 0, unknownN = 0;
    for (const r of list) {
      if (r.kind === 'profile' || r.kind === 'select-profile' || r.kind === 'radio-profile' || r.kind === 'checkbox-profile') profileN++;
      else if (r.kind === 'memory' || r.kind === 'radio-memory' || r.kind === 'checkbox-memory') memoryN++;
      else if (r.kind === 'question') questionN++;
      else if (!r.sensitive && !/^(resume|consent|checkbox-consent)$/.test(r.kind)) unknownN++;
    }
    return {
      profile: profileN,
      memory: memoryN,
      questions: questionN,
      unknown: unknownN,
      total: list.length,
      llmConfigured: !!(settings.llm.enabled && settings.llm.endpoint && settings.llm.model),
    };
  }

  function reportBadge() {
    const c = counts();
    const n = c.profile + c.memory + c.questions;
    extApi.runtime.sendMessage({ type: 'badge', count: n }).catch(() => {});
  }

  /* ------------------------------ filling ------------------------------ */

  function shouldFill(el, overwrite) {
    if (!el || el.disabled) return false;
    // readOnly pickers AND readOnly masked date inputs (Oracle HCM) are
    // still fillable programmatically.
    if (el.readOnly && !(D.isPicker && D.isPicker(el)) && !(D.isDateField && D.isDateField(el))) return false;
    const cur = String(el.value || '').trim();
    if (!cur) return true;
    if (overwrite) return true;
    // A value that just repeats the placeholder is not a real answer.
    const ph = el.getAttribute && el.getAttribute('placeholder');
    if (ph && cur === String(ph).trim()) return true;
    // A select sitting on its placeholder option ("Please Select", "--") is
    // still empty even when the placeholder option carries a value.
    if (el.tagName === 'SELECT' && el.selectedIndex >= 0) {
      const sel = el.options[el.selectedIndex];
      if (sel) {
        const txt = String(sel.textContent || sel.text || '').trim();
        // Dashes/brackets are decorative: "-- Select --", "[ Choose ]",
        // "Please select an option…" are all placeholders.
        if (/^[-\[\s]*(please select|select|choose|please choose|select an option|none|n a|na|not selected|pick)[-\]\s.…]*$/i.test(txt)) return true;
      }
    }
    return false;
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
      // Yes/No group with no deterministic value: ask the boolean reasoner
      // (answers authorization / sponsorship / experience / education …
      // questions from CV facts) before giving up.
      if (!value) {
        const opts = D.getAvailableOptions(row);
        const isYesNo = opts.length && opts.length <= 4 && opts.every((o) => D.optionCanon(o) === 'yes' || D.optionCanon(o) === 'no');
        if (isYesNo) value = D.boolAnswerFor(row.label || row.labelKey || '', profile) || '';
      }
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
  async function fillLocal(silent) {
    if (!isEnabled()) {
      console.warn('[JAF] fillLocal: SKIP — extension is disabled');
      return 0;
    }
    if (!profile) {
      jafLog('skip', 'fillLocal: SKIP — profile is null (CV not set up in Settings → My CV)');
      return 0;
    }
    const overwrite = settings.autofill.overwrite;
    let filled = 0;
    const touched = [];

    jafLog('info', `fillLocal — scanning ${fields.length} fields, ${radioGroups.length} radio groups, overwrite=${overwrite}`);

    for (const f of fields) {
      const lbl = f.label || f.labelKey || '(no label)';
      if (f.sensitive) { jafLog('skip', `field "${lbl}" SKIP: sensitive`); continue; }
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
      if (!shouldFill(f.el, overwrite)) {
        const cur = String(f.el && f.el.value || '').trim().slice(0, 40);
        jafLog('skip', `field "${lbl}" SKIP: already filled (current="${cur}", overwrite=${overwrite})`);
        continue;
      }
      if (D.fillElement(f.el, value)) {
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
    }    for (const g of radioGroups) {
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
        jafLog('ok', `radio "${g.label}" OK: selected "${value}"`);
        filled++;
        touched.push(...g.radios);
      } else {
        jafLog('error', `radio "${g.label}" ERROR: fillRadioGroup returned false for "${value}"`);
      }
    }
    for (const g of checkboxGroups) {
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
        jafLog('ok', `checkbox "${g.label}" OK: ${wantsOff ? 'unchecked' : 'checked'} (answer: "${String(value).slice(0, 40)}")`);
        filled++;
        touched.push(...g.boxes.map((b) => b.el));
      } else {
        jafLog('error', `checkbox "${g.label}" ERROR: fillCheckboxGroup returned false for "${value}"`);
      }
    }

    // Fallback: check if there is an unattached resume file input on the page (Greenhouse etc.)
    if (D.fillResumeUpload) {
      try {
        const resumeInput = document.querySelector('input[type="file"][id*="resume" i], input[type="file"][name*="resume" i], input[type="file"][data-qa*="resume" i], #resume_fieldset input[type="file"], [class*="resume" i] input[type="file"]');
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
  async function fillAll(silent) {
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
    const n2 = await fillLocal(true /* silent */);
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
   * - pagehide flushes the pending capture when the user submits/closes,
   *   so the last answer they typed is never lost.
   * The manual Learn buttons (widget + popup) always work, independent of
   * the "Learn my answers" checkbox.
   */
  let pendingCaptureEl = null;
  let captureTimer = null;

  function scheduleCapture(el) {
    if (!el || el.nodeType !== 1) return;
    const tag = el.tagName;
    if (tag !== 'INPUT' && tag !== 'TEXTAREA' && tag !== 'SELECT') return;
    const type = String(el.type || '').toLowerCase();
    if (type === 'password' || type === 'checkbox' || type === 'radio') return;
    if ((el.getAttribute('autocomplete') || '').includes('password')) return;
    if (window.__jafFilling) return; // our own programmatic fill
    pendingCaptureEl = el;
    clearTimeout(captureTimer);
    captureTimer = setTimeout(() => capture(el), 1000);
  }

  function attachLearning() {
    // Focus events are composed: for a field inside a shadow root,
    // e.target is retargeted to the host element. composedPath()[0] is
    // the real field the user just left.
    document.addEventListener(
      'focusout',
      (e) => {
        if (!settings || !settings.autofill.learn) return;
        const path = e.composedPath ? e.composedPath() : null;
        scheduleCapture(path && path.length ? path[0] : e.target);
      },
      true
    );
    document.addEventListener(
      'change',
      (e) => {
        if (!settings || !settings.autofill.learn) return;
        const path = e.composedPath ? e.composedPath() : null;
        scheduleCapture(path && path.length ? path[0] : e.target);
      },
      true
    );
    window.addEventListener('pagehide', () => {
      if (captureTimer && pendingCaptureEl) {
        clearTimeout(captureTimer);
        doCapture(pendingCaptureEl); // fire immediately — timers won't run during unload
      }
    });
  }

  function capture(el) {
    clearTimeout(captureTimer);
    captureTimer = setTimeout(() => doCapture(el), 1000);
  }

  async function doCapture(el) {
    const label = D.getLabelFor(el);
    const value = (el.value || '').trim();
    if (!label || !value) return;
    if (S.isSensitiveLabel(label)) return;
    if (S.isSensitiveLabel(value)) return;
    const now = Date.now();
    if (now - lastLearned < 300) return;
    lastLearned = now;
    await St.saveMemoryEntry({ labelKey: S.normalizeText(label), label, value, source: 'captured' });
    memory = await St.getMemory();
  }

  /* ------------------------------ manual learning ------------------------------ */

  /* Save the current value of one detected field into the answer memory. */
  async function learnField(row) {
    const label = row.label || row.labelKey || '';
    if (!label) return 0;
    if (S.isSensitiveLabel(label)) return 0;
    let value = '';
    if (row.radios) {
      const checked = row.radios.find((r) => r.checked);
      if (checked) {
        const lab = checked.closest('label');
        value = lab ? D.stripControlText(lab) : String(checked.value || '');
      }
    } else if (row.boxes) {
      const picked = (row.boxes || []).filter((b) => b.el.checked).map((b) => b.text || b.el.value || 'Yes');
      value = picked.join(', ');
      if (!picked.length) return 0;
    } else if (row.el) {
      value = row.el.isContentEditable ? String(row.el.textContent || '') : String(row.el.value || '');
    }
    value = String(value || '').trim();
    if (!value || S.isSensitiveLabel(value)) return 0;
    await St.saveMemoryEntry({ labelKey: S.normalizeText(label), label, value, source: 'learned' });
    memory = await St.getMemory();
    return 1;
  }

  /* Learn every answer typed into THIS frame's fields. */
  async function learnLocalAll() {
    let n = 0;
    for (const f of fields) {
      if (f.sensitive) continue;
      n += await learnField(f);
    }
    for (const g of radioGroups) {
      if (g.sensitive) continue;
      n += await learnField(g);
    }
    for (const g of checkboxGroups) {
      if (g.sensitive) continue;
      n += await learnField(g);
    }
    return n;
  }

  /* Learn everything, including answers typed inside iframes. */
  async function learnAll() {
    const n = await learnLocalAll();
    if (!isTopFrame) return n;
    const childRes = await broadcastAction('learn-all', {}, 8000);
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
    const messages = globalThis.PromptLib.buildCoverLetterPrompt(title, company, profile);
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
      ? globalThis.PromptLib.buildChoiceQuestionMessages(question, options, profile)
      : globalThis.PromptLib.buildQuestionMessages(
          question,
          profile,
          findSimilarAnswer(question)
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

    /** Helper: collect all targets that are still unfilled right now.
     *  AI never re-answers a field that already has a value — even with
     *  overwrite on — otherwise a generic model answer could clobber the
     *  user's profile data (e.g. "First Name" ← "No"). */
    function collectUnfilledTargets() {
      const list = [];
      for (const f of fields) {
        if (f.sensitive || f.kind === 'consent' || f.kind === 'resume') continue;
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
    function applyAiValue(target, val) {
      if (!val) return false;
      if (target.radios) return D.fillRadioGroup(target, val);
      if (target.boxes) return D.fillCheckboxGroup(target, val);
      if (target.el) return D.fillElement(target.el, val);
      return false;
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

      const batchMessages = globalThis.PromptLib.buildBatchQuestionMessages(batchList, profile);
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
          if (applyAiValue(target, val)) {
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
        if (applyAiValue(target, content)) {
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
        if (applyAiValue(target, content)) {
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
      if (f.sensitive || f.kind === 'consent' || f.kind === 'resume') continue;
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
          filledOne = D.fillElement(target.el, val);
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
      if (f.sensitive || f.kind === 'consent' || f.kind === 'resume') continue;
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
    });
  }

  /* ------------------------------ site controls ------------------------------ */

  function blockSite() {
    const host = location.hostname || location.host || '';
    if (!host) return;
    settings.blockedSites = settings.blockedSites || [];
    if (!settings.blockedSites.includes(host)) settings.blockedSites.push(host);
    St.setSettings(settings);
    W.toast(`JobHunter disabled on ${host}`);
    if (widget && widget.root) widget.root.remove();
    widget = null;
    lastRenderSig = '';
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
        if (hasCandidates()) {
          widget = createWidget();
        }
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
      attachLearning();

      // Re-scan when the DOM changes (SPAs, multi-step forms).
      // Ignore mutations inside our own widget/toasts — without this guard,
      // every render/toast re-triggers the observer and we rescan in an
      // endless 900ms loop for the whole page lifetime.
      const isOwnMutation = (m) => {
        const t = m.target;
        if (!t || t.nodeType !== 1) return true;
        const root = widget && widget.root;
        return (
          t.id === 'jaf-root' ||
          (root && (t === root || root.contains(t))) ||
          (t.classList && t.classList.contains('jaf-toast'))
        );
      };
      let lastFieldCount = 0;
      const rescan = debounce((mutations) => {
        if (mutations && mutations.length && mutations.every(isOwnMutation)) return;
        if (hasCandidates()) {
          const prevCount = lastFieldCount;
          scan();
          lastFieldCount = fields.length + radioGroups.length;
          // Only auto-fill if new fields appeared (SPA navigated to a new step).
          // Filling on every scan causes an infinite loop: fill → DOM change → scan → fill…
          if (settings && settings.autofill && settings.autofill.onLoad && lastFieldCount > prevCount) {
            // Cooldown: busy SPA pages mutate constantly, and each new step
            // re-triggering a full fill+AI pass wastes work and keeps toasting.
            const now = Date.now();
            if (now - lastAutoFillAt < 8000) return;
            lastAutoFillAt = now;
            fillAll(true).then((n) => {
              if (n) W.toast(`JobHunter filled ${n} field${n > 1 ? 's' : ''} — review before submitting`);
            });
          }
        }
      }, 900);

      // Observe a root for added/removed subtrees; forwards to the debounced rescan.
      const observeRoot = (root) =>
        new MutationObserver(rescan).observe(root, { childList: true, subtree: true });
      observeRoot(document.documentElement);

      // Shadow roots: widgets add/remove fields inside their shadow tree when
      // you navigate wizard steps, so watch each discovered root too.
      for (const r of D.collectRoots(document)) observeRoot(r);

      window.addEventListener('popstate', () => rescan());

      if (hasCandidates() || !isTopFrame) {
        scan();
        if (settings.autofill.onLoad) {
          lastAutoFillAt = Date.now();
          setTimeout(() => {
            fillAll(true).then((n) => {
              if (n) W.toast(`JobHunter filled ${n} field${n > 1 ? 's' : ''} — review before submitting`);
            });
          }, 700);
          if (settings.autofill.autoAnswerAI && settings.llm.enabled && settings.llm.model) {
            setTimeout(() => answerQuestions(), 1800);
          }
        }
      }
    });
    return initReady;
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
      case 'settings-updated': {
        reloadData().then(() => {
          // Site may have just been blocked (e.g. via the popup) — drop the
          // widget immediately instead of leaving it on screen.
          if (isTopFrame && widget && isBlockedSite()) {
            if (widget.root) widget.root.remove();
            widget = null;
            lastRenderSig = '';
          }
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
        });
        return true;
      case 'fill': {
        (initReady || Promise.resolve()).then(() => {
          fillAll().then((n) => sendResponse({ filled: n, profileCount: profileValues().length }));
        });
        return true; // async
      }
      case 'ai-answer': {
        (initReady || Promise.resolve()).then(() => {
          answerQuestions().then((r) => sendResponse(r || {}));
        });
        return true; // async
      }
      case 'vision-assist': {
        (initReady || Promise.resolve()).then(() => {
          askVisionAssist().then((r) => sendResponse(r || {}));
        });
        return true; // async
      }
      case 'toggle-widget': {
        (initReady || Promise.resolve()).then(() => {
          if (widget) widget.toggle();
          else if (hasCandidates()) scan();
          sendResponse({ ok: true });
        });
        return true;
      }
      case 'learn': {
        (initReady || Promise.resolve()).then(() => {
          learnAll().then((n) => sendResponse({ learned: n }));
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
    fillAll: (silent) => (initReady || Promise.resolve()).then(() => fillAll(silent)),
    answerQuestions: () => (initReady || Promise.resolve()).then(() => answerQuestions()),
    learnAll: () => (initReady || Promise.resolve()).then(() => learnAll()),
    askVisionAssist: () => (initReady || Promise.resolve()).then(() => askVisionAssist()),
    reloadData: () => reloadData(),
    hasCandidates: () => hasCandidates(),
    isBlockedSite: () => isBlockedSite(),
  };

  extApi.runtime.onMessage.addListener(onMessageHandler);
  window.__jafOnMessageHandler = onMessageHandler;

  init();
})();
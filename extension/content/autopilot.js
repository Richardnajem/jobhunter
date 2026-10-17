/*
 * Autopilot — drives a whole job application on *any* board.
 *
 * Flow per tab:
 *   1. classify the page (job listing vs. application form vs. neither)
 *   2. if it's a listing, click Apply (board selectors → learned selectors →
 *      visible text), wait for the form
 *   3. per step: fill from CV + Q&A memory, answer open questions with the
 *      local model, optionally fall back to a vision pass on a screenshot
 *   4. click Next/Continue and repeat, up to autopilot.maxSteps
 *   5. STOP BEFORE SUBMIT unless mode === 'full'
 *
 * Safety rules that are deliberately non-negotiable:
 *   - anything that might be the final Submit is classified as 'submit' when
 *     ambiguous, and 'submit' is never clicked outside mode 'full'
 *   - password / SSN / payment / agreement controls are never touched (the
 *     detector already refuses them; autopilot also refuses to click their
 *     neighbours when they are the only match)
 *   - every stall is logged as a structured error and turned into a lesson
 *
 * Loaded after content.js (needs globalThis.JafActions) in the TOP frame only;
 * child frames are reached through the existing frame bridge that JafActions
 * uses internally. Exposes globalThis.Autopilot.
 */
(function () {
  'use strict';

  const isTopFrame = (() => {
    try { return window.top === window; } catch (_) { return false; }
  })();

  if (!isTopFrame) {
    // Non-top frames are driven by the top frame's broadcast actions.
    globalThis.Autopilot = {
      isTopFrame: false,
      start: async () => ({ ok: false, error: 'Autopilot only runs in the top frame' }),
      stop: () => {},
      status: () => ({ running: false, phase: 'idle', steps: [] }),
      captureJob: async () => null,
    };
    return;
  }

  const St = globalThis.StorageLib;
  const JB = globalThis.JobBoards;
  const L = globalThis.LearningLib;
  const Log = globalThis.JafLog || { info() {}, ok() {}, skip() {}, error() {} };
  const SENSITIVE_RE = /password|passcode|social security|ssn|credit card|card number|cvv|security code|bank account|passport number|national id|agreement|terms|consent|signature|i certify/i;

  const DEFAULT_AP = {
    enabled: false,
    mode: 'fill-and-step',
    confirmBeforeSubmit: true,
    delayMinMs: 700,
    delayMaxMs: 2200,
    maxSteps: 12,
    stepTimeoutMs: 20000,
    answerQuestions: true,
    visionFallback: true,
    skipSensitive: true,
    maxTabsPerRun: 10,
  };

  let state = freshState();
  let cancelRequested = false;

  function freshState() {
    return {
      running: false,
      phase: 'idle',
      mode: 'fill-and-step',
      board: 'generic',
      host: '',
      url: '',
      steps: [],
      filled: 0,
      aiAnswered: 0,
      stepIndex: 0,
      awaitingUser: false,
      stopReason: '',
      startedAt: 0,
      endedAt: 0,
    };
  }

  function log(level, msg) {
    if (level === 'skip') Log.skip(msg);
    else if (level === 'ok') Log.ok(msg);
    else if (level === 'error') Log.error(msg);
    else Log.info(msg);
  }

  function pushStep(msg, level) {
    const line = String(msg);
    state.steps.push(line);
    if (state.steps.length > 200) state.steps.shift();
    log(level || 'info', `[autopilot] ${line}`);
    sendProgress(level || 'info', line);
  }

  function sendProgress(level, message) {
    try {
      const api = globalThis.extApi || globalThis.chrome || globalThis.browser;
      if (api && api.runtime && api.runtime.sendMessage) {
        Promise.resolve(api.runtime.sendMessage({
          type: 'autopilot-progress',
          payload: {
            host: state.host,
            board: state.board,
            url: state.url,
            phase: state.phase,
            stepIndex: state.stepIndex,
            filled: state.filled,
            aiAnswered: state.aiAnswered,
            level,
            message,
          },
        })).catch(() => {});
      }
    } catch (_) {}
  }

  function recordError(stage, message, detail) {
    if (!L || !L.recordFailure) return Promise.resolve(null);
    return L.recordFailure({
      stage,
      host: state.host,
      url: state.url,
      message,
      detail: detail ? String(detail).slice(0, 3000) : '',
    }).catch(() => null);
  }

  /* ------------------------------- utilities ------------------------------- */

  const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

  async function humanDelay(ap) {
    const min = Math.max(0, Number(ap.delayMinMs) || 0);
    const max = Math.max(min, Number(ap.delayMaxMs) || min);
    const ms = min + Math.floor(Math.random() * Math.max(1, max - min));
    const end = Date.now() + ms;
    while (Date.now() < end) {
      if (cancelRequested) return;
      await sleep(Math.min(120, end - Date.now()));
    }
  }

  function isVisible(el) {
    if (!el || !el.getBoundingClientRect) return false;
    const r = el.getBoundingClientRect();
    if (r.width < 2 || r.height < 2) return false;
    const cs = getComputedStyle(el);
    if (!cs || cs.visibility === 'hidden' || cs.display === 'none' || Number(cs.opacity) === 0) return false;
    return true;
  }

  function ownText(el) {
    // Own text only: a container's innerText would match "Apply" anywhere in
    // the subtree and produce false positives like a whole page wrapper.
    if (!el) return '';
    let text = '';
    for (const node of el.childNodes || []) {
      if (node.nodeType === 3) text += node.nodeValue;
    }
    return String(text).replace(/\s+/g, ' ').trim();
  }

  function labelText(el) {
    const bits = [
      ownText(el),
      el.getAttribute && el.getAttribute('aria-label'),
      el.getAttribute && el.getAttribute('title'),
      el.value,
      el.getAttribute && el.getAttribute('data-testid'),
      el.id,
    ];
    return bits.filter(Boolean).join(' ').replace(/\s+/g, ' ').trim().toLowerCase();
  }

  /* Collect elements matching any selector across the document, same-origin
   * iframes, and open shadow roots. Returns { el, selector, frame } records so
   * the caller can report which candidate worked (→ lesson). */
  function queryCandidates(selectors, roots) {
    const out = [];
    const seen = new Set();
    for (const sel of selectors || []) {
      for (const root of roots) {
        let nodes = [];
        try { nodes = root.querySelectorAll(sel); } catch (_) { continue; }
        for (const el of nodes) {
          if (seen.has(el)) continue;
          seen.add(el);
          out.push({ el, selector: sel });
        }
      }
      if (out.length) break; // first selector that matches anything wins
    }
    return out;
  }

  function collectRoots() {
    const roots = [document];
    // Open shadow roots (many ATS components) — one level is enough in practice.
    try {
      const all = document.querySelectorAll('*');
      for (const el of all) {
        if (el.shadowRoot) roots.push(el.shadowRoot);
      }
    } catch (_) {}
    // Same-origin iframes (Greenhouse/Workday embeds). Cross-origin frames are
    // unreachable from here and are reported as such.
    try {
      for (const f of document.querySelectorAll('iframe')) {
        const doc = f.contentDocument;
        if (doc) roots.push(doc);
      }
    } catch (_) {}
    return roots;
  }

  function findByText(hints, roots) {
    const tags = ['button', 'a', 'input', 'div[role="button"]', 'span[role="button"]'];
    for (const hint of hints || []) {
      const needle = String(hint).toLowerCase();
      for (const root of roots) {
        for (const tag of tags) {
          let nodes = [];
          try { nodes = root.querySelectorAll(tag); } catch (_) { continue; }
          for (const el of nodes) {
            const t = labelText(el);
            if (!t) continue;
            if (t === needle || t.includes(needle)) {
              if (!isVisible(el)) continue;
              if (SENSITIVE_RE.test(t)) continue;
              return el;
            }
          }
        }
      }
    }
    return null;
  }

  /*
   * Click once — exactly one click event.
   *
   * The hover/press events come first because React/Vue components often enable
   * their handler on mousedown/pointerdown, but the *click* itself must come
   * from a single source: dispatching a synthetic MouseEvent AND calling
   * el.click() fired the page's handler twice. On a real application that means
   * stepping forward twice, or worse, submitting twice.
   */
  function clickElement(el) {
    if (!el) return false;
    try {
      el.scrollIntoView({ block: 'center', behavior: 'instant' });
    } catch (_) {}
    const opts = { bubbles: true, cancelable: true, view: window, detail: 1 };
    try {
      el.dispatchEvent(new MouseEvent('pointerdown', opts));
      el.dispatchEvent(new MouseEvent('mousedown', opts));
      el.dispatchEvent(new MouseEvent('mouseup', opts));
    } catch (_) {}
    try {
      if (typeof el.click === 'function') {
        el.click();
        return true;
      }
    } catch (_) {}
    try {
      el.dispatchEvent(new MouseEvent('click', opts));
      return true;
    } catch (_) {
      return false;
    }
  }

  /*
   * Classify a control's role. Ambiguity resolves to 'submit' so the safety
   * gate (never click submit outside 'full' mode) errs toward doing nothing.
   */
  function classifyControl(el, hints) {
    if (!el) return 'other';
    const text = labelText(el);
    const type = String(el.getAttribute && el.getAttribute('type') || '').toLowerCase();
    const submitText = (hints.submit || []).some((h) => text.includes(String(h).toLowerCase()));
    const nextText = (hints.next || []).some((h) => text.includes(String(h).toLowerCase()));
    const applyText = (hints.apply || []).some((h) => text.includes(String(h).toLowerCase()));

    if (nextText && !submitText) return 'next';
    if (submitText) return 'submit';
    if (applyText) return 'apply';
    if (type === 'submit') return 'submit';
    return 'other';
  }

  /* Wait until `predicate()` is truthy or the timeout expires. */
  async function waitFor(predicate, timeoutMs, intervalMs) {
    const end = Date.now() + Math.max(500, timeoutMs || 5000);
    const step = Math.max(80, intervalMs || 200);
    while (Date.now() < end) {
      if (cancelRequested) return false;
      let v = false;
      try { v = predicate(); } catch (_) { v = false; }
      if (v) return true;
      await sleep(step);
    }
    return false;
  }

  /* Wait for the DOM to change (used to detect whether a click did anything). */
  function waitForDomChange(timeoutMs) {
    return new Promise((resolve) => {
      let done = false;
      const obs = new MutationObserver(() => {
        if (done) return;
        done = true;
        try { obs.disconnect(); } catch (_) {}
        resolve(true);
      });
      try {
        obs.observe(document.documentElement || document, { childList: true, subtree: true, attributes: true });
      } catch (_) {
        resolve(false);
        return;
      }
      setTimeout(() => {
        if (done) return;
        done = true;
        try { obs.disconnect(); } catch (_) {}
        resolve(false);
      }, Math.max(600, timeoutMs || 2500));
    });
  }

  /* A compact, model-readable outline of the page (for reflection prompts). */
  function domOutline(limit) {
    const max = limit || 60;
    const lines = [];
    try {
      const nodes = document.querySelectorAll('button, a, input, select, textarea, label, h1, h2, [role="button"]');
      for (const el of nodes) {
        if (lines.length >= max) break;
        const tag = el.tagName.toLowerCase();
        const id = el.id ? `#${el.id}` : '';
        const cls = el.className && typeof el.className === 'string'
          ? '.' + el.className.trim().split(/\s+/).slice(0, 2).join('.')
          : '';
        const name = el.getAttribute && (el.getAttribute('name') || el.getAttribute('data-automation-id') || el.getAttribute('data-testid'));
        const txt = (ownText(el) || el.getAttribute && el.getAttribute('aria-label') || '').slice(0, 60);
        lines.push(`${tag}${id}${cls}${name ? `[name=${name}]` : ''}${txt ? ` "${txt}"` : ''}`);
      }
    } catch (_) {}
    return lines.join('\n');
  }

  /* ------------------------------- page state ------------------------------- */

  function pageKind() {
    const url = location.href;
    const counts = safeCounts();
    const hasForm = (() => {
      try { return document.querySelectorAll('form input:not([type="hidden"]), form select, form textarea').length > 0; } catch (_) { return false; }
    })();
    if (JB.isApplicationUrl(url) && (hasForm || counts.total > 0)) return 'form';
    if (counts.total >= 3) return 'form';
    if (JB.isJobListing(url)) return 'listing';
    if (hasForm && counts.total > 0) return 'form';
    return 'unknown';
  }

  function safeCounts() {
    try {
      const api = globalThis.JafActions;
      if (api && api.counts) return api.counts() || { total: 0 };
    } catch (_) {}
    return { total: 0 };
  }

  /* Capture the posting metadata from this tab and hand it to the background
   * so "read all tabs" produces a job list. */
  async function captureJob(extra) {
    const url = location.href;
    let job = null;
    try {
      const scripts = Array.from(document.querySelectorAll('script[type="application/ld+json"]')).map((s) => s.textContent || '');
      job = JB.jobFromJsonLdText(scripts, url);
      if (!job || !job.title) {
        const docJob = JB.jobFromDocument(document, url);
        job = Object.assign(docJob || {}, { url });
      }
    } catch (_) {
      job = { url, title: String(document.title || '').slice(0, 300) };
    }
    const board = JB.boardFor(url);
    const record = Object.assign({
      url,
      host: location.hostname,
      board: board.id,
      title: String(document.title || '').slice(0, 300),
      company: '',
      location: '',
    }, job || {}, extra || {});
    try {
      const api = globalThis.extApi || globalThis.chrome || globalThis.browser;
      if (api && api.runtime && api.runtime.sendMessage) {
        await Promise.resolve(api.runtime.sendMessage({ type: 'job.capture', payload: record })).catch(() => {});
      }
    } catch (_) {}
    return record;
  }

  /* ------------------------- application tracking ------------------------- */

  /*
   * Record the application the moment autopilot actually sends one.
   *
   * Filling a form already logged an application from content.js, but the
   * agentic path could click the final Submit on a real site and leave no trace
   * at all — so "what have I applied to?" was missing exactly the applications
   * this extension made by itself. A tracker entry is what makes an application
   * visible (desktop console → Applications, and the tracker export).
   */
  async function logSubmittedApplication() {
    try {
      const api = globalThis.extApi || globalThis.chrome || globalThis.browser;
      if (!api || !api.runtime || !api.runtime.sendMessage) return;
      const job = state.job || {};
      const meta = document.querySelector('meta[property="og:title"]');
      const h1 = document.querySelector('h1');
      const pageTitle = String((meta && meta.content) || (h1 && h1.textContent) || document.title || '')
        .split(/ [\u2014\u2013] | \| /)[0].trim().slice(0, 200);
      await Promise.resolve(api.runtime.sendMessage({
        type: 'track-application',
        payload: {
          title: job.title || pageTitle,
          company: job.company || '',
          url: state.url || location.href,
          host: state.host || location.hostname,
          filled: state.filled,
          aiAnswered: state.aiAnswered,
          notes: 'Submitted by autopilot (mode=full).',
        },
      })).catch(() => {});
      pushStep('Logged this application in the tracker', 'ok');
    } catch (_) {
      /* tracking must never break the run */
    }
  }

  /* -------------------------------- actions -------------------------------- */

  function actions() {
    return globalThis.JafActions || null;
  }

  async function fillCurrentStep(ap) {
    const A = actions();
    if (!A) {
      pushStep('Fill engine unavailable — content script not ready', 'error');
      return { filled: 0, aiAnswered: 0 };
    }
    const before = safeCounts();
    let filled = 0;
    let aiAnswered = 0;
    try {
      filled = await A.fillAll();
    } catch (e) {
      pushStep(`Fill failed: ${e && e.message ? e.message : e}`, 'error');
    }
    if (ap.answerQuestions) {
      try {
        const r = await A.answerQuestions();
        aiAnswered = (r && r.filled) || 0;
      } catch (e) {
        pushStep(`AI answer pass failed: ${e && e.message ? e.message : e}`, 'error');
      }
    }
    const after = safeCounts();
    const unknown = (after && after.unknown) || 0;
    pushStep(`Filled ${filled} field${filled === 1 ? '' : 's'}${aiAnswered ? `, AI answered ${aiAnswered}` : ''}${unknown ? `, ${unknown} still unknown` : ''}`);

    if (unknown > 0 && ap.visionFallback) {
      await visionFallback(before, after);
    }
    state.filled += filled;
    state.aiAnswered += aiAnswered;
    return { filled, aiAnswered, unknown };
  }

  /* Screenshot → vision model for the fields the DOM pass could not classify. */
  async function visionFallback(before, after) {
    const A = actions();
    if (!A || !A.askVisionAssist) return;
    try {
      const res = await A.askVisionAssist();
      if (res && res.filled) {
        pushStep(`Vision pass filled ${res.filled} leftover field${res.filled === 1 ? '' : 's'}`, 'ok');
        state.filled += res.filled;
      } else if (res && res.error) {
        pushStep(`Vision pass skipped: ${res.error}`, 'skip');
        await recordError('vision', String(res.error).slice(0, 300));
      }
    } catch (e) {
      const msg = e && e.message ? e.message : String(e);
      pushStep(`Vision pass failed: ${msg}`, 'error');
      await recordError('vision', msg);
    }
  }

  /*
   * Is this page a sign-in wall? Autopilot cannot fill an application behind one,
   * and it must not type the password itself — the user signs in explicitly from
   * the popup (vault → 🔐 Log in), then re-runs. Detecting it turns a run that
   * used to end in "no forward control found" into a message that says what to do.
   */
  function pageHasLoginWall() {
    try {
      return Array.from(document.querySelectorAll('input[type="password"]')).some((el) => {
        if (el.disabled) return false;
        const r = el.getBoundingClientRect ? el.getBoundingClientRect() : null;
        return !!(r && r.width > 0 && r.height > 0);
      });
    } catch (_) {
      return false;
    }
  }

  /* Find the control for a role, consulting learned selectors first. */
  async function findControl(role, ap) {
    const roots = collectRoots();
    const base = JB.selectorsFor(location.href)[role] || [];
    let ordered = base;
    if (ap.learning !== false && L) {
      const { selectors, learned } = await L.orderSelectors(location.hostname, role, base, {
        minConfidence: 0.5,
      });
      ordered = selectors;
      if (learned.length) pushStep(`Using ${learned.length} learned selector(s) for "${role}"`, 'info');
    }
    const candidates = queryCandidates(ordered, roots).filter((c) => isVisible(c.el));
    for (const c of candidates) {
      const t = labelText(c.el);
      if (SENSITIVE_RE.test(t) && ap.skipSensitive !== false) {
        pushStep(`Skipped sensitive control for "${role}": ${t.slice(0, 40)}`, 'skip');
        continue;
      }
      return c;
    }
    // Text fallback
    const hints = JB.hintsFor(location.href);
    const byText = findByText(hints[role] || [], roots);
    if (byText) return { el: byText, selector: `text:${role}` };
    return null;
  }

  /* -------------------------------- the run -------------------------------- */

  async function start(opts) {
    const o = opts || {};
    if (state.running) return { ok: false, error: 'Autopilot already running on this tab' };

    const settings = await St.getSettings();
    const ap = Object.assign({}, DEFAULT_AP, settings.autopilot || {}, o.settings || {});
    const url = location.href;
    const host = location.hostname;
    const board = JB.boardFor(url);

    /*
     * Refusals are logged, not just returned. A caller that swallows the
     * response (the run-all queue, a background retry) would otherwise leave
     * the user staring at a tab that "did nothing" with no explanation — every
     * refusal path here files a structured error naming the exact reason.
     */
    const refuse = async (message) => {
      state.host = host;
      state.url = url;
      state.board = board.id;
      pushStep(message, 'error');
      await recordError('preflight', message, `url=${url}`);
      return { ok: false, error: message, host, board: board.id, phase: 'refused', stopReason: message };
    };

    if (!ap.enabled && !o.force) {
      return refuse('Autopilot is off — enable it in Settings → Autopilot, or start the run from the popup which enables it for that run');
    }
    const mode = ['fill-only', 'fill-and-step', 'full'].includes(o.mode) ? o.mode : ap.mode;

    const blocked = (settings.blockedSites || []).some((b) => {
      const blk = String(b).trim().toLowerCase();
      return blk && (host === blk || host.endsWith('.' + blk) || host.includes(blk));
    });
    if (blocked) return refuse(`${host} is on the block list — allow it again from the popup to run here`);

    const allowed = JB.applyAllowed(ap, board.id);
    if (!allowed.ok && !o.force) {
      return refuse(`${allowed.reason} — remove it from Settings → Autopilot to run here`);
    }

    state = freshState();
    state.running = true;
    state.phase = 'start';
    state.mode = mode;
    state.host = host;
    state.url = url;
    state.board = board.id;
    state.startedAt = Date.now();
    cancelRequested = false;

    pushStep(`Run started on ${board.name} (${host}) · mode=${mode}`);
    /* Keep the captured posting: an application that gets submitted is logged
     * against the real title/company rather than the page's raw <title>. */
    state.job = await captureJob().catch(() => null);

    /* Hard stop at a sign-in wall (fill-only still works — it touches no button). */
    if (mode !== 'fill-only' && pageHasLoginWall()) {
      return refuse('this page is behind a login — sign in from the popup (🔐 Log in), then run autopilot again');
    }

    try {
      if (mode === 'fill-only') {
        state.phase = 'fill';
        await humanDelay(ap);
        await fillCurrentStep(ap);
        state.phase = 'done';
        state.stopReason = 'fill-only mode: nothing was clicked';
      } else {
        await runApplyLoop(ap, mode);
      }
    } catch (e) {
      const msg = e && e.message ? e.message : String(e);
      pushStep(`Run aborted: ${msg}`, 'error');
      await recordError('step', msg, state.steps.slice(-10).join('\n'));
      state.stopReason = `error: ${msg}`;
    } finally {
      state.running = false;
      state.endedAt = Date.now();
      const summary = status();
      try {
        const api = globalThis.extApi || globalThis.chrome || globalThis.browser;
        if (api && api.runtime && api.runtime.sendMessage) {
          Promise.resolve(api.runtime.sendMessage({ type: 'autopilot-finished', payload: summary })).catch(() => {});
        }
      } catch (_) {}
    }
    return Object.assign({ ok: true }, status());
  }

  async function runApplyLoop(ap, mode) {
    const kind = pageKind();
    pushStep(`Page looks like: ${kind}`);

    if (kind !== 'form') {
      state.phase = 'find-apply';
      const found = await findControl('apply', ap);
      if (!found) {
        const msg = 'No Apply control found (selectors + visible text)';
        pushStep(msg, 'error');
        await recordError('find-apply', msg, domOutline(40));
        await maybeReflect(ap, {
          stage: 'find-apply',
          message: msg,
          triedSelectors: JB.selectorsFor(location.href).apply,
        });
        state.phase = 'done';
        state.stopReason = msg;
        return;
      }
      pushStep(`Clicking Apply via ${found.selector}`, 'info');
      state.phase = 'click-apply';
      const changed = waitForDomChange(ap.stepTimeoutMs);
      clickElement(found.el);
      const didChange = await changed;
      if (ap.learning !== false && L && found.selector !== 'text:apply') {
        await L.recordSelector(state.host, 'apply', found.selector, { success: didChange, failure: !didChange });
      }
      if (!didChange) {
        const msg = `Apply control (${found.selector}) produced no page change`;
        pushStep(msg, 'error');
        await recordError('click-apply', msg, domOutline(40));
        await maybeReflect(ap, {
          stage: 'click-apply',
          message: msg,
          triedSelectors: [found.selector],
          inertSelector: found.selector,
        });
        state.phase = 'done';
        state.stopReason = msg;
        return;
      }
      state.phase = 'open-form';
      const opened = await waitFor(() => pageKind() === 'form' || safeCounts().total > 0, ap.stepTimeoutMs, 250);
      if (!opened) pushStep('Apply clicked but no form fields appeared yet — continuing anyway', 'skip');
      await humanDelay(ap);
    }

    for (state.stepIndex = 1; state.stepIndex <= ap.maxSteps; state.stepIndex++) {
      if (cancelRequested) {
        state.stopReason = 'stopped by user';
        pushStep('Stopped by user', 'skip');
        return;
      }
      state.phase = 'fill';
      await humanDelay(ap);
      await fillCurrentStep(ap);

      state.phase = 'step';
      const ap2 = Object.assign({}, ap, { learning: (ap.learning !== false) });
      let next = await findControl('next', ap2);
      let role = 'next';
      if (next) {
        const cls = classifyControl(next.el, JB.hintsFor(location.href));
        // A "next" that actually says Submit must obey the submit gate.
        if (cls === 'submit') {
          role = 'submit';
        }
      }
      if (!next) {
        next = await findControl('submit', ap2);
        role = next ? 'submit' : 'next';
      }
      if (!next) {
        const msg = 'No Next/Continue/Submit control found — form may be single-page or fully filled';
        pushStep(msg, 'skip');
        if (ap.learning !== false && L) {
          await L.recordFlow(state.host, {
            key: 'steps',
            value: String(state.stepIndex - 1),
            confidence: 0.6,
            explanation: 'Run ended without finding a forward control.',
          });
        }
        state.phase = 'done';
        state.stopReason = pageHasLoginWall()
          ? 'this page is behind a login — sign in from the popup (🔐 Log in), then run again'
          : 'no forward control found';
        state.awaitingUser = true;
        return;
      }

      const cls = classifyControl(next.el, JB.hintsFor(location.href));
      const isSubmit = role === 'submit' || cls === 'submit';

      if (isSubmit && mode !== 'full') {
        const msg = 'Reached the final Submit — stopping so you can review before sending';
        pushStep(msg, 'ok');
        state.phase = 'awaiting-user';
        state.awaitingUser = true;
        state.stopReason = msg;
        if (ap.learning !== false && L) {
          await L.recordFlow(state.host, {
            key: 'steps',
            value: String(state.stepIndex),
            success: true,
            explanation: 'Multi-step flow completed up to the final submit.',
          });
        }
        return;
      }

      pushStep(`Clicking ${isSubmit ? 'SUBMIT (mode=full)' : 'Next'} via ${next.selector}${next.selector === 'text:' + role ? '' : ''}`);
      state.phase = isSubmit ? 'submit' : 'step';
      const changed = waitForDomChange(ap.stepTimeoutMs);
      const ok = clickElement(next.el);
      const didChange = await changed;

      if (ap.learning !== false && L && ok && next.selector && !String(next.selector).startsWith('text:')) {
        await L.recordSelector(state.host, role, next.selector, {
          success: didChange,
          failure: !didChange,
          stage: didChange ? role : null,
        });
      }

      if (!didChange) {
        const msg = `${role === 'submit' ? 'Submit' : 'Next'} control (${next.selector}) did nothing`;
        pushStep(msg, 'error');
        await recordError('step', msg, domOutline(40));
        await maybeReflect(ap, {
          stage: 'step',
          message: msg,
          triedSelectors: JB.selectorsFor(location.href)[role] || [],
          inertSelector: String(next.selector),
        });
        state.phase = 'done';
        state.stopReason = msg;
        return;
      }
      /* The Submit click landed — that is a real application, so record it. */
      if (isSubmit && mode === 'full') await logSubmittedApplication();
      await humanDelay(ap);
    }

    state.stopReason = `hit the ${ap.maxSteps}-step safety cap`;
    pushStep(state.stopReason, 'skip');
    await recordError('step', state.stopReason, `last steps:\n${state.steps.slice(-10).join('\n')}`);
  }

  /* Ask the local model to explain a stall and save reusable lessons. */
  async function maybeReflect(ap, failure) {
    const settings = await St.getSettings();
    const learning = (settings && settings.learning) || {};
    if (learning.reflectWithLLM === false || learning.enabled === false) {
      // Deterministic lessons still get recorded — useful without any LLM.
      const heur = L ? L.heuristicLessons(Object.assign({ host: state.host }, failure)) : [];
      for (const h of heur) await St.saveLesson(h);
      return;
    }
    const caller = async (messages, meta) => {
      try {
        const api = globalThis.extApi || globalThis.chrome || globalThis.browser;
        if (!api || !api.runtime || !api.runtime.sendMessage) return { ok: false, error: 'no runtime messaging' };
        return await api.runtime.sendMessage({
          type: 'llm.complete',
          payload: {
            settings: settings.llm,
            messages,
            role: (meta && meta.role) || 'reflection',
          },
        });
      } catch (e) {
        return { ok: false, error: e && e.message ? e.message : String(e) };
      }
    };
    pushStep('Asking the local model to analyse this failure…', 'info');
    const res = await L.reflect(Object.assign({
      host: state.host,
      board: state.board,
      mode: state.mode,
      steps: state.steps.slice(-12),
      domOutline: domOutline(60),
    }, failure), caller);
    if (!res.ok) {
      pushStep(`Reflection unavailable: ${res.error}`, 'skip');
      const heur = L.heuristicLessons(Object.assign({ host: state.host }, failure));
      for (const h of heur) await St.saveLesson(h);
      return;
    }
    const saved = await L.saveReflection(state.host, res, res.diagnosis);
    pushStep(
      saved.saved
        ? `Learned ${saved.saved} lesson${saved.saved === 1 ? '' : 's'}: ${saved.diagnosis || '(no diagnosis)'}`
        : `Diagnosis (not yet applied): ${saved.diagnosis || 'none'}`,
      saved.saved ? 'ok' : 'skip'
    );
  }

  function stop(reason) {
    cancelRequested = true;
    state.stopReason = reason || 'stopped by user';
    pushStep('Stop requested', 'skip');
  }

  function status() {
    return {
      running: state.running,
      phase: state.phase,
      mode: state.mode,
      board: state.board,
      host: state.host,
      url: state.url,
      steps: state.steps.slice(-60),
      filled: state.filled,
      aiAnswered: state.aiAnswered,
      stepIndex: state.stepIndex,
      awaitingUser: state.awaitingUser,
      stopReason: state.stopReason,
      durationMs: state.endedAt && state.startedAt ? state.endedAt - state.startedAt : 0,
    };
  }

  function onMessage(msg, sender, sendResponse) {
    switch (msg && msg.type) {
      case 'autopilot-start':
        start(msg.payload || {}).then(sendResponse).catch((e) => {
          sendResponse({ ok: false, error: e && e.message ? e.message : String(e) });
        });
        return true;
      case 'autopilot-stop':
        stop(msg.reason);
        sendResponse({ ok: true, status: status() });
        return false;
      case 'autopilot-status':
        sendResponse(status());
        return false;
      case 'capture-job':
        captureJob().then((job) => sendResponse({ ok: true, job })).catch((e) => sendResponse({ ok: false, error: String(e) }));
        return true;
      default:
        return false;
    }
  }

  const api = globalThis.extApi || globalThis.chrome || globalThis.browser;
  if (api && api.runtime && api.runtime.onMessage) api.runtime.onMessage.addListener(onMessage);

  globalThis.Autopilot = {
    isTopFrame: true,
    start,
    stop,
    status,
    captureJob,
    pageKind,
    classifyControl,
    // Exposed for tests / debugging from the console.
    _internal: { domOutline, collectRoots, findByText, ownText, labelText, queryCandidates },
  };
})();

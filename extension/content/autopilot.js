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
      collectJobs: () => ({ ok: false, error: 'only the top frame can list postings', cards: [], count: 0 }),
    };
    return;
  }

  const St = globalThis.StorageLib;
  const JB = globalThis.JobBoards;
  const L = globalThis.LearningLib;
  const Log = globalThis.JafLog || { info() {}, ok() {}, skip() {}, error() {} };
  const SENSITIVE_RE = /password|passcode|social security|ssn|credit card|card number|cvv|security code|bank account|passport number|national id|agreement|terms|consent|signature|i certify/i;

  /*
   * Controls that are never a step forward on an application.
   *
   * These are the page's own furniture — the site header, the save/share/message
   * buttons beside the posting, "Show more" expanders and results pagination.
   * A run that clicks one of them is the "it presses random buttons" report:
   * on LinkedIn that is Save, Follow, Message, Show more, or the list's
   * "Next page". No role (apply / next / submit) may ever pick one.
   */
  const NEVER_CONTROL_RE = /^(?:back|previous|cancel|close|dismiss|discard|skip|not now|maybe later|save|saved|save job|unsave|unsaved|follow|unfollow|following|share|report|message|block|not interested|show more|see more|show less|load more|see all|more|next page|previous page|page \d+|pagination|apply filters|clear|clear all|reset|undo|upload|remove|delete|edit|preview|download|print|copy link|sign in|log in|join now|learn more|skip to content|sort|sort by|sorted by|date posted|most recent|most relevant|all filters|show filters|hide filters|filter results|reset filters|clear filters|experience level|job type|on site|remote|hybrid|full time|part time|salary)\b/i;

  /*
   * Controls already clicked in this run → the label and page signature they
   * had at that moment.
   *
   * LinkedIn's Easy Apply footer is ONE button whose label changes from "Next"
   * to "Review" to "Submit application" — and on the 2026 modal the label stays
   * "Next" on every step while the page content changes. So "never click the
   * same element twice" cannot be the rule; neither can "same label" alone. The
   * rule is: never click the same element twice with the same label AND the
   * same page content. A control still sitting there unchanged after it was
   * clicked is not a step forward — clicking it again is a double action (or a
   * double submit). Once the step content changes, the same button is allowed
   * again (measured live on LinkedIn: Next is reused for pages 1→2→3).
   */
  let clickedLabels = new WeakMap();

  /* A short fingerprint of what the user can see right now (the open dialog,
   * else the page body). Used to tell "the step changed" from "nothing
   * happened" after a click. */
  function scopeSignature() {
    try {
      const scope = activeScope();
      const root = scope && scope.length ? scope[0] : (document.body || document.documentElement);
      const raw = root ? (root.innerText != null ? root.innerText : root.textContent) : '';
      return String(raw || '').replace(/\s+/g, ' ').trim().slice(0, 600);
    } catch (_) {
      return '';
    }
  }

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

  /* Read the block list fresh: a site can be blocked while a run is going. */
  async function isBlockedNow() {
    const host = location.hostname || location.host || '';
    if (!host) return false;
    try {
      const s = await St.getSettings();
      return globalThis.jafBlockedHostMatch
        ? globalThis.jafBlockedHostMatch(host, s.blockedSites)
        : (s.blockedSites || []).some((b) => String(b).trim().toLowerCase() === host.toLowerCase());
    } catch (_) {
      return false;
    }
  }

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
      externalTabId: null,
      stopReason: '',
      startedAt: 0,
      endedAt: 0,
      /* The last control this run clicked, so a control that simply stayed put
       * can be named in the stop reason instead of "nothing found". */
      lastAction: null,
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

  /*
   * The label of a real control. An element's own text is often empty because the
   * framework wraps the label in a span (BambooHR/Fabric, MUI, Radix…), so for
   * an interactive element only, and only when its whole text is short enough
   * to *be* a label, its textContent is used. A page wrapper with a big subtree
   * never qualifies, which is what ownText was protecting against.
   */
  const INTERACTIVE_SEL = 'button, a, [role="button"], [role="link"], input[type="submit"], input[type="button"]';
  function interactiveText(el) {
    try {
      if (!el || !el.matches || !el.matches(INTERACTIVE_SEL)) return '';
    } catch (_) {
      return '';
    }
    const raw = String(el.textContent || '').replace(/\s+/g, ' ').trim();
    if (!raw || raw.length > 80) return '';
    return raw.toLowerCase();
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

  /* The best available human label for a control (own text, then aria-label,
   * then the short textContent of a button-like element). */
  function controlLabelFor(el) {
    if (!el) return '';
    return String(labelText(el) || interactiveText(el) || '').replace(/\s+/g, ' ').trim();
  }

  /* Is this element part of the site's own chrome (nav / header / footer)?
   * A dialog is never chrome, even when it is rendered inside one. */
  function insidePageChrome(el) {
    try {
      if (!el || typeof el.closest !== 'function') return false;
      if (el.closest('[role="dialog"], dialog, .artdeco-modal, [aria-modal="true"]')) return false;
      return !!el.closest('nav, header, [role="banner"], [role="navigation"], [role="contentinfo"]');
    } catch (_) {
      return false;
    }
  }

  /*
   * May this control be clicked for `role`?
   *
   * Four independent refusals, because each one alone has caused a wrong click:
   * not visible / disabled, a label that is never a step forward (NEVER_CONTROL_RE),
   * a pagination control pretending to be "Next", and anything outside the open
   * dialog — plus anything already clicked in this run.
   */
  function isUsableControl(el, role) {
    if (!el || !isVisible(el)) return false;
    if (el.disabled === true) return false;
    try {
      if (el.getAttribute && String(el.getAttribute('aria-disabled') || '').toLowerCase() === 'true') return false;
    } catch (_) {}
    const text = controlLabelFor(el);
    /* Same element, same label, same page content as when we clicked it →
     * already done. A changed step (new dialog text) makes it usable again. */
    const was = clickedLabels.get(el);
    if (was && was.text === text && was.sig === scopeSignature()) return false;
    if (text && NEVER_CONTROL_RE.test(text)) return false;
    if (role === 'next' && /\bnext\s+page\b|\bprevious\s+page\b|\bpage\s+\d+\b/i.test(text)) return false;
    if (insidePageChrome(el)) return false;
    return true;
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

  /* Visible dialogs: the Easy Apply modal, a "leaving this site" prompt, a
   * confirmation. They are the evidence that a click opened something even
   * when that first step has no fields to fill (LinkedIn's resume step). */
  function visibleDialogs() {
    const out = [];
    for (const root of collectRoots()) {
      let nodes = [];
      try { nodes = root.querySelectorAll('[role="dialog"], dialog, .artdeco-modal, [aria-modal="true"]'); } catch (_) { continue; }
      for (const el of nodes) if (isVisible(el)) out.push(el);
    }
    return out;
  }

  function hasOpenDialog() {
    return visibleDialogs().length > 0;
  }

  /*
   * Visible form fields only.
   *
   * `JafActions.counts()` counts every input in the DOM, including a header
   * search box and any hidden application modal. That made "did the form open?"
   * true the instant Apply was clicked on a listing, so an external Apply (which
   * opens the employer site in a new tab) was never handed off. Two visible
   * fields is the smallest thing that is really a form step.
   */
  function visibleFieldCount() {
    let n = 0;
    for (const root of collectRoots()) {
      let nodes = [];
      try { nodes = root.querySelectorAll('input:not([type="hidden"]), select, textarea'); } catch (_) { continue; }
      for (const el of nodes) {
        if (el && !el.disabled && isVisible(el)) n++;
      }
    }
    return n;
  }

  /*
   * Already applied? On LinkedIn the Apply button is replaced by a status line
   * ("Applied 2 days ago") and the posting is not open any more. Clicking into
   * that would only file a bogus failure, so it is detected and skipped.
   */
  function detectAlreadyApplied() {
    const roots = collectRoots();
    for (const root of roots) {
      let nodes = [];
      try {
        nodes = root.querySelectorAll('[class*="post-apply-timeline"], .artdeco-inline-feedback__message');
      } catch (_) { continue; }
      for (const el of nodes) {
        if (!isVisible(el)) continue;
        const t = String(el.textContent || '').replace(/\s+/g, ' ').trim().toLowerCase();
        if (/^(applied|you applied)/.test(t)) return t.slice(0, 120);
      }
    }
    /* The top card's action area turns into "Applied" after a successful send. */
    let top = null;
    try { top = document.querySelector('.job-details-jobs-unified-top-card, .jobs-unified-top-card'); } catch (_) {}
    if (top) {
      let nodes = [];
      try { nodes = top.querySelectorAll('button, [class*="applied" i]'); } catch (_) {}
      for (const el of nodes) {
        if (!isVisible(el)) continue;
        const t = (ownText(el) || String(el.getAttribute && el.getAttribute('aria-label') || '')).toLowerCase();
        if (/^applied\b/.test(t)) return t.slice(0, 120);
      }
    }
    return '';
  }

  /* A confirmation after Submit. Worded broadly: every board says it
   * differently, and a missed confirmation must never be reported as sent. */
  const SUBMITTED_RE = /application\s+(?:was\s+|has\s+been\s+|is\s+now\s+|successfully\s+)?(?:sent|submitted|received)|thanks?\s+(?:you\s+)?for\s+(?:your\s+application|applying)|successfully\s+applied|you(?:'ve| have)\s+applied/i;

  function submissionConfirmed() {
    const bits = [];
    for (const dlg of visibleDialogs()) bits.push(String(dlg.textContent || ''));
    try {
      const nodes = document.querySelectorAll('h1, h2, h3, [role="alert"], .artdeco-inline-feedback__message, [class*="success" i], [class*="confirmation" i]');
      for (const el of nodes) bits.push(String(el.textContent || ''));
    } catch (_) {}
    return SUBMITTED_RE.test(bits.join(' ').replace(/\s+/g, ' '));
  }

  /* Close the "application sent" dialog so the tab is left in a clean state. */
  async function dismissConfirmation() {
    for (const dlg of visibleDialogs()) {
      let nodes = [];
      try { nodes = dlg.querySelectorAll('button, a[role="button"]'); } catch (_) {}
      for (const btn of nodes) {
        const t = labelText(btn) || interactiveText(btn);
        if (/(dismiss|done|got it|close)/.test(t) && !/cancel|back/.test(t)) {
          clickElement(btn);
          await sleep(400);
          return true;
        }
      }
    }
    return false;
  }

  /*
   * "You're leaving this site" prompt. LinkedIn shows one for external apply
   * before opening the employer page in a new tab; its Continue button is the
   * only way that tab ever appears.
   */
  function clickLeaveInterstitial() {
    for (const dlg of visibleDialogs()) {
      const text = String(dlg.textContent || '').toLowerCase();
      if (!/leaving|external site|leave this site/.test(text)) continue;
      let nodes = [];
      try { nodes = dlg.querySelectorAll('button, a[role="button"], a'); } catch (_) {}
      for (const btn of nodes) {
        const t = labelText(btn) || interactiveText(btn);
        if (/(continue|proceed|go to site|apply)/.test(t) && !/cancel|back/.test(t)) {
          clickElement(btn);
          return true;
        }
      }
    }
    return false;
  }

  /* The postings on this page (a results list) — read-only. */
  function collectJobs() {
    const url = location.href;
    const board = JB.boardFor(url);
    let cards = [];
    let error = '';
    let probe = null;
    try {
      cards = JB.jobsFromSearchDocument(document, url);
      /* Counts of what the page holds, so the popup can say whether the list
       * is missing or present in a shape the parser does not recognise. */
      probe = JB.searchProbe(document);
    } catch (e) {
      error = e && e.message ? e.message : String(e);
    }
    return {
      ok: !error,
      error,
      url,
      host: location.hostname,
      board: board.id,
      searchPage: JB.isSearchResults(url),
      cards,
      count: cards.length,
      probe,
    };
  }

  /*
   * Load the whole results list before reading it.
   *
   * LinkedIn (and Indeed) render a virtualised list: only the cards near the
   * viewport exist in the DOM, so reading straight away finds 5-7 postings and
   * silently misses the rest of the page. Scrolling the LIST container until the
   * card count stops growing is what the mature auto-apply tools do before they
   * dedupe and apply; without it "read the postings" only means "read the first
   * screenful". Bounded, and silent when the page does not scroll (a short list
   * or a fixture).
   */
  async function expandJobs(opts) {
    const o = opts || {};
    const maxPasses = Math.max(1, Math.min(12, Number(o.passes) || 6));
    const wait = (ms) => new Promise((r) => setTimeout(r, ms));
    const count = () => {
      try {
        return JB.jobsFromSearchDocument(document, location.href).length;
      } catch (_) {
        return 0;
      }
    };
    /* The list scrolls inside its own element on LinkedIn, not the window. */
    const scroller = () => {
      let node = null;
      try {
        node = document.querySelector(
          '.jobs-search-results-list, [class*="scaffold-layout__list"], [class*="jobs-search-results"], main ul, main ol'
        );
      } catch (_) {}
      if (!node) return null;
      for (let el = node; el && el !== document.body; el = el.parentElement) {
        if (el.scrollHeight - el.clientHeight > 40) return el;
      }
      return node;
    };

    let last = count();
    for (let i = 0; i < maxPasses; i++) {
      const at = scroller();
      try {
        if (at) at.scrollBy(0, Math.max(400, Math.round((at.clientHeight || 600) * 0.9)));
        else window.scrollBy(0, Math.max(400, Math.round((window.innerHeight || 600) * 0.9)));
      } catch (_) {}
      await wait(320 + i * 80);
      const now = count();
      /* Two passes with no new card means the list is fully loaded (or this
       * page does not scroll at all) — stop instead of spinning. */
      if (now === last && i >= 1) break;
      last = Math.max(last, now);
    }
    return { ok: true, cards: count() };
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

  function activeScope() {
    /*
     * An open dialog (LinkedIn's Easy Apply, a Workday modal, a "leaving this
     * site" prompt) owns the next action. Searching the whole page while it is
     * open is how the run clicked the posting's Save / Follow / Show more
     * buttons instead of the dialog's Next: those are the only controls whose
     * text the page-level search can match. */
    const dialogs = visibleDialogs();
    return dialogs.length ? dialogs : null;
  }

  function escapeRe(text) {
    return String(text).replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  }

  /* How well a control's label matches a hint: exact label 3, starts with it 2,
   * the hint as a whole word 1, not at all 0. Substring matching without word
   * boundaries is what let "Next" match "Next page" and "review" match
   * "preview". */
  function textMatchScore(text, needle) {
    if (!text || !needle) return 0;
    if (text === needle) return 3;
    if (text.startsWith(needle)) return 2;
    try {
      return new RegExp(`(^|[^a-z0-9])${escapeRe(needle)}($|[^a-z0-9])`, 'i').test(text) ? 1 : 0;
    } catch (_) {
      return 0;
    }
  }

  /*
   * Text fallback for a control — now scored and filtered.
   *
   * It used to return the first element in document order whose label merely
   * *contained* the hint. That is the "random buttons" path: on a LinkedIn
   * posting the first `a`/`[role=link]` containing "apply" can be above the real
   * Apply button, and a page-level "review" matched anything with the word in
   * it. A candidate now has to be a usable control (see isUsableControl) and an
   * exact label always wins over a partial one.
   */
  function findByText(hints, roots, role) {
    const tags = [
      'button', 'a', 'input',
      'div[role="button"]', 'span[role="button"]', '[role="button"]', '[role="link"]',
      'input[type="submit"]', 'input[type="button"]',
    ];
    let best = null;
    let bestScore = 0;
    for (const hint of hints || []) {
      const needle = String(hint || '').toLowerCase().trim();
      if (!needle) continue;
      for (const root of roots) {
        for (const tag of tags) {
          let nodes = [];
          try { nodes = root.querySelectorAll(tag); } catch (_) { continue; }
          for (const el of nodes) {
            const t = controlLabelFor(el);
            if (!t) continue;
            const score = textMatchScore(t, needle);
            if (!score || score <= bestScore) continue;
            if (SENSITIVE_RE.test(t)) continue;
            if (!isUsableControl(el, role)) continue;
            best = el;
            bestScore = score;
            if (score === 3) return best; // an exact label cannot be beaten
          }
        }
      }
    }
    return best;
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
    try { clickedLabels.set(el, { text: controlLabelFor(el), sig: scopeSignature() }); } catch (_) {}
    /* One realistic click path for every control: pointer over → move → press →
     * release → click, on a random point inside the button (detector.humanClick).
     * A bare .click() skips the pointer events that React/Angular submit buttons
     * and LinkedIn's Easy Apply wire their real handlers to. */
    const D = globalThis.DetectorLib;
    if (D && typeof D.humanClick === 'function') {
      try { return D.humanClick(el); } catch (_) {}
    }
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

  /*
   * Keyword-based recognition for pages no board adapter knows: an employer's
   * own careers site, an agency page, a small ATS. Cached briefly because
   * pageKind/evidence call it repeatedly during a step wait.
   */
  let jobReadCache = { at: 0, url: '', value: null };
  function keywordJob() {
    try {
      const JC = globalThis.JobContextLib;
      if (!JC) return null;
      const now = Date.now();
      if (jobReadCache.value && jobReadCache.url === location.href && now - jobReadCache.at < 2000) {
        return jobReadCache.value;
      }
      const job = JC.extractJobFromDocument(document, location.href);
      jobReadCache = { at: now, url: location.href, value: job };
      return job;
    } catch (_) {
      return null;
    }
  }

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
    /* No board, no URL match, no form — but the page reads like a posting
     * ("Job description", "Responsibilities", "Apply now"…). */
    const jc = keywordJob();
    if (jc && jc.isJob) return 'listing';
    return 'unknown';
  }

  /*
   * Is this page a job application at all?
   *
   * Without this check a run started on any tab — an Instagram feed, a news
   * article, a webmail inbox the user happened to be looking at — went ahead,
   * filled whatever looked like a field (a comment box, a search box) and only
   * stopped much later at "no Apply control found". That is the worst possible
   * behaviour: it touches unrelated pages, then reports a confusing failure.
   *
   * Evidence is collected, not guessed, and the run refuses unless at least one
   * kind is present. A page with no evidence is never touched — not even a
   * single field. `force` remains for the caller that genuinely knows better
   * (an employer ATS behind an unusual URL, ticked by the user themselves).
   */
  function jobPageEvidence() {
    const url = location.href;
    const found = [];

    try {
      if (JB.isJobBoard(url)) found.push('a known job board');
      if (JB.isJobListing(url)) found.push('a job-posting address');
      if (JB.isApplicationUrl(url)) found.push('an application-form address');
    } catch (_) {}

    /* schema.org JobPosting — what a posting publishes about itself. */
    try {
      const ld = Array.from(document.querySelectorAll('script[type="application/ld+json"]'))
        .map((s) => s.textContent || '').join(' ');
      if (/"JobPosting"/i.test(ld)) found.push('JobPosting structured data');
    } catch (_) {}

    /* Keyword recognition: an unknown careers page that reads like a posting. */
    try {
      const jc = keywordJob();
      if (jc && jc.isJob) {
        found.push(`job wording on the page (${(jc.signals || []).slice(0, 3).join(', ')})`);
      }
    } catch (_) {}

    /* An Apply control is the strongest DOM signal there is. */
    try {
      const controls = document.querySelectorAll('button, a[href], input[type="submit"]');
      for (const c of controls) {
        const text = String(c.textContent || c.value || '').replace(/\s+/g, ' ').trim();
        if (!text || text.length > 40) continue;
        if (/^(apply|apply now|apply for this job|easy apply|quick apply|start application|submit application|continue application)$/i.test(text)) {
          found.push('an Apply control');
          break;
        }
      }
    } catch (_) {}

    /* A form plus job wording: covers employer careers pages with no markup,
     * no recognisable board and a button that says "Send". */
    try {
      const counts = safeCounts();
      const body = String((document.body && document.body.innerText) || '').slice(0, 20000);
      const jobWords = /\b(job|jobs|position|vacancy|vacancies|career|careers|application|applicant|r[eé]sum[eé]|cv|employment|hiring|candidate|recruit)\b/i;
      if (counts.total >= 2 && jobWords.test(body)) found.push('a form with job wording on the page');
    } catch (_) {}

    return { ok: found.length > 0, found };
  }

  function safeCounts() {
    try {
      const api = globalThis.JafActions;
      if (api && api.counts) return api.counts() || { total: 0 };
    } catch (_) {}
    return { total: 0 };
  }

  /*
   * The posting on THIS page, read without touching it: schema.org JobPosting
   * first (it carries the full body), then the DOM selectors.
   *
   * The background calls this for a posting it just opened so "does this match
   * my CV?" is answered by the real description, not by the two-line snippet
   * the results list showed.
   */
  function readJob() {
    const url = location.href;
    try {
      const scripts = Array.from(document.querySelectorAll('script[type="application/ld+json"]')).map((s) => s.textContent || '');
      const job = JB.jobFromJsonLdText(scripts, url);
      if (job && job.title) return job;
      const docJob = JB.jobFromDocument(document, url);
      if (docJob && docJob.title) return Object.assign(docJob, { url });
      /* Unknown site: the keyword reader still finds the title and the body,
       * so the description gate and the tracker have something real. */
      const kwJob = keywordJob();
      if (kwJob && kwJob.title) return Object.assign({}, kwJob, { url });
      return Object.assign(docJob || {}, { url, title: String(document.title || '').slice(0, 300) });
    } catch (_) {
      return { url, title: String(document.title || '').slice(0, 300), description: '' };
    }
  }

  /* Capture the posting metadata from this tab and hand it to the background
   * so "read all tabs" produces a job list. */
  async function captureJob(extra) {
    const url = location.href;
    const job = readJob();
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
          /* The posting that sent this tab here (external apply) — the row's own
           * url is the employer's form, which cannot identify the posting. */
          jobUrl: job.url || '',
          host: state.host || location.hostname,
          filled: state.filled,
          aiAnswered: state.aiAnswered,
          /* The submit path knows the real role; the fill path only knows the
           * page heading, and its row was created first. */
          authoritative: true,
          notes: 'Submitted by autopilot (mode=full).'
            + (job.url && state.url && job.url !== state.url ? ` Posting: ${job.url}` : ''),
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
    /* Whatever the site pre-filled on this step is the user's own answer —
     * learn it before the fill adds anything (nothing is overwritten, so this
     * is the only moment those values can reach the memory). */
    try {
      if (typeof A.learnPrefilled === 'function') await A.learnPrefilled();
    } catch (_) {}
    try {
      filled = await A.fillAll();
    } catch (e) {
      pushStep(`Fill failed: ${e && e.message ? e.message : e}`, 'error');
    }
    if (ap.answerQuestions) {
      pushStep('Asking the local model to answer the open questions…');
      try {
        const r = (await A.answerQuestions()) || {};
        aiAnswered = r.filled || 0;
        if (r.error) {
          /* "AI is on" and "the model answered" are different facts. Say the
           * second one, with the reason, instead of silently reporting 0. */
          pushStep(`AI did not answer: ${r.error}`, 'skip');
        } else if (!aiAnswered) {
          pushStep(r.skipped ? `AI answered none — ${r.skipped} question(s) had no confident answer` : 'AI had nothing to answer on this step', 'skip');
        } else {
          pushStep(`AI answered ${aiAnswered} question(s)`, 'ok');
        }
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
    const roots = activeScope() || collectRoots();
    const base = JB.selectorsFor(location.href)[role] || [];
    let ordered = base;
    if (ap.learning !== false && L) {
      const { selectors, learned } = await L.orderSelectors(location.hostname, role, base, {
        minConfidence: 0.5,
      });
      ordered = selectors;
      if (learned.length) pushStep(`Using ${learned.length} learned selector(s) for "${role}"`, 'info');
    }
    const candidates = queryCandidates(ordered, roots).filter((c) => isUsableControl(c.el, role));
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
    const byText = findByText(hints[role] || [], roots, role);
    if (byText) return { el: byText, selector: `text:${role}` };
    return null;
  }

  /*
   * Ask the background to take over the tab the site just opened.
   *
   * Important: this is only called after an Apply click produced no form in
   * THIS tab. The background proves a new tab exists (openerTabId, or a tab
   * that did not exist when the run started) before doing anything, so a page
   * where Apply simply did nothing cannot silently trigger a second run.
   */
  async function requestExternalHandoff(mode, waitMs) {
    const api = globalThis.extApi || globalThis.chrome || globalThis.browser;
    if (!api || !api.runtime || !api.runtime.sendMessage) {
      return { ok: false, error: 'no runtime messaging available to follow the new tab' };
    }
    try {
      return await api.runtime.sendMessage({
        type: 'apply.external',
        payload: {
          mode: mode === 'fill-only' ? 'fill-only' : (mode || 'full'),
          sourceUrl: location.href,
          clickedAt: Date.now(),
          waitMs: waitMs || 12000,
          /* The employer page has no JobPosting metadata of its own — without
           * this the tracker row for the application is named after whatever
           * heading the ATS happens to show ("Apply for this role"). */
          job: state.job ? {
            title: state.job.title || '',
            company: state.job.company || '',
            location: state.job.location || '',
            url: state.job.url || location.href,
          } : null,
        },
      });
    } catch (e) {
      return { ok: false, error: e && e.message ? e.message : String(e) };
    }
  }

  /* Hand off to the employer tab the site opened, if there is one. */
  async function handoffToExternalTab(mode, waitMs) {
    const handoff = await requestExternalHandoff(mode, waitMs);
    if (handoff && handoff.ok) {
      state.externalTabId = handoff.tabId || null;
      state.phase = 'external';
      state.stopReason = `external application opened in a new tab (${handoff.url || 'unknown url'}) — filling and submitting there`;
      pushStep(`Handed the new tab (${handoff.host || 'employer site'}) to the background — it fills and submits there`, 'ok');
      return true;
    }
    if (handoff && handoff.error) pushStep(`External apply handoff: ${handoff.error}`, 'skip');
    return false;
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

    /* Checked before anything else, including the AI preflight: a page on the
     * never-run list must not even cost a model request. */
    const blockedSite = globalThis.jafBlockedHostMatch
      ? globalThis.jafBlockedHostMatch(host, settings.blockedSites)
      : (settings.blockedSites || []).some((b) => String(b).trim().toLowerCase() === String(host).toLowerCase());
    if (blockedSite) return refuse(`${host} is on the block list — allow it again from the popup to run here`);

    if (!ap.enabled && !o.force) {
      return refuse('Autopilot is off — enable it in Settings → Autopilot, or start the run from the popup which enables it for that run');
    }
    const mode = ['fill-only', 'fill-and-step', 'full'].includes(o.mode) ? o.mode : ap.mode;

    /*
     * Preflight the model before spending a run on a form.
     *
     * A run that reports "AI filled 0" is unreadable: it looks identical for
     * "no model configured", "the endpoint is down" and "the model had nothing
     * to add". One short round-trip at the start names the actual case in the
     * Progress tab, and never blocks the run — filling still happens without AI.
     */
    if (ap.answerQuestions) {
      const llm = settings.llm || {};
      if (!llm.enabled || !llm.endpoint || !llm.model) {
        pushStep('AI is switched on for this run but not configured (Settings → AI) — open questions will be left for you', 'skip');
      } else {
        try {
          const api = globalThis.extApi || globalThis.chrome;
          const check = await api.runtime.sendMessage({ type: 'llm.test', payload: { settings: llm } });
          const first = check && check.models && check.models[0];
          const name = (first && (first.id || first.name || first)) || llm.model;
          if (check && check.ok) pushStep(`AI ready — ${name} is answering`, 'ok');
          else pushStep(`AI is configured but not answering: ${(check && check.error) || 'no response from the endpoint'} — open questions will be left for you`, 'skip');
        } catch (e) {
          pushStep(`Could not check the AI model: ${e && e.message ? e.message : e}`, 'skip');
        }
      }
    }

    /* A results list is a queue of postings, not one application. Running
     * autopilot here used to end in "no Apply control found" and hide the real
     * path: the search driver (popup → Tabs & Autopilot → Apply to matching
     * jobs) opens each match as its own page. */
    if (JB.isSearchResults(url)) {
      return refuse('this is a job-results list — use "Apply to matching jobs" in the popup so each CV match is opened as its own page');
    }

    const allowed = JB.applyAllowed(ap, board.id);
    if (!allowed.ok && !o.force) {
      return refuse(`${allowed.reason} — remove it from Settings → Autopilot to run here`);
    }

    /*
     * The page gate. Checked before a single field is touched: a run must never
     * start on a page that is not a job posting or an application form (the tab
     * the user happens to be on is not consent to fill it).
     */
    const evidence = jobPageEvidence();
    if (!evidence.ok && !o.force) {
      return refuse(`this page is not a job application or posting (checked: ${host}${location.pathname.slice(0, 40)} — no job-board, posting, Apply control or application form found) — nothing was touched. Open the posting or the application form and run there`);
    }
    if (evidence.ok) pushStep(`Page check: this is ${evidence.found[0]}`, 'ok');

    state = freshState();
    /* A new run may legitimately click what an earlier run clicked. */
    clickedLabels = new WeakMap();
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
    const capturedJob = await captureJob().catch(() => null);
    /* On an external-apply tab the background passes the posting that sent us
     * here, so the application is recorded against the real role. */
    state.job = o.jobContext ? Object.assign({}, capturedJob || {}, o.jobContext) : capturedJob;

    /* Hard stop at a sign-in wall (fill-only still works — it touches no button). */
    if (mode !== 'fill-only' && pageHasLoginWall()) {
      return refuse('this page is behind a login — sign in from the popup (🔐 Log in), then run autopilot again');
    }

    try {
      if (mode === 'fill-only') {
        if (await isBlockedNow()) return refuse(`${host} is on the block list — nothing was filled`);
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

  /*
   * A person reads a posting before applying — scrolls down through the
   * description, pauses, then comes back to the top and clicks Apply. A run
   * that clicks 700 ms after the page opened is the clearest sign of a script
   * there is, and it also skips whatever lazy content the site renders on
   * scroll (requirements often listed near the bottom).
   */
  async function readThePosting(ap) {
    if (ap.humanize === false) return;
    const doc = document.documentElement;
    const height = Math.max(doc ? doc.scrollHeight : 0, document.body ? document.body.scrollHeight : 0);
    const view = window.innerHeight || 800;
    if (height < view * 1.4) return;
    pushStep('Reading the posting first', 'info');
    try { window.scrollTo({ top: 0, behavior: 'smooth' }); } catch (_) {}
    await sleep(400 + Math.random() * 600);
    const steps = Math.min(4, Math.max(2, Math.round(height / view) - 1));
    for (let i = 1; i <= steps; i++) {
      if (cancelRequested || await isBlockedNow()) return;
      const top = Math.round((height - view) * (i / steps) * (0.6 + Math.random() * 0.4));
      try { window.scrollTo({ top, behavior: 'smooth' }); } catch (_) {}
      await sleep(700 + Math.random() * 1300);
    }
    try { window.scrollTo({ top: 0, behavior: 'smooth' }); } catch (_) {}
    await sleep(350 + Math.random() * 500);
  }

  async function runApplyLoop(ap, mode) {
    const kind = pageKind();
    pushStep(`Page looks like: ${kind}`);

    if (kind !== 'form') {
      state.phase = 'find-apply';
      await readThePosting(ap);
      /* Already sent? LinkedIn swaps the Apply button for "Applied 2 days
       * ago". Clicking there files a fake failure and wastes a run. */
      const already = detectAlreadyApplied();
      if (already) {
        pushStep(`Already applied to this posting (${already})`, 'skip');
        state.phase = 'done';
        state.stopReason = 'already applied — nothing to do';
        return;
      }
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
        /* External apply can open a new tab *without* touching this page's DOM,
         * so a "dead" click is not failure yet — check for the tab first. */
        if (mode !== 'fill-only' && await handoffToExternalTab(mode, 4000)) return;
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
      /* A modal (LinkedIn Easy Apply) is a form even when its first step has
       * no inputs, so the dialog itself counts as "the form opened". */
      let opened = await waitFor(() => pageKind() === 'form' || visibleFieldCount() >= 2 || hasOpenDialog(), ap.stepTimeoutMs, 250);
      if (!opened) {
        if (clickLeaveInterstitial()) {
          pushStep('Clicked the "leaving this site" confirmation', 'info');
          opened = await waitFor(() => pageKind() === 'form' || visibleFieldCount() >= 2 || hasOpenDialog(), 5000, 200);
        }
      }
      if (!opened) {
        /* External apply: the site opens the employer's form in a NEW tab. A
         * page script cannot see other tabs, so the background follows the tab
         * and runs the same autopilot there (fill → Next → Submit). */
        pushStep('No form in this tab — checking whether the site opened one elsewhere', 'info');
        if (await handoffToExternalTab(mode, 12000)) return;
        /*
         * No form here and no tab elsewhere means the Apply click did nothing
         * useful. The loop used to carry on over whatever the page had, and the
         * only controls with a matching label on a job posting are its Save /
         * Follow / Message / pagination buttons — the random clicking. A page
         * with no application form has no next step, so the run stops and says
         * why instead of touching it.
         */
        const msg = 'Apply was clicked but no application form appeared — stopping instead of clicking page controls';
        pushStep(msg, 'skip');
        state.phase = 'done';
        state.awaitingUser = true;
        state.stopReason = msg;
        await recordError('click-apply', msg, domOutline(40));
        return;
      }
      await humanDelay(ap);
    }

    for (state.stepIndex = 1; state.stepIndex <= ap.maxSteps; state.stepIndex++) {
      if (cancelRequested) {
        state.stopReason = 'stopped by user';
        pushStep('Stopped by user', 'skip');
        return;
      }
      if (await isBlockedNow()) {
        const msg = `${host} was added to the never-run list — run stopped`;
        pushStep(msg, 'skip');
        state.phase = 'done';
        state.stopReason = msg;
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
        /*
         * Two different truths, and they need different words: either the page
         * has no forward control at all (single-page form, already complete),
         * or the control we just clicked is still sitting there unchanged — the
         * site ignored it. Saying "nothing found" for the second case used to be
         * the only hint a user got, and the old code's answer was to keep
         * clicking, which is how a run ended up on the page's other buttons.
         */
        const last = state.lastAction;
        let stuck = false;
        try {
          stuck = !!(last && last.el && last.el.isConnected !== false && isVisible(last.el)
            && controlLabelFor(last.el) === last.label);
        } catch (_) { stuck = false; }
        const msg = stuck
          ? `${last.role === 'submit' ? 'Submit' : 'Next'} control (${last.selector}) is still on screen, unchanged, after it was clicked — the site ignored it, so the run stopped instead of clicking it (or the page's other buttons) again`
          : 'No Next/Continue/Submit control found — form may be single-page or fully filled';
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
        /* The run's own summary must carry the reason, not a generic string:
         * "no forward control found" is what the popup and the console show. */
        state.stopReason = pageHasLoginWall()
          ? 'this page is behind a login — sign in from the popup (🔐 Log in), then run again'
          : msg;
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
      state.lastAction = {
        role: isSubmit ? 'submit' : 'next',
        selector: String(next.selector || ''),
        label: controlLabelFor(next.el),
        el: next.el,
        at: Date.now(),
      };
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
      /*
       * A clicked Submit is not a sent application: a validation error also
       * changes the DOM. Only a visible confirmation counts — otherwise the
       * tracker would record applications that never left the browser.
       */
      if (isSubmit && mode === 'full') {
        const confirmed = await waitFor(() => submissionConfirmed(), 8000, 300);
        if (confirmed) {
          await dismissConfirmation();
          await logSubmittedApplication();
          state.phase = 'done';
          state.stopReason = 'application submitted — the site confirmed it';
          pushStep('Submitted — the site confirmed the application', 'ok');
          return;
        }
        const msg = 'Submit was clicked but no confirmation appeared — check this tab';
        pushStep(msg, 'error');
        await recordError('submit', msg, domOutline(30));
        state.phase = 'awaiting-user';
        state.awaitingUser = true;
        state.stopReason = msg;
        return;
      }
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
      externalTabId: state.externalTabId,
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
      /* The posting's own title/company/description, without saving anything.
       * Used to score a posting against the CV in the tab already open. */
      case 'read-job':
        try {
          sendResponse({ ok: true, job: readJob() });
        } catch (e) {
          sendResponse({ ok: false, error: e && e.message ? e.message : String(e) });
        }
        return false;
      /* Read the postings on a results page (read-only — nothing is clicked). */
      case 'collect-jobs':
        sendResponse(collectJobs());
        return false;
      /* Scroll the virtualised results list so every card is in the DOM before
       * `collect-jobs` reads it. Nothing on the page is clicked. */
      case 'expand-jobs':
        expandJobs(msg.payload).then((r) => sendResponse(r)).catch((e) => sendResponse({ ok: false, error: String(e) }));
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
    readJob,
    collectJobs,
    expandJobs,
    pageKind,
    classifyControl,
    // Exposed for tests / debugging from the console.
    _internal: {
      domOutline,
      collectRoots,
      clickElement,
      findByText,
      textMatchScore,
      isUsableControl,
      controlLabelFor,
      insidePageChrome,
      NEVER_CONTROL_RE,
      ownText,
      labelText,
      queryCandidates,
      visibleDialogs,
      submissionConfirmed,
      detectAlreadyApplied,
      jobPageEvidence,
    },
  };
})();

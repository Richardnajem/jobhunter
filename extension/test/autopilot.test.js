'use strict';

/*
 * Autopilot safety tests.
 *
 * The one behaviour that must never regress is the submit gate: anything that
 * *might* be the final Submit has to be classified as 'submit', because the
 * orchestrator refuses to click that outside mode 'full'. A false 'next' here
 * means clicking Submit on a real application.
 */

const { test, beforeEach } = require('node:test');
const assert = require('node:assert/strict');

/* autopilot.js runs in page context; in Node we fake just enough for it to
 * load as the top frame. */
function installDomShims() {
  globalThis.window = globalThis;
  globalThis.top = globalThis;
  globalThis.document = {
    querySelectorAll: () => [],
    querySelector: () => null,
    documentElement: null,
    title: 'Test Page',
  };
  globalThis.getComputedStyle = () => ({ visibility: 'visible', display: 'block', opacity: '1' });
  /* A content script always has a page location, and start() reads it up front
   * so every refusal can name the tab it came from. */
  globalThis.location = { href: 'https://jobs.example.com/apply', hostname: 'jobs.example.com' };
  globalThis.MutationObserver = class {
    observe() {}
    disconnect() {}
  };
}

function makeChromeMock() {
  const store = {};
  return {
    storage: {
      local: {
        get: (keys) => Promise.resolve(keys ? Object.fromEntries(keys.map((k) => [k, store[k]])) : { ...store }),
        set: (obj) => { Object.assign(store, obj); return Promise.resolve(); },
        clear: () => { for (const k of Object.keys(store)) delete store[k]; return Promise.resolve(); },
      },
    },
  };
}

function fakeEl(opts) {
  const o = opts || {};
  const attrs = o.attrs || {};
  return {
    tagName: String(o.tag || 'button').toUpperCase(),
    id: o.id || '',
    value: o.value || '',
    childNodes: [{ nodeType: 3, nodeValue: o.text || '' }],
    getAttribute: (k) => (k in attrs ? attrs[k] : null),
    getBoundingClientRect: () => o.rect || { width: 120, height: 28 },
    scrollIntoView() {},
    dispatchEvent() {},
    click() {},
  };
}

function fakeRoot(els) {
  return {
    querySelectorAll: (tag) => {
      const bare = tag.split('[')[0].toLowerCase();
      return els.filter((e) => e.tagName.toLowerCase() === bare);
    },
  };
}

beforeEach(() => {
  installDomShims();
  globalThis.chrome = makeChromeMock();
  for (const p of ['../lib/storage.js', '../lib/jobboards.js', '../lib/learning.js', '../content/autopilot.js']) {
    delete require.cache[require.resolve(p)];
  }
  require('../lib/storage.js');
  require('../lib/jobboards.js');
  require('../lib/learning.js');
});

function loadAutopilot() {
  require('../content/autopilot.js');
  return globalThis.Autopilot;
}

const JB = () => globalThis.JobBoards;
const HINTS = () => JB().SHARED_HINTS;

test('autopilot exposes the top-frame API', () => {
  const A = loadAutopilot();
  assert.equal(A.isTopFrame, true);
  assert.equal(typeof A.start, 'function');
  assert.equal(typeof A.stop, 'function');
  assert.equal(typeof A.status, 'function');
  assert.equal(typeof A.captureJob, 'function');
});

test('obvious Next/Continue controls are classified as next', () => {
  const A = loadAutopilot();
  const hints = HINTS();
  for (const label of ['Next', 'Next step', 'Continue', 'Save and continue', 'Review']) {
    assert.equal(A.classifyControl(fakeEl({ text: label }), hints), 'next', label);
  }
});

test('Submit wording is always classified as submit', () => {
  const A = loadAutopilot();
  const hints = HINTS();
  for (const label of ['Submit application', 'Submit', 'Send application', 'Finish and submit']) {
    assert.equal(A.classifyControl(fakeEl({ text: label }), hints), 'submit', label);
  }
});

test('a control that says both Continue and submit resolves to submit', () => {
  const A = loadAutopilot();
  assert.equal(A.classifyControl(fakeEl({ text: 'Continue and submit' }), HINTS()), 'submit');
});

test('an ambiguous type=submit button is treated as submit, not next', () => {
  const A = loadAutopilot();
  const el = fakeEl({ text: 'Send', attrs: { type: 'submit' } });
  assert.equal(A.classifyControl(el, HINTS()), 'submit');
});

test('Apply wording is classified as apply', () => {
  const A = loadAutopilot();
  const hints = HINTS();
  assert.equal(A.classifyControl(fakeEl({ text: 'Easy Apply' }), hints), 'apply');
  assert.equal(A.classifyControl(fakeEl({ text: 'Apply now' }), hints), 'apply');
});

test('the button signature is used when the text says nothing', () => {
  const A = loadAutopilot();
  const hints = HINTS();
  assert.equal(A.classifyControl(fakeEl({ text: '→', attrs: { 'aria-label': 'Submit application' } }), hints), 'submit');
  assert.equal(A.classifyControl(fakeEl({ text: '→', attrs: { 'aria-label': 'Continue to next step' } }), hints), 'next');
  assert.equal(A.classifyControl(fakeEl({ text: '?' }), hints), 'other');
  assert.equal(A.classifyControl(null, hints), 'other');
});

test('ownText reads only an element\'s own text, not its subtree', () => {
  const A = loadAutopilot();
  const el = fakeEl({ text: 'Own label' });
  el.childNodes.push({ nodeType: 1, nodeValue: 'ignored child text', textContent: 'ignored child text' });
  assert.equal(A._internal.ownText(el), 'Own label');
  assert.equal(A._internal.ownText(null), '');
});

test('findByText matches visible buttons by wording', () => {
  const A = loadAutopilot();
  const applyBtn = fakeEl({ text: 'Easy Apply' });
  const root = fakeRoot([applyBtn]);
  assert.equal(A._internal.findByText(['easy apply'], [root]), applyBtn);
});

test('findByText skips invisible controls', () => {
  const A = loadAutopilot();
  const hidden = fakeEl({ text: 'Apply now', rect: { width: 0, height: 0 } });
  const root = fakeRoot([hidden]);
  assert.equal(A._internal.findByText(['apply now'], [root]), null);
});

test('findByText refuses agreement / certification controls', () => {
  const A = loadAutopilot();
  const certify = fakeEl({ text: 'I certify the information is accurate' });
  const root = fakeRoot([certify]);
  assert.equal(A._internal.findByText(['i certify'], [root]), null);
  assert.equal(A._internal.findByText(['certify'], [root]), null);
});

test('findByText returns null when nothing matches', () => {
  const A = loadAutopilot();
  assert.equal(A._internal.findByText(['apply'], [fakeRoot([])]), null);
  assert.equal(A._internal.findByText([], [fakeRoot([])]), null);
});

/*
 * Random-button regressions.
 *
 * Every case below was a real wrong click: a posting's own Save / Follow /
 * Message buttons, the header's "Review your profile" (which the old substring
 * search matched for the hint "review"), and the results list's "Next page"
 * pagination matched for "next".
 */
test('controls that are never a step forward are refused for every role', () => {
  const A = loadAutopilot();
  const labels = ['Save', 'Save job', 'Follow', 'Message', 'Share', 'Show more', 'Next page', 'Apply filters', 'Dismiss', 'Back'];
  for (const label of labels) {
    for (const role of ['apply', 'next', 'submit']) {
      assert.equal(A._internal.isUsableControl(fakeEl({ text: label }), role), false, `${label} / ${role}`);
    }
  }
  assert.equal(A._internal.isUsableControl(fakeEl({ text: 'Next' }), 'next'), true);
  assert.equal(A._internal.isUsableControl(fakeEl({ text: 'Easy Apply' }), 'apply'), true);
});

test('disabled and aria-disabled controls are never clicked', () => {
  const A = loadAutopilot();
  const disabled = fakeEl({ text: 'Next' });
  disabled.disabled = true;
  assert.equal(A._internal.isUsableControl(disabled, 'next'), false);
  assert.equal(A._internal.isUsableControl(fakeEl({ text: 'Next', attrs: { 'aria-disabled': 'true' } }), 'next'), false);
});

test('controls inside the site header/nav/footer are not used', () => {
  const A = loadAutopilot();
  const inNav = fakeEl({ text: 'Apply now', tag: 'a' });
  inNav.closest = (sel) => (String(sel).includes('nav') ? inNav : null);
  assert.equal(A._internal.insidePageChrome(inNav), true);
  assert.equal(A._internal.isUsableControl(inNav, 'apply'), false);

  /* …but the same control inside a dialog is fine: Easy Apply's footer is in a
   * dialog, not in the site's footer. */
  const inDialog = fakeEl({ text: 'Next' });
  inDialog.closest = (sel) => (String(sel).includes('dialog') ? inDialog : null);
  assert.equal(A._internal.isUsableControl(inDialog, 'next'), true);
});

test('a control already clicked in this run is not offered again', () => {
  const A = loadAutopilot();
  const el = fakeEl({ text: 'Next' });
  assert.equal(A._internal.isUsableControl(el, 'next'), true);
  A._internal.clickElement(el);
  assert.equal(A._internal.isUsableControl(el, 'next'), false);
});

test('the same reused Next button is usable again after the step content changes', () => {
  /* LinkedIn 2026 Easy Apply keeps ONE Next button across steps (label stays
   * "Next", only the dialog content changes). It must be clickable on step 2,
   * and still refused if the step did not move. */
  const A = loadAutopilot();
  globalThis.document.body = { innerText: 'Apply — 1/6 pages Contact info' };
  const el = fakeEl({ text: 'Next' });
  assert.equal(A._internal.isUsableControl(el, 'next'), true);
  A._internal.clickElement(el);
  assert.equal(A._internal.isUsableControl(el, 'next'), false, 'same step → refused');
  globalThis.document.body.innerText = 'Apply — 2/6 pages Resume';
  assert.equal(A._internal.isUsableControl(el, 'next'), true, 'new step → usable again');
});

test('text matching needs a whole word, so "preview" is not "review"', () => {
  const A = loadAutopilot();
  assert.equal(A._internal.textMatchScore('next', 'next'), 3);
  assert.equal(A._internal.textMatchScore('continue to next step', 'next'), 1);
  assert.equal(A._internal.textMatchScore('next page', 'next'), 2);
  assert.equal(A._internal.textMatchScore('preview', 'review'), 0);
  assert.equal(A._internal.textMatchScore('preview', 'preview'), 3);
});

test('the text fallback prefers an exact label over a partial one', () => {
  const A = loadAutopilot();
  const partial = fakeEl({ text: 'Apply now' });
  const exact = fakeEl({ text: 'Easy Apply' });
  const root = fakeRoot([partial, exact]);
  assert.equal(A._internal.findByText(['easy apply', 'apply'], [root], 'apply'), exact);
});

test('the text fallback never offers the header link or the pagination control', () => {
  const A = loadAutopilot();
  const headerLink = fakeEl({ text: 'Review your profile', tag: 'a' });
  headerLink.closest = (sel) => (String(sel).includes('nav') || String(sel).includes('header') ? headerLink : null);
  const nextPage = fakeEl({ text: 'Next page', tag: 'a' });
  const modalNext = fakeEl({ text: 'Review', attrs: { 'aria-label': 'Review your application' } });
  const root = fakeRoot([headerLink, nextPage, modalNext]);
  /* LinkedIn's next hints are what the button in the Easy Apply footer uses. */
  const found = A._internal.findByText(
    ['continue to next step', 'review your application', 'review'],
    [root],
    'next'
  );
  assert.equal(found, modalNext);
  assert.equal(A._internal.findByText(['next'], [fakeRoot([nextPage])], 'next'), null);
});

test('queryCandidates honours selector order and stops at the first hit', () => {
  const A = loadAutopilot();
  const el = fakeEl({ text: 'x' });
  const root = {
    querySelectorAll: (sel) => (sel === 'second' ? [el] : []),
  };
  const found = A._internal.queryCandidates(['first', 'second', 'third'], [root]);
  assert.equal(found.length, 1);
  assert.equal(found[0].selector, 'second');
});

test('queryCandidates survives an invalid selector instead of throwing', () => {
  const A = loadAutopilot();
  const root = {
    querySelectorAll: (sel) => {
      if (sel === ':::bad') throw new Error('invalid selector');
      return [];
    },
  };
  assert.deepEqual(A._internal.queryCandidates([':::bad', 'button'], [root]), []);
});

test('stop() is safe when nothing is running and status is a stable shape', () => {
  const A = loadAutopilot();
  A.stop('unit test');
  const s = A.status();
  assert.equal(s.running, false);
  assert.equal(s.awaitingUser, false);
  assert.ok(Array.isArray(s.steps));
  assert.equal(typeof s.phase, 'string');
});

test('start() refuses to run when autopilot is disabled in settings', async () => {
  const A = loadAutopilot();
  const res = await A.start({});
  assert.equal(res.ok, false);
  assert.match(res.error, /Autopilot is off/);
});

test('stop() marks the run as awaiting nothing but records the reason', () => {
  const A = loadAutopilot();
  A.stop('user asked');
  assert.equal(A.status().stopReason, 'user asked');
});

test('LinkedIn Easy Apply buttons classify as next / submit with the board hints', () => {
  const A = loadAutopilot();
  const hints = JB().hintsFor('https://www.linkedin.com/jobs/view/4012345678/');
  /* The modal's forward buttons say Next / Review, and only the review step
   * holds the real Submit. A regression here would click Submit early. */
  assert.equal(A.classifyControl(fakeEl({ text: 'Next', attrs: { 'aria-label': 'Continue to next step' } }), hints), 'next');
  assert.equal(A.classifyControl(fakeEl({ text: 'Review', attrs: { 'aria-label': 'Review your application' } }), hints), 'next');
  assert.equal(A.classifyControl(fakeEl({ text: 'Submit application', attrs: { 'aria-label': 'Submit application' } }), hints), 'submit');
});

test('start() refuses a results page and points at the search driver', async () => {
  const A = loadAutopilot();
  globalThis.location = {
    href: 'https://www.linkedin.com/jobs/search/?keywords=operations',
    hostname: 'www.linkedin.com',
  };
  const res = await A.start({ force: true });
  assert.equal(res.ok, false);
  assert.match(res.error, /results list/);
  assert.equal(res.phase, 'refused');
});

test('collectJobs returns a stable shape even when nothing is on the page', () => {
  const A = loadAutopilot();
  const res = A.collectJobs();
  assert.equal(res.ok, true);
  assert.ok(Array.isArray(res.cards));
  assert.equal(res.count, 0);
  assert.equal(typeof res.url, 'string');
  assert.equal(typeof res.searchPage, 'boolean');
});

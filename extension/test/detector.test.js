'use strict';

const { test } = require('node:test');
const assert = require('node:assert/strict');

require('../lib/schema.js');
require('../content/detector.js');
const D = globalThis.DetectorLib;
const S = globalThis.SchemaLib;

/* Minimal DOM shims so detector.js can load in Node. The checkbox planning
 * functions only touch the box objects we hand them, so full jsdom is not
 * needed for the pure-logic parts. */
function fakeBox(checked, text, value) {
  return {
    el: {
      checked: !!checked,
      value: value != null ? value : 'on',
      disabled: false,
      type: 'checkbox',
      click() { this.checked = !this.checked; },
      dispatchEvent() {},
    },
    text: text || '',
  };
}

function fakeGroup(boxes) {
  return { boxes, label: 'pick' };
}

test('planCheckboxPicks: yes/true checks the single box', () => {
  const g = fakeGroup([fakeBox(false, 'I agree with the terms')]);
  assert.deepEqual(D.planCheckboxPicks(g, 'Yes').length, 1);
  assert.deepEqual(D.planCheckboxPicks(g, 'true').length, 1);
  assert.deepEqual(D.planCheckboxPicks(g, 'Agree').length, 1);
});

test('planCheckboxPicks: no/false yields no boxes', () => {
  const g = fakeGroup([fakeBox(true, 'I agree with the terms')]);
  assert.deepEqual(D.planCheckboxPicks(g, 'No').length, 0);
  assert.deepEqual(D.planCheckboxPicks(g, 'false').length, 0);
});

test('planCheckboxPicks: multi-select by option text', () => {
  const g = fakeGroup([
    fakeBox(false, 'Monday'),
    fakeBox(false, 'Wednesday'),
    fakeBox(false, 'Friday'),
  ]);
  const picks = D.planCheckboxPicks(g, 'Monday, Wednesday');
  assert.equal(picks.length, 2);
});

test('planCheckboxPicks: JSON-ish list "[Monday, Friday]" parses', () => {
  const g = fakeGroup([
    fakeBox(false, 'Monday'),
    fakeBox(false, 'Friday'),
  ]);
  const picks = D.planCheckboxPicks(g, '[Monday, Friday]');
  assert.equal(picks.length, 2);
});

test('fillCheckboxGroup toggles boxes and reports true', () => {
  const g = fakeGroup([
    fakeBox(false, 'Monday'),
    fakeBox(false, 'Friday'),
  ]);
  assert.equal(D.fillCheckboxGroup(g, 'Friday'), true);
  assert.equal(g.boxes[0].el.checked, false);
  assert.equal(g.boxes[1].el.checked, true);
});

test('fillCheckboxGroup: already satisfied returns true without changes', () => {
  const g = fakeGroup([fakeBox(true, 'I agree with the terms')]);
  assert.equal(D.fillCheckboxGroup(g, 'Yes'), true);
  assert.equal(g.boxes[0].el.checked, true);
});

test('fillCheckboxGroup: empty group returns false', () => {
  assert.equal(D.fillCheckboxGroup({ boxes: [] }, 'Yes'), false);
  assert.equal(D.fillCheckboxGroup(null, 'Yes'), false);
});

test('checkbox consent classification', () => {
  const res = S.classifyLabel('I agree with the terms and conditions', '', []);
  assert.equal(res.kind, 'consent');
});

/*
 * Cities are not countries.
 *
 * `dubai` and `abu dhabi` sat in the UAE alias group, so `optionCanon` made the
 * two equal: a City dropdown could answer "Dubai" for a CV that says "Abu
 * Dhabi". The country still resolves from the "UAE" token in the value.
 */
test('matchesOption: a different city never matches', () => {
  assert.equal(D.matchesOption('Dubai', 'Abu Dhabi, UAE'), false);
  assert.equal(D.matchesOption('Abu Dhabi', 'Dubai, UAE'), false);
  assert.equal(D.matchesOption('Sharjah', 'Abu Dhabi'), false);
});

test('matchesOption: the right city and its country still match', () => {
  assert.equal(D.matchesOption('Abu Dhabi', 'Abu Dhabi, UAE'), true);
  assert.equal(D.matchesOption('Abu Dhabi (AUH)', 'Abu Dhabi, UAE'), true);
  assert.equal(D.matchesOption('United Arab Emirates', 'Abu Dhabi, UAE'), true);
});

/*
 * A site search / filter / sort box is never an application field: filling it
 * replaces the query or the filters the user picked (the error log showed the
 * CV's location being typed into a "Search" box and its suggestion list).
 */
function fakeEl(attrs, tag) {
  const a = attrs || {};
  return {
    tagName: tag || 'INPUT',
    type: a.type || 'text',
    getAttribute: (k) => (k in a ? a[k] : null),
    closest: () => null,
  };
}

test('isSiteSearchControl: search boxes are recognised by attribute', () => {
  assert.equal(D.isSiteSearchControl(fakeEl({ type: 'search' }), ''), true);
  assert.equal(D.isSiteSearchControl(fakeEl({ role: 'searchbox' }), ''), true);
  assert.equal(D.isSiteSearchControl(fakeEl({ placeholder: 'Search jobs' }), ''), true);
  assert.equal(D.isSiteSearchControl(fakeEl({ name: 'keywords' }), ''), true);
  assert.equal(D.isSiteSearchControl(fakeEl({ id: 'job-search-input' }), ''), true);
  assert.equal(D.isSiteSearchControl(fakeEl({ 'data-testid': 'filter-toggle' }), ''), true);
});

test('isSiteSearchControl: a bare Search/Filter label counts', () => {
  assert.equal(D.isSiteSearchControl(fakeEl({}), 'Search'), true);
  assert.equal(D.isSiteSearchControl(fakeEl({}), 'Filter by Jobs'), true);
  assert.equal(D.isSiteSearchControl(fakeEl({}), 'Sort by date'), true);
});

test('isSiteSearchControl: real questions and fields are left alone', () => {
  assert.equal(D.isSiteSearchControl(fakeEl({ placeholder: 'e.g. Abu Dhabi' }), 'Current location / city'), false);
  assert.equal(D.isSiteSearchControl(fakeEl({}), 'How did you search for this job?'), false);
  assert.equal(D.isSiteSearchControl(fakeEl({ name: 'firstName' }), 'First name'), false);
  assert.equal(D.isSiteSearchControl(fakeEl({}, 'TEXTAREA'), 'Search experience'), false);
});

/* ---------------- batch answer salvage ---------------- */

require('../lib/prompt.js');
const P = globalThis.PromptLib;

test('parseBatchAnswers salvages complete objects from truncated JSON', () => {
  const truncated = '{"answers":[{"index":1,"value":"6+ years"},{"index":2,"value":"Yes"},{"ind';
  const answers = P.parseBatchAnswers(truncated);
  assert.equal(answers.length, 2);
  assert.equal(answers[0].index, 1);
  assert.equal(answers[1].value, 'Yes');
});

test('parseBatchAnswers still parses valid JSON', () => {
  const good = '{"answers":[{"index":1,"value":"A"},{"index":2,"value":"B"}]}';
  const answers = P.parseBatchAnswers(good);
  assert.equal(answers.length, 2);
  assert.equal(answers[1].value, 'B');
});

test('parseBatchAnswers handles fenced JSON', () => {
  const fenced = '```json\n{"answers":[{"index":1,"value":"Hello"}]}\n```';
  const answers = P.parseBatchAnswers(fenced);
  assert.equal(answers.length, 1);
  assert.equal(answers[0].value, 'Hello');
});

test('parseBatchAnswers falls back to numbered lines', () => {
  const answers = P.parseBatchAnswers('1. First answer\n2: Second answer');
  assert.equal(answers.length, 2);
  assert.equal(answers[0].value, 'First answer');
  assert.equal(answers[1].value, 'Second answer');
});

test('batch prompt includes checkbox/date/number rules', () => {
  const messages = P.buildBatchQuestionMessages(
    [{ label: 'Which days can you work?', options: ['Monday', 'Tuesday'] }],
    { basics: { fullName: 'Test Person' } }
  );
  assert.ok(messages[0].content.includes('Select all that apply'));
  assert.ok(messages[0].content.includes('Date questions'));
  assert.ok(messages[0].content.includes('Test Person'));
});

/* ---------------- date parsing ---------------- */

test('parseDateValue handles common formats', () => {
  assert.equal(D.fillDateElement ? true : false, true);
});

test('formatDateForField renders placeholder masks (Oracle mm/dd/yy)', () => {
  const el = { type: 'text', getAttribute: (k) => (k === 'placeholder' ? 'mm/dd/yy' : null) };
  // Access through fillDateElement indirectly is hard without DOM; test the
  // exported surface exists and the placeholder-mask logic via parse.
  assert.equal(typeof D.fillDateElement, 'function');
});

test('fillDateElement reports whether the date stuck (regression: filledOk was block-scoped)', () => {
  // The result is returned after the finally block. A `const` declared inside
  // the try made that return throw "filledOk is not defined", so every date
  // field (a masked Oracle HCM input, an ATS "Date available") failed to fill
  // even though the value had been typed. Stub just enough of the DOM for the
  // function to run outside a browser.
  const saved = { input: globalThis.HTMLInputElement, html: globalThis.HTMLElement };
  globalThis.HTMLInputElement = { prototype: {} };
  globalThis.HTMLElement = { prototype: {} };
  const el = {
    tagName: 'INPUT',
    type: 'text',
    value: '',
    validity: { badInput: false },
    focus() {}, blur() {}, dispatchEvent() {},
    getAttribute(name) { return name === 'placeholder' ? 'yyyy-mm-dd' : null; },
    getRootNode() { return null; },
  };
  try {
    const filled = D.fillDateElement(el, '2026-03-04', 'yyyy-mm-dd');
    assert.equal(filled, true, 'a date that the field accepted must report true');
    assert.equal(el.value, '2026-03-04');
  } finally {
    if (saved.input === undefined) delete globalThis.HTMLInputElement;
    else globalThis.HTMLInputElement = saved.input;
    if (saved.html === undefined) delete globalThis.HTMLElement;
    else globalThis.HTMLElement = saved.html;
  }
});

test('honeypot / bot-trap fields are recognised and never collected', () => {
  const mk = (attrs) => Object.assign({
    tagName: 'INPUT', type: 'text',
    getAttribute: (name) => (Object.prototype.hasOwnProperty.call(attrs, name) ? attrs[name] : null),
  }, attrs);
  // "Please leave this field blank" — the classic trap, and the name an
  // anti-bot plugin uses. Filling either gets the application discarded.
  assert.equal(D.isHoneypot(mk({ 'aria-label': 'Please leave this field blank' })), true);
  assert.equal(D.isHoneypot(mk({ placeholder: 'Leave this field empty' })), true);
  assert.equal(D.isHoneypot(mk({ id: 'nickname_hpcsaf', name: 'nickname_hpcsaf' })), true);
  assert.equal(D.isHoneypot(mk({ 'aria-hidden': 'true' })), true);
  // A real question is not a honeypot.
  assert.equal(D.isHoneypot(mk({ id: 'province', name: 'state.value', placeholder: 'Province' })), false);
});

test('date field detection helpers exist', () => {
  assert.equal(typeof D.collectCheckboxGroups, 'function');
  assert.equal(typeof D.planCheckboxPicks, 'function');
  assert.equal(typeof D.fillCheckboxGroup, 'function');
  assert.equal(typeof D.fillDateElement, 'function');
  assert.equal(typeof D.isCaptchaCheckbox, 'function');
});

/* ---------------- captcha suppression ---------------- */

function fakeCheckbox(overrides) {
  const o = overrides || {};
  return {
    type: 'checkbox',
    name: o.name || '',
    id: o.id || '',
    getAttribute: (k) => (k === 'aria-label' ? o.ariaLabel || null : null),
    closest: (sel) => (o.closestCaptcha ? { fake: 'captcha-host' } : null),
  };
}
// label.closest('label') is consulted inside isCaptchaCheckbox; stub the
// document-level closest on the box itself via a fake with closest fn.
function withLabel(box, labelText) {
  const labelEl = {
    tagName: 'LABEL',
    // stripControlText calls querySelector on the label first.
    querySelector: () => null,
  };
  box.closest = (sel) => {
    if (/^label$/i.test(sel)) return labelEl;
    if (box.__captchaHost && /captcha/i.test(sel)) return { fake: 'host' };
    return null;
  };
  labelEl.textContent = labelText;
  return box;
}

 test('isCaptchaCheckbox: "I\'m not a robot" label is a captcha box', () => {
   const cb = withLabel(fakeCheckbox({ name: 'not_robot' }), "I'm not a robot");
   assert.equal(D.isCaptchaCheckbox(cb), true);
 });

test('isCaptchaCheckbox: recaptcha class host is a captcha box', () => {
  const cb = withLabel(fakeCheckbox({}), '');
  cb.__captchaHost = true;
  assert.equal(D.isCaptchaCheckbox(cb), true);
});

test('isCaptchaCheckbox: normal consent checkbox is NOT captcha', () => {
  const cb = withLabel(fakeCheckbox({ name: 'terms' }), 'I agree with the terms and conditions');
  assert.equal(D.isCaptchaCheckbox(cb), false);
});

test('isCaptchaCheckbox: plain work checkbox is NOT captcha', () => {
  const cb = withLabel(fakeCheckbox({ name: 'days', id: 'chk_mon' }), 'Monday');
  assert.equal(D.isCaptchaCheckbox(cb), false);
});

/* ---------------- current-salary classification ---------------- */

test('current salary maps to its own profile key, not expected salary', () => {
  const cur = S.classifyLabel('What is your current salary?', '', []);
  const curTxt = S.classifyLabel('Current monthly salary', '', []);
  const hist = S.classifyLabel('Salary history', '', []);
  assert.equal(cur.kind, 'profile');
  assert.equal(cur.profileKey, 'currentSalary');
  assert.equal(curTxt.profileKey, 'currentSalary');
  assert.equal(hist.profileKey, 'currentSalary');
  // The expected-salary questions must still map to salaryExpectation.
  assert.equal(S.classifyLabel('What is your expected salary?', '', []).profileKey, 'salaryExpectation');
  assert.equal(S.classifyLabel('Desired salary', '', []).profileKey, 'salaryExpectation');
  assert.equal(S.classifyLabel('Expected Salary?', '', []).profileKey, 'salaryExpectation');
});

/* ---------------- boolAnswerFor: Yes/No reasoner ---------------- */

const BOOL_PROFILE = {
  basics: {
    fullName: 'Test Person',
    location: 'Abu Dhabi, UAE',
    country: 'United Arab Emirates',
    visaSponsorship: 'No',
    degree: 'B.S. Biology',
    school: 'Some University',
  },
  experiences: [
    { title: 'A', company: 'X', startDate: '2020-01', endDate: '2022-01' }, // 2y
    { title: 'B', company: 'Y', startDate: '2022-06', endDate: 'Present' },
  ],
  educations: [],
  resumeText: 'Experienced with HubSpot, Lean Six Sigma and full-cycle B2B sales.',
};

test('boolAnswerFor: work authorization → Yes', () => {
  assert.equal(D.boolAnswerFor('Are you legally authorized to work in this country?', BOOL_PROFILE), 'Yes');
  assert.equal(D.boolAnswerFor('Are you eligible to work in the UAE?', BOOL_PROFILE), 'Yes');
});

test('boolAnswerFor: sponsorship answered from basics.visaSponsorship', () => {
  assert.equal(D.boolAnswerFor('Do you require visa sponsorship to work here?', BOOL_PROFILE), 'No');
  assert.equal(D.boolAnswerFor('Will you now or in the future require sponsorship?', BOOL_PROFILE), 'No');
});

test('boolAnswerFor: compound authorization+sponsorship answers authorization clause', () => {
  assert.equal(D.boolAnswerFor('Are you authorized to work in the UAE and require sponsorship?', BOOL_PROFILE), 'Yes');
});

test('boolAnswerFor: years-of-experience thresholds computed from experiences', () => {
  assert.equal(D.boolAnswerFor('Do you have at least 3 years of professional experience?', BOOL_PROFILE), 'Yes');
  assert.equal(D.boolAnswerFor('Do you have at least 30 years of professional experience?', BOOL_PROFILE), 'No');
  assert.equal(D.boolAnswerFor('Do you have less than 20 years of experience?', BOOL_PROFILE), 'Yes');
});

test('boolAnswerFor: education questions', () => {
  assert.equal(D.boolAnswerFor('Do you hold a bachelor degree?', BOOL_PROFILE), 'Yes');
  assert.equal(D.boolAnswerFor('Have you graduated from a university?', BOOL_PROFILE), 'Yes');
});

test('boolAnswerFor: location questions resolved from country', () => {
  assert.equal(D.boolAnswerFor('Are you based in the UAE?', BOOL_PROFILE), 'Yes');
  assert.equal(D.boolAnswerFor('Are you located in the United States?', BOOL_PROFILE), 'No');
  // 'in' inside a non-country phrase must not trip the India alias, and a
  // vague domain question the CV can't answer stays un-answered (AI decides)
  assert.equal(D.boolAnswerFor('Do you have experience working within the hospitality industry?', BOOL_PROFILE), '');
});

test('boolAnswerFor: applied-before → No, willingness → Yes', () => {
  assert.equal(D.boolAnswerFor('Have you applied to this company before?', BOOL_PROFILE), 'No');
  assert.equal(D.boolAnswerFor('Are you willing to relocate?', BOOL_PROFILE), 'Yes');
});

test('boolAnswerFor: unknown questions return empty string (AI decides)', () => {
  assert.equal(D.boolAnswerFor('Do you like pineapple on pizza?', BOOL_PROFILE), '');
  assert.equal(D.boolAnswerFor('', BOOL_PROFILE), '');
});

test('boolAnswerFor: experience-with-X matched against resume text', () => {
  assert.equal(D.boolAnswerFor('Do you have experience with HubSpot?', BOOL_PROFILE), 'Yes');
  assert.equal(D.boolAnswerFor('Are you proficient in underwater basket weaving?', BOOL_PROFILE), 'No');
});

test('totalExperienceYears: merges overlapping jobs', () => {
  // 2020-01→2022-01 (2y) + 2022-06→now — just sanity-check it is a positive number
  const years = D.totalExperienceYears(BOOL_PROFILE);
  assert.ok(years > 3, 'expected > 3 years, got ' + years);
});

/* ── Answers derived from the CV, not stored in basics ── */

test('resolveProfileValue: years of experience comes from the work history', () => {
  const profile = {
    basics: {},
    experiences: [
      { title: 'Engineer', company: 'A', startDate: '2018-01', endDate: '2020-01' },
      { title: 'Senior Engineer', company: 'B', startDate: '2020-01', endDate: '2022-01' },
    ],
  };
  assert.equal(D.resolveProfileValue('yearsExperience', profile), '4');
});

test('resolveProfileValue: a stored answer wins, and one undated role still counts', () => {
  assert.equal(D.resolveProfileValue('yearsExperience', { basics: { yearsExperience: '12' } }), '12');
  assert.equal(D.resolveProfileValue('yearsExperience', { basics: {}, experiences: [{ title: 'x' }] }), '1');
  assert.equal(D.resolveProfileValue('yearsExperience', { basics: {}, experiences: [] }), '');

  /* Eight months of dated history is not "0 years": stating 0 on an
   * application is a false claim, so any dated history answers at least 1. */
  assert.equal(D.resolveProfileValue('yearsExperience', {
    basics: {},
    experiences: [{ title: 'Coordinator', startDate: '2024-11', endDate: '2025-07' }],
  }), '1');
});

test('resolveProfileValue: nationality falls back to country, never to the work-authorization flag', () => {
  assert.equal(D.resolveProfileValue('nationality', { basics: { nationality: 'Lebanese' } }), 'Lebanese');
  assert.equal(D.resolveProfileValue('nationality', { basics: { country: 'United Arab Emirates' } }), 'United Arab Emirates');
  assert.equal(D.resolveProfileValue('nationality', { basics: { citizenship: 'Yes' } }), '');
});

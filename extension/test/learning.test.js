'use strict';

const { test, beforeEach } = require('node:test');
const assert = require('node:assert/strict');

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

beforeEach(() => {
  globalThis.chrome = makeChromeMock();
  for (const p of ['../lib/storage.js', '../lib/learning.js']) delete require.cache[require.resolve(p)];
  require('../lib/storage.js');
  require('../lib/learning.js');
});

const L = () => globalThis.LearningLib;
const St = () => globalThis.StorageLib;

test('selectorScore rewards successes and penalises failures', () => {
  const good = L().selectorScore({ confidence: 0.9, successes: 8, failures: 0 });
  const fresh = L().selectorScore({ confidence: 0.6, successes: 0, failures: 0 });
  const bad = L().selectorScore({ confidence: 0.2, successes: 0, failures: 6 });
  assert.ok(good > fresh, 'proven selector outranks an untested one');
  assert.ok(fresh > bad, 'unproven selector outranks a known-bad one');
  assert.equal(L().selectorScore(null), 0);
});

test('orderSelectors puts learned selectors first and keeps the built-ins', async () => {
  const host = 'jobs.example.com';
  await St().saveLesson({
    host, kind: 'selector', key: 'apply', value: 'button#real-apply',
    source: 'heuristic', success: true, confidence: 0.9,
  });
  const { selectors, learned } = await L().orderSelectors(host, 'apply', ['button.apply', 'a.apply']);
  assert.equal(selectors[0], 'button#real-apply');
  assert.deepEqual(learned, ['button#real-apply']);
  assert.deepEqual(selectors.slice(1), ['button.apply', 'a.apply']);
  assert.equal(new Set(selectors).size, selectors.length, 'no duplicates');
});

test('orderSelectors ignores low-confidence and other-role lessons', async () => {
  const host = 'low.example.com';
  await St().saveLesson({ host, kind: 'selector', key: 'apply', value: '#weak', confidence: 0.2 });
  await St().saveLesson({ host, kind: 'selector', key: 'next', value: '#next', confidence: 0.9 });
  await St().saveLesson({ host: 'other.example.com', kind: 'selector', key: 'apply', value: '#other', confidence: 0.9 });
  const { selectors } = await L().orderSelectors(host, 'apply', ['button.apply'], { minConfidence: 0.5 });
  assert.deepEqual(selectors, ['button.apply']);
});

test('recording a success raises confidence, a failure lowers it', async () => {
  const host = 'conf.example.com';
  await L().recordSelector(host, 'next', '#n', { success: true });
  const first = (await St().getLessons())[0];
  const afterWin = first.confidence;
  await L().recordSelector(host, 'next', '#n', { failure: true });
  const second = (await St().getLessons())[0];
  assert.ok(afterWin > 0.6, 'a success lifts confidence');
  assert.ok(second.confidence < afterWin, 'a failure drops confidence');
  assert.equal(second.successes, 1);
  assert.equal(second.failures, 1);
});

test('recordFailure keeps a refusal stage instead of flattening it to "unknown"', async () => {
  // 'preflight' (block list / allow list / autopilot off) is the stage every
  // refusal is filed under. It was absent from the allowed stage list, so each
  // refusal was stored as 'unknown' — the reason was in the message but the
  // Errors tab could not say what kind of failure it was.
  await L().recordFailure({ stage: 'preflight', host: 'jobs.example.com', message: 'jobs.example.com is on the block list' });
  await L().recordFailure({ stage: 'queue', host: '', message: 'no runnable job tab among 3 open tab(s)' });
  const errs = await St().getErrors();
  assert.equal(errs.length, 2);
  assert.deepEqual(errs.map((e) => e.stage).sort(), ['preflight', 'queue']);
  assert.match(errs.find((e) => e.stage === 'preflight').message, /block list/);
});

test('recordFailure still rejects an invented stage', async () => {
  await L().recordFailure({ stage: 'nonsense', host: 'x.example.com', message: 'boom' });
  assert.equal((await St().getErrors())[0].stage, 'unknown');
});

test('recordSelector requires a selector', async () => {
  await L().recordSelector('h.example.com', 'apply', '', { success: true });
  assert.equal((await St().getLessons()).length, 0);
});

test('answer lessons are per-host and picked by best confidence', async () => {
  await L().recordAnswer('a.example.com', 'Notice period', '1 month', { success: true });
  await L().recordAnswer('a.example.com', 'notice period', '2 weeks', { success: false });
  const best = await L().answerFor('a.example.com', 'NOTICE PERIOD');
  assert.equal(best.value, '1 month');
  assert.equal(await L().answerFor('b.example.com', 'notice period'), null);
});

test('heuristicLessons explains a missing Apply control without any LLM', () => {
  const lessons = L().heuristicLessons({
    host: 'x.example.com',
    stage: 'find-apply',
    message: 'No Apply control found',
    triedSelectors: ['button.apply', 'a.apply'],
  });
  assert.equal(lessons.length, 1);
  assert.equal(lessons[0].kind, 'error');
  assert.equal(lessons[0].host, 'x.example.com');
  assert.match(lessons[0].explanation, /2 selector/);
});

test('heuristicLessons records an inert Next control as a failing selector lesson', () => {
  const lessons = L().heuristicLessons({
    host: 'y.example.com', stage: 'step', inertSelector: '#next', message: 'did nothing',
  });
  const sel = lessons.find((l) => l.kind === 'selector');
  assert.equal(sel.value, '#next');
  assert.equal(sel.failure, true);
  assert.ok(sel.confidence < 0.5, 'a lesson from a failure starts below the apply threshold');
});

test('heuristicLessons is quiet about stages it has nothing to say about', () => {
  assert.deepEqual(L().heuristicLessons({ host: 'z.example.com', stage: 'fill' }), []);
  assert.deepEqual(L().heuristicLessons({}), []);
});

test('buildReflectionMessages asks for JSON and never for credentials', () => {
  const msgs = L().buildReflectionMessages({
    host: 'h.example.com', stage: 'step', board: 'workday', mode: 'fill-and-step',
    message: 'next did nothing', triedSelectors: ['#next'], domOutline: 'button#next "Next"',
  });
  assert.equal(msgs[0].role, 'system');
  assert.match(msgs[0].content, /Reply with JSON only/);
  assert.match(msgs[0].content, /passwords/);
  assert.equal(msgs[1].role, 'user');
  assert.match(msgs[1].content, /h\.example\.com/);
  assert.match(msgs[1].content, /button#next/);
});

test('extractJson unwraps fenced and prose-wrapped JSON', () => {
  assert.deepEqual(L().extractJson('{"a":1}'), { a: 1 });
  assert.deepEqual(L().extractJson('```json\n{"a":1}\n```'), { a: 1 });
  assert.deepEqual(L().extractJson('Sure! Here you go: {"a":1} — hope that helps'), { a: 1 });
  assert.equal(L().extractJson('no json at all'), null);
  assert.equal(L().extractJson(''), null);
});

test('parseReflection validates lessons and drops invented selectors', () => {
  const content = JSON.stringify({
    diagnosis: 'The apply button is inside a delayed-render container.',
    lessons: [
      { kind: 'selector', key: 'apply', value: 'div.late button.apply', explanation: 'render lag' },
      { kind: 'selector', key: 'apply', value: '#password-field', explanation: 'must be refused' },
      { kind: 'selector', key: 'apply', value: '' },
      { kind: 'flow', key: 'waitLonger', value: 'wait for the container before clicking', explanation: 'timing' },
      { kind: 'selector', key: 'notarole', value: '#x' },
    ],
  });
  const res = L().parseReflection(content);
  assert.equal(res.diagnosis.startsWith('The apply button'), true);
  assert.equal(res.lessons.length, 2, 'only the sane lessons survive');
  assert.equal(res.lessons[0].kind, 'selector');
  assert.equal(res.lessons[0].value, 'div.late button.apply');
  assert.equal(res.lessons[0].source, 'llm');
  assert.ok(res.lessons[0].confidence < 0.5, 'LLM lessons must earn their confidence');
  assert.equal(res.lessons[1].kind, 'flow');
  assert.ok(!res.lessons.some((l) => l.value.includes('password')));
});

test('parseReflection caps the lesson count and reports unparseable output', () => {
  const many = { diagnosis: 'x', lessons: [1, 2, 3, 4, 5].map((i) => ({ kind: 'flow', key: `k${i}`, value: `v${i}` })) };
  assert.equal(L().parseReflection(JSON.stringify(many)).lessons.length, 3);
  const bad = L().parseReflection('the model wrote prose instead');
  assert.equal(bad.lessons.length, 0);
  assert.match(bad.parseError, /did not return JSON/);
});

test('reflect reports a failed LLM call instead of pretending to learn', async () => {
  const res = await L().reflect({ host: 'h.example.com', stage: 'step' }, async () => ({ ok: false, error: 'server down' }));
  assert.equal(res.ok, false);
  assert.equal(res.error, 'server down');
  assert.deepEqual(res.lessons, []);
});

test('reflect returns parsed lessons on success and saveReflection persists them', async () => {
  const caller = async () => ({
    ok: true,
    content: JSON.stringify({ diagnosis: 'iframe form', lessons: [{ kind: 'flow', key: 'iframe', value: 're-query after the frame loads' }] }),
  });
  const res = await L().reflect({ host: 'iframe.example.com', stage: 'find-apply' }, caller);
  assert.equal(res.ok, true);
  assert.equal(res.lessons.length, 1);

  const saved = await L().saveReflection('iframe.example.com', res, '');
  assert.equal(saved.saved, 1);
  const lessons = await St().getLessons();
  assert.equal(lessons.length, 1);
  assert.equal(lessons[0].host, 'iframe.example.com');
  assert.equal(lessons[0].source, 'llm');
});

test('saveReflection still files the diagnosis when no lessons came back', async () => {
  await L().saveReflection('diag.example.com', { diagnosis: 'cookie banner blocked the click', lessons: [] }, '');
  const errors = await St().getErrors();
  assert.equal(errors.length, 1);
  assert.match(errors[0].message, /cookie banner/);
});

test('recordFailure groups repeats and resolveStage clears them', async () => {
  await L().recordFailure({ stage: 'step', host: 'g.example.com', message: 'next inert', url: 'https://g.example.com/apply' });
  await L().recordFailure({ stage: 'step', host: 'g.example.com', message: 'next inert', url: 'https://g.example.com/apply' });
  const errors = await St().getErrors();
  assert.equal(errors.length, 1);
  assert.equal(errors[0].count, 2);
  assert.equal(errors[0].stage, 'step');

  assert.equal(await L().resolveStage('g.example.com', 'step'), 1);
  assert.equal((await St().getErrors())[0].resolved, true);
});

test('recordFailure derives the host from the URL when not given', async () => {
  await L().recordFailure({ stage: 'vision', message: 'no vision model', url: 'https://derive.example.com/apply/1' });
  assert.equal((await St().getErrors())[0].host, 'derive.example.com');
});

test('summarize counts kinds, sources and average confidence', () => {
  const s = L().summarize([
    { kind: 'selector', host: 'a', confidence: 0.8, source: 'heuristic' },
    { kind: 'flow', host: 'a', confidence: 0.4, source: 'llm' },
    { kind: 'selector', host: 'b', confidence: 0.6, source: 'heuristic' },
  ]);
  assert.equal(s.total, 3);
  assert.equal(s.byKind.selector, 2);
  assert.equal(s.byHost.a, 2);
  assert.equal(s.llm, 1);
  assert.equal(s.heuristic, 2);
  assert.equal(Number(s.avgConfidence.toFixed(2)), 0.6);
});

test('summarize handles an empty lesson list', () => {
  const s = L().summarize([]);
  assert.equal(s.total, 0);
  assert.equal(s.avgConfidence, 0);
  assert.deepEqual(s.byKind, {});
});

test('hostOf is safe for junk URLs', () => {
  assert.equal(L().hostOf('https://Sub.Example.com/x'), 'sub.example.com');
  assert.equal(L().hostOf('nonsense'), '');
  assert.equal(L().hostOf(null), '');
});

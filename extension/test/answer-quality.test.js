'use strict';

/*
 * Answers that are not answers.
 *
 * A live session left "diididi", "asdf" and "test" in the answer memory, and
 * they came back on real forms ("Notice period: diididi"). The rule lives in
 * SchemaLib.junkAnswerReason and every writer asks it; these tests pin both the
 * rule and the storage guard, so a future capture path cannot bring the junk
 * back.
 */

const { test, beforeEach } = require('node:test');
const assert = require('node:assert/strict');

require('../lib/schema.js');
const S = globalThis.SchemaLib;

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

/* ------------------------------ the rule ------------------------------ */

test('junk answers are named, and a reason is given', () => {
  const junk = [
    'diididi',
    'asdf',
    'ASDF',
    'asdfgh',
    'test',
    'Testing',
    'qwerty',
    'hahaha',
    'aaaaaaaa',
    'asdfasdf',
    '   ',
    "I'm sorry, I am unable to provide an answer without specific context",
  ];
  for (const value of junk) {
    assert.notEqual(S.junkAnswerReason(value), '', `"${value}" must be refused`);
    assert.equal(S.isJunkAnswer(value), true, `"${value}" must be refused`);
  }
});

test('real answers are always kept', () => {
  const good = [
    'Yes',
    'No',
    '5',
    '2 years',
    '1 month',
    'Abu Dhabi',
    'Dubai, United Arab Emirates',
    'Didi',
    'Notice period',
    'a@b.co',
    'https://example.com/cv',
    '20,000 AED',
    '$50,000',
    '+971 50 123 4567',
    '2025-06-01',
    'N/A',
    'none',
    'Python',
    'Power BI',
    'Registered nurse',
    'Good communication skills',
    'Engineering, procurement and construction contracts',
    ".NET Developer",
  ];
  for (const value of good) {
    assert.equal(S.junkAnswerReason(value), '', `"${value}" is an answer and must be kept`);
  }
});

test('a short value is never judged: four letters is the floor', () => {
  for (const value of ['Sr', 'UAE', 'MBA', 'BSc', 'No', 'Y']) {
    assert.equal(S.isJunkAnswer(value), false, `"${value}" must be kept`);
  }
});

test('a value with a digit is never judged, so numbers and dates survive', () => {
  for (const value of ['0000', '1111', '2024', '12/2025', '3.5']) {
    assert.equal(S.isJunkAnswer(value), false, `"${value}" must be kept`);
  }
});

/* ------------------------------ the rule, on the question ------------------------------ */

test('a junk question is refused: a label is judged as a single token', () => {
  for (const label of ['asdfgh', 'diididi', 'test', 'qwerty', 'asdf', 'aaaaa']) {
    assert.notEqual(S.junkLabelReason(label), '', `the label "${label}" must be refused`);
    assert.equal(S.isJunkLabel(label), true, `the label "${label}" must be refused`);
  }
  assert.equal(S.junkLabelReason('gfd'), '', 'a three-letter label is left alone');
});

test('a real question is always kept, however short its words', () => {
  const labels = [
    'City', 'Email', 'First Name', 'Notice period?', 'Do you require sponsorship?',
    'Years of experience with Java', 'Q3', 'Question 2', "What's your salary expectation?",
    'Do you have a driving licence', 'Why do you want this role?', 'N/A', 'Address line 2',
  ];
  for (const label of labels) {
    assert.equal(S.junkLabelReason(label), '', `the label "${label}" is a question and must be kept`);
  }
});

/* ------------------------------ the storage guard ------------------------------ */

function loadStorage() {
  globalThis.chrome = makeChromeMock();
  delete require.cache[require.resolve('../lib/storage.js')];
  require('../lib/storage.js');
  return globalThis.StorageLib;
}

beforeEach(() => loadStorage());

test('memory: a junk value is never saved', async () => {
  const St = globalThis.StorageLib;
  await St.saveMemoryEntry({ labelKey: 'notice period', label: 'Notice period', value: 'diididi' });
  assert.equal((await St.getMemory()).length, 0, 'junk must not reach the memory');
  await St.saveMemoryEntry({ labelKey: 'notice period', label: 'Notice period', value: '1 month' });
  assert.equal((await St.getMemory()).length, 1);
});

test('memory: junk never replaces a good answer', async () => {
  const St = globalThis.StorageLib;
  await St.saveMemoryEntry({ labelKey: 'notice period', label: 'Notice period', value: '1 month' });
  await St.saveMemoryEntry({ labelKey: 'notice period', label: 'Notice period', value: 'asdfasdf' });
  const mem = await St.getMemory();
  assert.equal(mem.length, 1);
  assert.equal(mem[0].value, '1 month', 'the real answer stays');
  assert.equal(mem[0].count, 1, 'a refused value is not counted as use');
});

test('memory: a junk question is never saved, whatever the answer', async () => {
  const St = globalThis.StorageLib;
  await St.saveMemoryEntry({ labelKey: 'asdfgh', label: 'asdfgh', value: 'Abu Dhabi' });
  await St.saveMemoryEntry({ labelKey: 'test', label: 'test', value: 'Richard' });
  assert.equal((await St.getMemory()).length, 0, 'a junk question must not reach the memory');
});

test('memory: the clean-up pass removes a row whose question is junk', async () => {
  const St = globalThis.StorageLib;
  await globalThis.chrome.storage.local.set({
    memory: [
      { id: 'q1', labelKey: 'asdfgh', label: 'asdfgh', value: 'Abu Dhabi', count: 1, lastUsed: 3 },
      { id: 'q2', labelKey: 'diididi', label: 'diididi', value: 'Richard', count: 1, lastUsed: 2 },
      { id: 'q3', labelKey: 'city', label: 'City', value: 'Abu Dhabi', count: 2, lastUsed: 2 },
    ],
  });
  const res = await St.pruneJunkAnswers();
  assert.deepEqual({ removed: res.removed, kept: res.kept }, { removed: 2, kept: 1 });
  assert.deepEqual((await St.getMemory()).map((m) => m.label), ['City']);
});

test('memory: the clean-up pass removes junk an older build stored', async () => {
  const St = globalThis.StorageLib;
  await globalThis.chrome.storage.local.set({
    memory: [
      { id: 'm1', labelKey: 'notice period', label: 'Notice period', value: 'diididi', count: 1, lastUsed: 3 },
      { id: 'm2', labelKey: 'city', label: 'City', value: 'Abu Dhabi', count: 2, lastUsed: 2 },
      { id: 'm3', labelKey: 'salary', label: 'Salary', value: 'test', count: 1, lastUsed: 1 },
    ],
  });
  const res = await St.pruneJunkAnswers();
  assert.deepEqual({ removed: res.removed, kept: res.kept }, { removed: 2, kept: 1 });
  const mem = await St.getMemory();
  assert.deepEqual(mem.map((m) => m.value), ['Abu Dhabi']);
});

test('memory: the clean-up pass writes nothing when there is nothing to remove', async () => {
  const St = globalThis.StorageLib;
  await St.saveMemoryEntry({ labelKey: 'city', label: 'City', value: 'Abu Dhabi' });
  const before = JSON.stringify(await globalThis.chrome.storage.local.get(['memory']));
  const res = await St.pruneJunkAnswers();
  assert.equal(res.removed, 0);
  assert.equal(JSON.stringify(await globalThis.chrome.storage.local.get(['memory'])), before);
});

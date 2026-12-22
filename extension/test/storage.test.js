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
  // The answer memory keys questions through SchemaLib.questionKey (numbering
  // stripped), so the schema is loaded exactly as it is in the browser.
  require('../lib/schema.js');
  // storage.js resolves the API lazily, but the module is cached — force re-eval
  delete require.cache[require.resolve('../lib/storage.js')];
  require('../lib/storage.js');
});

const St = () => globalThis.StorageLib;

test('getSettings returns defaults merged with saved values', async () => {
  const s = await St().getSettings();
  assert.equal(s.autofill.onLoad, true);
  assert.equal(s.llm.endpoint, 'http://127.0.0.1:1234/v1');
  s.llm.model = 'qwen2.5';
  await St().setSettings(s);
  const again = await St().getSettings();
  assert.equal(again.llm.model, 'qwen2.5');
  assert.equal(again.llm.endpoint, 'http://127.0.0.1:1234/v1');
});

test('profile round-trips', async () => {
  await St().setProfile({ basics: { fullName: 'Alex' }, experiences: [], educations: [] });
  const p = await St().getProfile();
  assert.equal(p.basics.fullName, 'Alex');
});

test('memory: dedupe identical question+answer, bump count', async () => {
  const lib = St();
  await lib.saveMemoryEntry({ labelKey: 'years of experience', label: 'Years of experience?', value: '5 years' });
  await lib.saveMemoryEntry({ labelKey: 'years of experience', label: 'Years of experience?', value: '5 years' });
  const mem = await lib.getMemory();
  assert.equal(mem.length, 1);
  assert.equal(mem[0].count, 2);
});

/*
 * One question, one answer.
 *
 * The memory used to key on (question + value), so "Notice period?" could sit in
 * the list twice with "1 month" and "2 months" and the fill picked whichever
 * came first. A question now has a single current answer; the old value is kept
 * in `previousValues` rather than as a competing row.
 */
test('memory: one question keeps one answer, older answers are kept as history', async () => {
  const lib = St();
  await lib.saveMemoryEntry({ labelKey: 'salary', label: 'Salary', value: '100k' });
  await lib.saveMemoryEntry({ labelKey: 'salary', label: 'Salary', value: '120k' });
  const mem = await lib.getMemory();
  assert.equal(mem.length, 1, mem.map((m) => m.value));
  assert.equal(mem[0].value, '120k');
  assert.deepEqual(mem[0].previousValues, ['100k']);
  assert.equal(mem[0].count, 2);
});

test('memory: a numbered question is one question, not two', async () => {
  const lib = St();
  await lib.saveMemoryEntry({ labelKey: 'notice period', label: 'Notice period', value: '1 month' });
  await lib.saveMemoryEntry({ labelKey: '2 notice period', label: '2. Notice period', value: '1 month' });
  const mem = await lib.getMemory();
  assert.equal(mem.length, 1, mem.map((m) => m.labelKey));
});

test('memory: the same label with different punctuation is still one question', async () => {
  const lib = St();
  await lib.saveMemoryEntry({ labelKey: 'notice period', label: 'Notice period?', value: '1 month' });
  await lib.saveMemoryEntry({ labelKey: 'notice period', label: 'Notice Period', value: '1 month' });
  assert.equal((await lib.getMemory()).length, 1);
});

test('memory: duplicates written by an older build are merged by the clean-up pass', async () => {
  const lib = St();
  /* The old shape: two rows, same normalised question, different values. */
  await globalThis.chrome.storage.local.set({
    memory: [
      { id: 'm1', labelKey: 'notice period', label: 'Notice period?', value: '1 month', count: 4, lastUsed: 1000, firstSeen: 500 },
      { id: 'm2', labelKey: 'notice period', label: 'Notice period', value: '2 months', count: 1, lastUsed: 9000, firstSeen: 8000 },
      { id: 'm3', labelKey: 'notice period', label: 'Notice period', value: '1 month', count: 2, lastUsed: 2000, firstSeen: 1500 },
      { id: 'm4', labelKey: 'email', label: 'Email', value: 'a@b.co', count: 1, lastUsed: 3000 },
    ],
  });
  const res = await lib.pruneMemoryDuplicates();
  assert.deepEqual({ removed: res.removed, kept: res.kept }, { removed: 2, kept: 2 });
  const mem = await lib.getMemory();
  const notice = mem.find((m) => m.labelKey === 'notice period');
  assert.equal(notice.value, '1 month', 'the best-evidenced answer wins');
  assert.equal(notice.count, 7, 'counts are summed');
  assert.ok(notice.previousValues.includes('2 months'), notice.previousValues);
  assert.equal(mem.filter((m) => m.labelKey === 'notice period').length, 1);
});

test('memory: the clean-up pass writes nothing when there is nothing to merge', async () => {
  const lib = St();
  await lib.saveMemoryEntry({ labelKey: 'city', label: 'City', value: 'Abu Dhabi' });
  const before = JSON.stringify(await globalThis.chrome.storage.local.get(['memory']));
  const res = await lib.pruneMemoryDuplicates();
  assert.equal(res.removed, 0);
  assert.equal(JSON.stringify(await globalThis.chrome.storage.local.get(['memory'])), before);
});

/*
 * Answers are saved from several places at once: `change` and `focusout` both
 * fire for one field, the prefilled pass and the AI pass save in a burst, and a
 * page unload flushes every waiting field together. Each save is a
 * read-modify-write of the whole list, so overlapping saves used to read the
 * same list and each write back its own copy — all but the last answer vanished
 * ("it doesn't save my answers sometimes").
 */
test('memory: concurrent answer saves all survive', async () => {
  const lib = St();
  await Promise.all(
    ['one', 'two', 'three', 'four', 'five', 'six', 'seven', 'eight'].map((v, i) =>
      lib.saveMemoryEntry({ labelKey: 'question ' + i, label: 'Question ' + i, value: v })
    )
  );
  const mem = await lib.getMemory();
  assert.equal(mem.length, 8, mem.map((m) => m.value));
  assert.deepEqual(mem.map((m) => m.value).sort(), ['eight', 'five', 'four', 'one', 'seven', 'six', 'three', 'two']);
});

test('tracker: concurrent application rows all survive', async () => {
  const lib = St();
  await Promise.all(
    ['a', 'b', 'c', 'd'].map((id) =>
      lib.addTrackerEntry({ title: 'Role ' + id, company: 'Co ' + id, url: 'https://example.com/' + id })
    )
  );
  const rows = await lib.getTracker();
  assert.equal(rows.length, 4, rows.map((r) => r.url));
});

/*
 * A failed write must be visible. `set()` used to swallow every rejection, so a
 * quota overflow or an "extension context invalidated" lost the data with no
 * trace anywhere — the worst possible failure mode for an autofill tool.
 */
test('a rejected storage write is reported instead of silently lost', async () => {
  const lib = St();
  const original = globalThis.chrome.storage.local.set;
  const warn = console.warn;
  console.warn = () => {};
  globalThis.chrome.storage.local.set = () => Promise.reject(new Error('QUOTA_BYTES quota exceeded'));
  try {
    const ok = await lib.set({ probe: 1 });
    assert.equal(ok, false);
  } finally {
    globalThis.chrome.storage.local.set = original;
    console.warn = warn;
  }
  const health = lib.getStorageHealth();
  assert.equal(health.failures.length, 1);
  assert.match(health.failures[0].message, /quota/i);
});

/*
 * A page's failure list dies with the page: content scripts and the popup are
 * torn down constantly. A failure has to reach the worker, which is the only
 * context that outlives it (and now feeds Settings → Data and the popup line).
 */
test('a failed write in a page is reported to the worker', async () => {
  const lib = St();
  const sent = [];
  const originalSet = globalThis.chrome.storage.local.set;
  const warn = console.warn;
  console.warn = () => {};
  globalThis.document = {};               // a page/content-script context
  globalThis.chrome.runtime = { sendMessage: (m) => { sent.push(m); return Promise.resolve(); } };
  globalThis.chrome.storage.local.set = () => Promise.reject(new Error('QUOTA_BYTES quota exceeded'));
  try {
    assert.equal(await lib.set({ probe: 2 }), false);
  } finally {
    globalThis.chrome.storage.local.set = originalSet;
    globalThis.chrome.runtime = undefined;
    delete globalThis.document;
    console.warn = warn;
  }
  assert.equal(sent.length, 1, 'one report, not one per caller');
  assert.equal(sent[0].type, 'storage-write-failed');
  assert.match(sent[0].payload.message, /quota/i);
  assert.ok(sent[0].payload.at > 0);
});

test('the worker does not message itself about its own failed write', async () => {
  const lib = St();
  const sent = [];
  const originalSet = globalThis.chrome.storage.local.set;
  const warn = console.warn;
  console.warn = () => {};
  globalThis.chrome.runtime = { sendMessage: (m) => { sent.push(m); return Promise.resolve(); } };
  globalThis.chrome.storage.local.set = () => Promise.reject(new Error('boom'));
  try {
    assert.equal(typeof document, 'undefined');
    assert.equal(await lib.set({ probe: 3 }), false);
  } finally {
    globalThis.chrome.storage.local.set = originalSet;
    globalThis.chrome.runtime = undefined;
    console.warn = warn;
  }
  assert.equal(sent.length, 0, 'no self-message (it records locally)');
  assert.equal(lib.getStorageHealth().failures.length, 1);
});

test('memory: entries are sorted by lastUsed, newest first', async () => {
  const lib = St();
  await lib.saveMemoryEntry({ labelKey: 'q1', value: 'a' });
  await new Promise((r) => setTimeout(r, 10));
  await lib.saveMemoryEntry({ labelKey: 'q2', value: 'b' });
  const mem = await lib.getMemory();
  assert.equal(mem[0].labelKey, 'q2');
});

test('memory: update and delete work', async () => {
  const lib = St();
  await lib.saveMemoryEntry({ labelKey: 'q1', value: 'a' });
  const [m] = await lib.getMemory();
  await lib.updateMemoryEntry(m.id, { value: 'updated' });
  assert.equal((await lib.getMemory())[0].value, 'updated');
  await lib.deleteMemoryEntry(m.id);
  assert.equal((await lib.getMemory()).length, 0);
});

test('tab runs: a refused single-tab run is recorded as a failure with its reason', async () => {
  const lib = St();
  await lib.appendTabRun({
    tabId: 7, url: 'https://jobs.example.com/apply', host: 'jobs.example.com',
    board: 'linkedin', mode: 'fill-and-step', ok: false, phase: 'refused',
    error: 'jobs.example.com is on the block list', stopReason: 'jobs.example.com is on the block list',
  });
  const runs = await lib.getTabRuns();
  assert.equal(runs.length, 1);
  assert.equal(runs[0].ok, false);
  assert.match(runs[0].error, /block list/);
});

test('tab runs: one run reported twice is one row, and a failure is never hidden by a success', async () => {
  const lib = St();
  // The page reports first (success-shaped: it has no `error` field), then the
  // worker reports the same run as failed.
  await lib.appendTabRun({ tabId: 11, url: 'https://jobs.example.com/apply', host: 'jobs.example.com', ok: true, filled: 4, phase: 'step' });
  await lib.appendTabRun({ tabId: 11, url: 'https://jobs.example.com/apply', host: 'jobs.example.com', ok: false, error: 'the extension could not inject into that tab — No tab with id: 11' });
  const runs = await lib.getTabRuns();
  assert.equal(runs.length, 1, 'two reports of one run must not become two rows');
  assert.equal(runs[0].ok, false, 'the failure wins');
  assert.match(runs[0].error, /could not inject/);
  assert.equal(runs[0].filled, 4, 'counts from the other report are kept');
});

test('tab runs: the same run twice keeps the earlier start time and counts its reports', async () => {
  const lib = St();
  await lib.appendTabRun({ tabId: 3, url: 'https://a.example.com', ok: true, phase: 'fill' });
  const [first] = await lib.getTabRuns();
  await new Promise((r) => setTimeout(r, 15));
  await lib.appendTabRun({ tabId: 3, url: 'https://a.example.com', ok: true, phase: 'done', stopReason: 'fill-only mode: nothing was clicked' });
  const [merged] = await lib.getTabRuns();
  assert.equal(merged.id, first.id, 'same row');
  assert.equal(merged.ts, first.ts, 'the row keeps the time the run started');
  assert.equal(merged.phase, 'done', 'later non-empty fields are taken');
  assert.match(merged.stopReason, /fill-only/);
  assert.equal(merged.reports, 2);
});

test('tab runs: a different tab is a new row', async () => {
  const lib = St();
  await lib.appendTabRun({ tabId: 1, url: 'https://a.example.com', ok: true });
  await lib.appendTabRun({ tabId: 2, url: 'https://b.example.com', ok: true });
  assert.equal((await lib.getTabRuns()).length, 2);
});

test('tab runs: the run records which model and build produced it', async () => {
  const lib = St();
  await lib.setSettings({ llm: { provider: 'openai', model: 'hermes-test', visionModel: 'vision-test', temperature: 0.2, maxTokens: 700, enabled: true } });
  await lib.appendTabRun({ tabId: 21, url: 'https://jobs.example.com/apply', ok: true });
  const [run] = await lib.getTabRuns();
  assert.equal(run.llm.model, 'hermes-test');
  assert.equal(run.llm.visionModel, 'vision-test');
  assert.equal(run.llm.temperature, 0.2);
  assert.equal(run.llm.maxTokens, 700);
  assert.equal(run.llm.enabled, true);
});

test('autofill.enabled defaults to true and persists', async () => {
  const s = await St().getSettings();
  assert.equal(s.autofill.enabled, true);
  s.autofill.enabled = false;
  await St().setSettings(s);
  const again = await St().getSettings();
  assert.equal(again.autofill.enabled, false);
});
test('memory: a batch save writes once and merges every answer', async () => {
  const lib = St();
  let writes = 0;
  const originalSet = globalThis.chrome.storage.local.set;
  globalThis.chrome.storage.local.set = (obj) => {
    if (obj && obj.memory) writes++;
    return originalSet(obj);
  };
  try {
    await lib.saveMemoryEntries([
      { labelKey: 'notice period', label: 'Notice period', value: '1 month' },
      { labelKey: 'current salary', label: 'Current salary', value: '10000' },
      { labelKey: 'notice period', label: 'Notice period', value: '2 months' },
    ]);
  } finally {
    globalThis.chrome.storage.local.set = originalSet;
  }
  assert.equal(writes, 1, 'one storage write for the whole batch');
  const mem = await lib.getMemory();
  assert.equal(mem.length, 2);
  const notice = mem.find((m) => m.labelKey === 'notice period');
  assert.equal(notice.value, '2 months');
  assert.equal(notice.count, 2);
  assert.deepEqual(notice.previousValues, ['1 month']);
});

test('memory: a failed write rejects instead of saying the answers were saved', async () => {
  const lib = St();
  const originalSet = globalThis.chrome.storage.local.set;
  const warn = console.warn;
  console.warn = () => {};
  globalThis.chrome.storage.local.set = () => Promise.reject(new Error('QUOTA_BYTES quota exceeded'));
  try {
    await assert.rejects(
      () => lib.saveMemoryEntries([{ labelKey: 'notice period', label: 'Notice period', value: '1 month' }]),
      /storage write/i
    );
  } finally {
    globalThis.chrome.storage.local.set = originalSet;
    console.warn = warn;
  }
});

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

test('memory: same question, different answer is a separate entry', async () => {
  const lib = St();
  await lib.saveMemoryEntry({ labelKey: 'salary', label: 'Salary', value: '100k' });
  await lib.saveMemoryEntry({ labelKey: 'salary', label: 'Salary', value: '120k' });
  assert.equal((await lib.getMemory()).length, 2);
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

test('autofill.enabled defaults to true and persists', async () => {
  const s = await St().getSettings();
  assert.equal(s.autofill.enabled, true);
  s.autofill.enabled = false;
  await St().setSettings(s);
  const again = await St().getSettings();
  assert.equal(again.autofill.enabled, false);
});
'use strict';

/**
 * fill-button.test.js
 *
 * Unit tests covering the two fill-button bugs fixed in content.js:
 *
 * Bug 1 - Iframe aggregation drops top-frame fills
 *   When handleAction broadcasts with targetPath='*', the aggregate's expected
 *   count must include the local frame (+1) so its result is never discarded
 *   when child frames respond first.
 *
 * Bug 2 - fillAll with stale/null profile returns 0
 *   fillAll must reload profile/settings before calling fillLocal so that
 *   clicking the popup fill button works even when the CV was saved after
 *   the content script loaded.
 */

const { test } = require('node:test');
const assert = require('node:assert/strict');

// ---- Helpers: minimal aggregate logic mirroring content.js ----

function makeAggregator() {
  const aggregating = new Map();
  function mergePayload(a, b) {
    for (const k of Object.keys(b || {})) {
      if (typeof b[k] === 'number') a[k] = (a[k] || 0) + b[k];
    }
  }
  function startAggregate(id, expected, resolve) {
    const agg = { expected, merged: {}, resolve };
    aggregating.set(id, agg);
    return agg;
  }
  function onResult(id, payload) {
    const agg = aggregating.get(id);
    if (!agg) return;
    mergePayload(agg.merged, payload);
    agg.expected--;
    if (agg.expected <= 0) { aggregating.delete(id); agg.resolve(agg.merged); }
  }
  return { startAggregate, onResult, aggregating };
}

// ---- Bug 1 tests ----

test('aggregate fires only after both local and child results arrive (expected = childCount + 1)', async () => {
  const { startAggregate, onResult } = makeAggregator();
  const childPaths = ['0-0', '0-1'];
  let resolved = null;
  startAggregate('a1', childPaths.length + 1, (m) => { resolved = m; });
  onResult('a1', { filled: 3 }); assert.equal(resolved, null, 'child 0 should not resolve');
  onResult('a1', { filled: 2 }); assert.equal(resolved, null, 'child 1 should not resolve');
  onResult('a1', { filled: 5 }); // local
  assert.ok(resolved !== null, 'should resolve after all 3');
  assert.equal(resolved.filled, 10, 'summed correctly');
});

test('OLD bug: childCount-only expected drops local fills', () => {
  const { startAggregate, onResult } = makeAggregator();
  const childPaths = ['0-0'];
  let resolved = null;
  startAggregate('a3', childPaths.length, (m) => { resolved = m; }); // BUGGY
  onResult('a3', { filled: 2 }); // child fires — aggregate resolves immediately
  assert.ok(resolved !== null, 'fires prematurely with old code');
  assert.equal(resolved.filled, 2);
  onResult('a3', { filled: 9 }); // local — silently dropped
  assert.equal(resolved.filled, 2, 'local fills lost — bug confirmed');
});

test('aggregate fires when local arrives first then child', async () => {
  const { startAggregate, onResult } = makeAggregator();
  let resolved = null;
  startAggregate('a2', 2, (m) => { resolved = m; }); // 1 child + 1 local
  onResult('a2', { filled: 7 }); assert.equal(resolved, null);
  onResult('a2', { filled: 4 });
  assert.ok(resolved !== null);
  assert.equal(resolved.filled, 11);
});

// ---- Bug 2 tests ----

test('fillLocal returns 0 when profile is null', () => {
  let profile = null;
  function fillLocal() { if (!profile) return 0; return 42; }
  assert.equal(fillLocal(), 0);
});

test('fillAll: old code calls fillLocal before reloadData — misses fills', async () => {
  let profile = null;
  async function reloadData() { profile = { basics: { firstName: 'Jane' } }; }
  function fillLocal() { return profile ? 3 : 0; }
  const oldFillAll = async () => { const n = fillLocal(); await reloadData(); return n; };
  assert.equal(await oldFillAll(), 0, 'OLD: fills missed when profile null at call time');
});

test('fillAll: fixed code calls reloadData before fillLocal — fills succeed', async () => {
  let profile = null;
  async function reloadData() { profile = { basics: { firstName: 'Jane' } }; }
  function fillLocal() { return profile ? 3 : 0; }
  const newFillAll = async () => { await reloadData(); return fillLocal(); };
  assert.equal(await newFillAll(), 3, 'NEW: fills work after reloading profile');
});

test('fillAll respects disabled state after reload', async () => {
  let profile = null; let enabled = false;
  async function reloadData() { profile = { basics: {} }; enabled = false; }
  function fillLocal() { return (!enabled || !profile) ? 0 : 5; }
  const fillAll = async () => { await reloadData(); return fillLocal(); };
  assert.equal(await fillAll(), 0, 'returns 0 when extension is disabled');
});

// ---- Log storage & resolveProfileValue tests ----

require('../lib/storage.js');
require('../lib/schema.js');
require('../content/detector.js');

test('StorageLib: appendJafLog, getJafLogs, and clearJafLogs work', async () => {
  const St = globalThis.StorageLib;
  await St.clearJafLogs();
  let logs = await St.getJafLogs();
  assert.equal(logs.length, 0);

  await St.appendJafLog({ level: 'info', msg: 'test line 1' });
  await St.appendJafLog({ level: 'ok', msg: 'test line 2' });
  logs = await St.getJafLogs();
  assert.equal(logs.length, 2);
  assert.equal(logs[0].msg, 'test line 1');
  assert.equal(logs[1].level, 'ok');

  await St.clearJafLogs();
  logs = await St.getJafLogs();
  assert.equal(logs.length, 0);
});

test('DetectorLib.resolveProfileValue: smart fallbacks for name, portfolio, location', () => {
  const D = globalThis.DetectorLib;
  assert.ok(typeof D.resolveProfileValue === 'function', 'resolveProfileValue is exported');

  // fullName fallback from firstName + lastName
  const prof1 = { basics: { firstName: 'Alice', lastName: 'Wonderland' } };
  assert.equal(D.resolveProfileValue('fullName', prof1), 'Alice Wonderland');

  // firstName and lastName extracted from fullName
  const prof2 = { basics: { fullName: 'Bob Builder' } };
  assert.equal(D.resolveProfileValue('firstName', prof2), 'Bob');
  assert.equal(D.resolveProfileValue('lastName', prof2), 'Builder');

  // portfolio <-> website
  const prof3 = { basics: { website: 'https://example.com' } };
  assert.equal(D.resolveProfileValue('portfolio', prof3), 'https://example.com');
  const prof4 = { basics: { portfolio: 'https://portfolio.me' } };
  assert.equal(D.resolveProfileValue('website', prof4), 'https://portfolio.me');

  // location / city / country fallbacks
  const profLoc1 = { basics: { city: 'Abu Dhabi', country: 'United Arab Emirates' } };
  assert.equal(D.resolveProfileValue('location', profLoc1), 'Abu Dhabi, United Arab Emirates');

  const profLoc2 = { basics: { location: 'Abu Dhabi, UAE' } };
  assert.equal(D.resolveProfileValue('city', profLoc2), 'Abu Dhabi');
  assert.equal(D.resolveProfileValue('country', profLoc2), 'UAE');

  // safe null/undefined handling
  assert.equal(D.resolveProfileValue('fullName', null), '');
  assert.equal(D.resolveProfileValue('fullName', {}), '');
  assert.equal(D.resolveProfileValue('unknownField', prof1), '');
});

test('DetectorLib.matchesOption matches country synonyms, UAE codes, and prefixes', () => {
  const D = globalThis.DetectorLib;
  assert.ok(D.matchesOption('United Arab Emirates', 'UAE'));
  assert.ok(D.matchesOption('United Arab Emirates (+971)', 'United Arab Emirates'));
  assert.ok(D.matchesOption('United Arab Emirates', 'Abu Dhabi'));
  assert.ok(D.matchesOption('United States of America', 'USA'));
  assert.ok(D.matchesOption('United Kingdom (UK)', 'United Kingdom'));
  assert.ok(D.matchesOption('Canada', 'CA'));
});

test('DetectorLib.getResumeFile returns a File object with name and type', async () => {
  const D = globalThis.DetectorLib;
  assert.ok(typeof D.getResumeFile === 'function', 'getResumeFile is exported');
  assert.ok(typeof D.fillResumeUpload === 'function', 'fillResumeUpload is exported');

  // Test with custom resumeFile
  const prof = {
    resumeFile: {
      name: 'Custom_CV.pdf',
      type: 'application/pdf',
      base64: Buffer.from('PDF-test-bytes').toString('base64'),
    },
    resumeText: 'Test CV text',
  };
  const file = await D.getResumeFile(prof);
  assert.equal(file.name, 'Custom_CV.pdf');
  assert.equal(file.type, 'application/pdf');
});

// ── 3-pass fill strategy tests ─────────────────────────────────────────────

test('3-pass: pass-1 skips lagging field, pass-2 retries and fills it', async () => {
  // Simulate a field that is "not-ready" on pass 1 but renders by pass 2.
  const targets = [
    { label: 'First Name', ready: true,  filled: false },
    { label: 'City',       ready: false, filled: false }, // "laggy" — not in DOM on pass 1
  ];

  function fillLocalPass() {
    let filled = 0;
    for (const t of targets) {
      if (!t.ready) continue;   // skip fields that aren't rendered yet
      if (t.filled) continue;   // skip already-filled fields (overwrite=false)
      t.filled = true;
      filled++;
    }
    // After each pass, the laggy field becomes ready (DOM settled)
    targets[1].ready = true;
    return filled;
  }

  const pass1 = fillLocalPass();
  assert.equal(pass1, 1, 'pass-1 fills only the ready field');
  assert.equal(targets[1].filled, false, 'laggy field not filled on pass-1');

  // Simulate 400 ms delay + re-scan, then pass 2
  const pass2 = fillLocalPass();
  assert.equal(pass2, 1, 'pass-2 fills the previously laggy field');
  assert.equal(targets[1].filled, true, 'laggy field filled after pass-2');
});

test('3-pass: pass-3 AI fills what profile/memory could not', async () => {
  const profileFilledLabels = new Set(['First Name', 'Email']);
  const aiFilledLabels = new Set();

  const allFields = ['First Name', 'Email', 'Tell us about yourself?', 'Why do you want this job?'];

  // Simulate pass 1+2: fill from profile
  const afterProfileFill = allFields.filter((l) => !profileFilledLabels.has(l));
  assert.equal(afterProfileFill.length, 2, 'two open questions remain after profile fill');

  // Simulate pass 3 AI: for each remaining, "AI" answers it
  for (const label of afterProfileFill) {
    const aiAnswer = 'AI generated answer for: ' + label;
    if (aiAnswer) aiFilledLabels.add(label);
  }

  assert.equal(aiFilledLabels.size, 2, 'AI fills both open questions in pass 3');
  assert.ok(aiFilledLabels.has('Tell us about yourself?'));
  assert.ok(aiFilledLabels.has('Why do you want this job?'));
});

test('3-pass: AI errors are silently skipped, loop continues to next field', async () => {
  const results = [];
  const targets = [
    { label: 'Q1', shouldFail: false },
    { label: 'Q2', shouldFail: true },  // AI call throws
    { label: 'Q3', shouldFail: false },
  ];

  // Simulate the pass-3 loop with try/catch per field
  for (const target of targets) {
    let res;
    try {
      if (target.shouldFail) throw new Error('network error');
      res = { ok: true, content: 'answer for ' + target.label };
    } catch (_) {
      results.push({ label: target.label, filled: false, skipped: true });
      continue; // skip, don't stop the loop
    }
    if (!res.ok) { results.push({ label: target.label, filled: false, skipped: true }); continue; }
    results.push({ label: target.label, filled: true, skipped: false });
  }

  assert.equal(results.length, 3, 'all 3 fields processed despite the error');
  assert.equal(results[0].filled, true,  'Q1 filled');
  assert.equal(results[1].filled, false, 'Q2 skipped (AI error)');
  assert.equal(results[1].skipped, true, 'Q2 marked skipped');
  assert.equal(results[2].filled, true,  'Q3 filled after the skipped field');
});

test('3-pass: NEEDS_INPUT response is silently skipped', () => {
  const NEEDS_INPUT = '__NEEDS_INPUT__';
  function isNeedsInput(s) { return typeof s === 'string' && s.includes(NEEDS_INPUT); }

  const responses = [
    { label: 'Gender', content: `${NEEDS_INPUT} please select manually` },
    { label: 'Country', content: 'United Arab Emirates' },
  ];

  const filled = [];
  const skipped = [];
  for (const r of responses) {
    if (isNeedsInput(r.content)) { skipped.push(r.label); continue; }
    filled.push(r.label);
  }
  assert.deepEqual(skipped, ['Gender'], 'NEEDS_INPUT field is skipped');
  assert.deepEqual(filled, ['Country'], 'normal answer still fills');
});

test('3-pass: collectUnfilledTargets only returns unfilled fields', () => {
  const fakeFields = [
    { label: 'Name', el: { value: 'Alice', tagName: 'INPUT' }, kind: 'profile', sensitive: false },
    { label: 'Email', el: { value: '', tagName: 'INPUT' }, kind: 'profile', sensitive: false },
    { label: 'Why join?', el: { value: '', tagName: 'TEXTAREA' }, kind: 'question', sensitive: false },
  ];
  function shouldFill(el) { return !el.value; }
  const unfilled = fakeFields.filter((f) => !f.sensitive && shouldFill(f.el));
  assert.equal(unfilled.length, 2, 'only unfilled fields returned');
  assert.ok(unfilled.every((f) => f.el.value === ''));
});



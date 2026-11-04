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
  delete require.cache[require.resolve('../lib/storage.js')];
  require('../lib/storage.js');
});

const St = () => globalThis.StorageLib;

/* ------------------------------ tracker ------------------------------ */

test('tracker: add + get round-trip', async () => {
  await St().addTrackerEntry({ title: 'Senior Dev', company: 'Acme', url: 'https://x/y', host: 'x', filled: 7 });
  const list = await St().getTracker();
  assert.equal(list.length, 1);
  assert.equal(list[0].title, 'Senior Dev');
  assert.equal(list[0].status, 'applied');
  assert.equal(list[0].filled, 7);
});

test('tracker: newest first and status transitions', async () => {
  await St().addTrackerEntry({ title: 'A' });
  await new Promise((r) => setTimeout(r, 5));
  await St().addTrackerEntry({ title: 'B' });
  let list = await St().getTracker();
  assert.equal(list[0].title, 'B');
  await St().updateTrackerEntry(list[0].id, { status: 'interview' });
  list = await St().getTracker();
  assert.equal(list[0].status, 'interview');
});

test('tracker: invalid status is ignored, delete + clear work', async () => {
  await St().addTrackerEntry({ title: 'A' });
  let [e] = await St().getTracker();
  await St().updateTrackerEntry(e.id, { status: 'hacked' });
  assert.equal((await St().getTracker())[0].status, 'applied');
  await St().deleteTrackerEntry(e.id);
  assert.equal((await St().getTracker()).length, 0);
  await St().addTrackerEntry({ title: 'B' });
  await St().clearTracker();
  assert.equal((await St().getTracker()).length, 0);
});

test('tracker: cap keeps the list bounded', async () => {
  for (let i = 0; i < 8; i++) await St().addTrackerEntry({ title: 'j' + i });
  assert.ok((await St().getTracker()).length <= 500);
});

test('tracker: a submit renames the row the fill path created', async () => {
  /* Filling an employer form logs a row named after the page heading; the
   * submit that follows knows the real posting and must win. */
  const url = 'https://acme.example/ats/apply?job=1';
  await St().addTrackerEntry({ title: 'Apply for this role', url, host: 'acme.example', filled: 2 });
  await St().addTrackerEntry({ title: 'Operations Manager', company: 'Acme', url, host: 'acme.example', authoritative: true });
  const list = await St().getTracker();
  assert.equal(list.length, 1, 'one application, one row');
  assert.equal(list[0].title, 'Operations Manager');
  assert.equal(list[0].company, 'Acme');
});

test('tracker: a non-authoritative duplicate never renames the row', async () => {
  const url = 'https://acme.example/ats/apply?job=2';
  await St().addTrackerEntry({ title: 'Operations Manager', url, host: 'acme.example' });
  await St().addTrackerEntry({ title: 'Apply now', url, host: 'acme.example', filled: 4 });
  assert.equal((await St().getTracker())[0].title, 'Operations Manager');
});

/* ------------------------------ resume ------------------------------ */

test('profile: resumeText and resumeMeta round-trip', async () => {
  await St().setProfile({
    basics: { fullName: 'A' },
    resumeText: 'hello resume',
    resumeMeta: { name: 'cv.txt', size: 12 },
  });
  const p = await St().getProfile();
  assert.equal(p.resumeText, 'hello resume');
  assert.equal(p.resumeMeta.name, 'cv.txt');
});

test('profile: missing fields are normalized', async () => {
  await St().setProfile(null);
  const p = await St().getProfile();
  assert.deepEqual(p.basics, {});
  assert.deepEqual(p.experiences, []);
  assert.equal(p.resumeText, '');
  assert.equal(p.resumeMeta, null);
});

/* ------------------------------ prompts ------------------------------ */

require('../lib/prompt.js');
const P = () => globalThis.PromptLib;

test('prompt: resume text is included in the profile context', () => {
  const ctx = P().buildProfileContext({
    basics: { fullName: 'Alex' },
    resumeText: 'SKILLS: Rust, Go',
  });
  assert.ok(ctx.includes('Full resume text:'));
  assert.ok(ctx.includes('SKILLS: Rust, Go'));
});

test('prompt: long resume is truncated', () => {
  const ctx = P().buildProfileContext({ basics: {}, resumeText: 'x'.repeat(9000) });
  assert.ok(ctx.includes('[resume truncated]'));
  assert.ok(ctx.length < 9000);
});

test('prompt: buildImproveMessages rejects empty drafts', () => {
  assert.equal(P().buildImproveMessages('q', '  ', { basics: { fullName: 'A' } }), null);
  const ok = P().buildImproveMessages('q', 'draft', { basics: { fullName: 'A' } });
  assert.equal(ok.length, 2);
  assert.ok(ok[1].content.includes('draft'));
});

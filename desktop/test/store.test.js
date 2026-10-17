'use strict';

/*
 * The desktop console does not re-implement the data layer — main.js installs a
 * chrome.storage.local shim over its JSON store and then loads the extension's
 * own storage.js / learning.js. This test replicates exactly that bootstrap
 * (without Electron) and checks the store behaves identically, so a sync
 * between browser and desktop produces the same shapes on both sides.
 */

const { test, beforeEach } = require('node:test');
const assert = require('node:assert/strict');
const path = require('path');

const EXT = path.join(__dirname, '..', '..', 'extension');

function installShim(store) {
  globalThis.chrome = {
    storage: {
      local: {
        get: (keys) => {
          if (!keys) return Promise.resolve({ ...store });
          if (typeof keys === 'string') return Promise.resolve({ [keys]: store[keys] });
          const out = {};
          for (const k of keys) out[k] = store[k];
          return Promise.resolve(out);
        },
        set: (obj) => { Object.assign(store, obj || {}); return Promise.resolve(); },
        remove: (keys) => { for (const k of [].concat(keys || [])) delete store[k]; return Promise.resolve(); },
        clear: () => { for (const k of Object.keys(store)) delete store[k]; return Promise.resolve(); },
      },
    },
  };
}

let store;

beforeEach(() => {
  store = {};
  installShim(store);
  for (const p of ['lib/storage.js', 'lib/models.js', 'lib/jobboards.js', 'lib/learning.js']) {
    delete require.cache[require.resolve(path.join(EXT, p))];
  }
  require(path.join(EXT, 'lib', 'storage.js'));
  require(path.join(EXT, 'lib', 'models.js'));
  require(path.join(EXT, 'lib', 'jobboards.js'));
  require(path.join(EXT, 'lib', 'learning.js'));
});

const St = () => globalThis.StorageLib;
const L = () => globalThis.LearningLib;

test('the shim gives the extension defaults on a fresh store', async () => {
  const s = await St().getSettings();
  assert.equal(s.llm.endpoint, 'http://127.0.0.1:1234/v1');
  assert.equal(s.autopilot.mode, 'fill-and-step');
  assert.equal(s.learning.reflectWithLLM, true);
  assert.equal(s.llm.visionModel, '');
});

test('settings written by the console land in the same key the extension reads', async () => {
  const s = await St().getSettings();
  s.llm.model = 'nousresearch/hermes-3-llama-3.1-8b';
  s.llm.visionModel = 'qwen/qwen2.5-vl-7b-instruct';
  await St().setSettings(s);
  assert.equal(store.settings.llm.model, 'nousresearch/hermes-3-llama-3.1-8b');
  assert.equal((await St().getSettings()).llm.visionModel, 'qwen/qwen2.5-vl-7b-instruct');
});

test('lessons learned in the browser load unchanged in the console', async () => {
  // Simulate the browser pushing a bundle to the bridge.
  const incoming = {
    exportedAt: Date.now(),
    version: 1,
    data: {
      lessons: [{
        id: 'l1', key: 'linkedin.com|selector|apply', host: 'linkedin.com', kind: 'selector',
        name: 'apply', value: 'button.jobs-apply-button', source: 'heuristic',
        confidence: 0.75, successes: 3, failures: 0, createdAt: Date.now(), lastSeen: Date.now(),
      }],
      errors: [{
        id: 'e1', sig: 'linkedin.com|step|x', ts: Date.now(), lastSeen: Date.now(),
        count: 2, level: 'error', stage: 'step', host: 'linkedin.com',
        url: 'https://linkedin.com/jobs/view/1', message: 'Next did nothing', resolved: false,
      }],
      jobs: [{
        id: 'j1', url: 'https://linkedin.com/jobs/view/1', title: 'Ops Manager',
        company: 'Acme', board: 'linkedin', status: 'found', capturedAt: Date.now(),
      }],
    },
  };
  for (const k of Object.keys(incoming.data)) store[k] = incoming.data[k];

  const lessons = await St().getLessons();
  assert.equal(lessons.length, 1);
  assert.equal(lessons[0].value, 'button.jobs-apply-button');
  assert.equal(L().summarize(lessons).heuristic, 1);

  const errors = await St().getErrors();
  assert.equal(errors[0].count, 2);
  assert.equal((await St().getJobs())[0].title, 'Ops Manager');
});

test('the console can resolve an error and learn a replacement selector', async () => {
  await L().recordFailure({ stage: 'step', host: 'workday.com', message: 'bottom-navigation-next inert' });
  await L().recordFailure({ stage: 'step', host: 'workday.com', message: 'bottom-navigation-next inert' });
  assert.equal((await St().getErrors())[0].count, 2);

  // No explicit stage: a successful 'next' click must clear the 'step' error
  // on its own, via the role→stage mapping in learning.js.
  await L().recordSelector('workday.com', 'next', 'button[data-automation-id="bottom-navigation-next-button"]', {
    success: true,
  });
  const lessons = await St().getLessons();
  assert.equal(lessons[0].host, 'workday.com');
  assert.ok(lessons[0].confidence > 0.5);
  assert.equal((await St().getErrors())[0].resolved, true, 'recording the fix resolves the error it answers');

  const { selectors } = await L().orderSelectors('workday.com', 'next', ['button[type="submit"]']);
  assert.equal(selectors[0], 'button[data-automation-id="bottom-navigation-next-button"]');
});

test('job records dedupe by URL the same way in both apps', async () => {
  await St().saveJob({ url: 'https://indeed.com/viewjob?jk=1', title: 'Analyst', board: 'indeed' });
  await St().saveJob({ url: 'https://indeed.com/viewjob?jk=1', title: 'Analyst', company: 'Acme', board: 'indeed' });
  const jobs = await St().getJobs();
  assert.equal(jobs.length, 1);
  assert.equal(jobs[0].company, 'Acme');
});

test('exportAll produces the bundle shape the bridge serves', async () => {
  await St().saveJob({ url: 'https://x.test/job/1', title: 'Role', board: 'generic' });
  const bundle = await St().exportAll();
  assert.equal(bundle.version, 1);
  assert.ok(bundle.exportedAt);
  assert.ok(Array.isArray(bundle.data.jobs));
  assert.ok(bundle.data.settings, 'settings travel with the bundle');
});

test('importAll round-trips a bundle without clobbering missing keys', async () => {
  await St().saveJob({ url: 'https://x.test/job/2', title: 'Keep me', board: 'generic' });
  const bundle = await St().exportAll();
  const imported = await St().importAll(bundle);
  assert.ok(imported.includes('jobs'));
  assert.equal((await St().getJobs()).length, 1);

  await St().importAll({ data: { lessons: [] } });
  assert.equal((await St().getJobs()).length, 1, 'a partial bundle must not wipe other keys');
  assert.equal((await St().getLessons()).length, 0);
});

'use strict';

/*
 * Saved jobs are what "open the pages I already found" reopens later, so their
 * identity and their eligibility are user-visible behaviour:
 *
 *   - a results page must never be stored (reopening it shows someone's old
 *     filters — LinkedIn answers "No results found" in a tab nobody asked for),
 *   - the same posting must not exist twice because of tracking params,
 *   - rows written by an older build get cleaned up on the next start.
 */

const { test, beforeEach } = require('node:test');
const assert = require('node:assert/strict');

function makeChromeMock() {
  const store = {};
  return {
    store,
    storage: {
      local: {
        get: (keys) => Promise.resolve(keys ? Object.fromEntries(keys.map((k) => [k, store[k]])) : { ...store }),
        set: (obj) => { Object.assign(store, obj || {}); return Promise.resolve(); },
        remove: (keys) => { for (const k of [].concat(keys || [])) delete store[k]; return Promise.resolve(); },
        clear: () => { for (const k of Object.keys(store)) delete store[k]; return Promise.resolve(); },
      },
    },
  };
}

beforeEach(() => {
  globalThis.chrome = makeChromeMock();
  delete require.cache[require.resolve('../lib/jobboards.js')];
  require('../lib/jobboards.js');          // storage.js consults JobBoards for URL identity
  delete require.cache[require.resolve('../lib/storage.js')];
  require('../lib/storage.js');
});

const St = () => globalThis.StorageLib;
const reset = () => globalThis.chrome.storage.local.clear();

test('a results page is never stored as a job', async () => {
  const list = await St().saveJob({
    url: 'https://www.linkedin.com/jobs/search-results/?currentJobId=4476099222&eBP=CwEAAAG',
    title: 'Account Executive - SaaS Sales, EMEA (202610)',
    company: 'Digify',
  });
  assert.equal(list.length, 0);
  assert.equal((await St().getJobs()).length, 0);
});

test('one posting, one row — tracking params do not create a duplicate', async () => {
  await St().saveJob({
    url: 'https://www.linkedin.com/jobs/view/4481531152/?companyName=Digify&trackingId=48Z%2FIzqv',
    title: 'Account Executive - SaaS Sales, EMEA (202610)',
    company: 'Digify',
  });
  await St().saveJob({
    url: 'https://www.linkedin.com/jobs/view/4481531152/',
    title: 'Account Executive - SaaS Sales, EMEA (202610)',
    company: 'Digify',
  });
  const list = await St().getJobs();
  assert.equal(list.length, 1);
  assert.equal(list[0].url, 'https://www.linkedin.com/jobs/view/4481531152/', 'stored canonically');
});

test('pruneSavedJobs drops stored results pages and merges param duplicates', async () => {
  await globalThis.chrome.storage.local.set({
    jobs: [
      { id: 'junk', url: 'https://www.linkedin.com/jobs/search-results/?currentJobId=1', title: 'Digify', company: 'Digify' },
      { id: 'a', url: 'https://www.linkedin.com/jobs/view/4481531152/?companyName=Digify', title: '', company: '' },
      { id: 'b', url: 'https://www.linkedin.com/jobs/view/4481531152/', title: 'Account Executive', company: 'Digify' },
      { id: 'c', url: 'https://www.indeed.com/viewjob?jk=abc123', title: 'Operations Manager', company: 'Acme' },
    ],
  });

  const result = await St().pruneSavedJobs();
  assert.deepEqual(result, { removed: 1, merged: 1 });

  const list = await St().getJobs();
  assert.equal(list.some((j) => /search-results/.test(j.url)), false, 'the junk row is gone');
  const linkedin = list.filter((j) => /linkedin\.com\/jobs\/view\/4481531152/.test(j.url));
  assert.equal(linkedin.length, 1, 'one row per posting');
  assert.equal(linkedin[0].title, 'Account Executive', 'the informative row survives the merge');
  assert.equal(linkedin[0].company, 'Digify');
  assert.equal(list.some((j) => j.url === 'https://www.indeed.com/viewjob?jk=abc123'), true, 'Indeed identity kept');
});

test('registration keeps the score, the reason and the description', async () => {
  await St().saveJob({
    url: 'https://www.linkedin.com/jobs/view/4481531152/',
    title: 'Operations Manager',
    score: 78,
    reason: 'title matches operations ("operations manager")',
    family: 'operations',
    description: 'Own SOPs, procurement and service delivery.',
  });
  const job = (await St().getJobs())[0];
  assert.equal(job.score, 78);
  assert.equal(job.family, 'operations');
  assert.match(job.reason, /operations/);
  assert.match(job.description, /SOPs/);
  assert.equal(job.decision, '', 'a new row starts undecided');
});

test('a re-scan refreshes the score but never the decision or an applied row', async () => {
  await St().saveJob({ url: 'https://www.linkedin.com/jobs/view/4481531153/', title: 'Account Manager', score: 40, status: 'not-matched' });
  const id = (await St().getJobs())[0].id;
  await St().setJobDecision(id, 'prefer');

  await St().saveJob({
    url: 'https://www.linkedin.com/jobs/view/4481531153/?trackingId=abc',
    title: 'Account Manager',
    score: 72,
    status: 'matched',
  });
  let job = (await St().getJobs())[0];
  assert.equal(job.decision, 'prefer', 'the user\'s pick survives a re-scan');
  assert.equal(job.score, 72, 'the newer score is kept');

  await St().saveJob({ url: 'https://www.linkedin.com/jobs/view/4481531153/', title: 'Account Manager', status: 'applied' });
  await St().saveJob({ url: 'https://www.linkedin.com/jobs/view/4481531153/', title: 'Account Manager', score: 20, status: 'not-matched' });
  job = (await St().getJobs())[0];
  assert.equal(job.status, 'applied', 'a later reading never un-sends an application');
});

test('a decision can be cleared, and an unknown one clears instead of inventing a state', async () => {
  await St().saveJob({ url: 'https://www.linkedin.com/jobs/view/4481531154/', title: 'Sales Manager' });
  const id = (await St().getJobs())[0].id;
  await St().setJobDecision(id, 'reject');
  assert.equal((await St().getJobs())[0].decision, 'reject');
  await St().setJobDecision(id, 'prefer');
  assert.equal((await St().getJobs())[0].decision, 'prefer');
  await St().setJobDecision(id, 'maybe');
  assert.equal((await St().getJobs())[0].decision, '');
  assert.equal(await St().setJobDecision('nope', 'prefer'), await St().getJobs(), 'an unknown row is a no-op');
});

/*
 * Data safety: registering postings and marking picks writes only the `jobs`
 * key. Everything the user already had — settings, CV, learned answers,
 * lessons, applications — must be untouched, because these run on every scan.
 */
test('registration and decisions never touch the rest of the stored data', async () => {
  const before = {
    settings: { autofill: { enabled: true }, autopilot: { mode: 'fill-and-step' } },
    profile: { basics: { fullName: 'Richard Najem' }, experiences: [], resumeText: 'CV' },
    memory: [{ id: 'm1', labelKey: 'notice period', value: '1 month' }],
    lessons: [{ id: 'l1', key: 'x', value: 'button.apply', confidence: 0.8 }],
    tracker: [{ id: 't1', url: 'https://example.com/job', title: 'Ops', status: 'applied' }],
  };
  await globalThis.chrome.storage.local.set(JSON.parse(JSON.stringify(before)));

  await St().saveJob({ url: 'https://www.linkedin.com/jobs/view/4481531155/', title: 'Operations Manager', score: 77, reason: 'title matches operations' });
  const id = (await St().getJobs())[0].id;
  await St().setJobDecision(id, 'prefer');

  const after = await globalThis.chrome.storage.local.get(Object.keys(before));
  for (const key of Object.keys(before)) {
    assert.deepEqual(after[key], before[key], `"${key}" was modified by a jobs write`);
  }
  assert.equal((await St().getJobs()).length, 1);
});

test('pruneSavedJobs is a no-op on a clean list', async () => {
  await St().saveJob({ url: 'https://www.linkedin.com/jobs/view/4481531152/', title: 'A' });
  const before = await St().getJobs();
  const result = await St().pruneSavedJobs();
  assert.deepEqual(result, { removed: 0, merged: 0 });
  assert.deepEqual(await St().getJobs(), before);

  await reset();
  assert.deepEqual(await St().pruneSavedJobs(), { removed: 0, merged: 0 });
});

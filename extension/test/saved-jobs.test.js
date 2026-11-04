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

test('pruneSavedJobs is a no-op on a clean list', async () => {
  await St().saveJob({ url: 'https://www.linkedin.com/jobs/view/4481531152/', title: 'A' });
  const before = await St().getJobs();
  const result = await St().pruneSavedJobs();
  assert.deepEqual(result, { removed: 0, merged: 0 });
  assert.deepEqual(await St().getJobs(), before);

  await reset();
  assert.deepEqual(await St().pruneSavedJobs(), { removed: 0, merged: 0 });
});

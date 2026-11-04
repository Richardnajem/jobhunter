'use strict';

/*
 * One page, page 1, job by job — the behaviour behind the popup's
 * "⚡ Start auto-applying".
 *
 * The reported bug was the opposite: pressing it opened three LinkedIn pages
 * and left them all open. This drives the real service worker (background.js,
 * loaded with a mocked browser) and asserts what a run is allowed to do:
 *
 *   - it opens ONE results page, and that page is the configured search at
 *     page 1 (filters applied, no `start=` offset),
 *   - a second run reuses that page instead of opening another,
 *   - postings are worked one at a time: a posting tab is opened, driven, and
 *     closed before the next one opens,
 *   - a posting that stopped for the user's own Submit is left open.
 */

const { test, beforeEach } = require('node:test');
const assert = require('node:assert/strict');

const SEARCH_URL_START = 'https://www.linkedin.com/jobs/search/?';

const CARDS = [
  {
    jobId: '11', url: 'https://www.linkedin.com/jobs/view/11/', title: 'Operations Manager',
    company: 'Acme', location: 'Dubai', easyApply: true, applied: false,
  },
  {
    jobId: '12', url: 'https://www.linkedin.com/jobs/view/12/', title: 'Operations Manager - Logistics',
    company: 'Beta', location: 'Abu Dhabi', easyApply: true, applied: false,
  },
];

function makeChrome(store) {
  const state = {
    tabs: [{ id: 1, url: 'https://example.com/', title: 'Mail', status: 'complete', windowId: 1 }],
    created: [],
    removed: [],
    navigations: [],
    runs: [],
    maxLivePostings: 0,
    listener: null,
    nextId: 100,
    autopilotReply: { ok: true, filled: 2, aiAnswered: 0, steps: [], board: 'linkedin' },
  };

  const sync = (tab) => ({ ...tab });

  const chrome = {
    storage: {
      local: {
        get: (keys) => Promise.resolve(keys ? Object.fromEntries([].concat(keys).map((k) => [k, store[k]])) : { ...store }),
        set: (obj) => { Object.assign(store, obj || {}); return Promise.resolve(); },
        remove: (keys) => { for (const k of [].concat(keys || [])) delete store[k]; return Promise.resolve(); },
        clear: () => { for (const k of Object.keys(store)) delete store[k]; return Promise.resolve(); },
      },
      session: {
        get: () => Promise.resolve({}),
        set: () => Promise.resolve(),
        remove: () => Promise.resolve(),
      },
      onChanged: { addListener() {} },
    },
    tabs: {
      query: () => Promise.resolve(state.tabs.map(sync)),
      get: (id) => {
        const tab = state.tabs.find((t) => t.id === id);
        if (!tab) throw new Error(`No tab with id: ${id}`);
        return Promise.resolve(sync(tab));
      },
      create: ({ url, active }) => {
        const tab = { id: state.nextId++, url, title: String(url), status: 'complete', windowId: 1, active: !!active };
        state.tabs.push(tab);
        state.created.push(sync(tab));
        return Promise.resolve(sync(tab));
      },
      update: (id, props) => {
        const tab = state.tabs.find((t) => t.id === id);
        if (!tab) throw new Error(`No tab with id: ${id}`);
        if (props && props.url) {
          tab.url = props.url;
          state.navigations.push({ tabId: id, url: props.url });
        }
        return Promise.resolve(sync(tab));
      },
      remove: (id) => {
        state.removed.push(id);
        const i = state.tabs.findIndex((t) => t.id === id);
        if (i >= 0) state.tabs.splice(i, 1);
        return Promise.resolve();
      },
      sendMessage: (tabId, msg) => {
        const type = msg && msg.type;
        if (type === 'ping') return Promise.resolve({ ok: true });
        if (type === 'scan') return Promise.resolve({ total: 0, fillable: 0 });
        if (type === 'capture-job') return Promise.resolve({ ok: false });
        if (type === 'collect-jobs') return Promise.resolve({ ok: true, cards: CARDS.map((c) => ({ ...c })), probe: { jobLinks: CARDS.length } });
        if (type === 'autopilot-start') {
          const live = state.tabs.filter((t) => /\/jobs\/view\//.test(String(t.url || ''))).length;
          state.maxLivePostings = Math.max(state.maxLivePostings, live);
          state.runs.push({ tabId, aliveAtStart: state.tabs.map((t) => t.id) });
          return Promise.resolve({ ...state.autopilotReply });
        }
        return Promise.resolve({ ok: true });
      },
      captureVisibleTab: () => undefined,
    },
    scripting: {
      executeScript: () => Promise.resolve([{ result: null }]),
    },
    runtime: {
      id: 'test-extension',
      lastError: null,
      sendMessage: () => Promise.resolve({ ok: true }),
      getManifest: () => ({ version: '2.0.0' }),
      getURL: (p) => `chrome-extension://test-extension/${p}`,
      onMessage: { addListener: (fn) => { state.listener = fn; } },
      onInstalled: { addListener() {} },
      openOptionsPage: () => Promise.resolve(),
    },
    alarms: {
      create() {},
      onAlarm: { addListener() {} },
    },
    action: {
      setBadgeText() {},
      setBadgeBackgroundColor() {},
      onClicked: { addListener() {} },
    },
  };

  return { chrome, state };
}

function seed(store) {
  store.settings = {
    llm: { enabled: false },
    autopilot: {
      enabled: true,
      mode: 'full',
      delayMinMs: 0,
      delayMaxMs: 0,
      maxSteps: 2,
      stepTimeoutMs: 500,
      answerQuestions: false,
      visionFallback: false,
      maxTabsPerRun: 5,
      search: {
        enabled: true,
        autoSubmit: true,
        minScore: 10,
        maxJobsPerRun: 2,
        openSearchPage: true,
        keywords: 'director or executive or manager or senior',
        location: 'United Arab Emirates',
        postedWithin: 'day',
        experience: [3, 4, 5, 6],
        easyApply: true,
        under10Applicants: true,
        inNetwork: true,
      },
    },
  };
  store.profile = {
    basics: { fullName: 'Test User', headline: 'Operations Manager' },
    experiences: [{ title: 'Operations Manager', description: 'operations and vendor management' }],
    resumeText: 'Operations Manager with procurement, logistics and vendor management experience.',
  };
}

function loadWorker(state, chrome) {
  globalThis.chrome = chrome;
  globalThis.browser = undefined;
  globalThis.importScripts = () => {};
  globalThis.fetch = () => Promise.reject(new Error('no bridge in tests'));
  globalThis.extApi = chrome;

  const libs = [
    '../lib/api.js', '../lib/schema.js', '../lib/storage.js', '../lib/jaflog.js', '../lib/image.js',
    '../lib/models.js', '../lib/jobboards.js', '../lib/matching.js', '../lib/searchurl.js',
    '../lib/learning.js', '../lib/credentials.js',
  ];
  for (const rel of libs) {
    delete require.cache[require.resolve(rel)];
    require(rel);
  }
  delete require.cache[require.resolve('../background.js')];
  require('../background.js');
  assert.ok(state.listener, 'the worker registered its message listener');
}

const startRun = (state) => new Promise((resolve) => {
  const kept = state.listener({ type: 'autopilot.start-run', payload: { mode: 'full', userInitiated: true } }, {}, resolve);
  assert.equal(kept, true, 'the start-run handler answers asynchronously');
});

beforeEach(() => {
  /* A fresh store + fresh module instances: background.js keeps no state that
   * should leak between runs, but the settings must not either. */
});

test('a search run opens one search page at page 1, then works postings one at a time', async () => {
  const store = {};
  seed(store);
  const { chrome, state } = makeChrome(store);
  loadWorker(state, chrome);

  const res = await startRun(state);
  assert.equal(res.ok, true, JSON.stringify(res.reason || res.error || res));

  /* ONE search page, and it is the configured search on page 1. */
  const searchTabs = state.created.filter((t) => String(t.url).startsWith(SEARCH_URL_START));
  assert.equal(searchTabs.length, 1, `opened ${searchTabs.length} search pages`);
  const url = new URL(searchTabs[0].url);
  assert.equal(url.searchParams.get('keywords'), 'director or executive or manager or senior');
  assert.equal(url.searchParams.get('f_TPR'), 'r86400', 'past 24 hours is applied');
  assert.equal(url.searchParams.get('f_E'), '3,4,5,6');
  assert.equal(url.searchParams.get('f_AL'), 'true');
  assert.equal(url.searchParams.get('f_EA'), 'true');
  assert.equal(url.searchParams.has('start'), false, 'page 1, not a deeper page');
  assert.equal(res.searchTab.created, true);
  assert.equal(res.searchTab.navigated, false);

  /* Two postings, worked one at a time — never two open at once. */
  const postings = state.created.filter((t) => String(t.url).includes('/jobs/view/'));
  assert.deepEqual(postings.map((t) => new URL(t.url).pathname), ['/jobs/view/11/', '/jobs/view/12/']);
  assert.equal(state.maxLivePostings, 1, 'two posting tabs were open at the same time');
  assert.equal(res.results.length, 2);
  for (const r of res.results) assert.equal(r.ok, true, JSON.stringify(r));

  /* Each posting tab was closed again; the search page is the tab that stays. */
  for (const t of postings) assert.ok(state.removed.includes(t.id), `posting tab ${t.id} was left open`);
  assert.ok(!state.removed.includes(searchTabs[0].id), 'the search page was closed');
  assert.equal(state.tabs.filter((t) => String(t.url).startsWith(SEARCH_URL_START)).length, 1);

  /* Exactly one created tab per posting — no saved-page batch on top. */
  assert.equal(state.created.length, 1 + CARDS.length);
});

test('the next run reuses that page instead of opening a second one', async () => {
  const store = {};
  seed(store);
  const { chrome, state } = makeChrome(store);
  loadWorker(state, chrome);

  await startRun(state);
  const firstSearch = state.created.filter((t) => String(t.url).startsWith(SEARCH_URL_START));
  assert.equal(firstSearch.length, 1);

  const res = await startRun(state);
  assert.equal(res.ok, true);
  const allSearch = state.created.filter((t) => String(t.url).startsWith(SEARCH_URL_START));
  assert.equal(allSearch.length, 1, 'the second run opened another search page');
  assert.equal(state.navigations.length, 0, 'the page was already the configured search at page 1');
  assert.equal(res.searchTab.created, false);
});

test('the user\'s own filtered search is adopted, and a deeper page is put back on page 1', async () => {
  const store = {};
  seed(store);
  const { chrome, state } = makeChrome(store);
  /* The chips the extension cannot build itself (f_I industry ids) are in the
   * user's tab. Adopting the tab is what keeps them. */
  state.tabs.push({
    id: 7,
    url: 'https://www.linkedin.com/jobs/search/?keywords=old+search&f_I=4%2C96&f_TPR=r604800&start=50&currentJobId=9',
    title: 'Jobs', status: 'complete', windowId: 1,
  });
  loadWorker(state, chrome);

  const res = await startRun(state);
  assert.equal(res.ok, true);
  assert.equal(state.created.filter((t) => String(t.url).startsWith(SEARCH_URL_START)).length, 0,
    'a second LinkedIn page was opened');
  assert.equal(state.navigations.length, 1, 'the open results tab was not put back on page 1');
  assert.equal(state.navigations[0].tabId, 7);
  const url = new URL(state.navigations[0].url);
  assert.equal(url.searchParams.has('start'), false, 'page 1, not the old page 3');
  assert.equal(url.searchParams.get('keywords'), 'old search', 'its own keywords were replaced by the settings ones');
  assert.equal(url.searchParams.get('f_I'), '4,96', 'its industry filter was dropped');
  assert.equal(url.searchParams.get('f_TPR'), 'r604800', 'its own date window was replaced');
  assert.equal(res.searchTab.navigated, true);
  assert.equal(res.searchTab.adopted, true);
  assert.equal(res.searchTab.created, false);
});

test('an open search already on page 1 is used untouched — no navigation, no second tab', async () => {
  const store = {};
  seed(store);
  const { chrome, state } = makeChrome(store);
  const own = 'https://www.linkedin.com/jobs/search/?keywords=my+own+search&f_I=4&f_AL=true';
  state.tabs.push({ id: 9, url: own, title: 'Jobs', status: 'complete', windowId: 1 });
  loadWorker(state, chrome);

  const res = await startRun(state);
  assert.equal(res.ok, true);
  assert.equal(state.navigations.length, 0, 'the page was reloaded even though it was already page 1');
  assert.equal(state.created.filter((t) => String(t.url).startsWith(SEARCH_URL_START)).length, 0);
  assert.equal(res.searchTab.tabId, 9);
  assert.equal(res.searchTab.adopted, true);
  assert.equal(res.searchTab.navigated, false);
});

test('postings already applied to are skipped, not applied to again', async () => {
  const store = {};
  seed(store);
  /* One of the two postings is already in the applications tracker. */
  store.tracker = [{ id: 't1', url: 'https://www.linkedin.com/jobs/view/11/', title: 'Operations Manager', status: 'applied', savedAt: Date.now() }];
  const { chrome, state } = makeChrome(store);
  loadWorker(state, chrome);

  const res = await startRun(state);
  assert.equal(res.ok, true);
  const worked = state.created.filter((t) => String(t.url).includes('/jobs/view/')).map((t) => new URL(t.url).pathname);
  assert.deepEqual(worked, ['/jobs/view/12/'], 'a posting already applied to was opened again');
  const skipped = (res.search.skipped || []).find((s) => /jobs\/view\/11/.test(s.url || ''));
  assert.ok(skipped && /already applied/i.test(skipped.reason || ''), JSON.stringify(res.search.skipped));
});

test('a posting that is already open is worked in place, not opened twice', async () => {
  const store = {};
  seed(store);
  const { chrome, state } = makeChrome(store);
  const alreadyOpen = {
    id: 8, url: 'https://www.linkedin.com/jobs/view/11/', title: 'Operations Manager',
    status: 'complete', windowId: 1,
  };
  state.tabs.push(alreadyOpen);
  loadWorker(state, chrome);

  const res = await startRun(state);
  assert.equal(res.ok, true);
  const created = state.created.filter((t) => String(t.url).includes('/jobs/view/'));
  assert.deepEqual(created.map((t) => new URL(t.url).pathname), ['/jobs/view/12/'],
    'the posting that was already open was opened a second time');
  assert.ok(state.removed.includes(8), 'the reused posting tab was not closed after the run');
  const reuseRow = (res.openedTabs || []).find((o) => o.tabId === 8);
  assert.ok(reuseRow && reuseRow.reused === true, JSON.stringify(res.openedTabs));
});

test('a posting that stopped for the user Submit is left open', async () => {
  const store = {};
  seed(store);
  const { chrome, state } = makeChrome(store);
  state.autopilotReply = { ok: true, filled: 4, aiAnswered: 1, awaitingUser: true, steps: [] };
  loadWorker(state, chrome);

  const res = await startRun(state);
  assert.equal(res.ok, true);
  assert.equal(res.awaitingUser, 2);
  const postings = state.created.filter((t) => String(t.url).includes('/jobs/view/'));
  for (const t of postings) {
    assert.ok(!state.removed.includes(t.id), 'a posting waiting for the user was closed');
  }
});

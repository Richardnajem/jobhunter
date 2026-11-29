#!/usr/bin/env node
/*
 * One page, page 1, job by job — end-to-end in a real browser.
 *
 *   node tools/e2e-one-page.js
 *
 * The reported bug: pressing "⚡ Start auto-applying" opened three LinkedIn
 * pages and left them all open. This suite proves what a run does now, with a
 * real Chrome, the real extension, and LinkedIn served locally:
 *
 *   1. no LinkedIn tab is open when the run starts
 *   2. pressing the popup's own "Start auto-applying" opens exactly ONE results
 *      page, and that page is the configured search at page 1 (keywords +
 *      Past 24 hours + experience + Easy Apply + under-10 + in-network, no
 *      `start=` offset)
 *   3. that page actually renders its postings (the search "opens properly")
 *   4. the matches are worked one at a time — never two posting tabs at once,
 *      and each posting tab is closed again before the next
 *   5. a second press reuses the same page instead of opening another
 *
 * LinkedIn is served locally through --host-resolver-rules, so the extension
 * sees a real https://www.linkedin.com origin and its own board adapter.
 * Exits non-zero on any failure.
 */
'use strict';

const { spawn, execFileSync } = require('child_process');
const fs = require('fs');
const os = require('os');
const path = require('path');
const http = require('http');
const https = require('https');

const ROOT = path.join(__dirname, '..');
/* The same ports the LinkedIn fixture links to (its Apply button points at
 * 127.0.0.1:8755/ats/apply). Suites run one at a time, so reusing them is fine. */
const SITE_PORT = 8754; // https — LinkedIn is HSTS-preloaded, so http:// is upgraded
const ATS_PORT = 8755;  // plain http — the employer site
const CDP_PORT = 9424;
const CHROME = process.env.CHROME_PATH || 'C:/Program Files/Google/Chrome/Application/chrome.exe';
const FIXTURES = 'demo/fixtures/search';
const EASY_ID = '4123456789';
const EXTERNAL_ID = '4111222233';

setTimeout(() => {
  console.error('\n⏱  WATCHDOG: run exceeded 300s — force exiting.');
  process.exit(2);
}, 300000);

let failures = 0;
let passed = 0;
function check(name, cond, extra) {
  if (cond) {
    passed++;
    console.log(`    ✅  ${name}`);
  } else {
    failures++;
    console.error(`    ❌  ${name}${extra !== undefined ? ' — ' + JSON.stringify(extra) : ''}`);
  }
}

/* ------------------- a tiny server that speaks LinkedIn ------------------- */

function serveFile(res, rel, type) {
  const file = path.join(ROOT, rel);
  if (!fs.existsSync(file)) {
    res.writeHead(404);
    res.end('not found');
    return;
  }
  res.writeHead(200, { 'Content-Type': type || 'text/html' });
  res.end(fs.readFileSync(file));
}

/* A throwaway certificate for www.linkedin.com. Chrome upgrades linkedin.com
 * to https (HSTS preload), so the fixture has to answer TLS; the browser runs
 * with --ignore-certificate-errors, which is acceptable for a test profile. */
function makeCert() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'jaf-cert-'));
  const key = path.join(dir, 'key.pem');
  const cert = path.join(dir, 'cert.pem');
  try {
    execFileSync('openssl', [
      'req', '-x509', '-newkey', 'rsa:2048', '-nodes', '-days', '2',
      '-keyout', key, '-out', cert,
      '-subj', '/CN=www.linkedin.com',
      '-addext', 'subjectAltName=DNS:www.linkedin.com,DNS:linkedin.com',
    ], { stdio: 'pipe' });
    return { ok: true, key: fs.readFileSync(key), cert: fs.readFileSync(cert) };
  } catch (e) {
    return { ok: false, error: (e && e.message) || 'openssl failed' };
  }
}

function startSiteServer(tls) {
  const server = https.createServer({ key: tls.key, cert: tls.cert }, (req, res) => {
    let pathname = '/';
    try { pathname = new URL(req.url, 'https://www.linkedin.com').pathname; } catch (_) {}
    /* Any query string is accepted on purpose: the run builds its own URL and
     * the fixture must answer it, filters and all. */
    if (/^\/jobs\/search(-results)?\/?$/.test(pathname)) return serveFile(res, `${FIXTURES}/linkedin-results.html`);
    if (/^\/jobs\/view\/\d+\/?$/.test(pathname)) return serveFile(res, `${FIXTURES}/linkedin-job.html`);
    res.writeHead(404);
    res.end('not found');
  });
  return new Promise((resolve, reject) => {
    server.on('error', reject);
    server.listen(SITE_PORT, '127.0.0.1', () => resolve(server));
  });
}

function startAtsServer() {
  const server = http.createServer((req, res) => {
    let pathname = '/';
    try { pathname = new URL(req.url, 'http://127.0.0.1').pathname; } catch (_) {}
    if (pathname === '/ats/apply') return serveFile(res, `${FIXTURES}/ats-apply.html`);
    res.writeHead(404);
    res.end('not found');
  });
  return new Promise((resolve) => server.listen(ATS_PORT, '127.0.0.1', () => resolve(server)));
}

/* ------------------------------- CDP client ------------------------------- */

function cdpConnect(wsUrl) {
  return new Promise((resolve, reject) => {
    const ws = new WebSocket(wsUrl);
    const bail = setTimeout(() => {
      try { ws.close(); } catch (_) {}
      reject(new Error('CDP connect timed out: ' + wsUrl));
    }, 10000);
    ws.onopen = () => {
      clearTimeout(bail);
      let id = 0;
      const pending = new Map();
      ws.onmessage = (ev) => {
        let msg = null;
        try { msg = JSON.parse(ev.data); } catch (_) { return; }
        if (msg.id && pending.has(msg.id)) {
          const p = pending.get(msg.id);
          pending.delete(msg.id);
          if (msg.error) p.reject(new Error(msg.error.message || JSON.stringify(msg.error)));
          else p.resolve(msg.result);
        }
      };
      resolve({
        send(method, params) {
          return new Promise((res, rej) => {
            const mid = ++id;
            pending.set(mid, { resolve: res, reject: rej });
            ws.send(JSON.stringify({ id: mid, method, params: params || {} }));
          });
        },
        close() { try { ws.close(); } catch (_) {} },
      });
    };
    ws.onerror = () => { clearTimeout(bail); reject(new Error('CDP socket error')); };
  });
}

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

async function getTargets() {
  const r = await fetch(`http://127.0.0.1:${CDP_PORT}/json/list`);
  return r.json();
}

async function waitForTarget(predicate, ms = 15000) {
  const t0 = Date.now();
  let last = [];
  while (Date.now() - t0 < ms) {
    last = await getTargets().catch(() => []);
    const hit = last.find(predicate);
    if (hit) return hit;
    await sleep(250);
  }
  throw new Error('target not found (saw: ' + JSON.stringify(last.map((t) => ({ type: t.type, url: t.url }))) + ')');
}

async function evalIn(conn, expression) {
  const r = await conn.send('Runtime.evaluate', { expression, awaitPromise: true, returnByValue: true });
  if (r.exceptionDetails) {
    throw new Error('eval failed: ' + JSON.stringify(
      (r.exceptionDetails.exception && r.exceptionDetails.exception.description) || r.exceptionDetails.text
    ));
  }
  return r.result && r.result.value;
}

async function openPage(url) {
  await fetch(`http://127.0.0.1:${CDP_PORT}/json/new?${encodeURIComponent(url)}`, { method: 'PUT' });
  const target = await waitForTarget((t) => t.type === 'page' && t.url === url, 20000);
  const conn = await cdpConnect(target.webSocketDebuggerUrl);
  await conn.send('Runtime.enable');
  return { target, conn };
}

/* --------------------------------- seed ----------------------------------- */

/* The search from Settings → Autopilot: the filters the user showed, with the
 * fixture's keywords so the two postings on it match the seeded CV. */
const SEARCH_CFG = {
  enabled: true,
  openSearchPage: true,
  autoSubmit: true,
  minScore: 50,
  maxJobsPerRun: 4,
  keywords: 'director or executive or manager or senior',
  location: 'United Arab Emirates',
  postedWithin: 'day',
  experience: [3, 4, 5, 6],
  jobTypes: [],
  workplace: [],
  industries: [],
  easyApply: true,
  under10Applicants: true,
  inNetwork: true,
  extraParams: '',
  newestFirst: true,
  families: [],
  extraKeywords: [],
  excludeKeywords: ['intern', 'internship', 'trainee', 'apprentice', 'unpaid', 'volunteer'],
};

const AP_SETTINGS = {
  enabled: true,
  mode: 'full',
  confirmBeforeSubmit: false,
  delayMinMs: 0,
  delayMaxMs: 0,
  maxSteps: 6,
  stepTimeoutMs: 3000,
  answerQuestions: false,
  visionFallback: false,
  skipSensitive: true,
  scanAllTabs: true,
  maxTabsPerRun: 4,
  openSavedTabs: false,
  maxOpenPerRun: 0,
  boards: { allow: [], block: [] },
  search: SEARCH_CFG,
};

const SEED_PROFILE = {
  basics: {
    fullName: 'Richard Najem',
    firstName: 'Richard',
    lastName: 'Najem',
    email: 'richard.najem4@gmail.com',
    phone: '+971 54 192 1269',
    city: 'Abu Dhabi',
    country: 'United Arab Emirates',
    location: 'Abu Dhabi, UAE',
    address: 'Abu Dhabi, UAE',
    desiredTitle: 'Operations Manager / B2B Sales Specialist',
    currentTitle: 'Senior Operations & Admin Specialist',
    headline: 'Senior Operations & Admin Specialist | B2B Sales & Account Management',
    summary: 'Efficiency-driven Operations & IT Specialist with 6+ years streamlining workflows, B2B sales and client retention.',
    skills: 'Operations Management, SOP Development, KPI Tracking, Full-Cycle B2B Sales, Contract Negotiation, Client Retention.',
    noticePeriod: '1 month',
  },
  experiences: [
    {
      company: 'Salient Fidelity Real Estate LLC',
      title: 'Operations and Services Senior Coordinator',
      startDate: '2025-09',
      endDate: 'Present',
      description: 'Direct operations and P&L, deploy SOPs, lead contract negotiations.',
    },
    {
      company: 'Kangaroo Rewards',
      title: 'Senior Sales Consultant',
      startDate: '2024-11',
      endDate: '2025-07',
      description: 'Executed B2B sales, expanded pipeline, closed multi-year SaaS agreements.',
    },
  ],
  educations: [],
  resumeText: 'Richard Najem — Operations Manager and B2B Sales Specialist. Lean Six Sigma DMAIC, SOP development, P&L, vendor SLAs, B2B sales, client retention.',
};

/*
 * A stand-in for the desktop console's bridge (desktop/main.js). The console
 * cannot drive a browser: it queues one `autopilot.start-run` command on
 * 127.0.0.1:8787 and the extension's worker polls it. Serving that here runs
 * the console's own path with the real extension.
 */
function startConsoleBridge() {
  const state = { command: null, results: [] };
  const server = http.createServer((req, res) => {
    res.setHeader('Access-Control-Allow-Origin', '*');
    res.setHeader('Access-Control-Allow-Methods', 'GET, POST, OPTIONS');
    res.setHeader('Access-Control-Allow-Headers', 'Content-Type');
    if (req.method === 'OPTIONS') { res.writeHead(204); return res.end(); }
    let pathname = '/';
    try { pathname = new URL(req.url, 'http://127.0.0.1').pathname; } catch (_) {}
    if (req.method === 'GET' && pathname === '/command') {
      const command = state.command;
      state.command = null;
      res.writeHead(200, { 'Content-Type': 'application/json' });
      return res.end(JSON.stringify({ ok: true, command }));
    }
    if (req.method === 'POST' && pathname === '/command-result') {
      let body = '';
      req.on('data', (c) => { body += c; });
      req.on('end', () => {
        try { state.results.push(JSON.parse(body || '{}')); } catch (_) { state.results.push({ raw: body }); }
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end('{"ok":true}');
      });
      return;
    }
    res.writeHead(404, { 'Content-Type': 'application/json' });
    res.end('{}');
  });
  return new Promise((resolve, reject) => {
    server.once('error', reject);
    server.listen(8787, '127.0.0.1', () => resolve({ server, state }));
  });
}

/* ---------------------------------- run ----------------------------------- */

async function main() {
  console.log('\n🧪  One search page, page 1, job by job — end-to-end\n');

  if (!fs.existsSync(CHROME)) {
    console.error(`Chrome not found at ${CHROME}. Set CHROME_PATH to run this suite.`);
    process.exit(1);
  }

  console.log('Building extension…');
  const { buildOnce, OUT } = require(path.join(ROOT, 'scripts', 'build.js'));
  buildOnce();
  const manifestVersion = JSON.parse(fs.readFileSync(path.join(OUT, 'manifest.json'), 'utf8')).version;

  const tls = makeCert();
  if (!tls.ok) {
    console.error(`\n⚠  Could not create the fixture certificate (${tls.error}).\n   openssl is required: the suite serves https://www.linkedin.com locally.`);
    process.exit(2);
  }
  const siteServer = await startSiteServer(tls);
  const atsServer = await startAtsServer();
  console.log(`LinkedIn fixture on https://www.linkedin.com:${SITE_PORT} · employer ATS on :${ATS_PORT}`);

  const userData = fs.mkdtempSync(path.join(os.tmpdir(), 'jaf-onepage-'));
  const chrome = spawn(CHROME, [
    '--headless=new', '--disable-gpu', '--no-first-run', '--no-default-browser-check',
    '--disable-popup-blocking',
    '--ignore-certificate-errors',
    '--enable-unsafe-extension-debugging',
    `--host-resolver-rules=MAP www.linkedin.com 127.0.0.1:${SITE_PORT},MAP linkedin.com 127.0.0.1:${SITE_PORT}`,
    '--user-data-dir=' + userData,
    `--remote-debugging-port=${CDP_PORT}`,
    '--remote-allow-origins=*', '--window-size=1400,1000', 'about:blank',
  ], { stdio: 'ignore' });

  let swConn = null;
  let browserConn = null;
  let popup = null;
  try {
    await waitForTarget((t) => t.type === 'page', 20000);
    const version = await (await fetch(`http://127.0.0.1:${CDP_PORT}/json/version`)).json();
    browserConn = await cdpConnect(version.webSocketDebuggerUrl);
    const { id: extId } = await browserConn.send('Extensions.loadUnpacked', { path: OUT });
    await sleep(1000);

    const sw = await waitForTarget((t) => t.type === 'service_worker' && t.url.includes(extId), 30000);
    swConn = await cdpConnect(sw.webSocketDebuggerUrl);
    await swConn.send('Runtime.enable');

    await evalIn(swConn, `(async () => {
      await chrome.storage.local.set({
        profile: ${JSON.stringify(SEED_PROFILE)},
        settings: {
          autofill: { enabled: true, onLoad: false, overwrite: false, highlight: false, learn: false, autoAnswerAI: false },
          llm: { enabled: false, provider: 'openai', endpoint: 'http://127.0.0.1:1234/v1', model: 'local-model' },
          autopilot: ${JSON.stringify(AP_SETTINGS)},
          learning: { enabled: false, applyLessons: false, reflectWithLLM: false, minConfidence: 0.5, maxLessons: 50 },
          blockedSites: [],
          widgetPos: null
        },
        jobs: [], tracker: [], tabRuns: [], errors: [], lessons: [], memory: []
      });
      return true;
    })()`);

    /* ---------------- 1. nothing LinkedIn is open ---------------- */
    console.log('\n━━━ 1. Starts with NO LinkedIn tab open ━━━');
    const startTabs = await evalIn(swConn, `(async () => (await chrome.tabs.query({})).map((t) => t.url || ''))()`);
    check('no LinkedIn tab exists before the run', !startTabs.some((u) => /linkedin\.com/.test(u)), startTabs);

    /* ---------------- 2. press the real button ---------------- */
    console.log('\n━━━ 2. Press "⚡ Start auto-applying" in the real popup ━━━');
    popup = await openPage(`chrome-extension://${extId}/popup/popup.html`);
    await sleep(1200);
    const button = await evalIn(popup.conn, `(() => {
      const el = document.getElementById('btn-start-auto');
      const mode = document.getElementById('ap-mode');
      if (mode) mode.value = 'full';
      return el ? { label: el.textContent, disabled: el.disabled } : null;
    })()`);
    check('the popup has its Start auto-applying button', !!button && /Start auto-applying/.test(button.label), button);

    await evalIn(popup.conn, `(() => { document.getElementById('btn-start-auto').click(); return true; })()`);

    /* Sample the window while the run drives it: how many posting tabs are
     * alive at once, and whether a second search page ever appears. */
    let maxPostingTabs = 0;
    let maxSearchTabs = 0;
    let sawPagedSearch = false;
    let searchTabId = null;
    const t0 = Date.now();
    let runs = [];
    /* Every tab that appeared or vanished while the run drove the window —
     * the sequence is what proves "one at a time", not just the peak. */
    const transitions = [];
    let known = new Map();
    while (Date.now() - t0 < 180000) {
      const snap = await evalIn(swConn, `(async () => (await chrome.tabs.query({})).map((t) => ({ id: t.id, url: t.url || '' })))()`).catch(() => []);
      const now = new Map(snap.map((t) => [t.id, t.url]));
      for (const [id, url] of now) {
        if (!known.has(id)) transitions.push({ at: Date.now() - t0, open: id, url });
        else if (known.get(id) !== url) transitions.push({ at: Date.now() - t0, moved: id, from: known.get(id), url });
      }
      for (const [id, url] of known) if (!now.has(id)) transitions.push({ at: Date.now() - t0, close: id, url });
      known = now;
      const searchTabs = snap.filter((t) => /\/jobs\/search/.test(t.url));
      const postingTabs = snap.filter((t) => /\/jobs\/view\//.test(t.url));
      maxSearchTabs = Math.max(maxSearchTabs, searchTabs.length);
      maxPostingTabs = Math.max(maxPostingTabs, postingTabs.length);
      if (searchTabs.some((t) => /[?&]start=(?!0(&|$))\d+/.test(t.url))) sawPagedSearch = true;
      if (!searchTabId && searchTabs.length) searchTabId = searchTabs[0].id;

      runs = await evalIn(swConn, `(async () => (await chrome.storage.local.get(['tabRuns'])).tabRuns || [])()`).catch(() => []);
      /* Both postings have a run row: the queue is through. Give the tab that
       * was just closed a moment to disappear before the snapshot. */
      const done = runs.filter((r) => /\/jobs\/view\//.test(String(r.url || ''))).length >= 2;
      if (done) { await sleep(2500); break; }
      await sleep(400);
    }
    await sleep(1000);

    /* ---------------- 3. exactly one page, page 1, with the filters ------ */
    console.log('\n━━━ 3. Exactly ONE search page, on page 1, with the filters ━━━');
    const endTabs = await evalIn(swConn, `(async () => (await chrome.tabs.query({})).map((t) => ({ id: t.id, url: t.url || '', title: t.title || '' })))()`);
    const searchTabs = endTabs.filter((t) => /\/jobs\/search/.test(t.url));
    check('exactly one search page is open at the end', searchTabs.length === 1, searchTabs.map((t) => t.url));
    check('no second search page was ever opened', maxSearchTabs <= 1, { maxSearchTabs });
    check('the run never landed on a deeper page of results', sawPagedSearch === false);
    const searchUrl = searchTabs[0] ? searchTabs[0].url : '';
    let params = null;
    try { params = new URL(searchUrl).searchParams; } catch (_) {}
    check('the page is LinkedIn Jobs search', /\/jobs\/search(-results)?\//.test(searchUrl), searchUrl);
    check('it is page 1 (no start= offset)', !params || !params.has('start'), searchUrl);
    check('keywords came from the settings', !!params && params.get('keywords') === SEARCH_CFG.keywords, searchUrl);
    check('Past 24 hours is applied (f_TPR=r86400)', !!params && params.get('f_TPR') === 'r86400', searchUrl);
    check('the 4 experience levels are applied (f_E=3,4,5,6)', !!params && params.get('f_E') === '3,4,5,6', searchUrl);
    check('Easy Apply is applied (f_AL)', !!params && params.get('f_AL') === 'true', searchUrl);
    check('Under 10 applicants is applied (f_EA)', !!params && params.get('f_EA') === 'true', searchUrl);
    check('In my network is applied (f_JIYN)', !!params && params.get('f_JIYN') === 'true', searchUrl);

    /* ---------------- 4. the search page actually rendered ---------------- */
    console.log('\n━━━ 4. That page really is a working search ━━━');
    const searchTarget = await waitForTarget((t) => t.type === 'page' && /\/jobs\/search/.test(String(t.url || '')), 15000);
    const searchPage = await cdpConnect(searchTarget.webSocketDebuggerUrl);
    await searchPage.send('Runtime.enable');
    let cards = 0;
    for (let i = 0; i < 20 && cards !== 6; i++) {
      await sleep(250);
      cards = await evalIn(searchPage.conn || searchPage, `document.querySelectorAll('.job-card-container').length`).catch(() => 0);
    }
    const searchInfo = await evalIn(searchPage, `({ title: document.title, url: location.href, text: document.body.innerText.slice(0, 120) })`).catch(() => ({}));
    check('the search page loaded and rendered its postings', cards === 6, { cards, searchInfo });

    /* ---------------- 5. job by job ---------------- */
    console.log('\n━━━ 5. Jobs are worked one at a time, then closed ━━━');
    check('never more than one posting tab open at a time', maxPostingTabs === 1, { maxPostingTabs });
    const postingRuns = runs.filter((r) => /\/jobs\/view\//.test(String(r.url || ''))).map((r) => String(r.url));
    check('the Easy Apply posting was worked', postingRuns.some((u) => u.includes('/jobs/view/' + EASY_ID)), postingRuns);
    check('the external Apply posting was worked', postingRuns.some((u) => u.includes('/jobs/view/' + EXTERNAL_ID)), postingRuns);
    const leftOver = endTabs.filter((t) => /\/jobs\/view\//.test(t.url));
    check('every posting tab was closed again', leftOver.length === 0, leftOver.map((t) => t.url));
    const submitted = runs.filter((r) => /submitted/i.test(String(r.stopReason || '')));
    check('both applications were submitted', submitted.length >= 2, runs.map((r) => r.stopReason));
    if (process.env.E2E_DEBUG || failures) {
      console.log('    tab sequence:', JSON.stringify(transitions));
      console.log('    runs:', JSON.stringify(runs.map((r) => ({ url: r.url, phase: r.phase, ok: r.ok, stop: r.stopReason, awaiting: r.awaitingUser }))).slice(0, 3000));
      const dbgErrors = await evalIn(swConn, `(async () => (await chrome.storage.local.get(['errors'])).errors || [])()`).catch(() => []);
      console.log('    errors:', JSON.stringify(dbgErrors.map((e) => ({ stage: e.stage, msg: e.message }))).slice(0, 1500));
    }

    /* ---------------- 6. the popup explains it ---------------- */
    console.log('\n━━━ 6. The popup reports the one-page run ━━━');
    const report = await evalIn(popup.conn, `(() => ({
      status: (document.getElementById('tabs-status') || {}).textContent || '',
      groups: [...document.querySelectorAll('#run-results .run-group')].map((el) => el.textContent),
      rows: [...document.querySelectorAll('#run-results .tab-item')].map((el) => el.textContent),
    }))()`);
    if (process.env.E2E_DEBUG) console.log('    debug:', JSON.stringify(report).slice(0, 2000));
    check('the status line names the search page', /search page/i.test(report.status), report.status);
    check('it reports postings worked one at a time', /one at a time/i.test(report.status), report.status);
    check('the detail lists what matched the CV', report.groups.some((g) => /Matched to your CV/.test(g)), report.groups);

    /* ---------------- 7. the user's own filtered search is adopted --------- */
    console.log("\n━━━ 7. The user's own filtered search is used as-is ━━━");
    /* Close the page the run opened, then open the search the way a user would:
     * their own keywords plus a chip the extension cannot build (f_I industry
     * ids), sitting on page 2. */
    await evalIn(swConn, `(async () => {
      const tabs = await chrome.tabs.query({});
      for (const t of tabs) if (/\\/jobs\\/search/.test(String(t.url || ''))) await chrome.tabs.remove(t.id);
      return true;
    })()`);
    await sleep(600);
    const ownSearchUrl = 'https://www.linkedin.com/jobs/search/?keywords=my+own+search&f_I=4%2C96&f_TPR=r604800&start=25&currentJobId=4111222233';
    await openPage(ownSearchUrl);
    await sleep(1200);
    const ownTabId = await evalIn(swConn, `(async () => {
      const tabs = await chrome.tabs.query({});
      const t = tabs.find((x) => /my\\+own\\+search/.test(String(x.url || '')));
      return t ? t.id : null;
    })()`);
    check('the user\'s own search tab is open on page 2', ownTabId != null, ownTabId);
    await evalIn(popup.conn, `(() => { document.getElementById('btn-start-auto').click(); return true; })()`);

    /*
     * The contract (pinned by test/one-page-run.test.js): a deeper page of the
     * user's own filtered search is re-opened on page 1 in a NEW background tab,
     * carrying that page's own keywords and chips. The tab the user is looking
     * at is never reloaded or navigated — it used to be, and that was the "it
     * refreshes my page for no reason" report. This section asserted the old
     * navigation, so it was checking behaviour the code deliberately dropped.
     */
    let adoptedUrl = '';
    let adoptedTabId = null;
    let ownUrlAfter = '';
    let adoptedRunResult = null;
    const t2 = Date.now();
    while (Date.now() - t2 < 120000) {
      const tabs = await evalIn(swConn, `(async () => (await chrome.tabs.query({})).map((t) => ({ id: t.id, url: t.url || '' })))()`).catch(() => []);
      const own = tabs.find((t) => t.id === ownTabId);
      ownUrlAfter = own ? own.url : '';
      const pageOne = tabs.find((t) => t.id !== ownTabId
        && /\/jobs\/search/.test(t.url) && /my\+own\+search/.test(t.url) && !/[?&]start=/.test(t.url));
      if (pageOne) { adoptedUrl = pageOne.url; adoptedTabId = pageOne.id; break; }
      await sleep(400);
    }
    const adoptedParams = adoptedUrl ? new URL(adoptedUrl).searchParams : null;
    check('the user\'s own tab was NOT navigated (still on page 2)', /[?&]start=25/.test(ownUrlAfter), ownUrlAfter);
    check('a background tab was opened on page 1 of their own search', adoptedUrl !== '', adoptedUrl);
    const searchPages = await evalIn(swConn, `(async () => (await chrome.tabs.query({})).filter((t) => /\\/jobs\\/search/.test(String(t.url || ''))).length)()`);
    check('exactly two search pages: theirs and the page-1 copy', searchPages === 2, searchPages);
    check('it kept the user\'s own keywords', !!adoptedParams && adoptedParams.get('keywords') === 'my own search', adoptedUrl);
    check('it kept the industry ids the settings cannot express (f_I=4,96)', !!adoptedParams && adoptedParams.get('f_I') === '4,96', adoptedUrl);
    check('it kept their own date window (f_TPR=r604800)', !!adoptedParams && adoptedParams.get('f_TPR') === 'r604800', adoptedUrl);
    check('and reset that copy to page 1', !!adoptedParams && !adoptedParams.has('start') && !adoptedParams.has('currentJobId'), adoptedUrl);
    /* Everything on that list was already applied to in steps 3-5. */
    for (let i = 0; i < 40; i++) {
      const st = await evalIn(popup.conn, `(() => ({ status: (document.getElementById('tabs-status') || {}).textContent || '', busy: document.getElementById('btn-start-auto').disabled }))()`).catch(() => ({ busy: true }));
      if (!st.busy && /search page/.test(st.status || '')) { adoptedRunResult = st.status; break; }
      await sleep(500);
    }
    check('the popup says it used the user\'s open search',
      /using your open search page|put back on page 1|search page opened at page 1/i.test(adoptedRunResult || ''), adoptedRunResult);
    const afterAdopt = await evalIn(swConn, `(async () => (await chrome.tabs.query({})).map((t) => t.url || ''))()`);
    check('nothing was re-applied to', !afterAdopt.some((u) => /\/jobs\/view\//.test(u)), afterAdopt.filter((u) => /jobs\/view/.test(u)));
    /* ---------------- 8. a second press reuses that page, skips the sent ones */
    console.log('\n━━━ 8. A second press reuses the page and skips what was already sent ━━━');
    await evalIn(swConn, `(async () => { await chrome.storage.local.set({ tabRuns: [] }); return true; })()`);
    await evalIn(popup.conn, `(() => { document.getElementById('btn-start-auto').click(); return true; })()`);
    let secondStatus = '';
    const t1 = Date.now();
    while (Date.now() - t1 < 90000) {
      const st = await evalIn(popup.conn, `(() => ({ status: (document.getElementById('tabs-status') || {}).textContent || '', busy: document.getElementById('btn-start-auto').disabled }))()`).catch(() => ({ busy: true }));
      if (!st.busy && /Ran on|Nothing ran/.test(st.status || '')) { secondStatus = st.status; break; }
      await sleep(500);
    }
    await sleep(1500);
    const finalTabs = await evalIn(swConn, `(async () => (await chrome.tabs.query({})).map((t) => ({ id: t.id, url: t.url || '' })))()`);
    const finalSearch = finalTabs.filter((t) => /\/jobs\/search/.test(t.url));
    const pageOneTabs = finalSearch.filter((t) => !/[?&]start=/.test(t.url));
    check('the second run opened no third search page', finalSearch.length === 2, finalSearch.map((t) => t.url));
    check('it worked the page-1 copy again, never the user\'s page 2',
      pageOneTabs.length === 1 && pageOneTabs[0].id === adoptedTabId,
      { adopted: adoptedTabId, pageOne: pageOneTabs.map((t) => t.id) });
    check('the user\'s own tab is still untouched on page 2',
      finalTabs.some((t) => t.id === ownTabId && /[?&]start=25/.test(t.url)), finalTabs.filter((t) => t.id === ownTabId));
    check('it reports the run finished with nothing re-sent', /Ran on 0 tab\(s\)|Nothing ran/.test(secondStatus), secondStatus);
    const secondRuns = await evalIn(swConn, `(async () => (await chrome.storage.local.get(['tabRuns'])).tabRuns || [])()`);
    check('it did not re-apply to postings already in the tracker',
      !secondRuns.some((r) => /\/jobs\/view\//.test(String(r.url || ''))), secondRuns.map((r) => r.url));

    /* ---------------- 9. the console's own button path ------------------- */
    console.log('\n━━━ 9. The desktop console queues the same run (bridge) ━━━');
    /* The console's bridge is 127.0.0.1:8787. A console that is already running
     * owns that port — in that case the worker's own entry point (exactly what
     * the bridge calls) is invoked directly, and the suite says so. */
    let bridge = null;
    try {
      bridge = await startConsoleBridge();
    } catch (_) {
      bridge = null;
    }
    let qr = {};
    let poll = null;
    if (bridge) {
      bridge.state.command = { id: 'e2e-cmd-1', type: 'autopilot.start-run', payload: { mode: 'full', userInitiated: true } };
      poll = await evalIn(swConn, `(async () => {
        if (typeof bridgePollCommands !== 'function') return { ok: false, error: 'bridgePollCommands is not reachable' };
        return await bridgePollCommands(true);
      })()`).catch((e) => ({ ok: false, error: String((e && e.message) || e) }));
      for (let i = 0; i < 40 && !bridge.state.results.length; i++) await sleep(250);
      qr = (bridge.state.results[0] || {}).result || {};
      check('the console command was picked up and run', poll && poll.ran === true, poll);
      check('the result reached the console', bridge.state.results.length === 1 && qr.ok === true, bridge.state.results);
    } else {
      console.log('    (port 8787 belongs to a running console — calling the worker entry point the bridge calls)');
      qr = await evalIn(swConn, `(async () => await startAutoApplying({ mode: 'full', userInitiated: true }))()`);
      check('the console run reached the worker', !!qr && qr.ok === true, qr && qr.error);
    }
    if (process.env.E2E_DEBUG) console.log('    console run:', JSON.stringify({ poll, qr }).slice(0, 2500));
    check('it reports the extension build it came from', qr.build === manifestVersion, { build: qr.build, manifestVersion });
    /* The old all-tabs flow is exactly what the screenshot of the console's
     * report showed: SKIPPED rows for Google/Gemini/Bayt tabs and a tab per
     * open job page. The one-page run returns postings only, and no skips. */
    check('it worked only the postings, not every open tab',
      (qr.results || []).every((x) => /\/jobs\/view\//.test(String(x.url || ''))),
      (qr.results || []).map((x) => x.url));
    check('no "not recognized as a job page" rows', (qr.skipped || []).length === 0, qr.skipped);
    /* By this point both postings were applied to, so a correct run has nothing
     * left — and says so instead of silently "ran on 0 tabs". */
    check('when nothing is left it gives a reason', (qr.results || []).length > 0 || !!qr.reason, qr.reason);
    check('it reused the search page instead of opening another', !!qr.searchTab && qr.searchTab.created === false, qr.searchTab);
    if (bridge) bridge.server.close();

    /* ---------------- 10. Settings shows the search it will open --------- */
    console.log('\n━━━ 10. Settings → Autopilot describes the page it opens ━━━');
    const options = await openPage(`chrome-extension://${extId}/options/options.html`);
    await sleep(1800);
    const opts = await evalIn(options.conn, `(() => ({
      keywords: (document.getElementById('ap-search-keywords') || {}).value || '',
      posted: (document.getElementById('ap-search-posted') || {}).value || '',
      exp: (document.getElementById('ap-search-exp') || {}).value || '',
      network: !!(document.getElementById('ap-search-network') || {}).checked,
      page: !!(document.getElementById('ap-search-page') || {}).checked,
      preview: (document.getElementById('ap-search-url') || {}).textContent || '',
    }))()`);
    check('the fields show the saved search', opts.keywords === SEARCH_CFG.keywords && opts.posted === 'day'
      && opts.exp === '3,4,5,6' && opts.network === true && opts.page === true, opts);
    check('the preview is the page-1 URL it will open',
      /keywords=director%20or%20executive/.test(opts.preview)
      && /f_TPR=r86400/.test(opts.preview)
      && /f_E=3(%2C|,)4(%2C|,)5(%2C|,)6/.test(opts.preview)
      && !/start=/.test(opts.preview), opts.preview);
    options.conn.close();

    searchPage.close();
    popup.conn.close();

    console.log('\n════════════════════════════════════════════════════════════');
    console.log(`  Results: ${passed} passed, ${failures} failed`);
    if (failures) {
      console.error('\n❌  ONE-PAGE RUN E2E FAILED');
      process.exitCode = 1;
    } else {
      console.log('\n✅  ALL ONE-PAGE RUN E2E CHECKS PASSED');
    }
  } catch (err) {
    console.error('\n💥  Runner error:', err && err.stack ? err.stack : err);
    process.exitCode = 1;
  } finally {
    if (swConn) swConn.close();
    if (browserConn) browserConn.close();
    try { chrome.kill(); } catch (_) {}
    try { siteServer.close(); siteServer.closeAllConnections && siteServer.closeAllConnections(); } catch (_) {}
    try { atsServer.close(); atsServer.closeAllConnections && atsServer.closeAllConnections(); } catch (_) {}
    setTimeout(() => process.exit(process.exitCode || 0), 400);
  }
}

main();

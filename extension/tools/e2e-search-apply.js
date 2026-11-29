#!/usr/bin/env node
/*
 * CV-matched job search, end-to-end — real Chrome, real extension, real tabs.
 *
 *   node tools/e2e-search-apply.js
 *
 * Verifies the flow the popup's "⚡ Apply to matching jobs" drives
 * (`autopilot.search-run`), which no unit test can reach because it is about
 * the browser: reading a results page, opening tabs, clicking Apply in two
 * different shapes, and following an external apply into the employer's tab.
 *
 *   1. a LinkedIn-shaped results page with 6 postings is open
 *   2. Preview reads it and matches exactly 2 against the seeded CV
 *      (B2B Sales Manager, Operations Manager) and explains every skip
 *   3. Apply opens ONLY those 2 postings as their own tabs
 *   4. the Easy Apply posting: modal filled → Next → Review → Submit → confirmed
 *   5. the normal posting: Apply opens the employer tab, which is followed,
 *      filled and submitted there
 *   6. both applications are in the tracker; no queue errors were filed
 *
 * LinkedIn is served locally through --host-resolver-rules, so the extension
 * sees a real https-less www.linkedin.com origin and its own board adapter.
 *
 * Exits non-zero on any failure.
 */
'use strict';

const { spawn } = require('child_process');
const fs = require('fs');
const os = require('os');
const path = require('path');
const http = require('http');
const https = require('https');
const { execFileSync } = require('child_process');

const ROOT = path.join(__dirname, '..');
const SITE_PORT = 8754; // https — LinkedIn is HSTS-preloaded, so http:// is upgraded
const ATS_PORT = 8755;  // plain http — the employer site
const CDP_PORT = 9424;
const CHROME = process.env.CHROME_PATH || 'C:/Program Files/Google/Chrome/Application/chrome.exe';
const FIXTURES = 'demo/fixtures/search';
const SEARCH_URL = 'https://www.linkedin.com/jobs/search/?keywords=operations';
const EASY_URL = 'https://www.linkedin.com/jobs/view/4123456789/';
const EXTERNAL_URL = 'https://www.linkedin.com/jobs/view/4111222233/';
const ATS_URL = `http://127.0.0.1:${ATS_PORT}/ats/apply?job=4111222233`;
const SKIPPED_IDS = ['4111000001', '4111000002', '4111000003', '4111000004'];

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
    if (/^\/jobs\/search\/?$/.test(pathname)) return serveFile(res, `${FIXTURES}/linkedin-results.html`);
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
      const listeners = new Map();
      ws.onmessage = (ev) => {
        let msg = null;
        try { msg = JSON.parse(ev.data); } catch (_) { return; }
        if (msg.id && pending.has(msg.id)) {
          const p = pending.get(msg.id);
          pending.delete(msg.id);
          if (msg.error) p.reject(new Error(msg.error.message || JSON.stringify(msg.error)));
          else p.resolve(msg.result);
          return;
        }
        const fns = listeners.get(msg.method) || [];
        for (const fn of fns) fn(msg.params || {});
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

/* Deterministic + offline: no delays, no LLM, no vision. `full` is what the
 * popup's "Submit matched applications" checkbox selects. */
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
  search: {
    enabled: true,
    /* This suite drives the results page it opened itself (and asserts the
     * posting tabs), so it pins the older flow instead of the one-page search. */
    openSearchPage: false,
    autoSubmit: true,
    minScore: 50,
    maxJobsPerRun: 4,
    families: [],
    extraKeywords: [],
    excludeKeywords: ['intern', 'internship', 'trainee', 'apprentice', 'unpaid', 'volunteer'],
  },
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

async function main() {
  console.log('\n🧪  CV-matched search → apply, end-to-end\n');

  if (!fs.existsSync(CHROME)) {
    console.error(`Chrome not found at ${CHROME}. Set CHROME_PATH to run this suite.`);
    process.exit(1);
  }

  console.log('Building extension…');
  const { buildOnce, OUT } = require(path.join(ROOT, 'scripts', 'build.js'));
  buildOnce();

  const tls = makeCert();
  if (!tls.ok) {
    console.error(`\n⚠  Could not create the fixture certificate (${tls.error}).\n   openssl is required for this suite: it serves https://www.linkedin.com locally.`);
    process.exit(2);
  }
  const siteServer = await startSiteServer(tls);
  const atsServer = await startAtsServer();
  console.log(`LinkedIn fixture on https://www.linkedin.com:${SITE_PORT} · employer ATS on :${ATS_PORT}`);

  const userData = fs.mkdtempSync(path.join(os.tmpdir(), 'jaf-search-'));
  const chrome = spawn(CHROME, [
    '--headless=new', '--disable-gpu', '--no-first-run', '--no-default-browser-check',
    '--disable-popup-blocking',
    /* The fixture's certificate is self-signed — test profile only. */
    '--ignore-certificate-errors',
    /* Required for the CDP Extensions.loadUnpacked call on branded Chrome. */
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

    /* ---------------- 1. the results page is open ---------------- */
    console.log('\n━━━ 1. A LinkedIn results page with 6 postings ━━━');
    const search = await openPage(SEARCH_URL);
    let cardCount = 0;
    for (let i = 0; i < 40 && cardCount !== 6; i++) {
      await sleep(250);
      cardCount = await evalIn(search.conn, `document.querySelectorAll('.job-card-container').length`).catch(() => 0);
    }
    const pageInfo = await evalIn(search.conn, `({ title: document.title, url: location.href, text: document.body.innerText.slice(0, 160) })`).catch(() => ({}));
    check('the fixture rendered its 6 postings', cardCount === 6, { cardCount, pageInfo });
    const linkedInTabId = await evalIn(swConn, `(async () => {
      const tabs = await chrome.tabs.query({});
      const t = tabs.find((x) => String(x.url || '').includes('www.linkedin.com/jobs/search/'));
      return t ? t.id : null;
    })()`);
    check('the background can see that tab', linkedInTabId != null, linkedInTabId);

    /* ---------------- 2. Preview in the real popup ---------------- */
    console.log('\n━━━ 2. Preview matches in the real popup ━━━');
    const popupUrl = `chrome-extension://${extId}/popup/popup.html`;
    popup = await openPage(popupUrl);
    await sleep(1200);

    /*
     * The popup normally reads the ACTIVE tab with chrome.tabs.query. A popup
     * opened as a CDP tab is itself the active tab, so point it at the LinkedIn
     * tab the way it would be pointed in real use, and run its own init.
     */
    await evalIn(popup.conn, `(async () => {
      tabId = ${Number(linkedInTabId)};
      tabUrl = ${JSON.stringify(SEARCH_URL)};
      await initSearchBlock();
      return true;
    })()`);
    const wired = await evalIn(popup.conn, `(() => ({
      visible: !document.getElementById('search-block').hidden,
      status: document.getElementById('search-status').textContent,
      submit: document.getElementById('search-submit').checked,
    }))()`);
    check('the popup shows the job-search block', wired.visible === true, wired);
    check('it says the page is a results list', /results page/.test(wired.status), wired.status);
    check('Submit is on by default (settings)', wired.submit === true, wired.submit);

    await evalIn(popup.conn, `(() => { document.getElementById('btn-preview-matches').click(); return true; })()`);
    let preview = null;
    for (let i = 0; i < 40 && !preview; i++) {
      await sleep(500);
      const rows = await evalIn(popup.conn, `(() => ({
        groups: [...document.querySelectorAll('#match-results .run-group')].map((el) => el.textContent),
        rows: [...document.querySelectorAll('#match-results .tab-item')].map((el) => el.textContent),
        status: document.getElementById('search-status').textContent,
      }))()`);
      if (rows.groups.some((g) => /Matched/.test(g))) preview = rows;
    }
    check('preview rendered a matched group', !!(preview && preview.groups.some((g) => /Matched/.test(g))), preview);
    const previewText = preview ? preview.rows.join(' | ') : '';
    check('it matched the B2B sales posting', /B2B Sales Manager/.test(previewText), previewText);
    check('it matched the operations posting', /Operations Manager/.test(previewText), previewText);
    check('it skipped the automotive service role', /Automotive Service Manager/.test(previewText), previewText);
    check('it skipped the intern posting', /Operations Intern/.test(previewText), previewText);
    check('the 6 postings were read', /6 posting\(s\) read/.test(preview ? preview.status : ''), preview && preview.status);
    /* The plan carries counts of what the page held, so a page whose list the
     * parser cannot read says so instead of reporting a bare "0 postings". */
    /* Asked from the popup, the way the real button asks (the worker does not
     * deliver a message it sends to itself). */
    const plan = await evalIn(popup.conn, `(async () => {
      const r = await extApi.runtime.sendMessage({ type: 'search.preview', payload: { tabId: ${Number(linkedInTabId)} } });
      return { cards: (r && r.cards) || 0, probe: (r && r.tabs && r.tabs[0] && r.tabs[0].probe) || null, errors: (r && r.errors) || [] };
    })()`);
    check('the preview reports what the page held (selector probe)',
      !!(plan && plan.probe && plan.probe.jobLinks >= 6 && plan.probe.cardContainers >= 6), plan);
    check('a readable results page files no page errors', !!(plan && plan.errors.length === 0), plan && plan.errors);

    const beforeRuns = await evalIn(swConn, `(async () => (await chrome.storage.local.get(['tabRuns'])).tabRuns || [])()`);
    check('preview applies to nothing', beforeRuns.length === 0, beforeRuns.length);

    /*
     * A results page is a queue, never a form. The rail is full of real controls
     * (Easy Apply, Past week, Full-time, sort order, keyword box) and an on-load
     * fill used to change them — which silently replaces the search the user
     * picked. The extension's own fill/answer actions must refuse here and the
     * page must be left exactly as it was.
     */
    console.log("\n━━━ 2a. The results page and its sort/filters are never touched ━━━");
    const fillOnResults = await evalIn(swConn, `(async () => {
      const [r] = await chrome.scripting.executeScript({
        target: { tabId: ${Number(linkedInTabId)} },
        world: 'ISOLATED',
        func: async () => {
          const A = globalThis.JafActions;
          if (!A) return { missing: true };
          const filled = await A.fillAll(true);
          const answered = (await A.answerQuestions()) || {};
          const learned = await A.learnAll();
          return {
            filled: Number(filled) || 0,
            answered: Number(answered.filled) || 0,
            answerError: String(answered.error || ''),
            learned: Number(learned) || 0,
          };
        },
      });
      return r && r.result;
    })()`);
    const railState = await evalIn(search.conn, `({
      clicks: window.__filterClicks || 0,
      checked: Array.prototype.map.call(document.querySelectorAll('.filters input[type="checkbox"]'), (el) => el.checked),
      sort: (document.getElementById('sort-by') || {}).value || '',
      keywords: (document.getElementById('f_keywords') || {}).value || '',
    })`);
    check('a fill on a results page fills nothing', !!fillOnResults && fillOnResults.filled === 0, fillOnResults);
    check('the AI pass refuses a results page', !!fillOnResults && /results list|blocked/i.test(fillOnResults.answerError), fillOnResults);
    check('learning is refused on a results page', !!fillOnResults && fillOnResults.learned === 0, fillOnResults);
    check('no filter or sort control was touched', railState.clicks === 0, railState);
    check('the filter chips are still as the user left them',
      railState.checked.every((c) => c === false) && railState.sort === 'R' && railState.keywords === '',
      railState);

    /* ---------------- 2b. Every posting registered + a pick ---------------- */
    console.log('\n━━━ 2b. Registered jobs and the user\'s pick ━━━');
    const stored = await evalIn(swConn, `(async () => (await chrome.storage.local.get(['jobs'])).jobs || [])()`);
    check('every posting on the page was registered', stored.length === 6, stored.map((j) => j.title));
    check('each row carries a score and the reason for it',
      stored.every((j) => Number.isFinite(Number(j.score)) && !!j.reason), stored[0]);
    check('the two CV matches are marked matched',
      stored.filter((j) => j.status === 'matched').length === 2, stored.map((j) => j.status));

    const jobsUi = await evalIn(popup.conn, `(async () => {
      await loadJobs();
      const rows = [...document.querySelectorAll('#jobs-results .tab-item')].map((el) => el.textContent);
      const target = (jobRows || []).find((j) => /B2B Sales Manager/.test(j.title || ''));
      if (target) await decideJob(target.id, 'prefer');
      return {
        rows,
        count: document.getElementById('jobs-count').textContent,
        picked: (jobRows || []).filter((j) => j.decision === 'prefer').map((j) => j.title),
      };
    })()`);
    check('the popup lists all 6 registered postings', jobsUi.rows.length === 6, jobsUi.rows.length);
    check('the list shows the CV score', jobsUi.rows.some((r) => /\/100/.test(r)), jobsUi.rows.slice(0, 2));
    check('marking a posting as a pick persists on its row',
      jobsUi.picked.length === 1 && /B2B Sales Manager/.test(jobsUi.picked[0]), jobsUi.picked);

    /* ------------- 2c. Advanced apply reads the open tabs ------------- */
    console.log('\n━━━ 2c. Advanced apply reads the open tabs ━━━');
    /* The popup has three tabs now (Page · Apply · Progress); Advanced lives
     * inside Apply, so open that one. */
    await evalIn(popup.conn, `(() => {
      document.querySelector('.view-btn[data-view="apply"]').click();
      document.getElementById('btn-adv-scan').click();
      return true;
    })()`);
    let adv = null;
    for (let i = 0; i < 40 && !adv; i++) {
      await sleep(500);
      const snapshot = await evalIn(popup.conn, `(() => {
        const rows = [...document.querySelectorAll('#adv-tabs .adv-row')];
        return {
          rows: rows.map((r) => r.textContent),
          boxes: rows.map((r) => { const cb = r.querySelector('input'); return cb ? { id: Number(cb.dataset.tabId), disabled: cb.disabled, checked: cb.checked } : null; }),
          status: document.getElementById('adv-status').textContent,
          runLabel: document.getElementById('btn-adv-run').textContent,
        };
      })()`);
      if (snapshot.rows.length) adv = snapshot;
    }
    check('the Advanced block lists the open tabs', !!(adv && adv.rows.length >= 1), adv && adv.rows.length);
    const searchBox = adv && (adv.boxes || []).find((b) => b && b.id === Number(linkedInTabId));
    check('the results page is listed but cannot be driven from here',
      !!(searchBox && searchBox.disabled === true), searchBox);
    check('it says what to use for a results page instead',
      !!(adv && adv.rows.some((r) => /Register this page/.test(r))), adv && adv.rows);
    check('the run button names the selection', !!(adv && /Apply on/.test(adv.runLabel)), adv && adv.runLabel);

    /* ---------------- 3. Apply to matching jobs ---------------- */
    console.log('\n━━━ 3. Apply to matching jobs — only the CV matches are opened ━━━');
    await evalIn(popup.conn, `(() => { document.getElementById('btn-apply-matches').click(); return true; })()`);

    let runs = [];
    const t0 = Date.now();
    while (Date.now() - t0 < 150000) {
      runs = await evalIn(swConn, `(async () => (await chrome.storage.local.get(['tabRuns'])).tabRuns || [])()`);
      const urls = runs.map((r) => String(r.url || ''));
      if (urls.includes(EASY_URL) && runs.some((r) => urls.some((u) => u.includes('/ats/apply')))) break;
      await sleep(1000);
    }

    if (process.env.E2E_DEBUG) {
      console.log('    runs:', JSON.stringify(runs.map((r) => ({ url: r.url, phase: r.phase, ok: r.ok, stop: r.stopReason, steps: (r.steps || []).slice(-10) }))).slice(0, 5000));
      const errorsNow = await evalIn(swConn, `(async () => (await chrome.storage.local.get(['errors'])).errors || [])()`);
      console.log('    errors:', JSON.stringify(errorsNow.map((e) => ({ stage: e.stage, msg: e.message }))).slice(0, 1200));
    }
    const tabUrls = await evalIn(swConn, `(async () => (await chrome.tabs.query({})).map((t) => t.url || ''))()`);
    check('the Easy Apply posting was opened', tabUrls.includes(EASY_URL), tabUrls);
    check('the external posting was opened', tabUrls.includes(EXTERNAL_URL), tabUrls);
    for (const id of SKIPPED_IDS) {
      const opened = tabUrls.some((u) => u.includes('/jobs/view/' + id));
      check(`posting ${id} was NOT opened`, !opened, tabUrls.filter((u) => u.includes(id)));
    }
    const viewTabs = tabUrls.filter((u) => u.includes('/jobs/view/'));
    check('exactly the 2 matches were opened', viewTabs.length === 2, viewTabs);

    /* ---------------- 4. Easy Apply modal was submitted ---------------- */
    console.log('\n━━━ 4. Easy Apply — modal filled, stepped, submitted ━━━');
    const easyTarget = await waitForTarget((t) => t.type === 'page' && t.url === EASY_URL, 15000);
    const easy = await cdpConnect(easyTarget.webSocketDebuggerUrl);
    await easy.send('Runtime.enable');
    const easyPage = await evalIn(easy, `({
      applyClicks: window.__applyClicks || 0,
      submits: window.__submits || 0,
      decoyClicks: window.__decoyClicks || 0,
      dismissed: window.__dismissed === true,
      email: (document.getElementById('email') || {}).value || '',
      city: (document.getElementById('city') || {}).value || '',
    })`);
    check('Easy Apply was clicked once', easyPage.applyClicks === 1, easyPage);
    check('the final Submit was clicked once', easyPage.submits === 1, easyPage);
    /* Save / Follow / Message / Show more / "Review your profile" / "Next page"
     * are all on the page and all match a naive text search — none of them is a
     * step in an application, so the run must have clicked zero of them. */
    check('no page furniture was clicked (Save/Follow/Show more/Next page)', easyPage.decoyClicks === 0, easyPage);
    check('the modal was filled from the profile', !!easyPage.email, easyPage);
    check('the confirmation dialog was dismissed', easyPage.dismissed === true, easyPage);

    const easyRun = runs.find((r) => String(r.url || '') === EASY_URL) || {};
    check('the easy-apply run reports a submission', /submitted/i.test(String(easyRun.stopReason || '')), easyRun);
    check('it filled at least one field', (easyRun.filled || 0) >= 1, { filled: easyRun.filled });

    /* ---------------- 5. external apply was followed ---------------- */
    console.log('\n━━━ 5. Normal Apply — the employer tab was followed and submitted ━━━');
    const atsTarget = await waitForTarget((t) => t.type === 'page' && String(t.url || '').startsWith(ATS_URL), 20000);
    const ats = await cdpConnect(atsTarget.webSocketDebuggerUrl);
    await ats.send('Runtime.enable');
    const atsPage = await evalIn(ats, `({
      submits: window.__submits || 0,
      filled: window.__filled || 0,
      steps: window.__steps || [],
      consent: window.__consent === true,
      done: document.getElementById('done').style.display !== 'none',
      summary: (document.getElementById('done-summary') || {}).textContent || '',
    })`);
    check('the employer form was submitted', atsPage.submits === 1, atsPage);
    check('the employer form was filled from the profile', atsPage.filled >= 4, atsPage);
    check('the employer site confirmed the application', atsPage.done === true, atsPage);
    /* It is a 3-step application: walking only the first step and clicking
     * something would leave steps short of "review", and the fixture refuses to
     * submit from a form step, so this proves the hurdles were actually cleared. */
    check('every step of the employer application was walked (contact → screening → review)',
      ['contact', 'screening', 'review'].every((s) => atsPage.steps.includes(s)), atsPage.steps);
    check('the screening questionnaire came before the review screen',
      atsPage.steps.indexOf('screening') < atsPage.steps.indexOf('review'), atsPage.steps);
    check('the optional privacy checkbox was never ticked by the engine',
      atsPage.consent === false, atsPage);
    check('the employer confirmation names the steps it went through',
      /contact → screening → review/.test(atsPage.summary), atsPage.summary);

    const atsRun = runs.find((r) => String(r.url || '').includes('/ats/apply')) || {};
    check('the employer tab has its own run row', !!atsRun.id, runs.map((r) => r.url));
    check('and it reports a submission', /submitted/i.test(String(atsRun.stopReason || '')), atsRun);

    /* ---------------- 6. both are in the tracker ---------------- */
    console.log('\n━━━ 6. Both applications are in the tracker ━━━');
    const tracker = await evalIn(swConn, `(async () => (await chrome.storage.local.get(['tracker'])).tracker || [])()`);
    const titles = tracker.map((t) => String(t.title || t.role || ''));
    check('the B2B sales application was recorded', titles.some((t) => /B2B Sales Manager/.test(t)), titles);
    check('the operations application was recorded', titles.some((t) => /Operations Manager/.test(t)), titles);
    check('exactly two applications were recorded', tracker.length === 2, titles);

    const errors = await evalIn(swConn, `(async () => (await chrome.storage.local.get(['errors'])).errors || [])()`);
    const queueErrors = errors.filter((e) => e.stage === 'queue');
    check('no queue error was filed', queueErrors.length === 0, queueErrors.map((e) => e.message));
    check('no "no Apply control" error was filed',
      !errors.some((e) => /no Apply control/i.test(e.message || '')),
      errors.map((e) => e.message));

    /* ---------------- 7. what the popup told the user ---------------- */
    console.log('\n━━━ 7. The popup reports the outcome ━━━');
    const report = await evalIn(popup.conn, `(() => ({
      status: (document.getElementById('tabs-status') || {}).textContent || '',
      searchStatus: (document.getElementById('search-status') || {}).textContent || '',
      groups: [...document.querySelectorAll('#run-results .run-group')].map((el) => el.textContent),
      rows: [...document.querySelectorAll('#run-results .tab-item')].map((el) => el.textContent),
    }))()`);
    if (process.env.E2E_DEBUG) console.log('    debug:', JSON.stringify(report).slice(0, 2000));
    check('the search status reports the matches', /match your CV/.test(report.searchStatus), report.searchStatus);
    check('the run detail lists a CV-match group', report.groups.some((g) => /Matched to your CV/.test(g)), report.groups);
    check('the run detail lists the CV skips', report.groups.some((g) => /Skipped by CV/.test(g)), report.groups);
    check('the run rows mention a score', /\d+\/100/.test(report.rows.join(' ')), report.rows.join(' ').slice(0, 400));

    easy.close();
    ats.close();
    search.conn.close();

    console.log('\n════════════════════════════════════════════════════════════');
    console.log(`  Results: ${passed} passed, ${failures} failed`);
    if (failures) {
      console.error('\n❌  SEARCH-APPLY E2E FAILED');
      process.exitCode = 1;
    } else {
      console.log('\n✅  ALL SEARCH-APPLY E2E CHECKS PASSED');
    }
  } catch (err) {
    console.error('\n💥  Runner error:', err && err.stack ? err.stack : err);
    process.exitCode = 1;
  } finally {
    if (popup) popup.conn.close();
    if (swConn) swConn.close();
    if (browserConn) browserConn.close();
    try { chrome.kill(); } catch (_) {}
    try { siteServer.close(); siteServer.closeAllConnections && siteServer.closeAllConnections(); } catch (_) {}
    try { atsServer.close(); atsServer.closeAllConnections && atsServer.closeAllConnections(); } catch (_) {}
    setTimeout(() => process.exit(process.exitCode || 0), 400);
  }
}

main();

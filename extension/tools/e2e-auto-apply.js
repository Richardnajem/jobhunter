#!/usr/bin/env node
/*
 * One-click auto-applying end-to-end — real Chrome, real extension, real tabs.
 *
 *   node tools/e2e-auto-apply.js
 *
 * Verifies the pipeline behind the popup's "⚡ Start auto-applying"
 * (`autopilot.start-run`), which no unit test can reach because it is entirely
 * about the browser: tabs created, pages loaded, a queue run in order.
 *
 *   1. one press reads every open tab and records the job page it finds
 *   2. it OPENS a saved job page that is not currently open (background tab)
 *   3. it then runs the autopilot over both pages, one at a time
 *   4. the submit gate holds: fill-and-step parks before Submit (submits === 0)
 *   5. the real popup button does all of this, and says what it did
 *
 * Exits non-zero on any failure.
 */
'use strict';

const { spawn } = require('child_process');
const fs = require('fs');
const os = require('os');
const path = require('path');
const http = require('http');

const ROOT = path.join(__dirname, '..');
const SITE_PORT = 8753;
const CDP_PORT = 9423;
const CHROME = process.env.CHROME_PATH || 'C:/Program Files/Google/Chrome/Application/chrome.exe';
const FIXTURES = 'demo/fixtures/apply';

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

/* ------------------------- tiny static file server ------------------------- */

function startSiteServer() {
  const types = { '.html': 'text/html', '.js': 'text/javascript', '.css': 'text/css', '.json': 'application/json' };
  const server = http.createServer((req, res) => {
    const rel = decodeURIComponent(String(req.url || '/').split('?')[0]).replace(/^\/+/, '');
    const file = path.join(ROOT, rel);
    if (!file.startsWith(ROOT) || !fs.existsSync(file) || fs.statSync(file).isDirectory()) {
      res.writeHead(404);
      res.end('not found');
      return;
    }
    res.writeHead(200, { 'Content-Type': types[path.extname(file)] || 'application/octet-stream' });
    res.end(fs.readFileSync(file));
  });
  return new Promise((resolve) => server.listen(SITE_PORT, '127.0.0.1', () => resolve(server)));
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
        on(event, fn) {
          if (!listeners.has(event)) listeners.set(event, []);
          listeners.get(event).push(fn);
        },
        close() { try { ws.close(); } catch (_) {} },
      });
    };
    ws.onerror = (e) => { clearTimeout(bail); reject(new Error('CDP socket error')); };
  });
}

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

/* A stand-in for the Electron console's bridge, so the extension half of the
 * console → browser channel can be exercised without booting Electron. */
function startFakeBridge() {
  return new Promise((resolve) => {
    const state = { commands: [], results: [] };
    const server = http.createServer((req, res) => {
      const send = (code, body) => {
        res.writeHead(code, {
          'Content-Type': 'application/json',
          'Access-Control-Allow-Origin': '*',
          'Access-Control-Allow-Headers': 'Content-Type',
          'Access-Control-Allow-Methods': 'GET,POST,OPTIONS',
        });
        res.end(JSON.stringify(body));
      };
      if (req.method === 'OPTIONS') return send(204, {});
      let pathname = '/';
      try { pathname = new URL(req.url, 'http://127.0.0.1').pathname; } catch (_) {}
      if (pathname === '/health') return send(200, { ok: true, app: 'jobhunter-desktop', counts: {} });
      if (req.method === 'GET' && pathname === '/command') {
        const cmd = state.commands.find((c) => !c.delivered);
        if (cmd) cmd.delivered = true;
        return send(200, { ok: true, command: cmd ? { id: cmd.id, type: cmd.type, payload: cmd.payload } : null });
      }
      if (req.method === 'POST' && pathname === '/command-result') {
        let raw = '';
        req.on('data', (c) => { raw += c; });
        req.on('end', () => {
          try { state.results.push(JSON.parse(raw)); } catch (_) {}
          send(200, { ok: true });
        });
        return;
      }
      send(404, { ok: false });
    });
    server.on('error', (e) => resolve({ ok: false, error: (e && e.code) || String(e), state, server: null }));
    server.listen(8787, '127.0.0.1', () => resolve({ ok: true, state, server }));
  });
}

async function getTargets() {
  const r = await fetch(`http://127.0.0.1:${CDP_PORT}/json/list`);
  return r.json();
}

async function waitForTarget(predicate, ms = 15000) {
  const t0 = Date.now();
  while (Date.now() - t0 < ms) {
    const list = await getTargets().catch(() => []);
    const hit = list.find(predicate);
    if (hit) return hit;
    await sleep(250);
  }
  throw new Error('target not found');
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

/* --------------------------------- seed ----------------------------------- */

/* Deterministic, offline run: no per-action delay, no AI, no vision. */
const AP_SETTINGS = {
  enabled: true,
  mode: 'fill-and-step',
  confirmBeforeSubmit: true,
  delayMinMs: 0,
  delayMaxMs: 0,
  maxSteps: 6,
  stepTimeoutMs: 2500,
  answerQuestions: false,
  visionFallback: false,
  skipSensitive: true,
  scanAllTabs: true,
  maxTabsPerRun: 5,
  openSavedTabs: true,
  maxOpenPerRun: 3,
  boards: { allow: [], block: [] },
  /* This suite exists to prove saved job pages get opened, so it must not be
   * pushed onto the one-page search flow (which opens the search instead). */
  search: { openSearchPage: false },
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
    noticePeriod: '1 month',
    linkedin: 'https://linkedin.com/in/richard-najem',
  },
  experiences: [{ company: 'Kangaroo Rewards', title: 'Senior Sales Consultant', startDate: '2024-11', endDate: '2025-07' }],
  educations: [],
  resumeText: 'Richard Najem — Senior Operations & Admin Specialist with 6+ years experience.',
};

async function main() {
  console.log('\n🧪  Auto-applying end-to-end — one press, real tabs\n');

  if (!fs.existsSync(CHROME)) {
    console.error(`Chrome not found at ${CHROME}. Set CHROME_PATH to run this suite.`);
    process.exit(1);
  }

  console.log('Building extension…');
  const { buildOnce, OUT } = require(path.join(ROOT, 'scripts', 'build.js'));
  buildOnce();

  const siteServer = await startSiteServer();
  console.log(`Fixture site on :${SITE_PORT}`);

  const openUrl = `http://127.0.0.1:${SITE_PORT}/${FIXTURES}/autopilot-multi-step.html`;
  const savedUrl = `http://127.0.0.1:${SITE_PORT}/${FIXTURES}/autopilot-multi-step.html?saved=1`;

  const userData = fs.mkdtempSync(path.join(os.tmpdir(), 'jaf-autoapply-'));
  const chrome = spawn(CHROME, [
    '--headless=new', '--disable-gpu', '--no-first-run', '--no-default-browser-check',
    '--user-data-dir=' + userData,
    `--remote-debugging-port=${CDP_PORT}`,
    '--remote-allow-origins=*', '--window-size=1400,1000', 'about:blank',
  ], { stdio: 'ignore' });

  let swConn = null;
  let browserConn = null;
  try {
    await waitForTarget((t) => t.type === 'page', 20000);
    const version = await (await fetch(`http://127.0.0.1:${CDP_PORT}/json/version`)).json();
    browserConn = await cdpConnect(version.webSocketDebuggerUrl);
    const { id: extId } = await browserConn.send('Extensions.loadUnpacked', { path: OUT });
    await sleep(1000);

    const sw = await waitForTarget((t) => t.type === 'service_worker' && t.url.includes(extId));
    swConn = await cdpConnect(sw.webSocketDebuggerUrl);
    await swConn.send('Runtime.enable');

    /* Seed a profile + one SAVED job page that is deliberately not open. */
    await evalIn(swConn, `(async () => {
      await chrome.storage.local.set({
        profile: ${JSON.stringify(SEED_PROFILE)},
        settings: {
          autofill: { enabled: true, onLoad: false, overwrite: true, highlight: false, learn: true, autoAnswerAI: false },
          llm: { enabled: false, provider: 'openai', endpoint: 'http://127.0.0.1:1234/v1', model: 'local-model' },
          autopilot: ${JSON.stringify(AP_SETTINGS)},
          blockedSites: [],
          widgetPos: null
        },
        jobs: [{
          id: 'seed-saved-job',
          url: ${JSON.stringify(savedUrl)},
          title: 'Saved application form',
          company: '',
          location: '',
          board: 'generic',
          host: '127.0.0.1',
          status: 'found',
          capturedAt: Date.now(),
          updatedAt: Date.now()
        }],
        tabRuns: [],
        errors: [],
        lessons: []
      });
      return true;
    })()`);
    console.log('Extension loaded, one saved job page seeded (not open)\n');

    /* ---------------- 1. one eligible job page already open ---------------- */
    console.log('━━━ 1. One job page open, one saved job page closed ━━━');
    await fetch(`http://127.0.0.1:${CDP_PORT}/json/new?${encodeURIComponent(openUrl)}`, { method: 'PUT' });
    await waitForTarget((t) => t.type === 'page' && t.url === openUrl, 15000);
    await sleep(1500);

    const beforeTabs = await evalIn(swConn, `(async () => (await chrome.tabs.query({})).map((t) => t.url))()`);
    check('the saved job page is NOT open yet', !beforeTabs.includes(savedUrl), beforeTabs);

    /* ---------------- 2. the real popup button ---------------- */
    console.log('\n━━━ 2. Press "⚡ Start auto-applying" in the real popup ━━━');
    const popupUrl = `chrome-extension://${extId}/popup/popup.html`;
    await fetch(`http://127.0.0.1:${CDP_PORT}/json/new?${encodeURIComponent(popupUrl)}`, { method: 'PUT' });
    const popupTarget = await waitForTarget((t) => t.type === 'page' && t.url === popupUrl, 15000);
    const popup = await cdpConnect(popupTarget.webSocketDebuggerUrl);
    await popup.send('Runtime.enable');
    await sleep(1500);

    const wired = await evalIn(popup, `(() => {
      const btn = document.getElementById('btn-start-auto');
      return { exists: !!btn, label: btn ? btn.textContent.trim() : '' };
    })()`);
    check('the popup has the start button', wired.exists, wired);
    check('and it says what it does', /Start auto-applying/.test(wired.label), wired.label);

    await evalIn(popup, `(() => { document.getElementById('btn-start-auto').click(); return true; })()`);

    /* Poll storage until both runs are recorded (or give up after 120s). */
    let runs = [];
    const t0 = Date.now();
    while (Date.now() - t0 < 120000) {
      runs = await evalIn(swConn, `(async () => (await chrome.storage.local.get(['tabRuns'])).tabRuns || [])()`);
      const urls = runs.map((r) => r.url);
      if (urls.some((u) => u === openUrl) && urls.some((u) => String(u).startsWith(savedUrl))) break;
      await sleep(1000);
    }

    /* ---------------- 3. it opened the saved job page ---------------- */
    console.log('\n━━━ 3. The saved job page was opened, then both were applied ━━━');
    const afterTabs = await evalIn(swConn, `(async () => (await chrome.tabs.query({})).map((t) => t.url))()`);
    check('the saved job page is now open', afterTabs.includes(savedUrl), afterTabs);
    check('the page it was told to open is the one in the queue',
      runs.some((r) => String(r.url).startsWith(savedUrl)), runs.map((r) => r.url));
    check('the already-open job page was applied too',
      runs.some((r) => r.url === openUrl), runs.map((r) => r.url));
    check('two runs were recorded', runs.length >= 2, runs.length);

    const filledRuns = runs.filter((r) => (r.filled || 0) > 0);
    check('at least one run filled fields', filledRuns.length >= 1, runs.map((r) => ({ url: r.url, filled: r.filled, ok: r.ok })));
    check('no run failed silently', runs.every((r) => r.ok !== false), runs.map((r) => ({ ok: r.ok, error: r.error, stopReason: r.stopReason })));
    check('every run parked for review instead of submitting',
      runs.every((r) => r.awaitingUser || /submit/i.test(r.stopReason || '') || r.phase === 'done'),
      runs.map((r) => ({ awaitingUser: r.awaitingUser, stopReason: r.stopReason, phase: r.phase })));

    /* ---------------- 4. the submit gate held on both pages ---------------- */
    console.log('\n━━━ 4. Submit gate — fill-and-step must not submit ━━━');
    const pageState = async (url) => {
      const target = await waitForTarget((t) => t.type === 'page' && t.url === url, 15000);
      const conn = await cdpConnect(target.webSocketDebuggerUrl);
      await conn.send('Runtime.enable');
      const state = await evalIn(conn, `({ submits: window.__submits || 0, submitted: !!document.getElementById('done') })`);
      conn.close();
      return state;
    };
    for (const [label, url] of [['the page that was already open', openUrl], ['the page auto-applying opened', savedUrl]]) {
      const state = await pageState(url);
      check(`${label} was never submitted`, state.submits === 0 && !state.submitted, state);
    }

    /* ---------------- 5. what the popup told the user ---------------- */
    console.log('\n━━━ 5. The popup reports what it did ━━━');
    const report = await evalIn(popup, `(() => ({
      status: (document.getElementById('tabs-status') || {}).textContent || '',
      rows: [...document.querySelectorAll('#run-results .tab-item')].map((el) => el.textContent),
      groups: [...document.querySelectorAll('#run-results .run-group')].map((el) => el.textContent),
      tabItems: document.querySelectorAll('#tabs-list .tab-item').length,
      buttonLabel: (document.getElementById('btn-start-auto') || {}).textContent || '',
      buttonEnabled: !document.getElementById('btn-start-auto').disabled,
    }))()`);
    if (process.env.E2E_DEBUG) console.log('    debug:', JSON.stringify(report).slice(0, 1500));
    check('the status line names the opened page', /posting\(s\) worked one at a time — /.test(report.status), report.status);
    check('the status line reports the run', /Ran on 2 tab\(s\)/.test(report.status), report.status);
    check('the opened page is listed in the run detail', /Worked one at a time/.test(report.groups.join(' ')), report.groups);
    check('the tab list was refreshed', report.tabItems > 0, report.tabItems);
    check('the button is usable again', report.buttonEnabled && /Start auto-applying/.test(report.buttonLabel), report);

    /*
     * The Progress tab is the "what is it doing in my browser right now" view.
     * A run that just happened must leave a timeline and a history row behind,
     * otherwise the tab is decoration.
     */
    const progress = await evalIn(popup, `(() => {
      document.querySelector('.view-btn[data-view="progress"]').click();
      const steps = [...document.querySelectorAll('#pg-steps .step')].map((el) => el.textContent);
      return {
        tabs: [...document.querySelectorAll('.view-btn')].map((b) => b.textContent.trim()),
        visible: document.getElementById('view-progress').classList.contains('active'),
        steps: steps.filter((t) => !/Nothing yet/.test(t)),
        head: (document.getElementById('pg-title') || {}).textContent || '',
        history: [...document.querySelectorAll('#pg-history .step')].map((el) => el.textContent),
      };
    })()`);
    if (process.env.E2E_DEBUG) console.log('    progress:', JSON.stringify(progress).slice(0, 1200));
    check('the popup has exactly three tabs', progress.tabs.length === 3, progress.tabs);
    check('the Progress tab is the third one and opens', progress.visible && /Progress/.test(progress.tabs.join(' ')), progress.tabs);
    check('it lists the steps the run took', progress.steps.length >= 2, progress.steps.slice(0, 4));
    check('it names what was happening', !!progress.head && !/^Idle$/.test(progress.head), progress.head);
    check('it shows the stored run history', progress.history.length >= 1, progress.history.slice(0, 2));

    /* The steps must be *persisted*: the popup is usually opened after the run
     * (or reopened minutes later), and a live-only feed showed "Nothing yet". */
    const storedSteps = await evalIn(swConn, `(async () => (await chrome.storage.local.get(['runSteps'])).runSteps || [])()`);
    check('the steps are stored, not just broadcast',
      storedSteps.length >= 2 && storedSteps.some((s) => s.message && s.host),
      storedSteps.slice(-2));

    /* Reopening the popup — what the user does later — must still show them. */
    await evalIn(popup, `(() => { location.reload(); return true; })()`).catch(() => {});
    await sleep(3000);
    const afterReload = await evalIn(popup, `(() => {
      document.querySelector('.view-btn[data-view="progress"]').click();
      return [...document.querySelectorAll('#pg-steps .step')]
        .map((el) => el.textContent)
        .filter((t) => !/Nothing yet/.test(t));
    })()`).catch(() => []);
    check('a freshly opened popup still shows the real steps', afterReload.length >= 2, afterReload.slice(0, 3));

    /* ---------------- 6. nothing was filed as an error ---------------- */
    const errors = await evalIn(swConn, `(async () => (await chrome.storage.local.get(['errors'])).errors || [])()`);
    const openErrors = errors.filter((e) => /could not open|never finished loading/i.test(e.message || ''));
    check('opening the saved page filed no error', openErrors.length === 0, openErrors.map((e) => e.message));
    check('the run filed no queue error', !errors.some((e) => e.stage === 'queue'), errors.map((e) => [e.stage, e.message]));

    /* ---------------- 7. the saved job is recorded, not duplicated ------- */
    const jobs = await evalIn(swConn, `(async () => (await chrome.storage.local.get(['jobs'])).jobs || [])()`);
    check('the opened page is in the job list once', jobs.filter((j) => j.url === savedUrl).length === 1, jobs.map((j) => j.url));

    popup.close();

    /* ---------------- 8. the desktop console's command channel ------------- */
    /* The console cannot drive a browser: it queues a command on the bridge and
     * the extension picks it up. This half of the path is what the console's
     * "Start auto-applying" button depends on. */
    console.log('\n━━━ 8. Console command channel — queue on the bridge, run in the browser ━━━');
    const fake = await startFakeBridge();
    if (!fake.ok) {
      console.log(`    ⚠  skipped — the bridge port is in use (${fake.error}); close the console and re-run to cover this path`);
    } else {
      fake.state.commands.push({ id: 'console-cmd-1', type: 'autopilot.start-run', payload: { mode: 'fill-and-step' } });

      /* bridge.health is a real user path (the console's "check bridge" button)
       * and it forces an immediate command poll instead of waiting for the alarm.
       * A runtime message has to come from a page, not the worker itself. */
      const driverTabId = await evalIn(swConn, `(async () => {
        const tabs = await chrome.tabs.query({});
        const t = tabs.find((x) => (x.url || '').startsWith('http://127.0.0.1:'));
        return t ? t.id : null;
      })()`);
      if (driverTabId != null) {
        await evalIn(swConn, `(async () => {
          const [r] = await chrome.scripting.executeScript({
            target: { tabId: ${Number(driverTabId)} },
            world: 'ISOLATED',
            func: () => chrome.runtime.sendMessage({ type: 'bridge.health' }),
          });
          return r && r.result;
        })()`).catch(() => null);
      }

      let result = null;
      const pollStart = Date.now();
      while (Date.now() - pollStart < 90000) {
        result = fake.state.results.find((r) => r.id === 'console-cmd-1');
        if (result) break;
        await sleep(500);
      }
      check('the browser picked the console command up', !!result);
      check('the run it reported is a success', !!(result && result.result && result.result.ok === true), result && result.result && result.result.error);
      check('it actually ran a tab for the console', !!(result && result.result && (result.result.ran || 0) >= 1), result && result.result && { ran: result.result.ran, skipped: (result.result.skipped || []).length });
      check('the command was not re-run on the next poll',
        !fake.state.results.some((r) => r.id !== 'console-cmd-1'),
        fake.state.results.map((r) => r.id));
      fake.server.close();
    }

    console.log('\n════════════════════════════════════════════════════════════');
    console.log(`  Results: ${passed} passed, ${failures} failed`);
    if (failures) {
      console.error('\n❌  AUTO-APPLY E2E FAILED');
      process.exitCode = 1;
    } else {
      console.log('\n✅  ALL AUTO-APPLY E2E CHECKS PASSED');
    }
  } catch (err) {
    console.error('\n💥  Runner error:', err && err.stack ? err.stack : err);
    process.exitCode = 1;
  } finally {
    if (swConn) swConn.close();
    if (browserConn) browserConn.close();
    try { chrome.kill(); } catch (_) {}
    try { siteServer.close(); siteServer.closeAllConnections && siteServer.closeAllConnections(); } catch (_) {}
    setTimeout(() => process.exit(process.exitCode || 0), 400);
  }
}

main();

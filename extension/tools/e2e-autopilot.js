#!/usr/bin/env node
/*
 * Autopilot end-to-end — real Chrome, real extension, real forms.
 *
 *   node tools/e2e-autopilot.js
 *
 * Verifies the behaviours that matter most and cannot be proven by unit tests:
 *
 *   1. fill & step  → clicks Apply and Next/Continue, fills every step, and
 *                     STOPS before the final Submit (submits === 0)
 *   2. full         → the same run in 'full' mode DOES click Submit (submits === 1)
 *   3. fill-only    → fills the page and clicks nothing at all
 *   4. stalled step → an inert Next produces a structured error for stage 'step'
 *                     and at least one learned lesson, with no LLM running
 *   5. read all tabs→ background tabs.scan-all returns the open tabs and saves
 *                     the job posting it finds
 *
 * The extension is driven through chrome.scripting.executeScript from the
 * extension's own service worker, which runs the call in the page's isolated
 * world where Autopilot lives. Exits non-zero on any failure.
 */
'use strict';

const { spawn } = require('child_process');
const fs = require('fs');
const os = require('os');
const path = require('path');
const http = require('http');

const ROOT = path.join(__dirname, '..');
const SITE_PORT = 8751;
const CDP_PORT = 9421;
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
  const types = { '.html': 'text/html', '.js': 'text/javascript', '.css': 'text/css', '.json': 'application/json', '.pdf': 'application/pdf' };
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
        const msg = JSON.parse(ev.data);
        if (msg.id && pending.has(msg.id)) {
          const { resolve: res, reject: rej } = pending.get(msg.id);
          pending.delete(msg.id);
          if (msg.error) rej(new Error(msg.error.message));
          else res(msg.result);
        } else if (msg.method && listeners.has(msg.method)) {
          for (const fn of listeners.get(msg.method)) fn(msg.params || {});
        }
      };
      ws.onerror = (e) => {
        clearTimeout(bail);
        reject(new Error('CDP connect failed: ' + (e.message || e)));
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
  });
}

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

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
    await new Promise((r) => setTimeout(r, 250));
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

/* ------------------------------ the scenarios ------------------------------ */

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

/* Settings passed straight into Autopilot.start so the run is deterministic,
 * offline and instant (no per-action delay, no AI, no vision). */
function apSettings(mode) {
  return {
    enabled: true,
    mode,
    confirmBeforeSubmit: true,
    delayMinMs: 0,
    delayMaxMs: 0,
    maxSteps: 6,
    stepTimeoutMs: 2500,
    answerQuestions: false,
    visionFallback: false,
    skipSensitive: true,
    learning: false,
  };
}

/* Close every fixture tab so each scenario runs against exactly one page.
 * Without this a same-URL tab left over from the previous scenario can be
 * picked up instead of the one the test is inspecting. */
async function closeFixtureTabs(swConn) {
  return evalIn(swConn, `(async () => {
    const tabs = await chrome.tabs.query({ url: 'http://127.0.0.1:${SITE_PORT}/*' });
    if (tabs.length) await chrome.tabs.remove(tabs.map((t) => t.id));
    return tabs.length;
  })()`);
}

/* Runs Autopilot.start inside the page's isolated world, via the extension's
 * own scripting API, against one explicit tab id. Returns the run summary. */
async function runAutopilot(swConn, tabId, mode) {
  return evalIn(swConn, `(async () => {
    const [res] = await chrome.scripting.executeScript({
      target: { tabId: ${Number(tabId)} },
      world: 'ISOLATED',
      func: (opts) => globalThis.Autopilot.start(opts),
      args: [${JSON.stringify({ force: true, mode, settings: apSettings(mode) })}],
    });
    return res && res.result ? res.result : { ok: false, error: 'no result' };
  })()`);
}

/*
 * Resolve the tab id for a fixture page.
 *
 * A freshly created target is not necessarily known to chrome.tabs yet — in
 * Opera GX the first query comes back empty and the old single-shot lookup
 * threw "could not resolve the tab id". Poll until the tab really is visible to
 * the extension (this is a timing wait, not a weaker assertion: the tab must
 * still appear, with the exact URL, or the run fails).
 */
async function resolveFixtureTabId(swConn, url, ms = 15000) {
  const origin = `http://127.0.0.1:${SITE_PORT}/`;
  const t0 = Date.now();
  let seen = [];
  while (Date.now() - t0 < ms) {
    seen = await evalIn(swConn, `(async () => {
      const tabs = await chrome.tabs.query({});
      return tabs.filter((t) => (t.url || '').startsWith(${JSON.stringify(origin)}))
        .map((t) => ({ id: t.id, url: t.url }));
    })()`).catch(() => []);
    const exact = (seen || []).filter((t) => t.url === url);
    if (exact.length) return exact[exact.length - 1].id;
    await sleep(300);
  }
  throw new Error(`tab never appeared for ${url} (fixture tabs seen: ${JSON.stringify(seen)})`);
}

async function openPage(swConn, file) {
  await closeFixtureTabs(swConn);
  const url = `http://127.0.0.1:${SITE_PORT}/${FIXTURES}/${file}`;
  await fetch(`http://127.0.0.1:${CDP_PORT}/json/new?${encodeURIComponent(url)}`, { method: 'PUT' });
  const target = await waitForTarget((t) => t.type === 'page' && t.url.includes(file), 15000);
  const conn = await cdpConnect(target.webSocketDebuggerUrl);
  await conn.send('Runtime.enable');
  await sleep(1200); // let the content script run its first scan
  const tabId = await resolveFixtureTabId(swConn, url);
  return { url, conn, tabId };
}

async function pageState(conn) {
  return evalIn(conn, `({
    clicks: window.__clicks || [],
    submits: window.__submits || 0,
    snapshots: window.__snapshots || [],
    submitted: !!document.getElementById('done')
  })`);
}

/* Values the autopilot typed into a given step, from the fixture's snapshots. */
function typed(state, index) {
  const s = (state.snapshots || [])[index] || {};
  return s;
}

async function main() {
  console.log('\n🧪  Autopilot end-to-end — real Chrome, real forms\n');

  if (!fs.existsSync(CHROME)) {
    console.error(`Chrome not found at ${CHROME}. Set CHROME_PATH to run this suite.`);
    process.exit(1);
  }

  console.log('Building extension…');
  const { buildOnce, OUT } = require(path.join(ROOT, 'scripts', 'build.js'));
  buildOnce();

  const siteServer = await startSiteServer();
  console.log(`Fixture site on :${SITE_PORT}`);

  const userData = fs.mkdtempSync(path.join(os.tmpdir(), 'jaf-autopilot-'));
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

    await evalIn(swConn, `(async () => {
      await chrome.storage.local.set({
        profile: ${JSON.stringify(SEED_PROFILE)},
        settings: {
          autofill: { enabled: true, onLoad: false, overwrite: true, highlight: false, learn: true, autoAnswerAI: false },
          llm: { enabled: false, provider: 'openai', endpoint: 'http://127.0.0.1:1234/v1', model: 'local-model' },
          blockedSites: [],
          widgetPos: null
        },
        lessons: [],
        errors: [],
        jobs: [],
        tabRuns: []
      });
      return true;
    })()`);
    console.log('Extension loaded, profile seeded\n');

    /* ---------------- 1. fill & step stops before Submit ---------------- */
    console.log('━━━ 1. Fill & step — must stop before Submit ━━━');
    {
      const { tabId, conn } = await openPage(swConn, 'autopilot-multi-step.html');
      const res = await runAutopilot(swConn, tabId, 'fill-and-step');
      if (process.env.E2E_DEBUG) console.log('    debug:', JSON.stringify(res));
      const state = await pageState(conn);
      check('run completed', res && res.ok === true, res && res.error);
      const step1 = typed(state, 0);
      const step2 = typed(state, 1);
      check('clicked Apply exactly once', state.clicks.filter((c) => c === 'Easy Apply').length === 1, state.clicks);
      check('typed the first name into step 1', step1.first_name === 'Richard', step1);
      check('typed the email into step 1', step1.email === 'richard.najem4@gmail.com', step1);
      check('typed the phone into step 1', (step1.phone || '').includes('971'), step1);
      check('advanced to step 2 and filled it',
        step2.current_city === 'Abu Dhabi' && (step2.linkedin_url || '').includes('linkedin.com'), step2);
      check('clicked Next exactly once per step', state.clicks.filter((c) => c === 'Next').length === 2, state.clicks);
      check('every action fired exactly one click event',
        JSON.stringify(state.clicks) === JSON.stringify(['Easy Apply', 'Next', 'Next']), state.clicks);
      check('NEVER clicked Submit', state.submits === 0, state.submits);
      check('reported awaiting user before Submit', res.awaitingUser === true, res.stopReason);
      check('no errors recorded for this run', !res.stopReason || !/error/i.test(res.stopReason), res.stopReason);
      check('reported a real filled count, not garbage', typeof res.filled === 'number' && res.filled >= 5, res.filled);
      conn.close();
    }

    /* ---------------- 2. full mode does submit ---------------- */
    console.log('\n━━━ 2. Fully autonomous — must click Submit ━━━');
    {
      const { tabId, conn } = await openPage(swConn, 'autopilot-multi-step.html');
      const res = await runAutopilot(swConn, tabId, 'full');
      const state = await pageState(conn);
      check('run completed', res && res.ok === true, res && res.error);
      check('clicked Submit exactly once', state.submits === 1, state.submits);
      check('page shows the confirmation', state.submitted === true, state);
      conn.close();

      /* An application the extension sent itself has to be recorded, once:
       * "what have I applied to?" is the whole point of the tracker. */
      const { tabId: againTab, conn: againConn } = await openPage(swConn, 'autopilot-multi-step.html');
      await runAutopilot(swConn, againTab, 'full');
      againConn.close();
      const tracker = await evalIn(swConn, `(async () => (await chrome.storage.local.get(['tracker'])).tracker || [])()`);
      check('a submitted application is recorded in the tracker',
        tracker.length === 1, tracker.map((t) => [t.title, t.url, t.status]));
      check('the tracker row says autopilot submitted it',
        /autopilot/i.test((tracker[0] || {}).notes || ''), tracker[0] && tracker[0].notes);
      check('the tracker row carries the site and a real title',
        !!(tracker[0] && tracker[0].host && tracker[0].title && tracker[0].title !== 'Untitled position'),
        tracker[0]);
      check('applying twice to the same job does not duplicate the row',
        tracker.length === 1, tracker.map((t) => t.savedAt));
    }

    /* ---------------- 3. fill-only clicks nothing ---------------- */
    console.log('\n━━━ 3. Fill only — must not click anything ━━━');
    {
      const { tabId, conn } = await openPage(swConn, 'autopilot-multi-step.html');
      const res = await runAutopilot(swConn, tabId, 'fill-only');
      const state = await pageState(conn);
      check('run completed', res && res.ok === true, res && res.error);
      check('zero clicks recorded', state.clicks.length === 0, state.clicks);
      check('no submit', state.submits === 0, state.submits);
      check('explained why it stopped', /fill-only/.test(res.stopReason || ''), res.stopReason);
      conn.close();
    }

    /* ---------------- 4. stalled step is learned from ---------------- */
    console.log('\n━━━ 4. Stalled Next — must file an error and learn ━━━');
    {
      const { tabId, conn } = await openPage(swConn, 'autopilot-stalled-next.html');
      const res = await runAutopilot(swConn, tabId, 'fill-and-step');
      const state = await pageState(conn);
      check('run completed', res && res.ok === true, res && res.error);
      check('clicked Apply exactly once', state.clicks.filter((c) => c === 'Easy Apply').length === 1, state.clicks);
      check('clicked the inert Next exactly once', state.clicks.filter((c) => c === 'Next').length === 1, state.clicks);
      check('never clicked Submit', state.submits === 0, state.submits);

      const stored = await evalIn(swConn, `(async () => {
        const r = await chrome.storage.local.get(['errors', 'lessons']);
        return { errors: r.errors || [], lessons: r.lessons || [] };
      })()`);
      const stepError = stored.errors.find((e) => e.stage === 'step' && e.host === '127.0.0.1');
      check('filed a structured error for stage "step"', !!stepError, stored.errors.map((e) => e.stage));
      check('error explains the inert control', !!stepError && /did nothing|no progress|Next/i.test(stepError.message), stepError && stepError.message);
      const lesson = stored.lessons.find((l) => l.host === '127.0.0.1');
      check('recorded a lesson for the site', !!lesson, stored.lessons.map((l) => l.key));
      check('lesson is evidence-backed (from a failure)', !!lesson && (lesson.failures > 0 || lesson.kind === 'error' || lesson.kind === 'flow'), lesson);
      conn.close();
    }

    /* ---------------- 5. read all tabs ---------------- */
    console.log('\n━━━ 5. Read all tabs — scan + job capture ━━━');
    {
      const { url, tabId } = await openPage(swConn, 'autopilot-multi-step.html');
      // Open a second fixture tab so "all tabs" is actually plural.
      const secondUrl = `http://127.0.0.1:${SITE_PORT}/${FIXTURES}/autopilot-stalled-next.html`;
      await fetch(`http://127.0.0.1:${CDP_PORT}/json/new?${encodeURIComponent(secondUrl)}`, { method: 'PUT' });
      await waitForTarget((t) => t.type === 'page' && t.url.includes('autopilot-stalled-next.html'), 15000);
      await sleep(1500);
      // A service worker cannot deliver a runtime message to itself, so the
      // scan is requested from a page's isolated world — exactly how the popup
      // triggers it.
      const res = await evalIn(swConn, `(async () => {
        const [r] = await chrome.scripting.executeScript({
          target: { tabId: ${Number(tabId)} },
          world: 'ISOLATED',
          func: () => chrome.runtime.sendMessage({ type: 'tabs.scan-all', payload: {} }),
        });
        return r && r.result;
      })()`);
      check('scanned every open fixture tab', (res.tabs || []).length >= 2, (res.tabs || []).length);
      check('scan returned ok', res && res.ok === true, res && res.error);
      const mine = (res.tabs || []).find((t) => t.url === url);
      check('the fixture tab is in the scan', !!mine, (res.tabs || []).map((t) => t.url));
      check('recognised as an application page', !!mine && mine.jobPage === true, mine && mine.reason);
      check('board adapter resolved', !!mine && mine.board === 'generic', mine && mine.board);
    }

    /* ---------------- 6. run-all on every job tab ---------------- */
    console.log('\n━━━ 6. Run on all job tabs — queue, skip reasons, safety ━━━');
    {
      const first = await openPage(swConn, 'autopilot-multi-step.html');
      // A second, stalled job tab...
      const secondUrl = `http://127.0.0.1:${SITE_PORT}/${FIXTURES}/autopilot-stalled-next.html`;
      await fetch(`http://127.0.0.1:${CDP_PORT}/json/new?${encodeURIComponent(secondUrl)}`, { method: 'PUT' });
      await waitForTarget((t) => t.type === 'page' && t.url.includes('autopilot-stalled-next.html'), 15000);
      // ...and a tab that is not a job page at all, which must be skipped *with a reason*.
      const plainUrl = `http://127.0.0.1:${SITE_PORT}/demo/demo-form.html`;
      await fetch(`http://127.0.0.1:${CDP_PORT}/json/new?${encodeURIComponent(plainUrl)}`, { method: 'PUT' });
      await waitForTarget((t) => t.type === 'page' && t.url.includes('demo-form.html'), 15000);
      /* ...and a PDF tab: an ordinary https tab no content script can enter. It
       * used to be queued and reported as a failure with no explanation. */
      const pdfUrl = `http://127.0.0.1:${SITE_PORT}/${FIXTURES}/sample.pdf`;
      await fetch(`http://127.0.0.1:${CDP_PORT}/json/new?${encodeURIComponent(pdfUrl)}`, { method: 'PUT' });
      await waitForTarget((t) => t.type === 'page' && t.url.includes('sample.pdf'), 15000);
      await sleep(1800);

      /* Ask for the run from a page's isolated world — the same way the popup
       * does — because a service worker cannot message itself. */
      const res = await evalIn(swConn, `(async () => {
        const [r] = await chrome.scripting.executeScript({
          target: { tabId: ${Number(first.tabId)} },
          world: 'ISOLATED',
          func: () => chrome.runtime.sendMessage({ type: 'autopilot.run-all', payload: { mode: 'fill-and-step' } }),
        });
        return r && r.result;
      })()`);
      if (process.env.E2E_DEBUG) console.log('    debug:', JSON.stringify(res).slice(0, 1200));

      check('run-all reported ok', res && res.ok === true, res && res.error);
      check('ran the job tabs (not the plain page)', res && res.ran === 2, res && { ran: res.ran, considered: res.considered });
      const results = (res && res.results) || [];
      check('every ran tab reported a result', results.length === 2, results.length);
      check('no tab silently failed', results.every((r) => r.ok !== false), results.map((r) => r.error));
      check('each result names its board', results.every((r) => !!r.board), results.map((r) => r.board));
      check('each result reports fields filled', results.some((r) => r.filled > 0), results.map((r) => r.filled));
      /*
       * Safety, stated honestly: every queued tab either parked before Submit
       * for review, or stopped with a *named* reason. The stalled fixture's Next
       * button is inert, and the run now recognises "this control did nothing"
       * on the second look instead of clicking the same inert button until the
       * step cap — so the named reason may be the cap or the stalled control.
       * What must never happen is a tab that ends with no explanation at all.
       */
      check('every queued tab either stopped before Submit or named why it stopped',
        results.every((r) => r.awaitingUser === true || (r.stopReason || '').trim().length > 0),
        results.map((r) => ({ awaitingUser: r.awaitingUser, stopReason: r.stopReason })));
      check('the stalled tab names the control that did nothing (or the cap), never silence',
        results.some((r) => /safety cap/i.test(r.stopReason || '') || /still on screen, unchanged/i.test(r.stopReason || '')),
        results.map((r) => r.stopReason));
      /*
       * Opera GX ships its own start page (GX Corner), so the skipped list is
       * "every open tab that is not a job page" — not a fixed length. The
       * invariant that matters is that each skipped tab names its own site and
       * rule, and that the demo page is among them.
       */
      check('every skipped tab comes back with a named reason for its own site',
        Array.isArray(res.skipped) && res.skipped.length >= 1 && res.skipped.every(
          (s) => /not recognized|not a job|cannot be scripted/i.test(s.reason || '') && (!s.host || String(s.reason).includes(s.host))
        ),
        res.skipped);
      const plainSkip = (res.skipped || []).find((s) => s.host === '127.0.0.1');
      check('the non-job fixture tab is skipped with its reason',
        !!plainSkip && /not recognized|not a job/i.test(plainSkip.reason || ''), res.skipped);
      /* A PDF tab is never driven and never reported as a failure. Chrome's own
       * viewer rewrites the tab URL to a chrome-extension:// page, so it is
       * filtered before the queue; a direct .pdf link is skipped as unscriptable
       * (lib/jobboards.js isScriptableUrl, unit-tested). */
      const pdfRan = (res.results || []).find((r) => /\.pdf/i.test(String(r.url || '')));
      const pdfFailed = (res.results || []).find((r) => r.ok === false && /sample\.pdf/i.test(String(r.url || '')));
      check('the PDF tab is not driven', !pdfRan, pdfRan && pdfRan.error);
      check('the PDF tab is never reported as a failed run', !pdfFailed, pdfFailed);

      const state1 = await pageState(first.conn);
      check('first job tab never submitted', state1.submits === 0, state1.submits);

      const runs = await evalIn(swConn, `(async () => (await chrome.storage.local.get(['tabRuns'])).tabRuns || [])()`);
      check('each run was recorded in the history', runs.length >= 2, runs.length);
      check('the history entries carry the stop reason',
        runs.slice(0, 2).every((r) => !!r.stopReason), runs.slice(0, 2).map((r) => r.stopReason));

      const errs = await evalIn(swConn, `(async () => (await chrome.storage.local.get(['errors'])).errors || [])()`);
      check('queue failures are filed for the Errors tab',
        errs.every((e) => !!e.message),
        errs.map((e) => [e.stage, e.message]));
      check('the skip reason names the site, not just "skipped"',
        !!plainSkip && /127\.0\.0\.1/.test(plainSkip.reason || ''),
        plainSkip && plainSkip.reason);

      /* One run per tab: the worker and the page both report the same run, and
       * the history must not grow a second, conflicting row for it. */
      const perTab = {};
      for (const r of runs) perTab[r.tabId == null ? r.url : r.tabId] = (perTab[r.tabId == null ? r.url : r.tabId] || 0) + 1;
      check('the run history keeps one row per tab, not two',
        Object.values(perTab).every((n) => n === 1), perTab);
      first.conn.close();
    }

    /* ---------------- 7. every failure path explains itself ---------------- */
    console.log('\n━━━ 7. Failed runs — the reason must be readable ━━━');
    {
      /* (a) a queue that has nothing it can run on must say why, and file it */
      await evalIn(swConn, "(async () => { await chrome.storage.local.set({ errors: [], tabRuns: [] }); return true; })()");
      const plain = await openPage(swConn, 'autopilot-multi-step.html');
      const plainUrl = `http://127.0.0.1:${SITE_PORT}/demo/demo-form.html`;
      await fetch(`http://127.0.0.1:${CDP_PORT}/json/new?${encodeURIComponent(plainUrl)}`, { method: 'PUT' });
      const plainTarget = await waitForTarget((t) => t.type === 'page' && t.url.includes('demo-form.html'), 15000);
      const plainConn = await cdpConnect(plainTarget.webSocketDebuggerUrl);
      await plainConn.send('Runtime.enable');
      await sleep(1200);
      const plainTabId = await resolveFixtureTabId(swConn, plainUrl);

      const none = await evalIn(swConn, `(async () => {
        const [r] = await chrome.scripting.executeScript({
          target: { tabId: ${Number(plain.tabId)} },
          world: 'ISOLATED',
          func: (payload) => chrome.runtime.sendMessage({ type: 'autopilot.run-all', payload }),
          args: [{ mode: 'fill-and-step', userInitiated: true, tabIds: [${Number(plainTabId)}] }],
        });
        return r && r.result;
      })()`);
      check('a run with nothing to drive still reports ok', none && none.ok === true, none && none.error);
      check('it ran on no tab', none && none.ran === 0, none && none.ran);
      check('it explains why nothing ran',
        /no runnable job tab/i.test((none && none.reason) || ''), none && none.reason);
      check('the explanation names the offending site and rule',
        /not recognized as a job page/i.test((none && none.reason) || '') && /127\.0\.0\.1/.test((none && none.reason) || ''),
        none && none.reason);
      const whyErrs = await evalIn(swConn, `(async () => (await chrome.storage.local.get(['errors'])).errors || [])()`);
      check('the zero-run reason is filed for the Errors tab',
        whyErrs.some((e) => e.stage === 'queue' && /no runnable job tab/i.test(e.message)),
        whyErrs.map((e) => [e.stage, e.message]));

      /* (b) a per-tab run that refuses must return the reason AND the site */
      const blockedErr = await evalIn(swConn, `(async () => {
        const s = (await chrome.storage.local.get(['settings'])).settings || {};
        s.blockedSites = ['127.0.0.1'];
        await chrome.storage.local.set({ settings: s });
        const [r] = await chrome.scripting.executeScript({
          target: { tabId: ${Number(plain.tabId)} },
          world: 'ISOLATED',
          func: () => chrome.runtime.sendMessage({
            type: 'autopilot.start',
            payload: { tabId: ${Number(plain.tabId)}, mode: 'fill-only', force: true },
          }),
        });
        return r && r.result;
      })()`);
      check('a refused run reports ok:false', blockedErr && blockedErr.ok === false, blockedErr);
      check('the refusal names the rule', /block list/.test((blockedErr && blockedErr.error) || ''), blockedErr && blockedErr.error);
      check('the refusal also names the site it came from', !!blockedErr && blockedErr.host === '127.0.0.1', blockedErr && blockedErr.host);
      check('the refusal carries the failure phase', blockedErr && blockedErr.phase === 'refused', blockedErr && blockedErr.phase);

      const blockedFiled = await evalIn(swConn, `(async () => (await chrome.storage.local.get(['errors'])).errors || [])()`);
      check('the refusal is filed with a preflight stage for the host',
        blockedFiled.some((e) => e.stage === 'preflight' && e.host === '127.0.0.1' && /block list/.test(e.message)),
        blockedFiled.map((e) => [e.stage, e.host, e.message]));

      const refusedRun = await evalIn(swConn, `(async () => (await chrome.storage.local.get(['tabRuns'])).tabRuns || [])()`);
      check('the refused run is recorded as a failure, not a success',
        refusedRun.some((r) => r.ok === false && /block list/.test(r.stopReason || r.error || '')),
        refusedRun.map((r) => [r.ok, r.stopReason]));

      /* (c) injection failure must surface the browser's own error text */
      const injectFail = await evalIn(swConn, `(async () => {
        const s = (await chrome.storage.local.get(['settings'])).settings || {};
        s.blockedSites = [];
        await chrome.storage.local.set({ settings: s });
        const [r] = await chrome.scripting.executeScript({
          target: { tabId: ${Number(plain.tabId)} },
          world: 'ISOLATED',
          func: () => chrome.runtime.sendMessage({
            type: 'autopilot.start',
            payload: { tabId: -12345, mode: 'fill-only', force: true },
          }),
        });
        return r && r.result;
      })()`);
      check('a run against a tab that no longer exists fails loudly',
        injectFail && injectFail.ok === false, injectFail);
      check('and says what the browser said, not just "could not run"',
        /could not inject|never answered|no tab to run/i.test((injectFail && injectFail.error) || '')
          && /cannot be reached|Receiving end|No tab with id|does not exist|could not inject|inject/i.test((injectFail && injectFail.error) || ''),
        injectFail && injectFail.error);
      plainConn.close();
    }

    /* ---------------- 8. the popup really shows the reason ---------------- */
    console.log('\n━━━ 8. Popup UI — a failed run must be readable, not just logged ━━━');
    {
      const popupUrl = `chrome-extension://${extId}/popup/popup.html`;
      await fetch(`http://127.0.0.1:${CDP_PORT}/json/new?${encodeURIComponent(popupUrl)}`, { method: 'PUT' });
      const target = await waitForTarget((t) => t.type === 'page' && t.url === popupUrl, 15000);
      const conn = await cdpConnect(target.webSocketDebuggerUrl);
      await conn.send('Runtime.enable');
      await sleep(1200);
      const rendered = await evalIn(conn, `(() => {
        const skippedRow = { tabId: 3, title: 'Careers', host: 'jobs.example.com', reason: 'not recognized as a job page (jobs.example.com)' };
        describeQueue({
          ok: true, ran: 0, considered: 0, failed: 0, awaitingUser: 0, autoEnabled: false,
          reason: 'no runnable job tab among 1 open tab(s) — 1× not recognized as a job page (jobs.example.com)',
          skipped: [skippedRow], results: [],
        });
        const why = document.getElementById('tabs-why');
        const box = document.getElementById('run-results');
        return {
          whyText: why && !why.hidden ? why.textContent : '',
          statusText: (document.getElementById('tabs-status') || {}).textContent || '',
          rows: box ? box.querySelectorAll('.tab-item').length : -1,
          rowText: box ? box.textContent : '',
          groups: box ? box.querySelectorAll('.run-group').length : -1,
        };
      })()`);
      check('the popup page loads with the run-detail container', !!rendered && rendered.rows >= 0, rendered);

      /* The popup injects content scripts on demand. Its file list was a stale
       * hand-copy missing lib/jaflog.js, so this injection killed content.js
       * and left the page looking empty. It must be the manifest's list. */
      const filesCheck = await evalIn(conn, `(() => ({
        injected: CONTENT_FILES,
        wanted: extApi.runtime.getManifest().content_scripts.flatMap((c) => c.js),
      }))()`);
      check('the popup injects exactly the manifest script list',
        JSON.stringify(filesCheck.injected) === JSON.stringify([...new Set(filesCheck.wanted)]),
        filesCheck);
      check('the list includes the file that used to be missing (lib/jaflog.js)',
        filesCheck.injected.includes('lib/jaflog.js'), filesCheck.injected);

      const failUi = await evalIn(conn, `(async () => {
        const origSend = extApi.tabs.sendMessage;
        const origExec = extApi.scripting.executeScript;
        extApi.tabs.sendMessage = () => Promise.reject(new Error('Receiving end does not exist.'));
        extApi.scripting.executeScript = () => Promise.reject(new Error('Cannot access contents of the page: extension manifest must request permission to access this host.'));
        await refresh();
        const out = {
          reason: connectError,
          text: document.getElementById('page-status').textContent,
          reloadShown: document.getElementById('btn-reload-tab').hidden === false,
        };
        extApi.tabs.sendMessage = origSend;
        extApi.scripting.executeScript = origExec;
        return out;
      })()`);
      /* The last error wins on purpose: it is the most specific thing the
       * browser said about why this page could not be reached. */
      check('a failed connect is no longer silent',
        /Receiving end does not exist|Cannot access contents of the page/.test(failUi.reason || ''), failUi);
      check('the popup shows the real connect error',
        /Could not connect to this page — /.test(failUi.text) && /inject/.test(failUi.text), failUi.text);
      check('and offers the one action that fixes it (refresh tab)',
        failUi.reloadShown === true, failUi);
      check('the popup explains why nothing ran, in words',
        /Nothing ran — no runnable job tab/.test(rendered.whyText), rendered.whyText);
      check('the popup lists the skipped tab with its reason',
        rendered.rows === 1 && /not recognized as a job page/.test(rendered.rowText), rendered);
      check('the popup labels the groups', /Skipped/.test(rendered.rowText), rendered.rowText);
      check('the summary line still reports the counts',
        /Ran on 0 tab\(s\)/.test(rendered.statusText), rendered.statusText);

      const failedView = await evalIn(conn, `(() => {
        describeQueue({
          ok: true, ran: 1, considered: 1, failed: 1, awaitingUser: 0, autoEnabled: false,
          skipped: [],
          results: [{
            tabId: 9, title: 'Apply now', host: 'jobs.example.com', ok: false, phase: 'inject',
            error: 'the extension could not inject into that tab — No tab with id: 9',
            reason: 'the extension could not inject into that tab — No tab with id: 9',
          }],
        });
        const box = document.getElementById('run-results');
        const why = document.getElementById('tabs-why');
        return {
          rowText: box ? box.textContent : '',
          failedRows: box ? box.querySelectorAll('.tab-item.failed').length : -1,
          whyText: why && !why.hidden ? why.textContent : '',
          statusText: (document.getElementById('tabs-status') || {}).textContent || '',
        };
      })()`);
      check('a failed tab is listed under "Could not run" with the browser error',
        failedView.failedRows === 1 && /could not inject/.test(failedView.rowText), failedView);
      check('the popup says the reason is also filed in Errors',
        /Settings → Errors/.test(failedView.whyText), failedView.whyText);
      conn.close();
    }

    /* ---------------- 9. the settings page shows it too ---------------- */
    console.log('\n━━━ 9. Settings → Autopilot — Run must explain a zero-tab result ━━━');
    {
      const optionsUrl = `chrome-extension://${extId}/options/options.html`;
      await fetch(`http://127.0.0.1:${CDP_PORT}/json/new?${encodeURIComponent(optionsUrl)}`, { method: 'PUT' });
      const target = await waitForTarget((t) => t.type === 'page' && t.url === optionsUrl, 15000);
      const conn = await cdpConnect(target.webSocketDebuggerUrl);
      await conn.send('Runtime.enable');
      await sleep(1500);
      const view = await evalIn(conn, `(async () => {
        const orig = extApi.runtime.sendMessage.bind(extApi.runtime);
        extApi.runtime.sendMessage = (msg) => {
          if (msg && msg.type === 'autopilot.run-all') {
            return Promise.resolve({
              ok: true, ran: 0, considered: 0, failed: 0, awaitingUser: 0, autoEnabled: false,
              reason: 'no runnable job tab among 1 open tab(s) — 1× not recognized as a job page (jobs.example.com)',
              skipped: [{ tabId: 3, title: 'Careers', host: 'jobs.example.com', reason: 'not recognized as a job page (jobs.example.com)' }],
              results: [],
            });
          }
          return orig(msg);
        };
        document.getElementById('ap-run').click();
        await new Promise((r) => setTimeout(r, 500));
        return {
          status: (document.getElementById('ap-status') || {}).textContent || '',
          detail: (document.getElementById('ap-run-detail') || {}).textContent || '',
          rows: document.querySelectorAll('#ap-run-detail .run-row').length,
        };
      })()`);
      check('the options page marks a zero-tab run as a failure, with the reason',
        /Nothing ran/i.test(view.status) && /not recognized as a job page/.test(view.status), view.status);
      check('it lists the skipped tab and why',
        view.rows >= 1 && /jobs\.example\.com/.test(view.detail), view);
      conn.close();
    }

    console.log('\n════════════════════════════════════════════════════════════');
    console.log(`  Results: ${passed} passed, ${failures} failed`);
    if (failures) {
      console.error('\n❌  AUTOPILOT E2E FAILED');
      process.exitCode = 1;
    } else {
      console.log('\n✅  ALL AUTOPILOT E2E CHECKS PASSED');
    }
  } catch (err) {
    console.error('\n💥  Runner error:', err && err.stack ? err.stack : err);
    process.exitCode = 1;
  } finally {
    if (swConn) swConn.close();
    if (browserConn) browserConn.close();
    try { chrome.kill(); } catch (_) {}
    try { siteServer.close(); siteServer.closeAllConnections && siteServer.closeAllConnections(); } catch (_) {}
    /* Chrome and its WebSockets keep the event loop alive; without this the
     * suite passes and then hangs, which made `npm run e2e` report failure. */
    setTimeout(() => process.exit(process.exitCode || 0), 400);
  }
}

main();

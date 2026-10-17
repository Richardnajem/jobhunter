#!/usr/bin/env node
/*
 * Login-wall end-to-end — real browser, real extension, real vault.
 *
 *   node tools/e2e-login.js
 *
 * Verifies the only path where JobHunter touches a password:
 *
 *   1. the page is recognised as a sign-in wall (login-status)
 *   2. autopilot REFUSES such a page and says why (it never types a password)
 *   3. a locked vault refuses to hand out credentials, with the reason
 *   4. after unlocking and saving, signing in fills username + password
 *      and does NOT press the site's sign-in button unless asked
 *   5. the password never appears in plaintext anywhere in extension storage,
 *      and never comes back in a response object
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
const SITE_PORT = 8761;
const CDP_PORT = 9431;
const CHROME = process.env.CHROME_PATH || 'C:/Program Files/Google/Chrome/Application/chrome.exe';
const FIXTURE = 'demo/fixtures/login/login-wall.html';
const SECRET = 'Sup3r-Secret-Pw!';   // distinctive so a storage scan can find it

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
      ws.onmessage = (ev) => {
        const msg = JSON.parse(ev.data);
        if (msg.id && pending.has(msg.id)) {
          const { resolve: res, reject: rej } = pending.get(msg.id);
          pending.delete(msg.id);
          if (msg.error) rej(new Error(msg.error.message));
          else res(msg.result);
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

/* Send a message to the CONTENT script of a tab. The worker cannot message
 * itself, but tabs.sendMessage is exactly what the popup uses for these. */
async function askContent(swConn, tabId, messageExpr) {
  return evalIn(swConn, `(async () => chrome.tabs.sendMessage(${Number(tabId)}, ${messageExpr}))()`);
}

/* Ask the background a vault question from a page's isolated world — a service
 * worker cannot message itself, and this is the same path the popup uses. */
async function askExtension(swConn, tabId, messageExpr) {
  return evalIn(swConn, `(async () => {
    const [r] = await chrome.scripting.executeScript({
      target: { tabId: ${Number(tabId)} },
      world: 'ISOLATED',
      func: (msg) => chrome.runtime.sendMessage(msg),
      args: [${messageExpr}],
    });
    return r && r.result;
  })()`);
}

/* ------------------------------- the suite ------------------------------- */

async function main() {
  console.log('\n🧪  Login wall end-to-end — vault, sign-in, autopilot refusal\n');

  if (!fs.existsSync(CHROME)) {
    console.error(`Browser not found at ${CHROME}. Set CHROME_PATH to run this suite.`);
    process.exit(1);
  }

  console.log('Building extension…');
  const { buildOnce, OUT } = require(path.join(ROOT, 'scripts', 'build.js'));
  buildOnce();

  const siteServer = await startSiteServer();
  console.log(`Login fixture on :${SITE_PORT}`);

  const userData = fs.mkdtempSync(path.join(os.tmpdir(), 'jaf-login-'));
  const browser = spawn(CHROME, [
    '--headless=new', '--disable-gpu', '--no-first-run', '--no-default-browser-check',
    '--user-data-dir=' + userData,
    `--remote-debugging-port=${CDP_PORT}`,
    '--remote-allow-origins=*', '--window-size=1280,900', 'about:blank',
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
        profile: { basics: { fullName: 'Ada Lovelace', email: 'ada@example.com' }, experiences: [], educations: [], resumeText: '' },
        settings: { autofill: { enabled: true, onLoad: false, overwrite: true, highlight: false, learn: false, autoAnswerAI: false }, llm: { enabled: false }, blockedSites: [], widgetPos: null },
        errors: [], tabRuns: [], tracker: [],
      });
      return true;
    })()`);

    /* ---------------- open the login wall ---------------- */
    const url = `http://127.0.0.1:${SITE_PORT}/${FIXTURE}`;
    await fetch(`http://127.0.0.1:${CDP_PORT}/json/new?${encodeURIComponent(url)}`, { method: 'PUT' });
    await waitForTarget((t) => t.type === 'page' && t.url.includes('login-wall.html'), 15000);
    let tabId = null;
    for (let i = 0; i < 40 && tabId == null; i++) {
      tabId = await evalIn(swConn, `(async () => {
        const tabs = await chrome.tabs.query({});
        const hit = tabs.find((t) => (t.url || '') === ${JSON.stringify(url)});
        return hit ? hit.id : null;
      })()`).catch(() => null);
      if (tabId == null) await sleep(300);
    }
    check('the login fixture tab is open', tabId != null, tabId);
    await sleep(1500);

    const pageTarget = await waitForTarget((t) => t.type === 'page' && t.url.includes('login-wall.html'), 15000);
    const pg = await cdpConnect(pageTarget.webSocketDebuggerUrl);
    await pg.send('Runtime.enable');
    const pageState = () => evalIn(pg, `({
      clicks: window.__clicks || [],
      submits: window.__submits || 0,
      typed: window.__filled || {},
      pwValue: document.getElementById('password').value,
    })`);

    /* ---------------- 1. recognised as a sign-in wall ---------------- */
    console.log('\n━━━ 1. The page is recognised as a sign-in wall ━━━');
    {
      const st = await askContent(swConn, tabId, `{ type: 'login-status' }`);
      check('login-status reports a sign-in form', st && st.isLogin === true, st);
      check('it found the username field', st && st.usernameFound === true, st);
      check('it found the sign-in button', st && st.submitFound === true, st);
    }

    /* ---------------- 2. autopilot refuses (never types passwords) ---------------- */
    console.log('\n━━━ 2. Autopilot must refuse a login wall, with the reason ━━━');
    {
      const res = await evalIn(swConn, `(async () => {
        const [r] = await chrome.scripting.executeScript({
          target: { tabId: ${Number(tabId)} },
          world: 'ISOLATED',
          func: () => globalThis.Autopilot.start({ force: true, mode: 'fill-and-step', settings: { enabled: true, learning: false } }),
        });
        return r && r.result;
      })()`);
      check('the run is refused', res && res.ok === false, res);
      check('the refusal names the login wall', /behind a login/i.test((res && res.error) || ''), res && res.error);
      check('the refusal says what to do instead', /log in|sign in/i.test((res && res.error) || ''), res && res.error);
      check('the refusal is filed for the Errors tab', res && res.phase === 'refused', res && res.phase);

      const state = await pageState();
      check('nothing was typed into the page', !state.typed.username && !state.typed.password, state.typed);
      check('the sign-in button was never pressed', state.submits === 0, state.submits);

      const errs = await evalIn(swConn, `(async () => (await chrome.storage.local.get(['errors'])).errors || [])()`);
      check('a preflight error names the login wall',
        errs.some((e) => e.stage === 'preflight' && /behind a login/i.test(e.message)),
        errs.map((e) => [e.stage, e.message]));
    }

    /* ---------------- 3. locked vault gives no secrets ---------------- */
    console.log('\n━━━ 3. A locked vault must not hand out credentials ━━━');
    {
      const status = await askExtension(swConn, tabId, `{ type: 'vault.status' }`);
      check('the vault starts empty and locked', status && status.locked === true && status.exists === false, status);

      const attempt = await askExtension(swConn, tabId, `{ type: 'vault.login', payload: { tabId: ${Number(tabId)} } }`);
      check('signing in without a vault fails', attempt && attempt.ok === false, attempt);
      check('and says the vault must be unlocked first',
        /locked/i.test((attempt && attempt.error) || ''), attempt && attempt.error);

      const state = await pageState();
      check('still nothing typed into the page', state.pwValue === '' && !state.typed.password, state);
    }

    /* ---------------- 4. unlock + save + sign in ---------------- */
    console.log('\n━━━ 4. Unlocked vault: fills the form, submits only when asked ━━━');
    {
      const unlocked = await askExtension(swConn, tabId, `{ type: 'vault.unlock', payload: { passphrase: 'test-passphrase' } }`);
      check('the vault unlocks', unlocked && unlocked.ok === true, unlocked);

      const saved = await askExtension(swConn, tabId,
        `{ type: 'vault.save', payload: { host: '127.0.0.1', username: 'ada@example.com', password: ${JSON.stringify(SECRET)} } }`);
      check('the login is saved', saved && saved.ok === true, saved);
      check('the saved row does not echo the password', !!(saved && saved.entry) && saved.entry.password === undefined, saved && saved.entry);

      const locked = await askExtension(swConn, tabId, `{ type: 'vault.lock' }`);
      check('locking the vault works', locked && locked.ok === true, locked);
      const relocked = await askExtension(swConn, tabId, `{ type: 'vault.login', payload: { tabId: ${Number(tabId)} } }`);
      check('a locked vault still refuses after having saved data', relocked && relocked.ok === false, relocked);

      const unlocked2 = await askExtension(swConn, tabId, `{ type: 'vault.unlock', payload: { passphrase: 'test-passphrase' } }`);
      check('re-unlocking with the passphrase works', unlocked2 && unlocked2.ok === true, unlocked2);

      const fillOnly = await askExtension(swConn, tabId, `{ type: 'vault.login', payload: { tabId: ${Number(tabId)}, submit: false } }`);
      check('signing in reports success', fillOnly && fillOnly.ok === true, fillOnly);
      check('it filled the username', fillOnly && fillOnly.usernameFilled === true, fillOnly);
      check('it filled the password', fillOnly && fillOnly.passwordFilled === true, fillOnly);
      check('it did NOT press sign-in (submit was not requested)', fillOnly && fillOnly.submitted === false, fillOnly);
      check('the response never contains the password', !JSON.stringify(fillOnly).includes(SECRET), fillOnly);

      const afterFill = await pageState();
      check('the page holds the typed username', afterFill.typed.username === 'ada@example.com', afterFill.typed);
      check('the page holds the typed password', afterFill.pwValue === SECRET, afterFill.pwValue ? '(set)' : afterFill);
      check('the sign-in button is still untouched', afterFill.submits === 0, afterFill.submits);

      const withSubmit = await askExtension(swConn, tabId, `{ type: 'vault.login', payload: { tabId: ${Number(tabId)}, submit: true } }`);
      check('signing in with submit presses the button', withSubmit && withSubmit.submitted === true, withSubmit);
      const afterSubmit = await pageState();
      check('the site received exactly one sign-in press', afterSubmit.submits === 1, afterSubmit.submits);
      check('the page moved on to the signed-in state',
        (await evalIn(pg, `!document.getElementById('welcome').hidden`)) === true);
      check('the response still never contains the password', !JSON.stringify(withSubmit).includes(SECRET), withSubmit);

      /* ---------------- 5. secrets never sit in plaintext ---------------- */
      console.log('\n━━━ 5. The password is never stored in plaintext ━━━');
      const dump = await evalIn(swConn, `(async () => JSON.stringify(await chrome.storage.local.get(null)))()`);
      /* Report *which* key leaks it — a bare "contains secret" failure is not
       * actionable, and the key names what has to change. */
      const leakedKeys = await evalIn(swConn, `(async () => {
        const all = await chrome.storage.local.get(null);
        return Object.keys(all).filter((k) => JSON.stringify(all[k]).includes(${JSON.stringify(SECRET)}));
      })()`);
      check('extension storage contains no plaintext password',
        Array.isArray(leakedKeys) && leakedKeys.length === 0, leakedKeys);
      check('the vault blob is present and encrypted', /"credentials"/.test(String(dump)) && /"cipher"/.test(String(dump)));
      const session = await evalIn(swConn, `(async () => JSON.stringify(await chrome.storage.session.get(null)))()`);
      check('the session holds only the key, never the password',
        /vaultKey/.test(String(session)) && !String(session).includes(SECRET));
    }

    pg.close();

    console.log('\n════════════════════════════════════════════════════════════');
    console.log(`  Results: ${passed} passed, ${failures} failed`);
    if (failures) {
      console.error('\n❌  LOGIN E2E FAILED');
      process.exitCode = 1;
    } else {
      console.log('\n✅  ALL LOGIN E2E CHECKS PASSED');
    }
  } catch (err) {
    console.error('\n💥  Runner error:', err && err.stack ? err.stack : err);
    process.exitCode = 1;
  } finally {
    if (swConn) swConn.close();
    if (browserConn) browserConn.close();
    try { browser.kill(); } catch (_) {}
    try { siteServer.close(); siteServer.closeAllConnections && siteServer.closeAllConnections(); } catch (_) {}
    setTimeout(() => process.exit(process.exitCode || 0), 400);
  }
}

main();

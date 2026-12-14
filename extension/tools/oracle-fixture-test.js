#!/usr/bin/env node
/*
 * Oracle-HCM-style E2E: loads demo/demo-oracle.html (JET-like web components
 * with open shadow roots, a readOnly masked date input, a combobox, and a
 * T&C checkbox inside a shadow root) and verifies the extension fills all of
 * them from the CV.
 *
 *   node tools/oracle-fixture-test.js
 */
'use strict';

const { spawn } = require('child_process');
const fs = require('fs');
const os = require('os');
const path = require('path');
const http = require('http');

const ROOT = path.join(__dirname, '..');
const SITE_PORT = 8742;
const CDP_PORT = 9413;
const CHROME = process.env.CHROME_PATH || 'C:/Program Files/Google/Chrome/Application/chrome.exe';
const FORM_URL = `http://127.0.0.1:${SITE_PORT}/demo/demo-oracle.html`;

let failures = 0;
function check(name, cond, extra) {
  if (cond) console.log(`  PASS  ${name}`);
  else {
    failures++;
    console.error(`  FAIL  ${name}${extra !== undefined ? ' — ' + JSON.stringify(extra) : ''}`);
  }
}

function startSiteServer() {
  const mime = { '.html': 'text/html', '.js': 'text/javascript', '.css': 'text/css' };
  const server = http.createServer((req, res) => {
    const urlPath = decodeURIComponent((req.url || '/').split('?')[0]);
    const rel = urlPath === '/' ? 'index.html' : urlPath.replace(/^\/+/, '');
    const file = path.join(ROOT, rel);
    if (!file.startsWith(ROOT) || !fs.existsSync(file) || fs.statSync(file).isDirectory()) {
      res.writeHead(404); res.end('not found'); return;
    }
    res.writeHead(200, { 'Content-Type': mime[path.extname(file)] || 'application/octet-stream' });
    fs.createReadStream(file).pipe(res);
  });
  return new Promise((resolve) => server.listen(SITE_PORT, '127.0.0.1', () => resolve(server)));
}

function cdpConnect(wsUrl) {
  return new Promise((resolve, reject) => {
    const ws = new WebSocket(wsUrl);
    ws.onopen = () => {
      let id = 0;
      const pending = new Map();
      ws.onmessage = (ev) => {
        const msg = JSON.parse(ev.data);
        if (msg.id && pending.has(msg.id)) {
          const p = pending.get(msg.id);
          pending.delete(msg.id);
          if (msg.error) p.reject(new Error(JSON.stringify(msg.error)));
          else p.resolve(msg.result);
        }
      };
      const send = (method, params) => new Promise((res, rej) => {
        const mid = ++id;
        pending.set(mid, { resolve: res, reject: rej });
        ws.send(JSON.stringify({ id: mid, method, params: params || {} }));
      });
      resolve({ ws, send });
    };
    ws.onerror = (e) => reject(new Error('CDP connect failed: ' + (e.message || e)));
  });
}

async function getTargets() {
  return (await fetch(`http://127.0.0.1:${CDP_PORT}/json/list`)).json();
}
async function waitForTarget(predicate, ms = 15000) {
  const t0 = Date.now();
  while (Date.now() - t0 < ms) {
    const list = await getTargets().catch(() => []);
    const hit = list.find(predicate);
    if (hit) return hit;
    await new Promise((r) => setTimeout(r, 300));
  }
  throw new Error('target not found');
}
async function evalIn(conn, expression) {
  const r = await conn.send('Runtime.evaluate', { expression, awaitPromise: true, returnByValue: true });
  if (r.exceptionDetails) {
    throw new Error('eval failed: ' + JSON.stringify(r.exceptionDetails.exception && r.exceptionDetails.exception.description || r.exceptionDetails.text));
  }
  return r.result && r.result.value;
}
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

async function main() {
  console.log('Building extension…');
  const { buildOnce, OUT } = require(path.join(ROOT, 'scripts', 'build.js'));
  buildOnce();

  const siteServer = await startSiteServer();
  const userData = fs.mkdtempSync(path.join(os.tmpdir(), 'jaf-oracle-fix-'));
  const chrome = spawn(CHROME, [
    '--headless=new', '--disable-gpu', '--no-first-run', '--no-default-browser-check',
    '--user-data-dir=' + userData,
    `--remote-debugging-port=${CDP_PORT}`,
    '--remote-allow-origins=*', '--window-size=1280,1000', 'about:blank',
  ], { stdio: 'ignore' });

  try {
    await waitForTarget((t) => t.type === 'page', 20000);
    const version = await (await fetch(`http://127.0.0.1:${CDP_PORT}/json/version`)).json();
    const browserConn = await cdpConnect(version.webSocketDebuggerUrl);
    const { id: extId } = await browserConn.send('Extensions.loadUnpacked', { path: OUT });
    await sleep(800);

    const sw = await waitForTarget((t) => t.type === 'service_worker' && t.url.includes(extId));
    const swConn = await cdpConnect(sw.webSocketDebuggerUrl);
    await swConn.send('Runtime.enable');
    const PROFILE = {
      basics: {
        fullName: 'Richard Najem', firstName: 'Richard', lastName: 'Najem',
        email: 'richard.najem4@gmail.com', phone: '+971 54 192 1269',
        city: 'Abu Dhabi', country: 'United Arab Emirates', location: 'Abu Dhabi, UAE',
        startDate: 'Immediately',
      },
      experiences: [], educations: [], resumeText: '',
    };
    await evalIn(swConn, `(async () => {
      await chrome.storage.local.set({ profile: ${JSON.stringify(PROFILE)}, settings: { autofill: { enabled: true, onLoad: true, jobPagesOnly: false, overwrite: false, highlight: true, learn: true, autoAnswerAI: false }, llm: { enabled: false }, blockedSites: [], widgetPos: null } });
      return true;
    })()`);

    console.log('Opening Oracle-style fixture…');
    await fetch(`http://127.0.0.1:${CDP_PORT}/json/new?${encodeURIComponent(FORM_URL)}`, { method: 'PUT' });
    const page = await waitForTarget((t) => t.type === 'page' && t.url.startsWith(FORM_URL));
    const pg = await cdpConnect(page.webSocketDebuggerUrl);
    await pg.send('Runtime.enable');
    await pg.send('Page.enable');
    await sleep(5000); // content script init + auto-fill

    const state = await evalIn(pg, `(() => {
      const g = (id) => document.getElementById(id);
      const inner = (id) => { const h = g(id); return h && h.shadowRoot ? h.shadowRoot.querySelector('input') : null; };
      return {
        widget: !!document.getElementById('jaf-root'),
        email: g('emailField') ? g('emailField').value : null,
        date: g('startDate') ? g('startDate').value : null,
        dateInner: inner('startDate') ? inner('startDate').value : null,
        dateInnerRO: inner('startDate') ? inner('startDate').readOnly : null,
        country: g('countryField') ? g('countryField').value : null,
        terms: g('termsBox') ? g('termsBox').checked : null,
        rows: document.getElementById('jaf-root')
          ? Array.from(document.querySelectorAll('#jaf-root .jaf-row')).map((r) => (r.querySelector('.jaf-badge') || {}).textContent + ':' + (r.querySelector('.jaf-row-label') || {}).textContent)
          : [],
      };
    })()`);
    const logs = await evalIn(swConn, `chrome.storage.local.get('jafLogs').then((r) => (r.jafLogs || []).slice(-25).map((l) => l.level + ': ' + l.msg))`);
    console.log('logs:', JSON.stringify(logs, null, 1));

    check('widget injected', state.widget);
    check('email filled (shadow DOM)', state.email === 'richard.najem4@gmail.com', { email: state.email, rows: state.rows });

    // Direct probe: invoke the detector's fillElement on the masked date
    // input inside the shadow root, in the page context.
    const probe = await evalIn(pg, `(() => {
      const h = document.getElementById('startDate');
      const inp = h && h.shadowRoot ? h.shadowRoot.querySelector('input') : null;
      if (!inp) return { err: 'no inner input' };
      const D = window.DetectorLib || globalThis.DetectorLib || (typeof DetectorLib !== 'undefined' ? DetectorLib : null);
      if (!D) return { err: 'no DetectorLib global' };
      const isDate = D.isDateField ? D.isDateField(inp) : 'n/a';
      const isPk = D.isPicker(inp);
      const r = D.fillElement(inp, 'Immediately');
      return { isDate, isPk, r, inner: inp.value, host: h.value };
    })()`);
    console.log('probe:', JSON.stringify(probe));
    check('masked date filled (mm/dd/yy, readOnly)', state.date && /^\d{2}\/\d{2}\/\d{2}$/.test(state.date), { date: state.date, rows: state.rows });
    check('country selected (combobox)', state.country === 'United Arab Emirates', { country: state.country, rows: state.rows });
    check('T&C checkbox checked (shadow DOM)', state.terms === true, { terms: state.terms, rows: state.rows });

    console.log(`\n${failures === 0 ? '✅ ALL ORACLE-FIXTURE CHECKS PASSED' : '❌ ' + failures + ' CHECK(S) FAILED'}`);
  } finally {
    chrome.kill();
    siteServer.close();
    await sleep(2000);
    try { fs.rmSync(userData, { recursive: true, force: true }); } catch (e) {}
  }
  process.exit(failures === 0 ? 0 : 1);
}

main().catch((e) => {
  console.error('Oracle fixture test crashed:', e && e.stack || e);
  process.exit(1);
});

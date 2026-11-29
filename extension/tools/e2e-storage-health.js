/*
 * Storage health E2E: a failed save must reach the user.
 *
 * StorageLib.set() reports failures instead of swallowing them, but a page's
 * own list dies with the tab, so a report must cross into the worker (which
 * merges it and mirrors it to storage.session), and both surfaces must render
 * it: Settings → Data ("Storage health") and the popup's warning line. This
 * suite drives those three hops in a real browser with a throwaway profile.
 *
 *   node tools/e2e-storage-health.js
 */
'use strict';
const fs = require('fs');
const os = require('os');
const path = require('path');
const { spawn } = require('child_process');

const ROOT = path.join(__dirname, '..');
const OUT = path.join(ROOT, 'dist', 'extension');
const CHROME = process.env.CHROME_PATH || 'C:/Program Files/Google/Chrome/Application/chrome.exe';
const CDP = 9334;
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

function cdpConnect(wsUrl) {
  return new Promise((resolve, reject) => {
    const ws = new WebSocket(wsUrl);
    ws.onopen = () => {
      let id = 0; const pending = new Map();
      ws.onmessage = (ev) => {
        const m = JSON.parse(ev.data);
        if (m.id && pending.has(m.id)) { const p = pending.get(m.id); pending.delete(m.id); m.error ? p.reject(new Error(JSON.stringify(m.error))) : p.resolve(m.result); }
      };
      resolve({ ws, send: (method, params) => new Promise((res, rej) => { const mid = ++id; pending.set(mid, { resolve: res, reject: rej }); ws.send(JSON.stringify({ id: mid, method, params: params || {} })); }) });
    };
    ws.onerror = (e) => reject(new Error(String(e.message || e)));
  });
}
const targets = async () => (await fetch(`http://127.0.0.1:${CDP}/json/list`)).json();
async function waitForTarget(p, ms = 20000) {
  const t0 = Date.now();
  while (Date.now() - t0 < ms) { const hit = (await targets().catch(() => [])).find(p); if (hit) return hit; await sleep(300); }
  throw new Error('target not found');
}
async function evalIn(conn, expr) {
  const r = await conn.send('Runtime.evaluate', { expression: expr, awaitPromise: true, returnByValue: true });
  if (r.exceptionDetails) throw new Error(JSON.stringify(r.exceptionDetails).slice(0, 400));
  return r.result && r.result.value;
}

(async () => {
  console.log('\nStorage health — a failed save must reach the user\n');
  console.log('Building extension…');
  require(path.join(ROOT, 'scripts', 'build.js')).buildOnce();

  const userData = fs.mkdtempSync(path.join(os.tmpdir(), 'jaf-health-'));
  const chrome = spawn(CHROME, ['--headless=new', '--disable-gpu', '--no-first-run', '--no-default-browser-check',
    '--user-data-dir=' + userData, `--remote-debugging-port=${CDP}`, '--remote-allow-origins=*', '--window-size=1280,900', 'about:blank'], { stdio: 'ignore' });
  let failed = 0;
  const check = (name, ok, extra) => { console.log(`${ok ? '  ✅ ' : '  ❌ '} ${name}${ok || extra === undefined ? '' : ' — ' + JSON.stringify(extra)}`); if (!ok) failed++; };
  try {
    await waitForTarget((t) => t.type === 'page');
    const version = await (await fetch(`http://127.0.0.1:${CDP}/json/version`)).json();
    const browser = await cdpConnect(version.webSocketDebuggerUrl);
    const { id: extId } = await browser.send('Extensions.loadUnpacked', { path: OUT });
    await sleep(900);
    const sw = await waitForTarget((t) => t.type === 'service_worker' && t.url.includes(extId));
    const swConn = await cdpConnect(sw.webSocketDebuggerUrl);
    await swConn.send('Runtime.enable');
    await swConn.send('Runtime.evaluate', { expression: '1' });

    // Settings → Data
    await fetch(`http://127.0.0.1:${CDP}/json/new?${encodeURIComponent(`chrome-extension://${extId}/options/options.html`)}`, { method: 'PUT' });
    const opt = await waitForTarget((t) => t.type === 'page' && t.url.includes('/options/options.html'));
    const optConn = await cdpConnect(opt.webSocketDebuggerUrl);
    await optConn.send('Runtime.enable');
    await sleep(1500);

    // No failures yet: the panel must say so.
    const clean = await evalIn(optConn, `(async () => {
      document.querySelector('.tab[data-tab="data"]').click();
      await new Promise((r) => setTimeout(r, 900));
      return { summary: document.getElementById('health-summary').textContent, rows: document.querySelectorAll('#health-list .log-entry').length };
    })()`);
    check('no failures → "All writes succeeded"', /All writes succeeded/.test(clean.summary) && clean.rows === 0, clean);

    // Seed a failure exactly the way a content script reports one: a message
    // from a page context to the worker.
    await evalIn(optConn, `chrome.runtime.sendMessage({ type: 'storage-write-failed', payload: { at: Date.now(), message: 'QUOTA_BYTES quota exceeded (seeded)' } }).then(() => true)`);
    await sleep(700);
    const report = await evalIn(optConn, `chrome.runtime.sendMessage({ type: 'storage-health' })`);
    check('worker merges the reported failure', report && report.ok === false && report.failures.length >= 1, report);
    const data = await evalIn(optConn, `(async () => {
      document.getElementById('health-refresh').click();
      await new Promise((r) => setTimeout(r, 900));
      return {
        summary: document.getElementById('health-summary').textContent,
        cls: document.getElementById('health-summary').className,
        rows: document.querySelectorAll('#health-list .log-entry').length,
        rowText: (document.querySelector('#health-list .log-entry') || {}).textContent || '',
      };
    })()`);
    check('options Data tab shows the failure', /1 failed write/.test(data.summary), data);
    check('options summary is styled as an error', /err/.test(data.cls), data.cls);
    check('options lists the failure with its message', data.rows === 1 && /quota/i.test(data.rowText), data);

    // Popup
    await fetch(`http://127.0.0.1:${CDP}/json/new?${encodeURIComponent(`chrome-extension://${extId}/popup/popup.html`)}`, { method: 'PUT' });
    const pop = await waitForTarget((t) => t.type === 'page' && t.url.includes('/popup/popup.html'));
    const popConn = await cdpConnect(pop.webSocketDebuggerUrl);
    await popConn.send('Runtime.enable');
    await sleep(1800);
    const banner = await evalIn(popConn, `(() => {
      const b = document.getElementById('storage-warning');
      return { hidden: b.hidden, text: (document.getElementById('storage-warning-text') || {}).textContent || '' };
    })()`);
    check('popup shows the warning line', banner.hidden === false && /failed/.test(banner.text), banner);

    /* An MV3 worker is torn down after ~30 s idle: without the session mirror a
     * failure recorded before a restart would be gone by the time the user opens
     * Settings. Prove the durable copy exists. */
    const mirrored = await evalIn(optConn, `chrome.storage.session.get(['storageFailureLog']).then((r) => (r.storageFailureLog || []).length)`);
    check('the failure survives a worker restart (storage.session mirror)', mirrored >= 1, mirrored);
  } finally {
    try { chrome.kill(); } catch (_) {}
  }
  console.log(failed ? `\n❌ ${failed} failed` : '\n✅ storage health OK');
  process.exit(failed ? 1 : 0);
})().catch((e) => { console.error(e); process.exit(1); });

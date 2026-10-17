#!/usr/bin/env node
/*
 * Dump the extension's real row classification for one fixture:
 *   node tools/dump-rows.js demo/fixtures/form-workday.html
 */
'use strict';
const { spawn } = require('child_process');
const fs = require('fs');
const os = require('os');
const path = require('path');
const http = require('http');

const ROOT = path.join(__dirname, '..');
const SITE_PORT = 8744;
const CDP_PORT = 9416;
const CHROME = process.env.CHROME_PATH || 'C:/Program Files/Google/Chrome/Application/chrome.exe';
const fixtureFile = process.argv[2] || 'demo/fixtures/form-workday.html';

function startSiteServer() {
  const mime = { '.html': 'text/html', '.js': 'text/javascript', '.css': 'text/css', '.pdf': 'application/pdf' };
  const server = http.createServer((req, res) => {
    const rel = decodeURIComponent((req.url || '/').split('?')[0]).replace(/^\/+/, '');
    const file = path.join(ROOT, rel);
    if (!file.startsWith(ROOT) || !fs.existsSync(file) || fs.statSync(file).isDirectory()) { res.writeHead(404); res.end('nf'); return; }
    res.writeHead(200, { 'Content-Type': mime[path.extname(file)] || 'application/octet-stream' });
    fs.createReadStream(file).pipe(res);
  });
  return new Promise((resolve) => server.listen(SITE_PORT, '127.0.0.1', () => resolve(server)));
}
function cdpConnect(wsUrl) {
  return new Promise((resolve, reject) => {
    const ws = new WebSocket(wsUrl);
    ws.onopen = () => {
      let id = 0; const pending = new Map();
      ws.onmessage = (ev) => {
        const msg = JSON.parse(ev.data);
        if (msg.id && pending.has(msg.id)) { const p = pending.get(msg.id); pending.delete(msg.id); msg.error ? p.reject(new Error(JSON.stringify(msg.error))) : p.resolve(msg.result); }
      };
      resolve({ ws, send: (method, params) => new Promise((res, rej) => { const mid = ++id; pending.set(mid, { resolve: res, reject: rej }); ws.send(JSON.stringify({ id: mid, method, params: params || {} })); }) });
    };
    ws.onerror = (e) => reject(new Error('CDP failed'));
  });
}
async function getTargets() { return (await fetch(`http://127.0.0.1:${CDP_PORT}/json/list`)).json(); }
async function waitForTarget(pred, ms = 15000) {
  const t0 = Date.now();
  while (Date.now() - t0 < ms) { const l = await getTargets().catch(() => []); const h = l.find(pred); if (h) return h; await new Promise((r) => setTimeout(r, 300)); }
  throw new Error('target not found');
}
async function evalIn(conn, expression) {
  const r = await conn.send('Runtime.evaluate', { expression, awaitPromise: true, returnByValue: true });
  if (r.exceptionDetails) throw new Error(JSON.stringify(r.exceptionDetails.exception && r.exceptionDetails.exception.description || r.exceptionDetails));
  return r.result && r.result.value;
}
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

async function main() {
  const siteServer = await startSiteServer();
  const userData = fs.mkdtempSync(path.join(os.tmpdir(), 'jaf-dump-'));
  const chrome = spawn(CHROME, ['--headless=new', '--disable-gpu', '--no-first-run', '--user-data-dir=' + userData, `--remote-debugging-port=${CDP_PORT}`, '--remote-allow-origins=*', '--window-size=1400,1000', 'about:blank'], { stdio: 'ignore' });
  try {
    await waitForTarget((t) => t.type === 'page', 20000);
    const version = await (await fetch(`http://127.0.0.1:${CDP_PORT}/json/version`)).json();
    const browserConn = await cdpConnect(version.webSocketDebuggerUrl);
    await browserConn.send('Extensions.loadUnpacked', { path: path.join(ROOT, 'dist', 'extension') });
    await sleep(800);
    const url = `http://127.0.0.1:${SITE_PORT}/${fixtureFile}`;
    await fetch(`http://127.0.0.1:${CDP_PORT}/json/new?${encodeURIComponent(url)}`, { method: 'PUT' });
    const page = await waitForTarget((t) => t.type === 'page' && t.url.includes(fixtureFile.split('/').pop()));
    const pg = await cdpConnect(page.webSocketDebuggerUrl);
    await pg.send('Runtime.enable');
    await sleep(3000);
    for (const f of ['lib/schema.js', 'content/detector.js']) {
      await evalIn(pg, fs.readFileSync(path.join(ROOT, f), 'utf8'));
    }
    const rows = await evalIn(pg, `(() => {
      const D = globalThis.DetectorLib;
      const S = globalThis.SchemaLib;
      const ctx = { profile: { basics: {} }, memory: [] };
      const out = [];
      const dump = (r, tag) => {
        out.push({
          tag,
          id: (r.el && (r.el.id || r.el.name)) || (r.radios && r.radios[0].name) || (r.boxes && r.boxes[0].el.name) || '?',
          label: (r.label || '').slice(0, 60),
          kind: r.kind, key: r.profileKey || '', sens: !!r.sensitive,
        });
      };
      for (const el of D.collectCandidates(document)) dump(D.classify(el, ctx), el.tagName + (el.type ? ':' + el.type : ''));
      for (const g of D.collectRadioGroups(document, ctx)) dump(g, 'radio-group');
      for (const g of D.collectCheckboxGroups(document, ctx)) dump(g, 'checkbox-group');
      return out;
    })()`);
    for (const r of rows) {
      console.log(
        String(r.kind).padEnd(12),
        String(r.key || '-').padEnd(18),
        String(r.tag).padEnd(16),
        (r.sens ? '[sens] ' : '') + JSON.stringify(r.id) + '  «' + r.label + '»'
      );
    }
    console.log('\\nTOTAL rows:', rows.length);
  } finally {
    chrome.kill(); siteServer.close(); await sleep(1500);
    try { fs.rmSync(userData, { recursive: true, force: true }); } catch (_) {}
  }
  process.exit(0);
}
main().catch((e) => { console.error('dump crashed', e); process.exit(1); });

#!/usr/bin/env node
/* Probe one fixture: dump the extension's row classification for it. */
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
const fixtureFile = process.argv[2] || 'demo/fixtures/form-profile-details.html';

function startSiteServer() {
  const mime = { '.html': 'text/html', '.js': 'text/javascript', '.css': 'text/css', '.pdf': 'application/pdf' };
  const server = http.createServer((req, res) => {
    const urlPath = decodeURIComponent((req.url || '/').split('?')[0]);
    const rel = urlPath === '/' ? 'index.html' : urlPath.replace(/^\/+/, '');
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
  if (r.exceptionDetails) throw new Error(JSON.stringify(r.exceptionDetails));
  return r.result && r.result.value;
}
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

async function main() {
  const siteServer = await startSiteServer();
  const userData = fs.mkdtempSync(path.join(os.tmpdir(), 'jaf-probe-'));
  const chrome = spawn(CHROME, ['--headless=new', '--disable-gpu', '--no-first-run', '--user-data-dir=' + userData, `--remote-debugging-port=${CDP_PORT}`, '--remote-allow-origins=*', '--window-size=1400,1000', 'about:blank'], { stdio: 'ignore' });
  try {
    await waitForTarget((t) => t.type === 'page', 20000);
    const version = await (await fetch(`http://127.0.0.1:${CDP_PORT}/json/version`)).json();
    const browserConn = await cdpConnect(version.webSocketDebuggerUrl);
    const { id: extId } = await browserConn.send('Extensions.loadUnpacked', { path: path.join(ROOT, 'dist', 'extension') });
    await sleep(800);
    const sw = await waitForTarget((t) => t.type === 'service_worker' && t.url.includes(extId));
    const swConn = await cdpConnect(sw.webSocketDebuggerUrl);
    const PROFILE = {
      basics: {
        fullName: 'Richard Najem', firstName: 'Richard', lastName: 'Najem',
        email: 'richard.najem4@gmail.com', phone: '+971 54 192 1269',
        city: 'Abu Dhabi', country: 'United Arab Emirates', location: 'Abu Dhabi, UAE',
        portfolio: 'https://richardnajem.com', website: 'https://richardnajem.com',
        linkedin: 'https://linkedin.com/in/richard-najem',
        currentTitle: 'Senior Operations & Admin Specialist',
        currentEmployer: 'Salient Fidelity Real Estate LLC',
        salaryExpectation: '20,000 AED', startDate: 'Immediately', noticePeriod: '1 month',
        citizenship: 'Yes', visaSponsorship: 'No',
        summary: 'Efficiency-Driven Operations & IT Specialist with 6+ years of experience.',
        skills: 'Operations Management, B2B Sales', degree: 'B.S.',
        school: 'Lebanese American University',
      },
      experiences: [{ company: 'Kangaroo Rewards', title: 'Senior Sales Consultant', startDate: '2024-11', endDate: '2025-07', description: 'Led B2B sales operations.' }],
      educations: [{ school: 'Lebanese American University', degree: 'B.S.', field: 'Biology', startDate: '2020', endDate: '2025' }],
      resumeText: 'Richard Najem — Senior Operations & Admin Specialist. Dear Hiring Manager, I bring 6+ years of experience.',
    };
    await evalIn(swConn, `(async () => {
      await chrome.storage.local.set({ profile: ${JSON.stringify(PROFILE)}, settings: { autofill: { enabled: true, onLoad: true, jobPagesOnly: false, overwrite: true, highlight: true, learn: true, autoAnswerAI: false }, llm: { enabled: false }, blockedSites: [], widgetPos: null } });
      return true;
    })()`);
    const url = `http://127.0.0.1:${SITE_PORT}/${fixtureFile}`;
    await fetch(`http://127.0.0.1:${CDP_PORT}/json/new?${encodeURIComponent(url)}`, { method: 'PUT' });
    const page = await waitForTarget((t) => t.type === 'page' && t.url.includes(fixtureFile.split('/').pop()));
    const pg = await cdpConnect(page.webSocketDebuggerUrl);
    await pg.send('Runtime.enable');
    await sleep(5000);
    // Content scripts run in an isolated world — inject the libs into the
    // main world so we can probe them with Runtime.evaluate.
    for (const f of ['lib/schema.js', 'lib/prompt.js', 'content/detector.js']) {
      const src = fs.readFileSync(path.join(ROOT, f), 'utf8');
      await evalIn(pg, src);
    }
    const probe = await evalIn(pg, `(() => {
      const D = globalThis.DetectorLib;
      const S = globalThis.SchemaLib;
      const ctx = { profile: null, memory: [] };
      const rows = [];
      const scopes = [document];
      const walk = (root) => { for (const el of root.querySelectorAll('*')) if (el.shadowRoot) { scopes.push(el.shadowRoot); walk(el.shadowRoot); } };
      walk(document);
      for (const sc of scopes) {
        for (const el of sc.querySelectorAll('input, textarea, select')) {
          if (['hidden','submit','button','file','checkbox','radio'].includes((el.type||'').toLowerCase())) continue;
          if (el.disabled) continue;
          const label = D.getLabelFor(el);
          const res = S.classifyLabel(label, el.getAttribute('autocomplete')||'', []);
          rows.push({ id: el.id || el.name, tag: el.tagName, label, kind: res.kind, key: res.profileKey || '', value: el.value || '' });
        }
      }
      return rows;
    })()`);
    console.log(JSON.stringify(probe, null, 1));
    const logs = await evalIn(swConn, `chrome.storage.local.get('jafLogs').then((r) => (r.jafLogs || []).slice(-25).map((l) => l.level + ': ' + l.msg))`);
    console.log('LOGS:', JSON.stringify(logs, null, 1));
    await pg.ws.close ? pg.ws.close() : null;
  } finally {
    chrome.kill(); siteServer.close(); await sleep(1500);
    try { fs.rmSync(userData, { recursive: true, force: true }); } catch (_) {}
  }
  process.exit(0);
}
main().catch((e) => { console.error('probe crashed', e); process.exit(1); });

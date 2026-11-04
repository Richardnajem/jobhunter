#!/usr/bin/env node
/*
 * Real-site smoke test: load the extension on a LIVE production job page and
 * report what it detects, fills, and why anything is skipped — using the
 * extension's own persistent jafLogs.
 *
 *   node tools/live-test.js [url]            (default: BambooHR careers page)
 *
 * Read-only with respect to the page: it never clicks Submit, and it fills
 * with the locally seeded profile only if --fill is passed.
 */
'use strict';

const { spawn } = require('child_process');
const fs = require('fs');
const os = require('os');
const path = require('path');
const http = require('http');

const ROOT = path.join(__dirname, '..');
const CDP_PORT = 9417;
const CHROME = process.env.CHROME_PATH || 'C:/Program Files/Google/Chrome/Application/chrome.exe';

const TARGET_URL = process.argv[2] && !process.argv[2].startsWith('--')
  ? process.argv[2]
  : 'https://contextlabs.bamboohr.com/careers/186?source=aWQ9MjA%3D';
const DO_FILL = process.argv.includes('--fill');
const DO_RUN = process.argv.includes('--run');

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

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
    ws.onerror = () => reject(new Error('CDP failed'));
  });
}
async function getTargets() { return (await fetch(`http://127.0.0.1:${CDP_PORT}/json/list`)).json(); }
async function waitForTarget(pred, ms = 30000) {
  const t0 = Date.now();
  while (Date.now() - t0 < ms) { const l = await getTargets().catch(() => []); const h = l.find(pred); if (h) return h; await sleep(300); }
  throw new Error('target not found');
}
async function evalIn(conn, expression) {
  const r = await conn.send('Runtime.evaluate', { expression, awaitPromise: true, returnByValue: true });
  if (r.exceptionDetails) throw new Error('eval: ' + JSON.stringify(r.exceptionDetails).slice(0, 300));
  return r.result && r.result.value;
}

const PROFILE = {
  basics: {
    fullName: 'Richard Najem', firstName: 'Richard', lastName: 'Najem',
    email: 'richard.najem4@gmail.com', phone: '+971 54 192 1269',
    city: 'Abu Dhabi', country: 'United Arab Emirates', location: 'Abu Dhabi, UAE',
    portfolio: 'https://richardnajem.com', website: 'https://richardnajem.com',
    linkedin: 'https://linkedin.com/in/richard-najem', github: 'https://github.com/richard-najem',
    currentTitle: 'Senior Operations & Admin Specialist',
    currentEmployer: 'Salient Fidelity Real Estate LLC',
    desiredTitle: 'Operations Manager',
    salaryExpectation: '20,000 AED', startDate: 'Immediately', noticePeriod: '1 month',
    citizenship: 'Yes', visaSponsorship: 'No', howHeard: 'LinkedIn',
    gender: 'Male', veteranStatus: 'I am not a veteran',
    summary: 'Efficiency-Driven Operations & IT Specialist with 6+ years of experience.',
    skills: 'Operations Management, B2B Sales, Lean Six Sigma',
    degree: 'B.S.', school: 'Lebanese American University', major: 'Biology (Pre-Med)',
    experience: 'Operations Coordinator at Salient Fidelity (2025-09 to present); Senior Sales Consultant at Kangaroo Rewards (2024-11 to 2025-07).',
    languages: 'English (Fluent), Arabic (Native)',
    headline: 'Senior Operations & Admin Specialist',
  },
  experiences: [{ company: 'Kangaroo Rewards', title: 'Senior Sales Consultant', startDate: '2024-11', endDate: '2025-07', description: 'Led B2B sales operations.' }],
  educations: [{ school: 'Lebanese American University', degree: 'B.S.', field: 'Biology', startDate: '2020', endDate: '2025' }],
  resumeText: 'Richard Najem — Senior Operations & Admin Specialist with 6+ years experience.',
};

async function main() {
  console.log(`\n🌐  Live-site smoke test: ${TARGET_URL}\n`);
  const { buildOnce, OUT } = require(path.join(ROOT, 'scripts', 'build.js'));
  buildOnce();

  const userData = fs.mkdtempSync(path.join(os.tmpdir(), 'jaf-live-'));
  const chrome = spawn(CHROME, [
    '--headless=new', '--disable-gpu', '--no-first-run', '--no-default-browser-check',
    '--user-data-dir=' + userData, `--remote-debugging-port=${CDP_PORT}`,
    '--remote-allow-origins=*', '--window-size=1440,1200', 'about:blank',
  ], { stdio: 'ignore' });

  try {
    await waitForTarget((t) => t.type === 'page', 20000);
    const version = await (await fetch(`http://127.0.0.1:${CDP_PORT}/json/version`)).json();
    const browserConn = await cdpConnect(version.webSocketDebuggerUrl);
    const { id: extId } = await browserConn.send('Extensions.loadUnpacked', { path: OUT });
    await sleep(800);
    const sw = await waitForTarget((t) => t.type === 'service_worker' && t.url.includes(extId));
    const swConn = await cdpConnect(sw.webSocketDebuggerUrl);
    await evalIn(swConn, `(async () => {
      await chrome.storage.local.set({ profile: ${JSON.stringify(PROFILE)}, settings: { autofill: { enabled: true, onLoad: ${DO_FILL}, overwrite: false, highlight: true, learn: true, autoAnswerAI: false }, llm: { enabled: false }, blockedSites: [], widgetPos: null, autopilot: { enabled: ${DO_RUN}, mode: 'fill-and-step', confirmBeforeSubmit: true, maxSteps: 8, answerQuestions: true, skipSensitive: true, delayMinMs: 120, delayMaxMs: 260 } } });
      return true;
    })()`);

    console.log('Loading page…');
    await fetch(`http://127.0.0.1:${CDP_PORT}/json/new?${encodeURIComponent(TARGET_URL)}`, { method: 'PUT' });
    const page = await waitForTarget((t) => t.type === 'page' && t.url.includes(new URL(TARGET_URL).host));
    const pg = await cdpConnect(page.webSocketDebuggerUrl);
    await pg.send('Runtime.enable');
    await pg.send('Page.enable');
    await sleep(9000); // SPA render + content script + autofill

    // Widget + row summary (top frame)
    const summary = await evalIn(pg, `(() => {
      const root = document.getElementById('jaf-root');
      const rows = root ? Array.from(root.querySelectorAll('.jaf-row')).map((r) => ({
        label: (r.querySelector('.jaf-row-label') || {}).textContent || '',
        badge: (r.querySelector('.jaf-badge') || {}).textContent || '',
      })) : [];
      return { widget: !!root, rows, rowTexts: rows.map((r) => r.badge + ':' + r.label) };
    })()`).catch((e) => ({ error: String(e) }));

    console.log(`\nWidget injected:  ${summary.widget ? '✅' : '❌'}`);
    console.log(`Rows listed:      ${summary.rows ? summary.rows.length : 0}`);
    if (summary.rowTexts && summary.rowTexts.length) {
      console.log('\nDetected fields (badge: label):');
      for (const t of summary.rowTexts.slice(0, 40)) console.log('   • ' + t);
    }

    // Field state in the top document + same-origin iframes via the widget's own bridge
    const PROBE = `(async () => {
      const out = { frames: 0, inputs: 0, filled: 0, samples: [] };
      const inspect = (doc) => {
        for (const el of doc.querySelectorAll('input, textarea, select')) {
          const t = (el.type || '').toLowerCase();
          if (['hidden','submit','button','checkbox','radio','file'].includes(t)) continue;
          out.inputs++;
          if (String(el.value || '').trim()) out.filled++;
          if (out.samples.length < 12) out.samples.push({ tag: el.tagName, type: t, id: el.id || '', name: el.name || '', value: String(el.value || '').slice(0, 40) });
        }
      };
      inspect(document);
      out.frames = 1;
      for (const f of document.querySelectorAll('iframe')) {
        try { inspect(f.contentDocument); out.frames++; } catch (_) { out.crossOrigin = (out.crossOrigin || 0) + 1; }
      }
      return out;
    })()`;
    const probe = await evalIn(pg, PROBE).catch((e) => ({ error: String(e) }));

    if (probe && !probe.error) {
      console.log(`\nFrames scanned:   ${probe.frames}${probe.crossOrigin ? ' (+' + probe.crossOrigin + ' cross-origin, handled via frame bridge)' : ''}`);
      console.log(`Text inputs:      ${probe.inputs}`);
      console.log(`With a value:     ${probe.filled}`);
      if (probe.samples && probe.samples.length) {
        console.log('\nSample fields:');
        for (const s of probe.samples) {
          console.log(`   <${s.tag.toLowerCase()}${s.type ? ' type=' + s.type : ''}${s.id ? ' id=' + s.id : ''}${s.name ? ' name=' + s.name : ''}> ${s.value ? 'value="' + s.value + '"' : '(empty)'}`);
        }
      }
    }

    /* --run: the real production path — the service worker drives the live tab
     * through the autopilot exactly like the popup does. fill-and-step stops at
     * the review screen, so nothing is ever submitted from this tool. */
    if (DO_RUN) {
      console.log('\n▶  Autopilot (fill-and-step) on the live page…');
      const record = await evalIn(swConn, `(async () => {
        const host = ${JSON.stringify(new URL(TARGET_URL).host)};
        const tabs = await chrome.tabs.query({});
        const tab = tabs.find((t) => (t.url || '').includes(host));
        if (!tab) return { ok: false, error: 'the live tab was not found' };
        try {
          return await chrome.tabs.sendMessage(tab.id, { type: 'autopilot-start', payload: { mode: 'fill-and-step' } });
        } catch (e) {
          return { ok: false, error: String((e && e.message) || e) };
        }
      })()`).catch((e) => ({ ok: false, error: String(e) }));

      const r = record || {};
      console.log(`   ok:          ${r.ok ? '✅' : '❌'}`);
      console.log(`   filled:      ${r.filled != null ? r.filled : '-'}`);
      console.log(`   aiAnswered:  ${r.aiAnswered != null ? r.aiAnswered : '-'}`);
      console.log(`   steps:       ${Array.isArray(r.steps) ? r.steps.length : '-'}`);
      console.log(`   awaiting:    ${r.awaitingUser ? 'yes (review screen)' : 'no'}`);
      if (r.phase) console.log(`   phase:       ${r.phase}`);
      if (r.stopReason) console.log(`   stopReason:  ${r.stopReason}`);
      if (r.error) console.log(`   error:       ${r.error}`);
      if (Array.isArray(r.steps)) {
        for (const s of r.steps.slice(-12)) {
          console.log('   step: ' + String(typeof s === 'string' ? s : (s && (s.detail || s.note || s.action || JSON.stringify(s)))).slice(0, 180));
        }
      }

      const after = await evalIn(pg, PROBE).catch((e) => ({ error: String(e) }));
      if (after && !after.error) {
        console.log(`\nAfter the run: ${after.filled}/${after.inputs} text inputs hold a value`);
        for (const s of after.samples || []) {
          console.log(`   <${s.tag.toLowerCase()}${s.type ? ' type=' + s.type : ''}${s.id ? ' id=' + s.id : ''}${s.name ? ' name=' + s.name : ''}> ${s.value ? 'value="' + s.value + '"' : '(empty)'}`);
        }
      }
      global.__liveRecord = r;
    }

    // Extension's own explanation of what it did / skipped
    const logs = await evalIn(swConn, `chrome.storage.local.get('jafLogs').then((r) => (r.jafLogs || []).slice(-50).map((l) => l.level + ': ' + l.msg))`).catch(() => []);
    console.log('\n📋 Extension logs (last 50):');
    const seen = new Set();
    for (const l of logs) {
      if (seen.has(l)) continue;
      seen.add(l);
      console.log('   ' + l.slice(0, 200));
    }

    // Screenshot for manual review
    fs.mkdirSync(path.join(ROOT, 'tools', 'screenshots'), { recursive: true });
    const shot = await pg.send('Page.captureScreenshot', { format: 'png' });
    const shotPath = path.join(ROOT, 'tools', 'screenshots', 'live-' + new URL(TARGET_URL).host.replace(/[^a-z0-9.-]/gi, '_') + '.png');
    fs.writeFileSync(shotPath, Buffer.from(shot.data, 'base64'));
    console.log(`\n📸 Screenshot: ${path.relative(ROOT, shotPath)}`);

    try { pg.ws.close(); } catch (_) {}
    console.log(`\n${summary.widget ? '✅ LIVE-SITE SMOKE TEST DONE' : '❌ widget did not inject on this site'}`);
    process.exit(summary.widget ? 0 : 1);
  } finally {
    chrome.kill();
    await sleep(2000);
    try { fs.rmSync(userData, { recursive: true, force: true }); } catch (_) {}
  }
}

main().catch((e) => { console.error('Live test crashed:', e && e.stack || e); process.exit(1); });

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
// --teach: click the widget's in-place "Answer" on the first row that offers
// it, type a value, save it, then prove the field was filled and the answer was
// remembered against that exact question.
const DO_TEACH = process.argv.includes('--teach');
const TEACH_VALUE = (() => {
  const i = process.argv.indexOf('--teach-value');
  return i >= 0 && process.argv[i + 1] ? process.argv[i + 1] : 'Abu Dhabi';
})();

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
    await waitForTarget((t) => t.type === 'page' && t.url.includes(new URL(TARGET_URL).host));
    await sleep(9000); // SPA render + content script + autofill

    /*
     * A careers page is usually a shell with the form in a sub-frame, and an
     * out-of-process iframe is its own CDP "page" target. Picking the first
     * target that matches the host therefore sometimes inspected the shell
     * (1 input, no widget) and reported "the widget did not inject" on a page
     * where it had. Choose the frame that actually holds the form: the one with
     * the widget if any, otherwise the most inputs.
     */
    async function pickFormFrame(host) {
      // Out-of-process iframes are CDP targets of type 'iframe', and the form
      // of a hosted careers page is usually in one — include them.
      const targets = (await getTargets()).filter(
        (t) => (t.type === 'page' || t.type === 'iframe') && t.webSocketDebuggerUrl &&
          (t.url.includes(host) || t.url === 'about:blank'),
      );
      if (process.env.JAF_LIVE_DEBUG) {
        console.log('CDP targets:', targets.map((t) => `${t.type} ${t.url.slice(0, 70)}`).join(' | '));
      }
      let best = null;
      for (const target of targets) {
        const conn = await cdpConnect(target.webSocketDebuggerUrl).catch(() => null);
        if (!conn) continue;
        const info = await evalIn(conn, `(() => ({
          inputs: document.querySelectorAll('input, textarea, select').length,
          widget: !!document.getElementById('jaf-root'),
          url: location.href,
        }))()`).catch(() => null);
        if (!info) { try { conn.ws.close(); } catch (_) {} continue; }
        const score = (info.widget ? 1e6 : 0) + info.inputs;
        if (!best || score > best.score) {
          if (best) { try { best.conn.ws.close(); } catch (_) {} }
          best = { conn, score, info };
        } else {
          try { conn.ws.close(); } catch (_) {}
        }
      }
      return best;
    }

    let frame = await pickFormFrame(new URL(TARGET_URL).host);
    for (let attempt = 0; attempt < 10 && (!frame || frame.info.inputs === 0 || !frame.info.widget); attempt++) {
      await sleep(1500);
      const next = await pickFormFrame(new URL(TARGET_URL).host);
      if (next && (!frame || next.score > frame.score)) {
        if (frame) { try { frame.conn.ws.close(); } catch (_) {} }
        frame = next;
      }
      if (frame && frame.info.widget) break;
    }
    if (!frame) throw new Error('no page frame with a form was found');
    const pg = frame.conn;
    console.log(`Form frame:       ${frame.info.url} (${frame.info.inputs} inputs)`);
    await pg.send('Runtime.enable');
    await pg.send('Page.enable');

    /*
     * The widget only mounts once the current step has fillable rows, and a
     * stepped ATS page (BambooHR renders one section at a time) starts with
     * almost nothing to fill. So read it twice: here, and again after a run has
     * walked the steps — the second read is the one that means something.
     */
    const widgetSnapshot = () => evalIn(pg, `(() => {
      const root = document.getElementById('jaf-root');
      const rows = root ? Array.from(root.querySelectorAll('.jaf-row')).map((r) => ({
        label: (r.querySelector('.jaf-row-label') || {}).textContent || '',
        badge: (r.querySelector('.jaf-badge') || {}).textContent || '',
      })) : [];
      return {
        widget: !!root,
        rows,
        rowTexts: rows.map((r) => r.badge + ':' + r.label),
        // Rows that offer the in-place "Answer" (teach-once) action.
        answers: root ? root.querySelectorAll('.jaf-mini.answer').length : 0,
      };
    })()`).catch((e) => ({ error: String(e), widget: false, rows: [] }));

    let summary = await widgetSnapshot();

    const printSummary = (snap, when) => {
      console.log(`\nWidget (${when}): ${snap.widget ? '✅ mounted' : '— not mounted yet'}`);
      if (snap.rows && snap.rows.length) {
        console.log(`Rows listed:      ${snap.rows.length}`);
        console.log(`Answer actions:   ${snap.answers || 0}`);
        console.log('Detected fields (badge: label):');
        for (const t of snap.rowTexts.slice(0, 40)) console.log('   • ' + t);
      }
    };
    if (!DO_RUN) printSummary(summary, 'before any run');

    // Defined here, called before a run only when there is no run to wait for —
    // a stepped form has no rows until autopilot walks its steps.
    const runTeach = async () => {
      console.log(`\n✏️  Teaching a row in place with "${TEACH_VALUE}"…`);
      const taught = await evalIn(pg, `(async () => {
        const root = document.getElementById('jaf-root');
        if (!root) return { ok: false, error: 'no widget' };
        const row = Array.from(root.querySelectorAll('.jaf-row')).find((r) => {
          const btn = r.querySelector('.jaf-mini.answer');
          const label = r.querySelector('.jaf-row-label');
          return btn && label && label.textContent && !r.querySelector('.jaf-teach-input');
        });
        if (!row) return { ok: false, error: 'no row offers Answer' };
        const label = row.querySelector('.jaf-row-label').textContent;
        row.querySelector('.jaf-mini.answer').click();
        await new Promise((r) => setTimeout(r, 200));
        const input = row.querySelector('.jaf-teach-input');
        if (!input) return { ok: false, label, error: 'Answer did not open an input' };
        input.value = ${JSON.stringify(TEACH_VALUE)};
        const save = Array.from(row.querySelectorAll('.jaf-mini.answer')).find((b) => b.textContent === 'Save');
        if (!save) return { ok: false, label, error: 'no Save button' };
        save.click();
        await new Promise((r) => setTimeout(r, 900));
        return { ok: true, label };
      })()`).catch((e) => ({ ok: false, error: String(e) }));

      console.log(`   row:   ${taught.label || '-'}`);
      console.log(`   saved: ${taught.ok ? '✅' : '❌ ' + (taught.error || '')}`);

      // Did the answer reach the field, and was it remembered for that question?
      const filledWith = await evalIn(pg, `(() => Array.from(document.querySelectorAll('input, textarea'))
        .filter((el) => String(el.value || '').trim() === ${JSON.stringify(TEACH_VALUE)})
        .map((el) => (el.name || el.id || el.tagName).slice(0, 40)))()`).catch(() => []);
      const mem = await evalIn(swConn, `chrome.storage.local.get('memory').then((r) => (r.memory || []).map((m) => ({ label: m.label, key: m.labelKey, value: m.value, source: m.source })))`).catch(() => []);
      const match = (mem || []).filter((m) => String(m.value) === TEACH_VALUE);
      console.log(`   memory: ${match.length ? '✅ stored — ' + match.map((m) => `"${m.label}" = "${m.value}" (${m.source})`).join(', ') : '❌ not stored'}`);
      const afterTeach = await widgetSnapshot();
      printSummary(afterTeach, 'after teaching');
      console.log(`   field:  ${filledWith && filledWith.length ? '✅ filled — ' + filledWith.join(', ') : '❌ no field holds that value'}`);
    };
    if (DO_TEACH && !DO_RUN) await runTeach();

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

      // After the steps have run the page has real fields, so this is the
      // snapshot that proves the widget: it either mounted or it did not.
      summary = await widgetSnapshot();
      printSummary(summary, 'after the run');
      if (DO_TEACH) await runTeach();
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
    /*
     * Passing means the page was actually worked: the widget rendered, or fields
     * were filled. A run that stops at the review screen is a success — that is
     * the designed end of fill-and-step, not a failure.
     */
    const worked = summary.widget || (probe && probe.filled > 0);
    const reviewed = Boolean(global.__liveRecord && global.__liveRecord.awaitingUser);
    const passed = worked && (!DO_RUN || (global.__liveRecord && global.__liveRecord.ok !== false));
    if (!summary.widget) {
      console.log(worked
        ? '\nℹ  widget not found in the form frame (fields still detected and filled)'
        : '\nℹ  widget did not inject on this site');
    }
    if (reviewed) console.log('ℹ  the run stopped at the review screen by design (nothing was submitted)');
    console.log(`\n${passed ? '✅ LIVE-SITE SMOKE TEST DONE' : '❌ the page was not worked by the extension'}`);
    process.exit(passed ? 0 : 1);
  } finally {
    chrome.kill();
    await sleep(2000);
    try { fs.rmSync(userData, { recursive: true, force: true }); } catch (_) {}
  }
}

main().catch((e) => { console.error('Live test crashed:', e && e.stack || e); process.exit(1); });

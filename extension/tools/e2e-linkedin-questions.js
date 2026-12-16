#!/usr/bin/env node
/*
 * LinkedIn Easy Apply "Additional Questions" check — real Chrome, real
 * extension. Proves:
 *   1. every question on the form is detected with the right kind (screening
 *      questions are questions, not weak CV matches; notice period has a unit);
 *   2. "Notice period (in days)" fills "30 days" and "in months" fills "1 month"
 *      from the same CV value, and a taught days answer stays on the days
 *      question only;
 *   3. a screening answer typed by the user (text or Yes/No radio) is saved;
 *      changing it updates the saved value (old one kept in previousValues);
 *   4. the same questions on a second form (even without the "?") fill from
 *      memory.
 *
 *   node tools/e2e-linkedin-questions.js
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

setTimeout(() => {
  console.error('\n⏱  WATCHDOG: run exceeded 240s — force exiting.');
  process.exit(2);
}, 240000);

let failures = 0;
let passed = 0;
function check(name, cond, extra) {
  if (cond) { passed++; console.log(`    ✅  ${name}`); }
  else { failures++; console.error(`    ❌  ${name}${extra !== undefined ? ' — ' + JSON.stringify(extra) : ''}`); }
}
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

function startSiteServer() {
  const server = http.createServer((req, res) => {
    const urlPath = decodeURIComponent((req.url || '/').split('?')[0]);
    const rel = urlPath.replace(/^\/+/, '');
    const file = path.join(ROOT, rel);
    if (!file.startsWith(ROOT) || !fs.existsSync(file) || fs.statSync(file).isDirectory()) {
      res.writeHead(404); res.end('not found'); return;
    }
    res.writeHead(200, { 'Content-Type': 'text/html' });
    fs.createReadStream(file).pipe(res);
  });
  return new Promise((resolve) => server.listen(SITE_PORT, '127.0.0.1', () => resolve(server)));
}

function cdpConnect(wsUrl) {
  return new Promise((resolve, reject) => {
    const ws = new WebSocket(wsUrl);
    const bail = setTimeout(() => { try { ws.close(); } catch (_) {} reject(new Error('CDP connect timed out')); }, 10000);
    ws.onopen = () => {
      clearTimeout(bail);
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
    ws.onerror = (e) => { clearTimeout(bail); reject(new Error('CDP connect failed: ' + (e.message || e))); };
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
    await sleep(300);
  }
  throw new Error('target not found');
}
async function evalIn(conn, expression) {
  const r = await conn.send('Runtime.evaluate', { expression, awaitPromise: true, returnByValue: true });
  if (r.exceptionDetails) {
    throw new Error('eval failed: ' + (r.exceptionDetails.exception && r.exceptionDetails.exception.description || r.exceptionDetails.text));
  }
  return r.result && r.result.value;
}

function readRowsExpr() {
  return `(() => {
    const root = document.getElementById('jaf-root');
    if (!root) return { counts: {}, rows: [] };
    const stats = root.querySelector('.jaf-stats');
    const rows = Array.from(root.querySelectorAll('.jaf-row')).map((r) => ({
      badge: String((r.querySelector('.jaf-badge') || {}).textContent || '').trim(),
      cls: String((r.querySelector('.jaf-badge') || {}).className || ''),
      label: String((r.querySelector('.jaf-row-label') || {}).textContent || '').trim(),
    }));
    return { counts: stats ? stats.getAttribute('data-counts') : '', rows };
  })()`;
}

function readStateExpr(ids) {
  return `(() => {
    const ids = ${JSON.stringify(ids)};
    const out = {};
    for (const id of ids) {
      const el = document.getElementById(id);
      if (!el) {
        const radios = document.querySelectorAll('input[name="' + id + '"]');
        let val = '';
        for (const r of radios) if (r.checked) val = r.value || 'Yes';
        out[id] = val;
        continue;
      }
      out[id] = el.tagName === 'SELECT' ? String(el.value || '') : String(el.value || '');
    }
    return out;
  })()`;
}

const PROFILE = {
  basics: {
    fullName: 'Richard Najem', firstName: 'Richard', lastName: 'Najem',
    email: 'richard.najem4@gmail.com', phone: '+971 54 192 1269',
    city: 'Abu Dhabi', country: 'United Arab Emirates',
    location: 'Abu Dhabi, UAE',
    currentTitle: 'Senior Operations & Admin Specialist',
    currentEmployer: 'Salient Fidelity Real Estate LLC',
    salaryExpectation: '20,000 AED', startDate: 'Immediately', noticePeriod: '1 month',
    citizenship: 'Yes', visaSponsorship: 'No', howHeard: 'LinkedIn',
    degree: "Bachelor's Degree", school: 'Lebanese American University',
    summary: 'Efficiency-Driven Operations & IT Specialist with 6+ years of experience.',
    skills: 'Operations Management, B2B Sales, Lean Six Sigma',
  },
  experiences: [
    { company: 'Kangaroo Rewards', title: 'Senior Sales Consultant', startDate: '2024-11', endDate: '2025-07' },
    { company: 'Salient', title: 'Operations', startDate: '2019-01', endDate: '2024-10' },
  ],
  educations: [{ school: 'Lebanese American University', degree: "Bachelor's Degree", endDate: '2025' }],
  resumeText: 'Richard Najem — Senior Operations & Admin Specialist with 6+ years experience.',
};

async function main() {
  console.log('\n🧪  LinkedIn Easy Apply questions — detection + memory (real Chrome)\n');
  const { buildOnce, OUT } = require(path.join(ROOT, 'scripts', 'build.js'));
  buildOnce();
  const siteServer = await startSiteServer();
  const userData = fs.mkdtempSync(path.join(os.tmpdir(), 'jaf-liq-'));
  const chrome = spawn(CHROME, [
    '--headless=new', '--disable-gpu', '--no-first-run', '--no-default-browser-check',
    '--user-data-dir=' + userData,
    `--remote-debugging-port=${CDP_PORT}`,
    '--remote-allow-origins=*', '--window-size=1400,1000', 'about:blank',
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

    await evalIn(swConn, `(async () => {
      await chrome.storage.local.set({
        profile: ${JSON.stringify(PROFILE)},
        settings: {
          autofill: { enabled: true, onLoad: true, jobPagesOnly: false, overwrite: true, highlight: true, learn: true, autoAnswerAI: false },
          llm: { enabled: false },
          blockedSites: [], widgetPos: null
        }
      });
      return true;
    })()`);

    const openFixture = async (file) => {
      const url = `http://127.0.0.1:${SITE_PORT}/demo/fixtures/${file}`;
      await fetch(`http://127.0.0.1:${CDP_PORT}/json/new?${encodeURIComponent(url)}`, { method: 'PUT' });
      const target = await waitForTarget((t) => t.type === 'page' && t.url.includes(file), 15000);
      const pg = await cdpConnect(target.webSocketDebuggerUrl);
      await pg.send('Runtime.enable');
      await sleep(2500);
      /* Wait until the on-load fill has finished typing (values stop changing). */
      let prev = '';
      for (let i = 0; i < 12; i++) {
        await sleep(800);
        const cur = JSON.stringify(await evalIn(pg, readStateExpr(['q_largest', 'q_years', 'np_days', 'np_months', 'q_sold', 'q_inside', 'q_auth', 'q_edu'])).catch(() => ({})));
        if (cur === prev) break;
        prev = cur;
      }
      return pg;
    };

    /* ---------------- page 1: detection + CV fill ---------------- */
    console.log('\n━━━ Page 1 — first visit ━━━');
    const pg = await openFixture('form-linkedin-easyapply.html');
    const { counts, rows } = await evalIn(pg, readRowsExpr());
    console.log('    counts:', counts);
    for (const r of rows) console.log(`    [${r.badge}] ${r.label.slice(0, 90)}`);
    const kindOf = (needle) => {
      const row = rows.find((r) => r.label.toLowerCase().includes(needle.toLowerCase()));
      return row ? row.badge : '(missing)';
    };
    check('8 fields detected: 4 questions + 4 from CV, none unknown',
      rows.length === 8 && kindOf('largest B2B') === 'Q' && kindOf('professional experience') === 'Q' &&
      kindOf('personally sold') === 'Q' && kindOf('inside UAE') === 'Q' &&
      kindOf('Notice period (in days)') === 'CV' && kindOf('Notice period (in months)') === 'CV' &&
      kindOf('legally authorized') === 'CV' && kindOf('highest level of education') === 'CV',
      rows.map((r) => [r.badge, r.label]));
    check('counts: 4 questions, 4 from CV, 0 unknown',
      /question:4\b/.test(counts) && /profile:4\b/.test(counts) && /unknown:0\b/.test(counts), counts);

    let state = await evalIn(pg, readStateExpr(['q_largest', 'q_years', 'np_days', 'np_months', 'q_sold', 'q_inside', 'q_auth', 'q_edu']));
    console.log('    values:', state);
    check('screening questions are left empty (not filled with a wrong CV value)',
      state.q_largest === '' && state.q_years === '', state);
    check('"Notice period (in days)" filled as 30 days', /30 days/.test(state.np_days), state.np_days);
    check('"Notice period (in months)" filled as 1 month', /1 month/.test(state.np_months), state.np_months);
    check('"Are you currently inside UAE?" radio answered Yes', state.q_inside === 'Yes', state.q_inside);
    check('"Are you legally authorized to work in the UAE?" radio answered Yes', state.q_auth === 'Yes', state.q_auth);
    check('education dropdown filled from CV', /Bachelor/.test(state.q_edu), state.q_edu);

    /* ---------------- user answers: text, radio, changed answer ---------------- */
    console.log('\n━━━ User answers → learned ━━━');
    const typeInto = (id, value) => evalIn(pg, `(() => {
      const el = document.getElementById(${JSON.stringify(id)});
      el.focus();
      el.value = ${JSON.stringify(value)};
      el.dispatchEvent(new Event('input', { bubbles: true }));
      el.dispatchEvent(new Event('change', { bubbles: true }));
      el.blur();
      return true;
    })()`);
    await typeInto('q_largest', '5M AED');
    await typeInto('q_years', '8');
    await typeInto('np_days', '45');
    await evalIn(pg, `(() => {
      const r = document.querySelector('input[name="q_sold"][value="Yes"]');
      r.click();
      return r.checked;
    })()`);
    await sleep(2500);

    const memAfter = async () => evalIn(swConn, `(async () => (await chrome.storage.local.get(['memory'])).memory || [])()`);
    let mem = await memAfter();
    const memVal = (needle) => {
      const hit = mem.find((m) => String(m.labelKey || '').toLowerCase().includes(needle));
      return hit ? hit.value : '(none)';
    };
    check('typed screening answer saved', memVal('largest b2b') === '5M AED', memVal('largest b2b'));
    check('typed number answer saved', memVal('professional experience') === '8', memVal('professional experience'));
    check('Yes/No radio choice saved', memVal('personally sold') === 'Yes', memVal('personally sold'));
    check('taught days answer saved on the days question', memVal('notice period in days') === '45', memVal('notice period in days'));
    check('taught days answer did NOT touch the months question',
      !mem.some((m) => String(m.labelKey || '').toLowerCase() === 'notice period in months'), mem.map((m) => m.labelKey));

    // Change an answer: the new value replaces the old one, old kept as history.
    await typeInto('q_largest', '7M AED');
    await sleep(2500);
    mem = await memAfter();
    const changed = mem.find((m) => String(m.labelKey || '').toLowerCase().includes('largest b2b'));
    check('changed answer replaces the saved one', changed && changed.value === '7M AED', changed && changed.value);
    check('old answer kept in previousValues',
      changed && Array.isArray(changed.previousValues) && changed.previousValues.includes('5M AED'),
      changed && changed.previousValues);
    try { pg.ws.close(); } catch (_) {}

    /* ---------------- page 2: same questions, no "?" ---------------- */
    console.log('\n━━━ Page 2 — same questions, no question mark ━━━');
    const pg2 = await openFixture('form-linkedin-easyapply-2.html');
    const page2 = await evalIn(pg2, readRowsExpr());
    console.log('    counts:', page2.counts);
    for (const r of page2.rows) console.log(`    [${r.badge}] ${r.label.slice(0, 90)}`);
    state = await evalIn(pg2, readStateExpr(['q_largest', 'q_years', 'np_days', 'np_months', 'q_sold']));
    console.log('    values:', state);
    check('saved text answer filled (question has no "?")', state.q_largest === '7M AED', state.q_largest);
    check('saved number answer filled', state.q_years === '8', state.q_years);
    check('saved Yes/No radio answer filled', state.q_sold === 'Yes', state.q_sold);
    check('days question fills the taught 45 (not 30 days)', state.np_days === '45', state.np_days);
    check('months question still fills 1 month from CV', /1 month/.test(state.np_months), state.np_months);
    check('no unknown fields on the second form', /question:0\b/.test(page2.counts) && /unknown:0\b/.test(page2.counts), page2.counts);
    try { pg2.ws.close(); } catch (_) {}
  } finally {
    try { chrome.kill(); } catch (_) {}
    siteServer.close();
    try { fs.rmSync(userData, { recursive: true, force: true }); } catch (_) {}
  }

  console.log(`\n${passed} passed, ${failures} failed`);
  process.exit(failures ? 1 : 0);
}

main().catch((e) => { console.error(e); process.exit(1); });

#!/usr/bin/env node
/*
 * Headless end-to-end test for the extension: builds dist/extension, launches
 * Chrome (headless) with it loaded, opens the e2e demo page, and verifies
 * filling, learning, the Learn button, the draggable FAB, structure-based
 * label detection, and iframe support (same-origin + cross-origin).
 *
 *   node tools/e2e-test.js
 *
 * Requires: a Chrome/Edge install at the default Windows path (override with
 * CHROME_PATH), no other Chrome running on the CDP port (9333 by default).
 *
 * Note: Chrome 137+ removed the --load-extension flag, so the unpacked
 * extension is loaded through the CDP Extensions.loadUnpacked method instead.
 */
'use strict';

const { spawn } = require('child_process');
const http = require('http');
const fs = require('fs');
const os = require('os');
const path = require('path');

const ROOT = path.join(__dirname, '..');
const PORT = 8734;                    // main origin (127.0.0.1)
const CROSS_PORT = 8735;              // second origin (different port)
const CDP_PORT = 9333;
const DEMO_URL = `http://127.0.0.1:${PORT}/demo/demo-e2e.html`;
const CROSS_ORIGIN = `http://127.0.0.1:${CROSS_PORT}/demo/demo-iframe.html`;

const CHROME = process.env.CHROME_PATH ||
  'C:/Program Files/Google/Chrome/Application/chrome.exe';

const PROFILE = {
  basics: {
    fullName: 'Ada Lovelace', firstName: 'Ada', lastName: 'Lovelace',
    email: 'ada@example.com', phone: '+44 20 7946 0000',
    address: '12 Analytical Engine Lane', city: 'London', state: 'England',
    zip: 'W1A 1AA', country: 'United Kingdom',
    linkedin: 'https://linkedin.com/in/ada', github: 'https://github.com/ada',
    portfolio: 'https://ada.dev',
    currentEmployer: 'Analytical Engines Ltd', currentTitle: 'Mathematician',
    salaryExpectation: '120000', startDate: '2026-10-01',
    citizenship: 'Yes', visaSponsorship: 'No',
    gender: 'Female', veteranStatus: 'I am not a veteran', howHeard: 'LinkedIn',
  },
  experiences: [], educations: [],
  resumeText: 'Ada Lovelace — mathematician with 10 years of experience writing algorithms.',
};

let failures = 0;
function check(name, cond, extra) {
  if (cond) console.log(`  PASS  ${name}`);
  else {
    failures++;
    console.error(`  FAIL  ${name}${extra !== undefined ? ' — ' + JSON.stringify(extra) : ''}`);
  }
}

/* ------------------------------ static server ------------------------------ */

function startServer(port) {
  const mime = { '.html': 'text/html', '.js': 'text/javascript', '.css': 'text/css', '.png': 'image/png', '.json': 'application/json' };
  return new Promise((resolve) => {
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
    server.listen(port, '0.0.0.0', () => resolve(server));
  });
}

/* ------------------------------ CDP plumbing ------------------------------ */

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
      const send = (method, params, sessionId) => new Promise((res, rej) => {
        const mid = ++id;
        pending.set(mid, { resolve: res, reject: rej });
        const msg = { id: mid, method, params: params || {} };
        if (sessionId) msg.sessionId = sessionId;
        ws.send(JSON.stringify(msg));
      });
      resolve({ ws, send });
    };
    ws.onerror = (e) => reject(new Error('CDP connect failed: ' + (e.message || e)));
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
    await new Promise((r) => setTimeout(r, 300));
  }
  throw new Error('target not found');
}

async function evalIn(conn, expression) {
  const r = await conn.send('Runtime.evaluate', {
    expression,
    awaitPromise: true,
    returnByValue: true,
  });
  if (r.exceptionDetails) {
    throw new Error('eval failed: ' + JSON.stringify(r.exceptionDetails.exception && r.exceptionDetails.exception.description || r.exceptionDetails.text));
  }
  return r.result && r.result.value;
}

/* Poll until `predicate(value)` is truthy; returns the last value on timeout. */
async function waitForEval(conn, expression, predicate, ms = 15000) {
  const t0 = Date.now();
  let last = null;
  while (Date.now() - t0 < ms) {
    try {
      last = await evalIn(conn, expression);
    } catch (e) {
      last = String(e);
    }
    if (predicate(last)) return last;
    await new Promise((r) => setTimeout(r, 400));
  }
  return last;
}

/* ------------------------------ the test ------------------------------ */

async function main() {
  console.log('Building extension…');
  const { buildOnce, OUT } = require(path.join(ROOT, 'scripts', 'build.js'));
  buildOnce();

  const server = await startServer(PORT);
  const crossServer = await startServer(CROSS_PORT);
  console.log(`Serving ${ROOT} on :${PORT} and :${CROSS_PORT}`);

  const userData = fs.mkdtempSync(path.join(os.tmpdir(), 'jaf-e2e-'));
  const chrome = spawn(CHROME, [
    '--headless=new',
    '--disable-gpu',
    '--no-first-run',
    '--no-default-browser-check',
    '--user-data-dir=' + userData,
    `--remote-debugging-port=${CDP_PORT}`,
    '--remote-allow-origins=*',
    '--window-size=1280,1000',
    'about:blank',
  ], { stdio: 'ignore' });

  try {
    console.log('Waiting for Chrome…');
    await waitForTarget((t) => t.type === 'page', 20000);

    // Chrome 137+ removed the --load-extension flag; load the unpacked
    // extension through the CDP Extensions domain instead.
    console.log('Loading extension…');
    const version = await (await fetch(`http://127.0.0.1:${CDP_PORT}/json/version`)).json();
    const browserConn = await cdpConnect(version.webSocketDebuggerUrl);
    const { id: extId } = await browserConn.send('Extensions.loadUnpacked', { path: OUT });
    console.log(`Extension loaded: ${extId}`);
    await new Promise((r) => setTimeout(r, 1000));

    // 1. Seed profile + settings via the extension's service worker.
    console.log('Seeding profile…');
    const sw = await waitForTarget((t) => t.type === 'service_worker' && t.url.includes(extId));
    const swConn = await cdpConnect(sw.webSocketDebuggerUrl);
    await swConn.send('Runtime.enable');
    await evalIn(swConn, `(async () => {
      await chrome.storage.local.set({ profile: ${JSON.stringify(PROFILE)}, settings: ${JSON.stringify({ autofill: { enabled: true, onLoad: true, jobPagesOnly: false, overwrite: false, highlight: true, learn: true, autoAnswerAI: false }, llm: { enabled: false, provider: 'openai', endpoint: 'http://127.0.0.1:1234/v1', model: 'local-model', apiKey: '', temperature: 0.4, maxTokens: 600 }, blockedSites: [], widgetPos: null }) } });
      return true;
    })()`);

    // 2. Open the demo page.
    console.log('Opening demo page…');
    await fetch(`http://127.0.0.1:${CDP_PORT}/json/new?${encodeURIComponent(DEMO_URL)}`, { method: 'PUT' });
    const page = await waitForTarget((t) => t.type === 'page' && t.url.startsWith(DEMO_URL));
    const pg = await cdpConnect(page.webSocketDebuggerUrl);
    await pg.send('Runtime.enable');
    await pg.send('Page.enable');

    // 3. Auto-fill on load.
    console.log('Waiting for auto-fill…');
    const filled = await waitForEval(pg, `(() => {
      const v = (s) => { const el = document.querySelector(s); return el ? el.value : null; };
      return {
        ok: !!document.getElementById('jaf-root') && v('input[name="first_name"]') === 'Ada',
        first: v('input[name="first_name"]'),
        email: v('input[name="email"]'),
        salary: v('input[name="salary"]'),
        about: v('textarea[name="about"]'),
      };
    })()`, (v) => v && v.ok);
    check('widget injected', !!(filled && filled.ok));
    check('first name filled', filled && filled.first === 'Ada', filled);
    check('email filled', filled && filled.email === 'ada@example.com', filled);
    check('salary filled', filled && filled.salary === '120000', filled);
    check('question left empty (no AI)', filled && filled.about === '', filled);

    // 4. Structure-based labels (no <label> tags).
    const struct = await evalIn(pg, `(() => {
      const v = (s) => { const el = document.querySelector(s); return el ? el.value : null; };
      return {
        t_phone: v('input[name="t_phone"]'),
        t_github: v('input[name="t_github"]'),
        s_linkedin: v('input[name="s_linkedin"]'),
        h_portfolio: v('input[name="h_portfolio"]'),
      };
    })()`);
    check('table-cell label filled (phone)', struct.t_phone === '+44 20 7946 0000', struct);
    check('table-cell label filled (github)', struct.t_github === 'https://github.com/ada', struct);
    check('bare span label filled (linkedin)', struct.s_linkedin === 'https://linkedin.com/in/ada', struct);
    check('heading-in-container label filled (portfolio)', struct.h_portfolio === 'https://ada.dev', struct);

    // 4b. Checkboxes: T&C auto-checked, day multi-select left for AI (no AI
    // configured in this run), and both date fields filled from the CV.
    const boxes = await evalIn(pg, `(() => {
      const c = (s) => { const el = document.querySelector(s); return el ? el.checked : null; };
      const v = (s) => { const el = document.querySelector(s); return el ? el.value : null; };
      return {
        terms: c('#chk_terms'),
        mon: c('input[name="days"][value="mon"]'),
        wed: c('input[name="days"][value="wed"]'),
        avail: v('input[name="avail"]'),
        start: v('input[name="start_date"]'),
      };
    })()`);
    check('terms checkbox auto-checked', boxes && boxes.terms === true, boxes);
    check('multi-select checkboxes left unchecked (no AI)', boxes && boxes.mon === false && boxes.wed === false, boxes);
    check('masked date filled (mm/dd/yyyy)', boxes && /^\d{2}\/\d{2}\/\d{4}$/.test(boxes.avail || ''), boxes);
    check('native date input filled', boxes && /^\d{4}-\d{2}-\d{2}$/.test(boxes.start || ''), boxes);

    // 5. Same-origin iframe fields filled.
    const sameIframe = await waitForEval(pg, `(() => {
      const d = document.querySelector('iframe[data-name="same"]').contentDocument;
      return { email: d.querySelector('input[name="email"]').value, years: d.querySelector('textarea[name="years"]').value };
    })()`, (v) => v && v.email === 'ada@example.com');
    check('same-origin iframe email filled', sameIframe && sameIframe.email === 'ada@example.com', sameIframe);
    check('same-origin iframe question left empty', sameIframe && sameIframe.years === '', sameIframe);

    // 6. Cross-origin iframe: verified below via the frame bridge — the
    // widget lists its rows (step 7) and the manual fill counts its fields
    // (step 11). Headless Chrome doesn't expose OOPIF targets to CDP, so we
    // can't read the cross-origin document directly.
    console.log('  (cross-origin iframe verified via the frame bridge below)');

    // 7. Widget lists rows from every frame (open panel).
    const panel = await evalIn(pg, `(() => {
      document.getElementById('jaf-root').querySelector('.jaf-fab').click();
      const rows = Array.from(document.querySelectorAll('#jaf-root .jaf-row')).map((r) => r.textContent || '');
      return {
        open: !document.getElementById('jaf-root').querySelector('.jaf-panel').hidden,
        rowCount: rows.length,
        hasIframeRow: rows.some((t) => t.includes('proudest achievement')),
        sample: rows.slice(0, 18),
      };
    })()`);
    check('widget panel opens', panel && panel.open);
    check('widget lists iframe rows', panel && panel.hasIframeRow, panel && panel.sample);
    // 13 top-frame rows (11 fields + 2 checkbox groups) + 3 fields × 2 iframes
    // = 19 rows when both iframes report through the frame bridge.
    check('both iframes report rows (19 total)', panel && panel.rowCount >= 19, panel && { rowCount: panel.rowCount, sample: panel.sample });

    // 8. Learning: type an answer, blur, wait for capture.
    console.log('Testing automatic learning…');
    await evalIn(pg, `(() => {
      const ta = document.querySelector('textarea[name="about"]');
      const setter = Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, 'value').set;
      setter.call(ta, 'I invented the Analytical Engine with Charles Babbage.');
      ta.dispatchEvent(new Event('input', { bubbles: true }));
      ta.dispatchEvent(new Event('change', { bubbles: true }));
      ta.blur();
      document.querySelector('input[name="first_name"]').focus();
      return true;
    })()`);
    await new Promise((r) => setTimeout(r, 2200));
    const memory1 = await evalIn(swConn, `chrome.storage.local.get('memory').then((r) => (r.memory || []).map((m) => ({ label: m.label, value: m.value })))`);
    const learned = (memory1 || []).find((m) => String(m.label).includes('Tell us about yourself'));
    check('typed answer captured automatically', !!learned && String(learned.value).includes('Analytical Engine'), memory1);

    // 9. Learn-all button: type answers (incl. inside iframe), click Learn.
    console.log('Testing Learn answers button…');
    await evalIn(pg, `(() => {
      const ta = document.querySelector('textarea[name="why"]');
      const setter = Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, 'value').set;
      setter.call(ta, 'Because I love mathematics and analytics.');
      ta.dispatchEvent(new Event('change', { bubbles: true }));
      const ifr = document.querySelector('iframe[data-name="same"]').contentDocument.querySelector('textarea[name="years"]');
      const s2 = Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, 'value').set;
      s2.call(ifr, '9 years');
      ifr.dispatchEvent(new Event('change', { bubbles: true }));
      const btn = Array.from(document.querySelectorAll('#jaf-root .jaf-actions button')).find((b) => b.textContent.includes('Learn answers'));
      btn.click();
      return true;
    })()`);
    await new Promise((r) => setTimeout(r, 2500));
    const memory2 = await evalIn(swConn, `chrome.storage.local.get('memory').then((r) => (r.memory || []).map((m) => ({ label: m.label, value: m.value })))`);
    check('learn-all saved main-frame answer', !!(memory2 || []).find((m) => String(m.label).includes('Why do you want to work') && String(m.value).includes('mathematics')), memory2);
    check('learn-all saved iframe answer', !!(memory2 || []).find((m) => String(m.label).includes('years of experience') && String(m.value).includes('9 years')), memory2);

    // 10. Drag the FAB.
    console.log('Testing draggable FAB…');
    const drag = await evalIn(pg, `(async () => {
      const root = document.getElementById('jaf-root');
      const fab = root.querySelector('.jaf-fab');
      const r = fab.getBoundingClientRect();
      const sx = r.left + 10, sy = r.top + 10;
      fab.dispatchEvent(new MouseEvent('mousedown', { clientX: sx, clientY: sy, bubbles: true, button: 0 }));
      window.dispatchEvent(new MouseEvent('mousemove', { clientX: sx + 180, clientY: sy + 120, bubbles: true }));
      window.dispatchEvent(new MouseEvent('mouseup', { clientX: sx + 180, clientY: sy + 120, bubbles: true }));
      await new Promise((res) => setTimeout(res, 300));
      return { left: root.style.left, top: root.style.top };
    })()`);
    const moved = drag && parseInt(drag.left, 10) >= 180 && parseInt(drag.top, 10) >= 120;
    check('FAB moved after drag', !!moved, drag);
    const pos = await evalIn(swConn, `chrome.storage.local.get('settings').then((r) => r.settings && r.settings.widgetPos)`);
    check('FAB position persisted', !!(pos && pos.x >= 180 && pos.y >= 120), pos);

    // 11. Manual fill across frames: clear memory, reload with auto-fill off,
    // click Fill, and the toast must count top + same-origin + cross-origin
    // fills (10 top: name/email/salary/4 struct labels/masked date/native
    // date/terms checkbox + 1 same + 1 cross = 12). Proves the fill action is
    // broadcast into every iframe, including cross-origin, and that consent
    // checkboxes fill.
    console.log('Testing manual fill across frames…');
    await evalIn(swConn, `(async () => {
      const s = await chrome.storage.local.get('settings');
      s.settings.autofill.onLoad = false;
      await chrome.storage.local.set({ settings: s.settings, memory: [] });
      return true;
    })()`);
    await pg.send('Page.reload', { ignoreCache: true });
    await new Promise((r) => setTimeout(r, 4000));
    await waitForEval(pg, `(() => {
      const btn = Array.from(document.querySelectorAll('#jaf-root .jaf-actions button')).find((b) => b.textContent.includes('Fill matched fields'));
      if (btn) { btn.click(); return true; }
      return false;
    })()`, (v) => v === true, 12000);
    await new Promise((r) => setTimeout(r, 2000));
    const toast = await evalIn(pg, `(() => {
      const t = document.querySelector('.jaf-toast');
      return t ? t.textContent : null;
    })()`);
    check('manual fill counts top + iframes (12 fields)', !!toast && /Filled 12 field/.test(toast), toast);

    console.log(`\n${failures === 0 ? '✅ ALL E2E CHECKS PASSED' : '❌ ' + failures + ' CHECK(S) FAILED'}`);
  } finally {
    chrome.kill();
    server.close();
    crossServer.close();
    // Give Chrome time to release the profile dir before deleting it.
    await new Promise((r) => setTimeout(r, 2500));
    try { fs.rmSync(userData, { recursive: true, force: true }); } catch (e) {}
  }
  process.exit(failures === 0 ? 0 : 1);
}

main().catch((e) => {
  console.error('E2E crashed:', e && e.stack || e);
  process.exit(1);
});
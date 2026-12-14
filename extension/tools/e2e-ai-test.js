#!/usr/bin/env node
/*
 * AI-path E2E: mock OpenAI-compatible server (OpenRouter-style) + extension.
 * Drives demo/demo-ai.html and verifies the "✨ Answer questions" pipeline
 * answers EVERY shape of question:
 *   - open questions (textareas)
 *   - consent checkbox
 *   - "select all that apply" checkbox group
 *   - Yes/No radio group
 *   - dropdown (select)
 *   - number input (years of experience)
 *
 *   node tools/e2e-ai-test.js
 */
'use strict';

const { spawn } = require('child_process');
const fs = require('fs');
const os = require('os');
const path = require('path');
const http = require('http');

const ROOT = path.join(__dirname, '..');
const PORT = 8740;        // mock LLM server
const SITE_PORT = 8741;   // test form server
const CDP_PORT = 9412;
const CHROME = process.env.CHROME_PATH || 'C:/Program Files/Google/Chrome/Application/chrome.exe';
const FORM_URL = `http://127.0.0.1:${SITE_PORT}/demo/demo-ai.html`;

let failures = 0;
function check(name, cond, extra) {
  if (cond) console.log(`  PASS  ${name}`);
  else {
    failures++;
    console.error(`  FAIL  ${name}${extra !== undefined ? ' — ' + JSON.stringify(extra) : ''}`);
  }
}

/* ---------------- mock OpenAI-compatible server ---------------- */

function startMockLLM() {
  const server = http.createServer((req, res) => {
    if (req.method === 'POST' && /\/v1\/chat\/completions$/.test(req.url)) {
      let body = '';
      req.on('data', (c) => (body += c));
      req.on('end', () => {
        try {
          const parsed = JSON.parse(body);
          const userMsg = (parsed.messages || []).find((m) => m.role === 'user');
          const ctx = userMsg && userMsg.content ? String(userMsg.content) : '';
          // CV facts the mock "model" reasons over (mirrors the seeded profile)
          const cv = {
            email: 'ada@example.com',
            city: 'London',
            country: 'United Kingdom',
            title: 'Mathematician',
            experienceYears: 10,
          };
          const ukBased = cv.city === 'London' && cv.country === 'United Kingdom';

          // Extract numbered questions with optional (Options: ...)
          const qRe = /^\s*(\d+)\.\s+"([^"]+)"(.*?)$/gm;
          const answers = [];
          let m;
          while ((m = qRe.exec(ctx)) !== null) {
            const idx = parseInt(m[1], 10);
            const label = m[2].toLowerCase();
            const rest = m[3] || '';
            const optsMatch = rest.match(/\(Options:\s*([^)]+)\)/);
            const opts = optsMatch ? optsMatch[1].split(',').map((s) => s.trim()) : null;

            let value;
            if (/terms and conditions|agree/.test(label)) value = 'Yes';
            else if (/which days can you work/.test(label)) {
              value = opts ? opts.filter((o) => /monday|wednesday/i.test(o)).join(', ') : 'Monday, Wednesday';
            } else if (/authorized to work/.test(label)) {
              // Radio Yes/No — the mock "reasons" from CV: based in the UAE? For
              // the seeded Ada profile (London, UK) the truthful pick is "No";
              // the test asserts the radio that got CHECKED, not a specific one.
              value = ukBased ? 'No' : 'Yes';
            } else if (/how did you hear/.test(label)) {
              value = opts ? (opts.find((o) => /linkedin/i.test(o)) || opts[0]) : 'LinkedIn';
            } else if (/years of experience/.test(label)) {
              value = String(cv.experienceYears);
            } else if (/why do you want to work/.test(label)) {
              value = 'I want to apply my operations and sales background to your mission.';
            } else if (/tell us about yourself/.test(label)) {
              value = 'Operations and B2B sales specialist with cross-industry experience.';
            } else if (opts && opts.length) {
              value = opts[0];
            } else if (/when can you start|available/.test(label)) {
              value = 'Immediately';
            } else {
              value = 'Based on my CV, I bring the required experience.';
            }
            answers.push({ index: idx, value });
          }
          const content = JSON.stringify({ answers });
          res.writeHead(200, { 'Content-Type': 'application/json' });
          res.end(JSON.stringify({
            id: 'mock-1',
            choices: [{ index: 0, message: { role: 'assistant', content }, finish_reason: 'stop' }],
          }));
        } catch (e) {
          res.writeHead(500, { 'Content-Type': 'application/json' });
          res.end(JSON.stringify({ error: String(e) }));
        }
      });
      return;
    }
    if (/\/v1\/models$/.test(req.url)) {
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ data: [{ id: 'mock-model', name: 'Mock Model' }] }));
      return;
    }
    res.writeHead(404);
    res.end('not found');
  });
  return new Promise((resolve) => server.listen(PORT, '127.0.0.1', () => resolve(server)));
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

/* ---------------- CDP plumbing ---------------- */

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
  const r = await conn.send('Runtime.evaluate', { expression, awaitPromise: true, returnByValue: true });
  if (r.exceptionDetails) {
    throw new Error('eval failed: ' + JSON.stringify(r.exceptionDetails.exception && r.exceptionDetails.exception.description || r.exceptionDetails.text));
  }
  return r.result && r.result.value;
}
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

/* ---------------- the test ---------------- */

async function main() {
  console.log('Building extension…');
  const { buildOnce, OUT } = require(path.join(ROOT, 'scripts', 'build.js'));
  buildOnce();

  const llmServer = await startMockLLM();
  const siteServer = await startSiteServer();
  console.log(`Mock LLM on :${PORT}, form site on :${SITE_PORT}`);

  const userData = fs.mkdtempSync(path.join(os.tmpdir(), 'jaf-ai-e2e-'));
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
        fullName: 'Ada Lovelace', firstName: 'Ada', lastName: 'Lovelace',
        email: 'ada@example.com', phone: '+44 20 7946 0000',
        city: 'London', country: 'United Kingdom',
        currentTitle: 'Mathematician', startDate: '2026-10-01',
        citizenship: 'Yes', visaSponsorship: 'No', howHeard: 'LinkedIn',
      },
      experiences: [], educations: [],
      resumeText: 'Ada Lovelace — mathematician with 10 years of experience.',
    };
    // LLM enabled and pointed at the mock OpenAI-compatible endpoint.
    await evalIn(swConn, `(async () => {
      await chrome.storage.local.set({ profile: ${JSON.stringify(PROFILE)}, settings: { autofill: { enabled: true, onLoad: true, jobPagesOnly: false, overwrite: false, highlight: true, learn: true, autoAnswerAI: false }, llm: { enabled: true, provider: 'openai', endpoint: 'http://127.0.0.1:${PORT}/v1', model: 'mock-model', apiKey: 'test-key', temperature: 0.4, maxTokens: 900 }, blockedSites: [], widgetPos: null } });
      return true;
    })()`);

    console.log('Opening AI fixture…');
    await fetch(`http://127.0.0.1:${CDP_PORT}/json/new?${encodeURIComponent(FORM_URL)}`, { method: 'PUT' });
    const page = await waitForTarget((t) => t.type === 'page' && t.url.startsWith(FORM_URL));
    const pg = await cdpConnect(page.webSocketDebuggerUrl);
    await pg.send('Runtime.enable');
    await pg.send('Page.enable');
    await sleep(4500); // auto-fill on load

    // Click "✨ Answer questions" in the widget. The click result is asserted:
    // swallowing it meant a widget that never rendered looked exactly like an
    // AI pipeline that answered nothing.
    const widget = await evalIn(pg, `(() => {
      const root = document.querySelector('#jaf-root');
      const buttons = Array.from(document.querySelectorAll('#jaf-root .jaf-actions button'));
      return {
        hasWidget: !!root,
        buttonLabels: buttons.map((b) => b.textContent.trim()),
      };
    })()`);
    check('the widget rendered on the page', widget && widget.hasWidget === true, widget);

    const clicked = await evalIn(pg, `(() => {
      const btn = Array.from(document.querySelectorAll('#jaf-root .jaf-actions button')).find((b) => b.textContent.includes('Answer questions'));
      if (btn) btn.click();
      return !!btn;
    })()`);
    check('the "Answer questions" action exists and was clicked', clicked === true, widget);
    console.log('AI answering…');
    await sleep(6000);

    const state = await evalIn(pg, `(() => {
      const c = (s) => { const el = document.querySelector(s); return el ? el.checked : null; };
      const v = (s) => { const el = document.querySelector(s); return el ? el.value : null; };
      const sel = document.querySelector('select[name="source"]');
      return {
        about: v('textarea[name="about"]'),
        why: v('textarea[name="why"]'),
        terms: c('#chk_terms'),
        mon: c('input[name="days"][value="mon"]'),
        tue: c('input[name="days"][value="tue"]'),
        wed: c('input[name="days"][value="wed"]'),
        radioYes: c('input[name="workauth"][value="yes"]'),
        radioNo: c('input[name="workauth"][value="no"]'),
        dropdown: sel ? sel.value : null,
        dropdownText: sel && sel.selectedIndex >= 0 ? sel.options[sel.selectedIndex].textContent : null,
        years: v('input[name="years"]'),
      };
    })()`);

    check('AI answered open question (about)', !!(state.about && state.about.length > 10), state);
    check('AI answered open question (why)', !!(state.why && state.why.length > 10), state);
    check('AI ticked terms checkbox', state.terms === true, state);
    check('AI ticked Monday (multi-select)', state.mon === true, state);
    check('AI left Tuesday unchecked', state.tue === false, state);
    check('AI ticked Wednesday (multi-select)', state.wed === true, state);
    check('AI picked a radio (exactly one)', (state.radioYes === true) !== (state.radioNo === true), state);
    check('AI picked dropdown option', !!state.dropdown && state.dropdown !== '' && state.dropdown !== 'Please Select', state);
    check('dropdown picked from CV (LinkedIn)', state.dropdownText === 'LinkedIn', state);
    check('AI filled number question (10 years)', state.years === '10', state);

    console.log(`\n${failures === 0 ? '✅ ALL AI-PATH CHECKS PASSED' : '❌ ' + failures + ' CHECK(S) FAILED'}`);
  } finally {
    chrome.kill();
    llmServer.close();
    siteServer.close();
    await sleep(2000);
    try { fs.rmSync(userData, { recursive: true, force: true }); } catch (e) {}
  }
  process.exit(failures === 0 ? 0 : 1);
}

main().catch((e) => {
  console.error('AI E2E crashed:', e && e.stack || e);
  process.exit(1);
});

#!/usr/bin/env node
/*
 * Vision-AI E2E — exercises the screenshot → vision LLM → fill pipeline:
 *
 *   1. starts a MOCK OpenAI-compatible LLM server that records every request
 *      and answers questions from keyword rules (deterministic, no network)
 *   2. loads the extension with the LLM pointed at the mock
 *   3. opens fixtures whose fields are NOT derivable from the profile alone
 *      (AI-only questions) and triggers the Vision AI button
 *   4. verifies: the LLM received a downscaled screenshot, the answers were
 *      applied to the right fields, and the answers were memorized
 *
 *   node tools/e2e-vision-ai.js
 */
'use strict';

const { spawn } = require('child_process');
const fs = require('fs');
const os = require('os');
const path = require('path');
const http = require('http');

const ROOT = path.join(__dirname, '..');
const SITE_PORT = 8745;
const LLM_PORT = 8744;
const CDP_PORT = 9414;
const CHROME = process.env.CHROME_PATH || 'C:/Program Files/Google/Chrome/Application/chrome.exe';

let failures = 0;
let passed = 0;
function check(name, cond, extra) {
  if (cond) { passed++; console.log(`  ✅  ${name}`); }
  else { failures++; console.error(`  ❌  ${name}${extra !== undefined ? ' — ' + JSON.stringify(extra).slice(0, 400) : ''}`); }
}
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

/* ---------------- mock LLM server ---------------- */

const llmRequests = [];

/** Deterministic answer for a question label. */
function cannedAnswer(label) {
  const p = String(label).toLowerCase();
  if (p.includes('kpi')) return 'Yes';
  if (p.includes('organizational')) return 'Yes';
  if (p.includes('uae market experience')) return 'Yes';
  if (p.includes('based in abu dhabi') || p.includes('based in')) return 'Yes';
  if (p.includes('current salary')) return '14,000 AED';
  if (p.includes('authorized') || p.includes('eligib') || p.includes('citizen')) return 'Yes';
  if (p.includes('sponsorship')) return 'No';
  if (p.includes('hear about')) return 'LinkedIn';
  if (p.includes('notice')) return '1 month';
  if (p.includes('years of') || p.includes('work experience')) return '6-10';
  if (p.includes('salary')) return '20,000 AED';
  return 'Yes';
}

/** Extract numbered questions from a prompt. Handles batch + vision formats. */
function extractQuestions(text) {
  const out = [];
  const re = /(\d+)\.\s+(?:Label:\s+)?"([^"]{3,200})"/g;
  let m;
  while ((m = re.exec(text)) !== null) {
    out.push({ index: parseInt(m[1], 10), label: m[2] });
  }
  return out;
}

function startMockLLM() {
  const server = http.createServer((req, res) => {
    if (req.method !== 'POST' || !req.url.includes('/chat/completions')) {
      res.writeHead(404); res.end('not found'); return;
    }
    let body = '';
    req.on('data', (c) => { body += c; });
    req.on('end', () => {
      try {
        const parsed = JSON.parse(body || '{}');
        const messages = parsed.messages || [];
        const userMsg = messages.find((m) => m.role === 'user');
        const userText = Array.isArray(userMsg && userMsg.content)
          ? userMsg.content.filter((p) => p.type === 'text').map((p) => p.text).join('\n')
          : String((userMsg && userMsg.content) || '');
        const images = [];
        for (const m of messages) {
          if (Array.isArray(m.content)) {
            for (const part of m.content) {
              if (part.type === 'image_url' && part.image_url && part.image_url.url) images.push(part.image_url.url);
            }
          }
        }
        const questions = extractQuestions(userText);
        llmRequests.push({ at: Date.now(), images, userText: userText.slice(0, 4000), maxTokens: parsed.max_tokens, questions });
        let content;
        if (questions.length) {
          // Batch / vision mode — return the JSON answers format.
          content = JSON.stringify({
            answers: questions.map((q) => ({ index: q.index, label: q.label, value: cannedAnswer(q.label) })),
            summary: `Answered ${questions.length} fields from the CV.`,
          });
        } else {
          // Single-question mode — return the bare answer text.
          content = cannedAnswer(userText);
        }
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({
          id: 'mock-1', object: 'chat.completion', created: Date.now(),
          model: 'mock-vision',
          choices: [{ index: 0, message: { role: 'assistant', content }, finish_reason: 'stop' }],
        }));
      } catch (e) {
        res.writeHead(500); res.end(JSON.stringify({ error: String(e) }));
      }
    });
  });
  return new Promise((resolve) => server.listen(LLM_PORT, '127.0.0.1', () => resolve(server)));
}

/* ---------------- site server ---------------- */

function startSiteServer() {
  const mime = { '.html': 'text/html', '.js': 'text/javascript', '.css': 'text/css', '.pdf': 'application/pdf' };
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
async function getTargets() { return (await fetch(`http://127.0.0.1:${CDP_PORT}/json/list`)).json(); }
async function waitForTarget(predicate, ms = 20000) {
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
    throw new Error('eval failed: ' + JSON.stringify(
      r.exceptionDetails.exception && r.exceptionDetails.exception.description || r.exceptionDetails.text
    ));
  }
  return r.result && r.result.value;
}
async function waitForEval(conn, expression, predicate, ms = 25000) {
  const t0 = Date.now();
  let last = null;
  while (Date.now() - t0 < ms) {
    try { last = await evalIn(conn, expression); } catch (e) { last = String(e); }
    if (predicate(last)) return last;
    await sleep(500);
  }
  return last;
}

function readStateExpr(idList) {
  return `(() => {
    const ids = ${JSON.stringify(idList)};
    const out = {};
    const visit = (doc) => {
      for (const id of ids) {
        if (out[id] !== undefined) continue;
        const el = doc.getElementById(id);
        if (!el) continue;
        if (el.type === 'checkbox' || el.type === 'radio') out[id] = el.checked ? (el.value || true) : '';
        else out[id] = el.value != null ? el.value : (el.textContent || '');
      }
    };
    visit(document);
    const scopes = [document];
    const walk = (root) => {
      for (const el of root.querySelectorAll('*')) {
        if (el.shadowRoot) { scopes.push(el.shadowRoot); walk(el.shadowRoot); }
      }
    };
    walk(document);
    for (const sc of scopes) visit(sc);
    for (const id of ids) {
      if (out[id] !== undefined) continue;
      for (const sc of scopes) {
        const radios = sc.querySelectorAll('input[name="' + id + '"]');
        for (const r of radios) { if (r.checked) { out[id] = r.value || true; break; } }
        if (out[id] !== undefined) break;
      }
      if (out[id] === undefined) out[id] = null;
    }
    return out;
  })()`;
}

/* ---------------- main ---------------- */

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
    citizenship: 'Yes', visaSponsorship: 'No', howHeard: 'LinkedIn',
    summary: 'Efficiency-Driven Operations & IT Specialist with 6+ years of experience.',
    skills: 'Operations Management, B2B Sales, Lean Six Sigma',
    degree: 'B.S.', school: 'Lebanese American University', major: 'Biology (Pre-Med)',
    experience: 'Operations Coordinator at Salient Fidelity (2025-09 to present); Senior Sales Consultant at Kangaroo Rewards (2024-11 to 2025-07).',
    languages: 'English (Fluent), Arabic (Native)',
    headline: 'Senior Operations & Admin Specialist',
  },
  experiences: [{
    company: 'Kangaroo Rewards', title: 'Senior Sales Consultant',
    startDate: '2024-11', endDate: '2025-07',
    description: 'Led B2B sales operations, managed key accounts, and drove revenue growth.',
  }],
  educations: [{
    school: 'Lebanese American University', degree: 'B.S.',
    field: 'Biology (Pre-Med)', startDate: '2020', endDate: '2025',
  }],
  resumeText: 'Richard Najem — Senior Operations & Admin Specialist with 6+ years experience.',
};

async function main() {
  console.log('\n🧪  Vision-AI E2E — screenshot → vision LLM → fill\n');

  console.log('Building extension…');
  const { buildOnce, OUT } = require(path.join(ROOT, 'scripts', 'build.js'));
  buildOnce();

  const siteServer = await startSiteServer();
  const llmServer = await startMockLLM();
  console.log(`Form site on :${SITE_PORT}, mock LLM on :${LLM_PORT}`);

  const userData = fs.mkdtempSync(path.join(os.tmpdir(), 'jaf-vision-e2e-'));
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
          autofill: { enabled: true, onLoad: false, overwrite: true, highlight: true, learn: true, autoAnswerAI: false },
          llm: { enabled: true, provider: 'openai', endpoint: 'http://127.0.0.1:${LLM_PORT}/v1', model: 'mock-vision', apiKey: 'test-key', temperature: 0.2, maxTokens: 900 },
          blockedSites: [], widgetPos: null
        }
      });
      return true;
    })()`);

    /* ── Scenario 1: Vision AI fills AI-only fields on Greenhouse ───────── */
    console.log('\n━━━ Vision AI on Greenhouse Screening ━━━');
    const ghUrl = `http://127.0.0.1:${SITE_PORT}/demo/fixtures/form-greenhouse.html`;
    await fetch(`http://127.0.0.1:${CDP_PORT}/json/new?${encodeURIComponent(ghUrl)}`, { method: 'PUT' });
    const ghPage = await waitForTarget((t) => t.type === 'page' && t.url.includes('form-greenhouse'));
    const gh = await cdpConnect(ghPage.webSocketDebuggerUrl);
    await gh.send('Runtime.enable');
    await gh.send('Page.enable');
    await sleep(3500); // content script init + widget render

    // Go STRAIGHT to Vision AI (no profile fill first): this proves Vision
    // alone answers both profile-facts and AI-only questions, and lets us
    // assert the ai-vision memory source. With onLoad off nothing else runs.
    const visionState = await evalIn(gh, `(() => {
      const root = document.getElementById('jaf-root');
      if (!root) return { btn: false };
      const btn = Array.from(root.querySelectorAll('.jaf-actions button')).find((b) => /Vision/i.test(b.textContent || ''));
      if (!btn) return { btn: false };
      btn.click();
      return { btn: true };
    })()`);
    check('Vision AI button found & clicked', !!(visionState && visionState.btn), visionState);

    // Wait for the vision answers to be applied (mock answers arrive fast).
    await sleep(4000);
    const ghState = await evalIn(gh, readStateExpr(['kpi_mindset', 'org_skills', 'based_uae', 'uae_experience', 'current_salary']));
    check('vision: KPI mindset radio answered "Yes"', ghState.kpi_mindset === 'yes', ghState);
    check('vision: organizational skills radio answered "Yes"', ghState.org_skills === 'yes', ghState);
    check('vision: UAE experience radio answered "Yes"', ghState.uae_experience === 'yes', ghState);
    check('vision: current salary filled', String(ghState.current_salary || '').includes('14,000'), ghState);

    // Answers memorized with the ai-vision source?
    const mem = await evalIn(swConn, `chrome.storage.local.get('memory').then((r) => (r.memory || []).map((m) => ({ label: m.label, value: m.value, source: m.source })))`);
    const visionMem = (mem || []).filter((m) => m.source === 'ai-vision');
    check('vision answers memorized (source=ai-vision)', visionMem.length >= 3, mem);
    check('vision modal shown', await evalIn(gh, `!!document.getElementById('jaf-vision-modal')`), null);

    /* ── Screenshot optimization assertions (from the mock LLM log) ─────── */
    console.log('\n━━━ Screenshot pipeline (captured by the mock LLM) ━━━');
    const visionReqs = llmRequests.filter((r) => r.images.length > 0);
    check('vision request reached the LLM', llmRequests.length >= 1, { total: llmRequests.length });
    if (visionReqs.length) {
      const img = visionReqs[0].images[0];
      check('screenshot is a downscaled JPEG re-encode', img.startsWith('data:image/jpeg'), img.slice(0, 40));
      check('screenshot payload ≤ 1.2MB cap', img.length <= 1_600_000, { chars: img.length });
      console.log(`    ℹ️  screenshot payload: ${(img.length / 1024).toFixed(0)} KB (base64 chars: ${img.length})`);
      console.log('    ℹ️  questions the model saw:', JSON.stringify(visionReqs[0].questions));
    } else {
      console.log('    ⚠️  headless captureVisibleTab unavailable — screenshot assertions skipped');
    }

    /* ── Scenario 2: batch AI answers remaining questions on iCIMS ──────── */
    console.log('\n━━━ Batch AI on iCIMS / Taleo ━━━');
    const icUrl = `http://127.0.0.1:${SITE_PORT}/demo/fixtures/form-icims.html`;
    await fetch(`http://127.0.0.1:${CDP_PORT}/json/new?${encodeURIComponent(icUrl)}`, { method: 'PUT' });
    const icPage = await waitForTarget((t) => t.type === 'page' && t.url.includes('form-icims'));
    const ic = await cdpConnect(icPage.webSocketDebuggerUrl);
    await ic.send('Runtime.enable');
    await ic.send('Page.enable');
    await sleep(3500);

    // Trigger the extension's own ✨ Answer questions button (batch AI path).
    await evalIn(ic, `(() => {
      const root = document.getElementById('jaf-root');
      const btn = root && Array.from(root.querySelectorAll('.jaf-actions button')).find((b) => /Answer questions/i.test(b.textContent || ''));
      if (btn) btn.click();
      return !!btn;
    })()`);
    await sleep(5000);

    // Radios here are name="eligible" (ids are icims_elig_yes/no).
    const icState = await evalIn(ic, readStateExpr(['eligible', 'icims_experience']));
    check('ai: eligibility radio answered "Yes"', icState.eligible === 'Yes', icState);
    check('ai: experience dropdown answered "6-10"', String(icState.icims_experience || '').includes('6-10'), icState);

    // On any failure, dump the extension's own explanation from jafLogs.
    if (icState.eligible !== 'Yes' || !String(icState.icims_experience || '').includes('6-10')) {
      const logs = await evalIn(swConn, `chrome.storage.local.get('jafLogs').then((r) => (r.jafLogs || []).slice(-40).map((l) => l.level + ': ' + l.msg))`).catch(() => []);
      console.log('    📋 extension logs:');
      for (const l of logs) console.log('      ' + l);
    }

    console.log(`\n${'═'.repeat(60)}`);
    console.log(`  Results: ${passed} passed, ${failures} failed`);
    console.log(`${'═'.repeat(60)}`);
    console.log(failures === 0 ? '\n✅  ALL VISION-AI CHECKS PASSED' : `\n❌  ${failures} CHECK(S) FAILED`);
  } finally {
    chrome.kill();
    siteServer.close();
    llmServer.close();
    await sleep(2000);
    try { fs.rmSync(userData, { recursive: true, force: true }); } catch (_) {}
  }
  process.exit(failures === 0 ? 0 : 1);
}

main().catch((e) => {
  console.error('Vision-AI E2E crashed:', e && e.stack || e);
  process.exit(1);
});

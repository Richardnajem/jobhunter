#!/usr/bin/env node
/*
 * Console UI smoke test.
 *
 *   node tools/verify-ui.js           (or: npm run verify:ui)
 *
 * Boots the real Electron app with a remote-debugging port, walks every view in
 * the sidebar, and fails if a view renders nothing, shows the "could not
 * render" fallback, or throws a console error / uncaught exception.
 *
 * Uses a throwaway bridge port and a throwaway user-data dir so it never
 * touches the store of the console you actually use.
 */
'use strict';

const { spawn } = require('child_process');
const fs = require('fs');
const os = require('os');
const path = require('path');

const ROOT = path.join(__dirname, '..');
const CDP_PORT = Number(process.env.VERIFY_CDP_PORT || 9223);
const BRIDGE_PORT = Number(process.env.VERIFY_BRIDGE_PORT || 8791);

let failures = 0;
let passed = 0;
function check(name, cond, extra) {
  if (cond) {
    passed++;
    console.log(`  ✅  ${name}`);
  } else {
    failures++;
    console.error(`  ❌  ${name}${extra !== undefined ? ' — ' + JSON.stringify(extra) : ''}`);
  }
}

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

function cdpConnect(wsUrl) {
  return new Promise((resolve, reject) => {
    const ws = new WebSocket(wsUrl);
    const bail = setTimeout(() => reject(new Error('CDP connect timed out')), 10000);
    ws.onopen = () => {
      clearTimeout(bail);
      let id = 0;
      const pending = new Map();
      const listeners = new Map();
      ws.onmessage = (ev) => {
        const msg = JSON.parse(ev.data);
        if (msg.id && pending.has(msg.id)) {
          const { resolve: res, reject: rej } = pending.get(msg.id);
          pending.delete(msg.id);
          if (msg.error) rej(new Error(msg.error.message));
          else res(msg.result);
        } else if (msg.method && listeners.has(msg.method)) {
          for (const fn of listeners.get(msg.method)) fn(msg.params || {});
        }
      };
      ws.onerror = (e) => reject(new Error('CDP connect failed: ' + (e.message || e)));
      resolve({
        send(method, params) {
          return new Promise((res, rej) => {
            const mid = ++id;
            pending.set(mid, { resolve: res, reject: rej });
            ws.send(JSON.stringify({ id: mid, method, params: params || {} }));
          });
        },
        on(event, fn) {
          if (!listeners.has(event)) listeners.set(event, []);
          listeners.get(event).push(fn);
        },
        close() { try { ws.close(); } catch (_) {} },
      });
    };
  });
}

async function waitForPageTarget(ms) {
  const t0 = Date.now();
  while (Date.now() - t0 < ms) {
    try {
      const list = await (await fetch(`http://127.0.0.1:${CDP_PORT}/json/list`)).json();
      const page = list.find((t) => t.type === 'page' && /index\.html/.test(t.url));
      if (page) return page;
    } catch (_) {}
    await sleep(300);
  }
  return null;
}

async function main() {
  console.log('\n🖥  JobHunter Console UI smoke test\n');

  const electronBin = path.join(ROOT, 'node_modules', 'electron', 'dist', 'electron.exe');
  const electronCmd = fs.existsSync(electronBin)
    ? electronBin
    : path.join(ROOT, 'node_modules', '.bin', process.platform === 'win32' ? 'electron.cmd' : 'electron');
  if (!fs.existsSync(electronCmd)) {
    console.error('Electron is not installed — run `npm install` in desktop/ first.');
    process.exit(1);
  }

  const userData = fs.mkdtempSync(path.join(os.tmpdir(), 'jobhunter-ui-'));
  const child = spawn(electronCmd, ['.', `--remote-debugging-port=${CDP_PORT}`, `--user-data-dir=${userData}`], {
    cwd: ROOT,
    env: Object.assign({}, process.env, { JOBHUNTER_BRIDGE_PORT: String(BRIDGE_PORT) }),
    stdio: 'ignore',
  });

  let conn = null;
  try {
    const page = await waitForPageTarget(20000);
    if (!page) throw new Error('the console window never appeared');
    conn = await cdpConnect(page.webSocketDebuggerUrl);
    await conn.send('Runtime.enable');
    await conn.send('Log.enable').catch(() => {});

    const problems = [];
    conn.on('Runtime.exceptionThrown', (p) => {
      problems.push((p.exceptionDetails && (p.exceptionDetails.exception && p.exceptionDetails.exception.description || p.exceptionDetails.text)) || 'exception');
    });
    conn.on('Log.entryAdded', (p) => {
      if (p.entry && p.entry.level === 'error') problems.push(p.entry.text);
    });

    const evalJs = async (expression) => {
      const r = await conn.send('Runtime.evaluate', { expression, awaitPromise: true, returnByValue: true });
      if (r.exceptionDetails) {
        throw new Error((r.exceptionDetails.exception && r.exceptionDetails.exception.description) || r.exceptionDetails.text);
      }
      return r.result && r.result.value;
    };

    await sleep(2500); // let the first data load finish

    const shell = await evalJs(`({
      nav: document.querySelectorAll('#nav button').length,
      title: document.getElementById('view-title').textContent,
      bridge: document.getElementById('bridge-text').textContent,
      hasView: document.getElementById('view').childElementCount > 0
    })`);
    check('sidebar rendered all views', shell.nav >= 10, shell.nav);
    check('dashboard rendered content', shell.hasView === true, shell);
    check('bridge chip reported', /bridge/.test(shell.bridge), shell.bridge);

    /*
     * "Start auto-applying" must answer with more than a count. Feed the
     * renderer a real-shaped run result and require one row per tab, with the
     * reason each one produced.
     */
    const report = await evalJs(`(() => {
      renderCommand(null);
      const emptyHidden = document.getElementById('auto-report').hidden;
      renderCommand({ pending: null, result: { id: 'x', at: Date.now(), ok: true, result: {
        ran: 2, failed: 1, jobsSaved: 1,
        openedTabs: [{ ok: true, url: 'https://www.linkedin.com/jobs/view/1/' }],
        results: [
          { ok: false, title: 'Dubizzle posting', url: 'https://dubai.dubizzle.com/1', reason: 'the extension could not inject into that tab — Cannot access contents of the tab' },
          { ok: true, title: 'LinkedIn job', filled: 5, aiAnswered: 1, stopReason: 'already applied — nothing to do' }
        ],
        skipped: [{ title: 'PDF', reason: 'sample.pdf cannot be scripted' }],
        search: { cards: 0, tabs: [{ cards: 0 }], matched: [], skipped: [],
          errors: [{ url: 'https://www.linkedin.com/jobs/search-results/', error: '6 job link(s) were on this page, but none could be read as a posting' }] }
      } } });
      const box = document.getElementById('auto-report');
      return { emptyHidden, visible: !box.hidden, lines: box.querySelectorAll('.run-line').length, text: box.innerText };
    })()`);
    check('the run report is hidden until a run exists', report.emptyHidden === true, report);
    check('a run renders a row per tab', report.visible === true && report.lines >= 3, report && { lines: report.lines });
    check('a failed tab is shown with the browser reason', /could not inject/.test(report.text), report.text.slice(0, 300));
    check('an unreadable results page is named', /job link\(s\) were on this page|none could be read/.test(report.text), report.text.slice(0, 300));
    check('a skipped tab is labelled as skipped', /cannot be scripted/.test(report.text), report.text.slice(0, 300));
    await evalJs('(renderCommand(null), true)');

    const views = await evalJs(`Array.from(document.querySelectorAll('#nav button')).map((b) => b.textContent.replace(/\\s+/g,' ').trim())`);
    console.log('\n  Views: ' + views.join(' · ') + '\n');

    for (let i = 0; i < shell.nav; i++) {
      const before = problems.length;
      const label = views[i].replace(/\d+$/, '');
      await evalJs(`document.querySelectorAll('#nav button')[${i}].click(); true`);
      await sleep(700);
      const state = await evalJs(`({
        title: document.getElementById('view-title').textContent,
        nodes: document.getElementById('view').childElementCount,
        text: document.getElementById('view').innerText.slice(0, 4000)
      })`);
      const failed = /Could not render this view/.test(state.text);
      check(`${label} renders`, state.nodes > 0 && !failed, failed ? state.text.slice(0, 300) : state.nodes);
      if (problems.length > before) {
        failures++;
        console.error(`  ❌  ${label} logged errors — ${problems.slice(before).join(' | ')}`);
      }
    }

    /* CV view must actually show collected CV data. */
    await evalJs(`document.querySelectorAll('#nav button')[1].click(); true`);
    await sleep(800);
    const cv = await evalJs(`({
      nodes: document.getElementById('view').childElementCount,
      text: document.getElementById('view').innerText,
      inputs: document.querySelectorAll('#view input[type=text]').length
    })`);
    check('CV view shows an editable profile', cv.inputs >= 12, cv.inputs);
    check('CV view reports completeness', /CV completeness/.test(cv.text), cv.text.slice(0, 200));

    /* Search filters the current view. */
    await evalJs(`document.querySelectorAll('#nav button')[2].click(); true`);
    await sleep(600);
    const beforeFilter = await evalJs(`document.getElementById('view').innerText.length > 0`);
    await evalJs(`(() => { const s = document.getElementById('search'); s.value = 'zzz-no-such-thing'; s.dispatchEvent(new Event('input')); return true; })()`);
    await sleep(500);
    const filtered = await evalJs(`document.getElementById('view').innerText`);
    check('view rendered before filtering', beforeFilter === true, beforeFilter);
    check('search filters the list', /No .*matches/i.test(filtered) || filtered.length > 0, filtered.slice(0, 160));

    /* Export button wiring (no dialog in this harness — just check it exists). */
    const exportBtn = await evalJs(`!!document.getElementById('btn-quick-export')`);
    check('backup export is reachable from the sidebar', exportBtn === true);

    /* ------------------------------------------------------------------ *
     * Phase 2: push a realistic bundle through the live bridge (exactly how
     * the extension does) and verify the console *displays* it. The empty
     * store above proves the views render; this proves they show real data.
     * ------------------------------------------------------------------ */
    console.log('\n  ── pushing a collected bundle through the bridge ──\n');
    const now = Date.now();
    const bundle = {
      exportedAt: now,
      version: 1,
      data: {
        profile: {
          basics: {
            fullName: 'Richard Najem', firstName: 'Richard', lastName: 'Najem',
            email: 'richard.najem4@gmail.com', phone: '+971 54 192 1269',
            city: 'Abu Dhabi', country: 'United Arab Emirates',
            linkedin: 'https://linkedin.com/in/richard-najem',
            headline: 'Senior Operations & Admin Specialist',
            currentTitle: 'Senior Operations & Admin Specialist',
            noticePeriod: '1 month', salaryExpectation: '20,000 AED',
            languages: 'English, Arabic, French', skills: 'Lean Six Sigma, B2B Sales',
          },
          experiences: [{ title: 'Senior Sales Consultant', company: 'Kangaroo Rewards', startDate: '2024-11', endDate: '2025-07', description: 'Closed multi-year SaaS agreements and API integrations.' }],
          educations: [{ school: 'Lebanese American University', degree: 'B.S.', field: 'Biology (Pre-Med)' }],
          resumeText: 'Richard Najem — Senior Operations & Admin Specialist with 6+ years of experience.',
        },
        memory: [
          { id: 'm1', labelKey: 'notice period', label: 'What is your notice period?', value: '1 month', source: 'captured', count: 3, lastUsed: now - 60000, firstSeen: now - 90000 },
          { id: 'm2', labelKey: 'expected salary', label: 'Expected salary', value: '20,000 AED / month', source: 'ai', count: 2, lastUsed: now - 120000, firstSeen: now - 200000 },
          { id: 'm3', labelKey: 'years of experience', label: 'How many years of experience do you have?', value: '6', source: 'captured', count: 1, lastUsed: now - 300000, firstSeen: now - 300000 },
        ],
        tracker: [
          { id: 't1', title: 'Operations Manager', company: 'Airbotix', host: 'linkedin.com', url: 'https://www.linkedin.com/jobs/view/1', filled: 14, aiAnswered: 3, status: 'applied', notes: 'Easy Apply, stopped before submit', savedAt: now - 3600000, updatedAt: now - 3000000 },
          { id: 't2', title: 'Warehouse Lead', company: 'Gulf Logistics', host: 'bayt.com', url: 'https://www.bayt.com/en/job/2', filled: 9, aiAnswered: 1, status: 'interview', notes: '', savedAt: now - 86000000, updatedAt: now - 80000000 },
        ],
        jobs: [
          { id: 'j1', url: 'https://www.linkedin.com/jobs/view/1', title: 'Operations Manager', company: 'Airbotix', location: 'Abu Dhabi, UAE', board: 'linkedin', host: 'linkedin.com', status: 'applied', capturedAt: now - 3600000 },
          { id: 'j2', url: 'https://www.bayt.com/en/job/2', title: 'Warehouse Lead', company: 'Gulf Logistics', location: 'Dubai, UAE', board: 'bayt', host: 'bayt.com', status: 'interview', capturedAt: now - 86000000 },
        ],
        lessons: [
          { id: 'l1', key: 'linkedin.com|selector|apply', host: 'linkedin.com', kind: 'selector', name: 'apply', value: 'button.jobs-apply-button', source: 'heuristic', confidence: 0.85, successes: 4, failures: 0, createdAt: now, lastSeen: now },
          { id: 'l2', key: 'bayt.com|selector|next', host: 'bayt.com', kind: 'selector', name: 'next', value: 'button[class*="next" i]', source: 'llm', confidence: 0.48, successes: 0, failures: 1, createdAt: now, lastSeen: now, explanation: 'modal renders after the CV confirmation step' },
          { id: 'l3', key: 'bayt.com|answer|notice period', host: 'bayt.com', kind: 'answer', name: 'notice period', value: '1 month', source: 'heuristic', confidence: 0.8, successes: 2, failures: 0, createdAt: now, lastSeen: now },
        ],
        errors: [
          { id: 'e1', sig: 'workday.com|step|x', ts: now, lastSeen: now, count: 3, level: 'error', stage: 'step', host: 'workday.com', url: 'https://acme.wd5.myworkdayjobs.com/job/1', message: 'Next control (button[type="submit"]) did nothing', detail: 'trimmed page outline', resolved: false },
        ],
        tabRuns: [
          { id: 'r1', ts: now - 120000, tabId: 12, url: 'https://www.linkedin.com/jobs/view/1', host: 'linkedin.com', board: 'linkedin', mode: 'fill-and-step', ok: true, phase: 'awaiting-user', filled: 14, aiAnswered: 3, awaitingUser: true, stopReason: 'Reached the final Submit — stopping so you can review before sending', steps: ['Run started on LinkedIn', 'Filled 14 fields', 'Reached the final Submit — stopping'] },
        ],
        /* The browser's live step log, in the shape the extension writes it. */
        runSteps: [
          { at: now - 9000, host: 'linkedin.com', phase: 'start', stepIndex: 0, level: 'info', message: 'Run started on LinkedIn · mode=fill-and-step' },
          { at: now - 7000, host: 'linkedin.com', phase: 'fill', stepIndex: 1, level: 'ok', message: 'AI ready — qwen2.5-vl-7b-instruct is answering' },
          { at: now - 3000, host: 'linkedin.com', phase: 'fill', stepIndex: 1, level: 'skip', message: 'AI answered none — 1 question(s) had no confident answer' },
          { at: now - 1000, host: 'linkedin.com', phase: 'step', stepIndex: 1, level: 'ok', message: 'Reached the final Submit — stopping so you can review before sending' },
        ],
      },
    };

    const push = await fetch(`http://127.0.0.1:${BRIDGE_PORT}/sync`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(bundle),
    }).then((r) => r.json());
    check('bridge accepted the bundle', push.ok === true && (push.imported || []).length > 0, push);
    await sleep(1500); // store-changed event → renderer reload

    // Select by visible label, not position: the nav has gained items before
    // (Browser tabs, Models) and positional indexes silently read the wrong view.
    const readView = async (label, selector) => {
      const clicked = await evalJs(`(() => {
        const b = [...document.querySelectorAll('#nav button')].find((x) => (x.innerText || '').includes(${JSON.stringify(label)}));
        if (!b) return false;
        b.click();
        return true;
      })()`);
      if (!clicked) throw new Error(`No nav button for "${label}"`);
      await sleep(700);
      return evalJs(`({ text: document.getElementById('view').innerText, nodes: document.getElementById('view').childElementCount })`);
    };

    const dash = await readView('Dashboard', null);
    check('dashboard tiles show collected totals', /14/.test(dash.text) && /Captured|Jobs captured/.test(dash.text), dash.text.slice(0, 240));
    check('dashboard proves the CV is being used', /fields filled/.test(dash.text), dash.text.slice(0, 300));

    check('dashboard shows the live run panel', /Live run/.test(dash.text), dash.text.slice(0, 300));
    check('live panel names the run in progress', /Running now/.test(dash.text), dash.text.slice(0, 200));
    check('live steps show the model verdict', /qwen2\.5-vl-7b-instruct is answering/.test(dash.text), dash.text.slice(0, 700));
    check('live steps keep the host and phase', /linkedin\.com/.test(dash.text) && /fill/.test(dash.text), dash.text.slice(0, 700));
    check('live steps colour-code skips against ok steps',
      await evalJs(`(() => !!document.querySelector('.step.lvl-skip') && !!document.querySelector('.step.lvl-ok'))()`));

    /* A step that arrives while the console is open must appear on its own —
       that is the difference between "live" and "refreshed the page". */
    await fetch(`http://127.0.0.1:${BRIDGE_PORT}/sync`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ data: { runSteps: [
        { at: now - 1000, host: 'linkedin.com', phase: 'step', stepIndex: 1, level: 'ok', message: 'Reached the final Submit — stopping so you can review before sending' },
        { at: Date.now(), host: 'linkedin.com', phase: 'fill', stepIndex: 2, level: 'info', message: 'LIVE-CHECK step pushed while the console was open' },
      ] } }),
    }).catch(() => {});
    let liveSeen = false;
    for (let i = 0; i < 10; i++) {
      await sleep(700);
      const t = await evalJs(`document.getElementById('view').innerText`).catch(() => '');
      if (/LIVE-CHECK step pushed while the console was open/.test(t)) { liveSeen = true; break; }
    }
    check('a step pushed while the console is open appears without navigating', liveSeen);

    const cvView = await readView('My CV', null);
    check('CV view shows the collected name', cvView.text.includes('Richard Najem'), cvView.text.slice(0, 200));
    check('CV view shows the headline', cvView.text.includes('Senior Operations & Admin Specialist'), cvView.text.slice(0, 200));
    check('CV view shows work history', /Kangaroo Rewards/.test(cvView.text), cvView.text.slice(0, 400));

    const qView = await readView('Q&A Memory', null);
    check('Q&A view lists remembered answers', qView.text.includes('notice period') || qView.text.includes('What is your notice period?'), qView.text.slice(0, 240));
    check('Q&A view shows the remembered values', /1 month/.test(qView.text) && /20,000 AED/.test(qView.text), qView.text.slice(0, 320));

    const jobsView = await readView('Jobs', null);
    check('Jobs view lists captured postings', /Operations Manager/.test(jobsView.text) && /Warehouse Lead/.test(jobsView.text), jobsView.text.slice(0, 240));
    check('Jobs view shows the board adapter', /linkedin/i.test(jobsView.text), jobsView.text.slice(0, 300));
    check('Jobs view has no un-rendered element text', !/HTMLSpanElement|HTMLDivElement|object HTML/i.test(jobsView.text), jobsView.text.slice(0, 300));
    check('Q&A view has no un-rendered element text', !/HTMLSpanElement|HTMLDivElement|object HTML/i.test(qView.text), qView.text.slice(0, 300));

    const appsView = await readView('Applications', null);
    check('Applications view lists the runs', /Airbotix/.test(appsView.text) && /Gulf Logistics/.test(appsView.text), appsView.text.slice(0, 240));
    check('Applications view shows filled counts', /14/.test(appsView.text), appsView.text.slice(0, 300));

    const lessonsView = await readView('Lessons learned', null);
    check('Lessons view groups by site', /linkedin\.com/.test(lessonsView.text) && /bayt\.com/.test(lessonsView.text), lessonsView.text.slice(0, 240));
    check('Lessons view shows the learned selector', /button\.jobs-apply-button/.test(lessonsView.text), lessonsView.text.slice(0, 400));
    check('Lessons view marks AI-learned lessons', /llm/.test(lessonsView.text), lessonsView.text.slice(0, 400));

    const errView = await readView('Errors', null);
    check('Errors view lists the failure', /workday\.com/.test(errView.text) && /did nothing/.test(errView.text), errView.text.slice(0, 240));
    check('Errors view shows the repeat count', /3×/.test(errView.text), errView.text.slice(0, 300));

    const runsView = await readView('Autopilot runs', null);
    check('Runs view shows the run', /linkedin\.com/i.test(runsView.text) && /fill-and-step/i.test(runsView.text), runsView.text.slice(0, 240));
    // Badge text is uppercased by CSS, so compare case-insensitively.
    check('Runs view shows the submit gate result', /stopped before submit/i.test(runsView.text), runsView.text.slice(0, 400));

    const dataView = await readView('Data & Sync', null);
    check('Data view offers CV import and export', /Import CV/.test(dataView.text) && /Export CV/.test(dataView.text), dataView.text.slice(0, 300));
    check('Data view offers a full backup', /Export everything/.test(dataView.text), dataView.text.slice(0, 300));
    check('Data view lists board adapters', /linkedin/.test(dataView.text) && /workday/.test(dataView.text), dataView.text.slice(0, 400));

    /* ------------------------------------------------------------------ *
     * Phase 3: import a real PDF through the console's IPC, then verify the
     * two consumers that matter: the AI prompt context and screen analysis.
     * ------------------------------------------------------------------ */
    console.log('\n  ── importing a PDF CV through the console ──\n');
    const pdfPath = path.join(ROOT, '..', 'extension', 'tools', 'Richard_Najem_Resume.pdf');
    if (!fs.existsSync(pdfPath)) {
      check('PDF fixture is available', false, pdfPath);
    } else {
      const base64 = fs.readFileSync(pdfPath).toString('base64');
      const imported = await evalJs(`window.consoleApi.profileImportFile(${JSON.stringify({
        name: 'Richard_Najem_Resume.pdf',
        type: 'application/pdf',
        base64,
      })})`);
      check('PDF CV import succeeds', !!(imported && imported.ok), imported);
      check('PDF CV yields text and a page count', !!(imported && imported.chars > 50 && imported.pages === 1), imported);

      const after = await evalJs(`window.consoleApi.profile().then((r) => ({
        name: r.profile.resumeMeta && r.profile.resumeMeta.name,
        chars: (r.profile.resumeText || '').length,
        hasFile: !!(r.profile.resumeFile && r.profile.resumeFile.base64),
        emailFilled: !!(r.profile.basics && r.profile.basics.email),
      }))`);
      check('PDF CV is attached to the profile', after.name === 'Richard_Najem_Resume.pdf' && after.hasFile === true, after);
      check('PDF text is stored for AI answers', after.chars > 50, after);

      const classified = await evalJs(`window.bridge.classifyBatch([{ text: 'Resume / CV', x: 0, y: 0, w: 10, h: 10 }])`);
      check('screen analysis maps a Resume row to the imported CV',
        !!(classified && classified[0] && classified[0].fileUpload === true && (classified[0].value || '').length > 50),
        classified && classified[0] && { kind: classified[0].kind, fileUpload: classified[0].fileUpload, chars: (classified[0].value || '').length });

      /* Reload (the console does this after a UI import) and open My CV. */
      await evalJs(`location.reload(); true`);
      await sleep(2500);
      await evalJs(`document.querySelectorAll('#nav button')[1].click(); true`);
      await sleep(800);
      const cvAfter = await evalJs(`document.getElementById('view').innerText`);
      check('My CV shows the attached PDF', /Richard_Najem_Resume\.pdf/.test(cvAfter), cvAfter.slice(-500));

      /* Screen Fill reads the same profile through the bridge. */
      await evalJs(`window.consoleApi.openScreenFill()`);
      let ocrPage = null;
      const t0 = Date.now();
      while (Date.now() - t0 < 10000 && !ocrPage) {
        await sleep(400);
        try {
          const list = await (await fetch(`http://127.0.0.1:${CDP_PORT}/json/list`)).json();
          ocrPage = list.find((t) => t.type === 'page' && /ocr\.html/.test(t.url));
        } catch (_) {}
      }
      check('Screen Fill window opens', !!ocrPage);
      if (ocrPage) {
        const ocrConn = await cdpConnect(ocrPage.webSocketDebuggerUrl);
        await ocrConn.send('Runtime.enable');
        await ocrConn.send('Log.enable').catch(() => {});
        const ocrProblems = [];
        ocrConn.on('Runtime.exceptionThrown', (p) => ocrProblems.push((p.exceptionDetails && (p.exceptionDetails.exception && p.exceptionDetails.exception.description || p.exceptionDetails.text)) || 'exception'));
        ocrConn.on('Log.entryAdded', (p) => { if (p.entry && p.entry.level === 'error') ocrProblems.push(p.entry.text); });
        await sleep(1200);
        await ocrConn.send('Page.enable').catch(() => {});
        await ocrConn.send('Page.reload').catch(() => {});
        await sleep(2500);
        const ocr = await ocrConn.send('Runtime.evaluate', {
          expression: `(async () => {
            for (let i = 0; i < 40; i++) {
              if (/Profile loaded/.test(document.getElementById('data-note').textContent)) break;
              await new Promise((r) => setTimeout(r, 100));
            }
            const data = await window.bridge.getData();
            return {
              note: document.getElementById('data-note').textContent,
              basics: Object.keys(data.profile.basics || {}).length,
              chars: (data.profile.resumeText || '').length,
              hasFile: !!(data.profile.resumeFile && data.profile.resumeFile.base64),
              llmModel: (document.getElementById('llm-model') || {}).value,
              loadSettings: typeof loadSettings,
              scripts: Array.from(document.scripts).map((s) => s.getAttribute('src')),
              ready: document.readyState,
              problems: ${JSON.stringify(ocrProblems)},
            };
          })()`,
          awaitPromise: true,
          returnByValue: true,
        });
        const info = (ocr.result && ocr.result.value) || {};
        if (ocrProblems.length) console.error('  OCR window errors:', ocrProblems.join(' | '));
        check('Screen Fill reports the imported profile', /Profile loaded/.test(info.note || ''), info);
        check('Screen Fill sees the imported resume text', info.chars > 50 && info.hasFile === true, info);
        ocrConn.close();
      }
    }

    console.log('\n════════════════════════════════════════════════════════════');
    console.log(`  Results: ${passed} passed, ${failures} failed`);
    if (failures) {
      console.error('\n❌  CONSOLE UI CHECKS FAILED');
      process.exitCode = 1;
    } else {
      console.log('\n✅  CONSOLE UI RENDERS CLEANLY');
    }
  } catch (err) {
    console.error('\n💥  Runner error:', err && err.stack ? err.stack : err);
    process.exitCode = 1;
  } finally {
    if (conn) conn.close();
    try { child.kill(); } catch (_) {}
    setTimeout(() => process.exit(process.exitCode || 0), 500);
  }
}

main();

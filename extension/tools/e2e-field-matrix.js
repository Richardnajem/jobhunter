#!/usr/bin/env node
/*
 * Field-type coverage matrix — one Chrome session, all fixtures, one page
 * per fixture. For each fixture: wait for on-load autofill, click the
 * widget's manual Fill for stragglers, then report each field by type
 * (text, email, tel, url, textarea, select, yes/no radio, consent radio,
 * multi-select checkbox, native/masked date, shadow DOM, SPA late-mount).
 * Exits 1 if any fillable field of a covered type is empty.
 *
 *   node tools/e2e-field-matrix.js
 */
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

/* Hard watchdog so a stuck WebSocket can never hang the run forever. */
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

/* ---------------- fixtures ----------------
 * verify: field-id → expected substring (null = skipped, AI-only).
 * types:  field-id → field-type tag for the matrix report.
 * expectCounts: exact widget detection counts — profile/memory/question/
 * unknown buckets + total. Pins "the right amount of fields detected": any
 * regression in discovery/classification (double rows, dropped fields,
 * captcha boxes creeping in) fails loudly here.
 */
const FIXTURES = [
  {
    name: 'Deel / DOOHR',
    file: 'demo/fixtures/form-deel.html',
    verify: {
      date_available: '2026',
      website: 'richardnajem.com',
      linkedin: 'linkedin.com/in/richard-najem',
    },
    types: { date_available: 'masked-date', website: 'url', linkedin: 'url' },
    /* resume upload is manual (own bucket); captcha box must be suppressed. */
    expectCounts: { profile: 3, memory: 0, question: 0, unknown: 0, total: 3 },
  },
  {
    name: 'Greenhouse Screening',
    file: 'demo/fixtures/form-greenhouse.html',
    verify: {
      based_uae: 'yes',
      notice_period: '1 month',
      expected_salary: '20,000 AED',
    },
    types: { based_uae: 'radio-boolean', notice_period: 'text', expected_salary: 'text' },
    /* 3 soft-skill radio questions have no CV mapping → unknown; the 4th
     * ("currently based in…") matches location. current salary is its own
     * profile key — it must NOT merge into expected salary. */
    expectCounts: { profile: 6, memory: 0, question: 0, unknown: 1, total: 7 },
  },
  {
    name: 'Workday Career',
    file: 'demo/fixtures/form-workday.html',
    verify: {
      wd_firstName: 'Richard',
      wd_lastName: 'Najem',
      wd_email: 'richard.najem4@gmail.com',
      wd_phone: '+971 54 192 1269',
      wd_coverLetter: 'Dear Hiring Manager',
    },
    types: {
      wd_firstName: 'text', wd_lastName: 'text', wd_email: 'email',
      wd_phone: 'tel', wd_coverLetter: 'textarea',
    },
    /* country-code box is readonly (skipped), "Additional files" is not a
     * resume upload (excluded); CV upload sits in its own resume bucket. */
    expectCounts: { profile: 5, memory: 0, question: 0, unknown: 0, total: 5 },
  },
  {
    name: 'Profile & Details',
    file: 'demo/fixtures/form-profile-details.html',
    verify: {
      edu_school: 'Lebanese American University',
      edu_degree: 'B.S.',
      /* A field labelled just "Company" / "Job title" is answered from the CV's
       * current job, not from the whole employment history (which used to be
       * pasted into the one-line box because the section heading "Experience"
       * was being read as the label of every input in the section). */
      exp_company: 'Salient Fidelity Real Estate LLC',
      exp_title: 'Senior Operations & Admin Specialist',
      summary: 'Efficiency-Driven',
      cover_letter: 'Dear Hiring Manager',
      current_city: 'Abu Dhabi',
      years_experience: null,
    },
    types: {
      edu_school: 'text', edu_degree: 'text', exp_company: 'text', exp_title: 'text',
      summary: 'textarea', cover_letter: 'textarea', current_city: 'text',
    },
    /* The experience row only exists after the page's own "+ Add" button is
     * pressed — the same thing a user does to add a second job. Without the
     * click the two inputs sit in `display:none` and no fill can reach them, so
     * the old expectation could never pass. */
    reveal: '#addExperience',
    /* The revealed edu/exp rows are labelled by their own placeholders now, so
     * school/degree/major/company/title all resolve from the CV. The three
     * unknowns are the two "Start – End" boxes and "Description of
     * responsibilities…": a date range and free prose need the row's context,
     * which a single bare input cannot give, so they are left to the AI rather
     * than invented. resume upload sits in its own bucket. */
    expectCounts: { profile: 10, memory: 0, question: 0, unknown: 3, total: 13 },
  },
  {
    name: 'Lever Postings',
    file: 'demo/fixtures/form-lever.html',
    verify: {
      'lever-name': 'Richard Najem',
      'lever-email': 'richard.najem4@gmail.com',
      'lever-phone': '+971 54 192 1269',
      'lever-residence': 'Abu Dhabi',
      'lever-country': 'United Arab Emirates',
      authorization: 'yes',
      sponsorship: 'no',
      'lever-salary': '20,000 AED',
      'lever-linkedin': 'linkedin.com/in/richard-najem',
    },
    types: {
      'lever-name': 'text', 'lever-email': 'email', 'lever-phone': 'tel',
      'lever-residence': 'text', 'lever-country': 'select',
      authorization: 'radio-yesno', sponsorship: 'radio-yesno',
      'lever-salary': 'text', 'lever-linkedin': 'url',
    },
    /* "Why are you a great fit?" is the only AI question here; website/
     * salary inputs both map to profile keys. */
    expectCounts: { profile: 10, memory: 0, question: 1, unknown: 0, total: 11 },
  },
  {
    name: 'iCIMS / Taleo Table',
    file: 'demo/fixtures/form-icims.html',
    verify: {
      icims_firstName: 'Richard',
      icims_lastName: 'Najem',
      icims_email: 'richard.najem4@gmail.com',
      icims_phone: '+971 54 192 1269',
      icims_city: 'Abu Dhabi',
      icims_country: 'AE',
      icims_resumeText: 'Richard Najem',
      icims_elig: null,
      icims_startDate: null,
    },
    types: {
      icims_firstName: 'text', icims_lastName: 'text', icims_email: 'email',
      icims_phone: 'tel', icims_city: 'text', icims_country: 'select',
      icims_resumeText: 'textarea-resume',
    },
    /* every row fills or classifies from the CV: 10 profile rows, 0 unknown. */
    expectCounts: { profile: 10, memory: 0, question: 0, unknown: 0, total: 10 },
  },
  {
    name: 'Pure Shadow DOM Widgets',
    file: 'demo/fixtures/form-shadowdom.html',
    verify: {
      sd_full_name: 'Richard Najem',
      sd_email: 'richard.najem4@gmail.com',
      sd_phone: '+971 54 192 1269',
      sd_city: 'Abu Dhabi',
      sd_auth: 'yes',
      sd_summary: 'Efficiency-Driven',
      sd_country: 'United Arab Emirates',
    },
    types: {
      sd_full_name: 'shadow-text', sd_email: 'shadow-email', sd_phone: 'shadow-tel',
      sd_city: 'shadow-text', sd_auth: 'shadow-radio', sd_summary: 'shadow-textarea',
      sd_country: 'shadow-select',
    },
    expectCounts: { profile: 7, memory: 0, question: 0, unknown: 0, total: 7 },
  },
  {
    /* The widgets a modern ATS actually ships, none of which is a plain
     * <input>: contenteditable rich text, a datalist input, a native date
     * picker, a multi-select, a checkbox group, an ARIA combobox and two
     * numeric boxes. This is the "all sorts of fields" matrix. */
    name: 'Modern field types',
    file: 'demo/fixtures/form-field-types.html',
    verify: {
      ft_cover: 'Dear Hiring Manager',
      ft_skills: 'Operations Management',
      ft_dob: '1994-03-15',
      ft_languages: 'English',
      ft_tool_ops: 'Operations Management',
      ft_tool_lean: 'Lean Six Sigma',
      ft_np: '1 month',
      ft_salary: '20',
      ft_years: '1',
      ft_resume: 'Richard_Najem_Resume.pdf',
      /* Already had a value that differs from the CV: must survive untouched. */
      ft_pre_np: '2 months',
      ft_pre_licence: 'DXB-9931',
    },
    types: {
      ft_cover: 'contenteditable', ft_skills: 'datalist', ft_dob: 'date-native',
      ft_languages: 'select-multiple', ft_tool_lean: 'checkbox-group',
      ft_np: 'aria-combobox', ft_salary: 'number', ft_years: 'number-years',
      ft_resume: 'file-upload (unlabelled)',
      ft_pre_np: 'pre-filled (not overwritten)', ft_pre_licence: 'pre-filled (learned)',
    },
    /* The page's own values are the user's answers: learn them, never replace. */
    expectMemory: { 'licence number': 'dxb-9931', 'notice period': '2 months' },
    /* The site's search box sits in the same form and must stay empty — filling
     * it would replace the search the user ran. */
    expectEmpty: ['ft_search'],
  },
  {
    /* Greenhouse's new job-boards: the real choice is a react-select. Its menu
     * opens from a mousedown on `.select__control` and IGNORES one on the inner
     * input; the pick then clears that input and shows the answer in
     * `.select__single-value`. Both the plain and the async picker must fill. */
    name: 'react-select pickers',
    file: 'demo/fixtures/form-react-select.html',
    verify: {
      rs_country_shown: 'United Arab Emirates',
      rs_city_shown: 'Abu Dhabi',
    },
    types: { rs_country_shown: 'react-select', rs_city_shown: 'react-select-async' },
  },
  {
    name: 'SPA Multi-step (late mount)',
    file: 'demo/fixtures/form-spa.html',
    /* Step 2 mounts only after clicking #spa_next — exercises the
     * MutationObserver rescan path. years/summary are AI questions (no AI). */
    verify: {
      spa_city: 'Abu Dhabi',
      spa_linkedin: 'linkedin.com/in/richard-najem',
      spa_years: null,
    },
    types: { spa_city: 'spa-late-text', spa_linkedin: 'spa-late-url' },
    /* step-1 fields stay detected (hidden ≠ removed); summary and "how many
     * years" both answer from the CV now, so there is no AI-only question. */
    expectCounts: { profile: 7, memory: 0, question: 0, unknown: 0, total: 7 },
    spaNext: true,
  },
];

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
    const bail = setTimeout(() => {
      try { ws.close(); } catch (_) {}
      reject(new Error('CDP connect timed out: ' + wsUrl));
    }, 10000);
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
    ws.onerror = (e) => {
      clearTimeout(bail);
      reject(new Error('CDP connect failed: ' + (e.message || e)));
    };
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
    throw new Error('eval failed: ' + JSON.stringify(
      r.exceptionDetails.exception && r.exceptionDetails.exception.description || r.exceptionDetails.text
    ));
  }
  return r.result && r.result.value;
}
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

/* Read values through every same-origin scope + open shadow roots. */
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
        /* A file input's .value is "C:\\fakepath\\…" or empty — the attached
         * file's name is what proves the resume actually made it onto the form. */
        else if (el.type === 'file') out[id] = (el.files && el.files[0]) ? el.files[0].name : '(no file)';
        /* A multi-select's .value is the first selected *value*, not the label
         * the user sees — read the option texts so the assertion is about what
         * was chosen, not about the markup's encoding. */
        else if (el.tagName === 'SELECT' && el.multiple) out[id] = [...el.selectedOptions].map((o) => String(o.textContent || '').trim()).join(', ');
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

async function main() {
  console.log('\n🧪  Field-type coverage matrix — extension fills, one session\n');

  console.log('Building extension…');
  const { buildOnce, OUT } = require(path.join(ROOT, 'scripts', 'build.js'));
  buildOnce();

  const siteServer = await startSiteServer();
  console.log(`Form site on :${SITE_PORT}`);

  const userData = fs.mkdtempSync(path.join(os.tmpdir(), 'jaf-matrix-'));
  const chrome = spawn(CHROME, [
    '--headless=new', '--disable-gpu', '--no-first-run', '--no-default-browser-check',
    '--user-data-dir=' + userData,
    `--remote-debugging-port=${CDP_PORT}`,
    '--remote-allow-origins=*', '--window-size=1400,1000', 'about:blank',
  ], { stdio: 'ignore' });

  const summary = {};  // type → { filled, total }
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
        fullName: 'Richard Najem', firstName: 'Richard', lastName: 'Najem',
        email: 'richard.najem4@gmail.com', phone: '+971 54 192 1269',
        city: 'Abu Dhabi', country: 'United Arab Emirates',
        location: 'Abu Dhabi, UAE', address: 'Abu Dhabi, UAE',
        portfolio: 'https://richardnajem.com', website: 'https://richardnajem.com',
        linkedin: 'https://linkedin.com/in/richard-najem',
        github: 'https://github.com/richard-najem',
        currentTitle: 'Senior Operations & Admin Specialist',
        currentEmployer: 'Salient Fidelity Real Estate LLC',
        desiredTitle: 'Operations Manager',
        salaryExpectation: '20,000 AED',
        startDate: 'Immediately', noticePeriod: '1 month',
        citizenship: 'Yes', visaSponsorship: 'No', howHeard: 'LinkedIn',
        dateOfBirth: '1994-03-15',
        summary: 'Efficiency-Driven Operations & IT Specialist with 6+ years of experience.',
        skills: 'Operations Management, B2B Sales, Lean Six Sigma',
        education: 'B.S. in Biology (Pre-Med) — Lebanese American University (LAU)',
        degree: 'B.S.', school: 'Lebanese American University',
        major: 'Biology (Pre-Med)', graduationYear: '2025',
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
      resumeText: 'Richard Najem — Senior Operations & Admin Specialist with 6+ years experience. Dear Hiring Manager, I bring 6+ years of operations and B2B sales experience.',
    };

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

    for (const fixture of FIXTURES) {
      console.log(`\n━━━ ${fixture.name} ━━━`);
      const fixtureUrl = `http://127.0.0.1:${SITE_PORT}/${fixture.file}`;
      await fetch(`http://127.0.0.1:${CDP_PORT}/json/new?${encodeURIComponent(fixtureUrl)}`, { method: 'PUT' });
      const page = await waitForTarget(
        (t) => t.type === 'page' && t.url.includes(fixture.file.split('/').pop()),
        15000
      );
      const pg = await cdpConnect(page.webSocketDebuggerUrl);
      await pg.send('Runtime.enable');
      await sleep(1200);

      /* A form section the page unhides on demand ("+ Add experience") is the
       * real-world case where fields appear after the on-load fill already ran;
       * click it the way a user would, then let the rescan/fill path reach them. */
      if (fixture.reveal) {
        const revealed = await evalIn(pg, `(() => {
          const btn = document.querySelector(${JSON.stringify(fixture.reveal)});
          if (!btn) return false;
          btn.click();
          return true;
        })()`).catch(() => false);
        console.log(revealed
          ? `    ↻  clicked ${fixture.reveal} → extra fields revealed`
          : `    ⚠  could not find ${fixture.reveal}`);
      }

      if (fixture.spaNext) {
        await evalIn(pg, `document.getElementById('spa_next').click()`);
        console.log('    ↻  clicked Next → step 2 mounts late (MutationObserver path)');
      }

      const idList = Object.keys(fixture.verify).filter((id) => fixture.verify[id] != null);
      const stateExpr = readStateExpr(idList);
      await sleep(3500); // on-load fill + rescan pass + settle

      let state = await evalIn(pg, stateExpr).catch(() => ({}));

      const stillEmpty = Object.entries(state).filter(([, v]) => !v).map(([k]) => k);
      if (stillEmpty.length) {
        const clicked = await evalIn(pg, `(() => {
          const root = document.getElementById('jaf-root');
          if (!root) return false;
          const btn = Array.from(root.querySelectorAll('.jaf-actions button'))
            .find((b) => /Fill/i.test(b.textContent || ''));
          if (btn) { btn.click(); return true; }
          return false;
        })()`).catch(() => false);
        await sleep(2500);
        state = await evalIn(pg, stateExpr).catch(() => ({}));
        if (clicked) console.log('    ↻  manual Fill clicked for late fields');
      }

      for (const [id, expected] of Object.entries(fixture.verify)) {
        if (expected == null) continue;
        const actual = state[id];
        let ok;
        if (expected === 'yes' || expected === 'no') ok = String(actual).toLowerCase() === expected;
        else ok = typeof actual === 'string' && actual.includes(expected);
        const type = fixture.types[id] || 'text';
        summary[type] = summary[type] || { filled: 0, total: 0 };
        summary[type].total++;
        check(`${type}: ${id} → "${expected}"`, ok, { actual });
        if (ok) summary[type].filled++;
      }

      /* Controls the extension must refuse by rule (a site search box). */
      for (const id of fixture.expectEmpty || []) {
        const vals = await evalIn(pg, readStateExpr([id])).catch(() => ({}));
        const actual = vals && vals[id];
        check(`left the site's search control untouched (${id})`, !actual, { actual });
      }

      /* Values the page already had must reach the answer memory, otherwise a
       * form that arrives pre-filled teaches JobHunter nothing. */
      if (fixture.expectMemory) {
        const mem = await evalIn(swConn, `(async () => (await chrome.storage.local.get(['memory'])).memory || [])()`).catch(() => []);
        for (const [needle, want] of Object.entries(fixture.expectMemory)) {
          /* Exact labelKey: another fixture's "Notice period or joining
           * availability" must not satisfy the "Notice period" assertion. */
          const hit = (mem || []).find((m) => String(m.labelKey || '').toLowerCase() === needle);
          check(`learned the pre-filled answer for "${needle}"`,
            !!hit && String(hit.value || '').toLowerCase().includes(want),
            hit ? hit.value : 'no memory entry');
        }
      }

      /* Exact detection-count assertions from the widget's data-counts. */
      if (fixture.expectCounts) {
        const raw = await evalIn(pg, `(() => {
          const el = document.querySelector('#jaf-root .jaf-stats');
          return el ? (el.getAttribute('data-counts') || '') : '';
        })()`).catch(() => '');
        const counts = {};
        for (const part of String(raw).split(/\s+/)) {
          const [k, v] = part.split(':');
          if (k && v != null && v !== '') counts[k] = Number(v);
        }
        for (const [bucket, expected] of Object.entries(fixture.expectCounts)) {
          check(`count ${fixture.name}: ${bucket} === ${expected}`, counts[bucket] === expected,
            { expected, actual: counts[bucket], raw });
        }
      }

      try { pg.ws.close(); } catch (_) {}
      await evalIn(browserConn, `chrome.tabs.remove(${page.id})`).catch(() => {});
      await sleep(400);
    }

    /* ── Never-run list: a blocked page must refuse every action ────────────
     * scan() and autopilot already refused here, but Fill, the AI passes and
     * learning reached the content script directly and ran anyway. This checks
     * the gate end to end on a real page, through the same messages the popup
     * uses. */
    console.log('\n━━━ Never-run sites ━━━');
    const blockedUrl = `http://127.0.0.1:${SITE_PORT}/fixtures/form-profile-details.html`;
    await fetch(`http://127.0.0.1:${CDP_PORT}/json/new?${encodeURIComponent(blockedUrl)}`, { method: 'PUT' });
    await waitForTarget((t) => t.type === 'page' && t.url.includes('form-profile-details.html'), 15000);
    await sleep(2000);

    const blockedResults = await evalIn(swConn, `(async () => {
      const store = await chrome.storage.local.get(['settings']);
      const s = store.settings || {};
      s.blockedSites = ['127.0.0.1'];
      await chrome.storage.local.set({ settings: s });
      const [tab] = await chrome.tabs.query({ url: 'http://127.0.0.1:${SITE_PORT}/fixtures/form-profile-details.html' });
      if (!tab) return { error: 'no tab' };
      await chrome.tabs.sendMessage(tab.id, { type: 'settings-updated' }).catch(() => {});
      await new Promise((r) => setTimeout(r, 600));
      const fill = await chrome.tabs.sendMessage(tab.id, { type: 'fill' }).catch((e) => ({ error: String(e && e.message) }));
      const ai = await chrome.tabs.sendMessage(tab.id, { type: 'ai-answer' }).catch((e) => ({ error: String(e && e.message) }));
      const learn = await chrome.tabs.sendMessage(tab.id, { type: 'learn' }).catch((e) => ({ error: String(e && e.message) }));
      const [run] = await chrome.scripting.executeScript({
        target: { tabId: tab.id },
        func: () => ({
          company: (document.getElementById('exp_company') || {}).value || '',
          city: (document.getElementById('current_city') || {}).value || '',
          widget: !!document.getElementById('jaf-root'),
        }),
      });
      return { fill, ai, learn, page: run && run.result };
    })()`);

    const br = blockedResults || {};
    check('blocked site: Fill refuses', br.fill && br.fill.filled === 0, br.fill);
    check('blocked site: AI pass refuses', br.ai && br.ai.error === 'blocked', br.ai);
    check('blocked site: learn refuses', br.learn && br.learn.learned === 0, br.learn);
    check('blocked site: page left untouched', br.page && br.page.company === '' && br.page.city === '', br.page);
    check('blocked site: widget removed', br.page && br.page.widget === false, br.page);

    console.log(`\n${'═'.repeat(60)}`);
    console.log('  Field-type matrix:');
    for (const [type, { filled, total }] of Object.entries(summary).sort()) {
      const pct = total ? Math.round((filled / total) * 100) : 0;
      console.log(`    ${String(filled).padStart(2)}/${String(total).padStart(2)}  ${pct}%  ${type}`);
    }
    console.log(`${'═'.repeat(60)}`);
    console.log(`  Results: ${passed} passed, ${failures} failed`);
    console.log(failures === 0 ? '\n✅  ALL FIELD-TYPE CHECKS PASSED' : `\n❌  ${failures} CHECK(S) FAILED`);
  } finally {
    chrome.kill();
    siteServer.close();
    await sleep(2000);
    try { fs.rmSync(userData, { recursive: true, force: true }); } catch (_) {}
  }
  process.exit(failures === 0 ? 0 : 1);
}

main().catch((e) => {
  console.error('Field matrix crashed:', e && e.stack || e);
  process.exit(1);
});

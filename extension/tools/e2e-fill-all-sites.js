#!/usr/bin/env node
/*
 * Multi-site E2E — verifies the EXTENSION fills every field across many
 * distinct job-application form layouts (not a CDP script doing the filling).
 *
 * For each fixture the test:
 *   1. opens the page with the extension loaded, profile seeded, auto-fill on
 *   2. waits for the on-load fill (and clicks "Fill" for late renders)
 *   3. verifies every fillable field contains the expected profile value
 *   4. saves before/after screenshots to tools/screenshots/
 *
 *   node tools/e2e-fill-all-sites.js [--keep-data]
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
const SCREENSHOT_DIR = path.join(__dirname, 'screenshots');
const CHROME = process.env.CHROME_PATH || 'C:/Program Files/Google/Chrome/Application/chrome.exe';

let failures = 0;
let passed = 0;

function check(name, cond, extra) {
  if (cond) { passed++; console.log(`  ✅  ${name}`); }
  else { failures++; console.error(`  ❌  ${name}${extra !== undefined ? ' — ' + JSON.stringify(extra) : ''}`); }
}

/* ---------------- fixture definitions ----------------
 * verify: expected substring per input id (or true for checked / file-set).
 * clickBeforeVerify: optional buttons to click before verifying (SPA steps).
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
  },
  {
    name: 'Greenhouse Screening',
    file: 'demo/fixtures/form-greenhouse.html',
    // kpi_mindset / org_skills / uae_experience / current_salary are not
    // derivable from profile facts — covered by tools/e2e-vision-ai.js with
    // a mock LLM (verified there).
    verify: {
      kpi_mindset: null,
      org_skills: null,
      based_uae: 'yes',
      uae_experience: null,
      notice_period: '1 month',
      expected_salary: '20,000 AED',
      current_salary: null,
    },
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
  },
  {
    name: 'Profile & Details',
    file: 'demo/fixtures/form-profile-details.html',
    // years_experience is a computed value — verified via the AI pass in
    // tools/e2e-vision-ai.js (mock answers "6-10" there).
    verify: {
      edu_school: 'Lebanese American University',
      edu_degree: 'B.S.',
      exp_company: 'Kangaroo Rewards',
      exp_title: 'Senior Sales Consultant',
      summary: 'Efficiency-Driven',
      cover_letter: 'Dear Hiring Manager',
      years_experience: null,
      current_city: 'Abu Dhabi',
    },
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
      'lever-website': 'richardnajem.com',
      authorization: 'yes',
      sponsorship: 'no',
      'lever-salary': '20,000 AED',
      'lever-linkedin': 'linkedin.com/in/richard-najem',
    },
  },
  {
    name: 'iCIMS / Taleo Table',
    file: 'demo/fixtures/form-icims.html',
    // icims_elig (radio name="eligible") is an AI question — verified by
    // tools/e2e-vision-ai.js. icims_startDate is "Immediately" in the CV,
    // which a masked mm/dd/yyyy field can't take without AI inference.
    verify: {
      icims_firstName: 'Richard',
      icims_lastName: 'Najem',
      icims_email: 'richard.najem4@gmail.com',
      icims_phone: '+971 54 192 1269',
      icims_city: 'Abu Dhabi',
      icims_country: 'AE',
      icims_elig: null,
      icims_startDate: null,
      icims_resumeText: 'Richard Najem',
    },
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
    shadow: true,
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
    throw new Error('eval failed: ' + JSON.stringify(
      r.exceptionDetails.exception && r.exceptionDetails.exception.description || r.exceptionDetails.text
    ));
  }
  return r.result && r.result.value;
}
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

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
    await sleep(400);
  }
  return last;
}

/* ---------------- screenshot helper ---------------- */

async function screenshot(conn, name) {
  fs.mkdirSync(SCREENSHOT_DIR, { recursive: true });
  const filePath = path.join(SCREENSHOT_DIR, `${name}.png`);
  const r = await conn.send('Page.captureScreenshot', { format: 'png' });
  fs.writeFileSync(filePath, Buffer.from(r.data, 'base64'));
  console.log(`    📸  Screenshot saved: tools/screenshots/${name}.png`);
  return filePath;
}

/* ---------------- reading fields through the extension's eyes ----------------
 * Read values through every frame (same-origin here) and through open shadow
 * roots, exactly the surfaces the extension fills.
 */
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
    // radios: match by group name across every scope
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

function verifyFixture(state, fixture) {
  for (const [id, expected] of Object.entries(fixture.verify)) {
    if (expected == null) continue; // null = intentionally skipped (AI-only)
    const actual = state[id];
    let ok;
    if (expected === 'yes' || expected === 'no') {
      ok = String(actual).toLowerCase() === expected;
    } else if (expected === true) {
      ok = actual === true || actual === 'on';
    } else {
      ok = typeof actual === 'string' && actual.includes(expected);
    }
    check(`${id} → "${expected}"`, ok, { actual });
  }
}

/* ---------------- main ---------------- */

async function main() {
  console.log('\n🧪  Multi-site E2E — the EXTENSION fills every fixture\n');

  console.log('Building extension…');
  const { buildOnce, OUT } = require(path.join(ROOT, 'scripts', 'build.js'));
  buildOnce();

  const siteServer = await startSiteServer();
  console.log(`Form site on :${SITE_PORT}`);

  const userData = fs.mkdtempSync(path.join(os.tmpdir(), 'jaf-fill-e2e-'));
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

    // Rich profile — enough surface area for every fixture.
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
        startDate: 'Immediately',
        noticePeriod: '1 month',
        citizenship: 'Yes',
        visaSponsorship: 'No',
        howHeard: 'LinkedIn',
        summary: 'Efficiency-Driven Operations & IT Specialist with 6+ years of experience.',
        skills: 'Operations Management, B2B Sales, Lean Six Sigma',
        education: 'B.S. in Biology (Pre-Med) — Lebanese American University (LAU)',
        degree: 'B.S.', school: 'Lebanese American University', major: 'Biology (Pre-Med)',
        graduationYear: '2025',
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
      console.log(`\n━━━ ${fixture.name} (${fixture.file}) ━━━`);

      const fixtureUrl = `http://127.0.0.1:${SITE_PORT}/${fixture.file}`;
      await fetch(`http://127.0.0.1:${CDP_PORT}/json/new?${encodeURIComponent(fixtureUrl)}`, { method: 'PUT' });
      const page = await waitForTarget(
        (t) => t.type === 'page' && t.url.includes(fixture.file.split('/').pop()),
        15000
      );
      const pg = await cdpConnect(page.webSocketDebuggerUrl);
      await pg.send('Runtime.enable');
      await pg.send('Page.enable');
      await sleep(1200); // page + content script init

      await screenshot(pg, `01-${fixture.name.replace(/[^a-zA-Z0-9]/g, '_')}-before`);

      // Wait for the extension's on-load autofill, then read every field.
      const idList = Object.keys(fixture.verify).filter((id) => fixture.verify[id] != null);
      const stateExpr = readStateExpr(idList);
      const initial = await evalIn(pg, stateExpr);
      await sleep(3500); // on-load fill + second pass + iframe/bridge settle

      let state = await evalIn(pg, stateExpr);

      // If some fields are still empty, trigger the widget's Fill button
      // (exercises the manual path too), then re-check.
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
        state = await evalIn(pg, stateExpr);
        if (clicked) console.log('    ↻  manual Fill clicked for late fields');
      }

      await screenshot(pg, `02-${fixture.name.replace(/[^a-zA-Z0-9]/g, '_')}-after-extension-fill`);

      const rowSummary = await evalIn(pg, `(() => {
        const root = document.getElementById('jaf-root');
        if (!root) return { widget: false, rows: 0 };
        return {
          widget: true,
          rows: root.querySelectorAll('.jaf-row').length,
          toast: (root.querySelector('.jaf-toast') || {}).textContent || '',
        };
      })()`).catch(() => ({ widget: false, rows: 0 }));

      check(`${fixture.name}: widget injected`, rowSummary.widget);
      verifyFixture(state, fixture);

      // Log remaining empties for debugging without failing the run twice.
      const emptyAfter = Object.entries(state).filter(([, v]) => !v).map(([k]) => k);
      if (emptyAfter.length) {
        const logs = await evalIn(swConn, `chrome.storage.local.get('jafLogs').then((r) => (r.jafLogs || []).slice(-30).map((l) => l.level + ': ' + l.msg))`).catch(() => []);
        console.log('    ⚠️  still empty:', emptyAfter.join(', '));
        console.log('    logs:', JSON.stringify(logs, null, 1).slice(0, 1200));
      }

      try { pg.ws.close(); } catch (_) {}
      await evalIn(browserConn, `chrome.tabs.remove(${page.id})`).catch(() => {});
      await sleep(400);
    }

    console.log(`\n${'═'.repeat(60)}`);
    console.log(`  Results: ${passed} passed, ${failures} failed`);
    console.log(`  Screenshots saved in: tools/screenshots/`);
    console.log(`${'═'.repeat(60)}`);
    console.log(failures === 0 ? '\n✅  ALL MULTI-SITE EXTENSION-FILL CHECKS PASSED' : `\n❌  ${failures} CHECK(S) FAILED`);
  } finally {
    chrome.kill();
    siteServer.close();
    await sleep(2000);
    try { fs.rmSync(userData, { recursive: true, force: true }); } catch (_) {}
  }
  process.exit(failures === 0 ? 0 : 1);
}

main().catch((e) => {
  console.error('Multi-site E2E crashed:', e && e.stack || e);
  process.exit(1);
});

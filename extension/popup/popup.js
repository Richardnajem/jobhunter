/*
 * Popup: talks to the content script on the active tab.
 * Injects the content script on demand (e.g. pages open before install/reload).
 */
'use strict';

/* The exact script list the manifest declares — never a hand-kept copy (this
 * list was missing lib/jaflog.js, so injecting content.js here threw
 * `jafLog is not defined` and left the page with no content script at all). */
const CONTENT_FILES = globalThis.jafContentScriptFiles();

let tabId = null;
let tabUrl = null;
let lastCounts = null;

async function currentTab() {
  const [tab] = await extApi.tabs.query({ active: true, currentWindow: true });
  return tab;
}

/** True if the URL is a browser system page where content scripts cannot run */
function isSystemPage(url) {
  if (!url) return true;
  return (
    url.startsWith('chrome://') ||
    url.startsWith('chrome-extension://') ||
    url.startsWith('edge://') ||
    url.startsWith('opera://') ||
    url.startsWith('about:') ||
    url.startsWith('moz-extension://') ||
    url === 'chrome://newtab/' ||
    url.startsWith('https://chrome.google.com/webstore')
  );
}

async function ping() {
  try {
    const res = await extApi.tabs.sendMessage(tabId, { type: 'ping' });
    return !!(res && res.ok);
  } catch (e) {
    return false;
  }
}

/*
 * Why the last connect attempt failed.
 *
 * Every step below used to swallow its error (one even only reached the devtools
 * console), so a page the extension could not attach to showed a cheerful
 * "Ready — click Autofill this page" with zero counters and no explanation —
 * the tab looked empty rather than broken. The real Chrome error is kept here
 * and shown in the popup.
 */
let connectError = '';

async function ensureContent() {
  connectError = '';
  if (await ping()) return true;

  const note = (where, e) => {
    const msg = e && e.message ? String(e.message) : String(e || 'unknown error');
    if (msg) connectError = `${where}: ${msg}`;
  };

  // Reset the singleton guard in every frame before re-injecting so the IIFE
  // can fully re-execute (register listeners, init widget, etc.) after an
  // extension reload. Without this the guard fires immediately and returns.
  try {
    await extApi.scripting.executeScript({
      target: { tabId, allFrames: true },
      func: () => { window.__jafLoaded = false; },
    });
  } catch (e) {
    note('reset guard', e);
  }

  // 1. Inject into main frame first (never blocked by sandboxed iframes)
  try {
    await extApi.scripting.executeScript({
      target: { tabId },
      files: CONTENT_FILES,
    });
  } catch (err) {
    note('inject', err);
    console.warn('[JAF] Main frame injection error:', err);
  }

  // 2. Also inject into all frames for Workday / Indeed / Greenhouse iframes
  try {
    await extApi.scripting.executeScript({
      target: { tabId, allFrames: true },
      files: CONTENT_FILES,
    });
  } catch (e) {
    note('inject (all frames)', e);
  }

  if (await ping()) {
    connectError = '';
    return true;
  }
  if (!connectError) connectError = 'the page never answered after injection';
  return false;
}

function render(counts, settings) {
  lastCounts = counts || lastCounts;
  const af = (settings && settings.autofill) || {};
  const enabled = af.enabled !== false;
  const connected = lastCounts !== null; // content script reachable at least once
  const blocked = isSiteBlocked(settings);

  // Sync all toggle checkboxes immediately so UI is always accurate
  const tEnabled = document.getElementById('t-enabled');
  if (tEnabled) tEnabled.checked = enabled;
  const tOnload = document.getElementById('t-onload');
  if (tOnload) tOnload.checked = af.onLoad !== false;
  const tAutoai = document.getElementById('t-autoai');
  if (tAutoai) tAutoai.checked = !!af.autoAnswerAI;
  const tLearn = document.getElementById('t-learn');
  if (tLearn) tLearn.checked = af.learn !== false;

  // Per-site block toggle (only meaningful on a connectable page)
  const blockBtn = document.getElementById('btn-block-site');
  if (blockBtn) {
    blockBtn.hidden = !connected;
    blockBtn.textContent = blocked
      ? '✅ Run on this site again'
      : '🚫 Don’t run on this site';
  }

  const disabledStatus = document.getElementById('disabled-status');
  if (!enabled) {
    document.getElementById('stats').hidden = true;
    document.getElementById('btn-fill').hidden = true;
    document.getElementById('btn-learn').hidden = true;
    document.getElementById('btn-ai').hidden = true;
    document.getElementById('btn-vision').hidden = true;
    document.getElementById('btn-autopilot').hidden = true;
    document.getElementById('sub-toggles').hidden = true;
    disabledStatus.hidden = false;
    disabledStatus.textContent = 'JobHunter is off — toggle it on above to fill forms on this page.';
    document.getElementById('page-status').textContent = 'JobHunter is off';
    return;
  }
  disabledStatus.hidden = true;
  document.getElementById('sub-toggles').hidden = false;
  document.getElementById('btn-fill').hidden = false;
  document.getElementById('btn-learn').hidden = false;
  document.getElementById('btn-ai').hidden = false;
  document.getElementById('btn-vision').hidden = false;
  // Autopilot is offered on any connectable page: it decides for itself
  // whether the tab is a listing or a form.
  document.getElementById('btn-autopilot').hidden = !connected;

  if (!counts) {
    document.getElementById('stats').hidden = true;
    document.getElementById('page-status').textContent = connectError
      ? `Could not connect to this page — ${connectError}`
      : 'Ready — click "Autofill this page" to fill details & resume.';
    return;
  }

  document.getElementById('stats').hidden = false;
  document.getElementById('c-cv').textContent = counts.profile;
  document.getElementById('c-mem').textContent = counts.memory;
  document.getElementById('c-q').textContent = counts.questions;
  document.getElementById('c-unk').textContent = counts.unknown;
  document.getElementById('page-status').textContent =
    `Found ${counts.total} field${counts.total === 1 ? '' : 's'} on this page`;

  const aiStatus = document.getElementById('ai-status');
  if (!counts.llmConfigured) {
    aiStatus.hidden = false;
    aiStatus.textContent = '⚠ AI not configured — open settings to connect OpenRouter, LM Studio, or Ollama.';
  } else {
    aiStatus.hidden = true;
  }
}

/** Host of the active tab ('' when unknown) */
function tabHost() {
  try {
    return tabUrl ? new URL(tabUrl).hostname : '';
  } catch (_) {
    return '';
  }
}

/** True when the active tab's host matches a blockedSites entry */
function isSiteBlocked(settings) {
  const host = tabHost();
  if (!host) return false;
  return (settings.blockedSites || []).some((b) => {
    const blk = String(b).trim().toLowerCase();
    if (!blk) return false;
    return host === blk || host.endsWith('.' + blk) || host.includes(blk);
  });
}

async function refresh() {
  const settings = await StorageLib.getSettings();
  const ok = await ensureContent();
  if (ok) {
    const counts = await extApi.tabs.sendMessage(tabId, { type: 'scan' });
    render(counts, settings);
  } else {
    render(null, settings);
    document.getElementById('page-status').textContent =
      `Could not connect to this page — ${connectError || 'unknown reason'}`;
    document.getElementById('btn-reload-tab').hidden = false;
  }
}

function wireToggles(settings) {
  const saveSub = async (key, value) => {
    if (!settings.autofill.enabled) return;
    settings.autofill[key] = value;
    await StorageLib.setSettings(settings);
    extApi.tabs.sendMessage(tabId, { type: 'settings-updated' }).catch(() => {});
  };
  document.getElementById('t-onload').addEventListener('change', (e) =>
    saveSub('onLoad', e.target.checked)
  );
  document.getElementById('t-autoai').addEventListener('change', (e) =>
    saveSub('autoAnswerAI', e.target.checked)
  );
  document.getElementById('t-learn').addEventListener('change', (e) =>
    saveSub('learn', e.target.checked)
  );

  document.getElementById('t-enabled').addEventListener('change', async (e) => {
    settings.autofill.enabled = e.target.checked;
    await StorageLib.setSettings(settings);
    try {
      const r = await extApi.tabs.sendMessage(tabId, { type: 'toggle-enabled' });
      if (r && r.enabled !== e.target.checked) {
        settings.autofill.enabled = r.enabled;
        await StorageLib.setSettings(settings);
      }
    } catch (_) {}
    refresh();
  });
}

function busy(on, label) {
  document.getElementById('btn-fill').disabled = on;
  document.getElementById('btn-learn').disabled = on;
  document.getElementById('btn-ai').disabled = on;
  const v = document.getElementById('btn-vision');
  if (v) v.disabled = on;
  const ap = document.getElementById('btn-autopilot');
  if (ap) ap.disabled = on;
  if (label) document.getElementById('page-status').textContent = label;
}

function wireStaticUI() {
  document.getElementById('link-options').addEventListener('click', (e) => {
    e.preventDefault();
    extApi.runtime.openOptionsPage();
  });

  document.getElementById('btn-reload-tab').addEventListener('click', async () => {
    if (tabId) {
      await extApi.tabs.reload(tabId);
      window.close();
    }
  });

  document.getElementById('btn-block-site').addEventListener('click', async () => {
    const settings = await StorageLib.getSettings();
    settings.blockedSites = settings.blockedSites || [];
    const host = tabHost();
    if (!host) return;
    if (isSiteBlocked(settings)) {
      // Unblock: drop exact and subdomain matches for this host
      settings.blockedSites = settings.blockedSites.filter(
        (b) => {
          const blk = String(b).trim().toLowerCase();
          return blk && !(host === blk || host.endsWith('.' + blk) || host.includes(blk));
        }
      );
    } else {
      settings.blockedSites.push(host);
    }
    await StorageLib.setSettings(settings);
    extApi.tabs.sendMessage(tabId, { type: 'settings-updated' }).catch(() => {});
    render(lastCounts, settings);
  });

  document.getElementById('btn-fill').addEventListener('click', async () => {
    busy(true, 'Filling form & attaching resume…');
    await ensureContent();
    try {
      const r = await extApi.tabs.sendMessage(tabId, { type: 'fill' });
      if (r && r.filled) {
        document.getElementById('page-status').textContent = `Filled ${r.filled} field${r.filled > 1 ? 's' : ''} (including resume)`;
      } else if (r && r.profileCount === 0) {
        document.getElementById('page-status').textContent = 'Profile is empty — open Settings to add CV details';
      } else {
        document.getElementById('page-status').textContent = 'Fields filled or already up to date.';
      }
      const counts = await extApi.tabs.sendMessage(tabId, { type: 'scan' });
      render(counts, await StorageLib.getSettings());
    } catch (e) {
      document.getElementById('page-status').textContent = 'Please refresh the page once to connect.';
      document.getElementById('btn-reload-tab').hidden = false;
    }
    busy(false);
  });

  document.getElementById('btn-learn').addEventListener('click', async () => {
    busy(true, 'Learning answers…');
    await ensureContent();
    try {
      const r = await extApi.tabs.sendMessage(tabId, { type: 'learn' });
      document.getElementById('page-status').textContent =
        r && r.learned
          ? `Learned ${r.learned} answer${r.learned > 1 ? 's' : ''}`
          : 'Nothing to learn — type answers into the form first';
    } catch (e) {
      document.getElementById('page-status').textContent = 'Could not reach this page — refresh tab.';
    }
    busy(false);
  });

  document.getElementById('btn-ai').addEventListener('click', async () => {
    busy(true, 'Asking local AI…');
    await ensureContent();
    try {
      const r = await extApi.tabs.sendMessage(tabId, { type: 'ai-answer' });
      document.getElementById('page-status').textContent =
        r && r.filled ? `AI answered ${r.filled} question${r.filled > 1 ? 's' : ''}` : 'AI found nothing to answer';
      render(await extApi.tabs.sendMessage(tabId, { type: 'scan' }), await StorageLib.getSettings());
    } catch (e) {
      document.getElementById('page-status').textContent = 'Could not reach this page — refresh tab.';
    }
    busy(false);
  });

  document.getElementById('btn-vision').addEventListener('click', async () => {
    busy(true, 'Capturing screenshot & analyzing with Vision AI…');
    await ensureContent();
    try {
      const r = await extApi.tabs.sendMessage(tabId, { type: 'vision-assist' });
      document.getElementById('page-status').textContent =
        r && r.ok ? 'Vision AI assistance ready on page.' : 'Vision AI completed analysis.';
      render(await extApi.tabs.sendMessage(tabId, { type: 'scan' }), await StorageLib.getSettings());
    } catch (e) {
      document.getElementById('page-status').textContent = 'Could not reach this page — refresh tab.';
    }
    busy(false);
  });
}

/* ------------------------- tabs & autopilot view ------------------------- */

let tabRecords = [];
let apRunning = false;
/* True once a run's summary is rendered; live progress must not replace it. */
let summaryShown = false;

const AP_HINTS = {
  'fill-only': 'Fills every detected field and stops. Nothing gets clicked.',
  'fill-and-step': 'Fills each step and clicks Next/Continue, but never the final Submit.',
  full: 'Fills, steps through and clicks the final Submit — only use this on sites you trust.',
};

function switchView(name) {
  document.querySelectorAll('.view-btn').forEach((b) => b.classList.toggle('active', b.dataset.view === name));
  document.querySelectorAll('.view-panel').forEach((p) => p.classList.toggle('active', p.id === 'view-' + name));
}

function setTabsStatus(text) {
  document.getElementById('tabs-status').textContent = text || '';
}

function renderTabs(records) {
  tabRecords = records || [];
  const list = document.getElementById('tabs-list');
  list.hidden = false;
  list.textContent = '';
  const jobTabs = tabRecords.filter((r) => r.jobPage);
  document.getElementById('tab-count').textContent = String(tabRecords.length);

  for (const r of tabRecords) {
    const item = document.createElement('div');
    item.className = 'tab-item' + (r.jobPage ? ' job' : '');

    const main = document.createElement('div');
    main.className = 'tab-main';
    const title = document.createElement('div');
    title.className = 'tab-title';
    title.textContent = r.title || r.url || 'Untitled tab';
    const sub = document.createElement('div');
    sub.className = 'tab-sub';
    const detail = r.counts
      ? `${r.counts.total} fields · ${r.counts.unknown} unknown`
      : (r.error || 'not scanned');
    sub.textContent = `${r.boardName || r.board} — ${r.jobPage ? 'job page' : (r.reason || 'not a job page')} · ${detail}`;
    main.appendChild(title);
    main.appendChild(sub);
    item.appendChild(main);

    if (r.jobPage) {
      const btn = document.createElement('button');
      btn.type = 'button';
      btn.textContent = 'Run';
      btn.addEventListener('click', () => runTab(r.tabId));
      item.appendChild(btn);
    }
    list.appendChild(item);
  }
  if (!tabRecords.length) setTabsStatus('No scannable tabs open.');
  else setTabsStatus(`${tabRecords.length} tab(s) · ${jobTabs.length} look like job pages`);
}

async function scanTabs() {
  setTabsStatus('Reading every open tab…');
  try {
    const res = await extApi.runtime.sendMessage({ type: 'tabs.scan-all' });
    if (!res || !res.ok) {
      setTabsStatus((res && res.error) || 'Scan failed');
      return;
    }
    renderTabs(res.tabs);
  } catch (e) {
    setTabsStatus('Scan failed: ' + (e && e.message ? e.message : e));
  }
}

async function saveAutopilotMode() {
  const settings = await StorageLib.getSettings();
  settings.autopilot = settings.autopilot || {};
  settings.autopilot.mode = document.getElementById('ap-mode').value;
  if (!settings.autopilot.enabled) {
    // Choosing a mode here is an explicit opt-in for this browser session.
    settings.autopilot.enabled = true;
  }
  await StorageLib.setSettings(settings);
  return settings.autopilot.mode;
}

async function runTab(tabId) {
  const mode = await saveAutopilotMode();
  summaryShown = false;
  setTabsStatus('Running autopilot…');
  renderRunDetail(null);
  try {
    // force: the user clicked Run for this specific tab, so the per-run
    // enable/board checks yield to that; blocked sites still win.
    const res = await extApi.runtime.sendMessage({ type: 'autopilot.start', payload: { tabId, mode, force: true } });
    describeRun(res);
  } catch (e) {
    setTabsStatus('Run failed: ' + (e && e.message ? e.message : e));
  }
}

async function runAll() {
  const mode = await saveAutopilotMode();
  apRunning = true;
  summaryShown = false;
  setAutoBusy(true);
  setTabsStatus('Running on every job tab — one at a time…');
  renderRunDetail(null);
  try {
    const res = await extApi.runtime.sendMessage({
      type: 'autopilot.run-all',
      payload: { mode, userInitiated: true },
    });
    apRunning = false;
    setAutoBusy(false);
    if (!res || !res.ok) {
      setTabsStatus((res && res.error) || 'Run failed');
      return;
    }
    describeQueue(res);
  } catch (e) {
    apRunning = false;
    setAutoBusy(false);
    setTabsStatus('Run failed: ' + (e && e.message ? e.message : e));
  }
}

/* The buttons that start a run are disabled while one is in flight — two starts
 * would queue the same tabs twice. */
function setAutoBusy(on) {
  const start = document.getElementById('btn-start-auto');
  if (start) {
    start.disabled = !!on;
    start.textContent = on ? '⚡ Applying…' : '⚡ Start auto-applying';
  }
  for (const id of ['btn-run-all', 'btn-scan-tabs', 'btn-preview-matches', 'btn-apply-matches']) {
    const el = document.getElementById(id);
    if (el) el.disabled = !!on;
  }
}

/*
 * One press, the whole loop: read every tab → save the job pages → open the
 * saved job pages that aren't open → run the autopilot through them in order.
 * The worker does the work; this only renders what it reports.
 */
async function startAuto() {
  const mode = await saveAutopilotMode();
  apRunning = true;
  summaryShown = false;
  setAutoBusy(true);
  setTabsStatus('Starting — opening your search page (page 1), then working it job by job…');
  renderRunDetail(null);
  try {
    const res = await extApi.runtime.sendMessage({
      type: 'autopilot.start-run',
      payload: { mode, userInitiated: true },
    });
    apRunning = false;
    setAutoBusy(false);
    if (!res || !res.ok) {
      setTabsStatus((res && res.error) || 'Start failed');
      return;
    }
    if (res.tabs) renderTabs(res.tabs);
    describeQueue(res);
  } catch (e) {
    apRunning = false;
    setAutoBusy(false);
    setTabsStatus('Start failed: ' + (e && e.message ? e.message : e));
  }
}

/*
 * Tab-by-tab outcome list. "Ran on 0 tab(s)" with no explanation is the most
 * confusing possible result, so failures and skips are always shown with the
 * reason the queue recorded (and that reason is also filed in Errors).
 */
function describeQueue(res) {
  summaryShown = true;
  const failed = (res.results || []).filter((r) => r.ok === false);
  const skipped = res.skipped || [];
  const awaiting = (res.results || []).filter((r) => r.awaitingUser);
  const bits = [`Ran on ${res.ran} tab(s)`];
  if (res.autoEnabled) bits.push('autopilot switched on for this run');
  if (awaiting.length) bits.push(`${awaiting.length} ready for your Submit`);
  if (failed.length) bits.push(`${failed.length} could not run`);
  if (skipped.length) bits.push(`${skipped.length} skipped`);
  // Auto-applying additionally reports what it read and opened.
  const openedOk = (res.openedTabs || []).filter((o) => o.ok).length;
  const openedBad = (res.openedTabs || []).filter((o) => !o.ok).length;
  if (res.jobsSaved) bits.push(`${res.jobsSaved} job page(s) saved`);
  /* One page, page 1: name the search the run works from, since that tab is
   * the only page it keeps open. */
  if (res.searchTab) {
    bits.push(res.searchTab.created
      ? 'search page opened at page 1'
      : res.searchTab.navigated
        ? 'your search page put back on page 1'
        : res.searchTab.adopted
          ? 'using your open search page'
          : 'search page reused');
  }
  if (openedOk) {
    /* Name the posting: "1 opened" alone does not tell the user which tab the
     * run just added to their window. */
    const first = (res.openedTabs || []).find((o) => o.ok);
    const name = first ? String(first.title || first.url || '').slice(0, 90) : '';
    bits.push(`${openedOk} posting(s) worked one at a time${openedOk === 1 && name ? ` — ${name}` : ''}`);
  }
  if (openedBad) bits.push(`${openedBad} could not be opened`);
  const matches = (res.search && res.search.matched) || [];
  if (matches.length) bits.push(`${matches.length} CV match(es)`);
  if (res.search && !res.search.hasCv && (res.search.tabs || []).length) bits.push('no CV saved to match against');
  setTabsStatus(bits.join(' · '));

  /*
   * "Ran on 0 tab(s)" on its own is what made a broken run indistinguishable
   * from a queue that had nothing to do. When nothing ran, say why in the
   * plainest terms available, using the worker's own breakdown.
   */
  const why = document.getElementById('tabs-why');
  if (why) {
    if (res.ran === 0 && res.reason) {
      const search = res.search || {};
      if ((search.tabs || []).length) {
        /* The queue is empty because nothing on the results page matched the
         * CV — the most useful outcome to explain precisely. */
        why.textContent = `Nothing ran — ${search.cards || 0} posting(s) were read from your results page and ` +
          `${matches.length} matched your CV. ` +
          (search.hasCv
            ? 'Add keywords or lower the minimum score in Settings → Autopilot → Matched job search.'
            : 'Save your CV in Settings → CV so postings can be matched against it.');
      } else {
        /* "Ran on 0 tab(s)" is usually one of two things: no job page is open
         * anywhere this browser can see, or the job tabs live in another browser
         * profile/window (which no extension can read). Say both, so the next
         * click has somewhere to go. */
        const nothingOpened = !(res.openedTabs || []).length;
        why.textContent = `Nothing ran — ${res.reason}` + (nothingOpened
          ? ' Open your job search in THIS window (LinkedIn → Jobs, Indeed, Bayt…) and press again — tabs in a different Opera GX profile are invisible to this copy of the extension.'
          : '');
      }
      why.hidden = false;
    } else if (res.search && (res.search.errors || []).length && !matches.length) {
      /* The results page itself could not be read: that is the headline, not
       * the tabs that merely had nothing to do. */
      why.textContent = `Your results page could not be read — ${res.search.errors[0].error}`;
      why.hidden = false;
    } else if (failed.length) {
      why.textContent = `Nothing could be filled on ${failed.length} tab(s) — see the reason under each one below (also filed in Settings → Errors).`;
      why.hidden = false;
    } else {
      why.hidden = true;
      why.textContent = '';
    }
  }
  renderRunDetail(res);
}

function renderRunDetail(res) {
  const box = document.getElementById('run-results');
  if (!box) return;
  box.textContent = '';
  if (!res) {
    box.hidden = true;
    const why = document.getElementById('tabs-why');
    if (why) { why.hidden = true; why.textContent = ''; }
    return;
  }
  box.hidden = false;

  const addGroup = (label, rows) => {
    if (!rows.length) return;
    const head = document.createElement('div');
    head.className = 'run-group';
    head.textContent = label;
    box.appendChild(head);
    for (const row of rows) box.appendChild(row);
  };

  const makeRow = (title, detail, kind) => {
    const row = document.createElement('div');
    row.className = 'tab-item' + (kind ? ' ' + kind : '');
    const main = document.createElement('div');
    main.className = 'tab-main';
    const t = document.createElement('div');
    t.className = 'tab-title';
    t.textContent = title;
    const d = document.createElement('div');
    d.className = 'tab-sub';
    d.textContent = detail;
    main.appendChild(t);
    main.appendChild(d);
    row.appendChild(main);
    return row;
  };

  addGroup('Matched to your CV', (((res.search || {}).matched) || []).map((m) => makeRow(
    m.title || m.url || 'matched posting',
    `${m.company ? m.company + ' · ' : ''}${m.score || 0}/100 · ${m.easyApply ? 'Easy Apply' : 'external apply'}${m.applied ? ' · already applied' : ''} · ${m.reason || ''}`,
    'job')));
  addGroup('Worked one at a time', (res.openedTabs || []).map((o) => makeRow(
    o.title || o.url || 'posting',
    o.ok
      ? (o.reused ? 'was already open — worked in place, then closed' : 'opened in a background tab, worked, then closed')
      : `could not open — ${o.error || 'unknown error'}`,
    o.ok ? 'job' : 'failed')));
  addGroup('Left unopened', (res.unopenedSavedJobs || []).map((j) => makeRow(
    j.title || j.url || 'saved job page',
    'over "Max matched jobs per run" (Settings → Autopilot)',
    'skipped')));
  addGroup('Could not run', (res.results || []).filter((r) => r.ok === false)
    .map((r) => makeRow(r.title || r.host || r.url || 'tab', r.reason || r.error || 'no reason recorded', 'failed')));
  addGroup('Skipped', (res.skipped || [])
    .map((s) => makeRow(s.title || s.host || s.url || `tab ${s.tabId}`, 'skipped: ' + (s.reason || 'unknown reason'), 'skipped')));
  addGroup('Skipped by CV', ((((res.search || {}).skipped) || []).slice(0, 10)).map((s) => makeRow(
    s.title || s.url || 'posting',
    `${s.score || 0}/100 · ${s.reason || 'not a match'}`,
    'skipped')));
  addGroup('Ran', (res.results || []).filter((r) => r.ok !== false)
    .map((r) => makeRow(r.title || r.host || r.url || 'tab',
      `${r.match ? `${r.match.score}/100 · ` : ''}${r.filled || 0} filled · ${r.aiAnswered || 0} AI${r.awaitingUser ? ' · stopped before Submit' : ''}${r.stopReason ? ' · ' + r.stopReason : ''}`, 'job')));
}

function describeRun(res) {
  const box = document.getElementById('run-results');
  if (!res) { setTabsStatus('No response from the tab.'); return; }
  if (res.ok === false) {
    // Refusals already file an error on the page side; surface the reason here too.
    setTabsStatus('Could not run: ' + (res.error || 'unknown reason'));
    if (box) {
      box.textContent = '';
      box.hidden = false;
      const row = document.createElement('div');
      row.className = 'tab-item job';
      const main = document.createElement('div');
      main.className = 'tab-main';
      const t = document.createElement('div');
      t.className = 'tab-title';
      t.textContent = res.host || 'this tab';
      const d = document.createElement('div');
      d.className = 'tab-sub';
      d.textContent = res.error || 'unknown reason';
      main.appendChild(t);
      main.appendChild(d);
      row.appendChild(main);
      box.appendChild(row);
    }
    return;
  }
  const bits = [];
  if (res.filled) bits.push(`${res.filled} field(s) filled`);
  if (res.aiAnswered) bits.push(`${res.aiAnswered} AI answer(s)`);
  if (res.stepIndex) bits.push(`${res.stepIndex} step(s)`);
  if (res.awaitingUser) bits.push('stopped before Submit — review and send it yourself');
  if (res.stopReason) bits.push(res.stopReason);
  setTabsStatus(bits.join(' · ') || 'Run finished with nothing to do.');
}

async function stopAll() {
  try {
    const res = await extApi.runtime.sendMessage({ type: 'autopilot.stop-all' });
    apRunning = false;
    setAutoBusy(false);
    setTabsStatus(`Stopped ${res && res.stopped ? res.stopped : 0} tab(s).`);
  } catch (e) {
    setTabsStatus('Stop failed: ' + (e && e.message ? e.message : e));
  }
}

/* ------------------------- CV match on a search page ------------------------- */
/*
 * A LinkedIn/Indeed results page is a queue of postings, not one application.
 * These two buttons are the entry point the user asked for: read the list,
 * keep the postings that match the saved CV, then press Apply on each one —
 * Easy Apply in the posting's own page, or the employer tab a normal Apply
 * opens (the background follows it and fills + submits there).
 *
 * Nothing is decided here: the background does the matching and the work, and
 * every posting it does NOT take is listed with the reason why.
 */

function setSearchStatus(text, kind) {
  const el = document.getElementById('search-status');
  if (!el) return;
  el.textContent = text || '';
  el.className = 'sub' + (kind ? ' ' + kind : '');
}

function matchRow(title, detail, kind) {
  const row = document.createElement('div');
  row.className = 'tab-item' + (kind ? ' ' + kind : '');
  const main = document.createElement('div');
  main.className = 'tab-main';
  const t = document.createElement('div');
  t.className = 'tab-title';
  t.textContent = title;
  const d = document.createElement('div');
  d.className = 'tab-sub';
  d.textContent = detail;
  main.appendChild(t);
  main.appendChild(d);
  row.appendChild(main);
  return row;
}

function renderMatches(plan) {
  const box = document.getElementById('match-results');
  if (!box) return;
  box.textContent = '';
  if (!plan) { box.hidden = true; return; }
  box.hidden = false;

  const matched = plan.matched || [];
  const skipped = plan.skipped || [];
  const bits = [`${plan.cards || 0} posting(s) read`, `${matched.length} match your CV`];
  if ((plan.errors || []).length) bits.push(`${plan.errors.length} page error(s)`);
  setSearchStatus(bits.join(' · '));

  if (!plan.hasCv) {
    box.appendChild(matchRow('No CV saved', 'Open Settings → CV and save your CV — postings cannot be matched without it.', 'failed'));
    return;
  }
  if (!plan.cards && !(plan.errors || []).length) {
    /* No error means the page loaded fine — it just had no list the parser
     * could see. Say what the page actually held so the next step is obvious. */
    const probe = ((plan.tabs || [])[0] || {}).probe || {};
    const held = [
      probe.jobLinks != null ? `${probe.jobLinks} job link(s)` : '',
      probe.listItems != null ? `${probe.listItems} list item(s)` : '',
    ].filter(Boolean).join(', ');
    box.appendChild(matchRow('No postings found on this page',
      (held ? `The page held ${held}. ` : '') +
      'Scroll the results list once so every card renders, then press Preview again. If it stays empty, the site changed its markup — the counts above are in Settings → Errors.',
      'skipped'));
  }
  for (const e of plan.errors || []) {
    box.appendChild(matchRow(e.url || 'results page', e.error || 'could not be read', 'failed'));
  }
  if (matched.length) {
    const head = document.createElement('div');
    head.className = 'run-group';
    head.textContent = `Matched (${matched.length})`;
    box.appendChild(head);
    for (const m of matched) {
      box.appendChild(matchRow(
        m.title || m.url,
        [m.company, m.location].filter(Boolean).join(' · ') +
          `${m.company || m.location ? ' — ' : ''}${m.score || 0}/100 · ${m.easyApply ? 'Easy Apply' : 'external apply'}${m.reason ? ' · ' + m.reason : ''}`,
        'job'));
    }
  }
  if ((plan.overflow || []).length) {
    box.appendChild(matchRow('Over the per-run cap',
      `${plan.overflow.length} more match(es) — raise "Max matched jobs per run" in Settings → Autopilot.`, 'skipped'));
  }
  if (skipped.length) {
    const head = document.createElement('div');
    head.className = 'run-group';
    head.textContent = `Skipped (${skipped.length})`;
    box.appendChild(head);
    for (const s of skipped.slice(0, 20)) {
      box.appendChild(matchRow(s.title || s.url, `${s.score || 0}/100 · ${s.reason || 'not a match'}`, 'skipped'));
    }
  }
}

async function previewMatches() {
  if (tabId == null) return;
  setSearchStatus('Reading this results page and matching it against your CV…');
  const res = await extApi.runtime.sendMessage({ type: 'search.preview', payload: { tabId } }).catch(() => null);
  if (!res || !res.ok) {
    setSearchStatus('Could not read this page: ' + ((res && res.error) || 'no response from the background'));
    return;
  }
  renderMatches(res);
}

async function applyMatches() {
  if (tabId == null) return;
  summaryShown = false;
  const submit = document.getElementById('search-submit').checked;
  const mode = submit ? 'full' : (document.getElementById('ap-mode').value || 'fill-and-step');
  apRunning = true;
  setAutoBusy(true);
  renderRunDetail(null);
  setSearchStatus(submit
    ? 'Reading the list, matching your CV, then applying to each match — Submit included.'
    : 'Reading the list and matching your CV — stopping before each Submit so you can review.');
  setTabsStatus('Starting the job-search run…');
  try {
    const res = await extApi.runtime.sendMessage({
      type: 'autopilot.search-run',
      payload: { tabId, searchTabId: tabId, mode, autoSubmit: submit, userInitiated: true },
    });
    apRunning = false;
    setAutoBusy(false);
    if (!res || !res.ok) {
      setSearchStatus('Could not start: ' + ((res && res.error) || 'unknown error'));
      return;
    }
    if (res.search) renderMatches(res.search);
    if (res.tabs) renderTabs(res.tabs);
    describeQueue(res);
  } catch (e) {
    apRunning = false;
    setAutoBusy(false);
    setSearchStatus('Could not start: ' + (e && e.message ? e.message : e));
  }
}

async function initSearchBlock() {
  const block = document.getElementById('search-block');
  if (!block) return;
  const isSearch = !!(tabUrl && globalThis.JobBoards && JobBoards.isSearchResults(tabUrl));
  block.hidden = !isSearch;
  if (!isSearch) return;
  const settings = await StorageLib.getSettings();
  const cfg = (settings.autopilot && settings.autopilot.search) || {};
  const submit = document.getElementById('search-submit');
  if (submit) submit.checked = cfg.autoSubmit !== false;
  const board = JobBoards.boardFor(tabUrl);
  setSearchStatus(`${board.name} results page · CV matches apply with ${cfg.autoSubmit === false ? 'Submit left to you' : 'Submit'} · threshold ${cfg.minScore == null ? 50 : cfg.minScore}/100`);
}

function wireTabsView() {
  document.querySelectorAll('.view-btn').forEach((b) => {
    b.addEventListener('click', () => switchView(b.dataset.view));
  });
  document.getElementById('ap-mode').addEventListener('change', async () => {
    const mode = await saveAutopilotMode();
    document.getElementById('ap-hint').textContent = AP_HINTS[mode] || '';
    setTabsStatus('Mode saved.');
  });
  document.getElementById('btn-scan-tabs').addEventListener('click', scanTabs);
  document.getElementById('btn-run-all').addEventListener('click', runAll);
  document.getElementById('btn-stop-all').addEventListener('click', stopAll);
  document.getElementById('btn-start-auto').addEventListener('click', startAuto);
  const preview = document.getElementById('btn-preview-matches');
  if (preview) preview.addEventListener('click', previewMatches);
  const apply = document.getElementById('btn-apply-matches');
  if (apply) apply.addEventListener('click', applyMatches);

  // Live progress + per-tab run results streamed from the background worker.
  extApi.runtime.onMessage.addListener((msg) => {
    if (!msg || !msg.type) return;
    /* Once the run's summary is on screen it stays: a late progress line from an
     * employer tab the external apply opened used to replace it with
     * "step 3 …" and hide what the run actually did. */
    if (summaryShown && /^autopilot-(progress|queue|opening)$/.test(msg.type)) return;
    if (msg.type === 'autopilot-progress') {
      const p = msg.payload || {};
      setTabsStatus(`${p.host || ''} · step ${p.stepIndex || 0} · ${p.message || ''}`);
    } else if (msg.type === 'autopilot-queue') {
      const p = msg.payload || {};
      setTabsStatus(`(${p.index}/${p.total}) ${p.title || p.url}`);
    } else if (msg.type === 'autopilot-opening') {
      const p = msg.payload || {};
      setTabsStatus(`Opening the saved job page you weren't on — ${p.title || p.url}`);
    } else if (msg.type === 'autopilot-run-finished') {
      apRunning = false;
      setAutoBusy(false);
      /*
       * The run-all response carries a per-tab breakdown that is more useful
       * than a count, and it can land after this broadcast. Only fall back to
       * the bare summary when there is no detail on screen to overwrite.
       */
      const detail = document.getElementById('run-results');
      if (!detail || detail.hidden) {
        setTabsStatus(`Run finished — ${(msg.payload && msg.payload.ran) || 0} tab(s) processed.`);
      }
    }
  });

  // "Autopilot this application" on the This-page view.
  document.getElementById('btn-autopilot').addEventListener('click', async () => {
    const mode = await saveAutopilotMode();
    busy(true, 'Driving this application…');
    try {
      await ensureContent();
      const res = await extApi.runtime.sendMessage({ type: 'autopilot.start', payload: { tabId, mode, force: true } });
      const summary = res && res.ok !== false ? res : null;
      document.getElementById('page-status').textContent = summary
        ? `Autopilot: ${summary.filled || 0} filled, ${summary.aiAnswered || 0} AI answers, phase ${summary.phase}${summary.awaitingUser ? ' — stopped before Submit' : ''}`
        : ((res && res.error) || 'Autopilot could not run here');
      render(await extApi.tabs.sendMessage(tabId, { type: 'scan' }).catch(() => lastCounts), await StorageLib.getSettings());
    } catch (e) {
      document.getElementById('page-status').textContent = 'Autopilot failed: ' + (e && e.message ? e.message : e);
    }
    busy(false);
  });
}

/*
 * Login wall support.
 *
 * The popup never sees a stored password: it asks the background (a trusted
 * context) to unlock the vault, list the saved logins for this site, and perform
 * the sign-in. What the popup does own is telling the user where they are —
 * locked vault, no saved login for this site, or ready to sign in.
 */
/* Same host matching rule as the vault (subdomains count, suffix does not) —
 * kept here so the vault code itself stays in the background only. */
function matchesHost(entryHost, host) {
  const norm = (h) => String(h || '').trim().toLowerCase().replace(/^www\./, '').replace(/:\d+$/, '');
  const a = norm(entryHost);
  const b = norm(host);
  return !!a && !!b && (a === b || b.endsWith('.' + a));
}

async function initLoginBox() {
  const box = document.getElementById('login-box');
  if (!box) return;
  box.hidden = true;

  const setText = (t) => { const el = document.getElementById('login-status'); if (el) el.textContent = t; };
  const show = (which) => {
    for (const id of ['login-locked', 'login-ready', 'login-save']) {
      const el = document.getElementById(id);
      if (el) el.hidden = id !== which;
    }
  };

  const status = await extApi.tabs.sendMessage(tabId, { type: 'login-status' }).catch(() => null);
  if (!status || !status.isLogin) { box.hidden = true; return; }
  box.hidden = false;

  const vault = await extApi.runtime.sendMessage({ type: 'vault.status' });
  if (!vault || vault.locked) {
    setText(vault && vault.exists
      ? 'This page wants a login. Unlock your saved logins to sign in.'
      : 'This page wants a login. Set a vault passphrase to save one, then sign in with it.');
    show('login-locked');
    return;
  }

  const listed = await extApi.runtime.sendMessage({ type: 'vault.list' });
  const host = tabHost();
  const entry = ((listed && listed.entries) || []).find((e) => matchesHost(e.host, host));
  if (entry) {
    setText(`Saved login for ${host}: ${entry.username}`);
    show('login-ready');
    document.getElementById('btn-login').textContent = `🔐 Log in as ${entry.username}`;
  } else {
    setText(`This page wants a login and nothing is saved for ${host || 'this site'}.`);
    show('login-save');
  }
}

function wireLoginBox() {
  const pass = document.getElementById('vault-pass');

  document.getElementById('btn-vault-unlock').addEventListener('click', async () => {
    const passphrase = pass ? pass.value : '';
    const r = await extApi.runtime.sendMessage({ type: 'vault.unlock', payload: { passphrase } });
    if (pass) pass.value = '';
    if (!r || !r.ok) {
      document.getElementById('login-status').textContent = 'Could not unlock: ' + ((r && r.error) || 'unknown reason');
      return;
    }
    await initLoginBox();
  });

  document.getElementById('btn-vault-lock').addEventListener('click', async () => {
    await extApi.runtime.sendMessage({ type: 'vault.lock' });
    await initLoginBox();
  });

  document.getElementById('btn-cred-save').addEventListener('click', async () => {
    const username = document.getElementById('cred-user').value.trim();
    const password = document.getElementById('cred-pass').value;
    const r = await extApi.runtime.sendMessage({
      type: 'vault.save',
      payload: { host: tabHost(), username, password, note: '' },
    });
    document.getElementById('cred-pass').value = '';
    if (!r || !r.ok) {
      document.getElementById('login-status').textContent = 'Could not save: ' + ((r && r.error) || 'unknown reason');
      return;
    }
    await initLoginBox();
  });

  document.getElementById('btn-login').addEventListener('click', async () => {
    const submit = !!document.getElementById('login-submit').checked;
    const status = document.getElementById('login-status');
    status.textContent = 'Signing in…';
    const r = await extApi.runtime.sendMessage({ type: 'vault.login', payload: { tabId, submit } });
    if (!r || !r.ok) {
      status.textContent = 'Could not sign in: ' + ((r && r.error) || 'unknown reason');
      return;
    }
    status.textContent = r.submitted
      ? `Filled ${r.host} credentials and pressed sign-in — waiting for the site.`
      : `Filled the ${r.host} credentials. Press "Click the sign-in button too" to let JobHunter sign in as well.`;
  });

  document.getElementById('login-submit').addEventListener('change', () => {
    document.getElementById('login-status').textContent = document.getElementById('login-submit').checked
      ? 'JobHunter will fill and press the site\u2019s sign-in button.'
      : 'JobHunter will only fill the credentials — you press sign-in yourself.';
  });
}

async function init() {
  wireStaticUI();
  wireTabsView();
  wireLoginBox();

  const tab = await currentTab();
  if (!tab || !tab.id) return;
  tabId = tab.id;
  tabUrl = tab.url;

  const settings = await StorageLib.getSettings();
  wireToggles(settings);
  await initSearchBlock().catch(() => {});

  // System pages
  if (isSystemPage(tabUrl)) {
    render(null, settings);
    document.getElementById('page-status').textContent =
      'This is a system page — open a job site and click the extension icon.';
    return;
  }

  const ok = await ensureContent();
  if (ok) {
    try {
      const counts = await extApi.tabs.sendMessage(tabId, { type: 'scan' });
      render(counts, settings);
    } catch (_) {
      render(null, settings);
    }
    await initLoginBox().catch(() => {});
  } else {
    /* Say what actually failed, and offer the one action that fixes it. */
    render(null, settings);
    document.getElementById('page-status').textContent =
      `Could not connect to this page — ${connectError || 'unknown reason'}`;
    document.getElementById('btn-reload-tab').hidden = false;
  }
}

async function boot() {
  // Seed the autopilot controls from saved settings before the page scan runs.
  try {
    const settings = await StorageLib.getSettings();
    const ap = settings.autopilot || {};
    const sel = document.getElementById('ap-mode');
    if (ap.mode && sel) sel.value = ap.mode;
    document.getElementById('ap-hint').textContent = AP_HINTS[ap.mode || 'fill-and-step'] || '';
  } catch (_) {}
  await init();
  if (!(await StorageLib.getSettings()).autopilot.scanAllTabs) return;
  // "Read all tabs" is the headline feature: show the tab inventory up front.
  scanTabs().catch(() => {});
}

boot().catch((e) => console.error('JobHunter popup init failed:', e));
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
  /* Say out loud when the extension is deliberately idle here. "It did not
   * run" must never be a mystery, and "it ran somewhere I did not want" must
   * never happen silently. */
  if (counts.siteBlocked) {
    document.getElementById('page-status').textContent =
      'This site is on your block list — JobHunter does nothing here. Press “Run on this site again” to allow it.';
  } else if (counts.jobPage === false && counts.restricted) {
    document.getElementById('page-status').textContent =
      'Not a job page — JobHunter stays idle here. Press “Autofill this page” to use it on this page anyway.';
  } else if (counts.cv) {
    /* Which CV this posting gets, and whether its words were tailored for it. */
    const status = document.getElementById('page-status');
    status.textContent += ` · CV: ${counts.cv}${counts.tailored ? ` (${counts.tailored})` : ''}`;
  }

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
    return globalThis.jafBlockedHostMatch
      ? globalThis.jafBlockedHostMatch(host, settings.blockedSites)
      : (settings.blockedSites || []).some((b) => String(b).trim().toLowerCase() === String(host).toLowerCase());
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

/* Ask the page for something and never wait forever: a content-script error
 * or a reloaded frame can leave the message channel open, which used to keep
 * the popup stuck on "Learning answers…" with every button disabled. */
function sendWithTimeout(message, ms) {
  return new Promise((resolve, reject) => {
    let done = false;
    const timer = setTimeout(() => {
      if (done) return;
      done = true;
      reject(new Error('The page did not answer in time — refresh the tab and try again'));
    }, ms);
    Promise.resolve(extApi.tabs.sendMessage(tabId, message)).then(
      (res) => { if (done) return; done = true; clearTimeout(timer); resolve(res); },
      (err) => { if (done) return; done = true; clearTimeout(timer); reject(err); }
    );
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
      /* Remove the entries that actually cover THIS host, by the same rule the
       * matcher uses — a plain substring test also removed innocent entries
       * (unblocking "app.example.com" dropped a saved "apply.workable.com"). */
      settings.blockedSites = settings.blockedSites.filter(
        (b) => {
          const blk = String(b).trim().toLowerCase()
            .replace(/^[a-z][a-z0-9+.-]*:\/\//, '')
            .split('/')[0].split('?')[0].split('#')[0].split(':')[0]
            .replace(/^www\./, '');
          if (!blk) return false;
          if (globalThis.jafBlockedHostMatch) return !globalThis.jafBlockedHostMatch(host, [blk]);
          return !(host === blk || host.endsWith('.' + blk));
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
    try {
      await ensureContent();
      const r = await sendWithTimeout({ type: 'fill' }, 45000);
      if (r && r.error) {
        document.getElementById('page-status').textContent = `Fill failed: ${r.error}`;
      } else if (r && r.filled) {
        document.getElementById('page-status').textContent = `Filled ${r.filled} field${r.filled > 1 ? 's' : ''} (including resume)`;
      } else if (r && r.profileCount === 0) {
        document.getElementById('page-status').textContent = 'Profile is empty — open Settings to add CV details';
      } else {
        document.getElementById('page-status').textContent = 'Fields filled or already up to date.';
      }
      const counts = await extApi.tabs.sendMessage(tabId, { type: 'scan' });
      render(counts, await StorageLib.getSettings());
    } catch (e) {
      document.getElementById('page-status').textContent = (e && e.message) || 'Please refresh the page once to connect.';
      document.getElementById('btn-reload-tab').hidden = false;
    } finally {
      busy(false);
    }
  });

  document.getElementById('btn-learn').addEventListener('click', async () => {
    busy(true, 'Learning answers…');
    try {
      await ensureContent();
      const r = await sendWithTimeout({ type: 'learn' }, 20000);
      if (r && r.error) {
        document.getElementById('page-status').textContent = `Not saved: ${r.error}`;
      } else {
        document.getElementById('page-status').textContent =
          r && r.learned
            ? `Learned ${r.learned} answer${r.learned > 1 ? 's' : ''}`
            : 'Nothing to learn — type answers into the form first';
      }
      const counts = await extApi.tabs.sendMessage(tabId, { type: 'scan' });
      render(counts, await StorageLib.getSettings());
    } catch (e) {
      document.getElementById('page-status').textContent = (e && e.message) || 'Could not reach this page — refresh tab.';
    } finally {
      busy(false);
    }
  });

  document.getElementById('btn-ai').addEventListener('click', async () => {
    busy(true, 'Asking local AI…');
    try {
      await ensureContent();
      const r = await sendWithTimeout({ type: 'ai-answer' }, 60000);
      if (r && r.error) {
        document.getElementById('page-status').textContent = `AI failed: ${r.error}`;
      } else {
        document.getElementById('page-status').textContent =
          r && r.filled ? `AI answered ${r.filled} question${r.filled > 1 ? 's' : ''}` : 'AI found nothing to answer';
      }
      render(await extApi.tabs.sendMessage(tabId, { type: 'scan' }), await StorageLib.getSettings());
    } catch (e) {
      document.getElementById('page-status').textContent = (e && e.message) || 'Could not reach this page — refresh tab.';
    } finally {
      busy(false);
    }
  });

  document.getElementById('btn-vision').addEventListener('click', async () => {
    busy(true, 'Capturing screenshot & analyzing with Vision AI…');
    try {
      await ensureContent();
      const r = await sendWithTimeout({ type: 'vision-assist' }, 60000);
      document.getElementById('page-status').textContent =
        r && r.ok ? 'Vision AI assistance ready on page.' : 'Vision AI completed analysis.';
      render(await extApi.tabs.sendMessage(tabId, { type: 'scan' }), await StorageLib.getSettings());
    } catch (e) {
      document.getElementById('page-status').textContent = (e && e.message) || 'Could not reach this page — refresh tab.';
    } finally {
      busy(false);
    }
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
  /* The progress view is the only one that reads storage on open, so it can
   * show the runs made while the popup was closed. */
  if (name === 'progress') {
    refreshSteps().catch(() => {});
    renderRunHistory().catch(() => {});
    refreshConsoleSync().catch(() => {});
  }
}

function setTabsStatus(text) {
  document.getElementById('tabs-status').textContent = text || '';
}

/* ------------------------------ progress view ----------------------------- */
/*
 * A live, human-readable timeline of what autopilot is doing in this browser:
 * which site, which phase, which step, and whether it stopped for the user.
 * It is fed by the same broadcasts the run prints, and backed by the stored tab
 * runs so it can still explain the last run after the popup was closed.
 */
const stepLog = [];
const MAX_STEPS = 40;

function clockNow() {
  const d = new Date();
  return [d.getHours(), d.getMinutes(), d.getSeconds()].map((n) => String(n).padStart(2, '0')).join(':');
}

function setProgressHead(title, sub, live) {
  const t = document.getElementById('pg-title');
  const s = document.getElementById('pg-sub');
  const dot = document.getElementById('pg-dot');
  if (t) t.textContent = title || 'Idle';
  if (s) s.textContent = sub || '';
  if (dot) dot.classList.toggle('live', !!live);
}

function renderSteps() {
  const list = document.getElementById('pg-steps');
  if (!list) return;
  const count = document.getElementById('pg-step-count');
  const pgCount = document.getElementById('pg-count');
  if (count) count.textContent = String(stepLog.length);
  if (pgCount) pgCount.textContent = stepLog.length ? String(stepLog.length) : '';
  list.textContent = '';
  if (!stepLog.length) {
    const li = document.createElement('li');
    li.className = 'step empty';
    li.textContent = 'Nothing yet — the steps appear here while JobHunter is applying in this browser.';
    list.appendChild(li);
    return;
  }
  for (const s of stepLog) {
    const li = document.createElement('li');
    li.className = 'step ' + (s.kind || 'info');
    const time = document.createElement('span');
    time.className = 'step-time';
    time.textContent = s.at;
    const text = document.createElement('span');
    text.className = 'step-text';
    text.textContent = s.text;
    li.append(time, text);
    list.appendChild(li);
  }
  list.scrollTop = list.scrollHeight;
}

/*
 * The steps come from storage, not from this popup's memory.
 *
 * A run can outlive the popup: it is opened, closed, reopened minutes later, or
 * started from the console. Reading the persisted breadcrumbs (background.js
 * appends every `autopilot-progress`) is what makes the Progress tab show the
 * *actual* steps instead of "nothing yet".
 */
let stepsRefreshTimer = null;
async function refreshSteps() {
  const stored = await StorageLib.getRunSteps().catch(() => []);
  stepLog.length = 0;
  for (const s of stored.slice(-MAX_STEPS)) {
    const ts = Number(s.at) || 0;
    stepLog.push({
      at: ts ? new Date(ts).toLocaleTimeString() : '',
      kind: s.level === 'error' ? 'error' : (s.level === 'skip' ? 'skip' : (s.level === 'ok' ? 'ok' : 'step')),
      text: `${s.host ? s.host + ': ' : ''}${s.message || ''}`.trim(),
    });
  }
  renderSteps();
  /* With no run live, the last breadcrumb is still the honest answer to
   * "where did it get to?". */
  const dot = document.getElementById('pg-dot');
  if (dot && !dot.classList.contains('live') && stored.length) {
    const last = stored[stored.length - 1];
    setProgressHead(last.host ? `Last step on ${last.host}` : 'Last step',
      [last.phase, last.message].filter(Boolean).join(' · ').slice(0, 140), false);
  }
  return stored.length;
}

function scheduleStepsRefresh() {
  if (stepsRefreshTimer) clearTimeout(stepsRefreshTimer);
  stepsRefreshTimer = setTimeout(() => { stepsRefreshTimer = null; refreshSteps().catch(() => {}); }, 150);
}

async function renderRunHistory() {
  const box = document.getElementById('pg-history');
  if (!box) return;
  const runs = await StorageLib.getTabRuns().catch(() => []);
  box.textContent = '';
  const rows = (runs || []).slice(-8).reverse();
  if (!rows.length) {
    const p = document.createElement('p');
    p.className = 'sub';
    p.textContent = 'No runs recorded yet.';
    box.appendChild(p);
    return;
  }
  for (const r of rows) {
    const row = document.createElement('div');
    row.className = 'step ' + (r.ok === false ? 'error' : 'ok');
    const when = r.at || r.updatedAt ? new Date(r.at || r.updatedAt).toLocaleTimeString() : '';
    const parts = [when, r.host || r.board || 'site', r.ok === false ? 'stopped' : 'done', r.phase || ''];
    if (r.filled != null) parts.push(`${r.filled} filled`);
    const line = parts.filter(Boolean).join(' · ') + (r.error ? ' — ' + r.error : '');
    row.textContent = line.replace(/^\s*·\s*/, '');
    box.appendChild(row);
  }
}

/*
 * Sync is a push, not a blind pull: the console is a hub, so the browser's own
 * newest CV/answers win and are sent over. On a completely empty profile the
 * direction flips (there is nothing to lose). "Sync now" does both, on demand.
 */
async function refreshConsoleSync() {
  const el = document.getElementById('pg-sync');
  if (!el) return;
  const health = await extApi.runtime.sendMessage({ type: 'bridge.health' }).catch(() => null);
  if (!health || !health.ok) {
    el.textContent = 'Console not running on 127.0.0.1:8787 — the extension works on its own. Start it (npm run desktop) to share the CV and learned answers.';
    return null;
  }
  el.textContent = 'Console connected — the CV and learned answers are shared both ways.';
  return health;
}

async function syncNow() {
  const el = document.getElementById('pg-sync');
  if (!el) return;
  const health = await refreshConsoleSync();
  if (!health) return;
  el.textContent = 'Syncing…';
  const push = await extApi.runtime.sendMessage({ type: 'sync.push' }).catch(() => null);
  const pull = await extApi.runtime.sendMessage({ type: 'sync.pull' }).catch(() => null);
  const pushed = push && push.ok ? ((push.data && push.data.imported) || []).length : 0;
  const pulled = pull && pull.ok ? (pull.imported || []).length : 0;
  el.textContent = push && push.ok
    ? `Synced — sent ${push.data && push.data.imported ? push.data.imported.length : ''} section(s), received ${pulled}.`
    : `Could not sync: ${(push && push.error) || 'the console did not answer'}`;
  renderRunHistory();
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
  for (const id of ['btn-run-all', 'btn-scan-tabs', 'btn-preview-matches', 'btn-apply-matches', 'btn-jobs-register', 'btn-jobs-apply', 'btn-adv-scan', 'btn-adv-run']) {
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
  if ((res.search && res.search.registered) > 0) bits.push(`${res.search.registered} posting(s) registered`);
  if ((res.descSkipped || []).length) bits.push(`${res.descSkipped.length} skipped after reading the description`);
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
  addGroup('Skipped after reading the description', (res.descSkipped || []).map((d) => makeRow(
    d.title || d.url || 'posting',
    `${d.score || 0}/100 · ${d.reason || 'the description does not match your CV'}`,
    'skipped')));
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

/* ---------------------- registered jobs & picks ---------------------- */
/*
 * Every posting the driver read is stored — matched or not — with its score and
 * the reason. This list is where the user decides: "Apply this" marks a posting
 * as a pick, "Not for me" rules it out, and "Apply to my picks" runs only the
 * picks. The decisions live in chrome.storage.local next to the job row, so a
 * re-scan or a restart never throws them away.
 */
let jobRows = [];

function setJobsStatus(text) {
  const el = document.getElementById('jobs-status');
  if (!el) return;
  el.textContent = text || '';
}

function jobRank(job) {
  if (job.decision === 'prefer') return 0;
  if (job.decision === 'reject') return 2;
  return 1;
}

function renderJobs(note) {
  const box = document.getElementById('jobs-results');
  const count = document.getElementById('jobs-count');
  if (!box) return;
  const jobs = (jobRows || []).slice().sort((a, b) =>
    jobRank(a) - jobRank(b) ||
    (Number(b.score) || 0) - (Number(a.score) || 0) ||
    (b.updatedAt || 0) - (a.updatedAt || 0));
  const picks = jobs.filter((j) => j.decision === 'prefer');
  const ruledOut = jobs.filter((j) => j.decision === 'reject');
  if (count) count.textContent = String(jobs.length);

  setJobsStatus(note || (jobs.length
    ? `${jobs.length} posting(s) registered · ${picks.length} marked apply · ${ruledOut.length} ruled out`
    : 'No postings registered yet — press “Register this page’s jobs” on a LinkedIn or Indeed results page.'));

  box.textContent = '';
  box.hidden = !jobs.length;
  for (const job of jobs.slice(0, 80)) {
    const score = Number.isFinite(Number(job.score)) ? `${Number(job.score)}/100` : '';
    const state = job.decision === 'prefer' ? 'marked apply'
      : job.decision === 'reject' ? 'ruled out'
        : (job.status || 'found');
    const detail = [job.company, score, state].filter(Boolean).join(' · ');
    const row = matchRow(
      job.title || job.url || 'posting',
      job.reason ? `${detail} — ${job.reason}` : detail,
      job.decision === 'reject' ? 'skipped' : job.decision === 'prefer' ? 'job' : '');

    const actions = document.createElement('div');
    actions.className = 'job-actions';
    const button = (label, title, onClick) => {
      const b = document.createElement('button');
      b.type = 'button';
      b.textContent = label;
      b.title = title;
      b.addEventListener('click', onClick);
      return b;
    };
    actions.appendChild(button(
      job.decision === 'prefer' ? '★ Apply this' : '☆ Apply this',
      job.decision === 'prefer' ? 'Click to clear this pick' : 'Apply to this posting when you press “Apply to my picks”',
      () => decideJob(job.id, job.decision === 'prefer' ? '' : 'prefer')));
    actions.appendChild(button(
      job.decision === 'reject' ? '✕ Ruled out' : '✕ Not for me',
      job.decision === 'reject' ? 'Click to clear this decision' : 'Never apply to this posting',
      () => decideJob(job.id, job.decision === 'reject' ? '' : 'reject')));
    if (job.url) {
      actions.appendChild(button('↗', 'Open the posting in a new tab', () => {
        extApi.tabs.create({ url: job.url }).catch(() => {});
      }));
    }
    row.appendChild(actions);
    box.appendChild(row);
  }
}

async function loadJobs() {
  try {
    jobRows = await StorageLib.getJobs();
  } catch (_) {
    jobRows = [];
  }
  renderJobs('');
}

async function decideJob(id, decision) {
  try {
    const jobs = await StorageLib.setJobDecision(id, decision);
    jobRows = Array.isArray(jobs) ? jobs : jobRows;
    renderJobs(decision === 'prefer'
      ? 'Marked — this posting is applied to when you press “Apply to my picks”.'
      : decision === 'reject'
        ? 'Ruled out — no run will apply to this posting.'
        : 'Decision cleared — the score alone decides this one again.');
  } catch (e) {
    setJobsStatus('Could not save that choice: ' + (e && e.message ? e.message : e));
  }
}

/*
 * Read every posting on this results page and score it — the same read-only
 * pass as "Preview CV matches", which now also stores what it read.
 */
async function registerPageJobs() {
  if (tabId == null) return;
  if (!(globalThis.JobBoards && JobBoards.isSearchResults(tabUrl))) {
    setJobsStatus('Open a LinkedIn or Indeed jobs results page first — that is where the postings are.');
    return;
  }
  setJobsStatus('Reading every posting on this page and scoring it against your CV…');
  const res = await extApi.runtime.sendMessage({ type: 'search.preview', payload: { tabId } }).catch(() => null);
  if (!res || !res.ok) {
    setJobsStatus('Could not read this page: ' + ((res && res.error) || 'no response from the background'));
    return;
  }
  await loadJobs();
  setJobsStatus(`${res.cards || 0} posting(s) read · ${(res.matched || []).length} match your CV · ${res.registered || res.cards || 0} registered below (matched or not).`);
}

/* Apply to the postings marked “Apply this”, one at a time. */
async function applyPicks() {
  const picks = (jobRows || []).filter((j) => j.decision === 'prefer');
  if (!picks.length) {
    setJobsStatus('Mark at least one posting with “Apply this” first — the list below is where you choose.');
    return;
  }
  const submit = !!document.getElementById('jobs-submit').checked;
  const mode = submit ? 'full' : (document.getElementById('ap-mode').value || 'fill-and-step');
  summaryShown = false;
  apRunning = true;
  setAutoBusy(true);
  renderRunDetail(null);
  setJobsStatus(`Working ${picks.length} picked posting(s) one at a time — ${submit ? 'Submit included' : 'stopping before Submit so you can review'}.`);
  setTabsStatus('Starting the picked applications…');
  try {
    const res = await extApi.runtime.sendMessage({
      type: 'autopilot.apply-jobs',
      payload: { jobIds: picks.map((j) => j.id), mode, autoSubmit: submit, userInitiated: true },
    });
    apRunning = false;
    setAutoBusy(false);
    if (!res || !res.ok) {
      setJobsStatus('Could not start: ' + ((res && res.error) || 'unknown error'));
      return;
    }
    if (res.search) renderMatches(res.search);
    if (res.tabs) renderTabs(res.tabs);
    describeQueue(res);
    await loadJobs();
  } catch (e) {
    apRunning = false;
    setAutoBusy(false);
    setJobsStatus('Could not start: ' + (e && e.message ? e.message : e));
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

/* ------------------------- advanced apply view ------------------------- */
/*
 * The manual queue: one row per open tab, tick the ones to drive, and run them
 * with the local model answering questions and — when the DOM pass cannot
 * classify a field — the vision model reading a screenshot.
 *
 * The one thing this adds over the Tabs view is that board recognition is not a
 * veto: a tab you ticked is driven even when JobHunter has no adapter for the
 * site (`advanced: true` in background.js). Everything else stands — the page
 * still has to look like a listing or a form, sensitive fields are still
 * refused, and Submit is only clicked in mode `full`.
 */
let advTabs = [];

function setAdvStatus(text) {
  const el = document.getElementById('adv-status');
  if (el) el.textContent = text || '';
}

/* Why a tab can or cannot be driven — never a bare disabled checkbox. */
function advSelectable(t) {
  const kind = (t && t.kind) || '';
  if (kind === 'system') return { ok: false, why: 'browser/system page — extensions cannot run there' };
  if (kind === 'not-scriptable') return { ok: false, why: 'a PDF or add-on store page — nothing can be scripted there' };
  if (kind === 'blocked') return { ok: false, why: t.reason || 'this site is on your block list' };
  if (kind === 'not-allowed') return { ok: false, why: t.reason || 'this board is not on your allow list' };
  if (kind === 'search-page') return { ok: false, why: 'a results list — use “Register this page’s jobs” instead' };
  return { ok: true, why: kind === 'unrecognized' ? 'not a board we know — it is still tried' : '' };
}

function advSelectedIds() {
  return Array.from(document.querySelectorAll('#adv-tabs input[type="checkbox"]'))
    .filter((cb) => cb.checked && !cb.disabled)
    .map((cb) => Number(cb.dataset.tabId))
    .filter((id) => Number.isFinite(id));
}

function advRefreshCount() {
  const n = advSelectedIds().length;
  const pill = document.getElementById('adv-count');
  if (pill) pill.textContent = n ? String(n) : '';
  const run = document.getElementById('btn-adv-run');
  if (run) run.textContent = n ? `🚀 Apply on ${n} selected tab${n === 1 ? '' : 's'}` : '🚀 Apply on selected tabs';
}

function renderAdvancedTabs() {
  const box = document.getElementById('adv-tabs');
  if (!box) return;
  box.textContent = '';
  box.hidden = !advTabs.length;
  for (const t of advTabs) {
    const state = advSelectable(t);
    const row = document.createElement('label');
    row.className = 'tab-item adv-row' + (state.ok ? (t.jobPage ? ' job' : '') : ' disabled');

    const cb = document.createElement('input');
    cb.type = 'checkbox';
    cb.dataset.tabId = String(t.tabId);
    cb.disabled = !state.ok;
    cb.checked = state.ok && !!t.jobPage;
    cb.addEventListener('change', advRefreshCount);

    const main = document.createElement('div');
    main.className = 'tab-main';
    const title = document.createElement('div');
    title.className = 'tab-title';
    title.textContent = t.title || t.url || `tab ${t.tabId}`;
    const sub = document.createElement('div');
    sub.className = 'tab-sub';
    const fields = t.counts && Number.isFinite(Number(t.counts.total)) ? `${Number(t.counts.total)} field(s)` : 'not read';
    sub.textContent = [t.host || '', fields, state.ok ? (state.why || 'job page') : state.why].filter(Boolean).join(' · ');
    main.appendChild(title);
    main.appendChild(sub);

    row.appendChild(cb);
    row.appendChild(main);
    box.appendChild(row);
  }
  advRefreshCount();
}

async function scanAdvancedTabs() {
  setAdvStatus('Reading every open tab…');
  try {
    const res = await extApi.runtime.sendMessage({ type: 'tabs.scan-all', payload: {} });
    if (!res || !res.ok) {
      setAdvStatus('Could not read your tabs: ' + ((res && res.error) || 'no response from the background'));
      return;
    }
    advTabs = res.tabs || [];
    renderAdvancedTabs();
    const drivable = advTabs.filter((t) => advSelectable(t).ok).length;
    setAdvStatus(`${advTabs.length} tab(s) read · ${drivable} can be driven · tick the ones you want and press Apply.`);
  } catch (e) {
    setAdvStatus('Could not read your tabs: ' + (e && e.message ? e.message : e));
  }
}

function advSelect(predicate) {
  for (const cb of document.querySelectorAll('#adv-tabs input[type="checkbox"]')) {
    if (cb.disabled) continue;
    const row = advTabs.find((t) => String(t.tabId) === cb.dataset.tabId);
    cb.checked = !!row && predicate(row);
  }
  advRefreshCount();
}

async function advRun() {
  const ids = advSelectedIds();
  if (!ids.length) {
    setAdvStatus('Tick at least one tab first — “Select all” includes pages whose board we do not recognise.');
    return;
  }
  const mode = document.getElementById('adv-mode').value || 'fill-and-step';
  const wantAi = !!document.getElementById('adv-ai').checked;
  let wantVision = !!document.getElementById('adv-vision').checked;

  const settings = await StorageLib.getSettings();
  const llm = settings.llm || {};
  let note = '';
  if (wantVision && !String(llm.visionModel || '').trim()) {
    wantVision = false;
    note = ' — no vision model is set (Settings → Models), so only the text model answers';
  }
  if (wantAi && llm.enabled === false) note += ' — AI is switched off in Settings → AI';

  /* These are the same settings the options page edits, so a choice made here
   * is what the next run anywhere uses. The per-run override is passed too, so
   * this run does exactly what the switch says even if the save fails. */
  settings.autopilot = Object.assign({}, settings.autopilot, {
    mode,
    answerQuestions: wantAi,
    visionFallback: wantVision,
  });
  await StorageLib.setSettings(settings).catch(() => {});

  summaryShown = false;
  apRunning = true;
  setAutoBusy(true);
  renderRunDetail(null);
  setAdvStatus(`Driving ${ids.length} tab(s) one at a time — ${mode === 'full' ? 'Submit included' : 'stopping before Submit'}${note}`);
  try {
    const res = await extApi.runtime.sendMessage({
      type: 'autopilot.run-all',
      payload: {
        tabIds: ids,
        advanced: true,
        mode,
        userInitiated: true,
        override: { answerQuestions: wantAi, visionFallback: wantVision },
      },
    });
    apRunning = false;
    setAutoBusy(false);
    renderAdvancedResults(res);
  } catch (e) {
    apRunning = false;
    setAutoBusy(false);
    setAdvStatus('Could not start: ' + (e && e.message ? e.message : e));
  }
}

function renderAdvancedResults(res) {
  const box = document.getElementById('adv-results');
  if (!box) return;
  box.textContent = '';
  if (!res) { box.hidden = true; return; }
  box.hidden = false;
  if (res.ok === false) {
    setAdvStatus(res.error || 'the run could not start');
    return;
  }
  summaryShown = true;
  const bits = [`Ran on ${res.ran} tab(s)`];
  if (res.failed) bits.push(`${res.failed} could not run`);
  if (res.awaitingUser) bits.push(`${res.awaitingUser} ready for your Submit`);
  if ((res.skipped || []).length) bits.push(`${res.skipped.length} skipped`);
  setAdvStatus(bits.join(' · ') + ' — every step is in Settings → Errors.');

  const add = (label, rows) => {
    if (!rows.length) return;
    const head = document.createElement('div');
    head.className = 'run-group';
    head.textContent = label;
    box.appendChild(head);
    for (const row of rows) box.appendChild(row);
  };
  add('Worked', (res.results || []).filter((r) => r.ok !== false).map((r) => matchRow(
    r.title || r.host || r.url || 'tab',
    `${r.filled || 0} filled · ${r.aiAnswered || 0} answered by AI${r.awaitingUser ? ' · stopped before Submit' : ''}${r.stopReason ? ' · ' + r.stopReason : ''}`,
    'job')));
  add('Could not run', (res.results || []).filter((r) => r.ok === false).map((r) => matchRow(
    r.title || r.host || r.url || 'tab', r.reason || 'no reason recorded', 'failed')));
  add('Skipped', (res.skipped || []).slice(0, 20).map((s) => matchRow(
    s.title || s.host || s.url || `tab ${s.tabId}`, s.reason || 'unknown reason', 'skipped')));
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
  const pgStop = document.getElementById('btn-pg-stop');
  if (pgStop) pgStop.addEventListener('click', stopAll);
  const pgRefresh = document.getElementById('btn-pg-refresh');
  if (pgRefresh) pgRefresh.addEventListener('click', () => {
    refreshSteps().catch(() => {});
    renderRunHistory().catch(() => {});
    refreshConsoleSync().catch(() => {});
  });
  const pgClear = document.getElementById('btn-pg-clear');
  if (pgClear) pgClear.addEventListener('click', async () => {
    await StorageLib.clearRunSteps().catch(() => {});
    await refreshSteps().catch(() => {});
    setProgressHead('Idle', 'No run right now. Start one from Apply.', false);
  });
  const pgSync = document.getElementById('btn-pg-sync');
  if (pgSync) pgSync.addEventListener('click', syncNow);
  document.getElementById('btn-scan-tabs').addEventListener('click', scanTabs);
  document.getElementById('btn-run-all').addEventListener('click', runAll);
  document.getElementById('btn-stop-all').addEventListener('click', stopAll);
  document.getElementById('btn-start-auto').addEventListener('click', startAuto);
  const preview = document.getElementById('btn-preview-matches');
  if (preview) preview.addEventListener('click', previewMatches);
  const apply = document.getElementById('btn-apply-matches');
  if (apply) apply.addEventListener('click', applyMatches);
  const jobsRegister = document.getElementById('btn-jobs-register');
  if (jobsRegister) jobsRegister.addEventListener('click', registerPageJobs);
  const jobsApply = document.getElementById('btn-jobs-apply');
  if (jobsApply) jobsApply.addEventListener('click', applyPicks);

  /* Advanced apply: read the open tabs, tick the ones to drive, run them. */
  const advScan = document.getElementById('btn-adv-scan');
  if (advScan) advScan.addEventListener('click', scanAdvancedTabs);
  const advRunBtn = document.getElementById('btn-adv-run');
  if (advRunBtn) advRunBtn.addEventListener('click', advRun);
  const advStop = document.getElementById('btn-adv-stop');
  if (advStop) advStop.addEventListener('click', stopAll);
  const advJobPages = document.getElementById('btn-adv-jobpages');
  if (advJobPages) advJobPages.addEventListener('click', () => advSelect((t) => !!t.jobPage));
  const advAll = document.getElementById('btn-adv-all');
  if (advAll) advAll.addEventListener('click', () => advSelect(() => true));
  const advNone = document.getElementById('btn-adv-none');
  if (advNone) advNone.addEventListener('click', () => advSelect(() => false));
  const advMode = document.getElementById('adv-mode');
  if (advMode) advMode.addEventListener('change', () => {
    const el = document.getElementById('ap-mode');
    if (el) el.value = advMode.value;
  });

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
      setAdvStatus(`${p.host || ''} · step ${p.stepIndex || 0} · ${p.message || ''}`);
      setProgressHead(
        p.host ? `Applying on ${p.host}` : 'Applying…',
        `${p.phase || 'working'} · step ${p.stepIndex || 0}${p.filled != null ? ` · ${p.filled} filled` : ''}`,
        true);
      scheduleStepsRefresh();
    } else if (msg.type === 'autopilot-queue') {
      const p = msg.payload || {};
      setTabsStatus(`(${p.index}/${p.total}) ${p.title || p.url}`);
      setProgressHead(`Tab ${p.index}/${p.total}`, p.title || p.url || '', true);
      scheduleStepsRefresh();
    } else if (msg.type === 'autopilot-opening') {
      const p = msg.payload || {};
      setTabsStatus(`Opening the saved job page you weren't on — ${p.title || p.url}`);
      scheduleStepsRefresh();
    } else if (msg.type === 'autopilot-run-finished') {
      apRunning = false;
      setAutoBusy(false);
      const done = msg.payload || {};
      setProgressHead('Run finished', `${done.ran || 0} tab(s) processed · ${done.failed || 0} stopped`, false);
      refreshSteps().catch(() => {});
      renderRunHistory().catch(() => {});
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

/*
 * A failed save is invisible by default: `StorageLib.set()` now reports it, and
 * the worker keeps the merged list, but nobody reads a console. This is the one
 * line that turns "my answers sometimes don't save" into something the user can
 * act on (the button opens Settings → Data, where every failure is listed).
 */
async function refreshStorageWarning() {
  const box = document.getElementById('storage-warning');
  if (!box) return;
  let report = null;
  try {
    report = await extApi.runtime.sendMessage({ type: 'storage-health' });
  } catch (_) {
    report = null;
  }
  const failures = (report && Array.isArray(report.failures)) ? report.failures : [];
  if (!failures.length) {
    box.hidden = true;
    return;
  }
  const newest = failures[failures.length - 1];
  const text = document.getElementById('storage-warning-text');
  text.textContent = `${failures.length} save${failures.length === 1 ? '' : 's'} failed — ` +
    `${newest.message}. Your newest answers may not have been kept.`;
  box.hidden = false;
  box.title = failures.map((f) => new Date(f.at).toLocaleString() + ' — ' + f.message).join('\n');
}

async function boot() {
  // The registered list is storage-backed, so it renders without a page scan.
  loadJobs().catch(() => {});
  refreshStorageWarning().catch(() => {});
  document.getElementById('storage-warning-open').addEventListener('click', () => {
    extApi.runtime.openOptionsPage().catch(() => {});
  });
  // Progress + console sync are storage/console-backed too — seed them up front
  // so the Progress tab is useful even before anything has run.
  refreshSteps().catch(() => {});
  renderRunHistory().catch(() => {});
  refreshConsoleSync().catch(() => {});
  /* An empty profile is the one case where pulling from the console cannot
   * overwrite anything: restore the CV and learned answers instead of making
   * the user fill them twice. */
  try {
    const saved = await StorageLib.getProfile();
    const hasCv = !!(saved && saved.basics && String(saved.basics.fullName || '').trim());
    if (!hasCv) {
      const pulled = await extApi.runtime.sendMessage({ type: 'sync.pull' }).catch(() => null);
      if (pulled && pulled.ok && (pulled.imported || []).length) {
        recordStep('info', `Restored ${pulled.imported.length} section(s) from the desktop console`);
      }
    }
  } catch (_) {}
  // Seed the autopilot controls from saved settings before the page scan runs.
  try {
    const settings = await StorageLib.getSettings();
    const ap = settings.autopilot || {};
    const sel = document.getElementById('ap-mode');
    if (ap.mode && sel) sel.value = ap.mode;
    document.getElementById('ap-hint').textContent = AP_HINTS[ap.mode || 'fill-and-step'] || '';

    const llm = settings.llm || {};
    const advMode = document.getElementById('adv-mode');
    if (advMode) advMode.value = ap.mode || 'fill-and-step';
    const advAi = document.getElementById('adv-ai');
    if (advAi) advAi.checked = ap.answerQuestions !== false;
    const advVision = document.getElementById('adv-vision');
    if (advVision) advVision.checked = ap.visionFallback !== false;
    const advNote = document.getElementById('adv-ai-status');
    if (advNote) {
      advNote.textContent = !String(llm.visionModel || '').trim()
        ? 'No vision model is set — “Read the screen” has nothing to run with (Settings → Models).'
        : (llm.enabled === false
          ? 'AI is switched off in Settings → AI — open questions will be left for you.'
          : '');
    }
  } catch (_) {}
  await init();
  if (!(await StorageLib.getSettings()).autopilot.scanAllTabs) return;
  // "Read all tabs" is the headline feature: show the tab inventory up front.
  scanTabs().catch(() => {});
}

boot().catch((e) => console.error('JobHunter popup init failed:', e));
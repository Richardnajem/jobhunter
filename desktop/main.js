/*
 * JobHunter Desktop — Electron main process.
 *
 * Two windows, one store:
 *   1. The console (renderer/index.html) — dashboard of jobs, applications,
 *      remembered answers, learned lessons, errors, runs and model settings.
 *   2. Screen Fill (renderer/ocr.html) — the original OCR companion that reads
 *      a non-web app off the screen and pastes values in. Kept as-is.
 *
 * The important design decision: instead of re-implementing the data layer,
 * this process *is* the extension's data layer. It installs a
 * chrome.storage.local-compatible shim backed by a JSON file, then loads
 * ../extension/lib/storage.js + learning.js + models.js + jobboards.js
 * unchanged. So a lesson learned in the browser is stored with exactly the
 * same shape and logic as one learned on the desktop, and the two can sync
 * either way.
 *
 * The bridge (127.0.0.1:8787, loopback only) is how the browser extension
 * pushes/pulls that same snapshot:
 *   GET  /health    → liveness + counts
 *   GET  /snapshot  → { snapshot: <bundle> }
 *   POST /sync      → merge a bundle sent by the extension
 */
'use strict';

const { app, BrowserWindow, ipcMain, desktopCapturer, clipboard, screen, shell } = require('electron');
const path = require('path');
const { importResume } = require('./lib/resume-import');
const fs = require('fs');
const http = require('http');
const { execFile } = require('child_process');

const EXT_DIR = path.join(__dirname, '..', 'extension');
const BRIDGE_PORT = Number(process.env.JOBHUNTER_BRIDGE_PORT || 8787);

/* ============================ shared data layer ============================ */

let store = {};
let writeTimer = null;
let consoleWin = null;
let ocrWin = null;

const storeFile = () => path.join(app.getPath('userData'), 'jobhunter-store.json');

/* runSteps is kept so the dashboard can show the browser's live step timeline;
 * it is written by the extension and never edited here. */
const SNAPSHOT_KEYS = ['settings', 'profile', 'memory', 'tracker', 'jobs', 'lessons', 'errors', 'tabRuns', 'runSteps'];

function loadStore() {
  try {
    const raw = JSON.parse(fs.readFileSync(storeFile(), 'utf8'));
    store = (raw && raw.data) || raw || {};
  } catch (_) {
    store = {};
  }
}

/* Debounced so a burst of lesson/error writes becomes one disk write. */
function persistSoon() {
  clearTimeout(writeTimer);
  writeTimer = setTimeout(() => {
    try {
      fs.writeFileSync(storeFile(), JSON.stringify({ savedAt: Date.now(), data: store }, null, 2));
    } catch (err) {
      console.error('[jobhunter] could not save store:', err && err.message);
    }
  }, 250);
}

function persistNow() {
  clearTimeout(writeTimer);
  try {
    fs.writeFileSync(storeFile(), JSON.stringify({ savedAt: Date.now(), data: store }, null, 2));
  } catch (_) {}
}

/*
 * chrome.storage.local shim. storage.js resolves the API lazily on every call,
 * so installing this before requiring storage.js is enough.
 */
function installStorageShim() {
  globalThis.chrome = globalThis.chrome || {};
  globalThis.chrome.storage = {
    local: {
      get: (keys) => {
        if (!keys) return Promise.resolve({ ...store });
        if (typeof keys === 'string') return Promise.resolve({ [keys]: store[keys] });
        const out = {};
        for (const k of keys) out[k] = store[k];
        return Promise.resolve(out);
      },
      set: (obj) => {
        Object.assign(store, obj || {});
        persistSoon();
        return Promise.resolve();
      },
      remove: (keys) => {
        for (const k of [].concat(keys || [])) delete store[k];
        persistSoon();
        return Promise.resolve();
      },
      clear: () => {
        store = {};
        persistSoon();
        return Promise.resolve();
      },
    },
  };
}

installStorageShim();
require(path.join(EXT_DIR, 'lib', 'schema.js'));
require(path.join(EXT_DIR, 'lib', 'prompt.js'));
require(path.join(EXT_DIR, 'lib', 'storage.js'));
require(path.join(EXT_DIR, 'lib', 'models.js'));
require(path.join(EXT_DIR, 'lib', 'jobboards.js'));
require(path.join(EXT_DIR, 'lib', 'learning.js'));

const S = globalThis.SchemaLib;
const P = globalThis.PromptLib;
const St = globalThis.StorageLib;
const M = globalThis.ModelLib;
const JB = globalThis.JobBoards;
const L = globalThis.LearningLib;

const BUNDLE_VERSION = 1;

function exportBundle() {
  const data = {};
  for (const k of SNAPSHOT_KEYS) if (store[k] !== undefined) data[k] = store[k];
  return { exportedAt: Date.now(), version: BUNDLE_VERSION, data };
}

async function importBundle(bundle) {
  const data = (bundle && bundle.data) || bundle || {};
  const imported = [];
  for (const k of SNAPSHOT_KEYS) {
    if (data[k] !== undefined) {
      store[k] = data[k];
      imported.push(k);
    }
  }
  /* Settings and profile are re-resolved so they are always complete. A peer
   * that only knows part of the config (an older build, or a hand-made bundle)
   * must not be able to leave this side with a half-populated settings object
   * that /snapshot then hands back to the other side. */
  if (imported.includes('settings')) store.settings = await St.getSettings();
  if (imported.includes('profile')) store.profile = await St.getProfile();
  if (imported.length) persistSoon();
  return imported;
}

/* ================================ LLM ================================ */

function cleanEndpoint(e) {
  return String(e || '').trim().replace(/\/+$/, '');
}

async function llmComplete(llm, messages, role) {
  const endpoint = cleanEndpoint(llm && llm.endpoint);
  if (!endpoint) return { ok: false, error: 'No endpoint configured — set it in Models' };
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), 120000);
  const sampling = M.samplingFor(role || 'question');
  try {
    let res;
    const provider = (llm && llm.provider) || 'openai';
    const carriesImage = (messages || []).some(
      (m) => Array.isArray(m.content) && m.content.some((p) => p && p.type === 'image_url')
    );
    let model = (llm && llm.model) || 'local-model';
    if (carriesImage || role === 'vision') {
      const resolved = M.resolveVisionModel(llm || {});
      if (!resolved.ok) return { ok: false, error: `Vision model unavailable — ${resolved.reason}` };
      model = resolved.model;
    }

    if (provider === 'ollama') {
      res = await fetch(endpoint + '/api/chat', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        signal: controller.signal,
        body: JSON.stringify({
          model,
          messages,
          stream: false,
          options: { temperature: sampling.temperature, num_predict: sampling.maxTokens },
        }),
      });
    } else {
      const base = endpoint.replace(/\/v1\/?$/, '');
      const headers = { 'Content-Type': 'application/json' };
      if (llm && llm.apiKey) headers.Authorization = 'Bearer ' + llm.apiKey;
      res = await fetch(base + '/v1/chat/completions', {
        method: 'POST',
        headers,
        signal: controller.signal,
        body: JSON.stringify({
          model,
          messages,
          temperature: (llm && llm.temperature) != null ? llm.temperature : sampling.temperature,
          max_tokens: (llm && llm.maxTokens) || sampling.maxTokens,
          stream: false,
        }),
      });
    }
    if (!res.ok) {
      const body = await res.text().catch(() => '');
      return { ok: false, error: `HTTP ${res.status}: ${body.slice(0, 200)}` };
    }
    const data = await res.json();
    const content =
      (data.message && data.message.content) ||
      (data.choices && data.choices[0] && data.choices[0].message && data.choices[0].message.content) ||
      '';
    if (!content) return { ok: false, error: 'Empty response from the model' };
    return { ok: true, content: String(content).trim() };
  } catch (err) {
    return {
      ok: false,
      error: err && err.name === 'AbortError'
        ? 'Timed out — the model took too long'
        : `Can't reach the model at ${endpoint}. Is LM Studio running? (${err && err.message ? err.message : err})`,
    };
  } finally {
    clearTimeout(timer);
  }
}

async function llmTest(llm) {
  const endpoint = cleanEndpoint(llm && llm.endpoint);
  if (!endpoint) return { ok: false, error: 'No endpoint configured' };
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), 15000);
  try {
    let models = [];
    if ((llm && llm.provider) === 'ollama') {
      const r = await fetch(endpoint + '/api/tags', { signal: controller.signal });
      if (!r.ok) return { ok: false, error: `HTTP ${r.status} — is Ollama running?` };
      models = ((await r.json()).models || []).map((m) => ({
        id: m.name, name: m.name, vision: M.visionCapable(m.name), preset: (M.byId(m.name) || {}).id || null,
      }));
    } else {
      const base = endpoint.replace(/\/v1\/?$/, '');
      const headers = {};
      if (llm && llm.apiKey) headers.Authorization = 'Bearer ' + llm.apiKey;
      const r = await fetch(base + '/v1/models', { headers, signal: controller.signal });
      if (!r.ok) return { ok: false, error: `HTTP ${r.status} — is LM Studio running?` };
      models = ((await r.json()).data || []).map((m) => ({
        id: m.id,
        name: m.name || m.id,
        vision: M.visionCapable(m.id),
        preset: (M.byId(m.id) || {}).id || null,
        context_length: m.context_length || null,
      }));
    }
    return { ok: true, models };
  } catch (err) {
    return { ok: false, error: err && err.message ? err.message : String(err) };
  } finally {
    clearTimeout(timer);
  }
}

/* ============================ screen filling ============================ */

function fillAt(x, y, value) {
  clipboard.writeText(value);
  if (process.platform !== 'win32') {
    return Promise.resolve({ ok: true, copiedOnly: true });
  }
  const ps = [
    'Add-Type -AssemblyName System.Windows.Forms',
    `Add-Type -TypeDefinition 'using System;using System.Runtime.InteropServices;public class M{[DllImport("user32.dll")]public static extern bool SetCursorPos(int X,int Y);[DllImport("user32.dll")]public static extern void mouse_event(uint f,uint dx,uint dy,uint d,System.UIntPtr x);}'`,
    `[M]::SetCursorPos(${Math.round(x)},${Math.round(y)})`,
    '[M]::mouse_event(2,0,0,0,[UIntPtr]::Zero)',
    '[M]::mouse_event(4,0,0,0,[UIntPtr]::Zero)',
    'Start-Sleep -Milliseconds 250',
    '[System.Windows.Forms.SendKeys]::SendWait("^v")',
  ].join('\n');
  const tmp = path.join(app.getPath('temp'), 'jh-fill-' + Date.now() + '.ps1');
  fs.writeFileSync(tmp, ps);
  return new Promise((resolve) => {
    execFile('powershell.exe', ['-NoProfile', '-ExecutionPolicy', 'Bypass', '-File', tmp], (err) => {
      fs.unlink(tmp, () => {});
      resolve({ ok: !err, error: err ? err.message : '' });
    });
  });
}

/* ======================== local bridge (extension ⇄ app) ======================== */

let bridgeInfo = { running: false, port: BRIDGE_PORT, url: `http://127.0.0.1:${BRIDGE_PORT}`, error: '' };

/*
 * Console → browser commands.
 *
 * The console cannot drive a browser, so "Start auto-applying" here queues ONE
 * command on the bridge; the extension's service worker polls for it, runs the
 * same pipeline its popup button runs, and posts the result back. Kept in
 * memory on purpose: a command that was never picked up is stale by the time
 * the app restarts, and the store is shared with the extension.
 */
let pendingCommand = null;
let commandResult = null;
let commandSeq = 0;

function commandState() {
  return { pending: pendingCommand, result: commandResult };
}

function notifyCommand() {
  if (consoleWin && !consoleWin.isDestroyed()) consoleWin.webContents.send('console:command', commandState());
}

function queueCommand(type, payload) {
  commandSeq += 1;
  pendingCommand = {
    id: 'c' + Date.now().toString(36) + '-' + commandSeq,
    type,
    payload: payload || {},
    queuedAt: Date.now(),
  };
  commandResult = null;
  notifyCommand();
  return pendingCommand;
}

/*
 * Console → browser READ-ONLY queries (which tabs are open, what fields a page
 * has). Kept apart from the command channel above on purpose: a query must not
 * replace or cancel a pending run, and a run must not swallow a query.
 *
 * The answer comes back through /query-result, so console:query can await it and
 * time out with a plain explanation instead of a spinner.
 */
let pendingQuery = null;
let querySeq = 0;
let pendingQueryResolve = null;
const QUERY_TIMEOUT_MS = 12000;
const QUERY_TYPES = ['tabs.list', 'fields.probe'];

function queueQuery(type, payload) {
  const t = String(type || '');
  if (!QUERY_TYPES.includes(t)) {
    return Promise.resolve({ ok: false, error: `the console cannot ask the browser for "${t}"` });
  }
  if (pendingQueryResolve) {
    // A second query supersedes the first (both are read-only and instant).
    try { pendingQueryResolve({ ok: false, error: 'superseded by a newer query' }); } catch (_) {}
    pendingQueryResolve = null;
  }
  querySeq += 1;
  const query = {
    id: 'q' + Date.now().toString(36) + '-' + querySeq,
    type: t,
    payload: payload || {},
    queuedAt: Date.now(),
  };
  pendingQuery = query;
  return new Promise((resolve) => {
    const timer = setTimeout(() => {
      if (pendingQuery && pendingQuery.id === query.id) pendingQuery = null;
      pendingQueryResolve = null;
      resolve({
        ok: false,
        error: 'the browser did not answer in time — check that the extension is loaded and the browser is running',
      });
    }, QUERY_TIMEOUT_MS);
    pendingQueryResolve = (result) => {
      clearTimeout(timer);
      pendingQueryResolve = null;
      resolve(result);
    };
  });
}

function json(res, code, body, extraHeaders) {
  const headers = Object.assign({
    // The extension's calls come from a chrome-extension:// origin, so the
    // bridge must allow it. It is bound to loopback only, never the LAN.
    'Access-Control-Allow-Origin': '*',
    'Access-Control-Allow-Headers': 'Content-Type',
    'Access-Control-Allow-Methods': 'GET,POST,OPTIONS',
    'Content-Type': 'application/json',
  }, extraHeaders || {});
  res.writeHead(code, headers);
  res.end(JSON.stringify(body));
}

function readBody(req, limitBytes) {
  return new Promise((resolve) => {
    let size = 0;
    const chunks = [];
    req.on('data', (c) => {
      size += c.length;
      if (size > (limitBytes || 12 * 1024 * 1024)) {
        req.destroy();
        resolve('');
        return;
      }
      chunks.push(c);
    });
    req.on('end', () => resolve(Buffer.concat(chunks).toString('utf8')));
    req.on('error', () => resolve(''));
  });
}

function startBridge() {
  const server = http.createServer(async (req, res) => {
    if (req.method === 'OPTIONS') return json(res, 204, {});
    let pathname = '/';
    try {
      pathname = new URL(req.url, 'http://127.0.0.1').pathname;
    } catch (_) {}

    if (req.method === 'GET' && (pathname === '/health' || pathname === '/')) {
      const jobs = Array.isArray(store.jobs) ? store.jobs.length : 0;
      const apps = Array.isArray(store.tracker) ? store.tracker.length : 0;
      const lessons = Array.isArray(store.lessons) ? store.lessons.length : 0;
      const errors = Array.isArray(store.errors) ? store.errors.length : 0;
      return json(res, 200, {
        ok: true,
        app: 'jobhunter-desktop',
        version: app.getVersion(),
        storeFile: storeFile(),
        counts: { jobs, applications: apps, lessons, errors },
        time: Date.now(),
      });
    }

    if (req.method === 'GET' && pathname === '/snapshot') {
      return json(res, 200, { ok: true, snapshot: exportBundle() });
    }

    if (req.method === 'POST' && pathname === '/sync') {
      const raw = await readBody(req);
      let bundle = null;
      try {
        bundle = JSON.parse(raw);
      } catch (_) {
        return json(res, 400, { ok: false, error: 'body was not valid JSON' });
      }
      const imported = await importBundle(bundle);
      persistNow();
      if (consoleWin) consoleWin.webContents.send('store-changed', { source: 'extension' });
      return json(res, 200, { ok: true, imported, savedAt: Date.now() });
    }

    /* -------- console → extension command channel (see queueCommand) -------- */
    if (req.method === 'POST' && pathname === '/command') {
      const raw = await readBody(req);
      let body = null;
      try {
        body = JSON.parse(raw);
      } catch (_) {
        return json(res, 400, { ok: false, error: 'body was not valid JSON' });
      }
      const type = String((body && body.type) || '');
      if (type !== 'autopilot.start-run') {
        return json(res, 400, { ok: false, error: `the console only queues "autopilot.start-run" (asked for "${type}")` });
      }
      const command = queueCommand(type, (body && body.payload) || {});
      return json(res, 200, { ok: true, command });
    }

    /* Polled by the extension's service worker. Returns the same pending command
     * until a result comes back, so a poll that dies mid-run is not a lost run. */
    if (req.method === 'GET' && pathname === '/command') {
      return json(res, 200, { ok: true, command: pendingCommand });
    }

    /* -------- console → browser read-only queries (see queueQuery) -------- */
    if (req.method === 'GET' && pathname === '/query') {
      return json(res, 200, { ok: true, query: pendingQuery });
    }

    if (req.method === 'POST' && pathname === '/query-result') {
      const raw = await readBody(req);
      let body = null;
      try {
        body = JSON.parse(raw);
      } catch (_) {
        return json(res, 400, { ok: false, error: 'body was not valid JSON' });
      }
      const id = String((body && body.id) || '');
      const result = (body && body.result) || { ok: false, error: 'no result' };
      if (pendingQuery && (!id || id === pendingQuery.id)) pendingQuery = null;
      if (pendingQueryResolve) {
        try { pendingQueryResolve(result); } catch (_) { /* console closed */ }
      }
      return json(res, 200, { ok: true });
    }

    if (req.method === 'POST' && pathname === '/command-result') {
      const raw = await readBody(req);
      let body = null;
      try {
        body = JSON.parse(raw);
      } catch (_) {
        return json(res, 400, { ok: false, error: 'body was not valid JSON' });
      }
      const id = String((body && body.id) || '');
      const result = (body && body.result) || null;
      commandResult = { id, at: Date.now(), result, ok: !!(result && result.ok !== false) };
      if (pendingCommand && (!id || id === pendingCommand.id)) pendingCommand = null;
      notifyCommand();
      return json(res, 200, { ok: true });
    }

    return json(res, 404, { ok: false, error: `unknown endpoint ${pathname}` });
  });

  server.on('error', (err) => {
    bridgeInfo = {
      running: false,
      port: BRIDGE_PORT,
      url: `http://127.0.0.1:${BRIDGE_PORT}`,
      error: err && err.code === 'EADDRINUSE'
        ? `port ${BRIDGE_PORT} is already in use (another JobHunter window?)`
        : (err && err.message) || String(err),
    };
    console.error('[jobhunter] bridge failed to start:', bridgeInfo.error);
  });

  server.listen(BRIDGE_PORT, '127.0.0.1', () => {
    bridgeInfo = { running: true, port: BRIDGE_PORT, url: `http://127.0.0.1:${BRIDGE_PORT}`, error: '' };
    console.log(`[jobhunter] bridge listening on ${bridgeInfo.url}`);
  });
}

/* ================================== IPC ================================== */

function registerIpc() {
  /* ---- console ---- */
  ipcMain.handle('console:bundle', () => ({
    bundle: exportBundle(),
    bridge: bridgeInfo,
    counts: {
      jobs: (store.jobs || []).length,
      applications: (store.tracker || []).length,
      memory: (store.memory || []).length,
      lessons: (store.lessons || []).length,
      errors: (store.errors || []).length,
      runs: (store.tabRuns || []).length,
      steps: (store.runSteps || []).length,
    },
    /* The browser's own step log, newest last — what the dashboard shows live. */
    steps: (store.runSteps || []).slice(-400),
    stepsAt: (store.runSteps || []).length
      ? (store.runSteps[store.runSteps.length - 1].at || 0)
      : 0,
    boardIds: JB.BOARDS.map((b) => b.id),
    presets: { text: M.textPresets(), vision: M.visionPresets(), pair: M.pairRecommendation() },
    command: commandState(),
  }));

  ipcMain.handle('console:lessons', async () => ({ lessons: await St.getLessons(), summary: L.summarize(await St.getLessons()) }));
  ipcMain.handle('console:lessonDelete', async (e, id) => ({ lessons: await St.deleteLesson(id) }));
  ipcMain.handle('console:lessonUpdate', async (e, { id, patch }) => ({ lessons: await St.updateLesson(id, patch || {}) }));
  ipcMain.handle('console:lessonsClear', async () => { await St.clearLessons(); return { ok: true }; });

  ipcMain.handle('console:errors', async () => ({ errors: await St.getErrors() }));
  ipcMain.handle('console:errorResolve', async (e, { host, stage }) => ({ resolved: await St.resolveErrors(host, stage) }));
  ipcMain.handle('console:errorsClear', async () => { await St.clearErrors(); return { ok: true }; });

  /* The console's "Start auto-applying" button — queues the run for the browser
   * and hands back the current state so the UI can show what is happening. */
  ipcMain.handle('console:startAutoApply', (e, payload) => ({
    ok: true,
    command: queueCommand('autopilot.start-run', payload || {}),
    state: commandState(),
  }));
  ipcMain.handle('console:commandStatus', () => commandState());
  /* Read-only browser questions: "which tabs are open?", "what fields does
   * this tab have?". Never queues a run. */
  ipcMain.handle('console:query', (e, { type, payload }) => queueQuery(type, payload || {}));

  ipcMain.handle('console:jobs', async () => ({ jobs: await St.getJobs() }));
  ipcMain.handle('console:jobUpdate', async (e, { id, patch }) => ({ jobs: await St.updateJob(id, patch || {}) }));
  ipcMain.handle('console:jobDelete', async (e, id) => ({ jobs: await St.deleteJob(id) }));
  ipcMain.handle('console:jobsClear', async () => { await St.clearJobs(); return { ok: true }; });

  ipcMain.handle('console:memory', async () => ({ memory: await St.getMemory() }));
  ipcMain.handle('console:memoryDelete', async (e, id) => ({ memory: await St.deleteMemoryEntry(id) }));
  ipcMain.handle('console:memoryClear', async () => { await St.clearMemory(); return { ok: true }; });

  ipcMain.handle('console:tracker', async () => ({ tracker: await St.getTracker() }));
  ipcMain.handle('console:trackerUpdate', async (e, { id, patch }) => ({ tracker: await St.updateTrackerEntry(id, patch || {}) }));
  ipcMain.handle('console:trackerDelete', async (e, id) => ({ tracker: await St.deleteTrackerEntry(id) }));
  ipcMain.handle('console:trackerClear', async () => { await St.clearTracker(); return { ok: true }; });

  ipcMain.handle('console:runs', async () => ({ runs: await St.getTabRuns() }));
  ipcMain.handle('console:runsClear', async () => { await St.clearTabRuns(); return { ok: true }; });

  /* ---- CV / profile ---- */
  ipcMain.handle('console:profile', async () => {
    const profile = await St.getProfile();
    const basics = profile.basics || {};
    const filled = Object.keys(basics).filter((k) => String(basics[k] || '').trim()).length;
    return {
      profile,
      stats: {
        filledBasics: filled,
        experiences: (profile.experiences || []).length,
        educations: (profile.educations || []).length,
        resumeChars: String(profile.resumeText || '').length,
        hasResumeFile: !!(profile.resumeFile && (profile.resumeFile.assetPath || profile.resumeFile.base64)),
      },
      // Which profile keys the fill engine can answer from, for the UI to show.
      profileKeys: S.PROFILE_FIELDS ? Object.keys(S.PROFILE_FIELDS) : [],
    };
  });
  ipcMain.handle('console:profileSave', async (e, profile) => {
    if (!profile) return { ok: false, error: 'nothing to save' };
    await St.setProfile(profile);
    return { ok: true };
  });
  /* Import/export the CV on its own, so a CV can move between machines (or
   * between the browser and this console) without dragging job history along. */
  ipcMain.handle('console:profileExport', async () => ({
    json: JSON.stringify({ kind: 'jobhunter-profile', version: 1, exportedAt: Date.now(), profile: await St.getProfile() }, null, 2),
  }));
  ipcMain.handle('console:profileImport', async (e, payload) => {
    const incoming = (payload && payload.profile) || payload;
    if (!incoming || typeof incoming !== 'object') return { ok: false, error: 'not a CV file' };
    const current = await St.getProfile();
    // Field-level merge: a CV file missing a section must not blank that section.
    const merged = {
      ...current,
      ...incoming,
      basics: Object.assign({}, current.basics || {}, incoming.basics || {}),
      experiences: Array.isArray(incoming.experiences) && incoming.experiences.length ? incoming.experiences : current.experiences,
      educations: Array.isArray(incoming.educations) && incoming.educations.length ? incoming.educations : current.educations,
      resumeText: incoming.resumeText || current.resumeText,
    };
    await St.setProfile(merged);
    return { ok: true, filledBasics: Object.keys(merged.basics || {}).filter((k) => String(merged.basics[k] || '').trim()).length };
  });

  /* PDF/TXT/MD CV: extract the text for the AI, attach the real file for
   * upload inputs, and fill contact basics only where they are empty. */
  ipcMain.handle('console:profileImportFile', async (e, file) => {
    const current = await St.getProfile();
    const result = await importResume(current, file);
    if (!result.ok) return { ok: false, error: result.error };
    await St.setProfile(result.profile);
    return {
      ok: true,
      chars: result.text.length,
      pages: result.pages,
      filled: result.filled,
      warnings: result.warnings,
      meta: result.meta,
    };
  });

  ipcMain.handle('console:settings', async () => ({ settings: await St.getSettings() }));
  ipcMain.handle('console:settingsSave', async (e, patch) => {
    const s = await St.getSettings();
    const merged = Object.assign({}, s, patch || {});
    await St.setSettings(merged);
    return { settings: merged };
  });

  /* Reflection from the desktop: same prompt + same lesson store as the browser. */
  ipcMain.handle('console:reflect', async (e, failure) => {
    const settings = await St.getSettings();
    const caller = (messages, meta) => llmComplete(settings.llm, messages, (meta && meta.role) || 'reflection');
    const res = await L.reflect(failure || {}, caller);
    if (res.ok) await L.saveReflection((failure && failure.host) || '', res, '');
    return res;
  });

  ipcMain.handle('console:testLlm', async (e, llm) => {
    const settings = await St.getSettings();
    return llmTest(llm || settings.llm);
  });

  ipcMain.handle('console:export', () => ({ json: JSON.stringify(exportBundle(), null, 2) }));
  ipcMain.handle('console:import', async (e, bundle) => ({ imported: await importBundle(bundle) }));
  ipcMain.handle('console:wipe', () => {
    store = {};
    persistNow();
    return { ok: true };
  });
  ipcMain.handle('console:bridge', () => bridgeInfo);
  ipcMain.handle('console:openScreenFill', () => {
    openOcrWindow();
    return { ok: true };
  });

  /* ---- screen-fill (OCR) window ---- */
  ipcMain.handle('capture-sources', async () => {
    const sources = await desktopCapturer.getSources({ types: ['screen'] });
    return sources.map((s) => ({ id: s.id, name: s.name }));
  });
  ipcMain.handle('screen-size', () => {
    const d = screen.getPrimaryDisplay();
    return { width: d.size.width, height: d.size.height, scaleFactor: d.scaleFactor };
  });
  ipcMain.handle('data-get', async () => ({
    profile: await St.getProfile(),
    memory: await St.getMemory(),
    settings: await St.getSettings(),
  }));
  ipcMain.handle('data-import', async (e, data) => {
    if (data && data.profile) await St.setProfile(data.profile);
    if (data && Array.isArray(data.memory)) await St.set({ memory: data.memory });
    if (data && data.settings) await St.setSettings(data.settings);
    return { ok: true };
  });
  ipcMain.handle('data-save-settings', async (e, settings) => {
    await St.setSettings(settings);
    return { ok: true };
  });
  ipcMain.handle('classify-batch', async (e, lines) => {
    const profile = await St.getProfile();
    const memory = await St.getMemory();
    return (lines || []).map((line) => {
      const res = S.classifyLabel(line.text, '', memory);
      let value = '';
      if (res.kind === 'profile') value = (profile.basics || {})[res.profileKey] || '';
      else if (res.kind === 'memory') {
        const m = memory.find((x) => x.id === res.memoryId);
        if (m) value = m.value;
      } else if (res.kind === 'resume') {
        // A file input cannot be filled with text. Show the imported CV text so
        // it can be copied into a "paste your resume" box; the renderer offers
        // Copy (not Fill) for these rows.
        value = String(profile.resumeText || '');
      }
      return Object.assign({}, line, {
        kind: res.kind,
        profileKey: res.profileKey || null,
        fileUpload: res.kind === 'resume',
        value,
      });
    });
  });
  ipcMain.handle('llm-complete', async (e, payload) => {
    const settings = await St.getSettings();
    const profile = await St.getProfile();
    const memory = await St.getMemory();
    const question = (payload && payload.question) || '';
    const best = S.bestMemoryFor(question, memory);
    const similar = best ? [{ value: best.value }] : [];
    const messages = P.buildQuestionMessages(question, profile, similar);
    const r = await llmComplete(settings.llm, messages, 'question');
    if (r.ok && !P.isNeedsInput(r.content)) {
      await St.saveMemoryEntry({ labelKey: question, label: question, value: r.content, source: 'desktop' });
    }
    return r;
  });
  ipcMain.handle('llm-test', async (e, llm) => {
    const settings = await St.getSettings();
    const r = await llmTest(llm || settings.llm);
    return r.ok ? { ok: true, models: (r.models || []).map((m) => m.id) } : r;
  });
  ipcMain.handle('fill-field', async (e, { x, y, value, label }) => {
    const res = await fillAt(x, y, value);
    if (res.ok && label) {
      await St.saveMemoryEntry({ labelKey: S.normalizeText(label), label, value, source: 'desktop' });
    }
    return res;
  });
}

/* ================================ windows ================================ */

function openConsole() {
  consoleWin = new BrowserWindow({
    width: 1280,
    height: 860,
    title: 'JobHunter Console',
    backgroundColor: '#0f172a',
    webPreferences: {
      preload: path.join(__dirname, 'preload.js'),
      contextIsolation: true,
      nodeIntegration: false,
    },
  });
  consoleWin.loadFile(path.join(__dirname, 'renderer', 'index.html'));
  consoleWin.on('closed', () => (consoleWin = null));
}

function openOcrWindow() {
  if (ocrWin) {
    ocrWin.focus();
    return;
  }
  ocrWin = new BrowserWindow({
    width: 1120,
    height: 780,
    title: 'JobHunter Screen Fill (OCR)',
    webPreferences: {
      preload: path.join(__dirname, 'preload.js'),
      contextIsolation: true,
      nodeIntegration: false,
    },
  });
  ocrWin.loadFile(path.join(__dirname, 'renderer', 'ocr.html'));
  ocrWin.on('closed', () => (ocrWin = null));
}

/* External links open in the real browser, never inside the app. */
app.on('web-contents-created', (e, contents) => {
  contents.setWindowOpenHandler(({ url }) => {
    if (/^https?:/i.test(url)) shell.openExternal(url);
    return { action: 'deny' };
  });
});

app.whenReady().then(async () => {
  loadStore();
  /* Make sure the store always holds a complete settings object: the snapshot
   * served to the extension is only as trustworthy as what is on disk here. */
  if (!store.settings) {
    store.settings = await St.getSettings();
    persistNow();
  }
  registerIpc();
  startBridge();
  openConsole();

  app.on('activate', () => {
    if (BrowserWindow.getAllWindows().length === 0) openConsole();
  });
});

app.on('window-all-closed', () => {
  persistNow();
  if (process.platform !== 'darwin') app.quit();
});

app.on('before-quit', persistNow);

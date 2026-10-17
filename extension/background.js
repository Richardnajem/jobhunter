/*
 * Background service worker (MV3).
 * - Proxies LLM calls from content scripts (avoids page CORS entirely)
 * - Tests the LLM connection / lists models
 * - Shows a badge with the number of fillable fields on the active tab
 * - Opens the options page on request
 */
'use strict';

importScripts(
  'lib/api.js',
  'lib/storage.js',
  'lib/jaflog.js',
  'lib/image.js',
  'lib/devreload.js',
  'lib/models.js',
  'lib/jobboards.js',
  'lib/learning.js',
  'lib/credentials.js'
);

const LLM_TIMEOUT_MS = 120000;

/* storage.js is imported above, so its global is ready here. NOTE: this line
 * was missing in the original worker — every `St.*` call (tracker writes, the
 * all-tabs scan, every data-passthrough handler) threw a ReferenceError that
 * the callers swallowed. */
const St = globalThis.StorageLib;

/* Credential vault (lib/credentials.js, imported above). Secrets are handled
 * only in this trusted context — see the vault.* handlers below. */
const Creds = globalThis.CredentialsLib;

/* Local JobHunter desktop console. Optional: when it isn't running every sync
 * call fails softly and the extension keeps working standalone. */
const BRIDGE_URL = 'http://127.0.0.1:8787';

/* Content scripts injected on demand into tabs that predate the install.
 * Taken from the manifest so it can never drift from what the browser really
 * loads (this copy was already missing content/devreload.js). */
const CONTENT_FILES = globalThis.jafContentScriptFiles();

/**
 * Cap image payload size for vision requests. captureVisibleTab screenshots
 * are already shrunk at capture time, but models/gateways choke on anything
 * much larger, so enforce a hard cap here as a second line of defense.
 * Returns { messages } with oversized image parts replaced by a downscaled
 * re-encode (or dropped when even that fails).
 */
async function clampVisionImageSizes(messages) {
  if (!Array.isArray(messages)) return messages;
  let changed = false;
  const out = [];
  for (const m of messages) {
    if (!m || !Array.isArray(m.content)) { out.push(m); continue; }
    const parts = [];
    let msgChanged = false;
    for (const part of m.content) {
      const url = part && part.type === 'image_url' && part.image_url && part.image_url.url;
      if (!url || String(url).length <= VISION_MAX_BASE64_CHARS) { parts.push(part); continue; }
      const shrunk = await ImageLib.shrinkDataUrl(String(url), {
        maxWidth: VISION_MAX_WIDTH,
        maxHeight: VISION_MAX_HEIGHT,
        quality: VISION_JPEG_QUALITY,
      });
      if (shrunk.ok && shrunk.dataUrl.length <= String(url).length) {
        parts.push({ type: 'image_url', image_url: { url: shrunk.dataUrl } });
      } else {
        // Still too big (or re-encode failed) — drop the image rather than
        // fail the whole request. The text context still lets the model help.
        parts.push({ type: 'text', text: '[screenshot omitted — too large]' });
      }
      msgChanged = true;
      changed = true;
    }
    out.push(msgChanged ? Object.assign({}, m, { content: parts }) : m);
  }
  return changed ? out : messages;
}

function cleanEndpoint(endpoint) {
  return String(endpoint || '').trim().replace(/\/+$/, '');
}

/* Screenshot settings for the vision pipeline. captureVisibleTab returns a
 * full-resolution bitmap; vision models only need ~1280px wide to read form
 * labels, and JPEG ~0.7 is visually lossless for UI screenshots. Shrinking
 * here cuts the upload (and token cost) by ~4-10x on hi-dpi displays. */
const SCREENSHOT_FORMAT = 'jpeg';
const SCREENSHOT_QUALITY = 80;
const VISION_MAX_WIDTH = 1280;
const VISION_MAX_HEIGHT = 1600;
const VISION_JPEG_QUALITY = 0.72;
const VISION_MAX_BASE64_CHARS = 1_600_000; // ~1.2 MB image hard cap

async function captureScreenshot(opts) {
  try {
    const o = opts || {};
    const options = { format: SCREENSHOT_FORMAT, quality: SCREENSHOT_QUALITY };
    if (typeof chrome !== 'undefined' && chrome.tabs && chrome.tabs.captureVisibleTab) {
      return await new Promise((resolve) => {
        try {
          chrome.tabs.captureVisibleTab(undefined, options, async (dataUrl) => {
            if (chrome.runtime.lastError || !dataUrl) {
              resolve({ ok: false, error: (chrome.runtime.lastError && chrome.runtime.lastError.message) || 'Failed to capture screenshot' });
              return;
            }
            let out = dataUrl;
            if (!o.raw) {
              const shrunk = await ImageLib.shrinkDataUrl(dataUrl, {
                maxWidth: VISION_MAX_WIDTH,
                maxHeight: VISION_MAX_HEIGHT,
                quality: VISION_JPEG_QUALITY,
              });
              if (shrunk.ok) out = shrunk.dataUrl;
              // If shrinking failed, fall through with the original — better
              // to send a big image than none.
            }
            resolve({ ok: true, dataUrl: out });
          });
        } catch (e) {
          resolve({ ok: false, error: e && e.message ? e.message : String(e) });
        }
      });
    }
    return { ok: false, error: 'captureVisibleTab not supported in this environment' };
  } catch (err) {
    return { ok: false, error: err && err.message ? err.message : String(err) };
  }
}

async function llmComplete(payload) {
  const s = (payload && payload.settings) || {};
  const endpoint = cleanEndpoint(s.endpoint);
  let messages = (payload && payload.messages) || [];
  if (!endpoint) return { ok: false, error: 'No LLM endpoint configured' };
  if (!messages.length) return { ok: false, error: 'Empty prompt' };

  const timeoutMs = (payload && payload.timeoutMs) || s.timeoutMs || LLM_TIMEOUT_MS;
  messages = await clampVisionImageSizes(messages);

  /*
   * Role routing. A Hermes text model cannot read screenshots, so sending it
   * an image would fail confusingly. When the request carries an image (or
   * explicitly asks for the vision role) the vision model is resolved here and
   * a readable reason is returned when none is configured.
   */
  const role = (payload && payload.role) || '';
  const carriesImage = messages.some(
    (m) => Array.isArray(m.content) && m.content.some((p) => p && p.type === 'image_url')
  );
  const wantsVision = carriesImage || role === 'vision';
  let modelOverride = '';
  if (wantsVision) {
    const resolved = globalThis.ModelLib && ModelLib.resolveVisionModel
      ? ModelLib.resolveVisionModel(s)
      : { ok: false, reason: 'model registry unavailable' };
    if (!resolved.ok) return { ok: false, error: `Vision model unavailable — ${resolved.reason}` };
    modelOverride = resolved.model;
  }
  const sampling = globalThis.ModelLib && ModelLib.samplingFor && (role === 'reflection' || wantsVision)
    ? ModelLib.samplingFor(role === 'reflection' ? 'reflection' : 'vision')
    : null;
  const temperature = sampling ? sampling.temperature : (s.temperature ?? 0.4);
  const maxTokens = sampling ? sampling.maxTokens : (s.maxTokens || 800);
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  try {
    let res;
    if (s.provider === 'ollama') {
      // Convert multimodal OpenAI array format to Ollama images format
      const ollamaMessages = messages.map((m) => {
        if (Array.isArray(m.content)) {
          let text = '';
          const images = [];
          for (const part of m.content) {
            if (part.type === 'text') text += (text ? '\n' : '') + part.text;
            else if (part.type === 'image_url' && part.image_url && part.image_url.url) {
              const b64 = String(part.image_url.url).replace(/^data:image\/[a-zA-Z]+;base64,/, '');
              if (b64) images.push(b64);
            }
          }
          const msgObj = { role: m.role, content: text };
          if (images.length) msgObj.images = images;
          return msgObj;
        }
        return m;
      });

      res = await fetch(endpoint + '/api/chat', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        signal: controller.signal,
        body: JSON.stringify({
          model: modelOverride || s.model || 'llama3.2',
          messages: ollamaMessages,
          stream: false,
          options: { temperature, num_predict: maxTokens },
        }),
      });
    } else {
      // OpenAI-compatible path: LM Studio, OpenRouter, Together, etc.
      // Normalize: strip any trailing /v1 (or /v1/) so we can re-add exactly one.
      const base = String(endpoint || '')
        .replace(/\/v1\/?$/, '')
        .replace(/\/+$/, '');
      const url = base + '/v1/chat/completions';
      const headers = { 'Content-Type': 'application/json' };
      if (s.apiKey) headers.Authorization = 'Bearer ' + s.apiKey;
      // OpenRouter requires these headers to identify the calling application.
      if (s.provider === 'openrouter') {
        headers['HTTP-Referer'] = 'https://jobhunter.local';
        headers['X-Title'] = 'JobHunter';
      }
      const body = {
        model: modelOverride || s.model || 'local-model',
        messages,
        temperature,
        max_tokens: maxTokens,
        stream: false,
      };
      res = await fetch(url, {
        method: 'POST',
        headers,
        signal: controller.signal,
        body: JSON.stringify(body),
      });
      // Some OpenAI-compatible backends (newer OpenAI models, certain
      // gateways) reject `max_tokens` with HTTP 400 and require
      // `max_completion_tokens`. Retry once with the new parameter.
      if (res.status === 400) {
        const errText = await res.text().catch(() => '');
        if (/max_tokens|max.?completion.?tokens/i.test(errText)) {
          delete body.max_tokens;
          body.max_completion_tokens = maxTokens;
          res = await fetch(url, {
            method: 'POST',
            headers,
            signal: controller.signal,
            body: JSON.stringify(body),
          });
        } else {
          res = { ok: false, status: 400, text: async () => errText };
        }
      }
    }

    if (!res.ok) {
      const body = await res.text().catch(() => '');
      return { ok: false, error: `LLM returned HTTP ${res.status}: ${body.slice(0, 200)}` };
    }
    const data = await res.json();
    const content =
      (data.message && data.message.content) ||
      (data.choices && data.choices[0] && data.choices[0].message && data.choices[0].message.content) ||
      '';
    if (!content) return { ok: false, error: 'Empty response from the model' };
    return { ok: true, content: String(content).trim() };
  } catch (err) {
    if (err && err.name === 'AbortError') {
      return { ok: false, error: 'Timed out — the model took too long to answer' };
    }
    const msg = err && err.message ? err.message : String(err);
    return {
      ok: false,
      error: `Can't reach the LLM at ${endpoint}. Is the server running? (${msg})`,
    };
  } finally {
    clearTimeout(timer);
  }
}

async function llmTest(payload) {
  const s = (payload && payload.settings) || {};
  const endpoint = cleanEndpoint(s.endpoint);
  if (!endpoint) return { ok: false, error: 'No LLM endpoint configured' };
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), 20000);
  try {
    let models = [];
    if (s.provider === 'ollama') {
      const r = await fetch(endpoint + '/api/tags', { signal: controller.signal });
      if (!r.ok) return { ok: false, error: `HTTP ${r.status} — is Ollama running?` };
      const d = await r.json();
      models = (d.models || []).map((m) => ({
        id: m.name,
        name: m.name,
        vision: ModelLib.visionCapable(m.name),
        preset: (ModelLib.byId(m.name) || {}).id || null,
      }));
    } else {
      // OpenAI-compatible path: LM Studio, OpenRouter, Together, etc.
      const base = String(endpoint || '')
        .replace(/\/v1\/?$/, '')
        .replace(/\/+$/, '');
      const url = base + '/v1/models';
      const headers = {};
      if (s.apiKey) headers.Authorization = 'Bearer ' + s.apiKey;
      if (s.provider === 'openrouter') {
        headers['HTTP-Referer'] = 'https://jobhunter.local';
        headers['X-Title'] = 'JobHunter';
      }
      const r = await fetch(url, { headers, signal: controller.signal });
      if (!r.ok) return { ok: false, error: `HTTP ${r.status} — is the server running?` };
      const d = await r.json();
      models = (d.data || []).map((m) => ({
        id: m.id,
        name: m.name || m.id,
        description: m.description || '',
        context_length: m.context_length || null,
        pricing: m.pricing || null,
        // Surfaced in Settings → Models so the vision picker can mark which
        // downloaded models can actually read a screenshot.
        vision: ModelLib.visionCapable(m.id),
        preset: (ModelLib.byId(m.id) || {}).id || null,
      }));
    }
    return { ok: true, models };
  } catch (err) {
    return { ok: false, error: err && err.message ? err.message : String(err) };
  } finally {
    clearTimeout(timer);
  }
}

/* ============================ multi-tab driving ============================ */
/*
 * "Read all tabs": enumerate every web tab, ask each one what it can see, and
 * remember the job postings found. "Run all": feed the job-ish tabs to the
 * autopilot one at a time (sequential on purpose — parallel application runs
 * are how you get flagged, and they make the progress log unreadable).
 */

const SYSTEM_URL_RE = /^(chrome|edge|opera|brave|vivaldi|about|devtools|view-source|moz-extension|chrome-extension|edge-extension|opera-extension|data|file):/i;

/* Live breadcrumb per tab (service-worker lifetime only — the durable record is
 * the tabRuns store) so the popup can show "where is it right now". */
const lastProgress = new Map();

function isSystemUrl(url) {
  return !url || SYSTEM_URL_RE.test(url);
}

/*
 * Inject the content bundle into a tab that was open before install/reload.
 *
 * Returns { ok, error } rather than a bare boolean. Every failure path here used
 * to be swallowed by a bare `catch (_) {}`, so a run that could not be injected
 * reported only "reload the tab and try again" — with the real Chrome error
 * (restricted page, discarded tab, missing host permission) thrown away. That
 * generic message is why a queue that failed on *every* tab gave no clue which
 * of those it was.
 */
async function ensureContentInTab(tabId) {
  try {
    const pong = await extApi.tabs.sendMessage(tabId, { type: 'ping' });
    if (pong && pong.ok) return { ok: true, error: '' };
  } catch (_) {
    /* No receiver yet is the normal pre-injection state, not a failure. */
  }

  let lastError = '';
  const attempt = async (label, fn) => {
    try {
      await fn();
    } catch (e) {
      const msg = (e && e.message) ? String(e.message) : String(e || 'unknown error');
      if (msg) lastError = `${label}: ${msg}`;
    }
  };

  await attempt('reset guard', () => extApi.scripting.executeScript({
    target: { tabId, allFrames: true },
    func: () => { window.__jafLoaded = false; },
  }));
  await attempt('inject', () => extApi.scripting.executeScript({ target: { tabId }, files: CONTENT_FILES }));
  await attempt('inject (all frames)', () => extApi.scripting.executeScript({ target: { tabId, allFrames: true }, files: CONTENT_FILES }));

  try {
    const pong = await extApi.tabs.sendMessage(tabId, { type: 'ping' });
    if (pong && pong.ok) return { ok: true, error: '' };
    return {
      ok: false,
      error: `the page did not answer after injection${lastError ? ` (${lastError})` : ''}`,
    };
  } catch (e) {
    const msg = (e && e.message) ? String(e.message) : String(e || 'unknown error');
    return {
      ok: false,
      error: `the page could not be reached after injection${lastError ? ` — ${lastError}` : ''}; last ping error: ${msg}`,
    };
  }
}

/* Is this tab a candidate for scanning/applying, and why not if it isn't. */
function tabEligibility(tab, settings) {
  const url = (tab && tab.url) || '';
  const board = url && !isSystemUrl(url) ? JobBoards.boardFor(url) : JobBoards.GENERIC;
  if (isSystemUrl(url)) return { ok: false, reason: 'browser/system page — extensions cannot run there', board: board.id };
  const host = JobBoards.normalizeHost(url);
  const blocked = (settings.blockedSites || []).some((b) => {
    const blk = String(b).trim().toLowerCase();
    return blk && (host === blk || host.endsWith('.' + blk) || host.includes(blk));
  });
  if (blocked) return { ok: false, reason: `${host} is on the block list — allow it again from the popup to run here`, board: board.id };
  const allowed = JobBoards.applyAllowed(settings.autopilot || {}, board.id);
  if (!allowed.ok) return { ok: false, reason: allowed.reason, board: board.id };
  const jobish = JobBoards.isJobBoard(url) || JobBoards.isJobListing(url) || JobBoards.isApplicationUrl(url);
  if (!jobish) {
    return {
      ok: false,
      board: board.id,
      reason: `not recognized as a job page (${host || 'this site'}) — open the application form and use "Run on this tab", or add the site to the allow list in Settings → Autopilot`,
    };
  }
  return { ok: true, reason: '', board: board.id };
}

async function webTabs(onlyActiveWindow) {
  const query = onlyActiveWindow ? { currentWindow: true } : {};
  const tabs = await extApi.tabs.query(query);
  return tabs.filter((t) => t && t.id != null && !isSystemUrl(t.url));
}

/*
 * Scan every tab: fill counts + job metadata. Returns one record per tab and
 * the number of job records saved. `opts.onlyJobPages` narrows it to job tabs
 * (the popup's "rescan job tabs" button), while the default reads everything
 * so the user can see what each tab is.
 */
async function scanAllTabs(opts) {
  const o = opts || {};
  const settings = await St.getSettings();
  const tabs = await webTabs(false);
  const out = [];
  let savedJobs = 0;

  for (const tab of tabs) {
    const url = tab.url || '';
    const board = JobBoards.boardFor(url);
    const eligibility = tabEligibility(tab, settings);
    const record = {
      tabId: tab.id,
      windowId: tab.windowId,
      active: !!tab.active,
      title: String(tab.title || '').slice(0, 300),
      url,
      host: JobBoards.normalizeHost(url),
      board: board.id,
      boardName: board.name,
      jobPage: eligibility.ok,
      reason: eligibility.reason,
      counts: null,
      job: null,
      error: '',
    };
    if (o.onlyJobPages && !eligibility.ok) { out.push(record); continue; }

    const injection = await ensureContentInTab(tab.id);
    if (!injection.ok) {
      record.error = `content script could not be injected — ${injection.error}`;
      out.push(record);
      continue;
    }
    try {
      record.counts = await extApi.tabs.sendMessage(tab.id, { type: 'scan' });
    } catch (e) {
      record.error = e && e.message ? e.message : String(e);
    }
    if (JobBoards.isJobBoard(url) || JobBoards.isApplicationUrl(url)) {
      try {
        const res = await extApi.tabs.sendMessage(tab.id, { type: 'capture-job' });
        if (res && res.ok && res.job) {
          record.job = res.job;
          if (res.job.title) {
            await St.saveJob(res.job);
            savedJobs++;
          }
        }
      } catch (_) {}
    }
    out.push(record);
  }
  return { ok: true, tabs: out, jobsSaved: savedJobs, scannedAt: Date.now() };
}

/*
 * Run the autopilot over job tabs, sequentially. Progress is broadcast so the
 * popup (or the desktop console) can show a live queue.
 */
/* File a structured error so the reason a tab didn't run is visible in the
 * Errors tab instead of dying inside a response object nobody renders. */
async function fileQueueError(url, message, detail) {
  try {
    await St.recordError({
      level: 'error',
      stage: 'queue',
      host: JobBoards.normalizeHost(url),
      url,
      message: String(message || 'Autopilot could not run on this tab').slice(0, 500),
      detail: detail || '',
    });
  } catch (_) {}
}

async function runAutopilotOnTabs(opts) {
  const o = opts || {};
  const settings = await St.getSettings();
  const ap = settings.autopilot || {};

  /*
   * A click on "Run on job tabs" *is* the opt-in. Refusing the whole queue with
   * "Autopilot is off" made every tab look broken, so a user-initiated run turns
   * the switch on for the session (and says that it did). Programmatic callers
   * still have to pass force, and blocked/allow-listed sites are unaffected.
   */
  const userInitiated = o.userInitiated !== false;
  let autoEnabled = false;
  if (!ap.enabled && !o.force && userInitiated) {
    ap.enabled = true;
    settings.autopilot = Object.assign({}, settings.autopilot, { enabled: true });
    await St.setSettings(settings);
    autoEnabled = true;
  }
  if (!ap.enabled && !o.force) {
    const message = 'Autopilot is off — enable it in Settings → Autopilot';
    await fileQueueError('', message, 'run-all was called without userInitiated or force');
    return { ok: false, error: message, ran: 0, results: [], skipped: [] };
  }

  /* Classify every tab so the response can explain each one: ran, or skipped
   * for a named reason. Nothing is silently dropped. */
  const all = await webTabs(false);
  const wanted = Array.isArray(o.tabIds) && o.tabIds.length ? new Set(o.tabIds.map(Number)) : null;
  const skipped = [];
  const eligible = [];
  for (const tab of all) {
    const eligibility = tabEligibility(tab, settings);
    const reason = eligibility.ok ? '' : eligibility.reason;
    const record = {
      tabId: tab.id,
      url: tab.url || '',
      title: String(tab.title || '').slice(0, 300),
      host: JobBoards.normalizeHost(tab.url),
      board: eligibility.board,
      reason,
    };
    if (eligibility.ok) eligible.push({ tab, board: eligibility.board });
    else skipped.push(record);
  }

  const selectable = wanted ? eligible.filter((e) => wanted.has(e.tab.id)) : eligible;
  if (wanted) {
    // A tab the caller asked for that isn't eligible still gets an answer.
    for (const id of wanted) {
      if (!selectable.some((e) => e.tab.id === id) && !skipped.some((s) => s.tabId === id)) {
        skipped.push({ tabId: id, url: '', title: '', host: '', board: 'generic', reason: 'tab is gone or is a browser system page' });
      }
    }
  }

  const cap = Math.max(1, Number(o.maxTabs || ap.maxTabsPerRun || 10));
  const overflow = selectable.slice(cap).map((e) => ({
    tabId: e.tab.id, url: e.tab.url || '', title: String(e.tab.title || '').slice(0, 300),
    host: JobBoards.normalizeHost(e.tab.url), board: e.board,
    reason: `over the per-run cap of ${cap} tabs (Settings → Autopilot)`,
  }));
  skipped.push(...overflow);

  const queue = selectable.slice(0, cap).map((e) => e.tab);
  const results = [];
  /* Only the "this really is a job page" refusals are worth an error entry;
   * filing one per unrelated tab would drown the Errors tab. */
  for (const s of skipped) {
    if (/block list|allow list/.test(s.reason)) await fileQueueError(s.url, s.reason, 'tab skipped by the run-all queue');
  }

  for (let i = 0; i < queue.length; i++) {
    const tab = queue[i];
    const eligibility = tabEligibility(tab, settings);
    broadcast({
      type: 'autopilot-queue',
      payload: { index: i + 1, total: queue.length, tabId: tab.id, title: tab.title, url: tab.url },
    });
    const injection = await ensureContentInTab(tab.id);
    if (!injection.ok) {
      /* Name the real Chrome error — "could not inject" alone is unactionable. */
      const message = `the extension could not inject into that tab — ${injection.error}`;
      results.push({
        tabId: tab.id, url: tab.url, title: tab.title, board: eligibility.board,
        host: JobBoards.normalizeHost(tab.url), ok: false, phase: 'inject', error: message, reason: message,
      });
      await fileQueueError(tab.url, message, `ensureContentInTab failed\n${injection.error}`);
      await St.appendTabRun({
        tabId: tab.id, url: tab.url, host: recordHost(tab.url), board: eligibility.board,
        mode: o.mode || ap.mode, ok: false, phase: 'refused', error: message, stopReason: message,
      });
      continue;
    }
    let res;
    try {
      res = await extApi.tabs.sendMessage(tab.id, {
        type: 'autopilot-start',
        payload: { mode: o.mode, force: !!o.force, settings: ap },
      });
    } catch (e) {
      res = { ok: false, error: `the page never answered the autopilot message (${e && e.message ? e.message : String(e)})` };
    }
    const record = Object.assign(
      { tabId: tab.id, url: tab.url, board: eligibility.board, title: String(tab.title || '').slice(0, 300) },
      res || {}
    );
    record.reason = record.ok === false ? (record.error || 'autopilot refused to run') : '';
    results.push(record);

    /* A tab that refused or failed is always explained: the page's own
     * stopReason when it has one, otherwise the error it returned. */
    if (record.ok === false) {
      await fileQueueError(record.url || tab.url, record.reason,
        `stage=${record.phase || 'preflight'}\nrun-all queue could not drive this tab`);
    }

    await St.appendTabRun({
      tabId: tab.id,
      url: record.url,
      host: recordHost(tab.url),
      board: record.board,
      mode: record.mode || o.mode || ap.mode,
      ok: !!record.ok,
      phase: record.phase || '',
      filled: record.filled || 0,
      aiAnswered: record.aiAnswered || 0,
      steps: (record.steps || []).slice(-30),
      awaitingUser: !!record.awaitingUser,
      error: record.ok === false ? record.reason : '',
      stopReason: record.stopReason || record.reason || '',
    });
    broadcast({ type: 'autopilot-run-progress', payload: record });
  }
  const summary = {
    ok: true,
    ran: results.length,
    considered: queue.length,
    skipped: skipped.map((s) => ({ tabId: s.tabId, url: s.url, title: s.title, host: s.host, board: s.board, reason: s.reason })),
    failed: results.filter((r) => r.ok === false).length,
    awaitingUser: results.filter((r) => r.awaitingUser).length,
    autoEnabled,
    results,
    settings: { mode: ap.mode },
  };

  /*
   * "Ran on 0 tab(s)" with no explanation is the most confusing outcome there
   * is, and it is exactly what a run looks like when none of the open tabs is
   * recognised as a job page. File one aggregate error naming the breakdown, so
   * the reason survives the popup closing and shows up in the Errors tab.
   */
  if (!summary.ran) {
    const counts = new Map();
    for (const s of skipped) counts.set(s.reason || 'unknown reason', (counts.get(s.reason || 'unknown reason') || 0) + 1);
    const breakdown = Array.from(counts.entries())
      .sort((a, b) => b[1] - a[1])
      .map(([reason, n]) => `${n}× ${reason}`)
      .join('; ');
    summary.skippedReasons = breakdown;
    summary.reason = skipped.length
      ? `no runnable job tab among ${skipped.length} open tab(s)${breakdown ? ` — ${breakdown}` : ''}`
      : 'no open web tabs to run on';
    await fileQueueError('', summary.reason, breakdown ? `tabs skipped:\n${breakdown}` : 'no web tabs were found');
  }

  broadcast({ type: 'autopilot-run-finished', payload: summary });
  return summary;
}

function recordHost(url) {
  return JobBoards.normalizeHost(url);
}

/* Send a message to any open extension UI. Nobody listening → harmless error,
 * which is why this never throws. */
function broadcast(message) {
  try {
    Promise.resolve(extApi.runtime.sendMessage(message)).catch(() => {});
  } catch (_) {}
}

/* ============================ desktop bridge ============================ */
/*
 * The optional Electron console listens on 127.0.0.1:8787 and acts as the
 * shared data hub (jobs/applications/memory/lessons/errors). Every call fails
 * soft, so the extension is fully usable with the console closed.
 */
async function bridgeFetch(method, path, body) {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), 5000);
  try {
    const res = await fetch(BRIDGE_URL + path, {
      method,
      headers: body ? { 'Content-Type': 'application/json' } : undefined,
      body: body ? JSON.stringify(body) : undefined,
      signal: controller.signal,
    });
    if (!res.ok) return { ok: false, error: `bridge returned HTTP ${res.status}` };
    const data = await res.json().catch(() => ({}));
    return { ok: true, data };
  } catch (err) {
    return {
      ok: false,
      error: `JobHunter desktop console not reachable at ${BRIDGE_URL} (${err && err.name === 'AbortError' ? 'timed out' : (err && err.message) || err})`,
    };
  } finally {
    clearTimeout(timer);
  }
}

extApi.runtime.onMessage.addListener((msg, sender, sendResponse) => {
  switch (msg && msg.type) {
    case 'llm.complete':
      llmComplete(msg.payload).then(sendResponse);
      return true; // async
    case 'llm.test':
      llmTest(msg.payload).then(sendResponse);
      return true; // async
    case 'capture-tab-screenshot':
      captureScreenshot().then(sendResponse);
      return true; // async
    case 'open-options':
      extApi.runtime.openOptionsPage().catch(() => {});
      return false;
    case 'track-application':
      St.addTrackerEntry(msg.payload || {}).catch(() => {});
      return false;
    /* -------------------- all-tabs scan & autopilot -------------------- */
    case 'tabs.scan-all':
      scanAllTabs(msg.payload).then(sendResponse).catch((e) => sendResponse({ ok: false, error: String(e) }));
      return true;
    case 'autopilot.run-all':
      runAutopilotOnTabs(msg.payload).then(sendResponse).catch((e) => sendResponse({ ok: false, error: String(e) }));
      return true;
    case 'autopilot.start': {
      const tabId = (msg.payload && msg.payload.tabId) || (sender.tab && sender.tab.id);
      if (tabId == null) { sendResponse({ ok: false, error: 'no tab to run' }); return false; }
      (async () => {
        let tab = null;
        try { tab = await extApi.tabs.get(tabId); } catch (_) { /* tab closed mid-click */ }
        const url = (tab && tab.url) || '';
        const host = JobBoards.normalizeHost(url);
        const title = String((tab && tab.title) || '').slice(0, 300);

        const injection = await ensureContentInTab(tabId);
        if (!injection.ok) {
          const error = `the extension could not inject into this tab — ${injection.error}`;
          await fileQueueError(url, error, 'single-tab run: ensureContentInTab failed');
          return { ok: false, error, host, title, tabId, phase: 'inject', stopReason: error };
        }

        let res;
        try {
          res = await extApi.tabs.sendMessage(tabId, { type: 'autopilot-start', payload: msg.payload || {} });
        } catch (e) {
          const error = `the page never answered the autopilot message (${(e && e.message) || e})`;
          await fileQueueError(url, error, 'single-tab run: autopilot-start threw');
          return { ok: false, error, host, title, tabId, phase: 'preflight', stopReason: error };
        }

        /*
         * A refusal from the page is already filed page-side (it names the exact
         * rule that refused), but the response the popup renders only carried the
         * message. Attach the tab identity and the reason so the popup can show
         * "which tab, why" without the response being dropped on the floor.
         */
        const out = Object.assign({ host, title, tabId }, res || { ok: false, error: 'no response from the page' });
        out.reason = out.ok === false ? (out.error || out.stopReason || 'the page refused to run autopilot') : '';

        /*
         * A page-side refusal returns from the content script *before* its
         * own finally block, so it never sent autopilot-finished and left no
         * row in the run history — the one outcome the user most wants to look
         * up later was the one never recorded. Every single-tab outcome is
         * recorded here; the page's own report for a real run merges into this
         * same row instead of adding a second one.
         */
        await St.appendTabRun({
          tabId,
          url,
          host,
          board: (res && res.board) || JobBoards.boardFor(url).id,
          mode: (msg.payload && msg.payload.mode) || (res && res.mode) || '',
          ok: out.ok !== false,
          phase: out.phase || '',
          filled: out.filled || 0,
          aiAnswered: out.aiAnswered || 0,
          steps: (out.steps || []).slice(-30),
          awaitingUser: !!out.awaitingUser,
          error: out.ok === false ? out.reason : '',
          stopReason: out.stopReason || out.reason || '',
        }).catch(() => {});
        return out;
      })().then(sendResponse).catch((e) => sendResponse({ ok: false, error: String(e) }));
      return true;
    }
    /* ------------------------- credential vault ------------------------- */
    /*
     * Secrets live in the background (a trusted context) and nowhere else: the
     * popup can unlock/list/save, but `vault.login` is the only call that hands
     * a password out, and it goes straight to the page that asked for that host.
     */
    case 'vault.status':
      Creds.status().then(sendResponse).catch((e) => sendResponse({ exists: false, locked: true, count: 0, error: String(e) }));
      return true;
    case 'vault.unlock':
      Creds.unlock((msg.payload || {}).passphrase).then(sendResponse).catch((e) => sendResponse({ ok: false, error: String(e) }));
      return true;
    case 'vault.lock':
      Creds.lock().then(sendResponse).catch((e) => sendResponse({ ok: false, error: String(e) }));
      return true;
    case 'vault.list':
      Creds.list().then(sendResponse).catch((e) => sendResponse({ ok: false, entries: [], error: String(e) }));
      return true;
    case 'vault.save':
      Creds.save(msg.payload || {}).then(sendResponse).catch((e) => sendResponse({ ok: false, error: String(e) }));
      return true;
    case 'vault.remove':
      Creds.remove((msg.payload || {}).id).then(sendResponse).catch((e) => sendResponse({ ok: false, error: String(e) }));
      return true;
    case 'vault.login': {
      const payload = msg.payload || {};
      const tabId = payload.tabId;
      (async () => {
        if (tabId == null) return { ok: false, error: 'no tab to sign in on' };
        let tab = null;
        try { tab = await extApi.tabs.get(tabId); } catch (_) { /* closed */ }
        const host = JobBoards.normalizeHost((tab && tab.url) || '');
        if (!host) return { ok: false, error: 'could not read the site for this tab' };

        const creds = await Creds.getForHost(host, payload.username);
        if (!creds.ok) {
          St.recordError({ level: 'warn', stage: 'preflight', host, url: (tab && tab.url) || '', message: creds.error, detail: 'vault.login' }).catch(() => {});
          return { ok: false, error: creds.error, host };
        }

        const injection = await ensureContentInTab(tabId);
        if (!injection.ok) return { ok: false, error: `the extension could not inject into this tab — ${injection.error}`, host };

        let res;
        try {
          res = await extApi.tabs.sendMessage(tabId, {
            type: 'autofill-login',
            payload: { credentials: { username: creds.username, password: creds.password }, submit: !!payload.submit },
          });
        } catch (e) {
          res = { ok: false, error: `the page never answered (${(e && e.message) || e})` };
        }
        const out = Object.assign({ host, username: creds.username }, res || { ok: false, error: 'no response from the page' });
        /* Never echo the password back into a response, a log or an error. */
        delete out.password;
        out.reason = out.ok === false ? (out.error || 'sign-in failed') : '';
        return out;
      })().then(sendResponse).catch((e) => sendResponse({ ok: false, error: String(e) }));
      return true;
    }
    case 'autopilot.stop-all':
      (async () => {
        const tabs = await webTabs(false);
        let stopped = 0;
        for (const t of tabs) {
          try {
            await extApi.tabs.sendMessage(t.id, { type: 'autopilot-stop', reason: 'stopped from the UI' });
            stopped++;
          } catch (_) {}
        }
        return { ok: true, stopped };
      })().then(sendResponse).catch((e) => sendResponse({ ok: false, error: String(e) }));
      return true;
    /* Progress from a content-script autopilot run: keep a live breadcrumb in
     * session memory and pass it on so any open UI updates. */
    case 'autopilot-progress': {
      const p = (msg.payload || {});
      const tabId = sender.tab ? sender.tab.id : null;
      if (tabId != null) lastProgress.set(tabId, Object.assign({ tabId, ts: Date.now() }, p));
      broadcast({ type: 'autopilot-progress', payload: Object.assign({ tabId }, p) });
      return false;
    }
    case 'autopilot-finished': {
      const p = (msg.payload || {});
      const tabId = sender.tab ? sender.tab.id : null;
      if (tabId != null) lastProgress.delete(tabId);
      /*
       * History has to be honest: a run that ended refused or in an error was
       * recorded as ok:true with a long stopReason, so "what keeps failing" in
       * the run history showed rows that looked successful.
       */
      const failed = p.ok === false || p.phase === 'refused' || /^error:/i.test(String(p.stopReason || ''));
      const failureReason = failed ? String(p.error || p.stopReason || 'autopilot stopped with an error') : '';
      St.appendTabRun({
        tabId,
        url: p.url || (sender.tab && sender.tab.url) || '',
        host: p.host || '',
        board: p.board || 'generic',
        mode: p.mode || '',
        ok: !failed,
        phase: p.phase || '',
        filled: p.filled || 0,
        aiAnswered: p.aiAnswered || 0,
        steps: (p.steps || []).slice(-30),
        awaitingUser: !!p.awaitingUser,
        error: failureReason,
        stopReason: p.stopReason || failureReason || '',
      }).catch(() => {});
      broadcast({ type: 'autopilot-finished', payload: Object.assign({ tabId }, p) });
      return false;
    }
    case 'autopilot.progress-snapshot':
      sendResponse({ ok: true, progress: Array.from(lastProgress.values()) });
      return false;
    case 'job.capture':
      St.saveJob(msg.payload || {}).then((jobs) => sendResponse({ ok: true, count: jobs.length })).catch((e) => sendResponse({ ok: false, error: String(e) }));
      return true;

    /* --------------------------- data plumbing --------------------------- */
    case 'jobs.list':
      St.getJobs().then((jobs) => sendResponse({ ok: true, jobs }));
      return true;
    case 'job.update':
      St.updateJob(msg.id, msg.patch || {}).then((jobs) => sendResponse({ ok: true, jobs }));
      return true;
    case 'job.delete':
      St.deleteJob(msg.id).then((jobs) => sendResponse({ ok: true, jobs }));
      return true;
    case 'jobs.clear':
      St.clearJobs().then(() => sendResponse({ ok: true }));
      return true;
    case 'lessons.list':
      St.getLessons().then((lessons) => sendResponse({ ok: true, lessons, summary: LearningLib.summarize(lessons) }));
      return true;
    case 'lesson.update':
      St.updateLesson(msg.id, msg.patch || {}).then((lessons) => sendResponse({ ok: true, lessons }));
      return true;
    case 'lesson.delete':
      St.deleteLesson(msg.id).then((lessons) => sendResponse({ ok: true, lessons }));
      return true;
    case 'lessons.clear':
      St.clearLessons().then(() => sendResponse({ ok: true }));
      return true;
    case 'errors.list':
      St.getErrors().then((errors) => sendResponse({ ok: true, errors }));
      return true;
    case 'error.record':
      St.recordError(msg.payload || {}).then((errors) => sendResponse({ ok: true, errors }));
      return true;
    case 'errors.clear':
      St.clearErrors().then(() => sendResponse({ ok: true }));
      return true;
    case 'errors.resolve':
      St.resolveErrors(msg.host, msg.stage).then((n) => sendResponse({ ok: true, resolved: n }));
      return true;
    case 'tabruns.list':
      St.getTabRuns().then((runs) => sendResponse({ ok: true, runs }));
      return true;
    case 'tabruns.clear':
      St.clearTabRuns().then(() => sendResponse({ ok: true }));
      return true;
    case 'models.presets':
      sendResponse({
        ok: true,
        text: ModelLib.textPresets(),
        vision: ModelLib.visionPresets(),
        pair: ModelLib.pairRecommendation(),
      });
      return false;
    /* Reflection on demand — the desktop console can ask the local model to
     * analyse a stored failure without needing a page open. */
    case 'learning.reflect': {
      (async () => {
        const settings = await St.getSettings();
        const caller = (messages, meta) => llmComplete({
          settings: settings.llm,
          messages,
          role: (meta && meta.role) || 'reflection',
        });
        const res = await LearningLib.reflect(msg.payload || {}, caller);
        if (res.ok) await LearningLib.saveReflection(msg.payload && msg.payload.host, res, '');
        return res;
      })().then(sendResponse).catch((e) => sendResponse({ ok: false, error: String(e) }));
      return true;
    }
    case 'snapshot.export':
      St.exportAll().then((bundle) => sendResponse({ ok: true, bundle }));
      return true;
    case 'snapshot.import':
      St.importAll(msg.payload).then((keys) => sendResponse({ ok: true, imported: keys })).catch((e) => sendResponse({ ok: false, error: String(e) }));
      return true;

    /* ----------------------------- bridge ----------------------------- */
    case 'bridge.health':
      bridgeFetch('GET', '/health').then(sendResponse);
      return true;
    case 'sync.push':
      (async () => {
        const bundle = await St.exportAll();
        return bridgeFetch('POST', '/sync', bundle);
      })().then(sendResponse).catch((e) => sendResponse({ ok: false, error: String(e) }));
      return true;
    case 'sync.pull':
      (async () => {
        const res = await bridgeFetch('GET', '/snapshot');
        if (!res.ok) return res;
        const bundle = (res.data && res.data.snapshot) || res.data;
        const keys = await St.importAll(bundle);
        return { ok: true, imported: keys };
      })().then(sendResponse).catch((e) => sendResponse({ ok: false, error: String(e) }));
      return true;

    case 'badge': {
      const count = Number(msg.count) || 0;
      const tabId = sender.tab ? sender.tab.id : null;
      const text = count > 0 ? String(Math.min(count, 99)) : '';
      try {
        Promise.resolve(extApi.action.setBadgeText({ tabId, text })).catch(() => {});
        Promise.resolve(
          extApi.action.setBadgeBackgroundColor({ color: '#4f46e5' })
        ).catch(() => {});
      } catch (e) {
        /* Firefox older MV3 */
      }
      return false;
    }
    default:
      return false;
  }
});

extApi.runtime.onInstalled.addListener(() => {
  extApi.storage.local.get(['settings']).then((r) => {
    if (!r.settings) {
      extApi.storage.local.set({ settings: StorageLib.DEFAULT_SETTINGS }).catch(() => {});
    }
  });
  try {
    Promise.resolve(extApi.action.setBadgeBackgroundColor({ color: '#4f46e5' })).catch(() => {});
  } catch (e) {}
});
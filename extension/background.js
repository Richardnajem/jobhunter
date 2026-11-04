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
  'lib/matching.js',
  'lib/searchurl.js',
  'lib/learning.js',
  'lib/credentials.js'
);

const LLM_TIMEOUT_MS = 120000;

/* storage.js is imported above, so its global is ready here. NOTE: this line
 * was missing in the original worker — every `St.*` call (tracker writes, the
 * all-tabs scan, every data-passthrough handler) threw a ReferenceError that
 * the callers swallowed. */
const St = globalThis.StorageLib;

/* CV ↔ posting matching (lib/matching.js, imported above). Used by the
 * job-search driver: a results page becomes a queue of postings that are
 * ranked by how well their title/description fits the saved CV. */
const Matcher = globalThis.MatchingLib;

/* The one results page a search run opens (lib/searchurl.js, imported above).
 * Building it here keeps the tab the run opens identical to the filters shown
 * in Settings → Autopilot → Matched job search. */
const SearchUrl = globalThis.SearchUrl;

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

/* Browser chrome that is served over https instead of a scheme: Opera GX's game
 * corner and its speed dial are open tabs you can click, but there is no job
 * there and the extension has nothing to do with them. */
const BROWSER_SURFACE_RE = /^(?:[a-z0-9-]+\.)?(gxcorner\.games|gx\.games)$|^(?:start|speed-dial|speedial)\.(?:opera|gx)\.com$/i;

/* Live breadcrumb per tab (service-worker lifetime only — the durable record is
 * the tabRuns store) so the popup can show "where is it right now". */
const lastProgress = new Map();

function isSystemUrl(url) {
  if (!url) return true;
  if (SYSTEM_URL_RE.test(url)) return true;
  try {
    return BROWSER_SURFACE_RE.test(new URL(url).hostname);
  } catch (_) {
    return false;
  }
}

/*
 * Pages a content script can never be injected into, even with <all_urls>.
 *
 * A PDF and a browser add-on store are ordinary https tabs, so they used to
 * enter the run queue and then fail injection — which showed up as a wall of
 * "could not run" with no way to tell them from a real problem. They are skips
 * with a reason instead. (The URL rules live in lib/jobboards.js so they can be
 * unit-tested without a browser.)
 */
function isScriptableUrl(url) {
  if (!url || isSystemUrl(url)) return false;
  return JobBoards.isScriptableUrl(url);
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

  /*
   * A discarded tab has no renderer, so executeScript and sendMessage both fail
   * with "Cannot access contents of the tab". The user did nothing wrong — the
   * browser unloaded a background tab to save memory. Reload it once (there is
   * no page state left to lose) and carry on.
   */
  try {
    const tab = await extApi.tabs.get(tabId);
    if (tab && (tab.discarded || tab.status === 'unloaded')) {
      await extApi.tabs.reload(tabId);
      await waitForTabReady(tabId, 20000);
    }
  } catch (_) {
    /* Not fatal: the injection attempt below reports the real error. */
  }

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

/*
 * Turn a Chrome injection error into the one sentence that tells the user what
 * to do about it. "Cannot access contents of the tab" is thrown for a private
 * window, a page the browser protects, and a tab that has just been discarded —
 * three different fixes behind one message.
 */
function injectionAdvice(error) {
  const msg = String(error || '');
  if (/cannot access contents|missing host permission|must request permission/i.test(msg)) {
    return ' — a private/incognito window or a browser-protected page cannot be scripted; open the posting in a normal window and run it there';
  }
  if (/no tab with id|frame.*removed|was closed/i.test(msg)) {
    return ' — that tab was closed while the run was queued';
  }
  if (/cannot be scripted|chrome-extension:|chrome:\/\/|opera:\/\//i.test(msg)) {
    return ' — this page cannot be scripted at all (a PDF, a store page or a browser page)';
  }
  return '';
}

/* Is this tab a candidate for scanning/applying, and why not if it isn't. */
/*
 * Is this tab a candidate for scanning/applying — and if not, *why*. `kind` is
 * what the caller keys on: a tab that simply isn't a job page is a skip, not an
 * error, while a blocked/not-allowed site is a decision worth surfacing. The
 * old code guessed this from the wording of `reason`, so the advice to "add the
 * site to the allow list" inside the generic message made every unrelated tab
 * (Opera GX's own game corner, mail, YouTube) file an error.
 */
function tabEligibility(tab, settings) {
  const url = (tab && tab.url) || '';
  const board = url && !isSystemUrl(url) ? JobBoards.boardFor(url) : JobBoards.GENERIC;
  if (isSystemUrl(url)) return { ok: false, kind: 'system', reason: 'browser/system page — extensions cannot run there', board: board.id };
  if (!isScriptableUrl(url)) {
    return {
      ok: false,
      kind: 'not-scriptable',
      board: board.id,
      reason: `${JobBoards.normalizeHost(url) || 'this page'} cannot be scripted (a PDF, or the browser's add-on store) — open the posting itself and press Run there`,
    };
  }
  const host = JobBoards.normalizeHost(url);
  const blocked = (settings.blockedSites || []).some((b) => {
    const blk = String(b).trim().toLowerCase();
    return blk && (host === blk || host.endsWith('.' + blk) || host.includes(blk));
  });
  if (blocked) return { ok: false, kind: 'blocked', reason: `${host} is on the block list — allow it again from the popup to run here`, board: board.id };
  const allowed = JobBoards.applyAllowed(settings.autopilot || {}, board.id);
  if (!allowed.ok) return { ok: false, kind: 'not-allowed', reason: allowed.reason, board: board.id };
  /* A results list is a queue of postings, never one application. Autopilot on
   * it only ever ended in "no Apply control found"; the search driver reads the
   * list instead and opens each CV match as its own page. */
  if (JobBoards.isSearchResults(url)) {
    return {
      ok: false,
      kind: 'search-page',
      board: board.id,
      reason: `${board.name} results page — use "Apply to matching jobs" in the popup: it reads this list and opens each CV match as its own page`,
    };
  }
  const jobish = JobBoards.isJobBoard(url) || JobBoards.isJobListing(url) || JobBoards.isApplicationUrl(url);
  if (!jobish) {
    return {
      ok: false,
      kind: 'not-a-job-page',
      board: board.id,
      reason: `not recognized as a job page (${host || 'this site'}) — open the application form and use "Run on this tab", or add the site to the allow list in Settings → Autopilot`,
    };
  }
  return { ok: true, kind: 'ok', reason: '', board: board.id };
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
    /* A PDF or a store page is listed (so the user sees the tab) but never
     * injected: nothing can enter it, and an injection error is not news. */
    if (!isScriptableUrl(url)) { out.push(record); continue; }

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
    /* A results page is not a job record: its detail pane is whatever card the
     * user happens to have selected. The search driver saves the real matches. */
    if ((JobBoards.isJobBoard(url) || JobBoards.isApplicationUrl(url)) && !JobBoards.isSearchResults(url)) {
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
      kind: eligibility.kind || '',
      reason,
    };
    if (eligibility.ok) eligible.push({ tab, board: eligibility.board });
    else skipped.push(record);
  }

  const base = wanted ? eligible.filter((e) => wanted.has(e.tab.id)) : eligible;
  /* CV matches are opened last (new tabs), so without this they would fall off
   * the per-run cap behind every other open job tab. Priority tabs go first. */
  const priority = new Set((o.priorityTabIds || []).map(Number));
  const selectable = priority.size
    ? base.slice().sort((a, b) => (priority.has(b.tab.id) ? 1 : 0) - (priority.has(a.tab.id) ? 1 : 0))
    : base;
  if (wanted) {
    // A tab the caller asked for that isn't eligible still gets an answer.
    for (const id of wanted) {
      if (!selectable.some((e) => e.tab.id === id) && !skipped.some((s) => s.tabId === id)) {
        skipped.push({ tabId: id, url: '', title: '', host: '', board: 'generic', kind: 'system', reason: 'tab is gone or is a browser system page' });
      }
    }
  }

  const cap = Math.max(1, Number(o.maxTabs || ap.maxTabsPerRun || 10));
  const overflow = selectable.slice(cap).map((e) => ({
    tabId: e.tab.id, url: e.tab.url || '', title: String(e.tab.title || '').slice(0, 300),
    host: JobBoards.normalizeHost(e.tab.url), board: e.board, kind: 'over-cap',
    reason: `over the per-run cap of ${cap} tabs (Settings → Autopilot)`,
  }));
  skipped.push(...overflow);

  const queue = selectable.slice(0, cap).map((e) => e.tab);
  const results = [];
  /* Only deliberate refusals are worth an error entry: a blocked site or one
   * the user hasn't allowed. A tab that just isn't a job page (mail, news, the
   * browser's own panels) is a skip and must not drown the Errors tab. */
  for (const s of skipped) {
    if (s.kind === 'blocked' || s.kind === 'not-allowed') {
      await fileQueueError(s.url, s.reason, 'tab skipped by the run-all queue');
    }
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
      const message = `the extension could not inject into that tab — ${injection.error}${injectionAdvice(injection.error)}`;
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
    /* Snapshot the tabs that exist now, so the `apply.external` handoff can
     * tell the application tab this run opens from any other tab. */
    await noteRunStart(tab.id);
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

  if (!o.quietFinish) broadcast({ type: 'autopilot-run-finished', payload: summary });
  return summary;
}

/* ========================= one-click auto-applying ========================= */
/*
 * "Start auto-applying" is the whole loop in one press:
 *   1. read every open tab (the same pass as "Read all tabs", which is also
 *      what saves the job pages it recognises),
 *   2. open the saved job pages that aren't open yet (bounded, see
 *      settings.autopilot.maxOpenPerRun),
 *   3. run the autopilot queue over every eligible job tab, one at a time.
 *
 * Every existing boundary still holds: the block/allow lists, the per-run tab
 * cap, and the page-side submit gate (mode `fill-and-step` stops before Submit).
 * This only removes the manual steps between "my job tabs are somewhere" and
 * "they get filled".
 */

/** URL identity for "is this already open?" — case, hash and trailing slash safe. */
/* Tab/job identity: canonical per board, so tracking params and a trailing
 * slash cannot make one posting look like two tabs. */
function tabUrlKey(url) {
  return JobBoards.jobUrlKey(url);
}

async function waitForTabReady(tabId, timeoutMs) {
  const started = Date.now();
  while (Date.now() - started < timeoutMs) {
    let tab = null;
    try {
      tab = await extApi.tabs.get(tabId);
    } catch (e) {
      return { ok: false, error: 'the tab was closed before it finished loading' };
    }
    if (tab && tab.status === 'complete') return { ok: true, tab };
    await new Promise((r) => setTimeout(r, 400));
  }
  return { ok: false, error: `the page did not finish loading in ${Math.round(timeoutMs / 1000)}s` };
}

async function openMissingJobTabs(jobs, cap) {
  const open = new Set((await webTabs(false)).map((t) => tabUrlKey(t.url)));
  const queue = [];
  for (const job of jobs) {
    const url = String((job && job.url) || '');
    const key = tabUrlKey(url);
    if (!key || open.has(key)) continue;
    open.add(key); // never open the same page twice within one pass
    queue.push(job);
  }

  const opened = [];
  for (const job of queue.slice(0, cap)) {
    broadcast({ type: 'autopilot-opening', payload: { url: job.url, title: job.title || job.url } });
    try {
      const tab = await extApi.tabs.create({ url: job.url, active: false });
      const ready = await waitForTabReady(tab.id, 25000);
      opened.push({ tabId: tab.id, url: job.url, title: job.title || '', ok: !!ready.ok, error: ready.error || '' });
      if (!ready.ok) {
        await fileQueueError(job.url, `opened this saved job page but it never finished loading — ${ready.error}`, 'auto-apply: open saved job page');
      }
    } catch (e) {
      const error = (e && e.message) || String(e);
      opened.push({ tabId: null, url: job.url, title: job.title || '', ok: false, error });
      await fileQueueError(job.url, `could not open this saved job page — ${error}`, 'auto-apply: tabs.create failed');
    }
  }
  return { opened, unopened: queue.slice(cap).map((j) => ({ url: j.url, title: j.title || '' })) };
}

async function closeTab(tabId) {
  try {
    await extApi.tabs.remove(tabId);
  } catch (_) {
    /* Already closed by the site or the user — nothing to undo. */
  }
}

/*
 * The ONE results page a search run works from.
 *
 * "Search properly" means using the search the user already has, not replacing
 * it. An open results page (LinkedIn, Indeed, Bayt…) is ADOPTED as it is — its
 * own filters are kept, including the chips (industries, job type, saved
 * toggles) that only that site's UI can express — and only its page offset is
 * reset so the run starts on page 1. Settings → Autopilot builds the page only
 * when no results page is open, so a run still works from a cold start.
 *
 * Exactly one tab is ever created: a run can never leave the three LinkedIn
 * pages it used to.
 */
async function ensureSearchTab(settings, o) {
  const opts = o || {};
  const configured = SearchUrl.build(searchConfig(settings));
  if (!configured) return { ok: false, url: '', error: 'the search page URL is empty — set the keywords in Settings → Autopilot' };
  const wantHost = SearchUrl.host(configured);

  let tabs = [];
  try {
    tabs = await webTabs(false);
  } catch (_) {
    tabs = [];
  }
  /* Any results list counts as the page to work from; the tab the popup was
   * opened on wins, then one on the configured site, then the first one. */
  const results = tabs.filter((t) => t && t.id != null && JobBoards.isSearchResults(t.url));
  const rank = (t) => {
    if (opts.searchTabId != null && t.id === Number(opts.searchTabId)) return 0;
    if (SearchUrl.host(t.url) === wantHost) return 1;
    return 2;
  };
  const pick = results.slice().sort((a, b) => rank(a) - rank(b))[0] || null;
  const board = pick ? JobBoards.boardFor(pick.url).id : JobBoards.boardFor(configured).id;

  if (pick && SearchUrl.isPageOne(pick.url)) {
    /* The list the user is looking at, on its first page: use it untouched —
     * filters, chips, sort order and all. */
    return {
      ok: true, tabId: pick.id, url: pick.url, created: false, navigated: false,
      adopted: true, board,
    };
  }

  if (pick) {
    /* Same list, deeper page: drop the page offset (and its tracking/selection
     * params) so the run starts at the top of those same results. */
    const target = SearchUrl.pageOne(pick.url) || configured;
    try {
      await extApi.tabs.update(pick.id, { url: target });
      const loaded = await waitForTabReady(pick.id, 30000);
      if (!loaded.ok) {
        const error = `the search page never finished loading — ${loaded.error}`;
        await fileQueueError(target, error, 'auto-apply: put the open search page back on page 1');
        return { ok: false, tabId: pick.id, url: target, created: false, navigated: true, adopted: true, board, error };
      }
      return { ok: true, tabId: pick.id, url: target, created: false, navigated: true, adopted: true, board };
    } catch (_) {
      /* The tab went away between the two calls — fall through and open one. */
    }
  }

  try {
    const tab = await extApi.tabs.create({ url: configured, active: false });
    const loaded = await waitForTabReady(tab.id, 30000);
    if (!loaded.ok) {
      const error = `the search page never finished loading — ${loaded.error}`;
      await fileQueueError(configured, error, 'auto-apply: open the search page');
      return { ok: false, tabId: tab.id, url: configured, created: true, navigated: false, adopted: false, board, error };
    }
    return { ok: true, tabId: tab.id, url: configured, created: true, navigated: false, adopted: false, board };
  } catch (e) {
    const error = `could not open the search page — ${(e && e.message) || e}`;
    await fileQueueError(configured, error, 'auto-apply: tabs.create failed');
    return { ok: false, url: configured, created: false, navigated: false, adopted: false, board, error };
  }
}

/*
 * Job by job: one posting tab at a time.
 *
 * Each match is opened in its own tab, driven by the normal autopilot and then
 * closed again before the next one starts — so the window has the search page
 * plus at most the posting being worked on, never a pile of tabs. A posting
 * that stopped for the user's own Submit is kept open: their review is in it,
 * and closing it would throw that review away. Every failure is recorded in the
 * run history with its URL before the tab is closed.
 */
async function runPostingsSequentially(settings, matches, mode) {
  const cfg = searchConfig(settings);
  const all = Array.isArray(matches) ? matches : [];
  const cap = Math.max(0, Math.min(cfg.maxJobsPerRun, all.length));
  const queue = all.slice(0, cap);
  const opened = [];
  const results = [];
  let autoEnabled = false;

  for (const m of queue) {
    broadcast({ type: 'autopilot-opening', payload: { url: m.url, title: m.title || m.url } });
    /* A posting that is already open (left from a run that stopped for the
     * user's Submit, or the user's own tab) is worked in place. Opening a
     * second copy of it is how a window ends up with the same job twice. */
    const key = tabUrlKey(m.url);
    let tab = null;
    let reused = false;
    try {
      const openTabs = await webTabs(false);
      tab = openTabs.find((t) => key && tabUrlKey(t.url) === key) || null;
      reused = !!tab;
    } catch (_) {
      tab = null;
    }
    if (tab) {
      opened.push({ tabId: tab.id, url: m.url, title: m.title || '', ok: true, error: '', reused: true });
    } else {
      try {
        tab = await extApi.tabs.create({ url: m.url, active: false });
      } catch (e) {
        const error = `could not open this posting — ${(e && e.message) || e}`;
        opened.push({ tabId: null, url: m.url, title: m.title || '', ok: false, error });
        await fileQueueError(m.url, error, 'auto-apply: tabs.create failed');
        continue;
      }
      const created = await waitForTabReady(tab.id, 25000);
      if (!created.ok) {
        const error = `this posting never finished loading — ${created.error}`;
        opened.push({ tabId: tab.id, url: m.url, title: m.title || '', ok: false, error });
        await fileQueueError(m.url, error, 'auto-apply: posting tab did not load');
        await closeTab(tab.id);
        continue;
      }
      opened.push({ tabId: tab.id, url: m.url, title: m.title || '', ok: true, error: '' });
    }
    if (reused) tab = Object.assign({}, tab, { reused: true });

    const run = await runAutopilotOnTabs({
      mode,
      userInitiated: true,
      tabIds: [tab.id],
      maxTabs: 1,
      quietFinish: true,
    });
    if (run && run.autoEnabled) autoEnabled = true;
    const record = (run.results || [])[0] || null;
    if (!record) {
      const error = 'this posting was refused by the queue — see Settings → Errors';
      results.push({ tabId: tab.id, url: m.url, title: m.title || '', ok: false, phase: 'queue', reason: error, error });
    } else {
      results.push(Object.assign({ url: record.url || m.url, title: record.title || m.title || '' }, record));
    }
    const keep = !!record && record.awaitingUser === true;
    if (!keep) await closeTab(tab.id);
  }

  return {
    opened,
    results,
    autoEnabled,
    considered: queue.length,
    unopened: all.slice(cap).map((m) => ({ url: m.url, title: m.title || '', score: m.score }) ),
  };
}

/* ===================== CV-matched job-search driver ===================== */
/*
 * An open results page (LinkedIn Jobs, Indeed) is a queue of postings. The
 * driver turns it into applications in three steps:
 *   1. read every card on the open results page(s) — title, company, location,
 *      Easy Apply / Applied badges, job id (content/autopilot.js collectJobs),
 *   2. score each posting against the saved CV (lib/matching.js) and keep the
 *      matches, storing a named reason for every skip,
 *   3. open each match as its own tab so the existing autopilot can click
 *      Easy Apply (modal, multi-step) or Apply (external tab, followed by the
 *      `apply.external` handoff below) and fill + submit it.
 *
 * Nothing here loosens an existing boundary: the block/allow lists, the
 * per-run caps, the submit gate (mode `full`) and the tracked confirmation all
 * still apply. A posting is never "applied" just because a button was clicked.
 */

/* The storage defaults are the single definition of what a search run opens
 * (Settings → Autopilot → Matched job search); this only adds the fallbacks
 * needed when a settings object arrives without them. */
const DEFAULT_SEARCH = Object.assign(
  {
    enabled: true,
    autoSubmit: true,
    minScore: Matcher ? Matcher.DEFAULT_MIN_SCORE : 50,
    maxJobsPerRun: 8,
    families: [],
    extraKeywords: [],
    excludeKeywords: [],
  },
  (St && St.DEFAULT_SETTINGS && St.DEFAULT_SETTINGS.autopilot && St.DEFAULT_SETTINGS.autopilot.search) || {}
);

function searchConfig(settings) {
  const ap = (settings && settings.autopilot) || {};
  const cfg = Object.assign({}, DEFAULT_SEARCH, ap.search || {});
  cfg.minScore = Number.isFinite(Number(cfg.minScore)) ? Number(cfg.minScore) : DEFAULT_SEARCH.minScore;
  cfg.maxJobsPerRun = Math.max(0, Math.min(50, Number(cfg.maxJobsPerRun) || 0));
  return cfg;
}

function matchRecord(m, tab) {
  return {
    jobId: String((m && m.jobId) || ''),
    url: String((m && m.url) || ''),
    title: String((m && m.title) || '').slice(0, 300),
    company: String((m && m.company) || '').slice(0, 200),
    location: String((m && m.location) || '').slice(0, 200),
    easyApply: !!(m && m.easyApply),
    applied: !!(m && m.applied),
    board: (m && m.board) || (tab && JobBoards.boardFor(tab.url).id) || 'generic',
    sourceTabId: tab ? tab.id : null,
    sourceUrl: tab ? tab.url : '',
    score: m && m.match ? m.match.score : 0,
    reason: m && m.match ? m.match.reason : '',
    family: m && m.match ? m.match.family : '',
  };
}

async function collectSearchMatches(settings, opts) {
  const o = opts || {};
  const cfg = searchConfig(settings);
  const out = {
    enabled: cfg.enabled !== false,
    minScore: cfg.minScore,
    maxJobsPerRun: cfg.maxJobsPerRun,
    tabs: [],
    matched: [],
    skipped: [],
    errors: [],
    cards: 0,
    hasCv: false,
  };
  if (!out.enabled) return out;

  let tabs = [];
  try {
    if (o.tabId != null) {
      const tab = await extApi.tabs.get(o.tabId);
      if (tab) tabs = [tab];
    } else {
      tabs = await webTabs(false);
    }
  } catch (e) {
    out.errors.push({ tabId: o.tabId || null, url: '', error: `could not read that tab — ${(e && e.message) || e}` });
    return out;
  }

  const sources = tabs.filter((t) => t && t.id != null && JobBoards.isSearchResults(t.url));
  if (!sources.length) return out;

  const profile = await St.getProfile();
  const targets = Matcher.buildTargets(profile, settings);
  out.hasCv = !!targets.hasCv;

  /* Everything already applied to, from this app's own history. Comparable
   * tools dedupe against local history before applying; without it a second
   * run re-sends applications to postings the first one already answered. */
  const appliedKeys = new Set();
  try {
    for (const t of await St.getTracker()) {
      /* Both the form that was submitted and the posting it belongs to: an
       * external apply's row carries the employer's URL. */
      for (const u of [t && t.url, t && t.jobUrl]) {
        const k = tabUrlKey(u);
        if (k) appliedKeys.add(k);
      }
    }
    for (const j of await St.getJobs()) {
      if (String((j && j.status) || '').toLowerCase() !== 'applied') continue;
      const k = tabUrlKey(j.url);
      if (k) appliedKeys.add(k);
    }
  } catch (_) {
    /* No history is not an error — the run just has nothing to skip. */
  }

  for (const tab of sources) {
    const injection = await ensureContentInTab(tab.id);
    if (!injection.ok) {
      out.errors.push({ tabId: tab.id, url: tab.url || '', error: `could not read this results page — ${injection.error}` });
      continue;
    }
    /* Scroll the virtualised list first, so "the postings on this page" means
     * the whole page and not the first screenful. Best-effort: an older content
     * script, a page that does not scroll or a short list all just return. */
    try {
      await extApi.tabs.sendMessage(tab.id, { type: 'expand-jobs', payload: { passes: 6 } });
    } catch (_) {
      /* Older content script / no listener — read what is there. */
    }
    let res = null;
    try {
      res = await extApi.tabs.sendMessage(tab.id, { type: 'collect-jobs' });
    } catch (e) {
      res = { ok: false, error: (e && e.message) || String(e) };
    }
    if (!res || res.ok === false) {
      out.errors.push({ tabId: tab.id, url: tab.url || '', error: (res && res.error) || 'the page did not return its job list' });
      continue;
    }
    const cards = Array.isArray(res.cards) ? res.cards : [];
    if (appliedKeys.size) {
      for (const c of cards) {
        const k = tabUrlKey(c && c.url);
        if (k && appliedKeys.has(k)) c.applied = true;
      }
    }
    out.cards += cards.length;
    const probe = res.probe || null;
    const ranked = Matcher.rankJobs(cards, targets, { minScore: cfg.minScore });
    out.tabs.push({
      tabId: tab.id,
      url: tab.url || '',
      title: String(tab.title || '').slice(0, 300),
      board: JobBoards.boardFor(tab.url).id,
      cards: cards.length,
      matched: ranked.matched.length,
      skipped: ranked.skipped.length,
      probe,
    });
    /* "0 postings" with no numbers is indistinguishable from a broken
     * extension. The probe says which of the two it is: no list on the page
     * (sign-in wall, nothing loaded) or a list in an unknown shape (a redesign
     * of the markup). Both are actionable; the bare zero is not. */
    if (!cards.length) {
      const p = probe || {};
      out.errors.push({
        tabId: tab.id,
        url: tab.url || '',
        error: (p.jobLinks || 0)
          ? `${p.jobLinks} job link(s) and ${p.listItems || 0} list item(s) were on this results page, but none could be read as a posting — the site changed its markup; press Preview again after scrolling the list once`
          : 'this results page has no job links in it — scroll the results list once so the postings render (or sign in if you are on a wall), then press Preview again',
        probe,
      });
    }
    for (const m of ranked.matched) out.matched.push(matchRecord(m, tab));
    for (const s of ranked.skipped) out.skipped.push(matchRecord(s, tab));
  }

  /* Same posting seen twice (two open search tabs, or a card + its link). */
  const seen = new Set();
  out.matched = out.matched.filter((m) => {
    const key = m.jobId || tabUrlKey(m.url);
    if (!m.url || seen.has(key)) return false;
    seen.add(key);
    return true;
  });
  out.matched.sort((a, b) => b.score - a.score);

  const cap = cfg.maxJobsPerRun;
  out.overflow = out.matched.slice(cap).map((m) => ({ title: m.title, url: m.url, score: m.score }));
  out.matched = out.matched.slice(0, cap);
  /* The popup lists skips with reasons; 60 is plenty and keeps the response
   * small on a page with 25+ postings. */
  out.skipped = out.skipped.slice(0, 60);
  return out;
}

/*
 * Follow the tab an external "Apply" opened.
 *
 * A content script cannot see other tabs, so the page asks here. The new tab is
 * identified by `openerTabId` (what Chrome sets for target=_blank/window.open)
 * or by not existing when the run started (`runBaselines`) — never by "some tab
 * appeared", which could be the user's own click.
 */
const runBaselines = new Map(); // source tab id -> Set of tab ids that existed when its run started

async function noteRunStart(tabId) {
  try {
    const tabs = await extApi.tabs.query({});
    runBaselines.set(tabId, new Set(tabs.map((t) => t.id)));
  } catch (_) {
    runBaselines.set(tabId, new Set());
  }
  if (runBaselines.size > 40) {
    const oldest = runBaselines.keys().next().value;
    if (oldest !== tabId) runBaselines.delete(oldest);
  }
}

async function findNewApplyTab(sourceTabId, timeoutMs) {
  const baseline = runBaselines.get(sourceTabId) || new Set();
  const deadline = Date.now() + Math.max(1000, timeoutMs || 12000);
  while (Date.now() < deadline) {
    let tabs = [];
    try { tabs = await extApi.tabs.query({}); } catch (_) { tabs = []; }
    const found = tabs.find((t) => {
      if (!t || t.id == null || t.id === sourceTabId) return false;
      if (!/^https?:/i.test(String(t.url || ''))) return false;
      if (isSystemUrl(t.url)) return false;
      if (t.openerTabId === sourceTabId) return true;
      /* Without a baseline (worker restarted mid-run) only `openerTabId` is
       * evidence — never "some tab exists that we did not record". */
      return baseline.size > 0 && !baseline.has(t.id);
    });
    if (found) return found;
    await new Promise((r) => setTimeout(r, 500));
  }
  return null;
}

async function followExternalApply(sourceTabId, payload) {
  const o = payload || {};
  if (sourceTabId == null) return { ok: false, error: 'no source tab to follow' };
  const mode = ['fill-only', 'fill-and-step', 'full'].includes(o.mode) ? o.mode : 'full';
  const settings = await St.getSettings();

  const waitMs = Math.max(1500, Math.min(30000, Number(o.waitMs) || 12000));
  const found = await findNewApplyTab(sourceTabId, waitMs);
  if (!found) {
    /* Not an error entry: the page itself is still on screen and explains the
     * dead Apply click. Filing here too would double-report it. */
    return {
      ok: false,
      error: `no new tab appeared after clicking Apply within ${Math.round(waitMs / 1000)}s — the site may have opened the form in this tab, or the click did nothing`,
    };
  }

  const ready = await waitForTabReady(found.id, 30000);
  if (!ready.ok) {
    const error = `the new application tab never finished loading — ${ready.error}`;
    await fileQueueError(found.url || '', error, 'apply.external: waitForTabReady');
    return { ok: false, error };
  }
  const tab = ready.tab || found;
  const url = tab.url || found.url || '';
  const board = JobBoards.boardFor(url);

  /* The employer site is a different board, so the allow/block list is checked
   * against *it*, exactly as it would be for a normal run. */
  const allowed = JobBoards.applyAllowed(settings.autopilot || {}, board.id);
  if (!allowed.ok) {
    await fileQueueError(url, allowed.reason, 'apply.external: the employer site is on the allow/block list');
    return { ok: false, error: `${allowed.reason} (${JobBoards.normalizeHost(url)})` };
  }
  const host = JobBoards.normalizeHost(url);
  const blocked = (settings.blockedSites || []).some((b) => {
    const blk = String(b).trim().toLowerCase();
    return blk && (host === blk || host.endsWith('.' + blk) || host.includes(blk));
  });
  if (blocked) {
    const error = `${host} is on the block list — allow it again from the popup to run here`;
    await fileQueueError(url, error, 'apply.external: blocked site');
    return { ok: false, error };
  }

  const injection = await ensureContentInTab(found.id);
  if (!injection.ok) {
    const error = `the extension could not inject into the new application tab — ${injection.error}`;
    await fileQueueError(url, error, 'apply.external: ensureContentInTab');
    return { ok: false, error };
  }

  await noteRunStart(found.id);
  /* The posting that sent us here, so the tracker records the job rather than
   * the employer page's heading. */
  const job = o.job || {};
  const jobContext = {
    title: String(job.title || '').slice(0, 300),
    company: String(job.company || '').slice(0, 200),
    location: String(job.location || '').slice(0, 200),
    url: String(job.url || '').slice(0, 800),
  };
  /*
   * Fire and forget: a real application can take minutes, and an MV3 service
   * worker must not hold a message channel open that long. The tab reports its
   * own progress/finish (autopilot-progress / autopilot-finished), which is
   * what the popup, the run history and the tracker already listen for.
   */
  Promise.resolve(extApi.tabs.sendMessage(found.id, {
    type: 'autopilot-start',
    payload: { mode, force: true, jobContext },
  })).then((res) => {
    broadcast({ type: 'autopilot-run-progress', payload: Object.assign({ tabId: found.id, url, title: tab.title, external: true, board: board.id }, res || {}) });
  }).catch((e) => {
    fileQueueError(url, `the external application tab refused the run — ${(e && e.message) || e}`, 'apply.external: autopilot-start failed').catch(() => {});
  });

  broadcast({ type: 'autopilot-external', payload: { sourceTabId, tabId: found.id, url, host, mode } });
  return { ok: true, tabId: found.id, url, host, title: String(tab.title || '').slice(0, 300), mode, board: board.id };
}

async function startAutoApplying(opts) {
  const o = opts || {};
  const settings = await St.getSettings();
  const ap = settings.autopilot || {};
  const mode = o.mode || ap.mode || 'fill-and-step';
  const cfg = searchConfig(settings);
  /* One page, page 1, job by job (lib/searchurl.js). `openSearchPage: false`
   * keeps the older flow: open the saved job pages, then treat every match as
   * a tab. */
  const onePage = cfg.enabled !== false && cfg.openSearchPage !== false;

  // 1. Read every tab — records the job pages it finds (St.saveJob).
  const scan = await scanAllTabs({});
  const jobTabsOpen = scan.tabs.filter((t) => t.jobPage && t.tabId != null).length;

  // 1a. The one page: the configured search, forced to page 1. This is the
  //     only tab the run opens for itself here — never one per posting.
  const searchTab = onePage ? await ensureSearchTab(settings, o) : { ok: false };

  // 1b. Read THAT page and match it against the CV. With the one-page flow off,
  //     `o.searchTabId` narrows it to the tab the popup was opened on;
  //     otherwise every open results page counts.
  const search = await collectSearchMatches(settings, {
    tabId: searchTab && searchTab.ok ? searchTab.tabId : (o.searchTabId != null ? o.searchTabId : null),
  });
  if (onePage && searchTab && !searchTab.ok && searchTab.error) {
    search.errors.push({ tabId: searchTab.tabId || null, url: searchTab.url || '', error: searchTab.error });
  }
  for (const m of search.matched) {
    await St.saveJob({
      url: m.url,
      title: m.title,
      company: m.company,
      location: m.location,
      board: m.board,
      host: JobBoards.normalizeHost(m.url),
      status: 'matched',
    }).catch(() => {});
  }

  let opened = [];
  let unopened = [];
  let missing = 0;
  let results = [];
  let skipped = [];
  let autoEnabled = false;
  let reason = '';

  if (onePage) {
    /* 2. Job by job from the page that is already open: one posting tab at a
     *    time, applied to and closed again before the next one starts. */
    const seq = await runPostingsSequentially(settings, search.matched, mode);
    opened = seq.opened;
    unopened = seq.unopened;
    results = seq.results;
    autoEnabled = !!seq.autoEnabled;
    if (!results.length) {
      reason = search.errors.length
        ? search.errors[0].error
        : `none of the ${search.cards || 0} posting(s) on your search page matched your CV`;
    }
  } else {
    // 2. (one-page flow off) Open the CV matches + saved job pages that aren't
    //    open, so a run can start from the popup or a fresh browser.
    const wantOpen = o.openSaved !== undefined ? !!o.openSaved : ap.openSavedTabs !== false;
    const jobs = await St.getJobs();
    /* Only single postings (or their forms). A results page saved by an older
     * build is not a page to reopen: it is somebody's old filter state, and it
     * comes back as "No results found" in a tab the user never asked for. */
    const jobish = (jobs || []).filter((j) => {
      const url = String((j && j.url) || '');
      if (!url) return false;
      return JobBoards.isOpenableJobPage(url);
    });
    const openNow = new Set(scan.tabs.map((t) => tabUrlKey(t.url)));
    /* Matches first: they are the postings the user actually asked about, so
     * they must win the per-run opening cap over older saved pages. */
    const queue = [];
    const queued = new Set();
    for (const m of search.matched) {
      const key = tabUrlKey(m.url);
      if (!key || queued.has(key) || openNow.has(key)) continue;
      queued.add(key);
      queue.push({ url: m.url, title: m.title, company: m.company });
    }
    const missingJobs = wantOpen ? jobish.filter((j) => !openNow.has(tabUrlKey(j.url)) && !queued.has(tabUrlKey(j.url))) : [];
    missing = missingJobs.length;
    const savedCap = Math.max(0, Number(o.maxOpen != null ? o.maxOpen : (ap.maxOpenPerRun != null ? ap.maxOpenPerRun : 3)) || 0);
    const cap = Math.max(
      Math.min(queue.length, searchConfig(settings).maxJobsPerRun),
      savedCap
    );
    const res = await openMissingJobTabs(queue.concat(missingJobs), Math.max(0, cap));
    opened = res.opened;
    unopened = res.unopened;

    // 3. Run the queue over every eligible job tab (the opened ones included),
    //    with the CV matches first so the per-run cap can never squeeze them out.
    const matchedKeys = new Set(search.matched.map((m) => tabUrlKey(m.url)));
    const priorityTabIds = opened
      .filter((x) => x && x.ok && x.tabId != null && matchedKeys.has(tabUrlKey(x.url)))
      .map((x) => x.tabId);
    const run = await runAutopilotOnTabs({
      mode,
      userInitiated: true,
      maxTabs: ap.maxTabsPerRun,
      priorityTabIds,
    });
    results = run.results || [];
    skipped = run.skipped || [];
    autoEnabled = !!run.autoEnabled;
    reason = run.reason || '';
  }

  /* Attach the match that caused each run, so the popup can show
   * "B2B Sales Manager · 78 · title matches sales" next to the outcome. */
  const byTabId = new Map();
  const byUrl = new Map();
  for (const m of search.matched) {
    byUrl.set(tabUrlKey(m.url), m);
    const openTab = opened.find((x) => x && x.ok && tabUrlKey(x.url) === tabUrlKey(m.url));
    if (openTab && openTab.tabId != null) byTabId.set(openTab.tabId, m);
  }
  for (const r of results) {
    const m = byTabId.get(r.tabId) || byUrl.get(tabUrlKey(r.url));
    if (m) {
      r.match = { score: m.score, reason: m.reason, family: m.family, easyApply: !!m.easyApply };
      r.title = r.title || m.title;
    }
  }

  return {
    ok: true,
    mode,
    /* Which build produced this report. A browser still running the previous
     * unpacked build answers without it (and with the old all-tabs rows), so
     * "did my reload take?" is answerable from the report itself. */
    build: (() => {
      try {
        return (extApi.runtime.getManifest && extApi.runtime.getManifest().version) || '';
      } catch (_) {
        return '';
      }
    })(),
    ran: results.length,
    considered: results.length + skipped.length,
    failed: results.filter((r) => r.ok === false).length,
    awaitingUser: results.filter((r) => r.awaitingUser).length,
    autoEnabled,
    results,
    skipped,
    reason,
    tabs: scan.tabs,
    scannedTabs: scan.tabs.length,
    jobTabsOpen,
    jobsSaved: scan.jobsSaved,
    savedJobsMissing: missing,
    openedTabs: opened,
    unopenedSavedJobs: unopened,
    search,
    searchTab: onePage && searchTab && searchTab.ok
      ? {
        tabId: searchTab.tabId,
        url: searchTab.url,
        created: !!searchTab.created,
        navigated: !!searchTab.navigated,
        adopted: !!searchTab.adopted,
        board: searchTab.board || '',
      }
      : null,
  };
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

/*
 * Commands the desktop console can hand to the browser.
 *
 * The console cannot reach the extension directly, so it queues one command on
 * the bridge (`POST /command`) and the browser polls for it. A one-minute alarm
 * is the floor MV3 allows for a sleeping service worker; a poll also happens
 * every time the console is touched (health check, sync), so pressing the button
 * in the console while the browser is awake is picked up straight away.
 */
let lastBridgePollAt = 0;
let lastCommandId = '';

async function bridgePollCommands(force) {
  const now = Date.now();
  if (!force && now - lastBridgePollAt < 4000) return { ok: true, skipped: 'polled a moment ago' };
  lastBridgePollAt = now;

  const res = await bridgeFetch('GET', '/command');
  if (!res.ok) return res; // console not running — the normal case
  const command = res.data && res.data.command;
  if (!command || !command.id || command.id === lastCommandId) return { ok: true, command: null };
  lastCommandId = command.id;

  if (command.type !== 'autopilot.start-run') {
    await bridgeFetch('POST', '/command-result', {
      id: command.id,
      result: { ok: false, error: `the browser does not know the command "${command.type}"` },
    });
    return { ok: true, ran: false };
  }

  let result;
  try {
    result = await startAutoApplying(command.payload || {});
  } catch (e) {
    result = { ok: false, error: (e && e.message) || String(e) };
  }
  await bridgeFetch('POST', '/command-result', { id: command.id, result });
  return { ok: true, ran: true, result };
}

try {
  if (extApi.alarms && extApi.alarms.create) {
    extApi.alarms.create('jobhunter-bridge-poll', { periodInMinutes: 1 });
    extApi.alarms.onAlarm.addListener((alarm) => {
      if (!alarm || alarm.name !== 'jobhunter-bridge-poll') return;
      bridgePollCommands(true).catch(() => {});
    });
  }
} catch (_) {
  /* Firefox without the alarms permission — the poll still runs on demand. */
}

/*
 * Housekeeping on every worker start: drop stored rows that are not postings
 * (results pages saved by an earlier build — reopening one produced a mystery
 * tab reading "No results found") and collapse rows that differ only by
 * tracking params, so one posting is opened once.
 */
try {
  if (St && typeof St.pruneSavedJobs === 'function') {
    St.pruneSavedJobs().then((r) => {
      if (r && (r.removed || r.merged)) broadcast({ type: 'jobs-pruned', payload: r });
    }).catch(() => {});
  }
} catch (_) {
  /* Never let cleanup stop the worker from starting. */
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
    /* One press: read every tab → record job pages → open the saved ones that
     * aren't open → run the autopilot queue over them. */
    case 'autopilot.start-run':
      startAutoApplying(msg.payload).then(sendResponse).catch((e) => sendResponse({ ok: false, error: String(e) }));
      return true;
    /*
     * "Apply to matching jobs": the same one-press flow, but it starts from a
     * results list (LinkedIn/Indeed). It reads that page, matches the postings
     * to the CV and opens each match as its own tab.
     */
    case 'autopilot.search-run': {
      const payload = Object.assign({}, msg.payload || {});
      if (payload.tabId != null && payload.searchTabId == null) payload.searchTabId = payload.tabId;
      startAutoApplying(payload).then(sendResponse).catch((e) => sendResponse({ ok: false, error: String(e) }));
      return true;
    }
    /* Read-only preview: what would be applied to, and why the rest is skipped. */
    case 'search.preview':
      (async () => {
        const settings = await St.getSettings();
        const plan = await collectSearchMatches(settings, { tabId: (msg.payload || {}).tabId });
        return Object.assign({ ok: true }, plan);
      })().then(sendResponse).catch((e) => sendResponse({ ok: false, error: String(e) }));
      return true;
    /* The page clicked Apply and no form appeared in its own tab — follow the
     * employer tab the site opened and run the same autopilot there. */
    case 'apply.external':
      followExternalApply(sender.tab && sender.tab.id, msg.payload).then(sendResponse).catch((e) => sendResponse({ ok: false, error: String(e) }));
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

        await noteRunStart(tabId);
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
      if (tabId != null) {
        lastProgress.delete(tabId);
        runBaselines.delete(tabId);
      }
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
      bridgeFetch('GET', '/health').then((r) => {
        /* Touching the console is also a good moment to pick up a command the
         * user queued there — no need to wait for the next alarm. */
        if (r && r.ok) bridgePollCommands(true).catch(() => {});
        sendResponse(r);
      });
      return true;
    case 'bridge.pollCommands':
      bridgePollCommands(true).then(sendResponse).catch((e) => sendResponse({ ok: false, error: String(e) }));
      return true;
    case 'sync.push':
      (async () => {
        const bundle = await St.exportAll();
        return bridgeFetch('POST', '/sync', bundle);
      })().then((r) => {
        bridgePollCommands(true).catch(() => {});
        sendResponse(r);
      }).catch((e) => sendResponse({ ok: false, error: String(e) }));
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
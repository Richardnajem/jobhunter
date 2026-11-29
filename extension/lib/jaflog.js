/*
 * Shared persistent logger for all content-script contexts.
 *
 * The rest of the extension logs through content.js's jafLog(), but that
 * helper is private to the orchestrator — detector.js (the fill engine)
 * could only console.warn(), so every "SKIP: …" reason it produced was
 * invisible in the Settings → Logs tab. This module gives every context a
 * single fire-and-forget logger that mirrors to the console AND appends to
 * the jafLogs storage ring buffer (via StorageLib when loaded, falling back
 * to a raw chrome.storage write when it isn't).
 *
 * Load order: after lib/api.js + lib/storage.js, before any consumer.
 * Exposes globalThis.JafLog with .info .ok .skip .error .raw
 */
(function () {
  'use strict';

  const LEVELS = ['info', 'ok', 'skip', 'error'];
  /*
   * A `skip` is an explanation, not a failure — "already filled", "no value in
   * the profile", "pass-2 filled 0" happen on every single page. They used to go
   * to `console.warn`, which is exactly what the browser's extension Errors
   * panel collects: the panel filled with normal fill notes and the real errors
   * were buried in them (the user's screenshot). `debug` keeps the line in
   * DevTools and in the Logs tab (`skip` is still stored) without filing it as a
   * browser-level problem.
   */
  const CONSOLE_FN = { info: 'info', ok: 'info', skip: 'debug', error: 'error' };

  /* Simple in-window rate limiter so a pathological page can't flood
   * storage with hundreds of identical entries in one scan. */
  const recent = new Map(); // msg -> last ts
  const RATE_MS = 4000;
  const MAX_BUFFERED = 200;

  let queue = [];
  let flushing = false;

  function storageAppend(entry) {
    try {
      if (globalThis.StorageLib && StorageLib.appendJafLog) {
        return StorageLib.appendJafLog(entry);
      }
      const api = globalThis.extApi || globalThis.chrome || globalThis.browser;
      if (api && api.storage && api.storage.local) {
        return api.storage.local.get(['jafLogs']).then((r) => {
          const list = Array.isArray(r.jafLogs) ? r.jafLogs : [];
          list.push({ ts: Date.now(), level: entry.level, msg: entry.msg });
          while (list.length > 300) list.shift();
          return api.storage.local.set({ jafLogs: list });
        }).catch(() => {});
      }
    } catch (_) {}
    return Promise.resolve();
  }

  function flush() {
    if (flushing || !queue.length) return;
    flushing = true;
    const batch = queue.slice();
    queue = [];
    (async () => {
      for (const entry of batch) await storageAppend(entry);
      flushing = false;
      if (queue.length) flush();
    })();
  }

  /*
   * Structured failure filing. A bare "SKIP: next button did nothing" line
   * tells the user *that* something broke; this also says *where* and lets the
   * Errors tab group repeats by (host, stage, message). Autopilot stages use
   * this so learning (lib/learning.js) can later tie a lesson to the error it
   * fixed.
   */
  function fileError(stage, message, detail) {
    try {
      if (redacted > 0) return Promise.resolve(null); // never file a credential-fill failure with its values
      const St = globalThis.StorageLib;
      const host = (() => {
        try { return (globalThis.location && location.hostname) || ''; } catch (_) { return ''; }
      })();
      if (St && St.recordError) {
        return St.recordError({
          level: 'error',
          stage: String(stage || 'unknown'),
          host,
          url: (() => { try { return location.href; } catch (_) { return ''; } })(),
          message: String(message == null ? '' : message).slice(0, 500),
          detail: detail == null ? '' : String(detail),
        }).catch(() => null);
      }
    } catch (_) {}
    return Promise.resolve(null);
  }

  /*
   * Credential redaction.
   *
   * A password typed into a page must never reach the log ring buffer. The fill
   * engine logs "OK: set to \"<value>\"", so a vault sign-in wrote the password
   * into chrome.storage.local as plaintext (caught by tools/e2e-login.js).
   * While a credential fill is running, every log line is reduced to a marker:
   * the secret cannot leak through a line that nobody thought to audit.
   */
  let redacted = 0;

  function redact(text) {
    return redacted > 0 ? '[redacted: credential fill in progress]' : text;
  }

  function withRedaction(fn) {
    redacted++;
    try {
      return fn();
    } finally {
      redacted--;
    }
  }

  function log(level, msg) {
    const text = redact(String(msg == null ? '' : msg));
    try { (console[CONSOLE_FN[level]] || console.log)('[JAF]', text); } catch (_) {}
    if (!LEVELS.includes(level)) return;
    const now = Date.now();
    const last = recent.get(text);
    if (last && now - last < RATE_MS) return; // duplicate flood guard
    recent.set(text, now);
    if (recent.size > 400) {
      // Drop the oldest half to keep the map bounded.
      const keys = Array.from(recent.keys()).slice(0, 200);
      for (const k of keys) recent.delete(k);
    }
    if (queue.length >= MAX_BUFFERED) queue.shift(); // drop oldest, keep newest
    queue.push({ level, msg: text, ts: now });
    flush();
  }

  globalThis.JafLog = {
    info: (m) => log('info', m),
    ok: (m) => log('ok', m),
    skip: (m) => log('skip', m),
    error: (m) => log('error', m),
    /* fail(stage, message, detail) → logs the error AND files it in the
     * structured error store for the Errors tab. */
    fail: (stage, message, detail) => {
      log('error', message);
      return fileError(stage, message, detail);
    },
    fileError,
    raw: log,
    /* Run fn() with logging redacted — used around credential fills. */
    withRedaction,
    get isRedacting() { return redacted > 0; },
  };
})();

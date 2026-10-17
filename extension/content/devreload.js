/*
 * DEV ONLY — page-side half of the auto-reload helper. Ships in the package
 * but only activates when the build wrote a `.devreload` marker
 * (scripts/build.js --dev, used by `npm run dev` / dev.bat). Inert otherwise.
 *
 * Handshake with the service worker (no network requests, no extra perms):
 *  1. On startup the page sends `dev-hello`.
 *     - answered with { dev:true }  → dev build, start pinging
 *     - answered with { dev:false } → production build, never bother again
 *     - no listener (prod not loaded / no responder) → treat as non-dev
 *  2. While dev: ping every 1s. When the extension reloads, the old content
 *     script's context is invalidated — the ping throws. Do NOT location.reload()
 *     (that wipes filled job-application fields). The new service worker
 *     re-injects content scripts into existing tabs instead.
 */
(function () {
  'use strict';

  if (window.top !== window) return;
  if (window.__jafDevReload) return;
  window.__jafDevReload = true;

  let devMode = false;
  let pingTimer = null;

  function stopWatching() {
    if (pingTimer) {
      clearInterval(pingTimer);
      pingTimer = null;
    }
    try {
      console.info('[JobHunter dev] extension context gone — leaving this page as-is so filled fields stay');
    } catch (e) {}
  }

  function ping() {
    try {
      extApi.runtime
        .sendMessage({ type: 'dev-ping' })
        .then((resp) => {
          if (devMode && (!resp || !resp.ok)) stopWatching();
        })
        .catch(() => {
          if (devMode) stopWatching();
        });
    } catch (e) {
      if (devMode) stopWatching();
    }
  }

  // Step 1: ask the SW whether this is a dev build.
  try {
    extApi.runtime
      .sendMessage({ type: 'dev-hello' })
      .then((resp) => {
        if (resp && resp.dev) {
          devMode = true;
          pingTimer = setInterval(ping, 1000);
        }
      })
      .catch(() => {}); // no responder → not a dev build
  } catch (e) {
    /* no extension context — nothing to do */
  }
})();

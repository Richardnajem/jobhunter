/*
 * DEV ONLY — auto-reload helper. Ships in the package but only activates
 * when the build wrote a `.devreload` marker (scripts/build.js --dev, used
 * by `npm run dev` / dev.bat). Inert in production builds.
 *
 * Service worker side:
 *  - answers the page's `dev-hello` handshake ({ dev:true/false });
 *  - answers `dev-ping` ticks (pages no longer refresh themselves);
 *  - watches the loaded package directory (chrome.runtime.getPackageDirectory
 *    Entry) for the marker file's mtime changing — that's what happens when
 *    `scripts/watch.js` rebuilds dist/extension — and reloads the extension
 *    once changes settle (with a cooldown so save storms don't reload often);
 *  - after this SW starts, re-injects content scripts into open tabs without
 *    reloading the page, so filled form values are kept.
 *
 * reload() wipes this SW and restarts it fresh: watchers re-arm on startup
 * and existing tabs get scripts re-injected (no location.reload).
 */
(function () {
  'use strict';

  let active = false;

  /* Re-inject exactly what the manifest declares (this copy was missing
   * lib/models.js, lib/jobboards.js, lib/learning.js and content/autopilot.js,
   * so a hot reload left the page without the autopilot at all). */
  const CONTENT_FILES = globalThis.jafContentScriptFiles
    ? globalThis.jafContentScriptFiles()
    : ['lib/api.js', 'lib/schema.js', 'lib/storage.js', 'content/detector.js', 'content/widget.js', 'content/content.js', 'content/devreload.js'];

  function isInjectableUrl(url) {
    if (!url) return false;
    return url.startsWith('http://') || url.startsWith('https://');
  }

  async function reinjectTab(tabId) {
    try {
      await extApi.scripting.executeScript({
        target: { tabId, allFrames: true },
        func: () => {
          window.__jafLoaded = false;
          window.__jafDevReload = false;
        },
      });
    } catch (e) {}
    try {
      await extApi.scripting.executeScript({
        target: { tabId, allFrames: true },
        files: CONTENT_FILES,
      });
    } catch (e) {}
  }

  async function reinjectOpenTabs() {
    try {
      const tabs = await extApi.tabs.query({});
      for (const tab of tabs) {
        if (!tab || !tab.id || !isInjectableUrl(tab.url)) continue;
        await reinjectTab(tab.id);
      }
    } catch (e) {
      /* tabs/scripting unavailable — stay quiet */
    }
  }

  // MV3 service workers have no sync XHR — probe the marker with fetch.
  (async () => {
    try {
      const res = await fetch(extApi.runtime.getURL('.devreload'));
      active = res.ok;
    } catch (e) {
      active = false;
    }
    if (active) start();
  })();

  function start() {
    const POLL_MS = 1500;
    const SETTLE_POLLS = 6; // marker must stay dirty this many polls (~9s of quiet)
    const MIN_RELOAD_GAP_MS = 60000; // don't reload the extension more often than this
    let lastStamp = 0;
    let dirtyPolls = 0;
    let checking = false;
    let lastReloadAt = 0;

    // Give the SW a moment to finish booting, then put scripts back on
    // already-open pages without wiping their form state.
    setTimeout(() => {
      reinjectOpenTabs();
    }, 400);

    async function checkOnce() {
      if (checking) return;
      checking = true;
      try {
        const root = await new Promise((resolve, reject) => {
          extApi.runtime.getPackageDirectoryEntry((dir) => {
            if (extApi.runtime.lastError) reject(extApi.runtime.lastError);
            else resolve(dir);
          });
        });
        const entry = await new Promise((resolve, reject) => {
          root.getFile('.devreload', {}, resolve, reject);
        });
        const stamp = await new Promise((resolve) => {
          entry.getMetadata((meta) => {
            resolve((meta && meta.modificationTime && meta.modificationTime.getTime()) || 0);
          });
        });
        if (!lastStamp) {
          lastStamp = stamp; // baseline only — never reload on startup
        } else if (stamp !== lastStamp) {
          dirtyPolls += 1;
          if (dirtyPolls >= SETTLE_POLLS) {
            lastStamp = stamp;
            dirtyPolls = 0;
            if (Date.now() - lastReloadAt >= MIN_RELOAD_GAP_MS) {
              lastReloadAt = Date.now();
              extApi.runtime.reload(); // nukes this SW; pages stay, scripts re-inject
              return;
            }
            // Inside cooldown: swallow this rebuild so save storms don't
            // wipe / re-inject constantly. Next distinct save can retry.
          }
        } else {
          dirtyPolls = 0;
        }
      } catch (e) {
        /* package dir unavailable — stay quiet */
      } finally {
        checking = false;
      }
    }

    setInterval(checkOnce, POLL_MS);
  }

  // Handshake + ping responders (live in all builds; harmless when !active).
  extApi.runtime.onMessage.addListener((msg, sender, sendResponse) => {
    if (msg && msg.type === 'dev-hello') {
      sendResponse({ dev: active });
      return false;
    }
    if (msg && msg.type === 'dev-ping') {
      sendResponse({ ok: true, t: Date.now() });
      return false;
    }
    return false;
  });
})();

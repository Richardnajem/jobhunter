/*
 * Production self-update reloader (service worker side).
 *
 * The extension is loaded unpacked in Opera GX / Chrome / Edge. The browser
 * never updates an unpacked extension by itself, so the local updater
 * (tools/auto-update.js) downloads the newest GitHub release zip, replaces the
 * files in the loaded folder, and writes a `.update` marker holding the new
 * version.
 *
 * This helper polls that marker. When the marker names a version different
 * from the one this worker is running, it calls runtime.reload() so the browser
 * loads the new files from disk. After the reload the marker matches the
 * running version, so it does not reload again. On that first start after an
 * update it re-injects the content scripts into open tabs without refreshing
 * the page, so filled form fields are kept.
 *
 * Inert in a normal build: no marker, no work.
 */
(function () {
  'use strict';

  if (typeof extApi === 'undefined' || !extApi || !extApi.runtime) return;

  const VERSION = (extApi.runtime.getManifest && extApi.runtime.getManifest().version) || '';
  if (!VERSION) return;

  const CONTENT_FILES = globalThis.jafContentScriptFiles ? globalThis.jafContentScriptFiles() : [];
  const POLL_MS = 60000;

  let checking = false;

  function markerUrl() {
    try {
      return extApi.runtime.getURL('.update');
    } catch (_) {
      return '';
    }
  }

  async function readMarker() {
    const url = markerUrl();
    if (!url) return '';
    try {
      const res = await fetch(url, { cache: 'no-store' });
      if (!res || !res.ok) return '';
      const text = String(await res.text()).trim();
      return text.split(/\s+/)[0] || '';
    } catch (_) {
      return '';
    }
  }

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
    } catch (_) {}
    try {
      await extApi.scripting.executeScript({
        target: { tabId, allFrames: true },
        files: CONTENT_FILES,
      });
    } catch (_) {}
  }

  async function reinjectOpenTabs() {
    if (!CONTENT_FILES.length) return;
    try {
      const tabs = await extApi.tabs.query({});
      for (const tab of tabs) {
        if (!tab || !tab.id || !isInjectableUrl(tab.url)) continue;
        await reinjectTab(tab.id);
      }
    } catch (_) {}
  }

  // Once per installed version: if this build came from the updater, put the
  // new content scripts into already-open tabs (pages stay, no form wipe).
  async function maybeReinject() {
    const marker = await readMarker();
    if (!marker || marker !== VERSION) return;
    const key = 'selfUpdateReinjected';
    try {
      const got = await extApi.storage.session.get(key);
      if (got && got[key] === VERSION) return;
      await extApi.storage.session.set({ [key]: VERSION });
    } catch (_) {
      // storage.session unavailable: still re-inject once for this worker boot
    }
    await reinjectOpenTabs();
  }

  async function checkOnce() {
    if (checking) return;
    checking = true;
    try {
      const marker = await readMarker();
      if (marker && marker !== VERSION) {
        // New files are already on disk; reload this extension to run them.
        extApi.runtime.reload();
      }
    } finally {
      checking = false;
    }
  }

  maybeReinject();
  setInterval(checkOnce, POLL_MS);
})();

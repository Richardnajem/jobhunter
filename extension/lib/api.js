/*
 * Cross-browser API shim. Works in Chrome, Edge, and Firefox.
 * Load this file first in every context that uses extApi.
 */
(function () {
  'use strict';
  const hasBrowser = typeof browser !== 'undefined' && browser && browser.runtime;
  globalThis.extApi = hasBrowser ? browser : (typeof chrome !== 'undefined' ? chrome : null);
})();

/*
 * The files a content script needs — read from the manifest itself.
 *
 * This list was hand-copied into background.js, popup.js and lib/devreload.js,
 * and all three drifted away from the manifest. The popup was the dangerous one:
 * it injected 7 of the 13 files, so the on-demand injection behind
 * "…or refresh if needed" loaded content/content.js *without* lib/jaflog.js and
 * the page died with `jafLog is not defined`. A dead content script looks like
 * an empty tab: 0 counters, no toolbar, and the popup cheerfully saying
 * "Ready — click Autofill this page".
 *
 * Reading manifest.content_scripts[].js makes that impossible: one place to add
 * a file, no copies to forget. The fallback is for contexts with no manifest
 * (plain Node tests); test/content-files.test.js fails if it drifts from the
 * real manifest.
 */
/*
 * One rule for "never run on these sites".
 *
 * The list is a textarea, so people paste real URLs ("https://mail.google.com/
 * mail/u/0") as often as bare hosts. Comparing that string to a hostname can
 * never match, so the block was silently ignored — exactly the promise this
 * feature makes. Normalise the entry to a host and match it exactly, as a
 * parent domain, or (for a bare word like "workable") as one of the host's
 * labels. Substring matching is deliberately gone: it blocked innocent hosts
 * (an entry of "app" hit "apply.workable.com").
 */
globalThis.jafBlockedHostMatch = function jafBlockedHostMatch(host, list) {
  const self = String(host || '').trim().toLowerCase().replace(/^www\./, '');
  if (!self) return false;
  for (const raw of (list || [])) {
    const entry = String(raw || '').trim().toLowerCase();
    if (!entry) continue;
    const blk = entry
      .replace(/^[a-z][a-z0-9+.-]*:\/\//, '')
      .split('/')[0]
      .split('?')[0].split('#')[0]
      .split(':')[0]
      .replace(/^www\./, '');
    if (!blk) continue;
    if (self === blk || self.endsWith('.' + blk)) return true;
    if (blk.indexOf('.') === -1 && self.split('.').includes(blk)) return true;
  }
  return false;
};

globalThis.jafContentScriptFiles = function jafContentScriptFiles() {
  const FALLBACK = [
    'lib/api.js',
    'lib/schema.js',
    'lib/storage.js',
    'lib/jaflog.js',
    'lib/prompt.js',
    'lib/models.js',
    'lib/jobboards.js',
    'lib/jobcontext.js',
    'lib/learning.js',
    'content/detector.js',
    'content/widget.js',
    'content/content.js',
    'content/autopilot.js',
    'content/devreload.js',
  ];
  try {
    const api = globalThis.extApi;
    const manifest = api && api.runtime && api.runtime.getManifest ? api.runtime.getManifest() : null;
    const list = [];
    for (const entry of ((manifest && manifest.content_scripts) || [])) {
      for (const file of (entry.js || [])) {
        if (typeof file === 'string' && file && !list.includes(file)) list.push(file);
      }
    }
    if (list.length) return list;
  } catch (_) {
    /* fall through to the static list */
  }
  return FALLBACK.slice();
};
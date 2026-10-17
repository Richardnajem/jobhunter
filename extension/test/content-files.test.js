'use strict';

/*
 * The on-demand injection list must come from the manifest.
 *
 * Regression guard for a real bug: the popup kept its own copy of the content
 * script list and it had drifted — it injected 7 of the 13 files, so
 * content/content.js ran without lib/jaflog.js and threw `jafLog is not
 * defined`. The page was then left with no content script at all, which shows up
 * as the popup rendering 0 counters and "Ready — click Autofill this page" on a
 * page that is in fact broken.
 */

const { test, beforeEach } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');

const manifest = JSON.parse(fs.readFileSync(path.join(__dirname, '..', 'manifest.json'), 'utf8'));
const MANIFEST_JS = [...new Set(manifest.content_scripts.flatMap((c) => c.js))];

/* api.js is a plain script; load it fresh with a chosen runtime mock. */
function loadApi(getManifest) {
  delete require.cache[require.resolve('../lib/api.js')];
  delete globalThis.jafContentScriptFiles;
  globalThis.extApi = null;
  globalThis.chrome = getManifest ? { runtime: { getManifest } } : {};
  require('../lib/api.js');
  return globalThis.jafContentScriptFiles;
}

beforeEach(() => {
  delete globalThis.jafContentScriptFiles;
  delete globalThis.extApi;
});

test('the injected list is exactly the manifest content_scripts list', () => {
  const files = loadApi(() => manifest)();
  assert.deepEqual(files, MANIFEST_JS);
});

test('the static fallback has not drifted from the manifest', () => {
  // No manifest available (plain Node) → the fallback list is used, and it has
  // to match, or the fallback silently re-creates the original bug.
  const fallback = loadApi(null)();
  assert.deepEqual(fallback, MANIFEST_JS);
});

test('the list carries every file content.js needs, in dependency order', () => {
  const files = loadApi(() => manifest)();
  const required = [
    'lib/jaflog.js',      // jafLog()  — content.js logs at load
    'lib/jobboards.js',   // JobBoards — board detection
    'lib/learning.js',    // LearningLib — lessons/errors
    'lib/models.js',      // ModelLib
    'content/autopilot.js',
  ];
  for (const file of required) assert.ok(files.includes(file), `${file} must be injected`);
  assert.equal(files[0], 'lib/api.js', 'api.js defines extApi and the list itself');
  assert.ok(files.indexOf('lib/jaflog.js') < files.indexOf('content/content.js'));
});

test('duplicate entries across content_scripts blocks are collapsed', () => {
  const files = loadApi(() => ({
    content_scripts: [
      { js: ['lib/api.js', 'content/content.js'] },
      { js: ['content/content.js', 'lib/jaflog.js'] },
    ],
  }))();
  assert.deepEqual(files, ['lib/api.js', 'content/content.js', 'lib/jaflog.js']);
});

test('an unusable manifest still yields a non-empty list', () => {
  for (const bad of [() => ({ content_scripts: [{ js: [] }] }), () => { throw new Error('no manifest'); }]) {
    const files = loadApi(bad)();
    assert.ok(files.length > 0, 'injection must not be attempted with an empty list');
    assert.ok(files.includes('content/content.js'));
  }
});

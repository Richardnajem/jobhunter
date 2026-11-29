#!/usr/bin/env node
/*
 * E2E runner: field-detection matrix + AI fill pipeline.
 *
 *   node scripts/e2e.js        → Chrome (default)
 *   node scripts/e2e.js --gx   → Opera GX specifically
 *
 * Each suite builds dist/extension itself, loads it unpacked into a throwaway
 * browser profile, and exits non-zero if any check fails.
 */
'use strict';

const fs = require('fs');
const path = require('path');
const { spawnSync } = require('child_process');

const ROOT = path.join(__dirname, '..');
const OPERA_GX = 'C:/Users/richa/AppData/Local/Programs/Opera GX/opera.exe';

const SUITES = [
  'tools/e2e-field-matrix.js', // detection: every field type detected + filled
  'tools/e2e-autopilot.js',    // autopilot: submit gate, all-tabs scan, learning
  'tools/e2e-auto-apply.js',   // one press: scan tabs → open saved job pages → apply
  'tools/e2e-search-apply.js', // search results → CV matches → Easy Apply / external apply (needs openssl)
  'tools/e2e-one-page.js',     // one search page at page 1 → jobs worked one at a time (needs openssl)
  'tools/e2e-ai-test.js',      // AI: open/checkbox/radio/dropdown/number answers
  'tools/e2e-login.js',        // login walls + credential vault (never logs a secret)
  'tools/e2e-storage-health.js', // a failed save reaches the worker, Settings → Data and the popup
];

const useGx = process.argv.includes('--gx');
const browser = useGx ? OPERA_GX : process.env.CHROME_PATH || undefined;

if (useGx && !fs.existsSync(browser)) {
  console.error(`Opera GX not found at: ${browser}`);
  console.error('Install Opera GX or edit scripts/e2e.js to set the correct path.');
  process.exit(1);
}

console.log(`\n🚀  E2E suites → ${useGx ? 'Opera GX' : browser || 'Chrome (system default)'}\n`);

let failed = false;
for (const suite of SUITES) {
  const r = spawnSync(process.execPath, [path.join(ROOT, suite)], {
    stdio: 'inherit',
    env: browser ? { ...process.env, CHROME_PATH: browser } : process.env,
  });
  if (r.status !== 0) failed = true;
}

if (failed) {
  console.error('\n❌  One or more E2E suites FAILED');
  process.exit(1);
}
console.log('\n✅  All E2E suites passed');

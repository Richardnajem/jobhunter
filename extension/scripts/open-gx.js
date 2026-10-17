#!/usr/bin/env node
/*
 * Build the extension and launch Opera GX with it already loaded.
 *
 *   node scripts/open-gx.js           → build + launch with the extension loaded
 *   node scripts/open-gx.js --watch   → also start the dev watcher (auto rebuild)
 *   node scripts/open-gx.js --no-build → reuse the existing dist/extension
 *   node scripts/open-gx.js --opera "C:\\path\\to\\opera.exe"
 *
 * Why a private profile: Opera GX is Chromium-based and accepts
 * --load-extension, but loading into your everyday profile can drop the user's
 * real sessions/extensions if anything goes wrong. This uses a dedicated
 * `opera-gx-profile/` folder inside the project (same safety idea as the
 * isolated test partitions in tmp/ harnesses), so your normal Opera GX data is
 * never touched.
 *
 * Opera GX is Chromium-based, so the MV3 extension works there unchanged; the
 * only extra step on a fresh profile is that Opera may ask you to allow
 * extension sideloading the first time — the script prints that note.
 */
'use strict';

const fs = require('fs');
const path = require('path');
const { spawn, spawnSync } = require('child_process');

const ROOT = path.join(__dirname, '..');
const OUT = path.join(ROOT, 'dist', 'extension');
const PROFILE = path.join(ROOT, 'opera-gx-profile');
const EXT_DIR = path.join(PROFILE, 'Extensions');

const args = process.argv.slice(2);
const flag = (name) => args.includes(name);
const value = (name) => {
  const i = args.indexOf(name);
  return i >= 0 ? args[i + 1] : null;
};

function resolveOpera() {
  const explicit = value('--opera');
  if (explicit) return explicit;
  if (process.env.OPERA_GX_PATH) return process.env.OPERA_GX_PATH;
  try {
    const { findOpera } = require('./find-opera.js');
    return findOpera();
  } catch (_) {
    return null;
  }
}

function run(cmd, argv, opts) {
  const r = spawnSync(cmd, argv, { stdio: 'inherit', cwd: ROOT, ...(opts || {}) });
  if (r.status !== 0) {
    console.error(`\nFAILED: ${cmd} ${argv.join(' ')}`);
    process.exit(r.status || 1);
  }
}

const opera = resolveOpera();
if (!opera || !fs.existsSync(opera)) {
  console.error('Opera GX not found.');
  if (opera) console.error(`Looked at: ${opera}`);
  console.error('Pass the path explicitly:  node scripts/open-gx.js --opera "C:\\path\\to\\opera.exe"');
  process.exit(1);
}

if (!flag('--no-build')) {
  console.log('Building dist/extension …');
  run(process.execPath, [path.join('scripts', 'build.js')]);
}

if (!fs.existsSync(path.join(OUT, 'manifest.json'))) {
  console.error(`No build found at ${OUT} — run without --no-build.`);
  process.exit(1);
}

fs.mkdirSync(EXT_DIR, { recursive: true });

/* --load-extension works on Chromium forks; --disable-extensions-except makes
 * sure the private profile starts with ONLY JobHunter, so a first run can't be
 * confused by leftover state. */
const browserArgs = [
  `--user-data-dir=${PROFILE}`,
  `--extensions-dir=${EXT_DIR}`,
  `--load-extension=${OUT}`,
  `--disable-extensions-except=${OUT}`,
  '--no-first-run',
  '--disable-default-apps',
  '--disable-sync',
  '--disable-background-networking',
  'chrome://extensions',
];

console.log(`\nLaunching Opera GX\n  browser : ${opera}\n  profile : ${PROFILE}\n  ext     : ${OUT}\n`);

const child = spawn(opera, browserArgs, { cwd: ROOT, detached: false, stdio: 'ignore' });
child.on('error', (e) => {
  console.error('Could not launch Opera GX:', e.message);
  process.exit(1);
});

console.log('Opera GX started. JobHunter should be listed at chrome://extensions.');
console.log('If Opera says sideloaded extensions are blocked, click "Allow" in the');
console.log('prompt/GX settings once for this profile, then reload the extension.\n');

if (flag('--watch')) {
  console.log('Starting the dev watcher (Ctrl+C to stop)…\n');
  run(process.execPath, [path.join('scripts', 'watch.js')]);
} else {
  console.log('Done. Re-run with --watch to auto-rebuild on every save.');
}

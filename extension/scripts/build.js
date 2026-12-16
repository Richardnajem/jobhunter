#!/usr/bin/env node
/*
 * Build a clean, import-ready extension package.
 *
 *   node scripts/build.js            → dist/extension/  (load unpacked)
 *   node scripts/build.js --zip      → also writes dist/jobhunter-<version>.zip
 *   node scripts/build.js --dev      → enables the dev auto-reload helper
 *                                      (writes dist/extension/.devreload)
 *
 * Copies ONLY the files the browser needs at runtime (manifest, background,
 * content scripts, popup, options, lib, icons) and verifies that everything
 * referenced by manifest.json actually exists — so a broken build fails loudly.
 *
 * The output dir is assembled in a staging folder and swapped in atomically,
 * so dist/extension is never left half-written (important while the dev
 * watcher rebuilds on every save).
 */
'use strict';

const fs = require('fs');
const path = require('path');
const { execFileSync } = require('child_process');

const ROOT = path.join(__dirname, '..');
const DIST = path.join(ROOT, 'dist');
const OUT = path.join(DIST, 'extension');
const STAGING = path.join(DIST, '.staging');

// Everything the extension loads at runtime. Keep in sync with manifest.json.
const RUNTIME_FILES = [
  'manifest.json',
  'background.js',
  'lib/api.js',
  'lib/schema.js',
  'lib/storage.js',
  'lib/jaflog.js',
  'lib/image.js',
  'lib/prompt.js',
  'lib/devreload.js',
  'lib/selfupdate.js',
  'lib/models.js',
  'lib/jobboards.js',
  'lib/jobcontext.js',
  'lib/tailor.js',
  'lib/matching.js',
  'lib/searchurl.js',
  'lib/learning.js',
  'lib/credentials.js',
  'content/content.js',
  'content/detector.js',
  'content/autopilot.js',
  'content/widget.js',
  'content/widget.css',
  'content/devreload.js',
  'popup/popup.html',
  'popup/popup.css',
  'popup/popup.js',
  'options/options.html',
  'options/options.css',
  'options/options.js',
  'options/panels.js',
  'icons/icon16.png',
  'icons/icon32.png',
  'icons/icon48.png',
  'icons/icon128.png',
  'assets/Richard_Najem_Resume.pdf',
];

function fail(msg) {
  throw new Error(msg);
}

function copy(src, dest) {
  fs.mkdirSync(path.dirname(dest), { recursive: true });
  fs.copyFileSync(src, dest);
}

// Verify the manifest is valid JSON and all referenced files exist in `out`.
function verifyManifest(out) {
  const manifest = JSON.parse(fs.readFileSync(path.join(out, 'manifest.json'), 'utf8'));

  const refs = [];
  const pushIf = (p) => p && refs.push(p);
  pushIf(manifest.background && manifest.background.service_worker);
  for (const cs of manifest.content_scripts || []) {
    refs.push(...(cs.js || []), ...(cs.css || []));
  }
  if (manifest.action) {
    pushIf(manifest.action.default_popup);
    for (const p of Object.values(manifest.action.default_icon || {})) pushIf(p);
  }
  pushIf(manifest.options_page);
  for (const p of Object.values(manifest.icons || {})) pushIf(p);

  const missing = [...new Set(refs)].filter((p) => !fs.existsSync(path.join(out, p)));
  if (missing.length) fail(`manifest references missing files: ${missing.join(', ')}`);
  return manifest;
}

function syntaxCheckAll(out) {
  const jsFiles = [];
  (function walk(dir) {
    for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
      const full = path.join(dir, entry.name);
      if (entry.isDirectory()) walk(full);
      else if (entry.name.endsWith('.js')) jsFiles.push(full);
    }
  })(out);
  for (const f of jsFiles) {
    try {
      execFileSync(process.execPath, ['--check', f], { stdio: 'pipe' });
    } catch (e) {
      fail(`syntax check failed for ${path.relative(out, f)}\n${e.stderr || e.message}`);
    }
  }
  return jsFiles.length;
}

function writeZip(out, distDir, version) {
  const zipPath = path.join(distDir, `jobhunter-${version}.zip`);
  fs.rmSync(zipPath, { force: true });
  if (process.platform === 'win32') {
    execFileSync(
      'powershell.exe',
      [
        '-NoProfile',
        '-NonInteractive',
        '-Command',
        `Compress-Archive -Path '${out}\\*' -DestinationPath '${zipPath}' -Force`,
      ],
      { stdio: 'pipe' }
    );
  } else {
    execFileSync('zip', ['-r', '-q', zipPath, '.'], { cwd: out, stdio: 'pipe' });
  }
  return zipPath;
}

// Synchronous pause — the swap below is sync, so a retry needs a sync sleep.
function sleepMs(ms) {
  Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms);
}

/**
 * Move the staged build into place, keeping the previous one until it lands.
 *
 * On Windows the old dist/extension can stay "in use" for a moment after it is
 * renamed away — a browser with the unpacked extension loaded, OneDrive syncing
 * the folder, or antivirus scanning it all hold handles — and the rename then
 * fails with EPERM/EBUSY even though the build itself is fine. So: retry briefly,
 * and if it really is locked, put the previous build back and say what to close
 * instead of exiting on a bare EPERM.
 */
function swapIn() {
  const TRANSIENT = new Set(['EPERM', 'EBUSY', 'EACCES', 'ENOTEMPTY']);
  const ATTEMPTS = 8;
  let lastErr = null;

  // A previous build parked by an earlier run (or an earlier attempt). Unique
  // name each time so a leftover can never block the next swap.
  const previous = OUT + '.previous-' + process.pid + '-' + Date.now();

  // Clear leftovers from a run that could not clean up (usually a locked file).
  try {
    for (const entry of fs.readdirSync(DIST)) {
      if (entry.startsWith('extension.previous-')) {
        try { fs.rmSync(path.join(DIST, entry), { recursive: true, force: true }); } catch (e) { /* still locked */ }
      }
    }
  } catch (e) { /* dist/ does not exist yet */ }

  for (let attempt = 1; attempt <= ATTEMPTS; attempt++) {
    try {
      const hadPrevious = fs.existsSync(OUT);
      if (hadPrevious) fs.renameSync(OUT, previous); // keep the old build for now
      try {
        fs.renameSync(STAGING, OUT); // the atomic swap
      } catch (swapErr) {
        if (hadPrevious && !fs.existsSync(OUT)) {
          // Put the old build back, so a failed swap never leaves NOTHING usable.
          try { fs.renameSync(previous, OUT); } catch (e) { /* best effort */ }
        }
        throw swapErr;
      }
      // The swap landed — the build is done. Failing to delete the old copy is
      // a cleanup problem (a locked file), not a build problem: warn, don't fail.
      try {
        fs.rmSync(previous, { recursive: true, force: true });
      } catch (e) {
        console.warn(`⚠ Could not remove the old build at ${path.relative(ROOT, previous)} (${e.code}) — delete it by hand when nothing is using it.`);
      }
      return;
    } catch (err) {
      lastErr = err;
      if (!TRANSIENT.has(err.code)) break;
      if (attempt < ATTEMPTS) sleepMs(attempt * 150);
    }
  }

  fail(
    `could not replace dist/extension (${lastErr.code}: ${String(lastErr.message).split('\n')[0]})\n` +
    `   Something is holding that folder open. The usual causes:\n` +
    `     • a browser with the extension loaded unpacked (close its chrome://extensions tab)\n` +
    `     • OneDrive syncing this folder\n` +
    `     • antivirus scanning the freshly written files\n` +
    `   Close that handle and build again. The previous dist/extension was left in place.`
  );
}

/**
 * Build dist/extension. Returns { manifest, zipPath, jsCount, fileCount }.
 * Never leaves a half-written dist/extension: output goes to dist/.staging
 * first, then swaps in. Safe to call repeatedly (watch mode).
 */
function buildOnce({ zip = false, dev = false } = {}) {
  fs.rmSync(STAGING, { recursive: true, force: true });

  for (const rel of RUNTIME_FILES) {
    const src = path.join(ROOT, rel);
    if (!fs.existsSync(src)) fail(`source file missing: ${rel}`);
    copy(src, path.join(STAGING, rel));
  }
  if (dev) {
    // Marker checked at runtime by lib/devreload.js + content/devreload.js.
    fs.writeFileSync(path.join(STAGING, '.devreload'), String(Date.now()));
  }

  const manifest = verifyManifest(STAGING);
  const jsCount = syntaxCheckAll(STAGING);

  swapIn();

  let zipPath = null;
  if (zip) zipPath = writeZip(OUT, DIST, manifest.version || '0.0.0');

  return { manifest, zipPath, jsCount, fileCount: RUNTIME_FILES.length };
}

module.exports = { buildOnce, OUT, RUNTIME_FILES };

if (require.main === module) {
  const t0 = Date.now();
  try {
    const zip = process.argv.includes('--zip');
    const dev = process.argv.includes('--dev');
    const { manifest, zipPath, jsCount, fileCount } = buildOnce({ zip, dev });
    let sizeKB = 0;
    for (const rel of RUNTIME_FILES) sizeKB += fs.statSync(path.join(OUT, rel)).size;
    sizeKB = (sizeKB / 1024).toFixed(1);

    console.log(`✓ Copied ${fileCount} runtime files (${sizeKB} KB) → ${path.relative(ROOT, OUT)}${dev ? ' [dev reload enabled]' : ''}`);
    console.log(`✓ Manifest OK — all referenced files present`);
    console.log(`✓ ${jsCount} JS files passed node --check`);
    if (zipPath) console.log(`✓ Zip written → ${path.relative(ROOT, zipPath)}`);
    console.log(`\nLoad it in Chrome: chrome://extensions → Developer mode → "Load unpacked" → select ${path.relative(ROOT, OUT)}`);
    console.log(`Build finished in ${Date.now() - t0}ms`);
  } catch (e) {
    console.error('BUILD FAILED:', e.message);
    process.exit(1);
  }
}

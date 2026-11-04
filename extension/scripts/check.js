#!/usr/bin/env node
/*
 * Syntax-checks every .js file in the project, validates manifest.json, and
 * confirms every runtime file a shipped page or worker references is both on
 * disk and included in the build. Run: npm run check
 */
'use strict';

const fs = require('fs');
const path = require('path');
const { execFileSync } = require('child_process');

const ROOT = path.join(__dirname, '..');
let failed = false;

function walk(dir, out) {
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    if (entry.name === 'node_modules' || entry.name === '.git' || entry.name === 'dist'
      || entry.name === 'opera-profile' || entry.name === 'opera-gx-profile') continue;
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) walk(full, out);
    else if (entry.name.endsWith('.js')) out.push(full);
  }
}

const files = [];
walk(ROOT, files);

for (const file of files) {
  try {
    execFileSync(process.execPath, ['--check', file], { stdio: 'pipe' });
    console.log('ok  ', path.relative(ROOT, file));
  } catch (e) {
    failed = true;
    console.error('FAIL', path.relative(ROOT, file));
    console.error(String(e.stderr || e.message));
  }
}

// manifest validation
try {
  const manifest = JSON.parse(fs.readFileSync(path.join(ROOT, 'manifest.json'), 'utf8'));
  for (const size of [16, 32, 48, 128]) {
    const icon = path.join(ROOT, manifest.icons[String(size)]);
    if (!fs.existsSync(icon)) {
      failed = true;
      console.error('FAIL missing icon', icon);
    }
  }
  const jsFiles = [];
  for (const cs of manifest.content_scripts || []) jsFiles.push(...(cs.js || []));
  for (const f of jsFiles) {
    if (!fs.existsSync(path.join(ROOT, f))) {
      failed = true;
      console.error('FAIL missing content script file', f);
    }
  }
  console.log('ok   manifest.json');
} catch (e) {
  failed = true;
  console.error('FAIL manifest.json', e.message);
}

/*
 * Every sleep-at-the-wheel runtime reference.
 *
 * A lib file that is imported by the service worker but missing from the build
 * list is not a small bug: `importScripts` throws at worker start-up, so the
 * extension loads, the popup renders, and NOTHING works (no background at all)
 * — exactly the failure this walk exists to catch. The same applies to scripts
 * an extension page pulls in, and to the manifest's own file list.
 */
const { RUNTIME_FILES } = require('./build.js');
const shipped = new Set(RUNTIME_FILES);

function checkReference(label, rel, baseDir) {
  if (!rel || /^([a-z]+:)?\/\//i.test(rel) || rel.startsWith('data:') || rel.startsWith('#') || rel.includes('*')) return;
  /* Paths inside an extension page are relative to that page's folder. */
  const clean = path.relative(ROOT, path.resolve(ROOT, baseDir || '', rel)).split(path.sep).join('/');
  const exists = fs.existsSync(path.join(ROOT, clean));
  const inBuild = shipped.has(clean);
  if (!exists || !inBuild) {
    failed = true;
    console.error(`FAIL ${label}: ${clean}${!exists ? ' (missing on disk)' : ''}${!inBuild ? ' (not in scripts/build.js RUNTIME_FILES)' : ''}`);
  }
}

try {
  const bg = fs.readFileSync(path.join(ROOT, 'background.js'), 'utf8');
  const call = bg.match(/importScripts\s*\(([\s\S]*?)\)\s*;/);
  const imports = call ? [...call[1].matchAll(/['"]([^'"]+)['"]/g)].map((m) => m[1]) : [];
  for (const rel of imports) checkReference('background importScripts', rel);
  console.log(`ok   background.js (${imports.length} imported script(s))`);

  for (const page of ['popup/popup.html', 'options/options.html']) {
    const html = fs.readFileSync(path.join(ROOT, page), 'utf8');
    const srcs = [...html.matchAll(/(?:src|href)=["']([^"']+\.(?:js|css))["']/g)].map((m) => m[1]);
    for (const rel of srcs) checkReference(page, rel, path.dirname(page));
  }

  const manifest = JSON.parse(fs.readFileSync(path.join(ROOT, 'manifest.json'), 'utf8'));
  const manifestFiles = [];
  if (manifest.background && manifest.background.service_worker) manifestFiles.push(manifest.background.service_worker);
  if (manifest.options_page) manifestFiles.push(manifest.options_page);
  if (manifest.action && manifest.action.default_popup) manifestFiles.push(manifest.action.default_popup);
  for (const size of Object.keys(manifest.icons || {})) manifestFiles.push(manifest.icons[size]);
  for (const cs of manifest.content_scripts || []) {
    manifestFiles.push(...(cs.js || []), ...(cs.css || []));
  }
  for (const war of manifest.web_accessible_resources || []) {
    for (const r of war.resources || []) if (!r.includes('*')) manifestFiles.push(r);
  }
  for (const rel of manifestFiles) checkReference('manifest.json', rel);
  console.log(`ok   build list (${RUNTIME_FILES.length} runtime files)`);
} catch (e) {
  failed = true;
  console.error('FAIL runtime references', e.message);
}

if (failed) {
  console.error('\nChecks failed.');
  process.exit(1);
}
console.log('\nAll checks passed.');
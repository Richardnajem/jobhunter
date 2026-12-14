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

/*
 * The restriction audit.
 *
 * Two promises this extension makes, and the reason this walk exists:
 *
 *  1. "Never run on these sites" means never — on every action, in every future
 *     version. A new action that forgets `blockedHere()` runs where the user
 *     said not to, and that is invisible until it happens on a real site.
 *  2. Automatic work happens only on a job page (LinkedIn, a board, a posting).
 *     A new automatic pass that forgets `activeHere()` fills a webmail box.
 *
 * So the gates are asserted here, by name, over the shipped source. Move a gate
 * and this fails with the file and the fix instead of shipping quietly.
 */
function bodyOf(src, name) {
  const at = src.indexOf(`function ${name}(`);
  if (at === -1) return '';
  const rest = src.slice(at + 1);
  const next = rest.search(/\n(?: {2})?(?:async )?function [A-Za-z]/);
  return next === -1 ? rest : rest.slice(0, next);
}

const BLOCK_GATE = /blockedHere\(\)|isBlockedSite\(\)/;
const RESTRICTION_RULES = [
  /* Every content-script action that writes to the page. */
  { file: 'content/content.js', fn: 'fillAll', need: [BLOCK_GATE], why: 'fill must refuse a blocked site' },
  { file: 'content/content.js', fn: 'answerQuestions', need: [BLOCK_GATE], why: 'AI answers must refuse a blocked site' },
  { file: 'content/content.js', fn: 'askVisionAssist', need: [BLOCK_GATE], why: 'vision assist must refuse a blocked site' },
  { file: 'content/content.js', fn: 'learnAll', need: [BLOCK_GATE], why: 'learning must refuse a blocked site' },
  /* Automatic work must also require a job page. */
  { file: 'content/content.js', fn: 'init', need: [/activeHere\(\)/], why: 'the automatic pass (scan, on-load fill, observer) must require a job page' },
  { file: 'content/content.js', fn: 'renderMerged', need: [BLOCK_GATE, /activeHere\(\)/], why: 'the on-page widget must not appear on a blocked page or a non-job page' },
  { file: 'content/content.js', fn: 'jobPageHere', need: [/isJobListing|isSearchResults/], why: 'job-page recognition must consult the board registry' },
  { file: 'content/autopilot.js', fn: 'start', need: [/blockedSites/], why: 'autopilot must refuse a blocked site before anything else' },
  { file: 'background.js', fn: 'tabEligibility', need: [/blockedSites/], why: 'the run queue must refuse a blocked site' },
];

try {
  for (const rule of RESTRICTION_RULES) {
    const body = bodyOf(fs.readFileSync(path.join(ROOT, rule.file), 'utf8'), rule.fn);
    if (!body) {
      failed = true;
      console.error(`FAIL restriction audit: ${rule.file} has no function ${rule.fn}()`);
      continue;
    }
    for (const need of rule.need) {
      if (!need.test(body)) {
        failed = true;
        console.error(`FAIL restriction audit: ${rule.file} ${rule.fn}() does not check ${need} — ${rule.why}`);
      }
    }
  }
  /* The restriction itself must stay on by default. */
  const storage = fs.readFileSync(path.join(ROOT, 'lib/storage.js'), 'utf8');
  if (!/jobPagesOnly:\s*true/.test(storage)) {
    failed = true;
    console.error('FAIL restriction audit: lib/storage.js no longer defaults autofill.jobPagesOnly to true');
  }
  console.log(`ok   restriction audit (${RESTRICTION_RULES.length} gates)`);
} catch (e) {
  failed = true;
  console.error('FAIL restriction audit', e.message);
}

if (failed) {
  console.error('\nChecks failed.');
  process.exit(1);
}
console.log('\nAll checks passed.');
#!/usr/bin/env node
/*
 * Code map generator.
 *
 *   node tools/code-map.js        → rewrites CODE_MAP.md
 *   node tools/code-map.js --check → fails if CODE_MAP.md is stale
 *
 * Why this exists: the project is ~11k lines across an MV3 extension and an
 * Electron app, and the expensive part of editing it is *finding* the right
 * file. CODE_MAP.md is a generated index — one row per source file with its
 * purpose, line count, exported globals and message handlers — so the next
 * edit can jump straight to the file instead of scanning the tree.
 *
 * It is generated, never hand-written, so it cannot drift: `npm run verify`
 * runs it with --check.
 */
'use strict';

const fs = require('fs');
const path = require('path');

const ROOT = path.join(__dirname, '..');
const OUT = path.join(ROOT, 'CODE_MAP.md');

const SKIP_DIRS = new Set([
  'node_modules', '.git', 'dist', 'build', 'release', 'venv', '.venv',
  'opera-profile', 'opera-gx-profile', '__pycache__', 'assets', 'icons',
  'screenshots', 'demo',
  // tmp/ is git-ignored scratch space (live probes, release notes, harnesses),
  // so indexing it made `npm run verify` fail whenever a local file was added
  // there - on a clean clone the same map could not be reproduced.
  'tmp',
]);
const SKIP_FILES = /(^|[-.])(min|bundle)\.js$|package-lock\.json$/;

/* Files where the interesting facts are the behaviour, not the exports. */
const AREA_ORDER = [
  'extension',
  'extension/lib',
  'extension/content',
  'extension/popup',
  'extension/options',
  'extension/scripts',
  'extension/test',
  'desktop',
  'desktop/renderer',
  'desktop/test',
  'desktop/tools',
  'tools',
  'root',
];

/* Longest matching prefix wins, so extension/lib/* is grouped under
 * "extension/lib" rather than the broader "extension". */
function areaOf(rel) {
  const norm = rel.split(path.sep).join('/');
  const dir = path.posix.dirname(norm);
  if (dir === '.') return 'root';
  const matches = AREA_ORDER.filter((area) => norm.startsWith(area + '/'));
  if (!matches.length) return dir;
  return matches.sort((a, b) => b.length - a.length)[0];
}

function walk(dir, out) {
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    if (entry.isDirectory()) {
      if (SKIP_DIRS.has(entry.name)) continue;
      walk(path.join(dir, entry.name), out);
      continue;
    }
    if (SKIP_FILES.test(entry.name)) continue;
    if (!/\.(js|html|json|css|md)$/.test(entry.name)) continue;
    out.push(path.join(dir, entry.name));
  }
}

/* First paragraph of the leading block comment, collapsed to one line. */
function summaryOf(source) {
  const m = source.match(/^\s*(?:#!.*\n)?\s*\/\*\s*([\s\S]*?)\*\//);
  if (!m) {
    const h = source.match(/^\s*<!--\s*([\s\S]{0,300}?)-->/);
    if (h) return h[1].replace(/\s+/g, ' ').trim().slice(0, 190);
    return '';
  }
  const lines = m[1]
    .split('\n')
    .map((l) => l.replace(/^\s*\*?\s?/, '').trim())
    .filter(Boolean);
  const head = [];
  for (const l of lines) {
    if (/^(AI\/human|What this is|Usage|Why)/i.test(l) && head.length) break;
    if (/^[-=*]{3,}$/.test(l)) break;
    head.push(l);
    if (head.join(' ').length > 200) break;
  }
  return head.join(' ').replace(/\s+/g, ' ').trim().slice(0, 200);
}

function collectFacts(rel, source) {
  const facts = { globals: [], handlers: [], functions: [], keyLines: {} };

  for (const m of source.matchAll(/globalThis\.([A-Za-z_$][\w$]*)\s*=/g)) {
    if (!facts.globals.includes(m[1])) facts.globals.push(m[1]);
  }
  for (const m of source.matchAll(/ipcMain\.handle\(\s*'([^']+)'/g)) facts.handlers.push(m[1]);
  for (const m of source.matchAll(/case\s+'([a-z][\w.]*)':/g)) facts.handlers.push(m[1]);
  for (const m of source.matchAll(/^\s{0,2}(?:async\s+)?function\s+([A-Za-z_$][\w$]*)\s*\(/gm)) {
    if (!facts.functions.includes(m[1])) facts.functions.push(m[1]);
  }

  // Line numbers for the symbols an editor most often needs to jump to.
  const marks = {
    'DEFAULT_SETTINGS': /const DEFAULT_SETTINGS/,
    'saveLesson': /async function saveLesson/,
    'orderSelectors': /async function orderSelectors/,
    'parseReflection': /function parseReflection/,
    'start()': /^\s*async function start\(opts\)/m,
    'classifyControl': /function classifyControl/,
    'clickElement': /function clickElement/,
    'scanAllTabs': /async function scanAllTabs/,
    'runAutopilotOnTabs': /async function runAutopilotOnTabs/,
    'llmComplete': /async function llmComplete/,
    'JafActions': /globalThis\.JafActions\s*=/,
    'startBridge': /function startBridge/,
    'importBundle': /async function importBundle/,
  };
  // Prose (README/AGENTS) mentions these symbols too — only code lines count.
  if (!/\.(js|html)$/.test(rel)) return facts;
  const lines = source.split('\n');
  for (const [name, re] of Object.entries(marks)) {
    for (let i = 0; i < lines.length; i++) {
      if (re.test(lines[i])) { facts.keyLines[name] = i + 1; break; }
    }
  }
  return facts;
}

function truncate(list, n) {
  if (!list.length) return '';
  const shown = list.slice(0, n);
  return '`' + shown.join('`, `') + '`' + (list.length > n ? ` +${list.length - n} more` : '');
}

function main() {
  const files = [];
  walk(ROOT, files);

  const rows = [];
  for (const abs of files) {
    const rel = path.relative(ROOT, abs);
    if (rel === 'CODE_MAP.md') continue;
    const source = fs.readFileSync(abs, 'utf8');
    const lines = source.split('\n').length;
    rows.push({
      rel,
      area: areaOf(rel),
      lines,
      summary: summaryOf(source),
      facts: collectFacts(rel, source),
    });
  }

  const byArea = new Map();
  for (const r of rows) {
    if (!byArea.has(r.area)) byArea.set(r.area, []);
    byArea.get(r.area).push(r);
  }
  for (const list of byArea.values()) list.sort((a, b) => a.rel.localeCompare(b.rel));

  const totalLines = rows.reduce((n, r) => n + r.lines, 0);
  const totalJs = rows.filter((r) => r.rel.endsWith('.js')).reduce((n, r) => n + r.lines, 0);

  const md = [];
  md.push('# CODE_MAP.md — generated index of JobHunter');
  md.push('');
  md.push('> **Generated by `node tools/code-map.js` (`npm run map`). Do not edit by hand.**');
  md.push('> `npm run verify` fails if this file is out of date, so it always matches the code.');
  md.push('');
  md.push(`Sizes: **${rows.length} files**, ${totalLines.toLocaleString()} lines total (${totalJs.toLocaleString()} lines of JavaScript).`);
  md.push('');
  md.push('## Jump targets');
  md.push('');
  md.push('| Symbol | File:line |');
  md.push('|---|---|');
  const jump = new Map();
  for (const r of rows) {
    for (const [name, line] of Object.entries(r.facts.keyLines)) {
      if (!jump.has(name)) jump.set(name, `${r.rel.split(path.sep).join('/')}:${line}`);
    }
  }
  for (const [name, loc] of jump) md.push(`| \`${name}\` | \`${loc}\` |`);
  md.push('');
  md.push('## Files by area');
  md.push('');

  for (const area of AREA_ORDER.concat([...byArea.keys()].filter((a) => !AREA_ORDER.includes(a)))) {
    const list = byArea.get(area);
    if (!list || !list.length) continue;
    const areaLines = list.reduce((n, r) => n + r.lines, 0);
    md.push(`### \`${area}/\` — ${list.length} files, ${areaLines.toLocaleString()} lines`);
    md.push('');
    md.push('| File | Lines | What it is | Exports / handlers |');
    md.push('|---|---:|---|---|');
    for (const r of list) {
      const rel = r.rel.split(path.sep).join('/');
      const exportsBits = [];
      if (r.facts.globals.length) exportsBits.push('globals: ' + truncate(r.facts.globals, 6));
      if (r.facts.handlers.length) exportsBits.push('handles: ' + truncate(r.facts.handlers, 6));
      md.push(`| \`${rel}\` | ${r.lines} | ${r.summary || '—'} | ${exportsBits.join('<br>') || '—'} |`);
    }
    md.push('');
  }

  md.push('## How to use this map');
  md.push('');
  md.push('1. Find the behaviour you need in the table above (each row says what the file *is*).');
  md.push('2. Open only that file, plus the `Jump targets` row if you need an exact symbol.');
  md.push('3. Cross-check the load order in `extension/manifest.json` before adding a content script —');
  md.push('   `lib/api.js` → `schema.js` → `storage.js` → `jaflog.js` → `prompt.js` → `models.js` →');
  md.push('   `jobboards.js` → `learning.js` → `detector.js` → `widget.js` → `content.js` → `autopilot.js`.');
  md.push('4. Never duplicate state: everything persistent lives in `extension/lib/storage.js`');
  md.push('   (which `desktop/main.js` loads unchanged over its JSON store).');
  md.push('');
  md.push('## Verification (what to run after an edit)');
  md.push('');
  md.push('```bash');
  md.push('npm run verify          # code map freshness + syntax + unit tests + build');
  md.push('npm test                # extension (159) + desktop (7) unit tests');
  md.push('npm run e2e             # real-browser: field matrix + autopilot submit gate');
  md.push('npm run verify:ui       # boots the Electron console and walks every view');
  md.push('```');
  md.push('');

  const text = md.join('\n');

  if (process.argv.includes('--check')) {
    let current = '';
    try { current = fs.readFileSync(OUT, 'utf8'); } catch (_) {}
    if (current !== text) {
      console.error('CODE_MAP.md is out of date — run `npm run map` and commit the result.');
      process.exit(1);
    }
    console.log('CODE_MAP.md is up to date.');
    return;
  }

  fs.writeFileSync(OUT, text);
  console.log(`✓ Wrote CODE_MAP.md — ${rows.length} files, ${totalLines.toLocaleString()} lines indexed`);
}

main();

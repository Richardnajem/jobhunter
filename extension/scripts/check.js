#!/usr/bin/env node
/*
 * Syntax-checks every .js file in the project, validates manifest.json,
 * and confirms icon files exist. Run: npm run check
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

if (failed) {
  console.error('\nChecks failed.');
  process.exit(1);
}
console.log('\nAll checks passed.');
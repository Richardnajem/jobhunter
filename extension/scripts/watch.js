#!/usr/bin/env node
/*
 * Dev watcher: rebuild dist/extension whenever a source file changes, then
 * touch the `.devreload` marker so the loaded extension notices and reloads
 * itself (see lib/devreload.js + content/devreload.js).
 *
 *   node scripts/watch.js        (used by `npm run dev` / dev.bat)
 *
 * Zero dependencies: polling instead of fs.watch, which is unreliable across
 * network drives/editors on Windows (saves arrive as multiple events, some
 * editors do atomic-rename saves). The check is a cheap mtime scan.
 */
'use strict';

const fs = require('fs');
const path = require('path');

const ROOT = path.join(__dirname, '..');
const OUT = path.join(ROOT, 'dist', 'extension');
const MARKER = path.join(OUT, '.devreload');
const POLL_MS = 500;

const WATCH_DIRS = ['lib', 'content', 'popup', 'options', 'icons'];
const WATCH_FILES = ['manifest.json', 'background.js'];

function listSources() {
  const files = [...WATCH_FILES.map((f) => path.join(ROOT, f))];
  for (const dir of WATCH_DIRS) {
    const abs = path.join(ROOT, dir);
    if (!fs.existsSync(abs)) continue;
    for (const name of fs.readdirSync(abs)) {
      if (/\.(js|css|html|json|png)$/.test(name)) files.push(path.join(abs, name));
    }
  }
  return files;
}

function snapshot() {
  const snap = new Map();
  for (const f of listSources()) {
    try {
      const st = fs.statSync(f);
      snap.set(f, `${st.mtimeMs}:${st.size}`);
    } catch (e) {
      snap.set(f, 'missing');
    }
  }
  return snap;
}

function touchMarker() {
  fs.mkdirSync(OUT, { recursive: true });
  fs.writeFileSync(MARKER, String(Date.now()));
}

function rebuild() {
  const { buildOnce } = require('./build.js');
  const { manifest } = buildOnce({ dev: true });
  touchMarker();
  console.log(`[${new Date().toLocaleTimeString()}] rebuilt → dist/extension (v${manifest.version}) — extension will reload itself (pages stay, no form wipe)`);
}

let last = snapshot();
let building = false;
let pendingRebuild = null; // trailing debounce timer
const REBUILD_DEBOUNCE_MS = 2000; // wait for saves to settle before rebuilding

console.log('Watching for changes… (Ctrl+C to stop)');
console.log('Load the extension from dist/extension if you have not already.');

function doRebuild() {
  building = true;
  try {
    rebuild();
  } catch (e) {
    console.error('rebuild failed:', e.message);
  }
  setTimeout(() => {
    building = false;
    // If something changed while we were building, run another pass.
    const now = snapshot();
    if (now.size !== last.size || [...now].some(([f, s]) => last.get(f) !== s)) {
      last = now;
      scheduleRebuild();
    }
  }, 300);
}

function scheduleRebuild() {
  clearTimeout(pendingRebuild);
  pendingRebuild = setTimeout(() => {
    pendingRebuild = null;
    doRebuild();
  }, REBUILD_DEBOUNCE_MS);
}

setInterval(() => {
  if (building || pendingRebuild) return; // building, or debounce already armed
  const now = snapshot();
  if (now.size !== last.size || [...now].some(([f, s]) => last.get(f) !== s)) {
    last = now;
    console.log('Change detected — waiting ' + (REBUILD_DEBOUNCE_MS / 1000) + 's for saves to settle…');
    scheduleRebuild();
  }
}, POLL_MS);

#!/usr/bin/env node
/*
 * JobHunter auto-update for the unpacked extension in Opera GX / Chrome / Edge.
 *
 * Checks the latest GitHub release (Richardnajem/jobhunter), compares its
 * version with the manifest in the loaded extension folder, and when newer:
 *   1. downloads the release zip (jobhunter-<version>.zip),
 *   2. extracts it over extension/dist/extension (or --target),
 *   3. writes a `.update` marker with the new version.
 * The extension's lib/selfupdate.js sees the marker and calls
 * chrome.runtime.reload(), so Opera GX picks up the new build without a manual
 * reload. On the first start after the update it re-injects content scripts
 * into open tabs (pages stay, filled forms stay).
 *
 * Usage:
 *   node tools/auto-update.js --once            check and apply now, then exit
 *   node tools/auto-update.js --check           print status only, change nothing
 *   node tools/auto-update.js                   check every 30 minutes
 *   node tools/auto-update.js --interval 60     custom interval (minutes)
 *   node tools/auto-update.js --target <dir>    folder the browser loads from
 *
 * Exit codes: 0 = up to date or updated; 1 = error.
 */
'use strict';

const fs = require('fs');
const os = require('os');
const path = require('path');
const { spawnSync } = require('child_process');

const ROOT = path.join(__dirname, '..');
const DEFAULT_TARGET = path.join(ROOT, 'extension', 'dist', 'extension');
const DEFAULT_REPO = 'Richardnajem/jobhunter';
const LOG_FILE = path.join(ROOT, 'tmp', 'auto-update.log');

function parse(argv) {
  const args = argv || [];
  const has = (name) => args.includes(name);
  const value = (name) => {
    const i = args.indexOf(name);
    return i >= 0 && args[i + 1] && !args[i + 1].startsWith('--') ? args[i + 1] : null;
  };
  return {
    once: has('--once'),
    check: has('--check'),
    target: value('--target') || DEFAULT_TARGET,
    repo: value('--repo') || DEFAULT_REPO,
    intervalMin: Math.max(1, Number(value('--interval')) || 30),
    help: has('--help') || has('-h'),
  };
}

function log(msg) {
  const line = `[${new Date().toLocaleString()}] ${msg}`;
  console.log(line);
  try {
    fs.mkdirSync(path.dirname(LOG_FILE), { recursive: true });
    fs.appendFileSync(LOG_FILE, line + '\n');
    // keep the log small
    const st = fs.statSync(LOG_FILE);
    if (st.size > 512 * 1024) {
      const tail = fs.readFileSync(LOG_FILE, 'utf8').split('\n').slice(-500).join('\n');
      fs.writeFileSync(LOG_FILE, tail);
    }
  } catch (_) {}
}

function cmpVersion(a, b) {
  const pa = String(a || '0').replace(/^v/i, '').split('.').map((n) => parseInt(n, 10) || 0);
  const pb = String(b || '0').replace(/^v/i, '').split('.').map((n) => parseInt(n, 10) || 0);
  const len = Math.max(pa.length, pb.length);
  for (let i = 0; i < len; i++) {
    const x = pa[i] || 0;
    const y = pb[i] || 0;
    if (x !== y) return x > y ? 1 : -1;
  }
  return 0;
}

function readLocalVersion(target) {
  try {
    const m = JSON.parse(fs.readFileSync(path.join(target, 'manifest.json'), 'utf8'));
    return String(m.version || '');
  } catch (_) {
    return '';
  }
}

async function fetchLatest(repo) {
  const url = `https://api.github.com/repos/${repo}/releases/latest`;
  const res = await fetch(url, {
    headers: {
      'User-Agent': 'JobHunter-AutoUpdate',
      Accept: 'application/vnd.github+json',
    },
    signal: AbortSignal.timeout(20000),
  });
  if (!res.ok) throw new Error(`GitHub release check failed: HTTP ${res.status}`);
  const rel = await res.json();
  const version = String(rel.tag_name || rel.name || '').replace(/^v/i, '').trim();
  const assets = Array.isArray(rel.assets) ? rel.assets : [];
  const zip =
    assets.find((a) => /^jobhunter-.*\.zip$/i.test(a.name || '')) ||
    assets.find((a) => /\.zip$/i.test(a.name || ''));
  return {
    version,
    zipUrl: zip ? zip.browser_download_url : '',
    zipName: zip ? zip.name : '',
    htmlUrl: rel.html_url || '',
  };
}

async function download(url, dest) {
  const res = await fetch(url, {
    headers: { 'User-Agent': 'JobHunter-AutoUpdate' },
    redirect: 'follow',
    signal: AbortSignal.timeout(120000),
  });
  if (!res.ok) throw new Error(`Download failed: HTTP ${res.status}`);
  const buf = Buffer.from(await res.arrayBuffer());
  if (!buf.length) throw new Error('Downloaded zip is empty');
  fs.writeFileSync(dest, buf);
}

function extractZip(zipPath, destDir) {
  fs.mkdirSync(destDir, { recursive: true });
  if (process.platform === 'win32') {
    const safe = (s) => String(s).replace(/'/g, "''");
    const r = spawnSync(
      'powershell.exe',
      [
        '-NoProfile',
        '-ExecutionPolicy',
        'Bypass',
        '-Command',
        `Expand-Archive -LiteralPath '${safe(zipPath)}' -DestinationPath '${safe(destDir)}' -Force`,
      ],
      { encoding: 'utf8' }
    );
    if (r.status !== 0) throw new Error('Expand-Archive failed: ' + (r.stderr || r.stdout || 'unknown error'));
    return;
  }
  const r = spawnSync('unzip', ['-o', '-q', zipPath, '-d', destDir], { encoding: 'utf8' });
  if (r.status !== 0) throw new Error('unzip failed: ' + (r.stderr || r.stdout || 'unknown error'));
}

function findManifestDir(dir) {
  if (fs.existsSync(path.join(dir, 'manifest.json'))) return dir;
  for (const name of fs.readdirSync(dir)) {
    const sub = path.join(dir, name);
    if (fs.statSync(sub).isDirectory() && fs.existsSync(path.join(sub, 'manifest.json'))) return sub;
  }
  return null;
}

function copyDir(src, dst) {
  fs.mkdirSync(dst, { recursive: true });
  for (const name of fs.readdirSync(src)) {
    const s = path.join(src, name);
    const d = path.join(dst, name);
    if (fs.statSync(s).isDirectory()) copyDir(s, d);
    else fs.copyFileSync(s, d);
  }
}

function replaceTarget(sourceDir, target, version) {
  fs.mkdirSync(path.dirname(target), { recursive: true });
  const backup = `${target}.bak`;
  try {
    if (fs.existsSync(backup)) fs.rmSync(backup, { recursive: true, force: true });
  } catch (_) {}
  let swapped = false;
  try {
    if (fs.existsSync(target)) fs.renameSync(target, backup);
    fs.renameSync(sourceDir, target);
    swapped = true;
  } catch (e) {
    // Windows can keep a handle on a file inside the loaded extension folder.
    // Fall back to copying over the existing files.
    log(`rename swap failed (${e.message}); copying files over the existing folder`);
    copyDir(sourceDir, target);
  }
  if (swapped) {
    try {
      if (fs.existsSync(backup)) fs.rmSync(backup, { recursive: true, force: true });
    } catch (_) {}
  }
  // Written last: the extension reloads only after every new file is in place.
  fs.writeFileSync(path.join(target, '.update'), `${version}\n`);
}

async function checkAndApply(opts) {
  const local = readLocalVersion(opts.target);
  if (!local) {
    log(`no manifest.json in ${opts.target} — nothing to update (load the extension from that folder first)`);
    return { ok: false, updated: false };
  }
  const rel = await fetchLatest(opts.repo);
  if (!rel.version) throw new Error('latest release has no version tag');
  const cmp = cmpVersion(rel.version, local);
  if (opts.check) {
    log(`local ${local} | latest release ${rel.version} — ${cmp > 0 ? 'UPDATE AVAILABLE' : 'up to date'}`);
    return { ok: true, updated: false, local, latest: rel.version, available: cmp > 0 };
  }
  if (cmp <= 0) {
    log(`up to date (local ${local}, latest ${rel.version})`);
    return { ok: true, updated: false, local, latest: rel.version };
  }
  if (!rel.zipUrl) {
    throw new Error(`release v${rel.version} has no zip asset attached (${rel.htmlUrl})`);
  }
  log(`updating ${local} -> ${rel.version} (${rel.zipName})`);
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'jobhunter-update-'));
  try {
    const zipPath = path.join(tmp, 'update.zip');
    const extractDir = path.join(tmp, 'extract');
    await download(rel.zipUrl, zipPath);
    extractZip(zipPath, extractDir);
    const manifestDir = findManifestDir(extractDir);
    if (!manifestDir) throw new Error('downloaded zip has no manifest.json');
    const newManifest = JSON.parse(fs.readFileSync(path.join(manifestDir, 'manifest.json'), 'utf8'));
    if (cmpVersion(newManifest.version, rel.version) !== 0) {
      log(`warning: zip manifest says ${newManifest.version}, release tag says ${rel.version}; using zip version`);
    }
    replaceTarget(manifestDir, opts.target, String(newManifest.version || rel.version));
    log(`updated to ${newManifest.version || rel.version} — extension will reload itself within a minute`);
    return { ok: true, updated: true, local, latest: String(newManifest.version || rel.version) };
  } finally {
    try {
      fs.rmSync(tmp, { recursive: true, force: true });
    } catch (_) {}
  }
}

async function main() {
  const opts = parse(process.argv.slice(2));
  if (opts.help) {
    console.log('Usage: node tools/auto-update.js [--once | --check] [--interval <minutes>] [--target <dir>] [--repo owner/name]');
    return 0;
  }
  const run = async () => {
    try {
      await checkAndApply(opts);
      return true;
    } catch (e) {
      log(`auto-update error: ${e.message}`);
      return false;
    }
  };
  const ok = await run();
  if (opts.once || opts.check) return ok ? 0 : 1;

  // Daemon mode: check now, then on an interval.
  log(`auto-update watching every ${opts.intervalMin} min (target: ${opts.target})`);
  const timer = setInterval(run, opts.intervalMin * 60000);
  if (timer.unref) timer.unref();
  process.on('SIGINT', () => process.exit(0));
  process.on('SIGTERM', () => process.exit(0));
  return ok ? 0 : 1;
}

if (require.main === module) {
  main().then((code) => {
    if (code !== 0) process.exitCode = code;
  });
}

module.exports = { cmpVersion, checkAndApply, parse, readLocalVersion };

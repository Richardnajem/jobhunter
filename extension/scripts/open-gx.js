#!/usr/bin/env node
/*
 * Build the extension and launch Opera GX with it loaded — and prove it loaded.
 *
 *   node scripts/open-gx.js                → isolated profile (safe: your GX data is untouched)
 *   node scripts/open-gx.js --my-profile   → YOUR Opera GX profile: it sees the tabs you
 *                                            already have open and the logins you already have
 *                                            (LinkedIn, Indeed, …)
 *   node scripts/open-gx.js --my-profile --restart
 *                                          → same, but close every Opera GX window first
 *                                            (GX restores the session when it reopens)
 *   --watch       also start the dev watcher (auto rebuild)
 *   --no-build    reuse the existing dist/extension
 *   --opera PATH  use a specific opera.exe
 *   --port N      remote-debugging port (default: first free of 9222..9231)
 *   --no-verify   skip the post-launch proof
 *
 * WHY THE TWO MODES (this is the one thing that confused people):
 * Chromium — and therefore Opera GX — keeps every profile's extensions, logins
 * and tabs to itself. A second profile is a second browser: it has none of your
 * tabs and none of your sessions. Launching the extension into a private
 * profile is great for testing, but it will never see the LinkedIn you are
 * signed into. `--my-profile` launches your real profile instead.
 *
 * A browser that is already running ignores extension command-line flags (the
 * new process just hands its window to the running one), which is why this
 * checks for a running GX and says so instead of silently starting a browser
 * with no extension in it.
 *
 * `--load-extension` lasts for the session it was passed to. To have JobHunter
 * in your own Opera GX permanently, load it once by hand:
 *   chrome://extensions → Developer mode → Load unpacked → <the folder printed below>
 */
'use strict';

const crypto = require('crypto');
const fs = require('fs');
const path = require('path');
const { spawn, spawnSync } = require('child_process');

const ROOT = path.join(__dirname, '..');
const OUT = path.join(ROOT, 'dist', 'extension');
const PRIVATE_PROFILE = path.join(ROOT, 'opera-gx-profile');
const EXT_DIR = path.join(PRIVATE_PROFILE, 'Extensions');

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

/* ------------------------------------------------------------- arguments --- */
function parse(argv) {
  const args = argv || [];
  const has = (name) => args.includes(name);
  const value = (name) => {
    const i = args.indexOf(name);
    return i >= 0 && args[i + 1] && !args[i + 1].startsWith('--') ? args[i + 1] : null;
  };
  return {
    myProfile: has('--my-profile') || has('--mine') || has('--real'),
    restart: has('--restart'),
    watch: has('--watch'),
    build: !has('--no-build'),
    verify: !has('--no-verify'),
    opera: value('--opera'),
    port: Number(value('--port')) || 0,
  };
}

/* --------------------------------------------------------- process checks --- */
/** Every running Opera executable, so we never fight a running browser. */
function operaProcesses() {
  try {
    if (process.platform === 'win32') {
      const r = spawnSync('tasklist', ['/FI', 'IMAGENAME eq opera.exe', '/NH'], { encoding: 'utf8' });
      return String(r.stdout || '')
        .split(/\r?\n/)
        .map((line) => line.trim())
        .filter((line) => /^opera\.exe\s+\d+/i.test(line));
    }
    const r = spawnSync('pgrep', ['-fl', 'opera'], { encoding: 'utf8' });
    return String(r.stdout || '').split(/\r?\n/).filter((line) => /opera/i.test(line) && !/open-gx/.test(line));
  } catch (_) {
    return [];
  }
}

/** Close every Opera window: ask politely first, force only if it refuses. */
function closeOpera() {
  if (process.platform === 'win32') {
    spawnSync('taskkill', ['/IM', 'opera.exe', '/T'], { stdio: 'ignore' });
    for (let i = 0; i < 12; i++) {
      Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 400);
      if (!operaProcesses().length) return true;
    }
    if (operaProcesses().length) spawnSync('taskkill', ['/IM', 'opera.exe', '/T', '/F'], { stdio: 'ignore' });
    Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 1500);
    return !operaProcesses().length;
  }
  spawnSync('pkill', ['-TERM', '-f', 'Opera GX'], { stdio: 'ignore' });
  return true;
}

/* ------------------------------------------------------------ CDP helpers --- */
async function cdpJson(port, pathname, ms = 2500) {
  const res = await fetch(`http://127.0.0.1:${port}${pathname}`, { signal: AbortSignal.timeout(ms) });
  return res.json();
}

async function waitForBrowser(port, ms) {
  const started = Date.now();
  while (Date.now() - started < ms) {
    try {
      return await cdpJson(port, '/json/version', 1500);
    } catch (_) {
      await sleep(350);
    }
  }
  return null;
}

async function connect(wsUrl) {
  const ws = new WebSocket(wsUrl);
  let id = 0;
  const pending = new Map();
  await new Promise((resolve, reject) => {
    ws.onopen = resolve;
    ws.onerror = (e) => reject(new Error('CDP connect failed: ' + (e && e.message || e)));
  });
  ws.onmessage = (ev) => {
    let msg;
    try { msg = JSON.parse(ev.data); } catch (_) { return; }
    if (msg.id && pending.has(msg.id)) {
      const p = pending.get(msg.id);
      pending.delete(msg.id);
      if (msg.error) p.reject(new Error(msg.error.message || JSON.stringify(msg.error)));
      else p.resolve(msg.result);
    }
  };
  const send = (method, params) => new Promise((resolve, reject) => {
    const mid = ++id;
    pending.set(mid, { resolve, reject });
    ws.send(JSON.stringify({ id: mid, method, params: params || {} }));
  });
  return { ws, send, close: () => { try { ws.close(); } catch (_) {} } };
}

/**
 * The id Chromium gives an unpacked extension: SHA-256 of the absolute path
 * (UTF-16 on Windows), first 16 bytes, each nibble mapped 0-f → a-p. Knowing it
 * lets us check the install without installing anything ourselves.
 */
function unpackedId(dir) {
  const digest = crypto.createHash('sha256')
    .update(Buffer.from(dir, process.platform === 'win32' ? 'utf16le' : 'utf8'))
    .digest('hex')
    .slice(0, 32);
  return [...digest].map((c) => 'abcdefghijklmnop'[parseInt(c, 16)]).join('');
}

/** Open the popup in a background tab and report whether it is a real popup. */
async function popupRenders(port, id) {
  const version = await waitForBrowser(port, 5000);
  if (!version || !version.webSocketDebuggerUrl) return null;
  const browser = await connect(version.webSocketDebuggerUrl);
  let target = null;
  try {
    const created = await browser.send('Target.createTarget', {
      url: `chrome-extension://${id}/popup/popup.html`,
      background: true,
    });
    target = created && created.targetId;
    let page = null;
    for (let i = 0; i < 40 && !page; i++) {
      await sleep(200);
      const list = await cdpJson(port, '/json/list').catch(() => []);
      page = list.find((t) => String(t.url).startsWith(`chrome-extension://${id}/`));
    }
    if (!page) return { rendered: false, id: null };
    const conn = await connect(page.webSocketDebuggerUrl);
    const r = await conn.send('Runtime.evaluate', {
      expression: "({ id: (window.chrome && chrome.runtime && chrome.runtime.id) || null, version: (window.chrome && chrome.runtime && chrome.runtime.getManifest && chrome.runtime.getManifest().version) || '', button: !!document.getElementById('btn-start-auto') })",
      returnByValue: true,
    });
    conn.close();
    const value = (r && r.result && r.result.value) || {};
    /* The version is what tells a fresh load apart from an OLD copy the profile
     * still has installed — same id, older code, and every bug you just fixed
     * still present. */
    return { rendered: value.id === id, id: value.id || null, version: value.version || '', button: !!value.button };
  } catch (_) {
    return { rendered: false, id: null };
  } finally {
    if (target) { try { await browser.send('Target.closeTarget', { targetId: target }); } catch (_) {} }
    browser.close();
  }
}

/**
 * Prove JobHunter is really running in the browser we just started, and that
 * the browser can see the user's tabs. Returns {ok, id, tabs, linkedin, reason}.
 *
 * The first check is passive — the popup either renders or it does not. Only if
 * it does not do we load the build ourselves, so a failure here means the
 * browser genuinely refused the extension rather than "we never asked".
 */
async function verifyExtension(port, extensionDir) {
  const version = await waitForBrowser(port, 30000);
  if (!version || !version.webSocketDebuggerUrl) {
    return { ok: false, reason: 'the browser never answered on its debugging port' };
  }

  let id = unpackedId(extensionDir);
  let state = await popupRenders(port, id);

  if (!state || !state.rendered) {
    // Try the explicit load once — it works even when the command-line flag was
    // swallowed (already-running browser) or unsupported by this build.
    let loadError = '';
    const browser = await connect(version.webSocketDebuggerUrl);
    try {
      const loaded = await browser.send('Extensions.loadUnpacked', { path: extensionDir });
      if (loaded && loaded.id && loaded.id !== id) id = loaded.id;
    } catch (e) {
      loadError = e && e.message ? e.message : String(e);
    } finally {
      browser.close();
    }
    await sleep(700);
    state = await popupRenders(port, id);
    if (!state || !state.rendered) {
      return {
        ok: false,
        id,
        reason: `the popup does not render, so JobHunter is not installed in this browser${loadError ? ` (loading it failed: ${loadError})` : ''} — Opera may be blocking sideloaded extensions (allow it once in GX settings), or another profile is in use`,
      };
    }
  }

  /* The copy that is running must be THIS build. An older unpacked copy of
   * JobHunter still installed in the profile answers with its own version, and
   * the run would use that old code while the console shows the new one. */
  let expected = '';
  try {
    expected = JSON.parse(fs.readFileSync(path.join(extensionDir, 'manifest.json'), 'utf8')).version || '';
  } catch (_) {}
  const running = (state && state.version) || '';
  if (expected && running && running !== expected) {
    return {
      ok: false,
      id,
      version: running,
      expected,
      reason: `this browser is running JobHunter v${running}, but the build is v${expected} — an older copy of the extension is still installed. Remove it (or reload it from ${extensionDir}) in the browser's extensions page, then press Start auto-applying again`,
    };
  }

  const list = await cdpJson(port, '/json/list').catch(() => []);
  const pages = list.filter((t) => t.type === 'page');
  return {
    ok: true,
    id,
    version: running,
    expected,
    tabs: pages.length,
    linkedin: pages.filter((t) => /linkedin\.com/i.test(String(t.url))).length,
  };
}

/** Put the build folder on the clipboard so "Load unpacked" needs one paste. */
function copyToClipboard(text) {
  try {
    if (process.platform === 'win32') {
      spawnSync('clip', [], { input: text, stdio: ['pipe', 'ignore', 'ignore'] });
      return true;
    }
    if (process.platform === 'darwin') {
      spawnSync('pbcopy', [], { input: text, stdio: ['pipe', 'ignore', 'ignore'] });
      return true;
    }
    spawnSync('xclip', ['-selection', 'clipboard'], { input: text, stdio: ['pipe', 'ignore', 'ignore'] });
    return true;
  } catch (_) {
    return false;
  }
}

/* ------------------------------------------------------------------ launch --- */
function browserArgs(opts) {
  // The debugging port exists only so the launcher can prove the load; with
  // --no-verify there is no reason to expose one on the user's own browser.
  const debug = opts.verify === false ? [] : [`--remote-debugging-port=${opts.port}`, '--remote-allow-origins=*'];
  if (opts.myProfile) {
    // The user's own profile: no --user-data-dir, and above all no
    // --disable-extensions-except (that would switch off their other extensions).
    return [
      ...debug,
      '--restore-last-session',
      `--load-extension=${opts.out}`,
    ];
  }
  fs.mkdirSync(EXT_DIR, { recursive: true });
  return [
    `--user-data-dir=${PRIVATE_PROFILE}`,
    `--extensions-dir=${EXT_DIR}`,
    `--load-extension=${opts.out}`,
    `--disable-extensions-except=${opts.out}`,
    '--no-first-run',
    '--disable-default-apps',
    '--disable-sync',
    '--disable-background-networking',
    ...debug,
    'chrome://extensions',
  ];
}

async function freePort(start) {
  for (let port = start; port < start + 10; port++) {
    try {
      await fetch(`http://127.0.0.1:${port}/json/version`, { signal: AbortSignal.timeout(400) });
    } catch (_) {
      return port;                       // nothing answers here — free enough
    }
  }
  return start;
}

function run(cmd, argv) {
  const r = spawnSync(cmd, argv, { stdio: 'inherit', cwd: ROOT });
  if (r.status !== 0) {
    console.error(`\nFAILED: ${cmd} ${argv.join(' ')}`);
    process.exit(r.status || 1);
  }
}

async function main(argv) {
  const opts = parse(argv);
  const explicitOpera = opts.opera || process.env.OPERA_GX_PATH;
  let opera = explicitOpera;
  if (!opera) {
    try {
      opera = require('./find-opera.js').findOpera();
    } catch (_) {
      opera = null;
    }
  }
  if (!opera || !fs.existsSync(opera)) {
    console.error('Opera GX not found.');
    if (opera) console.error(`Looked at: ${opera}`);
    console.error('Pass the path explicitly:  node scripts/open-gx.js --opera "C:\\path\\to\\opera.exe"');
    return 1;
  }

  if (opts.build) {
    console.log('Building dist/extension …');
    run(process.execPath, [path.join('scripts', 'build.js')]);
  }
  if (!fs.existsSync(path.join(OUT, 'manifest.json'))) {
    console.error(`No build found at ${OUT} — run without --no-build.`);
    return 1;
  }

  /* A running GX swallows the extension flags, so say it plainly. */
  if (opts.myProfile) {
    let running = operaProcesses();
    if (running.length) {
      if (!opts.restart) {
        console.error('\nOpera GX is already running.');
        console.error('A browser that is already open ignores the extension flag — you would get a new');
        console.error('window with no JobHunter in it, which is exactly the "it does nothing" case.\n');
        console.error('Pick one:');
        console.error('  1. Close every Opera GX window yourself, then run this again');
        console.error('     (GX reopens your tabs from the last session).');
        console.error('  2. Run it with --restart to close GX automatically:');
        console.error('       npm run gx:mine -- --restart');
        console.error('  3. Or load it in your profile once, permanently:');
        console.error('       chrome://extensions → Developer mode → Load unpacked →');
        console.error(`       ${OUT}\n`);
        return 2;
      }
      console.log(`Closing ${running.length} Opera GX process(es) so the extension can load …`);
      if (!closeOpera()) {
        console.error('Opera GX is still running — close it by hand and try again.');
        return 2;
      }
    }
  }

  const port = opts.port || (await freePort(opts.myProfile ? 9222 : 9224));
  const args = browserArgs({ ...opts, port, out: OUT });

  console.log('');
  console.log(`Launching Opera GX`);
  console.log(`  browser : ${opera}`);
  console.log(`  profile : ${opts.myProfile ? 'YOUR OWN (tabs + logins visible to the extension)' : PRIVATE_PROFILE + ' (isolated)'}`);
  console.log(`  ext     : ${OUT}`);
  console.log('');

  const child = spawn(opera, args, { cwd: ROOT, detached: false, stdio: 'ignore' });
  let exited = null;
  child.on('error', (e) => {
    console.error('Could not launch Opera GX:', e.message);
    process.exitCode = 1;
  });
  child.on('exit', (code) => { exited = code; });

  if (opts.verify) {
    const result = await verifyExtension(port, OUT);
    if (result.ok) {
      console.log(`✓ JobHunter${result.version ? ` v${result.version}` : ''} is loaded — extension id ${result.id}`);
      console.log(`✓ This window can see ${result.tabs} open tab(s)${result.linkedin ? `, ${result.linkedin} of them LinkedIn` : ''}`);
      console.log('  Open the popup (puzzle piece → JobHunter) and press "Start auto-applying".');
      if (opts.myProfile) {
        const copied = copyToClipboard(OUT);
        console.log('');
        console.log('  Your tabs and logins are in this window — LinkedIn included, since this is the');
        console.log('  profile you are signed into. The extension is loaded for THIS session only, so');
        console.log('  running this command is what brings it back after a restart.');
        console.log('  To keep it permanently, load it once by hand:');
        console.log('    chrome://extensions → Developer mode on → Load unpacked →');
        console.log(`    ${OUT}`);
        if (copied) console.log('    (that folder is already on your clipboard — paste it in the file dialog)');
      }
    } else {
      console.error(`✗ Opera GX started, but JobHunter is not usable in it: ${result.reason}`);
      if (!opts.myProfile) {
        console.error('  Opera may be blocking sideloaded extensions on a fresh profile:');
        console.error('  open chrome://extensions in the new window and allow it once.');
      }
      process.exitCode = 1;
    }
  } else if (!opts.myProfile) {
    console.log('Opera GX started. JobHunter should be listed at chrome://extensions.');
  }

  if (opts.watch) {
    console.log('\nStarting the dev watcher (Ctrl+C to stop)…\n');
    run(process.execPath, [path.join('scripts', 'watch.js')]);
  } else if (exited === null) {
    console.log('\nDone. Re-run with --watch to auto-rebuild on every save.');
  }
  return process.exitCode || 0;
}

module.exports = { parse, browserArgs, operaProcesses, verifyExtension, unpackedId, freePort, OUT, PRIVATE_PROFILE };

if (require.main === module) {
  main(process.argv.slice(2)).then((code) => process.exit(code)).catch((e) => {
    console.error('launch failed:', e && e.message ? e.message : e);
    process.exit(1);
  });
}

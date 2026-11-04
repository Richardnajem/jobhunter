'use strict';

/*
 * start.bat is the one thing a user double-clicks, so its defaults are part of
 * the product:
 *
 *   - option 1 (their OWN Opera GX) is what "run" means — it must not depend on
 *     someone being at the keyboard to answer a prompt or beat a countdown.
 *   - the isolated test profile is still reachable, but only by asking for it.
 *   - both branches must actually call the launcher, and the failure message
 *     must name the one command that fixes "GX was already open".
 */

const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const path = require('path');

const BAT = path.join(__dirname, '..', '..', 'start.bat');
const text = () => fs.readFileSync(BAT, 'utf8');
/* Strip REM/echo bodies so a comment about option numbers cannot satisfy a check. */
const code = () => text()
  .split(/\r?\n/)
  .filter((line) => !/^\s*(rem\b|::|echo\b)/i.test(line))
  .join('\n');

test('start.bat exists at the project root', () => {
  assert.equal(fs.existsSync(BAT), true, BAT);
});

test('start.bat defaults to option 1 — your own Opera GX — with no prompt', () => {
  const src = code();
  assert.match(src, /set\s+"JH_MODE=mine"/i, 'the default mode is "mine"');
  assert.doesNotMatch(src, /\bchoice\b/i, 'no blocking choice prompt / countdown');
  assert.doesNotMatch(src, /set\s+\/p\b/i, 'no "set /p" prompt');
  /* A pause is only acceptable on a failure path: nothing may stop the start-up
   * sequence (check → test → build → console → GX → watcher) to ask anything. */
  const startUp = text().split('[1/6]')[0];
  assert.match(startUp, /set\s+"JH_MODE=mine"/i, 'the mode is chosen before the first step');
  assert.doesNotMatch(startUp, /\bchoice\b/i, 'no prompt before the start-up sequence');
  /* The one legitimate pause before step 1 is the hard stop for "Node is not
   * installed" — there is nothing to start in that case. Anything else would
   * make a double-click sit and wait. */
  const lines = startUp.split(/\r?\n/);
  lines.forEach((line, i) => {
    if (!/^\s*pause\b/i.test(line)) return;
    const near = lines.slice(Math.max(0, i - 4), i).join('\n');
    assert.match(near, /Node\.js was not found|Install Node/i,
      `pause at line ${i + 1} is not the Node-missing stop: ${near.trim()}`);
  });
});

test('the isolated profile is still reachable, but only on request', () => {
  const src = code();
  assert.match(src, /if\s+\/I\s+"%~1"=="test"\s+set\s+"JH_MODE=test"/i, '"start.bat test" selects it');
  assert.match(src, /if\s+"%~1"=="2"\s+set\s+"JH_MODE=test"/i, '"start.bat 2" selects it');
});

test('both profile branches call the launcher they name', () => {
  const src = code();
  assert.match(src, /call\s+npm\s+run\s+gx:mine/i, 'own profile → gx:mine');
  assert.match(src, /call\s+npm\s+run\s+gx\b/i, 'isolated profile → gx');
});

test('the failure path names the one command that fixes an open GX', () => {
  assert.match(text(), /gx:mine -- --no-build --restart/i);
  assert.match(text(), /Load unpacked -\^> %CD%\\extension\\dist\\extension/i);
});

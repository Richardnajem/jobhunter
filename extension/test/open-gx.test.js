'use strict';

/*
 * The launcher is the one piece that decides WHICH Opera GX the extension runs
 * in. Getting it wrong is what made "scan my open tabs" look broken: the
 * extension was in an isolated profile that has none of the user's tabs or
 * logins. These tests pin the two argument sets apart.
 */

const { test } = require('node:test');
const assert = require('node:assert/strict');
const path = require('path');

const launcher = require('../scripts/open-gx.js');

test('requiring the launcher does not start a browser', () => {
  assert.equal(typeof launcher.parse, 'function');
  assert.equal(typeof launcher.browserArgs, 'function');
  assert.ok(path.isAbsolute(launcher.OUT));
});

test('defaults: isolated profile, build, verify', () => {
  const opts = launcher.parse([]);
  assert.equal(opts.myProfile, false);
  assert.equal(opts.restart, false);
  assert.equal(opts.build, true);
  assert.equal(opts.verify, true);
  assert.equal(opts.watch, false);
});

test('--my-profile and its aliases select the user\'s own profile', () => {
  for (const flag of ['--my-profile', '--mine', '--real']) {
    assert.equal(launcher.parse([flag]).myProfile, true, flag);
  }
});

test('flags are read, build/verify can be turned off', () => {
  const opts = launcher.parse(['--my-profile', '--restart', '--no-build', '--no-verify', '--watch', '--port', '9333']);
  assert.deepEqual(
    { myProfile: opts.myProfile, restart: opts.restart, build: opts.build, verify: opts.verify, watch: opts.watch, port: opts.port },
    { myProfile: true, restart: true, build: false, verify: false, watch: true, port: 9333 },
  );
});

test('isolated launch keeps its own profile and its own extensions only', () => {
  const args = launcher.browserArgs({ myProfile: false, port: 9224, out: 'C:\\build' });
  assert.ok(args.some((a) => a.startsWith('--user-data-dir=')), 'isolated mode needs its own profile');
  assert.ok(args.some((a) => a.startsWith('--disable-extensions-except=')), 'isolated mode starts clean');
  assert.ok(args.includes('--load-extension=C:\\build'));
  assert.ok(args.includes('--remote-debugging-port=9224'));
});

test('"my own profile" never overrides the profile and never disables the user\'s extensions', () => {
  const args = launcher.browserArgs({ myProfile: true, port: 9222, out: 'C:\\build' });
  assert.equal(args.some((a) => a.startsWith('--user-data-dir=')), false, 'must use the real profile');
  assert.equal(args.some((a) => a.startsWith('--extensions-dir=')), false);
  assert.equal(args.some((a) => a.startsWith('--disable-extensions-except=')), false, 'would switch off the user\'s other extensions');
  assert.ok(args.includes('--load-extension=C:\\build'));
  assert.ok(args.includes('--restore-last-session'), 'the user\'s tabs come back after --restart');
  assert.ok(args.includes('--remote-debugging-port=9222'));
});

test('no debugging port is exposed when verification is off', () => {
  for (const myProfile of [true, false]) {
    const args = launcher.browserArgs({ myProfile, verify: false, port: 9222, out: 'C:\\build' });
    assert.equal(args.some((a) => a.startsWith('--remote-debugging-port=')), false, `myProfile=${myProfile}`);
  }
});

test('unpackedId is the Chromium 32-character a-p id', () => {
  const id = launcher.unpackedId(path.join(launcher.OUT));
  assert.equal(id.length, 32);
  assert.match(id, /^[a-p]{32}$/);
  assert.notEqual(launcher.unpackedId(path.join(launcher.OUT, 'x')), id, 'moving the folder changes the id');
});

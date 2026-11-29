'use strict';

/*
 * "Never run on these sites" must actually match what the user typed.
 *
 * Two real failures this guards:
 *  1. The list is a textarea, so a pasted URL ("https://mail.google.com/mail/u/0")
 *     never equalled a hostname and the block was silently ignored.
 *  2. The old matcher used host.includes(entry), which blocked innocent hosts:
 *     an entry of "app" hit "apply.workable.com".
 */

const { test, beforeEach } = require('node:test');
const assert = require('node:assert/strict');

function loadMatcher() {
  delete require.cache[require.resolve('../lib/api.js')];
  delete globalThis.jafBlockedHostMatch;
  globalThis.chrome = {};
  require('../lib/api.js');
  return globalThis.jafBlockedHostMatch;
}

let match;
beforeEach(() => { match = loadMatcher(); });

test('an exact host is blocked', () => {
  assert.equal(match('mail.google.com', ['mail.google.com']), true);
});

test('a parent-domain entry blocks its subdomains', () => {
  assert.equal(match('apply.workable.com', ['workable.com']), true);
});

test('a pasted URL blocks the host it points at', () => {
  assert.equal(match('mail.google.com', ['https://mail.google.com/mail/u/0/#inbox']), true);
});

test('a URL with www, port and query still matches the host', () => {
  assert.equal(match('jobs.example.com', ['https://www.jobs.example.com:443/search?q=1']), true);
});

test('a bare word matches a label of the host', () => {
  assert.equal(match('apply.workable.com', ['workable']), true);
});

test('a blocked site does not leak onto unrelated hosts', () => {
  assert.equal(match('notgoogle.com', ['google.com']), false);
  assert.equal(match('apply.workable.com', ['app']), false);
});

test('blank and malformed entries are ignored', () => {
  assert.equal(match('example.com', ['', '   ', 'https://', '/jobs']), false);
});

test('a missing list blocks nothing', () => {
  assert.equal(match('example.com', undefined), false);
  assert.equal(match('example.com', null), false);
});

test('an empty host is never blocked', () => {
  assert.equal(match('', ['example.com']), false);
});

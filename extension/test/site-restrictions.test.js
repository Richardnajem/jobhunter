'use strict';

/*
 * Where JobHunter is allowed to act.
 *
 * Two rules, both asked for after it ran on pages nobody wanted it on:
 *
 *  1. "Never run on these sites" is absolute and permanent (the matcher tests
 *     live in test/blocked-sites.test.js; the gates that USE it are asserted by
 *     name in scripts/check.js, which `npm run verify` runs).
 *  2. Automatic work happens only on a job page: LinkedIn and the other known
 *     boards on a posting/application/results address, or any page that reads
 *     like a posting. A webmail inbox, a news comment box and a shop's checkout
 *     are left alone.
 *
 * These tests pin the shared rule (`JobContextLib.isJobPlaceUrl`) and the
 * keyword rule, so the content script cannot drift from lib/jobboards.js.
 */

const { test } = require('node:test');
const assert = require('node:assert/strict');

require('../lib/jobboards.js');
require('../lib/jobcontext.js');
const JC = globalThis.JobContextLib;

test('a LinkedIn posting and an application form are job places', () => {
  assert.equal(JC.isJobPlaceUrl('https://www.linkedin.com/jobs/view/4481531152/'), true);
  assert.equal(JC.isJobPlaceUrl('https://jobs.lever.co/acme/abc/apply'), true);
  assert.equal(JC.isJobPlaceUrl('https://acme.wd5.myworkdayjobs.com/en-US/careers/job/1'), true);
});

test('a job-results list is a job place (read, never filled)', () => {
  assert.equal(JC.isJobPlaceUrl('https://www.linkedin.com/jobs/search/?keywords=operations'), true);
  assert.equal(JC.isJobPlaceUrl('https://www.bayt.com/en/uae/jobs/?page=2'), true);
});

test('a known board on a non-job address is not a job place', () => {
  /* A feed post, a sign-in page and a classifieds list all live on a "known
   * board" — the board alone must never be enough. */
  assert.equal(JC.isJobPlaceUrl('https://www.linkedin.com/feed/update/urn:li:share:1'), false);
  assert.equal(JC.isJobPlaceUrl('https://secure.indeed.com/account/login'), false);
  assert.equal(JC.isJobPlaceUrl('https://www.dubizzle.com/'), false);
});

test('ordinary sites are not job places', () => {
  for (const url of [
    'https://mail.google.com/mail/u/0/#inbox',
    'https://www.youtube.com/watch?v=1',
    'https://www.instagram.com/p/abc/',
    'https://example-shop.com/checkout',
    'https://news.example.com/2026/12/some-story',
  ]) {
    assert.equal(JC.isJobPlaceUrl(url), false, url);
  }
});

test('an unknown careers page is recognised by its own wording', () => {
  /* No board adapter and no job-shaped address — the DOM rule carries it. */
  const posting = JC.analyze({
    url: 'https://careers.example-company.com/opportunities/88213',
    title: 'Site Operations Manager',
    description: [
      'Job description: own the daily operation of the cooling plant.',
      'Key responsibilities: scheduling, vendor management, reporting.',
      'Requirements: 5+ years of experience in facilities management.',
      'Apply now.',
    ].join('\n'),
  });
  assert.equal(posting.isJob, true);
  assert.equal(JC.isJobPlaceUrl('https://careers.example-company.com/opportunities/88213'), false,
    'the URL rule alone must not claim it; the wording is what decides');
});

test('a webmail inbox does not read like a posting', () => {
  const notJob = JC.analyze({
    url: 'https://mail.google.com/mail/u/0/#inbox',
    title: 'Inbox (12) — me@example.com',
    description: 'Reply, Forward, Archive. Please leave this field blank. Search mail.',
  });
  assert.equal(notJob.isJob, false);
});

test('a shop checkout does not read like a posting', () => {
  const notJob = JC.analyze({
    url: 'https://example-shop.com/checkout',
    title: 'Checkout',
    description: 'Your order, delivery address, card payment, place order. Full-time delivery available.',
  });
  assert.equal(notJob.isJob, false);
});

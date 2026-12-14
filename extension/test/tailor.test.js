'use strict';

/*
 * The word-only CV tailor.
 *
 * The promise it makes is narrow on purpose: it changes words in plain text and
 * nothing else. No font, no heading, no layout — so a tailored CV for one job
 * cannot break the design of the CV the user made, and the uploaded file is
 * still the file that gets attached.
 */

const { test } = require('node:test');
const assert = require('node:assert/strict');

require('../lib/tailor.js');
const T = globalThis.TailorLib;

const CV = [
  'Richard Najem',
  'Sales and Marketing Specialist with 6+ years of experience.',
  'Account Manager at Fidme — B2B campaigns, retail and F&B clients.',
  'Pre-sales walkthroughs for SaaS platforms.',
].join('\n');

test('a word change touches whole words only', () => {
  const r = T.replaceWords(CV, [{ from: 'sales', to: 'account management' }]);
  assert.equal(r.count, 1, 'Pre-sales must not be rewritten');
  assert.match(r.text, /^Richard Najem\naccount management and Marketing Specialist/m);
  assert.match(r.text, /Pre-sales walkthroughs/);
});

test('a changed word is reported, and a word that is not there changes nothing', () => {
  const hit = T.replaceWords(CV, [{ from: 'retail', to: 'hospitality' }]);
  assert.equal(hit.count, 1);
  assert.deepEqual(hit.changes, [{ from: 'retail', to: 'hospitality', count: 1 }]);
  const miss = T.replaceWords(CV, [{ from: 'kubernetes', to: 'docker' }]);
  assert.equal(miss.count, 0);
  assert.equal(miss.text, CV);
});

test('every occurrence is counted, case-insensitively by default', () => {
  const r = T.replaceWords('Sales, SALES and pre-sales.', [{ from: 'sales', to: 'growth' }]);
  assert.equal(r.count, 2);
  assert.equal(r.text, 'growth, growth and pre-sales.');
});

test('case can be kept when the caller asks for it', () => {
  const r = T.replaceWords('Sales and sales', [{ from: 'sales', to: 'growth' }], { caseSensitive: true });
  assert.equal(r.count, 1);
  assert.equal(r.text, 'Sales and growth');
});

test('the tool returns text only — there is no formatting to break', () => {
  const r = T.replaceWords(CV, [{ from: 'sales', to: 'growth' }]);
  assert.deepEqual(Object.keys(r).sort(), ['changes', 'count', 'text']);
  assert.equal(typeof r.text, 'string');
  assert.doesNotMatch(r.text, /<\/?(b|i|u|span|font|div|p|h1)\b/i);
});

test('the design guarantee is stated on the tool', () => {
  assert.match(T.WORD_ONLY_NOTE, /words only/i);
  assert.match(T.WORD_ONLY_NOTE, /font|layout/i);
});

test('missing words come from the posting, most-used first', () => {
  const posting = [
    'We are hiring an Operations Manager.',
    'Requirements: procurement, procurement leadership, vendor management.',
    'You will own facilities operations and service delivery.',
  ].join(' ');
  const cv = 'Operations manager with vendor management experience.';
  const gaps = T.missingKeywords(posting, cv, 10).map((g) => g.word);
  assert.ok(gaps.includes('procurement'), 'a word the CV never says is offered');
  assert.ok(!gaps.includes('vendor'), 'a word the CV already has is not offered');
  assert.ok(!gaps.includes('requirements'), 'advert filler is ignored');
  assert.equal(gaps[0], 'procurement', 'the most repeated word comes first');
});

test('a plural in the CV covers the singular in the posting', () => {
  const gaps = T.missingKeywords('Manage operations and budgets.', 'Operations lead.', 5);
  assert.ok(!gaps.some((g) => g.word === 'operations'));
});

test('automatic tailoring adds only words the CV already proves', () => {
  const posting = [
    'B2B sales and retail marketing manager wanted.',
    'Requirements: kubernetes, sales, retail marketing.',
  ].join(' ');
  const r = T.autoTailor(CV, posting);
  assert.ok(r.added.length >= 3);
  assert.ok(!r.added.includes('kubernetes'), 'a skill the CV never mentions is never added');
  const cvWords = new Set(T.words(CV).map(T.stem));
  for (const word of r.added) {
    assert.ok(cvWords.has(T.stem(word)), `${word} must already be in the CV`);
  }
  assert.match(r.text, /^Highlights for this role: /m);
});

test('the highlights line sits below the name and the headline', () => {
  const r = T.autoTailor(CV, 'B2B sales, retail and marketing roles');
  const lines = r.text.split('\n');
  assert.equal(lines[0], 'Richard Najem');
  assert.match(lines[1], /Sales and Marketing Specialist/);
  assert.match(lines[2], /^Highlights for this role: /);
});

test('running it twice leaves one line, not two', () => {
  const once = T.autoTailor(CV, 'B2B sales, retail and marketing roles');
  const twice = T.autoTailor(once.text, 'B2B sales, retail and marketing roles');
  const count = (twice.text.match(/Highlights for this role:/g) || []).length;
  assert.equal(count, 1);
});

test('a posting that shares nothing with the CV leaves it alone', () => {
  const r = T.autoTailor(CV, 'Kubernetes, terraform, golang and rust.');
  assert.deepEqual(r.added, []);
  assert.equal(r.text, CV);
  assert.match(r.reason, /too few words/i);
});

test('automatic tailoring never invents a claim', () => {
  const posting = 'Senior Kubernetes engineer. Kubernetes kubernetes terraform.';
  const r = T.autoTailor('Python developer with 3 years of experience.', posting);
  assert.deepEqual(r.added, []);
  assert.doesNotMatch(r.text, /kubernetes|terraform/i);
});

test('every gap carries the word and a count', () => {
  for (const gap of T.missingKeywords('kubernetes kubernetes terraform', 'python only', 5)) {
    assert.equal(typeof gap.word, 'string');
    assert.ok(gap.count >= 1);
  }
});

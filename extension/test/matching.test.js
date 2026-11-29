'use strict';

/*
 * CV ↔ posting matching tests.
 *
 * The behaviour that matters: a title in the user's own field (operations /
 * B2B sales / account management) matches, an unrelated one does not, and
 * every decision comes with a reason the popup can show. The titles below are
 * taken from a real LinkedIn search so the thresholds are tuned against
 * reality, not invented strings.
 */

const { test } = require('node:test');
const assert = require('node:assert/strict');

require('../lib/matching.js');
const M = globalThis.MatchingLib;

const PROFILE = {
  resumeText: 'Richard Najem — Operations and Services Senior Coordinator at Salient Fidelity Real Estate. ' +
    'Lean Six Sigma DMAIC, SOP development, P&L, vendor SLA negotiation, B2B sales, Apollo, HubSpot. ' +
    'Managed tenant contracts, client retention and full-cycle account acquisition.',
  basics: {
    desiredTitle: 'Operations Manager / B2B Sales Specialist',
    currentTitle: 'Senior Operations & Admin Specialist',
    headline: 'Senior Operations & Admin Specialist | B2B Sales & Account Management',
    summary: 'Efficiency-driven Operations & IT Specialist with 6+ years of experience streamlining cross-functional workflows.',
    skills: 'Operations Management, SOP Development, KPI Tracking, Full-Cycle B2B Sales, Contract Negotiation, Client Retention.',
  },
  experiences: [
    { title: 'Operations and Services Senior Coordinator', description: 'Direct operations and P&L for real estate portfolios, lead contract negotiations.' },
    { title: 'Senior Sales Consultant', description: 'Executed B2B sales, expanded pipeline, closed multi-year SaaS agreements.' },
  ],
};

const SETTINGS = { autopilot: { search: {} } };

function score(title, extra) {
  const targets = M.buildTargets(PROFILE, SETTINGS);
  return M.scoreJob(Object.assign({ title, company: 'Acme', location: 'Dubai, UAE' }, extra || {}), targets);
}

test('the CV produces target titles and the default role families', () => {
  const targets = M.buildTargets(PROFILE, SETTINGS);
  assert.equal(targets.hasCv, true);
  assert.ok(targets.titles.includes('operations manager'), JSON.stringify(targets.titles));
  assert.ok(targets.titles.includes('b2b sales specialist'), JSON.stringify(targets.titles));
  assert.ok(targets.families.length >= 5);
  assert.equal(targets.minScore, M.DEFAULT_MIN_SCORE);
});

test('a profile without a CV matches nothing, and says so', () => {
  const targets = M.buildTargets({}, SETTINGS);
  assert.equal(targets.hasCv, false);
  const r = M.scoreJob({ title: 'B2B Sales Manager' }, targets);
  assert.equal(r.matched, false);
  assert.match(r.reason, /no CV saved/);
});

test('sales / operations / account-management titles match', () => {
  for (const title of [
    'B2B Sales Manager',
    'Senior Business Development Executive',
    'Account Manager',
    'Operations Manager',
    'Business Development Manager - Dubai',
    'Head of Operations',
  ]) {
    const r = score(title);
    assert.equal(r.matched, true, `${title} → ${r.score} (${r.reason})`);
    assert.ok(r.score >= M.DEFAULT_MIN_SCORE, title);
    assert.ok(r.family, `${title} should name a family`);
  }
});

test('unrelated titles are skipped with a reason naming the CV roles', () => {
  for (const title of ['Automotive Service Manager', 'Senior Accountant', 'Registered Nurse', 'Warehouse Picker']) {
    const r = score(title);
    assert.equal(r.matched, false, `${title} unexpectedly matched (${r.score}: ${r.reason})`);
    assert.match(r.reason, /none of the CV roles/);
  }
});

test('a title hit alone can match, but junior wording does not', () => {
  const manager = score('Sales Manager');
  const assistant = score('Sales Assistant');
  assert.equal(manager.matched, true);
  assert.equal(assistant.matched, false, `Sales Assistant → ${assistant.score} (${assistant.reason})`);
  assert.ok(manager.score > assistant.score);
});

test('excluded keywords (intern/trainee) stop a posting outright', () => {
  const r = score('Business Development Intern');
  assert.equal(r.matched, false);
  assert.match(r.reason, /excluded/);
});

test('already applied postings are never matched again', () => {
  const r = score('Operations Manager', { applied: true });
  assert.equal(r.matched, false);
  assert.equal(r.reason, 'already applied');
});

test('the description adds evidence, but the title stays dominant', () => {
  const thin = score('Operations Manager');
  const rich = score('Operations Manager', {
    description: 'SOP development, procurement, service delivery and process improvement across operations teams.',
  });
  assert.ok(rich.score >= thin.score, `${rich.score} vs ${thin.score}`);
  assert.equal(rich.family, 'operations');
});

test('a description that names the CV roles matches a creatively-worded title', () => {
  const r = score('Client Growth Lead', {
    description: 'Own the B2B sales pipeline, run account management for key clients, close revenue deals ' +
      'and protect client retention across the region.',
  });
  assert.equal(r.basis, 'description', 'the answer says it was the body, not the title');
  assert.equal(r.matched, true, `${r.score} (${r.reason})`);
  assert.ok(r.score >= M.DEFAULT_MIN_SCORE && r.score <= 60, `description evidence stays below a title hit: ${r.score}`);
  assert.match(r.reason, /description/);
});


test('a weak or unrelated description does not rescue an unrelated title', () => {
  const nurse = score('Registered Nurse', { description: 'Patient care, shift handovers, clinical documentation.' });
  assert.equal(nurse.matched, false);
  assert.match(nurse.reason, /none of the CV roles/);

  const oneMention = score('Client Growth Lead', { description: 'You will own sales.' });
  assert.equal(oneMention.matched, false, `${oneMention.score} (${oneMention.reason})`);
  assert.match(oneMention.reason, /below the 50 threshold/);
});

test('minScore is honoured and the reason explains a below-threshold skip', () => {
  const targets = M.buildTargets(PROFILE, SETTINGS);
  const low = M.scoreJob({ title: 'Customer Experience Manager' }, targets, { minScore: 0 });
  assert.ok(low.score > 0);
  assert.equal(low.matched, true);
  const strict = M.scoreJob({ title: 'Customer Experience Manager' }, targets, { minScore: 100 });
  assert.equal(strict.matched, false);
  assert.match(strict.reason, /below the 100 threshold/);
});

test('the user\'s own target title gets a boost', () => {
  const plain = score('Operations Lead');
  const exact = score('Operations Manager');
  assert.ok(exact.score >= plain.score, `${exact.score} vs ${plain.score}`);
  assert.match(exact.reason, /target role/);
});

test('extra keywords and family selection are settings-driven', () => {
  const off = M.scoreJob({ title: 'Community Manager' }, M.buildTargets(PROFILE, SETTINGS));
  assert.equal(off.matched, false, off.reason);

  const withKeyword = M.buildTargets(PROFILE, { autopilot: { search: { extraKeywords: ['community manager'] } } });
  const on = M.scoreJob({ title: 'Community Manager' }, withKeyword);
  assert.equal(on.matched, true, on.reason);

  const salesOnly = M.buildTargets(PROFILE, { autopilot: { search: { families: ['sales'] } } });
  assert.equal(M.scoreJob({ title: 'Operations Manager' }, salesOnly).matched, false);
  assert.equal(M.scoreJob({ title: 'Sales Manager' }, salesOnly).matched, true);
});

test('hasPhrase matches whole phrases only (no "sales" inside "wholesale")', () => {
  assert.equal(M.hasPhrase('Wholesale Manager', 'sales'), false);
  assert.equal(M.hasPhrase('B2B Sales Manager', 'sales'), true);
  assert.equal(M.hasPhrase('Head of Operations', 'operations'), true);
});

test('rankJobs sorts best-first and splits matched from skipped', () => {
  const targets = M.buildTargets(PROFILE, SETTINGS);
  const ranked = M.rankJobs([
    { title: 'Automotive Service Manager' },
    { title: 'Operations Manager' },
    { title: 'Account Manager' },
  ], targets, {});
  assert.equal(ranked.matched.length, 2);
  assert.equal(ranked.skipped.length, 1);
  assert.ok(ranked.matched[0].match.score >= ranked.matched[1].match.score);
  assert.equal(ranked.all.length, 3);
});

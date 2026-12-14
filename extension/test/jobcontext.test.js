'use strict';

const { test } = require('node:test');
const assert = require('node:assert/strict');

require('../lib/jobcontext.js');
const JC = globalThis.JobContextLib;

test('analyze: a real posting is a job (keywords, description, Apply)', () => {
  const job = JC.analyze({
    url: 'https://example.com/careers/ops-manager',
    title: 'Operations Manager',
    company: 'Acme',
    location: 'Abu Dhabi, UAE',
    description: [
      'About the role',
      'Job description: you will own daily operations and site workflow.',
      'Key responsibilities include procurement, SOP work and service delivery.',
      'Requirements: 5+ years of experience, proven experience in facilities management.',
      'Apply now to join our team.',
    ].join('\n'),
  });
  assert.equal(job.isJob, true);
  assert.ok(job.score >= JC.JOB_MIN_SCORE);
  assert.equal(job.category, 'operations');
  assert.ok(job.signals.length >= 4);
});

test('analyze: an ordinary article is not a job', () => {
  const job = JC.analyze({
    url: 'https://example.com/news/climate-2026',
    title: 'Climate report released',
    description: 'The report describes new temperature data. Analysts reviewed the numbers. It was published on Monday.',
  });
  assert.equal(job.isJob, false);
  assert.ok(job.score < JC.JOB_MIN_SCORE);
});

test('analyze: a known board counts as evidence on its own', () => {
  const job = JC.analyze({ title: 'Account Manager', knownBoard: true });
  assert.equal(job.isJob, true);
  assert.equal(job.category, 'account-management');
});

test('detectCategory: sales wording picks the sales CV field', () => {
  const c = JC.detectCategory({ title: 'B2B Sales Executive', description: 'Key account and revenue growth role.' });
  assert.equal(c.id, 'sales');
});

test('chooseProfile: the CV whose category matches the job is attached', () => {
  const profile = {
    resumeText: 'MAIN RESUME',
    resumeFile: { name: 'main.pdf', type: 'application/pdf' },
    cvVariants: [
      { id: 'a', name: 'Sales CV', category: 'sales', resumeText: 'SALES CV' },
      { id: 'b', name: 'Tech CV', category: 'technology', resumeText: 'TECH CV' },
    ],
  };
  const job = JC.analyze({
    title: 'Sales Manager',
    description: 'B2B sales, revenue and key account management. Requirements: 5 years of experience.',
  });
  const picked = JC.chooseProfile(profile, job);
  assert.equal(picked.cv.name, 'Sales CV');
  assert.equal(picked.profile.resumeText, 'SALES CV');
  assert.equal(picked.profile.resumeFile.name, 'main.pdf', 'a CV without its own file keeps the main one');
});

test('chooseProfile: a CV file replaces the main resume file too', () => {
  const profile = {
    resumeText: 'MAIN',
    resumeFile: { name: 'main.pdf' },
    cvVariants: [
      {
        id: 'a', name: 'Sales CV', category: 'sales',
        resumeFile: { name: 'sales.pdf', type: 'application/pdf', base64: 'AAA' },
      },
    ],
  };
  const job = JC.analyze({ title: 'Sales Manager', description: 'B2B sales and key accounts. Requirements listed.' });
  const picked = JC.chooseProfile(profile, job);
  assert.equal(picked.profile.resumeFile.name, 'sales.pdf');
  assert.equal(picked.profile.resumeText, 'MAIN');
});

test('chooseProfile: a keyword-only CV can win without a category', () => {
  const profile = {
    resumeText: 'MAIN',
    cvVariants: [
      { id: 'a', name: 'Real estate CV', category: 'any', keywords: ['leasing', 'landlord'], resumeText: 'RE CV' },
      { id: 'b', name: 'Other CV', category: 'marketing', resumeText: 'MKT CV' },
    ],
  };
  const job = JC.analyze({
    title: 'Leasing Consultant',
    description: 'Work with landlords and tenants on property leasing. Requirements: experience.',
  });
  const picked = JC.chooseProfile(profile, job);
  assert.equal(picked.cv.name, 'Real estate CV');
});

test('chooseProfile: no match keeps the main resume; no variants is a no-op', () => {
  const job = JC.analyze({ title: 'Nurse', description: 'Clinical role. Requirements: 3 years experience.' });
  const withVariants = JC.chooseProfile({
    resumeText: 'MAIN',
    cvVariants: [{ id: 'a', name: 'Sales CV', category: 'sales', resumeText: 'SALES' }],
  }, job);
  assert.equal(withVariants.profile.resumeText, 'MAIN');

  const noVariants = JC.chooseProfile({ resumeText: 'MAIN' }, job);
  assert.equal(noVariants.profile.resumeText, 'MAIN');
  assert.equal(noVariants.cv, null);
});

test('extractJobFromDocument: an unknown host is not "a known job board"', () => {
  /* boardFor always returns an adapter (GENERIC for an unknown host). Treating
   * that object as evidence called every page a posting — Gmail answered as a
   * job in the all-tabs test. */
  const previous = globalThis.JobBoards;
  globalThis.JobBoards = {
    boardFor: () => ({ id: 'generic', hosts: [] }),
    detect: () => null,
  };
  try {
    const doc = {
      title: 'Inbox (3) - Mail',
      body: { innerText: 'Gmail Search mail Compose Inbox Sent Drafts Meet Sign in Send feedback' },
      querySelector() { return null; },
      querySelectorAll() { return []; },
    };
    const job = JC.extractJobFromDocument(doc, 'https://mail.google.com/mail/u/3/#inbox');
    assert.equal(job.isJob, false);
    assert.ok(!job.signals.includes('a known job board'), 'the generic adapter is not a board');
  } finally {
    globalThis.JobBoards = previous;
  }
});

test('extractJobFromDocument: a known host is not a job on every page', () => {
  /* LinkedIn feed posts, Indeed's sign-in page and dubizzle classifieds are on
   * "known boards" and were counted as postings in the all-tabs test. */
  const previous = globalThis.JobBoards;
  globalThis.JobBoards = {
    detect: () => ({ id: 'linkedin', hosts: ['linkedin.com'] }),
    isJobListing: () => false,
    isApplicationUrl: () => false,
  };
  try {
    const doc = {
      title: 'Post | LinkedIn',
      body: { innerText: 'Feed post about a team lunch. 12 likes, 3 comments.' },
      querySelector() { return null; },
      querySelectorAll() { return []; },
    };
    const feed = JC.extractJobFromDocument(doc, 'https://www.linkedin.com/feed/update/urn:li:activity:1');
    assert.equal(feed.isJob, false);
    assert.ok(!feed.signals.includes('a known job board'));
  } finally {
    globalThis.JobBoards = previous;
  }
});

test('analyze: the page body counts as evidence, not only the chosen description', () => {
  const job = JC.analyze({
    url: 'https://jobxdubai.com/job-board',
    title: 'Job board',
    description: 'We are hiring',
    bodyText: 'Manager Operations - Local Shops. Responsibilities: run the shops. Requirements: 5 years of experience. Apply now.',
  });
  assert.equal(job.isJob, true);
});

test('extractJobFromDocument: a product page is not a job (no posting parts in the body)', () => {
  const doc = {
    title: 'Essential Cashback Credit Card | ADCB',
    body: { innerText: 'Credit card. Eligibility requirements. Apply now. Salary transfer available. Fees and charges apply.' },
    querySelector() { return null; },
    querySelectorAll() { return []; },
  };
  const job = JC.extractJobFromDocument(doc, 'https://www.adcb.com/en/personal/cards/credit-cards/essential-cashback-credit-card');
  assert.equal(job.isJob, false);
});

test('extractJobFromDocument: reads an unknown careers page from its own text', () => {
  const bodyText = [
    'Operations Manager - Acme Careers',
    'About the role',
    'Job description: own daily operations.',
    'Key responsibilities: procurement, SOP and workflow.',
    'Requirements: 5+ years of experience.',
    'Apply now',
  ].join(' ');
  const doc = {
    title: 'Operations Manager | Acme',
    body: { innerText: bodyText },
    querySelector(sel) {
      if (sel.includes('og:title')) return { content: 'Operations Manager' };
      if (sel.includes('og:site_name')) return { content: 'Acme' };
      if (sel === 'h1') return { textContent: 'Operations Manager' };
      return null;
    },
    querySelectorAll() { return []; },
  };
  const job = JC.extractJobFromDocument(doc, 'https://acme.example/careers/ops');
  assert.equal(job.title, 'Operations Manager');
  assert.equal(job.company, 'Acme');
  assert.equal(job.isJob, true);
  assert.equal(job.category, 'operations');
});

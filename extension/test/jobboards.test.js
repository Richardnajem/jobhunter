'use strict';

const { test } = require('node:test');
const assert = require('node:assert/strict');

require('../lib/jobboards.js');
const JB = globalThis.JobBoards;

test('boardFor matches exact hosts and subdomains', () => {
  assert.equal(JB.boardFor('https://www.linkedin.com/jobs/view/123').id, 'linkedin');
  assert.equal(JB.boardFor('https://linkedin.com/jobs/view/123').id, 'linkedin');
  assert.equal(JB.boardFor('https://boards.greenhouse.io/acme/jobs/1').id, 'greenhouse');
  assert.equal(JB.boardFor('https://acme.wd5.myworkdayjobs.com/en-US/careers/job/1').id, 'workday');
  assert.equal(JB.boardFor('https://careers.example-company.com/apply/42').id, 'generic');
});

test('boardFor never throws on junk URLs', () => {
  for (const bad of ['', null, undefined, 'not a url', 'javascript:void(0)']) {
    assert.equal(JB.boardFor(bad).id, 'generic');
  }
});

test('every board has a unique id and a listing pattern', () => {
  const ids = JB.BOARDS.map((b) => b.id);
  assert.equal(new Set(ids).size, ids.length, 'duplicate board id');
  for (const b of JB.BOARDS) {
    assert.ok(Array.isArray(b.listing) && b.listing.length, `${b.id} needs listing patterns`);
  }
});

test('isJobListing is true on postings and false on search pages', () => {
  assert.equal(JB.isJobListing('https://www.linkedin.com/jobs/view/4012345678/'), true);
  assert.equal(JB.isJobListing('https://www.linkedin.com/jobs/search/?keywords=ops'), true);
  assert.equal(JB.isJobListing('https://www.linkedin.com/feed/'), false);
  assert.equal(JB.isJobListing('https://example.com/'), false, 'non-board host is not a job listing');
});

test('isApplicationUrl recognises ATS application paths', () => {
  assert.equal(JB.isApplicationUrl('https://jobs.lever.co/acme/abc/apply'), true);
  assert.equal(JB.isApplicationUrl('https://boards.greenhouse.io/acme/jobs/1/embed/job_app'), true);
  assert.equal(JB.isApplicationUrl('https://jobs.lever.co/acme/abc'), false);
});

test('selectorsFor puts board-specific selectors ahead of the shared ones', () => {
  const sels = JB.selectorsFor('https://www.linkedin.com/jobs/view/1');
  assert.equal(sels.apply[0], 'button.jobs-apply-button');
  assert.ok(sels.apply.length > 1, 'shared selectors are appended');
  assert.ok(sels.next.length > 0 && sels.submit.length > 0);
});

test('selectorsFor deduplicates and every board yields all roles', () => {
  for (const b of JB.BOARDS) {
    const sels = JB.mergeSelectors(b);
    for (const role of ['apply', 'next', 'submit', 'title', 'company', 'location', 'form']) {
      assert.ok(Array.isArray(sels[role]) && sels[role].length, `${b.id} missing ${role}`);
      assert.equal(new Set(sels[role]).size, sels[role].length, `${b.id} has duplicate ${role} selectors`);
    }
  }
});

test('hintsFor always offers apply, next and submit wording', () => {
  const h = JB.hintsFor('https://www.indeed.com/viewjob?jk=1');
  assert.ok(h.apply.includes('easily apply'));
  assert.ok(h.next.includes('continue'));
  assert.ok(h.submit.includes('submit'));
});

test('applyAllowed honours allow and block lists', () => {
  assert.equal(JB.applyAllowed({}, 'linkedin').ok, true);
  assert.equal(JB.applyAllowed({ boards: { allow: [], block: [] } }, 'linkedin').ok, true);

  const blocked = JB.applyAllowed({ boards: { block: ['workday'] } }, 'workday');
  assert.equal(blocked.ok, false);
  assert.match(blocked.reason, /block list/);

  const notAllowed = JB.applyAllowed({ boards: { allow: ['linkedin'] } }, 'indeed');
  assert.equal(notAllowed.ok, false);
  assert.match(notAllowed.reason, /allow list/);

  assert.equal(JB.applyAllowed({ boards: { allow: ['linkedin', 'indeed'] } }, 'indeed').ok, true);
});

test('jobFromJsonLdText reads a schema.org JobPosting', () => {
  const script = JSON.stringify({
    '@context': 'https://schema.org',
    '@type': 'JobPosting',
    title: 'Operations Manager',
    hiringOrganization: { name: 'Salient Fidelity' },
    jobLocation: { address: { addressLocality: 'Abu Dhabi', addressRegion: 'AZ', addressCountry: 'AE' } },
    description: '<p>Run the show</p>',
    datePosted: '2026-01-05',
  });
  const job = JB.jobFromJsonLdText([script], 'https://example.com/job/1');
  assert.equal(job.title, 'Operations Manager');
  assert.equal(job.company, 'Salient Fidelity');
  assert.equal(job.location, 'Abu Dhabi, AZ, AE');
  assert.equal(job.description, 'Run the show');
});

test('jobFromJsonLdText walks @graph arrays and ignores non-job types', () => {
  const graph = JSON.stringify({
    '@graph': [
      { '@type': 'Organization', name: 'Nope' },
      { '@type': ['WebPage', 'JobPosting'], title: 'Sales Lead', hiringOrganization: 'Acme' },
    ],
  });
  const job = JB.jobFromJsonLdText([graph], 'https://example.com/job/2');
  assert.equal(job.title, 'Sales Lead');
  assert.equal(job.company, 'Acme');
});

test('jobFromJsonLdText survives malformed JSON and empty input', () => {
  assert.equal(JB.jobFromJsonLdText(['{not json'], 'https://x.test/1'), null);
  assert.equal(JB.jobFromJsonLdText([], 'https://x.test/1'), null);
  assert.equal(JB.jobFromJsonLdText(null), null);
});

test('jobFromJsonLd rejects non-JobPosting objects', () => {
  assert.equal(JB.jobFromJsonLd({ '@type': 'Organization', name: 'x' }, 'https://x.test'), null);
  assert.equal(JB.jobFromJsonLd(null), null);
});

test('jobFromDocument falls back to document.title when selectors miss', () => {
  const doc = {
    title: 'Senior Coordinator | Acme Careers',
    querySelector: () => null,
  };
  const job = JB.jobFromDocument(doc, 'https://careers.example.com/job/9');
  assert.equal(job.title, 'Senior Coordinator');
  assert.equal(job.url, 'https://careers.example.com/job/9');
});

test('jobFromDocument picks the first matching selector per field', () => {
  const nodes = {
    '[data-testid*="job-title" i]': { textContent: '  Warehouse  Lead ' },
    '[data-testid*="company" i]': { textContent: 'Acme LLC' },
    '[data-testid*="location" i]': { textContent: 'Dubai, UAE' },
  };
  const doc = {
    title: 'ignored',
    querySelector: (sel) => nodes[sel] || null,
  };
  const job = JB.jobFromDocument(doc, 'https://www.indeed.com/viewjob?jk=1');
  assert.equal(job.title, 'Warehouse Lead');
  assert.equal(job.company, 'Acme LLC');
  assert.equal(job.location, 'Dubai, UAE');
});

test('jobFromDocument tolerates a document without querySelector', () => {
  assert.equal(JB.jobFromDocument(null, 'https://x.test'), null);
  assert.equal(JB.jobFromDocument({}, 'https://x.test'), null);
});

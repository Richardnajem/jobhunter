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
  /* A results list is NOT a listing. LinkedIn's `/jobs/search` pattern also
   * prefix-matches `/jobs/search-results/…`, which made every results page look
   * like one posting: a search URL got saved as a job and later reopened as a
   * mystery tab stuck on "No results found". */
  assert.equal(JB.isJobListing('https://www.linkedin.com/jobs/search/?keywords=ops'), false);
  assert.equal(JB.isJobListing('https://www.linkedin.com/jobs/search-results/?currentJobId=1'), false);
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

/* ---------------------- postings from a results list ---------------------- */

function fakeTextNode(text) {
  return { textContent: text };
}

function fakeLinkedInCard(opts) {
  const o = opts || {};
  const children = {};
  if (o.title) children['.job-card-list__title'] = fakeTextNode(o.title);
  if (o.company) children['.job-card-container__primary-description'] = fakeTextNode(o.company);
  if (o.location) children['.job-card-container__metadata-item'] = fakeTextNode(o.location);
  if (o.state) children['.job-card-container__footer-job-state'] = fakeTextNode(o.state);
  if (o.href) children['a.job-card-container__link'] = { textContent: o.title || '', getAttribute: () => o.href };
  const card = {
    textContent: [o.title, o.company, o.location, o.state, o.easyApply ? 'Easy Apply' : ''].filter(Boolean).join(' '),
    getAttribute: (k) => (k === 'data-job-id' && o.jobId ? o.jobId : null),
    querySelector: (sel) => children[sel] || null,
  };
  return { textContent: card.textContent, querySelector: (sel) => (sel === 'div.job-card-container' ? card : null) };
}

function searchDoc(cards) {
  return {
    title: 'LinkedIn Jobs',
    querySelectorAll: (sel) => (sel === 'li.scaffold-layout__list-item' ? cards : []),
    querySelector: () => null,
  };
}

test('isSearchResults tells a results list from one posting', () => {
  assert.equal(JB.isSearchResults('https://www.linkedin.com/jobs/search/?keywords=operations'), true);
  assert.equal(JB.isSearchResults('https://www.linkedin.com/jobs/collections/recommended/?currentJobId=1'), true);
  assert.equal(JB.isSearchResults('https://www.linkedin.com/jobs/view/4012345678/'), false);
  assert.equal(JB.isSearchResults('https://www.linkedin.com/feed/'), false);
  assert.equal(JB.isSearchResults('https://example.com/jobs/search'), true, 'a bare /jobs/ or /search index is a list on any host');
  assert.equal(JB.isSearchResults(''), false);
  /* Index pages with nothing after the segment are lists even without an
   * adapter: measured live on bayt.com/en/uae/jobs/?page=10 and
   * talentmate.com/jobs, which autopilot used to drive as if one posting. */
  assert.equal(JB.isSearchResults('https://www.bayt.com/en/uae/jobs/?page=10'), true);
  assert.equal(JB.isSearchResults('https://www.talentmate.com/jobs'), true);
  assert.equal(JB.isSearchResults('https://www.dmgevents.com/careers/'), true);
  /* A posting keeps its slug/id, so it is still one job. */
  assert.equal(JB.isSearchResults('https://www.bayt.com/en/uae/jobs/sales-manager-1234567/'), false);
  assert.equal(JB.isSearchResults('https://job-boards.greenhouse.io/careem/jobs/8873949002'), false);
  assert.equal(JB.isSearchResults('https://infinox.bamboohr.com/careers/73'), false);
});

test('jobsFromSearchDocument reads every card with its badges and canonical URL', () => {
  const doc = searchDoc([
    fakeLinkedInCard({
      jobId: '4123456789',
      href: '/jobs/view/4123456789/?eBP=CwEAAAG&trk=flagship',
      title: 'B2B Sales Manager',
      company: 'Haier',
      location: 'Dubai, United Arab Emirates (On-site)',
      state: 'Applied',
      easyApply: true,
    }),
    fakeLinkedInCard({
      jobId: '4987654321',
      href: '/jobs/view/4987654321/',
      title: 'Customer Experience Manager – Community Management',
      company: 'Big Fish Consult',
      location: 'Dubai, United Arab Emirates (On-site)',
      easyApply: true,
    }),
  ]);

  const jobs = JB.jobsFromSearchDocument(doc, 'https://www.linkedin.com/jobs/search/?keywords=operations');
  assert.equal(jobs.length, 2);
  const [first, second] = jobs;
  assert.equal(first.jobId, '4123456789');
  assert.equal(first.title, 'B2B Sales Manager');
  assert.equal(first.company, 'Haier');
  assert.equal(first.location, 'Dubai, United Arab Emirates (On-site)');
  assert.equal(first.url, 'https://www.linkedin.com/jobs/view/4123456789/', 'tracking params dropped');
  assert.equal(first.easyApply, true);
  assert.equal(first.applied, true);
  assert.equal(second.applied, false);
  assert.equal(second.board, 'linkedin');
});

test('jobsFromSearchDocument dedupes cards and links for the same posting', () => {
  const card = fakeLinkedInCard({ jobId: '4123456789', href: '/jobs/view/4123456789/', title: 'Operations Manager' });
  const doc = {
    title: 'LinkedIn',
    querySelectorAll: (sel) => {
      if (sel === 'li.scaffold-layout__list-item') return [card, card];
      if (sel === 'a[href*="/jobs/view/"]') return [{ textContent: 'Operations Manager', getAttribute: () => '/jobs/view/4123456789/' }];
      return [];
    },
    querySelector: () => null,
  };
  const jobs = JB.jobsFromSearchDocument(doc, 'https://www.linkedin.com/jobs/search/');
  assert.equal(jobs.length, 1);
});

test('jobsFromSearchDocument falls back to links when cards are virtualised away', () => {
  const doc = {
    title: 'LinkedIn',
    querySelectorAll: (sel) => (sel === 'a[href*="/jobs/view/"]'
      ? [{ textContent: 'Senior Business Development Executive', getAttribute: () => '/jobs/view/4111222233/' }]
      : []),
    querySelector: () => null,
  };
  const jobs = JB.jobsFromSearchDocument(doc, 'https://www.linkedin.com/jobs/search/');
  assert.equal(jobs.length, 1);
  assert.equal(jobs[0].title, 'Senior Business Development Executive');
  assert.equal(jobs[0].jobId, '4111222233');
  assert.equal(jobs[0].easyApply, false);
});

test('jobsFromSearchDocument is safe on junk documents', () => {
  assert.deepEqual(JB.jobsFromSearchDocument(null, 'https://www.linkedin.com/jobs/search/'), []);
  assert.deepEqual(JB.jobsFromSearchDocument({}, 'https://www.linkedin.com/jobs/search/'), []);
  assert.deepEqual(JB.jobsFromSearchDocument({
    querySelectorAll: () => { throw new Error('bad selector'); },
    querySelector: () => null,
  }, 'https://www.linkedin.com/jobs/search/'), []);
});

test('jobIdFromUrl understands LinkedIn paths and Indeed query ids', () => {
  assert.equal(JB.jobIdFromUrl('https://www.linkedin.com/jobs/view/4123456789/'), '4123456789');
  assert.equal(JB.jobIdFromUrl('https://www.linkedin.com/jobs/view/sales-manager-at-acme-4123456789/'), '4123456789');
  assert.equal(JB.jobIdFromUrl('https://www.indeed.com/viewjob?jk=abc123def'), 'abc123def');
  assert.equal(JB.jobIdFromUrl('https://example.com/no-id'), '');
});

/* ---------------- a results list we have never seen before ---------------- */
/*
 * LinkedIn has re-skinned this list twice in three years. These fixtures carry
 * NO legacy class names at all — only the data attributes and the visible text
 * a real card has — because that is what broke recognition: the list was on
 * screen, the parser knew none of its classes, and a run reported "0 postings".
 */

function fakeNewStyleCard(opts) {
  const o = opts || {};
  const lines = [o.title, o.company, o.location, o.state, o.easyApply ? 'Easy Apply' : ''].filter(Boolean);
  const card = {
    tagName: 'LI',
    innerText: lines.join('\n'),
    textContent: lines.join('  '),
    getAttribute: (k) => (k === 'data-occludable-job-id' ? o.id : null),
    closest: () => null,
  };
  const link = {
    tagName: 'A',
    innerText: o.title,
    textContent: o.title,
    getAttribute: () => o.href,
    closest: () => card,
  };
  card.querySelector = (sel) => (sel === 'a[href*="/jobs/view/"]' ? link : null);
  card.link = link;
  return card;
}

function newStyleDoc(cards) {
  return {
    body: { scrollHeight: 2400 },
    querySelectorAll: (sel) => {
      if (sel === 'li[data-occludable-job-id]') return cards;
      if (sel === 'li') return cards;
      if (sel === 'a[href*="/jobs/view/"]') return cards.map((c) => c.link);
      return [];
    },
    querySelector: () => null,
  };
}

test('new-markup cards: title, company and location are read from the card text', () => {
  const doc = newStyleDoc([
    fakeNewStyleCard({
      id: '4400111222',
      href: '/jobs/view/4400111222/?trackingId=abc',
      title: 'Customer Experience Manager – Community Management',
      company: 'Big Fish Consult',
      location: 'Dubai, United Arab Emirates (On-site)',
      state: 'Viewed',
      easyApply: true,
    }),
    fakeNewStyleCard({
      id: '4400111333',
      href: '/jobs/view/4400111333/',
      title: 'Senior Business Development Executive',
      company: 'Cahya Mata',
      location: 'Dubai, United Arab Emirates (On-site)',
      state: 'Applied',
      easyApply: true,
    }),
  ]);

  const jobs = JB.jobsFromSearchDocument(doc, 'https://www.linkedin.com/jobs/search-results/?keywords=director');
  assert.equal(jobs.length, 2, 'both postings are recognised without any known class name');
  const [first, second] = jobs;
  assert.equal(first.title, 'Customer Experience Manager – Community Management');
  assert.equal(first.company, 'Big Fish Consult');
  assert.equal(first.location, 'Dubai, United Arab Emirates (On-site)');
  assert.equal(first.url, 'https://www.linkedin.com/jobs/view/4400111222/');
  assert.equal(first.easyApply, true);
  assert.equal(first.applied, false);
  assert.equal(second.applied, true, 'the "Applied" state line is read');
});

test('2026 LinkedIn card markup: id in componentkey, no /jobs/view/ link', () => {
  /* Measured live on linkedin.com/jobs/search-results: role=button card, job id
   * only in componentkey, selected card prefixed "Selected, ". */
  const make = (id, lines) => {
    const card = {
      tagName: 'DIV',
      innerText: lines.join('\n'),
      textContent: lines.join(' '),
      getAttribute: (k) => (k === 'componentkey' ? `job-card-component-ref-${id}` : null),
      querySelector: () => null,
      closest: () => null,
    };
    return card;
  };
  const cards = [
    make('4503070093', [
      'Selected, Senior Lead- Business Support',
      'Senior Lead- Business Support',
      'Al Wathba Insurance',
      'Abu Dhabi Emirate, United Arab Emirates (On-site)',
      '1 school alumni works here',
      'Posted 17 minutes ago',
      'Be an early applicant',
      'Easy Apply',
    ]),
    make('4503070094', [
      'Operations Manager',
      'WorldFish',
      'Al Ain (On-site)',
      'Posted 58 minutes ago',
      'Easy Apply',
    ]),
  ];
  const doc = {
    body: { scrollHeight: 2000 },
    querySelectorAll: (sel) => (sel === 'div[role="button"][componentkey^="job-card-component-ref-"]' ? cards : []),
    querySelector: () => null,
  };
  const jobs = JB.jobsFromSearchDocument(doc, 'https://www.linkedin.com/jobs/search-results/?currentJobId=4503070093&keywords=operations%20manager');
  assert.equal(jobs.length, 2, 'both cards read without any link or data-job-id');
  const [first, second] = jobs;
  assert.equal(first.jobId, '4503070093');
  assert.equal(first.title, 'Senior Lead- Business Support');
  assert.equal(first.company, 'Al Wathba Insurance');
  assert.equal(first.location, 'Abu Dhabi Emirate, United Arab Emirates (On-site)');
  assert.equal(first.url, 'https://www.linkedin.com/jobs/view/4503070093/');
  assert.equal(first.easyApply, true);
  assert.equal(first.applied, false);
  assert.equal(second.title, 'Operations Manager');
  assert.equal(second.company, 'WorldFish');
  assert.equal(second.url, 'https://www.linkedin.com/jobs/view/4503070094/');
  assert.equal(second.easyApply, true);
});

test('fully unknown markup still yields postings from the /jobs/view/ links', () => {
  const doc = {
    body: { scrollHeight: 900 },
    querySelectorAll: (sel) => {
      if (sel === 'a[href*="/jobs/view/"]') {
        return [
          fakeNewStyleCard({
            id: '4400222333',
            href: '/jobs/view/4400222333/',
            title: 'Account Manager',
            company: 'Four Agency Worldwide',
            location: 'Dubai, United Arab Emirates (Hybrid)',
          }).link,
          fakeNewStyleCard({
            id: '4400222444',
            href: '/jobs/view/4400222444/',
            title: 'Automotive Service Manager',
            company: 'AlKhoory Group',
            location: 'Dubai, United Arab Emirates (On-site)',
          }).link,
        ];
      }
      return [];
    },
    querySelector: () => null,
  };

  const jobs = JB.jobsFromSearchDocument(doc, 'https://www.linkedin.com/jobs/search-results/');
  assert.equal(jobs.length, 2);
  assert.equal(jobs[0].title, 'Account Manager');
  assert.equal(jobs[0].company, 'Four Agency Worldwide');
  assert.equal(jobs[0].location, 'Dubai, United Arab Emirates (Hybrid)');
});

test('a posting named "Applied …" is not treated as already applied', () => {
  const doc = newStyleDoc([
    fakeNewStyleCard({
      id: '4400333444',
      href: '/jobs/view/4400333444/',
      title: 'Applied Robotics Manager',
      company: 'Acme Robotics',
      location: 'Dubai, United Arab Emirates (On-site)',
    }),
  ]);
  const [job] = JB.jobsFromSearchDocument(doc, 'https://www.linkedin.com/jobs/search-results/');
  assert.equal(job.title, 'Applied Robotics Manager');
  assert.equal(job.applied, false, 'the word "applied" inside a title is not a state');
});

test('searchProbe reports what the page held, so "0 postings" is explainable', () => {
  const doc = newStyleDoc([
    fakeNewStyleCard({ id: '1', href: '/jobs/view/4400000001/', title: 'A', company: 'B', location: 'Dubai, UAE (On-site)' }),
    fakeNewStyleCard({ id: '2', href: '/jobs/view/4400000002/', title: 'C', company: 'D', location: 'Dubai, UAE (On-site)' }),
  ]);
  const probe = JB.searchProbe(doc);
  assert.equal(probe.jobLinks, 2);
  assert.equal(probe.cardContainers, 2);
  assert.equal(probe.listItems, 2);
  assert.equal(probe.scrollHeight, 2400);

  const empty = JB.searchProbe({ body: { scrollHeight: 120 }, querySelectorAll: () => [], querySelector: () => null });
  assert.deepEqual(
    { jobLinks: empty.jobLinks, cardContainers: empty.cardContainers, listItems: empty.listItems },
    { jobLinks: 0, cardContainers: 0, listItems: 0 }
  );
});

/* --------------------- can a script enter that page at all? ---------------- */

test('isScriptableUrl rejects only the tabs no content script can enter', () => {
  assert.equal(JB.isScriptableUrl('https://www.linkedin.com/jobs/search-results/'), true);
  assert.equal(JB.isScriptableUrl('http://127.0.0.1:8751/demo/demo-form.html'), true);
  assert.equal(JB.isScriptableUrl('http://127.0.0.1:8751/demo/fixtures/apply/sample.pdf'), false, 'PDF');
  assert.equal(JB.isScriptableUrl('https://example.com/files/Job-Description.PDF?x=1'), false, 'PDF, any case');
  assert.equal(JB.isScriptableUrl('https://chromewebstore.google.com/detail/abc'), false, 'add-on store');
  assert.equal(JB.isScriptableUrl('https://addons.opera.com/extensions/'), false, 'Opera add-ons');
  assert.equal(JB.isScriptableUrl('chrome-extension://abc/popup.html'), false, 'extension page');
  assert.equal(JB.isScriptableUrl('about:blank'), false);
  assert.equal(JB.isScriptableUrl(''), false);
  assert.equal(JB.isScriptableUrl(null), false);
  /* An ordinary page that merely mentions the store is still scriptable. */
  assert.equal(JB.isScriptableUrl('https://www.google.com/search?q=chrome+webstore'), true);
});

/* --------------- one posting, one identity — never a saved list ------------ */

test('a results page is never an "openable job page"', () => {
  const results = 'https://www.linkedin.com/jobs/search-results/?currentJobId=4476099222&eBP=CwEAAAG';
  assert.equal(JB.isSearchResults(results), true);
  assert.equal(JB.isOpenableJobPage(results), false, 'reopening it only shows stale filters / "No results found"');

  assert.equal(JB.isOpenableJobPage('https://www.linkedin.com/jobs/view/4481531152/?companyName=Digify'), true);
  assert.equal(JB.isOpenableJobPage('https://jobs.lever.co/acme/abc/apply'), true);
  /* A saved job on the employer\'s own careers page has no board adapter but is
   * still one posting, so it stays openable. */
  assert.equal(JB.isOpenableJobPage('https://careers.example.com/jobs/regional-manager'), true);
  assert.equal(JB.isOpenableJobPage('http://127.0.0.1:8751/demo/fixtures/apply/sample.pdf'), false, 'PDF');
});

test('jobUrlKey collapses LinkedIn tracking params but keeps Indeed\'s identity', () => {
  const bare = 'https://www.linkedin.com/jobs/view/4481531152/';
  const tracked = 'https://www.linkedin.com/jobs/view/4481531152/?companyName=Digify&trackingId=48Z%2FIzqv&applicantTrackingSystemName=Workable';
  assert.equal(JB.jobUrlKey(bare), JB.jobUrlKey(tracked), 'same posting, one key');
  assert.equal(JB.jobUrlKey(tracked), 'https://www.linkedin.com/jobs/view/4481531152');
  assert.notEqual(JB.jobUrlKey('https://www.linkedin.com/jobs/view/111/'), JB.jobUrlKey('https://www.linkedin.com/jobs/view/222/'));

  /* Indeed has no job path: the ?jk= query IS the posting. */
  assert.equal(JB.jobUrlKey('https://www.indeed.com/viewjob?jk=abc123'), 'https://www.indeed.com/viewjob?jk=abc123');
  assert.notEqual(JB.jobUrlKey('https://www.indeed.com/viewjob?jk=abc123'), JB.jobUrlKey('https://www.indeed.com/viewjob?jk=def456'));
  assert.equal(JB.jobUrlKey(''), '');
});

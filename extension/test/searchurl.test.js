'use strict';

const { test } = require('node:test');
const assert = require('node:assert/strict');

require('../lib/searchurl.js');
const SU = globalThis.SearchUrl;

/* The search from Settings → Autopilot, the one the "one page, page 1" run
 * opens: the filters visible in the jobs UI (Past 24 hours, 4 experience
 * levels, Easy Apply, under 10 applicants, in my network). */
const CFG = {
  keywords: 'director or executive or manager or senior',
  location: 'United Arab Emirates',
  postedWithin: 'day',
  experience: [3, 4, 5, 6],
  easyApply: true,
  under10Applicants: true,
  inNetwork: true,
  newestFirst: true,
};

test('build writes the configured filters into a page-1 LinkedIn search URL', () => {
  const url = SU.build(CFG);
  assert.equal(url.slice(0, SU.BASE.length), SU.BASE);
  const params = new URL(url).searchParams;
  /* Boolean keywords keep their spaces (LinkedIn's own search box uses them),
   * and AND/OR/NOT stay uppercase. */
  assert.equal(params.get('keywords'), 'director or executive or manager or senior');
  assert.equal(params.get('location'), 'United Arab Emirates');
  assert.equal(params.get('f_TPR'), 'r86400', 'past 24 hours is f_TPR=r86400');
  assert.equal(params.get('f_E'), '3,4,5,6');
  assert.equal(params.get('f_AL'), 'true');
  assert.equal(params.get('f_EA'), 'true', 'under 10 applicants is f_EA=true');
  assert.equal(params.get('f_JIYN'), 'true', 'in my network is f_JIYN=true');
  assert.equal(params.get('sortBy'), 'DD');
  /* Page 1: no offset and no posting selected in the right-hand pane. */
  assert.equal(params.has('start'), false);
  assert.equal(params.has('currentJobId'), false);
  assert.equal(SU.isPageOne(url), true);
});

test('build never claims a filter that is off or empty', () => {
  const url = SU.build({});
  assert.equal(url, SU.BASE, 'an empty config is the unfiltered jobs page');
  const params = new URL(url).searchParams;
  for (const k of ['f_TPR', 'f_E', 'f_AL', 'f_EA', 'f_JIYN', 'sortBy', 'keywords', 'location']) {
    assert.equal(params.has(k), false, `${k} must not appear`);
  }
  assert.equal(new URL(SU.build({ postedWithin: 'any' })).searchParams.has('f_TPR'), false);
});

test('postedWindow understands the names, the aliases and junk', () => {
  assert.equal(SU.postedWindow('hour'), 'r3600');
  assert.equal(SU.postedWindow('day'), 'r86400');
  assert.equal(SU.postedWindow('24h'), 'r86400', 'a hand-typed alias must work too');
  assert.equal(SU.postedWindow('week'), 'r604800');
  assert.equal(SU.postedWindow('month'), 'r2592000');
  assert.equal(SU.postedWindow('r7200'), 'r7200', 'a raw f_TPR value passes through');
  assert.equal(SU.postedWindow('any'), '');
  assert.equal(SU.postedWindow(''), '');
  assert.equal(SU.postedWindow('yesterday'), '');
});

test('experience and workplace keep only real ids', () => {
  assert.equal(new URL(SU.build({ experience: [3, 4, 5, 6] })).searchParams.get('f_E'), '3,4,5,6');
  assert.equal(new URL(SU.build({ experience: '3,4, 5 ,6' })).searchParams.get('f_E'), '3,4,5,6');
  /* 0 and 7 are not experience levels; a blank list is no filter at all. */
  assert.equal(new URL(SU.build({ experience: [0, 7, 'x'] })).searchParams.has('f_E'), false);
  assert.equal(new URL(SU.build({ workplace: [2] })).searchParams.get('f_WT'), '2');
  assert.equal(new URL(SU.build({ workplace: ['remote'] })).searchParams.has('f_WT'), false, 'names are not ids');
});

test('job types map names to LinkedIn codes and drop unknowns', () => {
  const params = new URL(SU.build({ jobTypes: ['full-time', 'contract', 'nonsense'] })).searchParams;
  assert.equal(params.get('f_JT'), 'F,C');
});

test('extra URL filters are passed through verbatim', () => {
  const params = new URL(SU.build({ extraParams: 'f_VJ=true&f_WT=2' })).searchParams;
  assert.equal(params.get('f_VJ'), 'true');
  assert.equal(params.get('f_WT'), '2');
  /* A bare flag copied from a URL means "on". */
  assert.equal(new URL(SU.build({ extraParams: 'f_FCE' })).searchParams.get('f_FCE'), 'true');
});

test('industry ids are numbers only — never an invented code', () => {
  assert.equal(new URL(SU.build({ industries: ['4', '96'] })).searchParams.get('f_I'), '4,96');
  assert.equal(new URL(SU.build({ industries: ['real estate'] })).searchParams.has('f_I'), false);
});

test('pageOne strips paging, selection and tracking params', () => {
  const page3 = 'https://www.linkedin.com/jobs/search/?keywords=ops&start=50&currentJobId=4476099222&trk=abc&refId=xyz';
  const url = SU.pageOne(page3);
  const params = new URL(url).searchParams;
  assert.equal(params.get('keywords'), 'ops');
  assert.equal(params.has('start'), false);
  assert.equal(params.has('currentJobId'), false);
  assert.equal(params.has('trk'), false);
  assert.equal(params.has('refId'), false);
  assert.equal(SU.isPageOne(url), true);
});

test('isPageOne is false only for a real page offset', () => {
  assert.equal(SU.isPageOne('https://www.linkedin.com/jobs/search/?keywords=ops&start=25'), false);
  assert.equal(SU.isPageOne('https://www.linkedin.com/jobs/search/?keywords=ops&start=0'), true);
  /* A posting selected in the right pane is not a page: reusing that tab is
   * what keeps the run from reloading the search page on every press. */
  assert.equal(SU.isPageOne('https://www.linkedin.com/jobs/search-results/?currentJobId=1'), true);
  assert.equal(SU.isPageOne('not a url'), false);
});

test('sameSearch ignores which page is showing but not the filters', () => {
  const page1 = 'https://www.linkedin.com/jobs/search/?keywords=ops&f_TPR=r86400';
  const page2 = 'https://www.linkedin.com/jobs/search/?start=25&f_TPR=r86400&keywords=ops';
  assert.equal(SU.sameSearch(page1, page2), true);
  assert.equal(SU.sameSearch(page1, 'https://www.linkedin.com/jobs/search/?keywords=ops'), false);
  assert.equal(SU.sameSearch(page1, ''), false);
  assert.equal(SU.sameSearch('', ''), false);
});

test('key and host normalise tracking-order and www', () => {
  assert.equal(SU.host('https://www.linkedin.com/jobs/search/'), 'linkedin.com');
  assert.equal(SU.host('https://linkedin.com/jobs/search/'), 'linkedin.com');
  assert.equal(SU.host('nope'), '');
  assert.equal(
    SU.key('https://www.linkedin.com/jobs/search/?a=1&b=2'),
    SU.key('https://linkedin.com/jobs/search/?b=2&a=1')
  );
});

test('the classic and the search-results URLs are the same list', () => {
  /* LinkedIn redirects /jobs/search/ to /jobs/search-results/; a run must
   * reuse that tab instead of reloading it on every press. */
  const classic = 'https://www.linkedin.com/jobs/search/?keywords=ops&f_TPR=r86400';
  const results = 'https://www.linkedin.com/jobs/search-results/?keywords=ops&f_TPR=r86400';
  assert.equal(SU.sameSearch(classic, results), true);
  assert.equal(SU.key(classic), SU.key(results));
});

test('summarize names the filters in plain words', () => {
  const text = SU.summarize(CFG);
  assert.match(text, /director or executive/);
  assert.match(text, /last 24 hours/);
  assert.match(text, /experience 3, 4, 5, 6/);
  assert.match(text, /Easy Apply/);
  assert.match(text, /under 10 applicants/);
  assert.match(text, /in my network/);
  assert.equal(SU.summarize({}), '');
});

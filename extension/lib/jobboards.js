/*
 * Job-board registry — one adapter per board/ATS family.
 *
 * "Support every job board" is not a list of domains, it is a small set of
 * *behaviours* the autopilot needs from a page:
 *   - how to recognize a posting URL (so "read all tabs" knows what is a job)
 *   - how to click Apply, then Next/Continue, and how to recognize the final
 *     Submit (which the autopilot must NOT press unless fully autonomous)
 *   - how to pull title/company/location for the job record
 * Everything is data, so a new board is a few lines. Selectors are ordered
 * CSS candidates and every action also falls back to visible-text matching
 * (`textHints`), because boards re-skin their markup constantly.
 *
 * Board-specific selectors are *extras* merged over SHARED_SELECTORS at load
 * time, so a board only declares what differs.
 *
 * Pure data + pure helpers (no DOM access except read-only on a passed doc)
 * so it is unit-testable and shared with the background worker and Electron
 * console. Exposes globalThis.JobBoards.
 */
(function () {
  'use strict';

  /* Selectors that work on a broad range of sites, tried in order. */
  const SHARED_SELECTORS = {
    apply: [
      'button[data-control-name="jobdetails_topcard_inapply"]',
      '[data-testid*="apply" i]',
      'button[aria-label*="apply" i]',
      'a[aria-label*="apply" i]',
      'button[class*="apply" i]',
      'a[class*="apply" i]',
      'button[id*="apply" i]',
      'a[id*="apply" i]',
      'button[value*="apply" i]',
      'input[type="submit"][value*="apply" i]',
    ],
    next: [
      '[data-testid*="next" i]',
      'button[aria-label*="next" i]',
      'button[aria-label*="continue" i]',
      'button[class*="next" i]',
      'a[class*="next" i]',
      'button[id*="next" i]',
      'input[type="submit"][value*="continue" i]',
    ],
    submit: [
      '[data-testid*="submit" i]',
      'button[aria-label*="submit" i]',
      'button[type="submit"]',
      'input[type="submit"]',
    ],
    title: [
      '[data-testid*="job-title" i]',
      '[itemprop="title"]',
      'h1[class*="title" i]',
      '.job-title',
      'h1',
    ],
    company: [
      '[data-testid*="company" i]',
      '[itemprop="hiringOrganization"]',
      '[class*="company" i]',
      '[class*="employer" i]',
    ],
    location: [
      '[data-testid*="location" i]',
      '[itemprop="jobLocation"]',
      '[class*="location" i]',
      '[class*="location" i] span',
    ],
    description: [
      '[itemprop="description"]',
      '[class*="job-description" i]',
      '[class*="description__text" i]',
      '[id*="job-details" i]',
      '[class*="description" i]',
    ],
    /* A container that must exist before filling makes sense. Any match is
     * enough; used to avoid clicking Apply on a search-results page. */
    form: ['form', '[class*="application" i]', '[data-testid*="application" i]', 'main'],
  };

  /* Visible-text fallbacks, matched case-insensitively on an element's own
   * text only (not its subtree) — see autopilot's findByText. */
  const SHARED_HINTS = {
    apply: ['easy apply', 'apply now', 'apply for this job', 'apply for this position', 'quick apply', 'start application', 'apply'],
    next: ['next step', 'save and continue', 'next', 'continue', 'review'],
    submit: ['submit application', 'send application', 'submit your application', 'finish and submit', 'submit'],
  };

  const BOARDS = [
    {
      id: 'linkedin',
      name: 'LinkedIn',
      hosts: ['linkedin.com'],
      listing: ['/jobs/view/', '/jobs/search', '/jobs/collections', '/jobs/recommended'],
      /* Results lists. The search driver reads these pages as a queue of
       * postings; autopilot itself must not try to "apply" on them. */
      search: ['/jobs/search', '/jobs/collections', '/jobs/recommended', '/jobs/search-results'],
      application: ['/apply', '/application', 'easy-apply'],
      selectors: {
        apply: [
          'button.jobs-apply-button',
          'button[aria-label*="Easy Apply" i]',
          'button[aria-label*="Apply to " i]',
          'button[data-live-test-job-apply-button]',
        ],
        /* Inside the Easy Apply modal: "Next" on a form step, "Review" on the
         * last form step, "Submit application" only on the review step. */
        next: [
          'button[aria-label*="Continue to next step" i]',
          'button[aria-label*="Review your application" i]',
          'button[data-easy-apply-next-button]',
          'footer button[aria-label*="next" i]',
        ],
        submit: [
          'button[aria-label*="Submit application" i]',
          'button[data-control-name="submit_unify"]',
          'footer button[type="submit"]',
        ],
        title: [
          '.job-details-jobs-unified-top-card__job-title',
          '.jobs-unified-top-card__job-title',
          'h1.t-24',
        ],
        company: [
          '.job-details-jobs-unified-top-card__company-name',
          '.jobs-unified-top-card__company-name',
          'a[href*="/company/"]',
        ],
        location: [
          '.job-details-jobs-unified-top-card__primary-description-container',
          '.job-details-jobs-unified-top-card__bullet',
          '.jobs-unified-top-card__bullet',
        ],
        description: [
          '.jobs-description-content__text',
          '.jobs-box__html-content',
          '#job-details',
        ],
      },
      textHints: {
        apply: ['easy apply', 'apply'],
        next: ['continue to next step', 'review your application', 'review'],
        submit: ['submit application'],
      },
      notes: 'Easy Apply opens a modal; the modal is a multi-step form with Next/Review then a single Submit. When the posting has no Easy Apply, the Apply button opens the employer site in a new tab — autopilot hands that tab to the background, which fills and submits it.',
    },
    {
      id: 'indeed',
      name: 'Indeed',
      hosts: ['indeed.com', 'indeed.co.uk', 'indeed.ae', 'indeed.ca', 'indeed.com.au', 'indeed.de'],
      listing: ['/viewjob', '/jobs', '/m/viewjob', '/cmp/'],
      search: ['/jobs', '/q-'],
      application: ['/apply', 'smartapply', 'indeedapply'],
      selectors: {
        apply: ['#indeedApplyButton', 'button[id*="indeedApply" i]', 'a[href*="apply"][class*="indeed" i]'],
        next: ['button[id*="continue" i]', 'button[id*="next" i]'],
      },
      textHints: { apply: ['apply with indeed', 'easily apply', 'apply now'] },
      notes: 'Smart Apply (the in-page flow) is multi-step; external "Apply on company site" leaves Indeed.',
    },
    {
      id: 'bayt',
      name: 'Bayt (MENA)',
      hosts: ['bayt.com'],
      listing: ['/jobs/', '/en/'],
      application: ['apply', '/job/'],
      selectors: { apply: ['a#applyBtn', 'button[id*="apply" i]', 'a[class*="apply" i]'] },
      notes: 'Bayt apply opens a modal with a CV-confirmation step then Submit.',
    },
    {
      id: 'naukri',
      name: 'Naukri',
      hosts: ['naukri.com'],
      listing: ['/job-listings', '/jobs/', '-jobs-'],
      application: ['/apply', 'apply'],
      selectors: { apply: ['#apply-button', 'button[class*="apply" i]', 'a[class*="apply" i]'] },
      notes: 'Naukri often asks a short questionnaire screen before the final submit.',
    },
    {
      id: 'gulftalent',
      name: 'GulfTalent',
      hosts: ['gulftalent.com'],
      listing: ['/jobs/', '/company/'],
      application: ['/apply', '/job/'],
      selectors: { apply: ['a.apply-btn', 'button[class*="apply" i]'] },
    },
    {
      id: 'glassdoor',
      name: 'Glassdoor',
      hosts: ['glassdoor.com', 'glassdoor.co.uk', 'glassdoor.co.in'],
      listing: ['/Job/', '/job-listing/', '/Jobs/'],
      application: ['/apply', '/job/'],
      selectors: { apply: ['button[data-test="apply-button"]', 'a[data-test="apply-button"]'] },
      notes: 'Glassdoor usually redirects to the employer ATS — the generic/ATS adapter takes over there.',
    },
    {
      id: 'wellfound',
      name: 'Wellfound (AngelList)',
      hosts: ['wellfound.com', 'angel.co'],
      listing: ['/jobs/', '/job/'],
      application: ['/apply'],
      selectors: { apply: ['button[class*="apply" i]', 'a[href*="/apply"]'] },
    },
    {
      id: 'dice',
      name: 'Dice',
      hosts: ['dice.com'],
      listing: ['/jobs/detail/', '/jobs/'],
      application: ['/apply'],
      selectors: { apply: ['button[data-cy*="apply" i]', 'a[data-cy*="apply" i]'] },
    },
    {
      id: 'monster',
      name: 'Monster',
      hosts: ['monster.com', 'monster.co.uk', 'monster.de'],
      listing: ['/job-openings/', '/jobs/'],
      application: ['/apply'],
      selectors: { apply: ['button[data-testid*="apply" i]', '#apply-button'] },
    },
    {
      id: 'ziprecruiter',
      name: 'ZipRecruiter',
      hosts: ['ziprecruiter.com'],
      listing: ['/jobs/', '/Job/'],
      application: ['/apply', '/c/'],
      selectors: { apply: ['button[class*="apply_button" i]', 'button[data-testid*="apply" i]'] },
    },
    {
      id: 'seek',
      name: 'SEEK',
      hosts: ['seek.com.au', 'seek.co.nz'],
      listing: ['/job/'],
      application: ['/apply', 'quick-apply'],
      selectors: { apply: ['a[data-automation="job-detail-apply"]', 'button[data-automation*="apply" i]'] },
    },
    {
      id: 'reed',
      name: 'Reed',
      hosts: ['reed.co.uk'],
      listing: ['/jobs/'],
      application: ['/apply'],
      selectors: { apply: ['button[data-qa*="apply" i]', 'a[data-qa*="apply" i]'] },
    },
    {
      id: 'stepstone',
      name: 'StepStone',
      hosts: ['stepstone.de', 'stepstone.be', 'stepstone.nl', 'stepstone.at'],
      listing: ['/stellenangebote', '/job/'],
      application: ['/apply', '/bewerben'],
      selectors: { apply: ['a[data-testid*="apply" i]', 'button[data-testid*="apply" i]'] },
    },
    {
      id: 'jora',
      name: 'Jora',
      hosts: ['jora.com', 'jora.ae', 'jora.com.au'],
      listing: ['/job/'],
      application: ['/apply'],
      selectors: { apply: ['a[data-automation*="apply" i]'] },
    },
    {
      id: 'dubizzle',
      name: 'Dubizzle Jobs (UAE)',
      hosts: ['dubizzle.com'],
      listing: ['/jobs/', '/en/jobs/'],
      application: ['/apply'],
      selectors: { apply: ['button[class*="apply" i]', 'a[class*="apply" i]'] },
    },
    /* ---------- employer ATS platforms (where "Apply" really lands) ---------- */
    {
      id: 'greenhouse',
      name: 'Greenhouse',
      hosts: ['greenhouse.io', 'boards.greenhouse.io', 'job-boards.greenhouse.io'],
      listing: ['/jobs/', '/embed/job_app'],
      application: ['/embed/job_app', '/application'],
      selectors: {
        apply: ['a#apply_button', 'a[href="#app"]', 'a[href*="job_app" i]'],
        next: ['button[type="submit"]', '#submit_app'],
      },
      notes: 'Single long form; file upload field is required for most roles.',
    },
    {
      id: 'lever',
      name: 'Lever',
      hosts: ['lever.co', 'jobs.lever.co'],
      listing: ['/apply', '/apply/'],
      application: ['/apply'],
      selectors: {
        apply: ['a.postings-btn[href*="apply" i]', 'a[href*="/apply"]'],
        submit: ['button[type="submit"]', 'input[type="submit"]'],
      },
      notes: 'One-page form, submit button is the final action.',
    },
    {
      id: 'workday',
      name: 'Workday',
      hosts: ['myworkdayjobs.com', 'workday.com', 'wd1.myworkdayjobs.com', 'wd3.myworkdayjobs.com', 'wd5.myworkdayjobs.com'],
      listing: ['/job/', '/details/'],
      application: ['/apply', '/autofillWithResume', '/userHome'],
      selectors: {
        apply: ['a[data-automation-id="adventureButton"]', 'button[data-automation-id*="apply" i]'],
        next: ['button[data-automation-id="bottom-navigation-next-button"]', 'button[data-automation-id*="next" i]'],
        submit: ['button[data-automation-id="bottom-navigation-next-button"][aria-label*="submit" i]', 'button[data-automation-id*="submit" i]'],
        title: ['h2[data-automation-id="jobPostingHeader"]'],
      },
      notes: 'Multi-page wizard with iframes/light DOM; sign-in is required before the application pages.',
    },
    {
      id: 'smartrecruiters',
      name: 'SmartRecruiters',
      hosts: ['smartrecruiters.com'],
      listing: ['/job/'],
      application: ['/apply'],
      selectors: { apply: ['button[class*="apply" i]', 'a[class*="apply" i]'] },
    },
    {
      id: 'icims',
      name: 'iCIMS',
      hosts: ['icims.com'],
      listing: ['/jobs/'],
      application: ['/jobs/', '/apply'],
      selectors: { apply: ['a[class*="iCIMS_Apply" i]', 'a[title*="apply" i]'] },
    },
    {
      id: 'taleo',
      name: 'Taleo',
      hosts: ['taleo.net', 'tbe.taleo.net'],
      listing: ['/careersection/', '/ats/'],
      application: ['/apply', 'applyflow'],
      selectors: { apply: ['a[id*="apply" i]', 'input[id*="apply" i]'] },
    },
    {
      id: 'workable',
      name: 'Workable',
      hosts: ['workable.com', 'apply.workable.com', 'jobs.workable.com'],
      listing: ['/j/', '/jobs/'],
      application: ['/apply'],
      selectors: { apply: ['a[data-ui*="apply" i]', 'button[class*="apply" i]'] },
    },
    {
      id: 'recruitee',
      name: 'Recruitee',
      hosts: ['recruitee.com'],
      listing: ['/o/', '/jobs/'],
      application: ['/apply', '/c/new'],
      selectors: { apply: ['a[href*="/c/new"]', 'button[class*="apply" i]'] },
    },
    {
      id: 'jobvite',
      name: 'Jobvite',
      hosts: ['jobvite.com'],
      listing: ['/jobs/', '/Job/'],
      application: ['/apply'],
      selectors: { apply: ['a[class*="apply" i]', 'button[class*="apply" i]'] },
    },
    {
      id: 'bamboohr',
      name: 'BambooHR',
      hosts: ['bamboohr.com'],
      listing: ['/jobs/', '/careers/'],
      application: ['/apply', '/careers/'],
      selectors: { apply: ['a[href*="/apply"]', 'button[class*="apply" i]'] },
    },
    {
      id: 'ashby',
      name: 'Ashby',
      hosts: ['ashbyhq.com', 'jobs.ashbyhq.com'],
      listing: ['/', '/jobs/'],
      application: ['/application'],
      selectors: { apply: ['a[href*="/application"]', 'button[class*="apply" i]'] },
      notes: 'React SPA: inputs are custom components, so the detector relies on aria-labels rather than <label for>.',
    },
    {
      id: 'personio',
      name: 'Personio',
      hosts: ['personio.de', 'jobs.personio.com', 'personio.com'],
      listing: ['/job/', '/jobs/'],
      application: ['/apply'],
      selectors: { apply: ['a[class*="apply" i]', 'button[class*="apply" i]'] },
    },
    {
      id: 'successfactors',
      name: 'SAP SuccessFactors',
      hosts: ['successfactors.com', 'sapsf.com', 'sapsf.eu'],
      listing: ['/career', '/job/'],
      application: ['/apply', 'career'],
      selectors: { apply: ['a[data-careersite-propertyid*="apply" i]', 'a[class*="apply" i]'] },
    },
    {
      id: 'oraclecloud',
      name: 'Oracle Recruiting',
      hosts: ['oraclecloud.com', 'fa.oraclecloud.com'],
      listing: ['/job/', '/jobs/'],
      application: ['/apply', '/job/'],
      selectors: { apply: ['a[class*="apply" i]', 'button[class*="apply" i]'] },
    },
    {
      id: 'zohorecruit',
      name: 'Zoho Recruit',
      hosts: ['zohorecruit.com', 'zohorecruit.eu', 'zohorecruit.in'],
      listing: ['/jobs/', '/careers/'],
      application: ['/apply', '/Careers/'],
      selectors: { apply: ['a[class*="apply" i]', 'button[class*="apply" i]'] },
    },
    {
      id: 'generic',
      name: 'Any other site',
      hosts: [],
      listing: ['/job', '/jobs/', '/career', '/careers', '/position', '/vacancy', '/opening', '/apply', '/role'],
      application: ['/apply', '/application', '/form'],
      selectors: {},
      notes: 'Fallback adapter: shared selectors + visible-text matching. Used for careers pages on company sites.',
    },
  ];

  const GENERIC = BOARDS.find((b) => b.id === 'generic');

  function normalizeHost(url) {
    const raw = String(url || '');
    try {
      const u = new URL(raw);
      return u.hostname.toLowerCase();
    } catch (_) {
      return '';
    }
  }

  function pathOf(url) {
    try {
      return new URL(String(url || '')).pathname.toLowerCase();
    } catch (_) {
      return '';
    }
  }

  /* Merge a board's selector extras over the shared base, keeping order:
   * board-specific first (they are more likely to hit), then shared. */
  function mergeSelectors(board) {
    const out = {};
    const keys = new Set(Object.keys(SHARED_SELECTORS).concat(Object.keys((board && board.selectors) || {})));
    for (const k of keys) {
      const extra = ((board && board.selectors) || {})[k] || [];
      const base = SHARED_SELECTORS[k] || [];
      out[k] = [...new Set([].concat(extra, base))];
    }
    return out;
  }

  function mergeHints(board) {
    const out = {};
    const keys = new Set(Object.keys(SHARED_HINTS).concat(Object.keys((board && board.textHints) || {})));
    for (const k of keys) {
      const extra = ((board && board.textHints) || {})[k] || [];
      const base = SHARED_HINTS[k] || [];
      out[k] = [...new Set([].concat(extra, base))];
    }
    return out;
  }

  /* Resolve the adapter for a URL, or the generic one. */
  function boardFor(url) {
    const host = normalizeHost(url);
    if (!host) return GENERIC;
    // Longest host suffix wins so "boards.greenhouse.io" beats a hypothetical
    // "greenhouse.io" entry that also matches.
    let best = null;
    for (const b of BOARDS) {
      for (const h of b.hosts) {
        if (host === h || host.endsWith('.' + h)) {
          if (!best || h.length > best.host.length) best = { board: b, host: h };
        }
      }
    }
    return best ? best.board : GENERIC;
  }

  function detect(url) {
    const board = boardFor(url);
    return board === GENERIC ? null : board;
  }

  function isJobBoard(url) {
    return detect(url) !== null;
  }

  function pathMatches(url, patterns) {
    const p = pathOf(url);
    if (!p) return false;
    return (patterns || []).some((pat) => p.includes(String(pat).toLowerCase()));
  }

  /*
   * True when a URL looks like a single posting rather than a results list.
   *
   * A results list is explicitly NOT one: LinkedIn's listing patterns include
   * "/jobs/search", which also prefix-matches "/jobs/search-results/…", so
   * every results page used to pass as a posting. That is how a search URL got
   * saved as a "job" and later reopened as a mystery tab that said "No results
   * found" — the saved page is not a posting, it is someone's old filter state.
   */
  function isJobListing(url) {
    const board = boardFor(url);
    if (!isJobBoard(url)) return false;
    if (isSearchResults(url)) return false;
    return pathMatches(url, board.listing);
  }

  /*
   * A page that can be opened as *one* posting: scriptable, not a results list.
   *
   * Deliberately broader than `isJobListing`: a saved job can live on an
   * employer's own careers page, which has no board adapter and therefore no
   * "listing" path — but it is still one job, and reopening it is right. What
   * must never be reopened is a saved *list* (someone's old filters).
   */
  function isOpenableJobPage(url) {
    return isScriptableUrl(url) && !isSearchResults(url);
  }

  /*
   * Identity of a job page for dedupe: LinkedIn's tracking params
   * (?companyName=, ?trackingId=, ?eBP=) must not make one posting look like
   * two, while Indeed's ?jk= *is* the identity and is kept.
   */
  function jobUrlKey(url) {
    const raw = String(url || '').trim();
    if (!raw) return '';
    const canonical = canonicalJobUrl(raw);
    return canonical.split('#')[0].replace(/\/+$/, '').toLowerCase();
  }

  /* True when a URL is (or is inside) an application form. */
  function isApplicationUrl(url) {
    const board = boardFor(url);
    return pathMatches(url, board.application || []);
  }

  /*
   * True when a URL is a *results list* rather than one posting.
   *
   * The distinction matters in both directions: autopilot must not try to
   * "apply" on a list page (it never has an Apply button), and the search
   * driver must know which open tab it can read a queue of postings from.
   */
  function isSearchResults(url) {
    /*
     * A results list does not need a board adapter. "…/jobs/", "…/careers/" and
     * "…/vacancies" with nothing after them are the index pages every careers
     * site has; a posting always has a slug or an id after that segment. Before
     * this rule they counted as listings, so autopilot drove a whole list page,
     * found a "Submit" in its navigation and reported "reached the final
     * Submit" without one field filled (measured on bayt.com/en/uae/jobs/?page=10
     * and talentmate.com/jobs).
     */
    const path = pathOf(url);
    if (/\/(jobs?|careers?|vacanc(y|ies)|openings?|positions?|job-board|search)\/?$/i.test(path)) return true;
    const board = boardFor(url);
    if (!isJobBoard(url)) return false;
    return pathMatches(url, board.search || []);
  }

  /*
   * Can a content script ever run here?
   *
   * A PDF and a browser add-on store are ordinary https tabs, so they are not
   * "system" URLs — but nothing can be injected into them, and queueing them
   * turns into a failed run with no useful reason. (Chrome's own PDF viewer
   * usually replaces the tab URL with a chrome-extension:// page, which the
   * caller filters as a system URL; direct PDF links still reach here.)
   */
  const ADDON_STORE_HOSTS = ['chromewebstore.google.com', 'addons.opera.com', 'extensions.opera.com'];

  function isScriptableUrl(url) {
    let u = null;
    try { u = new URL(String(url || '')); } catch (_) { return false; }
    if (!/^https?:$/.test(u.protocol)) return false;
    if (/\.pdf$/i.test(u.pathname)) return false;
    const host = u.hostname.toLowerCase();
    if (ADDON_STORE_HOSTS.includes(host)) return false;
    if (host === 'chrome.google.com' && /^\/webstore/i.test(u.pathname)) return false;
    if (host === 'microsoftedge.microsoft.com' && /^\/addons/i.test(u.pathname)) return false;
    return true;
  }

  /* Job id out of the URL shapes boards use (LinkedIn path, Indeed query). */
  function jobIdFromUrl(url) {
    const raw = String(url || '');
    let m = raw.match(/\/jobs\/view\/(?:[^/?#]+-)?(\d{4,})/i);
    if (m) return m[1];
    m = raw.match(/[?&](?:currentJobId|jk|vjk|jobId)=([A-Za-z0-9_-]{4,})/i);
    return m ? m[1] : '';
  }

  /* Board allow/block lists from settings.autopilot.boards. */
  function applyAllowed(autopilot, boardId) {
    const ap = autopilot || {};
    const boards = ap.boards || {};
    const allow = Array.isArray(boards.allow) ? boards.allow.filter(Boolean) : [];
    const block = Array.isArray(boards.block) ? boards.block.filter(Boolean) : [];
    if (block.includes(boardId)) return { ok: false, reason: `board "${boardId}" is on the block list` };
    if (allow.length && !allow.includes(boardId)) return { ok: false, reason: `board "${boardId}" is not on the allow list` };
    return { ok: true, reason: '' };
  }

  /* Ordered selectors + hints the autopilot should try (lessons injected by
   * the caller through lib/learning.js). */
  function selectorsFor(urlOrBoard) {
    const board = typeof urlOrBoard === 'string' ? boardFor(urlOrBoard) : urlOrBoard;
    return mergeSelectors(board || GENERIC);
  }

  function hintsFor(urlOrBoard) {
    const board = typeof urlOrBoard === 'string' ? boardFor(urlOrBoard) : urlOrBoard;
    return mergeHints(board || GENERIC);
  }

  /* ------------------------- job metadata extraction ------------------------- */

  /* schema.org JobPosting → our job record. Boards increasingly embed this, and
   * it is the most reliable source of title/company/location. */
  function jobFromJsonLd(obj, url) {
    if (!obj || typeof obj !== 'object') return null;
    const type = obj['@type'];
    const types = Array.isArray(type) ? type.map((t) => String(t)) : [String(type || '')];
    if (!types.some((t) => /jobposting/i.test(t))) return null;
    const org = obj.hiringOrganization || {};
    const loc = obj.jobLocation || {};
    const addr = Array.isArray(loc) ? (loc[0] || {}).address || {} : loc.address || {};
    const city = addr.addressLocality || '';
    const region = addr.addressRegion || '';
    const country = (typeof addr.addressCountry === 'string' ? addr.addressCountry : (addr.addressCountry || {}).name) || '';
    return {
      url: String(url || '').slice(0, 800),
      title: String(obj.title || '').slice(0, 300),
      company: String((typeof org === 'string' ? org : org.name) || '').slice(0, 200),
      location: [city, region, country].filter(Boolean).join(', ').slice(0, 200),
      description: String(obj.description || '').replace(/<[^>]+>/g, ' ').replace(/\s+/g, ' ').trim().slice(0, 4000),
      salary: String((obj.baseSalary && (obj.baseSalary.value && obj.baseSalary.value.value)) || '').slice(0, 120),
      datePosted: String(obj.datePosted || '').slice(0, 40),
    };
  }

  /* Parse one or more <script type="application/ld+json"> text blobs. */
  function jobFromJsonLdText(scripts, url) {
    for (const raw of (scripts || [])) {
      let parsed;
      try { parsed = JSON.parse(String(raw)); } catch (_) { continue; }
      const candidates = Array.isArray(parsed) ? parsed : (Array.isArray(parsed && parsed['@graph']) ? parsed['@graph'] : [parsed]);
      for (const c of candidates) {
        const job = jobFromJsonLd(c, url);
        if (job && job.title) return job;
      }
    }
    return null;
  }

  /* DOM-based fallback: first non-empty match wins for each field. */
  function jobFromDocument(doc, url) {
    if (!doc || typeof doc.querySelector !== 'function') return null;
    const sels = selectorsFor(url);
    const pick = (list, limit) => {
      for (const sel of list || []) {
        let el = null;
        try { el = doc.querySelector(sel); } catch (_) { continue; }
        const text = el && String(el.textContent || '').replace(/\s+/g, ' ').trim();
        if (text) return text.slice(0, limit || 300);
      }
      return '';
    };
    const title = pick(sels.title) || String((doc.title || '').split(/[|\-–]/)[0] || '').trim().slice(0, 300);
    return {
      url: String(url || '').slice(0, 800),
      title: title.slice(0, 300),
      company: pick(sels.company).slice(0, 200),
      location: pick(sels.location).slice(0, 200),
      /* The body is what "does this match my CV?" reads beyond the title. */
      description: pick(sels.description, 4000),
    };
  }

  /* ---------------------- postings from a results list ---------------------- */
  /*
   * A search page is a list of cards, and each card already carries everything
   * the CV matcher needs (title, company, location, Easy Apply / Applied
   * badges) plus a link with the job id. Reading it here — pure, on a passed
   * document — is what lets the driver build a queue without clicking through
   * a single posting first.
   *
   * Kept tolerant on purpose: boards re-skin their markup constantly, so every
   * field has a selector list with fallbacks, and a card missing a company or
   * location is still a usable match. A card missing a title or a job id is
   * dropped (there is nothing to open).
   */

  function queryAll(doc, selector) {
    try {
      return doc && typeof doc.querySelectorAll === 'function' ? Array.from(doc.querySelectorAll(selector) || []) : [];
    } catch (_) {
      return [];
    }
  }

  function queryOne(root, selector) {
    try {
      return root && typeof root.querySelector === 'function' ? root.querySelector(selector) : null;
    } catch (_) {
      return null;
    }
  }

  function nodeText(node) {
    if (!node) return '';
    return String(node.textContent == null ? node.text || '' : node.textContent).replace(/\s+/g, ' ').trim();
  }

  function firstText(root, selectors) {
    for (const sel of selectors || []) {
      const text = nodeText(queryOne(root, sel));
      if (text) return text;
    }
    return '';
  }

  /*
   * The text of a card, one visual line at a time.
   *
   * Boards re-skin their class names constantly (LinkedIn alone has replaced its
   * results-list classes twice), but the *shape* of a card has not changed in a
   * decade: title, company, location, then badges. Reading innerText keeps those
   * lines apart, so a card can still be understood when every selector misses.
   */
  function cardLines(node) {
    if (!node) return [];
    const raw = node.innerText != null ? node.innerText : node.textContent;
    return String(raw || '')
      .split(/\r?\n/)
      .map((line) => line.replace(/\s+/g, ' ').trim())
      .filter(Boolean);
  }

  /* Lines that are state, not content: badges, freshness, applicant counts. */
  const CARD_BADGE_RE = /^(easy apply|applied|✓ applied|saved|viewed|be an early applicant|actively recruiting|no response insights.*|\d+\s+(school )?alumni works? here|\d+\s+(applicant|hour|day|week|month)s?\s+ago|.*\bago\b|·|•)$/i;
  /* A location line usually carries a comma or a workplace type. */
  const CARD_LOCATION_RE = /(,\s*\S|\([^)]*\b(?:on-?site|hybrid|remote)\b[^)]*\)|\b(?:on-?site|hybrid|remote)\b)/i;
  /* "Applied" / "✓ Applied" as a whole line (LinkedIn's state chip). */
  const CARD_STATE_RE = /^\s*(?:✓\s*)?applied\b/i;

  /* "Selected, <title>" is the screen-reader prefix on the active card. */
  function stripSelected(line) {
    return String(line || '').replace(/^\s*selected\s*,\s*/i, '').replace(/^\s*selected\s+(?=\S)/i, '');
  }

  /* Drop badges and duplicates of the title from the card's lines. */
  function contentLines(node, title) {
    const wanted = String(title || '').toLowerCase().replace(/\s+/g, ' ').trim();
    return cardLines(node).filter((line) => {
      const clean = stripSelected(line);
      if (!clean || CARD_BADGE_RE.test(clean)) return false;
      const low = clean.toLowerCase().replace(/\s+/g, ' ').trim();
      return !wanted || low !== wanted;
    });
  }

  /* LinkedIn wraps the visible title in <strong>; the link's textContent also
   * contains the screen-reader text ("View job: …"), so strip that prefix. */
  function cleanTitle(raw) {
    return String(raw || '')
      .replace(/^\s*(view|open)\s+(job|posting)\s*:?\s*/i, '')
      .replace(/^\s*selected\s*,\s*/i, '')
      .replace(/\s*[·|]\s*(easy apply|be an early applicant).*$/i, '')
      .replace(/\s+/g, ' ')
      .trim();
  }

  function absoluteUrl(href, base) {
    const raw = String(href || '').trim();
    if (!raw) return '';
    try {
      return new URL(raw, base || 'https://example.invalid').toString();
    } catch (_) {
      return '';
    }
  }

  /* LinkedIn job URLs carry tracking params; the canonical /jobs/view/<id>/ is
   * stable and the same URL the job is stored under. Other boards keep their
   * query (Indeed's `?jk=` *is* the identity). */
  function canonicalJobUrl(url) {
    const board = boardFor(url);
    const id = jobIdFromUrl(url);
    if (board.id === 'linkedin' && id) {
      try {
        const u = new URL(url);
        return `${u.protocol}//${u.host}/jobs/view/${id}/`;
      } catch (_) {
        return `https://www.linkedin.com/jobs/view/${id}/`;
      }
    }
    return String(url || '').slice(0, 800);
  }

  /* Selectors that have meant "one posting in the results list" over the years. */
  const LINKEDIN_CARD_SELECTORS = [
    'li[data-occludable-job-id]',
    'div[data-occludable-job-id]',
    'li[data-job-id]',
    'li.scaffold-layout__list-item',
    'div.job-card-container',
    'li.jobs-search-results__list-item',
    'li[data-occluder-wrapper]',
    /* 2026 LinkedIn results list: the card is a role=button div and its job id
     * lives only in componentkey="job-card-component-ref-<id>" (no /jobs/view/
     * link, no data-job-id). Measured live on linkedin.com/jobs/search-results. */
    'div[role="button"][componentkey^="job-card-component-ref-"]',
  ];

  function linkedInCards(doc) {
    /* Union of every known container, not first-match: a virtualised list can
     * carry placeholder <li>s (matched by the widest selector) alongside real
     * cards, and the first selector finding anything must not hide the other.
     * Duplicates are collapsed by job id in jobsFromSearchDocument. */
    const nodes = [];
    const seen = new Set();
    for (const sel of LINKEDIN_CARD_SELECTORS) {
      for (const node of queryAll(doc, sel)) {
        if (!node || seen.has(node)) continue;
        seen.add(node);
        nodes.push(node);
      }
    }
    if (nodes.length) return nodes;
    /*
     * Unknown markup (LinkedIn re-skinned the list again): the /jobs/view/ link
     * is the one thing present in every version of this page. Derive one card
     * per link from its closest list item, so a redesign degrades to
     * title + company + location read off the text instead of zero postings.
     */
    const out = [];
    const seenIds = new Set();
    for (const link of queryAll(doc, 'a[href*="/jobs/view/"]')) {
      let node = null;
      try {
        node = link.closest ? link.closest('li, [data-job-id], [data-occludable-job-id]') : null;
      } catch (_) {}
      /* Nothing card-shaped: walk up a few ancestors and stop at the first one
       * whose text is still one card's worth, so a wrapper holding the whole
       * list cannot be mistaken for the card. */
      for (let el = node || link.parentElement, depth = 0; !node && el && depth < 5; depth++) {
        const len = String(el.textContent || '').length;
        if (len >= 20 && len <= 600) node = el;
        el = el.parentElement;
      }
      if (!node) continue;
      const id = jobIdFromUrl((link.getAttribute && link.getAttribute('href')) || '');
      if (!id || seenIds.has(id)) continue;
      seenIds.add(id);
      out.push(node);
    }
    return out;
  }

  function linkedInCardJob(node) {
    const card = queryOne(node, 'div.job-card-container') || node;
    const link = queryOne(card, 'a.job-card-container__link')
      || queryOne(card, 'a[href*="/jobs/view/"]')
      || (node && /^a$/i.test(String(node.tagName || '')) ? node : null);
    const href = (link && link.getAttribute && link.getAttribute('href')) || '';
    /* A data attribute is not trusted to be an id: keep it only when the URL
     * helpers recognise it, so a card that stores something else there cannot
     * poison dedupe. */
    const rawId = String((card.getAttribute && card.getAttribute('data-job-id')) || '');
    /* 2026 LinkedIn results list: id only in componentkey on the card div. */
    const compKey = String((node && node.getAttribute && node.getAttribute('componentkey')) || '')
      + ' ' + String((card && card.getAttribute && card.getAttribute('componentkey')) || '');
    const compId = (compKey.match(/job-card-component-ref-(\d+)/) || [])[1] || '';
    const jobId = jobIdFromUrl(rawId) || rawId || jobIdFromUrl(href) || compId;
    const text = nodeText(node);

    /*
     * Class-based read first (precise when the markup is the one we know), then
     * the card's own text lines. Company and location are optional for matching
     * — the title is what decides — so a renamed class costs a detail, not the
     * whole posting.
     */
    const classTitle = firstText(card, [
      '.job-card-list__title',
      '.job-card-container__link span[aria-hidden="true"]',
      'a[href*="/jobs/view/"] span[aria-hidden="true"]',
      'strong',
    ]);
    const title = cleanTitle(classTitle || cleanTitle(nodeText(link)) || cardLines(card)[0] || '');
    const lines = contentLines(node, title);
    const classCompany = firstText(card, [
      '.job-card-container__primary-description',
      '.artdeco-entity-lockup__subtitle',
      '[class*="primary-description" i]',
      '[class*="subtitle" i]',
    ]);
    const classLocation = firstText(card, [
      '.job-card-container__metadata-item',
      '.artdeco-entity-lockup__caption',
      '[class*="metadata-item" i]',
      '[class*="caption" i]',
    ]);
    const textCompany = lines.find((line) => line !== classLocation) || '';
    const textLocation = lines.find((line) => CARD_LOCATION_RE.test(line)) || '';
    const footer = firstText(card, ['.job-card-container__footer-job-state']);
    /*
     * "Applied" is a *state line*, never a word anywhere in the card: a posting
     * called "Applied Robotics Manager" must not be reported as already sent.
     */
    const wanted = title.toLowerCase();
    const stateLine = CARD_STATE_RE.test(footer)
      || cardLines(card).some((line) => line.toLowerCase() !== wanted && CARD_STATE_RE.test(line));
    /*
     * LinkedIn's results cards carry a two-line snippet of the description.
     * It is real text from the posting, so the matcher can read more than a
     * title before a run opens anything — the full body is read later, in the
     * posting's own tab, and replaces this.
     */
    const snippet = firstText(card, [
      '.job-search-card__snippet',
      '[class*="job-snippet" i]',
      '[class*="snippet" i]',
    ]);
    return {
      jobId,
      url: href,
      title,
      company: classCompany || textCompany,
      location: classLocation || textLocation,
      description: snippet,
      easyApply: /\beasy apply\b/i.test(text),
      applied: stateLine,
      source: 'linkedin-card',
    };
  }

  /*
   * What this page actually contains, for when nothing could be read from it.
   * "0 postings" on its own is unactionable; the counts say whether the list is
   * missing (not loaded / sign-in wall) or present in a shape the parser does
   * not know (a redesign), which are different repairs.
   */
  function searchProbe(doc) {
    const count = (selector) => queryAll(doc, selector).length;
    const containers = LINKEDIN_CARD_SELECTORS.reduce((n, sel) => Math.max(n, count(sel)), 0);
    return {
      jobLinks: count('a[href*="/jobs/view/"]') + count('a[href*="/viewjob"]'),
      cardContainers: containers,
      listItems: count('li'),
      forms: count('form'),
      inputs: count('input, button, select, textarea'),
      easyApplyButtons: count('button[aria-label*="Easy Apply" i]'),
      applyButtons: count('button[aria-label*="Apply to " i], button.jobs-apply-button'),
      scrollHeight: Number((doc && doc.body && doc.body.scrollHeight) || 0),
    };
  }

  function indeedCards(doc) {
    const found = queryAll(doc, '.job_seen_beacon, div.cardOutline, li.css-5lfssm');
    return found.map((node) => {
      const link = queryOne(node, 'a.jobtitle, h2 a, a[href*="/viewjob"], a[href*="/rc/clk"]');
      const href = (link && link.getAttribute && link.getAttribute('href')) || '';
      const text = nodeText(node);
      return {
        jobId: jobIdFromUrl(href),
        url: href,
        title: cleanTitle(firstText(node, ['a.jobtitle', 'h2 a', 'h2']) || nodeText(link)),
        company: firstText(node, ['[data-testid="company-name"]', '.companyName', '.css-1saizt3']),
        location: firstText(node, ['[data-testid="text-location"]', '.companyLocation', '.css-1p0sjhy']),
        description: firstText(node, ['.job-snippet', '[class*="snippet" i]']),
        easyApply: /\beasily apply\b|\beasy apply\b/i.test(text),
        applied: /\bapplied\b/i.test(text),
        source: 'indeed-card',
      };
    });
  }

  /* Last resort: cards virtualised out of the DOM still leave their links. */
  function anchorJobs(doc, board) {
    if (board.id === 'linkedin') {
      return queryAll(doc, 'a[href*="/jobs/view/"]').map((link) => ({
        jobId: jobIdFromUrl((link.getAttribute && link.getAttribute('href')) || ''),
        url: (link.getAttribute && link.getAttribute('href')) || '',
        title: cleanTitle(nodeText(link)),
        source: 'linkedin-link',
      }));
    }
    if (board.id === 'indeed') {
      return queryAll(doc, 'a[href*="/viewjob"], a[href*="jk="]').map((link) => ({
        jobId: jobIdFromUrl((link.getAttribute && link.getAttribute('href')) || ''),
        url: (link.getAttribute && link.getAttribute('href')) || '',
        title: cleanTitle(nodeText(link)),
        source: 'indeed-link',
      }));
    }
    return [];
  }

  /**
   * Every posting on a results page, in list order, deduped by job id.
   * Returns [] (never throws) on a page that isn't a list.
   */
  function jobsFromSearchDocument(doc, url, opts) {
    if (!doc || typeof doc.querySelectorAll !== 'function') return [];
    const o = opts || {};
    const board = boardFor(url);
    const out = [];
    const seen = new Set();

    const push = (raw) => {
      const title = cleanTitle(raw && raw.title);
      if (!title) return;
      const absolute = absoluteUrl(raw.url, url);
      const id = String((raw && raw.jobId) || jobIdFromUrl(absolute) || '');
      /* A card with an id but no readable href still points at the posting. */
      const fallbackUrl = board.id === 'linkedin' && id ? `https://www.linkedin.com/jobs/view/${id}/` : url;
      const canonical = canonicalJobUrl(absolute || fallbackUrl);
      const key = id || canonical;
      if (!canonical || seen.has(key)) return;
      seen.add(key);
      out.push({
        jobId: id,
        url: canonical,
        title: title.slice(0, 300),
        company: String((raw && raw.company) || '').replace(/\s+/g, ' ').trim().slice(0, 200),
        location: String((raw && raw.location) || '').replace(/\s+/g, ' ').trim().slice(0, 200),
        description: String((raw && raw.description) || '').replace(/\s+/g, ' ').trim().slice(0, 1200),
        easyApply: !!(raw && raw.easyApply),
        applied: !!(raw && raw.applied),
        board: board.id,
        source: (raw && raw.source) || board.id,
      });
    };

    if (board.id === 'linkedin') {
      for (const node of linkedInCards(doc)) push(linkedInCardJob(node));
    } else if (board.id === 'indeed') {
      for (const card of indeedCards(doc)) push(card);
    }
    for (const link of anchorJobs(doc, board)) push(link);

    const limit = Math.max(1, Number(o.limit) || 120);
    return out.slice(0, limit);
  }

  /* Which board an already-detected page belongs to, for logging/reporting. */
  function boardId(url) {
    return boardFor(url).id;
  }

  globalThis.JobBoards = {
    BOARDS,
    GENERIC,
    SHARED_SELECTORS,
    SHARED_HINTS,
    searchProbe,
    cardLines,
    normalizeHost,
    boardFor,
    boardId,
    detect,
    isJobBoard,
    isJobListing,
    isApplicationUrl,
    isSearchResults,
    isOpenableJobPage,
    jobUrlKey,
    canonicalJobUrl,
    isScriptableUrl,
    jobIdFromUrl,
    pathMatches,
    applyAllowed,
    selectorsFor,
    hintsFor,
    mergeSelectors,
    mergeHints,
    jobFromJsonLd,
    jobFromJsonLdText,
    jobFromDocument,
    jobsFromSearchDocument,
    cleanTitle,
  };
})();

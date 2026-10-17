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
      application: ['/apply', '/application', 'easy-apply'],
      selectors: {
        apply: [
          'button.jobs-apply-button',
          'button[aria-label*="Easy Apply" i]',
          'button[data-live-test-job-apply-button]',
        ],
      },
      textHints: { apply: ['easy apply', 'apply'] },
      notes: 'Easy Apply opens a modal; the modal is a multi-step form with Next/Review then a single Submit.',
    },
    {
      id: 'indeed',
      name: 'Indeed',
      hosts: ['indeed.com', 'indeed.co.uk', 'indeed.ae', 'indeed.ca', 'indeed.com.au', 'indeed.de'],
      listing: ['/viewjob', '/jobs', '/m/viewjob', '/cmp/'],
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

  /* True when a URL looks like a single posting rather than a results list. */
  function isJobListing(url) {
    const board = boardFor(url);
    if (!isJobBoard(url)) return false;
    return pathMatches(url, board.listing);
  }

  /* True when a URL is (or is inside) an application form. */
  function isApplicationUrl(url) {
    const board = boardFor(url);
    return pathMatches(url, board.application || []);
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
    const pick = (list) => {
      for (const sel of list) {
        let el = null;
        try { el = doc.querySelector(sel); } catch (_) { continue; }
        const text = el && String(el.textContent || '').replace(/\s+/g, ' ').trim();
        if (text) return text.slice(0, 300);
      }
      return '';
    };
    const title = pick(sels.title) || String((doc.title || '').split(/[|\-–]/)[0] || '').trim().slice(0, 300);
    return {
      url: String(url || '').slice(0, 800),
      title: title.slice(0, 300),
      company: pick(sels.company).slice(0, 200),
      location: pick(sels.location).slice(0, 200),
    };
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
    normalizeHost,
    boardFor,
    boardId,
    detect,
    isJobBoard,
    isJobListing,
    isApplicationUrl,
    pathMatches,
    applyAllowed,
    selectorsFor,
    hintsFor,
    mergeSelectors,
    mergeHints,
    jobFromJsonLd,
    jobFromJsonLdText,
    jobFromDocument,
  };
})();

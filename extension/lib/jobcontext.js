/*
 * Job-page recognition, job analysis and CV selection.
 *
 * A page is not a "job" because its host is on a list. Employer career sites,
 * agencies and small ATSes use no known markup at all. This module decides
 * two things from what the page actually says:
 *
 *   1. Is this a job posting or an application? — keyword signals in the title,
 *      the visible body ("Job description", "Responsibilities", "Apply now",
 *      "Requirements", "we are hiring"…), JSON-LD JobPosting and the URL.
 *   2. Which CV belongs to this job? — the user can save several CVs, each with
 *      a category (operations, sales, engineering…) and its own keywords. The
 *      posting's title and description pick the best one.
 *
 * `analyze` and `chooseProfile` are pure (no DOM, no chrome APIs) so the
 * background worker, the content script, the options page and Node tests all
 * share the same rules. `extractJobFromDocument` is the DOM reader and is only
 * called where a document exists.
 *
 * Exposes globalThis.JobContextLib.
 */
(function () {
  'use strict';

  /*
   * Evidence a posting gives about itself. `weight` is how much one hit counts;
   * a page needs JOB_MIN_SCORE to count as a job, so a single "salary" mention
   * on a news page is not enough, while "job description" + "responsibilities"
   * is.
   */
  const SIGNALS = [
    { id: 'job-description', label: 'job description', weight: 4, re: /\bjob description\b/i },
    { id: 'responsibilities', label: 'responsibilities', weight: 3, re: /\b(key\s+)?responsibilities\b|\bwhat you(?:'| wi)?ll be doing\b|\bthe role\b|\babout the role\b|\bduties\b/i },
    { id: 'requirements', label: 'requirements', weight: 3, re: /\b(requirements|qualifications|what we(?:'| a)?re looking for|who you are|skills required|must have)\b/i },
    { id: 'apply', label: 'an Apply call to action', weight: 2, re: /\b(apply now|easy apply|apply for this (?:job|role|position)|submit (?:your )?application|start application|quick apply|send application)\b/i },
    { id: 'hiring', label: 'hiring wording', weight: 2, re: /\b(we are hiring|we(?:'| a)?re hiring|join our team|job vacancy|vacancies|open position|job opening|now hiring)\b/i },
    { id: 'experience', label: 'a years-of-experience line', weight: 2, re: /\b(?:\d+\+?\s*years?(?:\s+of)?\s+experience|years of experience|proven experience)\b/i },
    { id: 'employment', label: 'an employment type', weight: 1, re: /\b(full[- ]time|part[- ]time|permanent|contract role|employment type|job type)\b/i },
    { id: 'salary', label: 'a salary line', weight: 1, re: /\b(salary|compensation|per annum|per month|aed\s?[\d,]+)\b/i },
    { id: 'location', label: 'a job location line', weight: 1, re: /\b(job location|work location|based in)\b/i },
  ];

  const JOB_MIN_SCORE = 5;

  /* Words a posting uses for its own sections. A page body is only trusted as
   * evidence (or as a last-resort description) when it names at least one. */
  const POSTING_PARTS_RE = /job description|responsibilit|qualification|duties|what you(?:'| wi)?ll be doing|the role\b/i;

  /*
   * The same role families the CV matcher uses, kept here as plain keywords so
   * this file has no load-order dependency. A saved CV's `category` is one of
   * these ids, or "any".
   */
  const CATEGORIES = {
    operations: [
      'operations', 'operational', 'site manager', 'facilities', 'logistics',
      'procurement', 'supply chain', 'service delivery', 'process improvement',
      'sop', 'workflow', 'office manager', 'administration',
    ],
    sales: [
      'sales', 'b2b', 'account executive', 'revenue', 'business development',
      'territory', 'commercial', 'key account', 'partnerships', 'retail',
    ],
    'account-management': [
      'account manager', 'account management', 'client relationship',
      'customer retention', 'client manager', 'partnership manager',
    ],
    'business-development': [
      'business development', 'bd manager', 'growth', 'commercial manager',
      'partnerships manager',
    ],
    'customer-success': [
      'customer success', 'customer experience', 'customer support',
      'client success', 'customer care',
    ],
    marketing: [
      'marketing', 'digital marketing', 'social media', 'seo', 'content',
      'brand', 'campaign', 'growth marketing', 'performance ads',
    ],
    technology: [
      'software', 'developer', 'engineer', 'engineering', 'it support',
      'information technology', 'devops', 'data analyst', 'data scientist',
      'ai ', 'machine learning', 'python', 'javascript', 'full stack',
    ],
    finance: [
      'finance', 'accounting', 'accountant', 'audit', 'bookkeeping',
      'financial analyst', 'treasury', 'payroll', 'tax',
    ],
    hr: [
      'human resources', ' hr ', 'recruiter', 'recruitment', 'talent',
      'people operations', 'hr manager',
    ],
    'real-estate': [
      'real estate', 'property', 'leasing', 'landlord', 'tenant',
      'facility management', 'broker',
    ],
    'admin': [
      'admin', 'administrative', 'secretary', 'executive assistant',
      'office coordinator', 'receptionist', 'back office',
    ],
    design: ['design', 'ui ', 'ux ', 'graphic', 'product design'],
    legal: ['legal', 'lawyer', 'counsel', 'compliance', 'paralegal'],
    healthcare: ['healthcare', 'medical', 'nurse', 'clinical', 'pharma'],
    'any': [],
  };

  function normalize(text) {
    return String(text || '')
      .toLowerCase()
      .replace(/[’']/g, "'")
      .replace(/[\u2010-\u2015]/g, '-')
      .replace(/\s+/g, ' ')
      .trim();
  }

  function listOf(value) {
    if (Array.isArray(value)) return value.map((v) => String(v || '').trim()).filter(Boolean);
    return String(value || '')
      .split(/[,;\n]+/)
      .map((v) => v.trim())
      .filter(Boolean);
  }

  /* Which category a piece of job text points at, and how strongly. */
  function detectCategory(job) {
    const title = normalize(job && job.title);
    const desc = normalize((job && job.description) || '');
    let best = { id: 'any', label: 'any', score: 0, hits: [] };
    for (const id of Object.keys(CATEGORIES)) {
      if (id === 'any') continue;
      const words = CATEGORIES[id];
      let score = 0;
      const hits = [];
      for (const word of words) {
        const w = normalize(word).trim();
        if (!w) continue;
        if (title.includes(w)) {
          score += 3;
          if (!hits.includes(word)) hits.push(word);
        } else if (desc.includes(w)) {
          score += 1;
          if (!hits.includes(word)) hits.push(word);
        }
      }
      if (score > best.score) best = { id, label: id.replace(/-/g, ' '), score, hits };
    }
    return best;
  }

  /*
   * Analyze a posting's text. Input may be a DOM-derived record or a saved job
   * record: { title, company, location, description, url, bodyText, knownBoard }.
   * `knownBoard` is set by callers that already matched lib/jobboards.js.
   */
  function analyze(input) {
    const src = input || {};
    const title = String(src.title || '').slice(0, 300).trim();
    const company = String(src.company || '').slice(0, 200).trim();
    const location = String(src.location || '').slice(0, 200).trim();
    const description = String(src.description || '').slice(0, 4000).trim();
    const url = String(src.url || '').slice(0, 800);
    const text = normalize([title, company, location, description, src.bodyText].filter(Boolean).join(' \n '));
    const signals = [];
    let score = 0;
    for (const s of SIGNALS) {
      if (s.re.test(text)) {
        signals.push(s.label);
        score += s.weight;
      }
    }
    if (src.knownBoard) {
      signals.push('a known job board');
      score += 6;
    }
    /* A URL that says /job/, /careers/, /vacancy or /apply is weak evidence on
     * its own but worth recording. */
    if (/\/jobs?\//i.test(url) || /\/(careers?|vacanc(?:y|ies)|apply)\b/i.test(url)) {
      signals.push('a job-shaped address');
      score += 2;
    }
    const category = detectCategory({ title, description });
    return {
      url,
      title,
      company,
      location,
      description,
      keywords: signals,
      signals,
      score,
      category: category.id,
      categoryScore: category.score,
      categoryHits: category.hits,
      isJob: score >= JOB_MIN_SCORE,
    };
  }

  /*
   * Score one saved CV against a job. Category match is the strong signal;
   * the CV's own keywords are the specific one. `isDefault` breaks ties and is
   * the fallback when nothing matches.
   */
  function variantScore(variant, job) {
    if (!variant) return { score: 0, hits: [], reason: 'no CV' };
    const title = normalize(job && job.title);
    const desc = normalize((job && job.description) || '');
    const category = String(variant.category || '').trim();
    const hits = [];
    let score = 0;

    if (category && category !== 'any') {
      if (job && job.category === category) {
        score += 6;
        hits.push(`job category "${category}"`);
      }
      const words = CATEGORIES[category] || [category.replace(/-/g, ' ')];
      for (const word of words) {
        const w = normalize(word).trim();
        if (!w) continue;
        if (title.includes(w)) {
          score += 3;
          if (!hits.includes(word)) hits.push(word);
        } else if (desc.includes(w)) {
          score += 1;
          if (!hits.includes(word)) hits.push(word);
        }
      }
    }

    for (const raw of listOf(variant.keywords)) {
      const w = normalize(raw);
      if (!w) continue;
      if (title.includes(w)) {
        score += 4;
        if (!hits.includes(raw)) hits.push(raw);
      } else if (desc.includes(w)) {
        score += 1.5;
        if (!hits.includes(raw)) hits.push(raw);
      }
    }

    if (variant.isDefault) score += 0.5;
    const reason = hits.length ? `matched ${hits.slice(0, 4).join(', ')}` : (variant.isDefault ? 'the default CV' : 'no match');
    return { score, hits, reason };
  }

  /*
   * Choose the CV for a job. Returns the profile to fill with (its resumeText,
   * resumeFile and resumeMeta replaced by the chosen CV's), plus the chosen CV
   * and the reason — so the page log can say why a CV was attached.
   *
   * No variants, or no match at all, keeps the main resume. A variant with no
   * resume text/file never replaces the main one; it is still returned so the
   * caller can report it.
   */
  function chooseProfile(profile, job) {
    const base = profile || {};
    const variants = Array.isArray(base.cvVariants) ? base.cvVariants.filter(Boolean) : [];
    const fallback = { profile: base, cv: null, reason: 'the main resume', score: 0 };
    if (!variants.length) return fallback;

    let best = null;
    let bestScore = 0;
    for (const variant of variants) {
      const s = variantScore(variant, job);
      if (s.score > bestScore) {
        best = variant;
        bestScore = s.score;
      }
    }
    if (!best || bestScore <= 0) return fallback;
    if (!best.resumeText && !(best.resumeFile && (best.resumeFile.base64 || best.resumeFile.assetPath))) {
      return { profile: base, cv: best, reason: `${best.name || 'a CV'} has no resume file or text`, score: bestScore };
    }

    const chosen = Object.assign({}, base, {
      resumeText: best.resumeText || base.resumeText || '',
      resumeFile: best.resumeFile || base.resumeFile || null,
      resumeMeta: best.resumeMeta || base.resumeMeta || null,
      activeCv: { id: best.id || '', name: best.name || 'CV', category: best.category || 'any' },
    });
    return {
      profile: chosen,
      cv: best,
      reason: variantScore(best, job).reason,
      score: bestScore,
    };
  }

  /*
   * The URL half of "is this a place JobHunter acts on?".
   *
   * A known board counts only on a posting, an application or a results
   * address — a LinkedIn feed post, Indeed's sign-in page and a dubizzle
   * classifieds list all live on a "known board" and none of them is a job.
   * The DOM half (a JobPosting, or posting wording) is `extractJobFromDocument`
   * below, so an unknown employer careers page still counts. Kept here, pure,
   * so lib tests and the content script share one rule.
   */
  function isJobPlaceUrl(url) {
    const JB = globalThis.JobBoards;
    if (!JB) return false;
    try {
      if (typeof JB.isSearchResults === 'function' && JB.isSearchResults(url)) return true;
      if (typeof JB.isJobListing === 'function' && JB.isJobListing(url)) return true;
      if (typeof JB.isApplicationUrl === 'function' && JB.isApplicationUrl(url)) return true;
    } catch (_) {}
    return false;
  }

  /* --------------------------- DOM reading --------------------------- */

  function textOf(node) {
    return String((node && node.textContent) || '').replace(/\s+/g, ' ').trim();
  }

  function metaContent(doc, name) {
    try {
      const el = doc.querySelector(`meta[property="${name}"], meta[name="${name}"]`);
      return el ? String(el.content || '').trim() : '';
    } catch (_) {
      return '';
    }
  }

  /*
   * Read the posting on a live page. JSON-LD first (it carries the full body),
   * then board selectors, then a keyword-guided body scan — the last one is
   * what makes an unknown careers page work.
   */
  function extractJobFromDocument(doc, url, opts) {
    const d = doc || (typeof document !== 'undefined' ? document : null);
    if (!d) return analyze({ url });
    const JB = globalThis.JobBoards;
    let record = null;
    let knownBoard = !!(opts && opts.knownBoard);

    /* `boardFor` always returns an adapter — GENERIC for an unknown host — so
     * the adapter id decides, not the object's truthiness. And a known host is
     * not enough on its own: a LinkedIn feed post, Indeed's sign-in page and a
     * dubizzle classifieds list all live on a "known board". The board counts
     * only on a listing or application address; the page's own wording still
     * has to carry the rest. */
    try {
      if (JB) {
        const adapter = typeof JB.detect === 'function'
          ? JB.detect(url || '')
          : (typeof JB.boardFor === 'function' ? JB.boardFor(url || '') : null);
        const isBoard = adapter && adapter.id !== 'generic';
        const shaped = (typeof JB.isJobListing === 'function' && JB.isJobListing(url || ''))
          || (typeof JB.isApplicationUrl === 'function' && JB.isApplicationUrl(url || ''));
        knownBoard = knownBoard || !!(isBoard && shaped);
      }
    } catch (_) {}

    try {
      const scripts = Array.from(d.querySelectorAll('script[type="application/ld+json"]')).map((s) => s.textContent || '');
      if (JB && typeof JB.jobFromJsonLdText === 'function') {
        record = JB.jobFromJsonLdText(scripts, url);
      }
    } catch (_) {}

    if (!record || !record.title) {
      try {
        if (JB && typeof JB.jobFromDocument === 'function') record = JB.jobFromDocument(d, url);
      } catch (_) {}
    }

    const h1 = (() => {
      try {
        const el = d.querySelector('h1');
        return el ? textOf(el).slice(0, 300) : '';
      } catch (_) {
        return '';
      }
    })();
    const docTitle = String((d.title || '')).split(/[|\u2013\u2014]/)[0].trim().slice(0, 300);
    const title = (record && record.title) || metaContent(d, 'og:title') || h1 || docTitle;
    const company = (record && record.company) || metaContent(d, 'og:site_name') || '';
    const location = (record && record.location) || '';

    /* Find the description: the longest block that reads like a posting. */
    const description = (() => {
      const fromRecord = record && record.description ? String(record.description) : '';
      if (fromRecord && fromRecord.length > 200) return fromRecord.slice(0, 4000);
      const selectors = [
        '[class*="job-description" i]', '[id*="job-description" i]',
        '[data-testid*="jobDescription" i]', '[class*="description" i]',
        '[class*="job-detail" i]', 'article', 'main', 'section',
      ];
      let best = '';
      for (const sel of selectors) {
        let nodes = [];
        try { nodes = Array.from(d.querySelectorAll(sel)).slice(0, 12); } catch (_) { continue; }
        for (const node of nodes) {
          const text = textOf(node);
          if (text.length < 120) continue;
          if (!/job description|responsibilit|requirement|qualification|what you|the role|about us|duties/i.test(text)) continue;
          if (text.length > best.length) best = text;
        }
        if (best.length > 600) break;
      }
      if (best) return best.slice(0, 4000);
      if (fromRecord) return fromRecord.slice(0, 4000);
      try {
        const body = String((d.body && d.body.innerText) || '').replace(/\s+/g, ' ').trim();
        return POSTING_PARTS_RE.test(body) ? body.slice(0, 4000) : '';
      } catch (_) {
        return '';
      }
    })();

    /* The whole visible page is evidence too, not only the block picked as the
     * description: a job list (jobxdubai, Talentmate) puts "Job description" and
     * "Requirements" in cards outside the block that was chosen. The description
     * itself stays the picked block, so the AI is not fed the whole page. */
    let bodyText = '';
    try {
      const body = String((d.body && d.body.innerText) || '').replace(/\s+/g, ' ').trim().slice(0, 20000);
      /* Only a body that names the posting's parts. Without this, a bank's
       * credit-card page ("eligibility requirements", "Apply now", "salary
       * transfer") scored as a job and autopilot would treat it as one. */
      if (POSTING_PARTS_RE.test(body)) {
        bodyText = body;
      }
    } catch (_) {}
    return analyze({ url: url || '', title, company, location, description, bodyText, knownBoard });
  }

  globalThis.JobContextLib = {
    SIGNALS,
    JOB_MIN_SCORE,
    CATEGORIES,
    normalize,
    detectCategory,
    analyze,
    variantScore,
    chooseProfile,
    isJobPlaceUrl,
    extractJobFromDocument,
  };
})();

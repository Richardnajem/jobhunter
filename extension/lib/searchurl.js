/*
 * The one results page a search run opens  (lib/searchurl.js)
 *
 * "Start auto-applying" used to open a tab per saved posting, so a run could
 * leave three LinkedIn pages behind with no single place to look at. It now
 * opens ONE results page — the search configured in Settings → Autopilot,
 * forced to page 1 — and works that list job by job from there.
 *
 * The filters are the query parameters LinkedIn's own Jobs page writes into its
 * URL; the ids below are the documented ones (posted window, experience level,
 * job type, workplace, Easy Apply, under-10-applicants, in-your-network). Only
 * parameters with a known meaning are written, so a built URL never claims a
 * filter it cannot actually apply. Anything else — industries, saved-search
 * switches — is passed through verbatim from `industries` / `extraParams`,
 * because LinkedIn only exposes those as numeric ids/opaque flags taken from a
 * real URL.
 */
(function () {
  'use strict';

  const BASE = 'https://www.linkedin.com/jobs/search/';

  /* f_TPR is a rolling window in seconds. Aliases are here so a hand-edited
   * settings file ("24h") means the same as the select's value ("day"). */
  const POSTED = {
    hour: 'r3600', '1h': 'r3600',
    day: 'r86400', '24h': 'r86400',      // "Past 24 hours" in the jobs UI
    week: 'r604800', '7d': 'r604800',
    month: 'r2592000', '30d': 'r2592000',
  };
  const POSTED_LABEL = {
    r3600: 'posted in the last hour',
    r86400: 'posted in the last 24 hours',
    r604800: 'posted in the last week',
    r2592000: 'posted in the last month',
  };

  /* f_E: 1 internship · 2 entry · 3 associate · 4 mid-senior · 5 director · 6 executive */
  const EXPERIENCE = { internship: 1, entry: 2, associate: 3, 'mid-senior': 4, director: 5, executive: 6 };
  /* f_JT */
  const JOB_TYPE = { 'full-time': 'F', 'part-time': 'P', contract: 'C', temporary: 'T', volunteer: 'V', internship: 'I', other: 'O' };
  /* f_WT: 1 on-site · 2 remote · 3 hybrid */
  const WORKPLACE = { onsite: 1, 'on-site': 1, remote: 2, hybrid: 3 };

  /* Everything that describes WHERE IN the list you are (page offset, the
   * posting open in the right-hand pane, tracking) rather than WHICH list it
   * is. Comparing searches means comparing the URL without any of them. */
  const PAGE_PARAMS = [
    'start', 'currentJobId', 'eBP', 'refId', 'trackingId', 'trk', 'origin',
    'position', 'page', 'savedSearchId', 'alertId',
  ];

  /** Comma/space separated text or an array → clean string list. */
  function list(value) {
    if (Array.isArray(value)) return value.map((v) => String(v).trim()).filter(Boolean);
    return String(value == null ? '' : value)
      .split(/[,\s]+/)
      .map((s) => s.trim())
      .filter(Boolean);
  }

  /** Keep only the entries that are whole numbers inside [min, max]. */
  function ids(values, min, max) {
    return list(values)
      .map((v) => Number(v))
      .filter((n) => Number.isInteger(n) && n >= min && n <= max);
  }

  /** Map names to codes ("full-time" → "F"), dropping anything unknown. */
  function codes(values, map) {
    return list(values)
      .map((v) => map[String(v).toLowerCase()])
      .filter(Boolean);
  }

  /** `f_TPR` value for a named window, or '' when the filter is off. */
  function postedWindow(value) {
    const key = String(value == null ? '' : value).trim().toLowerCase();
    if (!key || key === 'any' || key === 'any time') return '';
    if (POSTED[key]) return POSTED[key];
    return /^r\d+$/.test(key) ? key : '';
  }

  function host(url) {
    try {
      return new URL(String(url || '')).hostname.replace(/^www\./, '').toLowerCase();
    } catch (_) {
      return '';
    }
  }

  /*
   * Page 1 = no `start=` offset (LinkedIn pages 25 at a time; `start=0` is still
   * page 1). A tab sitting on page 3 has the same filters as page 1 but is *not*
   * page 1, which is what the run must not accept. `currentJobId` only selects a
   * posting in the right-hand pane — it is not a page, so it doesn't disqualify
   * the tab (that is what stops every run from reloading the page it has open).
   */
  function isPageOne(url) {
    try {
      const u = new URL(String(url || ''));
      if (!u.searchParams.has('start')) return true;
      return Number(u.searchParams.get('start')) === 0;
    } catch (_) {
      return false;
    }
  }

  /** The same URL with every paging/selection param stripped. */
  function pageOne(url) {
    try {
      const u = new URL(String(url || ''));
      for (const p of PAGE_PARAMS) u.searchParams.delete(p);
      return u.toString();
    } catch (_) {
      return String(url || '');
    }
  }

  /** Whole-URL identity: host + path + every param, order-insensitive. */
  function key(url) {
    try {
      const u = new URL(String(url || ''));
      const params = Array.from(u.searchParams.entries())
        .sort((a, b) => (a[0] === b[0] ? (a[1] < b[1] ? -1 : 1) : (a[0] < b[0] ? -1 : 1)))
        .map(([k, v]) => k + '=' + v)
        .join('&');
      /* LinkedIn serves the classic /jobs/search/ and the newer
       * /jobs/search-results/ for the same list, and redirects one to the
       * other. Treating them as one path is what stops a run from reloading a
       * page it already has open. */
      const path = u.pathname.replace(/\/+$/, '').replace(/^\/jobs\/search-results$/, '/jobs/search');
      return `${host(url)}${path}?${params}`;
    } catch (_) {
      return String(url || '');
    }
  }

  /** Same list of postings, regardless of which page/selection is showing. */
  function sameSearch(a, b) {
    const ka = key(pageOne(a));
    const kb = key(pageOne(b));
    return !!ka && ka === kb;
  }

  /** "extraParams" text ("f_JT=F&f_WT=2") → [ [key, value], … ] */
  function extraPairs(text) {
    const out = [];
    for (const chunk of String(text == null ? '' : text).split(/[&\n]+/)) {
      const eq = chunk.indexOf('=');
      const k = (eq === -1 ? chunk : chunk.slice(0, eq)).trim().replace(/^\?/, '');
      if (!k) continue;
      const v = eq === -1 ? 'true' : chunk.slice(eq + 1).trim();
      out.push([k, v]);
    }
    return out;
  }

  /**
   * Build the page-1 URL for the configured search.
   * Returns '' only when the config produces nothing at all.
   */
  function build(cfg) {
    const c = cfg || {};
    const parts = [];
    const add = (k, v) => {
      if (v == null || v === '') return;
      parts.push(encodeURIComponent(k) + '=' + encodeURIComponent(String(v)));
    };

    add('keywords', String(c.keywords == null ? '' : c.keywords).trim());
    add('location', String(c.location == null ? '' : c.location).trim());
    add('geoId', String(c.geoId == null ? '' : c.geoId).trim().replace(/[^\d]/g, ''));
    add('f_TPR', postedWindow(c.postedWithin));
    add('f_E', ids(c.experience, 1, 6).join(','));
    add('f_JT', codes(c.jobTypes, JOB_TYPE).join(','));
    add('f_WT', ids(c.workplace, 1, 3).join(','));
    add('f_I', ids(c.industries, 1, 999999).join(','));
    if (c.easyApply) add('f_AL', 'true');
    if (c.under10Applicants) add('f_EA', 'true');
    if (c.inNetwork) add('f_JIYN', 'true');
    for (const [k, v] of extraPairs(c.extraParams)) add(k, v);
    if (c.newestFirst) add('sortBy', 'DD');

    return BASE + (parts.length ? '?' + parts.join('&') : '');
  }

  /** Human summary of the filters, for the Settings preview. */
  function summarize(cfg) {
    const c = cfg || {};
    const bits = [];
    const keywords = String(c.keywords == null ? '' : c.keywords).trim();
    if (keywords) bits.push(`“${keywords}”`);
    const location = String(c.location == null ? '' : c.location).trim();
    if (location) bits.push(location);
    const tpr = postedWindow(c.postedWithin);
    if (tpr) bits.push(POSTED_LABEL[tpr] || tpr);
    const exp = ids(c.experience, 1, 6);
    if (exp.length) bits.push(`experience ${exp.join(', ')}`);
    const jt = codes(c.jobTypes, JOB_TYPE);
    if (jt.length) bits.push(`type ${jt.join(', ')}`);
    const wt = ids(c.workplace, 1, 3);
    if (wt.length) bits.push(`workplace ${wt.join(', ')}`);
    const ind = ids(c.industries, 1, 999999);
    if (ind.length) bits.push(`industries ${ind.join(', ')}`);
    if (c.easyApply) bits.push('Easy Apply');
    if (c.under10Applicants) bits.push('under 10 applicants');
    if (c.inNetwork) bits.push('in my network');
    return bits.join(' · ');
  }

  const SearchUrl = {
    BASE,
    POSTED,
    EXPERIENCE,
    JOB_TYPE,
    WORKPLACE,
    build,
    pageOne,
    isPageOne,
    sameSearch,
    key,
    host,
    summarize,
    postedWindow,
    ids,
  };

  globalThis.SearchUrl = SearchUrl;
  return SearchUrl;
})();

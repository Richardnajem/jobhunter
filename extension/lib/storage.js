/*
 * Storage layer — profile, settings, and the "answer memory".
 * Backed by chrome.storage.local; falls back to in-memory storage when the
 * chrome/browser API is unavailable (unit tests, desktop app reuse).
 * Exposes globalThis.StorageLib.
 */
(function () {
  'use strict';

  const DEFAULT_SETTINGS = {
    autofill: {
      enabled: true,      // master switch — when off, JobHunter does nothing on the page
      onLoad: true,       // fill detected fields automatically when a form is found
      jobPagesOnly: true, // automatic work happens only on a job page (LinkedIn, a board, a posting) — see content.js jobPageHere()
      autoTailor: true,   // put the posting's own words at the top of the CV text, from words the CV already has (lib/tailor.js autoTailor)
      overwrite: false,   // overwrite fields that already have a value
      highlight: true,    // flash filled fields
      learn: true,        // memorize answers you type in forms
      autoAnswerAI: false // automatically ask the local LLM for unanswered questions
    },
    llm: {
      // 'openai' covers any OpenAI-compatible server, including LM Studio locally,
      // OpenRouter (https://openrouter.ai), Together, etc. 'ollama' is the only other
      // built-in provider and speaks Ollama's /api/chat + /api/tags endpoints.
      provider: 'openai',
      endpoint: 'http://127.0.0.1:1234/v1',
      model: 'local-model',
      // visionModel: LM Studio id used for screenshot reasoning (Hermes text
      // models can't see). Empty means "reuse model" and vision calls fail
      // gracefully with a logged reason instead of a silent no-op.
      visionModel: '',
      // preset: last model preset picked in Settings → Models (lib/models.js)
      preset: 'hermes-3-8b',
      apiKey: '',
      temperature: 0.4,
      maxTokens: 600,
      enabled: true,
      autoVisionFallback: true // DOM pass leaves unknowns → try the vision model
    },
    // Autopilot drives a whole application without a click per field:
    //   fill-only        → fill the form, never click anything
    //   fill-and-step    → click Next/Continue through multi-step forms, stop
    //                      before the final Submit (safety default)
    //   full             → same, but the final Submit is clicked too
    autopilot: {
      enabled: false,                 // site automation is opt-in per session
      mode: 'fill-and-step',
      confirmBeforeSubmit: true,      // mode!=full always stops short of Submit
      delayMinMs: 700,                // human-ish pause between actions
      delayMaxMs: 2200,
      maxSteps: 12,                   // safety cap on Next/Continue clicks
      stepTimeoutMs: 20000,           // how long to wait for a step to render
      answerQuestions: true,          // memory + AI on every step
      visionFallback: true,           // screenshot + vision model when the DOM stalls
      skipSensitive: true,            // never touch passwords/SSN/card/agreement
      scanAllTabs: true,              // include every tab in "read all tabs"
      humanize: true,                 // read the posting first, click and type like a person
      maxTabsPerRun: 10,              // cap for one run-all pass
      openSavedTabs: true,            // "Start auto-applying" opens saved job pages that aren't open
      maxOpenPerRun: 3,               // …but never more than this many at once
      boards: { allow: [], block: [] }, // board ids from lib/jobboards.js; empty = all
      // A job-SEARCH page (LinkedIn results, Indeed results…) is a list, not an
      // application. These settings turn that list into a queue: every posting
      // whose title/description matches the saved CV is opened and applied to.
      // Matching lives in lib/matching.js; unlike autopilot this is on by default
      // because it only ever acts after an explicit button press.
      search: {
        enabled: true,
        autoSubmit: true,             // matched applications are actually sent
        minScore: 50,                 // 0-100; title match + seniority + CV keywords
        maxJobsPerRun: 8,             // safety cap on postings taken from one search page
        families: [],                 // lib/matching.js family ids; empty = all defaults
        extraKeywords: [],            // e.g. "community management" — extra title matches
        excludeKeywords: ['intern', 'internship', 'trainee', 'apprentice', 'unpaid', 'volunteer'],
        /*
         * One page, page 1 (lib/searchurl.js). With this on, "Start
         * auto-applying" opens ONE results page — the search below, forced to
         * page 1 — instead of a tab per saved posting, then works that list job
         * by job: one posting tab at a time, closed again when the run is done
         * with it. Turn it off to go back to opening saved job pages.
         *
         * The filters are the URL parameters LinkedIn's jobs page writes for
         * its own filter chips; empty/`any` means "not filtered".
         */
        openSearchPage: true,
        keywords: 'director or executive or manager or senior',
        location: 'United Arab Emirates',
        geoId: '',                    // numeric id from a real URL; overrides the label
        postedWithin: 'day',          // any | hour | day | week | month (r86400 = past 24 hours)
        experience: [3, 4, 5, 6],     // 1 internship … 6 executive (f_E)
        jobTypes: [],                 // full-time, part-time, contract, … (f_JT)
        workplace: [],                // onsite, remote, hybrid (f_WT)
        industries: [],               // LinkedIn industry ids (f_I) — paste from a real URL
        easyApply: true,              // f_AL
        under10Applicants: true,      // f_EA
        inNetwork: true,              // f_JIYN — needs a signed-in account
        extraParams: '',              // e.g. "f_VJ=true" — copied verbatim
        newestFirst: true,            // sortBy=DD
      }
    },
    // Learning: turn autopilot failures into per-site lessons (lib/learning.js).
    learning: {
      enabled: true,
      applyLessons: true,   // try remembered selectors before the built-in ones
      reflectWithLLM: true, // ask the local model to explain a failure
      minConfidence: 0.5,   // lessons below this are recorded but not applied
      maxLessons: 600
    },
    blockedSites: [], // host substrings where JobHunter never runs
    // widgetPos: { x, y } — saved position of the floating ⚡ button after
    // the user drags it; null keeps the default bottom-right corner.
    widgetPos: null
  };

  const MEMORY_CAP = 3000;
  const TRACKER_CAP = 500;

  /* Default profile carries the full CV text for AI grounding + resume
   * paste fields. Keep a function (not a shared object) so callers can't
   * mutate the default across calls. */
  function emptyProfile() {
    /* cvVariants: one CV per job category/field. Each entry is
     * { id, name, category, keywords, resumeText, resumeFile, resumeMeta,
     *   isDefault }. The main resume above stays the fallback when nothing
     * matches, so a profile with no variants behaves exactly as before. */
    return { basics: {}, experiences: [], educations: [], resumeText: '', cvVariants: [] };
  }

  const RICHARD_CV_DATA = {
    basics: {
      fullName: 'Richard Najem',
      firstName: 'Richard',
      lastName: 'Najem',
      email: 'richard.najem4@gmail.com',
      phone: '+971 54 192 1269',
      city: 'Abu Dhabi',
      country: 'United Arab Emirates',
      address: 'Abu Dhabi, UAE',
      location: 'Abu Dhabi, UAE',
      zip: '00000',
      howHeard: 'LinkedIn',
      linkedin: 'https://linkedin.com/in/richard-najem',
      headline: 'Senior Operations & Admin Specialist | B2B Sales & Account Management | IT Infrastructure & AI Workflows',
      currentTitle: 'Senior Operations & Admin Specialist',
      currentEmployer: 'Salient Fidelity Real Estate LLC – OPC',
      desiredTitle: 'Operations Manager / B2B Sales Specialist',
      salaryExpectation: '20,000 AED / Month',
      startDate: 'Immediately',
      noticePeriod: '1 month',
      citizenship: 'Employment Visa (Authorized to work in UAE)',
      visaSponsorship: 'No',
      languages: 'English (Fluent), Arabic (Native), French (Intermediate)',
      summary: 'Efficiency-Driven Operations & IT Specialist with 6+ years of experience streamlining cross-functional workflows, partner onboarding, and revenue growth across SaaS, real estate, F&B, and digital media. Expertise in full-cycle account acquisition, budget forecasting, stakeholder management, and product strategy. Utilizes Lean frameworks, change management, and technical problem-solving to build scalable SOPs, increase client retention, and optimize workspace processes.',
      skills: 'Operations Management: Lean Six Sigma (DMAIC), Project Lifecycle, Budget & P&L, SOP Development, Inventory Management, KPI Tracking. Sales & Tech Integration: Full-Cycle B2B Sales, Contract Negotiation, Client Retention (LTV), HubSpot, Apollo.io, Local LLMs, POS/RFID',
      certifications: 'SSMC, Project Management Foundation, Google AI-Powered Performance Ads, Google Analytics',
      projects: '• AI Workflows: Automated SOP creation using local AI agents, cutting onboarding cycles by 60%.\n• Healthcare Expo: Managed venue operations for 50+ vendor stands with 100% SLA compliance.',
      education: 'B.S. in Biology (Pre-Med), Minor in Business Management – Lebanese American University (LAU) (01/2020 – 01/2025)',
      degree: 'B.S. in Biology (Pre-Med)',
      school: 'Lebanese American University (LAU)',
      major: 'Biology (Pre-Med)',
      minor: 'Business Management',
      graduationYear: '2025',
      graduationDate: '01/2025',
    },
    experiences: [
      {
        title: 'Operations and Services Senior Coordinator',
        company: 'Salient Fidelity Real Estate LLC – OPC',
        location: 'Abu Dhabi, UAE',
        startDate: '2025-09',
        endDate: 'Present',
        description: 'Direct operations and P&L for 45M AED+ real estate portfolios, leading 12 direct reports to boost total output by 15%. Apply Lean and Six Sigma DMAIC to deploy 8 new SOPs, reducing workflow processing times by 22%. Lead VIP tenant contract negotiations and revenue procurement; secured 97% lease compliance through rigorous contract audits. Drive digital change-management automation, cutting administrative overhead expenses by 15%. Renegotiate third-party facility vendor SLAs, achieving a 10% reduction in operational overhead expenses.',
      },
      {
        title: 'Senior Sales Consultant',
        company: 'Kangaroo Rewards',
        location: 'Canada (Remote)',
        startDate: '2024-11',
        endDate: '2025-07',
        description: 'Executed B2B sales using Apollo and LinkedIn Sales Navigator, expanding pipeline opportunities by 25%. Conducted product walkthroughs for A/B-level managers, showcasing POS/Shopify integrations to increase close rates by 18%. Advised client leadership on reducing churn through white-label apps, automated workflows, and loyalty programs. Applied RFM customer segmentation and retention analytics to maximize customer Lifetime Value (LTV). Closed multi-year SaaS agreements and API integrations, increasing average account contract value by 20%.',
      },
      {
        title: 'Sales and Marketing Specialist',
        company: 'BarCloud',
        location: 'Canada (Remote)',
        startDate: '2025-01',
        endDate: '2025-07',
        description: 'Managed B2B sales campaigns for cloud inventory systems, expanding overall pipeline revenue by 18%. Delivered technical software consultations mapping cloud asset and RFID capabilities to client pain points. Executed digital campaigns across email and social media to capture high-intent B2B sales leads. Negotiated contracts to close enterprise accounts while cross-selling barcode scanner integrations.',
      },
      {
        title: 'Event Team Manager',
        company: 'Concept W',
        location: 'UAE / Lebanon / Qatar',
        startDate: '2020-11',
        endDate: '2025-01',
        description: 'Managed end-to-end operations, A/V staging, and site logistics for 150+ large-scale corporate events and productions. Led cross-functional crews of 25+ members, optimizing on-site task allocation to boost team productivity by 18%. Implemented budget forecasting models for event portfolios up to $100K+, improving cost accuracy by 12%. Negotiated supplier and equipment rental contracts, slashing logistics and staging expenses by 14%. Established safety protocols to maintain zero venue incidents while driving a 35% repeat client business rate.',
      },
      {
        title: 'Product Specialist',
        company: 'Ring N Bring',
        location: 'Lebanon (On-site)',
        startDate: '2024-05',
        endDate: '2024-10',
        description: 'Directed technical deployment teams across hospitality groups, achieving 100% on-time delivery for all deployment projects. Produced portfolio health and budget forecasting reports for executive leadership. Conducted pre-sales walkthroughs for wireless hardware and SaaS platforms, increasing deal conversion by 15%. Managed key service agreements for luxury accounts, driving recurring contract renewals.',
      },
      {
        title: 'Operations Manager',
        company: 'Gozilla',
        location: 'Lebanon (Hybrid)',
        startDate: '2022-09',
        endDate: '2024-03',
        description: 'Supervised merchant support teams, delivering 98% SLA compliance by instituting real-time performance dashboards. Applied Agile methodologies and Scrum sprint planning to standardize onboarding SOPs, accelerating partner activation by 25%. Managed merchant lifecycles from lead sign-up to active order processing on the app platform. Resolved complex technical, POS, and delivery issues for high-volume restaurant owners.',
      },
      {
        title: 'Account Manager',
        company: 'Fidme',
        location: 'France / Lebanon (Hybrid)',
        startDate: '12/2021',
        endDate: '09/2022',
        description: 'Developed merchant retention campaigns across international markets, increasing partner LTV by 16%. Conducted QBRs with retail and F&B leadership to maintain account health and contract alignment. Cross-sold premium app placements and cashback features, achieving a 92% contract renewal rate.',
      },
    ],
    educations: [
      {
        school: 'Lebanese American University (LAU)',
        degree: 'B.S. in Biology (Pre-Med)',
        field: 'Biology (Pre-Med)',
        startDate: '2020-01',
        endDate: '2025-01',
      },
      {
        school: 'Lebanese American University (LAU)',
        degree: 'Minor',
        field: 'Business Management',
        startDate: '2020-01',
        endDate: '2025-01',
      },
    ],
    resumeText: `Richard Najem
Senior Operations & Admin Specialist | B2B Sales & Account Management | IT Infrastructure & AI Workflows
Abu Dhabi, UAE | +971 54 192 1269 | richard.najem4@gmail.com | linkedin.com/in/richard-najem | Visa Status: Employment Visa

Summary:
Efficiency-Driven Operations & IT Specialist with 6+ years of experience streamlining cross-functional workflows, partner onboarding, and revenue growth across SaaS, real estate, F&B, and digital media. Expertise in full-cycle account acquisition, budget forecasting, stakeholder management, and product strategy. Utilizes Lean frameworks, change management, and technical problem-solving to build scalable SOPs, increase client retention, and optimize workspace processes.

Experience:
Operations and Services Senior Coordinator | Salient Fidelity Real Estate LLC – OPC UAE 09/2025 – Current
• Direct operations and P&L for 45M AED+ real estate portfolios, leading 12 direct reports to boost total output by 15%.
• Apply Lean and Six Sigma DMAIC to deploy 8 new SOPs, reducing workflow processing times by 22%.
• Lead VIP tenant contract negotiations and revenue procurement; secured 97% lease compliance through rigorous contract audits.
• Drive digital change-management automation, cutting administrative overhead expenses by 15%.
• Renegotiate third-party facility vendor SLAs, achieving a 10% reduction in operational overhead expenses.

Senior Sales Consultant | Kangaroo Rewards Canada (Remote) 11/2024 – 07/2025
• Executed B2B sales using Apollo and LinkedIn Sales Navigator, expanding pipeline opportunities by 25%.
• Conducted product walkthroughs for A/B-level managers, showcasing POS/Shopify integrations to increase close rates by 18%.
• Advised client leadership on reducing churn through white-label apps, automated workflows, and loyalty programs.
• Applied RFM customer segmentation and retention analytics to maximize customer Lifetime Value (LTV).
• Closed multi-year SaaS agreements and API integrations, increasing average account contract value by 20%.

Sales and Marketing Specialist | BarCloud Canada (Remote) 01/2025 – 07/2025
• Managed B2B sales campaigns for cloud inventory systems, expanding overall pipeline revenue by 18%.
• Delivered technical software consultations mapping cloud asset and RFID capabilities to client pain points.
• Executed digital campaigns across email and social media to capture high-intent B2B sales leads.
• Negotiated contracts to close enterprise accounts while cross-selling barcode scanner integrations.

Event Team Manager | Concept W UAE / Lebanon / Qatar (Project based) 11/2020 – 01/2025
• Managed end-to-end operations, A/V staging, and site logistics for 150+ large-scale corporate events and productions.
• Led cross-functional crews of 25+ members, optimizing on-site task allocation to boost team productivity by 18%.
• Implemented budget forecasting models for event portfolios up to $100K+, improving cost accuracy by 12%.
• Negotiated supplier and equipment rental contracts, slashing logistics and staging expenses by 14%.
• Established safety protocols to maintain zero venue incidents while driving a 35% repeat client business rate.

Product Specialist | Ring N Bring Lebanon (On-site) 05/2024 – 10/2024
• Directed technical deployment teams across hospitality groups, achieving 100% on-time delivery for all deployment projects.
• Produced portfolio health and budget forecasting reports for executive leadership.
• Conducted pre-sales walkthroughs for wireless hardware and SaaS platforms, increasing deal conversion by 15%.
• Managed key service agreements for luxury accounts, driving recurring contract renewals.

Operations Manager | Gozilla Lebanon(Hybrid) 09/2022 – 03/2024
• Supervised merchant support teams, delivering 98% SLA compliance by instituting real-time performance dashboards.
• Applied Agile methodologies and Scrum sprint planning to standardize onboarding SOPs, accelerating partner activation by 25%.
• Managed merchant lifecycles from lead sign-up to active order processing on the app platform.
• Resolved complex technical, POS, and delivery issues for high-volume restaurant owners.

Account Manager | Fidme France / Lebanon(Hybrid) 12/2021 – 09/2022
• Developed merchant retention campaigns across international markets, increasing partner LTV by 16%.
• Conducted QBRs with retail and F&B leadership to maintain account health and contract alignment.
• Cross-sold premium app placements and cashback features, achieving a 92% contract renewal rate.

Projects & Highlights:
• AI Workflows: Automated SOP creation using local AI agents, cutting onboarding cycles by 60%.
• Healthcare Expo: Managed venue operations for 50+ vendor stands with 100% SLA compliance.

Education:
• B.S. in Biology (Pre-Med), Minor in Business Management – Lebanese American University (LAU) (01/2020 – 01/2025)

Languages: English (Fluent), Arabic (Native), French (Intermediate)
Certifications: SSMC, Project Management Foundation, Google AI-Powered Performance Ads, Google Analytics
Skills: Operations Management, Lean Six Sigma (DMAIC), Project Lifecycle, Budget & P&L, SOP Development, Inventory Management, KPI Tracking, Full-Cycle B2B Sales, Contract Negotiation, Client Retention (LTV), HubSpot, Apollo.io, Local LLMs, POS/RFID`,
    resumeFile: {
      name: 'Richard_Najem_Resume.pdf',
      type: 'application/pdf',
      assetPath: 'assets/Richard_Najem_Resume.pdf',
    },
  };

  const fallbackStore = {};

  function api() {
    return globalThis.extApi || globalThis.chrome || globalThis.browser || null;
  }

  function get(keys) {
    const a = api();
    if (a && a.storage && a.storage.local && a.storage.local.get) {
      return a.storage.local.get(keys).catch(() => ({}));
    }
    return Promise.resolve(
      keys
        ? Object.fromEntries(keys.map((k) => [k, fallbackStore[k]]))
        : { ...fallbackStore }
    );
  }

  /*
   * Write failures are surfaced, never swallowed.
   *
   * `set()` used to end in `.catch(() => {})`, so a quota overflow (a resume
   * file plus three thousand answers and logs sits close to the 10 MB wall the
   * default `storage` permission allows), a serialisation problem or an
   * "extension context invalidated" after a reload lost the write with no trace
   * anywhere — the tab lookee fine, the answer was simply gone. The last few
   * failures are kept for inspection (Settings → Data / diagnostics) and the
   * console.
   */
  const writeFailures = [];

  /*
   * A page's failure list dies with the page. Content scripts and the popup are
   * torn down constantly, so the worker is told about every failed write and
   * keeps the merged list (see `storage-health` in background.js). Without that
   * hop the only record of a lost answer was the console of a tab that no longer
   * exists — the user was told nothing.
   */
  function reportWriteFailure(entry) {
    try {
      if (typeof document === 'undefined') return; // worker/Node: it records locally
      const a = api();
      if (!a || !a.runtime || typeof a.runtime.sendMessage !== 'function') return;
      const sent = a.runtime.sendMessage({ type: 'storage-write-failed', payload: entry });
      if (sent && typeof sent.catch === 'function') sent.catch(() => {});
    } catch (_) {
      /* no worker (desktop shim, detached content script) — the local list stands */
    }
  }

  function noteWriteFailure(err) {
    const message = err && err.message ? err.message : String(err || 'unknown storage error');
    const entry = { at: Date.now(), message };
    writeFailures.push(entry);
    while (writeFailures.length > 20) writeFailures.shift();
    try { console.warn('[JAF] storage write failed:', message); } catch (_) {}
    reportWriteFailure(entry);
  }

  function getStorageHealth() {
    return {
      failures: writeFailures.slice(),
      lastFailureAt: writeFailures.length ? writeFailures[writeFailures.length - 1].at : 0,
    };
  }

  function set(obj) {
    const a = api();
    if (a && a.storage && a.storage.local && a.storage.local.set) {
      return Promise.resolve(a.storage.local.set(obj)).then(
        () => true,
        (e) => { noteWriteFailure(e); return false; }
      );
    }
    Object.assign(fallbackStore, obj);
    return Promise.resolve(true);
  }

  /*
   * Serialise read-modify-write list mutations.
   *
   * Every "save one answer / one job / one lesson" is a read of the whole list
   * followed by a write of the whole list, which is not atomic. Answer captures
   * genuinely overlap: `change` and `focusout` both fire, the prefilled pass and
   * the AI pass save several answers in a burst, and a page unload now flushes
   * every waiting field at once. Two overlapping saves read the same list and
   * each wrote back its own copy, so the later one silently undid the earlier —
   * "it doesn't save my answers sometimes". Chaining the writers keeps every
   * entry. (appendRunStep has its own chain for the same reason.)
   */
  let mutationChain = Promise.resolve();

  function serialized(fn) {
    return function (...args) {
      const run = mutationChain.then(
        () => fn.apply(null, args),
        () => fn.apply(null, args)
      );
      mutationChain = run.then(() => undefined, () => undefined);
      return run;
    };
  }

  function deepMerge(base, override) {
    const out = { ...base };
    for (const k of Object.keys(override || {})) {
      const b = base[k];
      const o = override[k];
      if (b && typeof b === 'object' && !Array.isArray(b) && o && typeof o === 'object' && !Array.isArray(o)) {
        out[k] = deepMerge(b, o);
      } else {
        out[k] = o;
      }
    }
    return out;
  }

  /* ----------------------------- settings ----------------------------- */

  async function getSettings() {
    const r = await get(['settings']);
    return deepMerge(DEFAULT_SETTINGS, r.settings || {});
  }

  async function setSettings(settings) {
    await set({ settings });
  }

  async function getLLMConfig() {
    const s = await getSettings();
    return s.llm || DEFAULT_SETTINGS.llm;
  }

  /* ------------------------------ profile ----------------------------- */

  async function getProfile() {
    const r = await get(['profile']);
    const p = r.profile || {};
    return {
      ...emptyProfile(),
      ...p,
      basics: { ...(p.basics || {}) },
      experiences: p.experiences || [],
      educations: p.educations || [],
      resumeText: p.resumeText || '',
      // resumeMeta: { name, size, addedAt } — set when a resume file is uploaded
      resumeMeta: p.resumeMeta || null,
      // resumeFile: { name, type, base64, assetPath } — binary resume file for file upload inputs
      resumeFile: p.resumeFile || RICHARD_CV_DATA.resumeFile || null,
      // Saved CVs by job category (lib/jobcontext.js chooseProfile picks one)
      cvVariants: Array.isArray(p.cvVariants) ? p.cvVariants.filter(Boolean) : [],
    };
  }
  async function setProfile(profile) {
    await set({ profile });
  }

  /* --------------------------- application tracker --------------------------- */

  async function getTracker() {
    const r = await get(['tracker']);
    return Array.isArray(r.tracker) ? r.tracker : [];
  }

  const TRACKER_DEDUPE_MS = 10 * 60 * 1000;

  async function addTrackerEntry(entry) {
    const list = await getTracker();
    const url = String(entry.url || '').slice(0, 500);

    /*
     * One application, one row. Autofill and autopilot can both report the same
     * application within seconds (the fill path logs on fill, the agentic path
     * logs on submit), and a tracker that lists the same job twice is worse than
     * useless when you are working out which applications you already sent.
     */
    const dup = url
      ? list.find((e) => e.url === url && Date.now() - (e.savedAt || 0) < TRACKER_DEDUPE_MS)
      : null;
    if (dup) {
      dup.filled = Math.max(Number(dup.filled) || 0, Number(entry.filled) || 0);
      dup.aiAnswered = Math.max(Number(dup.aiAnswered) || 0, Number(entry.aiAnswered) || 0);
      if (entry.company && (!dup.company || entry.authoritative)) dup.company = String(entry.company).slice(0, 200);
      /*
       * The fill path logs an application the moment it fills a form, and the
       * only name it has is the page heading ("Apply for this role"). The submit
       * path knows the real posting, so when it says it is authoritative it wins
       * — otherwise the tracker shows the employer's form title, not the job.
       */
      if (entry.title && (entry.authoritative || !dup.title || dup.title === 'Untitled position')) {
        dup.title = String(entry.title).trim().slice(0, 300) || dup.title;
      }
      if (entry.notes) dup.notes = String(entry.notes).slice(0, 2000);
      /* The posting this application belongs to. An external apply's row is
       * keyed on the employer's URL, so without this there is no way to know
       * which posting was already applied to. */
      if (entry.jobUrl) dup.jobUrl = String(entry.jobUrl).slice(0, 800);
      dup.updatedAt = Date.now();
      await set({ tracker: list });
      return list;
    }

    list.unshift({
      id: 't' + Date.now().toString(36) + Math.floor(Math.random() * 1e6).toString(36),
      title: String(entry.title || '').trim() || 'Untitled position',
      company: String(entry.company || '').trim().slice(0, 200),
      url: String(entry.url || '').slice(0, 500),
      /* The posting (LinkedIn/Indeed URL) even when the form that was submitted
       * lives on the employer's site. Dedupe and "already applied" read this. */
      jobUrl: String(entry.jobUrl || '').slice(0, 800),
      host: String(entry.host || '').slice(0, 200),
      filled: Number(entry.filled) || 0,
      aiAnswered: Number(entry.aiAnswered) || 0,
      notes: String(entry.notes || '').slice(0, 2000),
      status: 'applied',
      savedAt: Date.now(),
      updatedAt: Date.now(),
    });
    while (list.length > TRACKER_CAP) list.pop();
    await set({ tracker: list });
    return list;
  }

  async function updateTrackerEntry(id, patch) {
    const list = await getTracker();
    const entry = list.find((e) => e.id === id);
    if (!entry) return list;
    if (patch.status && ['saved', 'applied', 'interview', 'offer', 'rejected'].includes(patch.status)) {
      entry.status = patch.status;
    }
    if (typeof patch.notes === 'string') entry.notes = patch.notes.slice(0, 2000);
    entry.updatedAt = Date.now();
    await set({ tracker: list });
    return list;
  }

  async function deleteTrackerEntry(id) {
    const list = (await getTracker()).filter((e) => e.id !== id);
    await set({ tracker: list });
    return list;
  }

  async function clearTracker() {
    await set({ tracker: [] });
  }

  /* ------------------------------ memory ------------------------------ */

  async function getMemory() {
    const r = await get(['memory']);
    return Array.isArray(r.memory) ? r.memory : [];
  }

  /*
   * One question, one answer.
   *
   * The memory used to key on (question + value), so the same question answered
   * two different ways over time became two rows — "Notice period?" listed twice
   * with "1 month" and "2 months", and the fill pipeline picked whichever sorted
   * first. A question now has exactly one row: a new value replaces the old one,
   * and the old value is kept in `previousValues` (the last five) for reference,
   * so nothing is lost and no stale answer can win.
   */
  /*
   * The row key: the question, numbered or not.
   *
   * "2. Notice period" and "Notice period" are one question, so they are one
   * row. Uses SchemaLib.questionKey when it is loaded (it is in every runtime
   * context and in the desktop console); the plain lower-cased label is the
   * fallback for a bare test that only loads this file.
   */
  function memoryKey(entry) {
    const raw = String((entry && (entry.labelKey || entry.label)) || '').toLowerCase().trim();
    if (!raw) return '';
    const S = globalThis.SchemaLib;
    return S && typeof S.questionKey === 'function' ? S.questionKey(raw) : raw;
  }

  /*
   * Junk is not an answer.
   *
   * Every writer of the answer memory goes through saveMemoryEntry, so one
   * check here covers the capture path, the manual Learn, the AI answer, the
   * widget's Answer, the desktop console and any future caller. The rule itself
   * is SchemaLib.junkAnswerReason (pure, tested in test/answer-quality.test.js).
   */
  function answerIsJunk(value) {
    const S = globalThis.SchemaLib;
    if (!S || typeof S.junkAnswerReason !== 'function') return false;
    return S.junkAnswerReason(value) !== '';
  }

  /* The question side of the same rule: a label of "asdfgh" or "test" can
   * never match a real field, so its row is junk too. */
  function labelIsJunk(entry) {
    const S = globalThis.SchemaLib;
    if (!S || typeof S.junkLabelReason !== 'function') return false;
    const label = entry && (entry.label || entry.labelKey);
    return S.junkLabelReason(label) !== '';
  }

  /* Merge one answer into the memory list in place. Returns false when the
   * entry is refused (no key, empty or junk value, junk question). */
  function applyMemoryEntry(list, entry) {
    const key = memoryKey(entry);
    const val = String(entry.value || '').trim();
    if (!key || !val) return false;
    if (answerIsJunk(val)) return false;
    if (labelIsJunk(entry)) return false;
    const existing = list.find((e) => memoryKey(e) === key);
    if (existing) {
      const old = String(existing.value || '').trim();
      if (old && old.toLowerCase() !== val.toLowerCase()) {
        const prev = Array.isArray(existing.previousValues) ? existing.previousValues.slice() : [];
        if (!prev.some((v) => String(v).toLowerCase() === old.toLowerCase())) prev.push(old);
        existing.previousValues = prev.slice(-5);
        existing.value = val;
        existing.replacedAt = Date.now();
      } else {
        existing.value = val;
      }
      existing.count = (existing.count || 0) + 1;
      existing.lastUsed = Date.now();
      if (entry.label) existing.label = entry.label;
      if (entry.source) existing.source = entry.source;
      /* Older builds could leave several rows for one key — collapse them. */
      for (let i = list.length - 1; i >= 0; i--) {
        if (list[i] === existing) continue;
        if (memoryKey(list[i]) !== key) continue;
        existing.count += Number(list[i].count) || 0;
        list.splice(i, 1);
      }
    } else {
      list.push({
        id: 'm' + Date.now().toString(36) + Math.floor(Math.random() * 1e6).toString(36),
        labelKey: key,
        label: entry.label || key,
        value: val,
        source: entry.source || 'captured',
        count: 1,
        previousValues: [],
        firstSeen: Date.now(),
        lastUsed: Date.now(),
      });
    }
    return true;
  }

  /*
   * Save several answers with ONE read and ONE write of the memory list.
   * "Learn my answers" used to call saveMemoryEntry once per field; each call
   * rewrote the whole list and fired a storage change, so a long form took
   * seconds and a failed write said "Learned N" while nothing was stored.
   */
  async function saveMemoryEntries(entries) {
    const list = await getMemory();
    let changed = false;
    for (const entry of entries || []) {
      if (entry && applyMemoryEntry(list, entry)) changed = true;
    }
    if (!changed) return list;
    list.sort((a, b) => (b.lastUsed || 0) - (a.lastUsed || 0));
    while (list.length > MEMORY_CAP) list.pop();
    const ok = await set({ memory: list });
    if (!ok) throw new Error('Could not save the answers — the browser refused the storage write');
    return list;
  }

  async function saveMemoryEntry(entry) {
    return saveMemoryEntries([entry]);
  }

  /*
   * Collapse answer-memory duplicates that earlier builds already stored.
   *
   * Duplicates come in two shapes: the exact same question answered twice (the
   * old (question + value) key), and the same question remembered under a
   * slightly different label. For each normalised question the row with the
   * strongest evidence (most saves, then most recently used) is kept, its count
   * summed, and the other values recorded in `previousValues`. Returns how many
   * rows were removed so the caller can say so.
   */
  async function pruneMemoryDuplicates() {
    const list = await getMemory();
    const kept = [];
    const byKey = new Map();
    let removed = 0;

    for (const entry of list) {
      const key = memoryKey(entry);
      if (!key) { kept.push(entry); continue; }
      const seen = byKey.get(key);
      if (!seen) {
        byKey.set(key, entry);
        kept.push(entry);
        continue;
      }
      const seenStrength = [Number(seen.count) || 0, Number(seen.lastUsed) || 0];
      const thisStrength = [Number(entry.count) || 0, Number(entry.lastUsed) || 0];
      const thisWins = thisStrength[0] > seenStrength[0]
        || (thisStrength[0] === seenStrength[0] && thisStrength[1] > seenStrength[1]);
      const winner = thisWins ? entry : seen;
      const loser = thisWins ? seen : entry;
      const history = []
        .concat(Array.isArray(winner.previousValues) ? winner.previousValues : [])
        .concat([loser.value])
        .concat(Array.isArray(loser.previousValues) ? loser.previousValues : [])
        .filter((v) => v && String(v).trim());
      winner.previousValues = Array.from(new Set(history.map(String))).slice(-5);
      winner.count = (Number(winner.count) || 0) + (Number(loser.count) || 0);
      winner.lastUsed = Math.max(Number(winner.lastUsed) || 0, Number(loser.lastUsed) || 0);
      winner.firstSeen = Math.min(Number(winner.firstSeen) || Date.now(), Number(loser.firstSeen) || Date.now());
      if (thisWins) {
        const at = kept.indexOf(seen);
        if (at >= 0) kept[at] = entry;
        byKey.set(key, entry);
      }
      removed++;
    }

    if (removed) {
      kept.sort((a, b) => (b.lastUsed || 0) - (a.lastUsed || 0));
      await set({ memory: kept });
    }
    return { removed, kept: kept.length };
  }

  /*
   * Drop answers an older build stored that are not answers at all
   * ("diididi", "asdf", "test"). Runs at start-up with the duplicate merge, so
   * the user's memory is cleaned without them doing anything, and Settings →
   * Memory has a "Remove junk" button that calls it on demand.
   */
  async function pruneJunkAnswers() {
    const list = await getMemory();
    const kept = list.filter((e) => !answerIsJunk(e.value) && !labelIsJunk(e));
    const removed = list.length - kept.length;
    if (removed) await set({ memory: kept });
    return { removed, kept: kept.length };
  }

  async function updateMemoryEntry(id, patch) {
    const list = await getMemory();
    const entry = list.find((e) => e.id === id);
    if (!entry) return list;
    Object.assign(entry, patch, { lastUsed: Date.now() });
    await set({ memory: list });
    return list;
  }

  async function deleteMemoryEntry(id) {
    const list = await getMemory();
    const next = list.filter((e) => e.id !== id);
    await set({ memory: next });
    return next;
  }

  async function clearMemory() {
    await set({ memory: [] });
  }

  /* ------------------------------ fill logs ------------------------------ */
  /*
   * Stores the last N fill-pipeline log lines so the Settings → Logs tab
   * can show them without the user needing DevTools. Entries: {ts, level, msg}.
   * Levels: 'info' | 'ok' | 'skip' | 'error'
   */
  const LOG_CAP = 300;

  async function getJafLogs() {
    const r = await get(['jafLogs']);
    return Array.isArray(r.jafLogs) ? r.jafLogs : [];
  }

  async function appendJafLog(entry) {
    const list = await getJafLogs();
    list.push({ ts: Date.now(), level: entry.level || 'info', msg: String(entry.msg || '') });
    while (list.length > LOG_CAP) list.shift();
    await set({ jafLogs: list });
  }

  async function clearJafLogs() {
    await set({ jafLogs: [] });
  }

  /* ------------------------------- errors ------------------------------- */
  /*
   * Structured failures, separate from the noisy jafLogs ring buffer. Every
   * autopilot stage (find-apply, click, fill, step, submit, vision, llm) files
   * one entry so the Errors tab can group "what keeps breaking" by site.
   * `resolved` flips to true when a later lesson fixes the same signature.
   */
  const ERROR_CAP = 500;

  function errorSignature(host, stage, message) {
    return `${String(host || '').toLowerCase()}|${String(stage || '')}|${String(message || '').slice(0, 120)}`;
  }

  async function getErrors() {
    const r = await get(['errors']);
    return Array.isArray(r.errors) ? r.errors : [];
  }

  async function recordError(entry) {
    const e = entry || {};
    const list = await getErrors();
    const host = String(e.host || '').slice(0, 200);
    const stage = String(e.stage || 'unknown').slice(0, 60);
    const message = String(e.message || '').slice(0, 500);
    const sig = errorSignature(host, stage, message);
    const existing = list.find((x) => x.sig === sig);
    if (existing) {
      existing.count = (existing.count || 1) + 1;
      existing.lastSeen = Date.now();
      if (e.detail) existing.detail = String(e.detail).slice(0, 3000);
    } else {
      list.push({
        id: 'e' + Date.now().toString(36) + Math.floor(Math.random() * 1e6).toString(36),
        sig,
        ts: Number(e.ts) || Date.now(),
        lastSeen: Date.now(),
        count: 1,
        level: ['error', 'warn', 'info'].includes(e.level) ? e.level : 'error',
        stage,
        host,
        url: String(e.url || '').slice(0, 500),
        message,
        detail: String(e.detail || '').slice(0, 3000),
        lessonId: e.lessonId || null,
        resolved: false,
      });
    }
    while (list.length > ERROR_CAP) list.shift();
    await set({ errors: list });
    return list;
  }

  async function resolveErrors(host, stage) {
    const list = await getErrors();
    let n = 0;
    for (const e of list) {
      if (e.resolved) continue;
      if (host && e.host !== host) continue;
      if (stage && e.stage !== stage) continue;
      e.resolved = true;
      n++;
    }
    if (n) await set({ errors: list });
    return n;
  }

  async function clearErrors() {
    await set({ errors: [] });
  }

  /* ------------------------------- lessons ------------------------------- */
  /*
   * A lesson is one small, evidence-backed fact learned on one host:
   *   { kind:'selector', key:'apply', value:'button#apply-now' }
   *   { kind:'answer',   key:'notice period', value:'1 month' }
   *   { kind:'flow',     key:'multiStep', value:'3' }
   *   { kind:'error',    key:'no-progress', value:'#next-button inert' }
   * Heuristic lessons come from autopilot outcomes; LLM lessons come from the
   * reflection pass. `confidence` rises on success and decays on failure so a
   * wrong lesson ages out instead of poisoning every future run.
   */
  const LESSON_CAP = 600;
  const LESSON_KINDS = ['selector', 'answer', 'flow', 'error'];

  function lessonKey(host, kind, key) {
    return `${String(host || '').toLowerCase()}|${String(kind || '')}|${String(key || '').toLowerCase().trim()}`;
  }

  function clampConfidence(v) {
    const n = typeof v === 'number' && Number.isFinite(v) ? v : 0.5;
    return Math.max(0.05, Math.min(0.98, n));
  }

  async function getLessons() {
    const r = await get(['lessons']);
    return Array.isArray(r.lessons) ? r.lessons : [];
  }

  async function saveLesson(lesson) {
    const l = lesson || {};
    const host = String(l.host || '').toLowerCase().slice(0, 200);
    const kind = LESSON_KINDS.includes(l.kind) ? l.kind : 'selector';
    const key = String(l.key || '').trim().slice(0, 200);
    const value = String(l.value == null ? '' : l.value).slice(0, 500);
    if (!host || !key || !value) return getLessons();

    const list = await getLessons();
    const id = lessonKey(host, kind, key);
    const existing = list.find((x) => x.key === id);
    if (existing) {
      /* A *rejected* different value must not erase the value we know worked:
       * that is the whole point of learning from mistakes. Only an accepted
       * (successful) new value replaces the stored one. */
      if (existing.value !== value) {
        if (l.failure && !l.success) {
          const rejected = Array.isArray(existing.rejectedValues) ? existing.rejectedValues : [];
          if (!rejected.includes(value)) rejected.push(value);
          existing.rejectedValues = rejected.slice(-5);
        } else {
          existing.previousValue = existing.value;
          existing.value = value;
          existing.confidence = Math.max(0.3, (existing.confidence || 0.5) * 0.8);
          existing.flips = (existing.flips || 0) + 1;
        }
      }
      existing.successes = (existing.successes || 0) + Number(l.success ? 1 : 0);
      existing.failures = (existing.failures || 0) + Number(l.failure ? 1 : 0);
      if (l.success) existing.confidence = clampConfidence((existing.confidence || 0.5) + 0.15);
      if (l.failure) existing.confidence = clampConfidence((existing.confidence || 0.5) - 0.2);
      existing.lastSeen = Date.now();
      if (l.explanation) existing.explanation = String(l.explanation).slice(0, 1000);
      if (l.source) existing.source = l.source;
    } else {
      // A first successful observation is evidence, so it starts above the
      // 0.5 apply-threshold; an unproven or failed one starts at or below it.
      const base = typeof l.confidence === 'number' ? l.confidence : 0.5;
      list.push({
        id: 'l' + Date.now().toString(36) + Math.floor(Math.random() * 1e6).toString(36),
        key: id,
        host,
        kind,
        name: key,
        value,
        source: l.source === 'llm' ? 'llm' : 'heuristic',
        confidence: clampConfidence(base + (l.success ? 0.15 : 0) - (l.failure ? 0.2 : 0)),
        successes: Number(l.success ? 1 : 0),
        failures: Number(l.failure ? 1 : 0),
        flips: 0,
        rejectedValues: [],
        explanation: l.explanation ? String(l.explanation).slice(0, 1000) : '',
        createdAt: Date.now(),
        lastSeen: Date.now(),
      });
    }
    list.sort((a, b) => (b.lastSeen || 0) - (a.lastSeen || 0));
    while (list.length > LESSON_CAP) list.pop();
    await set({ lessons: list });
    return list;
  }

  async function updateLesson(id, patch) {
    const list = await getLessons();
    const entry = list.find((x) => x.id === id || x.key === id);
    if (!entry) return list;
    Object.assign(entry, patch || {}, { lastSeen: Date.now() });
    await set({ lessons: list });
    return list;
  }

  async function deleteLesson(id) {
    const list = (await getLessons()).filter((x) => x.id !== id && x.key !== id);
    await set({ lessons: list });
    return list;
  }

  async function clearLessons() {
    await set({ lessons: [] });
    return [];
  }

  /* -------------------------------- jobs -------------------------------- */
  /*
   * Job postings harvested from tabs (the "read all tabs" pass). One record
   * per URL; re-visiting a posting updates it instead of duplicating.
   */
  const JOB_CAP = 2000;

  async function getJobs() {
    const r = await get(['jobs']);
    return Array.isArray(r.jobs) ? r.jobs : [];
  }

  /*
   * One identity per posting. LinkedIn carries tracking params per click
   * (?companyName=, ?trackingId=, ?eBP=), so the same posting saved twice had
   * two rows — and "open the saved pages I don't have open" opened it twice.
   * A results page is not a posting at all and must never be stored: reopening
   * it later produces a mystery tab stuck on "No results found".
   */
  function jobUrlKeyFor(url) {
    const JB = globalThis.JobBoards;
    if (JB && typeof JB.jobUrlKey === 'function') return JB.jobUrlKey(url);
    return String(url || '').split('#')[0].replace(/\/+$/, '').toLowerCase();
  }

  function isResultsPage(url) {
    const JB = globalThis.JobBoards;
    return !!(JB && typeof JB.isSearchResults === 'function' && JB.isSearchResults(url));
  }

  /*
   * A stored job row carries the posting AND the verdict on it: the CV score,
   * the reason, the description the score was based on, and the user's own
   * decision. Registration saves every posting a results page held — matched or
   * not — so nothing is silently dropped, and the user can come back later and
   * mark a posting "apply" / "not for me" instead of deciding at scan time.
   */
  const JOB_DECISIONS = ['prefer', 'reject', ''];

  function jobScoreFields(j) {
    const out = {};
    if (j.description) out.description = String(j.description).slice(0, 4000);
    if (j.score != null && Number.isFinite(Number(j.score))) out.score = Math.max(0, Math.min(100, Math.round(Number(j.score))));
    if (j.reason) out.reason = String(j.reason).slice(0, 600);
    if (j.family) out.family = String(j.family).slice(0, 60);
    if (j.easyApply != null) out.easyApply = !!j.easyApply;
    return out;
  }

  async function saveJob(job) {
    const j = job || {};
    /* Storing a search URL as a job is what made a later run open a random
     * "No results found" tab: refuse it at the door. */
    if (isResultsPage(j.url)) return getJobs();
    const JB = globalThis.JobBoards;
    const canonical = JB && typeof JB.canonicalJobUrl === 'function' ? JB.canonicalJobUrl(j.url) : String(j.url || '');
    const url = String(canonical || '').slice(0, 800);
    const list = await getJobs();
    const key = jobUrlKeyFor(url);
    const existing = url ? list.find((x) => jobUrlKeyFor(x.url) === key) : null;
    if (existing) {
      /* A later reading of the posting must not un-send an application, and a
       * re-scan must not overwrite the user's own decision on it. */
      const incoming = String(j.status || '').toLowerCase();
      const status = existing.status === 'applied' && incoming && incoming !== 'applied'
        ? 'applied'
        : (incoming || existing.status);
      Object.assign(existing, jobScoreFields(j), {
        title: j.title || existing.title,
        company: j.company || existing.company,
        location: j.location || existing.location,
        board: j.board || existing.board,
        status,
        updatedAt: Date.now(),
      });
      await set({ jobs: list });
      return list;
    }
    list.unshift(Object.assign({
      id: 'j' + Date.now().toString(36) + Math.floor(Math.random() * 1e6).toString(36),
      url,
      title: String(j.title || 'Untitled role').slice(0, 300),
      company: String(j.company || '').slice(0, 200),
      location: String(j.location || '').slice(0, 200),
      board: String(j.board || 'generic').slice(0, 60),
      host: String(j.host || '').slice(0, 200),
      status: String(j.status || 'found'),
      /* "This is one I want" / "not for me" — set later from the popup. */
      decision: '',
      capturedAt: Date.now(),
      updatedAt: Date.now(),
    }, jobScoreFields(j)));
    while (list.length > JOB_CAP) list.pop();
    await set({ jobs: list });
    return list;
  }

  async function updateJob(id, patch) {
    const list = await getJobs();
    const entry = list.find((x) => x.id === id);
    if (!entry) return list;
    Object.assign(entry, patch || {}, { updatedAt: Date.now() });
    await set({ jobs: list });
    return list;
  }

  async function deleteJob(id) {
    const list = (await getJobs()).filter((x) => x.id !== id);
    await set({ jobs: list });
    return list;
  }

  /*
   * A word-only CV copy for ONE posting (Settings → Resume → Tailor CV words).
   *
   * Stored on the job row, not on the CV: the master CV and its file are never
   * changed by tailoring, so the next application to another job still sends
   * the CV the user designed. An empty text removes the copy.
   */
  async function setJobResume(id, text) {
    const list = await getJobs();
    const entry = list.find((x) => x.id === id);
    if (!entry) return list;
    const clean = String(text || '').trim().slice(0, 30000);
    if (clean) {
      entry.resumeText = clean;
      entry.resumeEditedAt = Date.now();
    } else {
      delete entry.resumeText;
      entry.resumeEditedAt = null;
    }
    entry.updatedAt = Date.now();
    await set({ jobs: list });
    return list;
  }

  /* The stored posting for a URL, so a page can find its own tailored words. */
  async function jobForUrl(url) {
    const key = jobUrlKeyFor(url);
    if (!key) return null;
    const list = await getJobs();
    return list.find((x) => jobUrlKeyFor(x.url) === key) || null;
  }

  /*
   * Mark a registered posting as one to apply to ('prefer'), one to leave
   * alone ('reject'), or neither (''). This is the user's call and it outranks
   * the matcher: the driver applies to what they picked even when the score is
   * low, and never re-applies to what they ruled out.
   */
  async function setJobDecision(id, decision) {
    const d = JOB_DECISIONS.includes(decision) ? decision : '';
    const list = await getJobs();
    const entry = list.find((x) => x.id === id);
    if (!entry) return list;
    entry.decision = d;
    entry.decidedAt = d ? Date.now() : null;
    entry.updatedAt = Date.now();
    await set({ jobs: list });
    return list;
  }

  /*
   * Remove stored rows that are not postings (old results pages saved by an
   * earlier build), and collapse duplicates that differ only by tracking
   * params. Read-only callers see the cleaned list; nothing else is touched.
   * Returns { removed, merged } so the caller can say what it did.
   */
  async function pruneSavedJobs() {
    const list = await getJobs();
    const keep = [];
    const byKey = new Map();
    let removed = 0;
    let merged = 0;

    for (const job of list) {
      const url = String((job && job.url) || '');
      if (!url || isResultsPage(url)) { removed++; continue; }
      const key = jobUrlKeyFor(url);
      const seen = byKey.get(key);
      if (seen) {
        /* Keep the row with the most information, newest wins on ties. */
        const richer = (job.title && !seen.title) || (job.company && !seen.company);
        if (richer) Object.assign(seen, job, { id: seen.id });
        merged++;
        continue;
      }
      byKey.set(key, job);
      keep.push(job);
    }

    if (removed || merged) await set({ jobs: keep });
    return { removed, merged };
  }

  async function clearJobs() {
    await set({ jobs: [] });
    return [];
  }

  /* ------------------------------ tab runs ------------------------------ */
  /* One entry per autopilot attempt against a tab — the run history the popup
   * and the desktop app both display. */
  const TABRUN_CAP = 500;

  /*
   * The step breadcrumbs of a run, newest last.
   *
   * These used to live only in the worker's session memory, so the popup could
   * show progress while it was open and nothing at all once it was reopened —
   * "what did it actually do?" was unanswerable. They are storage-backed now,
   * capped, and shared by every surface (popup Progress tab, console, logs).
   */
  const RUN_STEPS_CAP = 400;

  /*
   * Writes are serialised through one chain.
   *
   * A step's read-modify-write is not atomic, and steps genuinely arrive in
   * bursts (the AI outcome and "Filled N fields" are pushed within the same
   * millisecond). Two overlapping appends read the same list and the later write
   * won: the AI outcome line vanished from the Progress tab even though the step
   * happened. Chaining keeps every append.
   */
  let runStepChain = Promise.resolve();

  function appendRunStep(step) {
    const entry = Object.assign({ at: Date.now() }, step || {});
    runStepChain = runStepChain
      .catch(() => null)
      .then(async () => {
        const r = await get(['runSteps']);
        const list = Array.isArray(r.runSteps) ? r.runSteps : [];
        list.push(entry);
        const capped = list.slice(-RUN_STEPS_CAP);
        await set({ runSteps: capped });
        return capped;
      });
    return runStepChain;
  }

  async function getRunSteps() {
    const r = await get(['runSteps']);
    return Array.isArray(r.runSteps) ? r.runSteps : [];
  }

  async function clearRunSteps() {
    await set({ runSteps: [] });
  }

  async function getTabRuns() {
    const r = await get(['tabRuns']);
    return Array.isArray(r.tabRuns) ? r.tabRuns : [];
  }

  /* Two reports of the same run (the background worker driving the tab, then
   * the page's own autopilot-finished) land within a second or two. Anything
   * inside this window for the same tab/url is the same run, not a new one. */
  const TABRUN_MERGE_WINDOW_MS = 20000;

  function sameRun(a, b) {
    if (!a || !b) return false;
    if (a.tabId != null && b.tabId != null && a.tabId === b.tabId) return true;
    return !!a.url && !!b.url && a.url === b.url;
  }

  /*
   * Merge a second report of one run into the row that already exists.
   *
   * The point is that the failure reason must survive: a queue-driven run used
   * to write two history rows for one tab — one from the worker, one from the
   * page — and the second (which does not carry `error`) could make a row that
   * failed look fine. Here an empty field never erases a known one, counts take
   * the larger value, and a failure always wins over a success.
   */
  function mergeTabRun(prev, next) {
    const merged = Object.assign({}, prev);
    for (const [k, v] of Object.entries(next || {})) {
      if (v === '' || v == null) continue; // never let an empty field erase a known value
      merged[k] = v;
    }
    merged.id = prev.id;
    merged.ts = prev.ts; // the row keeps the time the run actually started
    merged.filled = Math.max(Number(prev.filled) || 0, Number(next.filled) || 0);
    merged.aiAnswered = Math.max(Number(prev.aiAnswered) || 0, Number(next.aiAnswered) || 0);
    if ((prev.steps || []).length > ((merged.steps || []).length)) merged.steps = prev.steps;
    if (prev.ok === false || next.ok === false) {
      merged.ok = false;
      merged.error = next.error || prev.error || merged.error || '';
      merged.stopReason = next.stopReason || prev.stopReason || merged.stopReason || '';
    }
    merged.reports = (prev.reports || 1) + 1;
    return merged;
  }

  async function appendTabRun(run) {
    const list = await getTabRuns();
    const r = Object.assign({ id: 'r' + Date.now().toString(36) + Math.floor(Math.random() * 1e6).toString(36), ts: Date.now() }, run || {});
    /* Which model answered, and from which build: a bad apply must be
     * reproducible after the settings or the extension have moved on. The
     * snapshot is taken once, when the run row is first written. */
    if (!r.llm) {
      try {
        const settings = await getSettings();
        const llm = settings.llm || {};
        r.llm = {
          enabled: !!llm.enabled,
          provider: String(llm.provider || ''),
          model: String(llm.model || ''),
          visionModel: String(llm.visionModel || ''),
          preset: String(llm.preset || ''),
          temperature: Number(llm.temperature) || 0,
          maxTokens: Number(llm.maxTokens) || 0,
        };
      } catch (_) { /* a run record without the snapshot is still a record */ }
    }
    if (!r.build) {
      try {
        const a = api();
        if (a && a.runtime && typeof a.runtime.getManifest === 'function') {
          r.build = String(a.runtime.getManifest().version || '');
        }
      } catch (_) { /* not available in a page/desktop shim */ }
    }
    const head = list[0];
    if (head && sameRun(head, r) && Date.now() - (Number(head.ts) || 0) < TABRUN_MERGE_WINDOW_MS) {
      list[0] = mergeTabRun(head, r);
    } else {
      list.unshift(r);
    }
    while (list.length > TABRUN_CAP) list.pop();
    await set({ tabRuns: list });
    return list;
  }

  async function clearTabRuns() {
    await set({ tabRuns: [] });
    return [];
  }

  /* Whole-store snapshot / restore — used by the desktop bridge and the
   * Data tab export so the browser and the Electron console stay in sync. */
  const SNAPSHOT_KEYS = ['settings', 'profile', 'memory', 'tracker', 'jobs', 'lessons', 'errors', 'tabRuns'];

  /*
   * Run steps ride along with every bundle so the desktop console can show what
   * the browser is doing *while* it does it. They are export-only: importing a
   * bundle must not overwrite the steps of the run happening right now, so
   * runSteps stays out of SNAPSHOT_KEYS (the import whitelist).
   */
  const EXPORT_ONLY_KEYS = ['runSteps'];

  async function exportAll() {
    const r = await get(SNAPSHOT_KEYS.concat(EXPORT_ONLY_KEYS));
    const data = Object.assign({}, r);
    // Settings and profile are always resolved (defaults merged) so a bundle
    // is complete even on a fresh install — importing it must never silently
    // blank the other side's configuration.
    data.settings = await getSettings();
    data.profile = await getProfile();
    return { exportedAt: Date.now(), version: 1, data };
  }

  async function importAll(bundle) {
    const data = (bundle && bundle.data) || bundle || {};
    const patch = {};
    for (const k of SNAPSHOT_KEYS) if (data[k] !== undefined) patch[k] = data[k];
    if (Object.keys(patch).length) await set(patch);
    /* Re-resolve settings/profile so a partial bundle (an older build, or one
     * written by hand) can never leave a half-populated config behind — both
     * apps read these two keys as "the whole truth". */
    if (patch.settings) await set({ settings: await getSettings() });
    if (patch.profile) await set({ profile: await getProfile() });
    return Object.keys(patch);
  }

  globalThis.StorageLib = {
    DEFAULT_SETTINGS,
    get,
    set,
    getSettings,
    setSettings,
    getLLMConfig,
    emptyProfile,
    getProfile,
    setProfile,
    getTracker,
    addTrackerEntry,
    updateTrackerEntry,
    deleteTrackerEntry,
    clearTracker,
    getMemory,
    saveMemoryEntry,
    saveMemoryEntries,
    pruneMemoryDuplicates,
    pruneJunkAnswers,
    updateMemoryEntry,
    deleteMemoryEntry,
    clearMemory,
    getJafLogs,
    appendJafLog,
    clearJafLogs,
    getErrors,
    recordError,
    resolveErrors,
    clearErrors,
    errorSignature,
    getLessons,
    saveLesson,
    updateLesson,
    deleteLesson,
    clearLessons,
    lessonKey,
    LESSON_KINDS,
    getJobs,
    saveJob,
    updateJob,
    deleteJob,
    setJobDecision,
    setJobResume,
    jobForUrl,
    pruneSavedJobs,
    clearJobs,
    getTabRuns,
    appendRunStep,
    getRunSteps,
    clearRunSteps,
    appendTabRun,
    clearTabRuns,
    exportAll,
    importAll,
    SNAPSHOT_KEYS,
    getStorageHealth,
    RICHARD_CV_DATA,
  };

  /*
   * Every store that is written as "read the list, change it, write the list"
   * goes through the chain above. Kept as a list of exported names so a new
   * mutator is protected by adding one name here — the alternative (wrapping
   * each body) is what let appendRunStep be the only protected one.
   */
  const SERIALIZED_WRITERS = [
    'setSettings', 'setProfile', 'importAll',
    'saveMemoryEntry', 'saveMemoryEntries', 'pruneMemoryDuplicates', 'pruneJunkAnswers', 'updateMemoryEntry', 'deleteMemoryEntry', 'clearMemory',
    'addTrackerEntry', 'updateTrackerEntry', 'deleteTrackerEntry', 'clearTracker',
    'appendJafLog', 'clearJafLogs',
    'recordError', 'resolveErrors', 'clearErrors',
    'saveLesson', 'updateLesson', 'deleteLesson', 'clearLessons',
    'saveJob', 'updateJob', 'deleteJob', 'setJobDecision', 'pruneSavedJobs', 'clearJobs',
    'appendTabRun', 'clearTabRuns',
  ];

  for (const name of SERIALIZED_WRITERS) {
    if (typeof globalThis.StorageLib[name] === 'function') {
      globalThis.StorageLib[name] = serialized(globalThis.StorageLib[name]);
    }
  }
})();
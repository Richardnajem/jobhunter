/*
 * Learning engine — turns "the autopilot failed here" into something that makes
 * the *next* run better. Two complementary mechanisms:
 *
 *  1. Heuristic (deterministic, always on): every apply/next/submit attempt is
 *     filed as a success or failure against a (host, role, selector) triple.
 *     Selectors that worked get promoted to the front of the try-order, ones
 *     that failed get demoted. Answers that were accepted are remembered per
 *     site, answers that were rejected lose confidence.
 *
 *  2. LLM reflection (opt-in): when a step stalls, a compact outline of the
 *     page plus what we tried is sent to the local model (Hermes by default),
 *     which returns a JSON list of lessons. Those are stored with
 *     source:'llm' and lower initial confidence, so a hallucinated selector is
 *     quickly out-voted by real evidence.
 *
 * Everything persistent goes through StorageLib (lessons/errors stores), and
 * the module is DOM-free so it unit-tests in plain Node.
 * Exposes globalThis.LearningLib.
 */
(function () {
  'use strict';

  const ROLES = ['apply', 'next', 'submit'];
  /*
   * Every stage a caller may file against. 'preflight' and 'queue' are
   * refusals (block list, allow list, autopilot off, tab not recognised,
   * injection failed) — the *reason to run* failures.
   *
   * They were missing from this list, and recordFailure() silently rewrites an
   * unknown stage to 'unknown', so every refusal in the Errors tab read as
   * "unknown" no matter how precise the message was.
   */
  const STAGES = ['preflight', 'queue', 'find-apply', 'click-apply', 'open-form', 'fill', 'answer', 'step', 'submit', 'vision', 'llm', 'capture'];

  /*
   * Which error stage(s) a successful control click proves fixed. Errors are
   * filed by *pipeline stage* ('find-apply', 'step'), while selectors are
   * remembered by *role* ('apply', 'next'). Without this mapping a working
   * fix would never clear the error it answers, and the Errors tab would keep
   * showing problems that are already solved.
   */
  const ROLE_STAGES = {
    apply: ['find-apply', 'click-apply', 'open-form'],
    next: ['step'],
    submit: ['submit'],
  };

  function store() { return globalThis.StorageLib || null; }

  function settingsSection(settings) {
    return (settings && settings.learning) || { enabled: true, applyLessons: true, reflectWithLLM: true, minConfidence: 0.5, maxLessons: 600 };
  }

  function hostOf(url) {
    try { return new URL(String(url || '')).hostname.toLowerCase(); } catch (_) { return ''; }
  }

  /* --------------------------- errors (structured) --------------------------- */

  async function recordFailure(payload) {
    const p = payload || {};
    const S = store();
    if (!S || !S.recordError) return null;
    const entry = {
      level: p.level || 'error',
      stage: STAGES.includes(p.stage) ? p.stage : 'unknown',
      host: p.host || hostOf(p.url),
      url: p.url || '',
      message: p.message || 'Unknown failure',
      detail: p.detail || '',
      lessonId: p.lessonId || null,
    };
    const list = await S.recordError(entry);
    return list;
  }

  async function resolveStage(host, stage) {
    const S = store();
    if (!S || !S.resolveErrors) return 0;
    return S.resolveErrors(host, stage);
  }

  /* --------------------------- heuristic lessons --------------------------- */

  /*
   * A selector that repeatedly works on a host is worth trying before the
   * generic list; one that repeatedly fails should sink. Score blends
   * confidence with evidence volume so a 1-for-1 selector doesn't outrank a
   * 20-for-1 selector.
   */
  function selectorScore(lesson) {
    if (!lesson) return 0;
    const conf = typeof lesson.confidence === 'number' ? lesson.confidence : 0.5;
    const wins = lesson.successes || 0;
    const losses = lesson.failures || 0;
    const volume = Math.min(1, (wins + losses) / 5);
    return conf * (0.6 + 0.4 * volume) - losses * 0.05;
  }

  async function lessonsFor(host, kind) {
    const S = store();
    if (!S || !S.getLessons) return [];
    const all = await S.getLessons();
    return all.filter((l) => l.host === String(host || '').toLowerCase() && (!kind || l.kind === kind));
  }

  /*
   * Reorder the board's built-in selectors so learned ones come first.
   * Returns { selectors, learned: [...] } — the caller logs which learned
   * selectors were used so the user can see the learning working.
   */
  async function orderSelectors(host, role, base, opts) {
    const list = Array.isArray(base) ? base.slice() : [];
    const o = opts || {};
    const S = store();
    if (!S || !S.getLessons) return { selectors: list, learned: [] };
    const lessons = (await lessonsFor(host, 'selector'))
      .filter((l) => String(l.name || '').toLowerCase() === role)
      .filter((l) => typeof l.confidence !== 'number' || l.confidence >= (o.minConfidence == null ? 0.5 : o.minConfidence))
      .sort((a, b) => selectorScore(b) - selectorScore(a));

    const learned = lessons.map((l) => l.value).filter(Boolean);
    const seen = new Set();
    const merged = [];
    for (const sel of learned.concat(list)) {
      if (!sel || seen.has(sel)) continue;
      seen.add(sel);
      merged.push(sel);
    }
    return { selectors: merged, learned };
  }

  async function recordSelector(host, role, selector, outcome) {
    const S = store();
    if (!S || !S.saveLesson || !selector) return null;
    const o = outcome || {};
    const list = await S.saveLesson({
      host,
      kind: 'selector',
      key: role,
      value: selector,
      source: o.source || 'heuristic',
      success: !!o.success,
      failure: !!o.failure,
      confidence: typeof o.confidence === 'number' ? o.confidence : undefined,
      explanation: o.explanation || '',
    });
    if (o.success) {
      const stages = o.stage ? [o.stage] : (ROLE_STAGES[role] || []);
      for (const stage of stages) await resolveStage(host, stage);
    }
    return list;
  }

  /* ---------------------------- answer lessons ---------------------------- */

  /* Remember which answer value a site accepted for a question, so the next
   * visit prefills it (complements the global Q&A memory, which is hostless). */
  async function recordAnswer(host, label, value, outcome) {
    const S = store();
    if (!S || !S.saveLesson || !label || !value) return null;
    const o = outcome || {};
    // Callers usually say { success: false } for a rejected answer; treat that
    // as a failure so the storage layer knows not to overwrite a good value.
    const failure = o.failure != null ? !!o.failure : o.success === false;
    return S.saveLesson({
      host,
      kind: 'answer',
      key: String(label).toLowerCase().trim(),
      value,
      source: o.source || 'heuristic',
      success: o.success !== false,
      failure,
      confidence: typeof o.confidence === 'number' ? o.confidence : (o.success === false ? 0.3 : 0.7),
      explanation: o.explanation || '',
    });
  }

  /* Per-host answer lookup, best (most recently confirmed) first. */
  async function answerFor(host, label) {
    const key = String(label || '').toLowerCase().trim();
    if (!key) return null;
    const lessons = (await lessonsFor(host, 'answer'))
      .filter((l) => l.name === key)
      .sort((a, b) => (b.confidence || 0) - (a.confidence || 0) || (b.lastSeen || 0) - (a.lastSeen || 0));
    return lessons[0] || null;
  }

  /* ------------------------------ flow lessons ------------------------------ */

  /* Multi-step forms: remember how many steps a board takes and where it
   * stalled last time, so the next run can warn/prepare (and so repeated
   * stalls become a visible pattern rather than a mystery). */
  async function recordFlow(host, info) {
    const S = store();
    if (!S || !S.saveLesson) return null;
    const i = info || {};
    return S.saveLesson({
      host,
      kind: 'flow',
      key: i.key || 'steps',
      value: String(i.value == null ? '' : i.value),
      source: i.source || 'heuristic',
      success: i.success !== false,
      failure: !!i.failure,
      confidence: typeof i.confidence === 'number' ? i.confidence : 0.6,
      explanation: i.explanation || '',
    });
  }

  /* ------------------------------- reflection ------------------------------- */

  /* Deterministic lessons we can derive without a model. Keeps the app useful
   * with no LLM running (a stated requirement: local AI is optional). */
  function heuristicLessons(failure) {
    const f = failure || {};
    const host = f.host || hostOf(f.url);
    const out = [];
    const tried = Array.isArray(f.triedSelectors) ? f.triedSelectors.filter(Boolean) : [];

    if (f.stage === 'find-apply' || f.stage === 'click-apply') {
      out.push({
        host,
        kind: 'error',
        key: 'find-apply',
        value: String(f.message || 'Apply control not found').slice(0, 200),
        confidence: 0.5,
        explanation: tried.length
          ? `Tried ${tried.length} selector(s); none matched. The page may render Apply in a shadow root or after a delayed load.`
          : 'No Apply control matched the built-in selectors or visible text.',
      });
    }

    if (f.stage === 'step' && f.inertSelector) {
      out.push({
        host,
        kind: 'selector',
        key: 'next',
        value: String(f.inertSelector),
        failure: true,
        confidence: 0.25,
        explanation: 'Matched a Next/Continue control but clicking produced no visible change.',
      });
    }

    if (f.stage === 'fill' && f.unknownFields && f.unknownFields.length) {
      out.push({
        host,
        kind: 'flow',
        key: 'unknownFields',
        value: String(f.unknownFields.length),
        confidence: 0.5,
        explanation: `Could not classify: ${f.unknownFields.slice(0, 6).join('; ')}`,
      });
    }

    if (f.stage === 'vision') {
      out.push({
        host,
        kind: 'flow',
        key: 'visionUnavailable',
        value: String(f.message || 'vision call failed').slice(0, 200),
        confidence: 0.4,
        explanation: 'Vision pass could not run — check the vision model in Settings → Models.',
      });
    }

    return out;
  }

  /*
   * Ask the local model to explain a failure and propose reusable lessons.
   * `llmCaller(messages, meta)` is injected so this module stays free of
   * chrome.* dependencies: the content script passes a background-proxy, tests
   * pass a stub.
   */
  async function reflect(failure, llmCaller) {
    const f = failure || {};
    const host = f.host || hostOf(f.url);
    const payload = {
      host,
      stage: f.stage || 'unknown',
      board: f.board || 'generic',
      mode: f.mode || 'fill-and-step',
      message: f.message || '',
      triedSelectors: (f.triedSelectors || []).slice(0, 40),
      domOutline: String(f.domOutline || '').slice(0, 6000),
      steps: f.steps || [],
      unknownFields: (f.unknownFields || []).slice(0, 20),
      profileHeader: f.profileHeader || '',
    };
    const messages = buildReflectionMessages(payload);
    const res = await llmCaller(messages, { role: 'reflection' });
    if (!res || !res.ok) return { ok: false, error: (res && res.error) || 'LLM call failed', lessons: [] };
    const parsed = parseReflection(res.content);
    return { ok: true, ...parsed };
  }

  /* The reflection prompt. Deliberately asks for JSON only and tells the model
   * exactly which lesson shapes are allowed, because free-form prose can't be
   * applied automatically. */
  function buildReflectionMessages(payload) {
    const p = payload || {};
    const system = [
      'You are the failure-analysis module of a job-application autopilot.',
      'A run on one web page failed to progress. Explain the most likely cause and produce',
      'REUSABLE lessons that would let the next attempt succeed.',
      '',
      'Reply with JSON only — no prose, no markdown fences — shaped exactly like:',
      '{',
      '  "diagnosis": "one sentence on the root cause",',
      '  "lessons": [',
      '    { "kind": "selector", "key": "apply|next|submit", "value": "CSS selector", "explanation": "why" },',
      '    { "kind": "flow", "key": "free-form-key", "value": "what to do differently", "explanation": "why" }',
      '  ]',
      '}',
      '',
      'Rules:',
      '- Only propose a "selector" lesson if you can point at real markup in the outline; inventing selectors is worse than proposing none.',
      '- Use "flow" lessons for sequencing/timing/waiting problems (slow render, iframe, cookie banner, sign-in wall).',
      '- At most 3 lessons. Empty array is an acceptable answer.',
      '- Never propose anything involving passwords, SSNs, or payment data.',
    ].join('\n');

    const user = [
      `Site host: ${p.host || 'unknown'}`,
      `Board adapter: ${p.board || 'generic'}`,
      `Autopilot mode: ${p.mode || 'fill-and-step'}`,
      `Failed stage: ${p.stage || 'unknown'}`,
      `Error reported: ${p.message || '(none)'}`,
      p.triedSelectors && p.triedSelectors.length ? `Selectors already tried (in order):\n- ${p.triedSelectors.join('\n- ')}` : 'Selectors already tried: (none)',
      p.steps && p.steps.length ? `Run log:\n- ${p.steps.slice(-12).join('\n- ')}` : '',
      p.unknownFields && p.unknownFields.length ? `Fields we could not classify: ${p.unknownFields.join('; ')}` : '',
      p.domOutline ? `Trimmed page outline:\n${p.domOutline}` : 'Trimmed page outline: (not captured)',
    ].filter(Boolean).join('\n\n');

    return [
      { role: 'system', content: system },
      { role: 'user', content: user },
    ];
  }

  /* Tolerant JSON extraction: models love wrapping JSON in prose or fences. */
  function extractJson(text) {
    const raw = String(text || '').trim();
    if (!raw) return null;
    const fenced = raw.match(/```(?:json)?\s*([\s\S]*?)```/i);
    const candidate = fenced ? fenced[1].trim() : raw;
    const direct = tryParse(candidate);
    if (direct) return direct;
    const start = candidate.indexOf('{');
    const end = candidate.lastIndexOf('}');
    if (start >= 0 && end > start) return tryParse(candidate.slice(start, end + 1));
    return null;
  }

  function tryParse(s) {
    try {
      const v = JSON.parse(s);
      return v && typeof v === 'object' ? v : null;
    } catch (_) {
      return null;
    }
  }

  /*
   * Normalize whatever the model returned into validated lessons. Anything
   * malformed is dropped rather than stored, and selectors are length-capped
   * so a runaway model cannot bloat storage.
   */
  function parseReflection(content) {
    const parsed = extractJson(content);
    if (!parsed) return { diagnosis: '', lessons: [], parseError: 'model did not return JSON' };
    const rawLessons = Array.isArray(parsed.lessons) ? parsed.lessons.slice(0, 20) : [];
    const lessons = [];
    // Cap what we *keep*, not what we inspect: a model that leads with junk
    // must not consume the budget before a usable lesson appears.
    for (const l of rawLessons) {
      if (lessons.length >= 3) break;
      if (!l || typeof l !== 'object') continue;
      const kind = l.kind === 'selector' ? 'selector' : 'flow';
      const key = String(l.key || (kind === 'selector' ? 'next' : 'note')).trim().slice(0, 60);
      const value = String(l.value == null ? '' : l.value).trim().slice(0, 500);
      if (!value) continue;
      if (kind === 'selector') {
        // A selector lesson is only useful for one of the roles the autopilot
        // actually looks up (apply/next/submit); anything else is noise.
        if (!ROLES.includes(key)) continue;
        if (!/[.#\[\]>:a-zA-Z]/.test(value)) continue;
        if (/\b(password|ssn|social security|credit card|cvv|card number)\b/i.test(value)) continue;
      }
      lessons.push({
        kind,
        key,
        value,
        explanation: String(l.explanation || '').slice(0, 500),
        confidence: kind === 'selector' ? 0.45 : 0.55, // below the apply threshold → must earn its place
        source: 'llm',
      });
    }
    return {
      diagnosis: String(parsed.diagnosis || '').slice(0, 500),
      lessons,
      parseError: '',
    };
  }

  /* Persist a reflection result. Returns { saved, lessons, diagnosis }. */
  async function saveReflection(host, result, message) {
    const S = store();
    const lessons = (result && result.lessons) || [];
    if (!S || !S.saveLesson || !lessons.length) {
      // Still file the diagnosis as an error detail so it isn't lost.
      if (result && result.diagnosis) {
        await recordFailure({ host, stage: 'llm', message: result.diagnosis, level: 'warn' });
      }
      return { saved: 0, lessons: [], diagnosis: (result && result.diagnosis) || '' };
    }
    for (const l of lessons) {
      await S.saveLesson({
        host,
        kind: l.kind,
        key: l.key,
        value: l.value,
        source: 'llm',
        confidence: l.confidence,
        explanation: l.explanation || (result && result.diagnosis) || message || '',
      });
    }
    return { saved: lessons.length, lessons, diagnosis: (result && result.diagnosis) || '' };
  }

  /* ------------------------------ diagnostics ------------------------------ */

  function summarize(lessons) {
    const list = Array.isArray(lessons) ? lessons : [];
    const byKind = {};
    const byHost = {};
    let confidenceSum = 0;
    for (const l of list) {
      byKind[l.kind] = (byKind[l.kind] || 0) + 1;
      byHost[l.host] = (byHost[l.host] || 0) + 1;
      confidenceSum += typeof l.confidence === 'number' ? l.confidence : 0;
    }
    return {
      total: list.length,
      byKind,
      byHost,
      llm: list.filter((l) => l.source === 'llm').length,
      heuristic: list.filter((l) => l.source !== 'llm').length,
      avgConfidence: list.length ? confidenceSum / list.length : 0,
    };
  }

  globalThis.LearningLib = {
    ROLES,
    STAGES,
    ROLE_STAGES,
    settingsSection,
    hostOf,
    recordFailure,
    resolveStage,
    selectorScore,
    lessonsFor,
    orderSelectors,
    recordSelector,
    recordAnswer,
    answerFor,
    recordFlow,
    heuristicLessons,
    reflect,
    buildReflectionMessages,
    extractJson,
    parseReflection,
    saveReflection,
    summarize,
  };
})();

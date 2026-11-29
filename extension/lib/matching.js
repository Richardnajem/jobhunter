/*
 * CV ↔ job matching.
 *
 * A job-search page (LinkedIn/Indeed results) is a list of postings, and the
 * autopilot cannot apply to all of them. This module answers one question for
 * each posting: *does this title match the CV the user saved?*
 *
 * It is deliberately deterministic and explainable — no LLM, no guessing:
 *   1. Role FAMILIES (operations, sales, account management, business
 *      development, customer success, admin/coordination) turn a job title into
 *      a family hit, weighted by how central that family is to this CV.
 *   2. The title is the strongest signal (a "Sales Manager" is a sales role no
 *      matter what the description says), so a title hit is worth 60 × weight.
 *   3. Seniority in the title nudges the score (manager/head/director/lead up,
 *      intern/trainee/junior/assistant down — a senior CV should not spend its
 *      run on juniors).
 *   4. The user's own target titles ("Operations Manager / B2B Sales
 *      Specialist") and extra keywords add to the score; exclude keywords stop
 *      a posting outright.
 *   5. `matched` is score >= minScore, and every result carries a human reason
 *      so the popup can say *why* a job was skipped rather than silently
 *      dropping it.
 *
 * Pure functions (no DOM, no storage, no chrome APIs) so it is unit-testable
 * and shared by the background worker, the popup and tests.
 * Exposes globalThis.MatchingLib.
 */
(function () {
  'use strict';

  /*
   * Role families. `weight` is how much a title hit counts toward the score;
   * keywords are phrases (matched on normalized text, so "b2b sales" matches
   * "B2B Sales Manager"). Longer phrases win over shorter ones inside a family.
   */
  const FAMILIES = [
    {
      id: 'operations',
      label: 'operations',
      weight: 1,
      keywords: [
        'operations manager', 'operations director', 'operations head', 'operations lead',
        'head of operations', 'director of operations', 'operations', 'operational',
        'service delivery', 'process improvement', 'sop', 'facilities management',
        'procurement', 'logistics manager', 'workflow', 'site manager',
      ],
    },
    {
      id: 'sales',
      label: 'sales',
      weight: 1,
      keywords: [
        'sales manager', 'sales director', 'sales head', 'head of sales', 'sales lead',
        'sales executive', 'sales specialist', 'sales consultant', 'sales',
        'b2b sales', 'revenue manager', 'account executive', 'territory manager',
      ],
    },
    {
      id: 'account-management',
      label: 'account management',
      weight: 0.95,
      keywords: [
        'account manager', 'account management', 'key account', 'accounts manager',
        'client relationship', 'client manager', 'customer retention', 'partnership manager',
      ],
    },
    {
      id: 'business-development',
      label: 'business development',
      weight: 0.9,
      keywords: [
        'business development', 'bd manager', 'growth manager', 'commercial manager',
        'partnerships manager', 'business development manager',
      ],
    },
    {
      id: 'customer-success',
      label: 'customer success / experience',
      weight: 0.7,
      keywords: [
        'customer success', 'customer experience', 'client success', 'client experience',
        'customer service manager', 'contact centre', 'contact center', 'community management',
        'tenant relations', 'guest experience',
      ],
    },
    {
      id: 'admin-coordination',
      label: 'admin & coordination',
      weight: 0.55,
      keywords: [
        'coordinator', 'administrator', 'office manager', 'project coordinator',
        'operations coordinator', 'project manager', 'programme manager', 'program manager',
      ],
    },
  ];

  const SENIOR_RE = /\b(manager|head|director|lead|leader|senior|supervisor|specialist|executive|consultant|partner|chief|vp|vice president|president|officer)\b/i;
  const JUNIOR_RE = /\b(intern|internship|trainee|apprentice|junior|entry[ \-]?level|graduate|fresher|assistant|helper)\b/i;

  const DEFAULT_MIN_SCORE = 50;

  /* Postings nobody wants applied to on the user's behalf. Overridable in
   * settings so a career-changer can allow juniors again. */
  const DEFAULT_EXCLUDE = ['intern', 'internship', 'trainee', 'apprentice', 'unpaid', 'volunteer'];

  function normalize(text) {
    return String(text == null ? '' : text)
      .toLowerCase()
      .replace(/[^a-z0-9]+/g, ' ')
      .replace(/\s+/g, ' ')
      .trim();
  }

  /* Whole-phrase containment: "sales" must not match "wholesale". */
  function hasPhrase(haystack, phrase) {
    const h = ` ${normalize(haystack)} `;
    const p = normalize(phrase);
    if (!p) return false;
    return h.includes(` ${p} `);
  }

  function longestHit(text, keywords) {
    let best = '';
    for (const kw of keywords || []) {
      if (!hasPhrase(text, kw)) continue;
      if (kw.length > best.length) best = kw;
    }
    return best;
  }

  function listOf(value) {
    if (!Array.isArray(value)) return [];
    return value.map((v) => String(v || '').trim().toLowerCase()).filter(Boolean);
  }

  /* Target titles the user wrote on their CV (desired/current role). */
  function targetTitles(basics) {
    const raw = [basics && basics.desiredTitle, basics && basics.currentTitle]
      .filter(Boolean)
      .join(' / ');
    return raw
      .split(/[\/|,;•\n]/)
      .map((t) => t.trim().toLowerCase())
      .filter((t) => t.length >= 4);
  }

  /*
   * Build the matching profile once per run.
   *
   * `hasCv` is what makes the whole feature honest: with no CV saved there is
   * nothing to match against, so the driver must not apply to anything. It
   * reads the same profile the fill engine uses (lib/storage.js getProfile).
   */
  function buildTargets(profile, settings) {
    const p = profile || {};
    const basics = p.basics || {};
    const search = (settings && settings.autopilot && settings.autopilot.search) || {};
    const experiences = Array.isArray(p.experiences) ? p.experiences : [];
    const cvText = [
      p.resumeText,
      basics.summary,
      basics.headline,
      basics.skills,
      basics.certifications,
      basics.projects,
      experiences.map((e) => `${(e && e.title) || ''} ${(e && e.description) || ''}`).join(' '),
    ].filter(Boolean).join(' ');

    const wantedIds = listOf(search.families);
    const families = wantedIds.length
      ? FAMILIES.filter((f) => wantedIds.includes(f.id))
      : FAMILIES.slice();

    return {
      hasCv: !!(String(p.resumeText || '').trim() || String(basics.summary || '').trim() || experiences.length),
      cvText,
      titles: targetTitles(basics),
      families,
      extraKeywords: listOf(search.extraKeywords),
      excludeKeywords: Array.isArray(search.excludeKeywords)
        ? listOf(search.excludeKeywords)
        : DEFAULT_EXCLUDE.slice(),
      minScore: Number.isFinite(Number(search.minScore)) && search.minScore !== '' && search.minScore != null
        ? Number(search.minScore)
        : DEFAULT_MIN_SCORE,
    };
  }

  /*
   * Score one posting. Returns { score, matched, family, reason, hits }.
   * Never throws on a half-populated job record (a list card can be missing a
   * company or location and still be a match).
   */
  function scoreJob(job, targets, opts) {
    const t = targets || {};
    const o = opts || {};
    const j = job || {};
    const title = String(j.title || '').trim();
    const minScore = Number.isFinite(Number(o.minScore)) ? Number(o.minScore) : (t.minScore == null ? DEFAULT_MIN_SCORE : t.minScore);

    if (!title) return { score: 0, matched: false, family: '', reason: 'no job title on this posting', hits: [] };
    if (!t.hasCv) {
      return { score: 0, matched: false, family: '', reason: 'no CV saved — add it in Settings → CV so postings can be matched', hits: [] };
    }
    if (j.applied) return { score: 0, matched: false, family: '', reason: 'already applied', hits: [] };

    for (const kw of t.excludeKeywords || []) {
      if (hasPhrase(title, kw)) {
        return { score: 0, matched: false, family: '', reason: `title contains "${kw}" (excluded in Settings → Autopilot)`, hits: [] };
      }
    }

    /* Family hits in the title, best (weight × keyword length) first. */
    const familyHits = [];
    for (const fam of t.families || []) {
      const hit = longestHit(title, fam.keywords);
      if (hit) familyHits.push({ fam, hit });
    }
    familyHits.sort((a, b) => (b.fam.weight - a.fam.weight) || (b.hit.length - a.hit.length));

    const titleHits = familyHits.map((f) => f.hit);
    for (const kw of t.extraKeywords || []) {
      if (hasPhrase(title, kw)) titleHits.push(kw);
    }

    const description = String(j.description || '');

    /*
     * The title named no CV role — but the body often does. Reading the
     * description is what makes a creatively-worded posting matchable
     * ("Client Growth Lead", "Revenue Operations Partner", a title in another
     * language): the work described is still operations / sales / account
     * management.
     *
     * Description evidence is deliberately weaker than a title hit: it has to
     * mention the family more than once to clear the threshold, and the result
     * says plainly that it was the description, not the title, that matched.
     */
    if (!titleHits.length) {
      const descFamilies = [];
      for (const fam of t.families || []) {
        let hits = 0;
        let hit = '';
        for (const kw of fam.keywords) {
          if (!hasPhrase(description, kw)) continue;
          hits++;
          if (kw.length > hit.length) hit = kw;
        }
        if (hits) descFamilies.push({ fam, hits, hit });
      }
      descFamilies.sort((a, b) => (b.fam.weight - a.fam.weight) || (b.hits - a.hits));

      if (!descFamilies.length) {
        const labels = (t.families || []).map((f) => f.label).join(', ');
        return {
          score: 0,
          matched: false,
          family: '',
          basis: 'title',
          reason: `title matches none of the CV roles (${labels || 'none selected'}) and the description does not mention them either`,
          hits: [],
        };
      }

      const descBest = descFamilies[0];
      /* Two mentions of the family clear the default threshold; one does not.
       * Cap it at 60 so a description can never outrank a real title hit. */
      let dScore = 44 * descBest.fam.weight + Math.min(16, descBest.hits * 4);
      const descJunior = JUNIOR_RE.test(title);
      if (descJunior) dScore -= 35;
      dScore = Math.max(0, Math.min(100, Math.round(dScore)));
      const dMatched = dScore >= minScore;
      const mention = `${descBest.hits} mention${descBest.hits === 1 ? '' : 's'}`;
      return {
        score: dScore,
        matched: dMatched,
        family: descBest.fam.id,
        basis: 'description',
        reason: dMatched
          ? `title names no CV role, but the description reads like ${descBest.fam.label} ("${descBest.hit}", ${mention})${descJunior ? ' — junior wording, down-weighted' : ''}`
          : `title names no CV role and the description is only a weak ${descBest.fam.label} match ("${descBest.hit}", ${mention}; score ${dScore} below the ${minScore} threshold)`,
        hits: [descBest.hit],
      };
    }

    const best = familyHits[0] || null;
    let score = best ? 60 * best.fam.weight : 55; // extra-keyword-only hit
    /* More than one family in the title is a stronger signal, but capped. */
    score += Math.min(12, Math.max(0, familyHits.length - 1) * 6);

    /* Description evidence (a title alone can be marketing; the body must
     * mention the same family's work). Only up to 16 points, never dominant. */
    let descHits = 0;
    for (const kw of (best ? best.fam.keywords : [])) {
      if (hasPhrase(description, kw)) descHits++;
    }
    score += Math.min(16, descHits * 4);

    const senior = SENIOR_RE.test(title);
    const junior = JUNIOR_RE.test(title);
    if (senior) score += 8;
    if (junior) score -= 35;

    /* The CV's own target titles are the clearest possible signal. */
    let targetHit = '';
    for (const wanted of t.titles || []) {
      if (hasPhrase(title, wanted)) { targetHit = wanted; break; }
    }
    if (targetHit) score += 10;

    score = Math.max(0, Math.min(100, Math.round(score)));

    const bits = [];
    if (best) bits.push(`title matches ${best.fam.label} ("${best.hit}")`);
    else bits.push(`title matches a keyword you added ("${titleHits[0]}")`);
    if (familyHits.length > 1) bits.push(`${familyHits.length} CV roles in the title`);
    if (descHits) bits.push(`${descHits} CV keyword${descHits === 1 ? '' : 's'} in the description`);
    if (targetHit) bits.push(`matches your target role "${targetHit}"`);
    if (senior) bits.push('seniority fits');
    if (junior) bits.push('junior/assistant — down-weighted');

    const matched = score >= minScore;
    return {
      score,
      matched,
      basis: 'title',
      family: best ? best.fam.id : '',
      reason: matched ? bits.join(' · ') : `${bits.join(' · ')} (score ${score} below the ${minScore} threshold)`,
      hits: titleHits,
    };
  }

  /* Score a list, sorted best first. `matched`/`skipped` both carry `reason`. */
  function rankJobs(jobs, targets, opts) {
    const scored = (Array.isArray(jobs) ? jobs : []).map((job) => {
      const r = scoreJob(job, targets, opts);
      return Object.assign({}, job, { match: r });
    });
    scored.sort((a, b) => b.match.score - a.match.score);
    return {
      matched: scored.filter((j) => j.match.matched),
      skipped: scored.filter((j) => !j.match.matched),
      all: scored,
    };
  }

  function familyIds() {
    return FAMILIES.map((f) => f.id);
  }

  function describeFamilies() {
    return FAMILIES.map((f) => `${f.id} (${f.label})`).join(', ');
  }

  globalThis.MatchingLib = {
    FAMILIES,
    DEFAULT_MIN_SCORE,
    DEFAULT_EXCLUDE,
    normalize,
    hasPhrase,
    buildTargets,
    scoreJob,
    rankJobs,
    familyIds,
    describeFamilies,
  };
})();

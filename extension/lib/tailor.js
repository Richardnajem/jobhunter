/*
 * Word-only CV tailoring.
 *
 * The one rule this file exists to enforce: a tailored CV changes WORDS and
 * nothing else. It is plain text in, plain text out — there is no font, size,
 * colour, spacing, heading, bullet or page control anywhere in here, so a
 * tailored copy cannot break the design of the CV the user made. The uploaded
 * PDF/DOCX is never rewritten; it stays attached exactly as it was.
 *
 * Pure (no DOM, no chrome APIs) so the settings page and Node tests share one
 * rule. Exposes globalThis.TailorLib.
 */
(function () {
  'use strict';

  /* Words a job advert is full of that say nothing about the candidate. Kept
   * short on purpose: this is a word list, not an NLP model. */
  const STOPWORDS = new Set([
    'the', 'and', 'for', 'with', 'you', 'your', 'our', 'are', 'will', 'have', 'has', 'had',
    'this', 'that', 'these', 'those', 'from', 'into', 'over', 'under', 'about', 'their',
    'they', 'them', 'its', 'it\'s', 'not', 'but', 'all', 'any', 'can', 'may', 'must',
    'should', 'would', 'could', 'who', 'what', 'when', 'where', 'why', 'how', 'which',
    'was', 'were', 'been', 'being', 'also', 'more', 'most', 'than', 'then', 'there',
    'here', 'such', 'other', 'others', 'each', 'every', 'both', 'some', 'own', 'same',
    'able', 'work', 'working', 'works', 'role', 'roles', 'job', 'jobs', 'team', 'teams',
    'company', 'companies', 'candidate', 'candidates', 'applicant', 'applicants',
    'apply', 'application', 'applications', 'please', 'required', 'require', 'requires',
    'requirement', 'requirements', 'responsibility', 'responsibilities', 'duties',
    'description', 'qualification', 'qualifications', 'experience', 'experienced',
    'years', 'year', 'minimum', 'one', 'two', 'three', 'four', 'five', 'six', 'plus',
    'day', 'days', 'week', 'weeks', 'month', 'months', 'time', 'full', 'part',
    'benefit', 'benefits', 'salary', 'package', 'based', 'location', 'position',
    'opportunity', 'join', 'looking', 'new', 'well', 'strong', 'good', 'great', 'excellent',
    'ability', 'skills', 'skill', 'knowledge', 'understanding', 'including', 'include',
    'within', 'across', 'through', 'using', 'use', 'used', 'ensure', 'help', 'support',
  ]);

  /* Single words of three characters or more, lowercased and punctuation-free. */
  function words(text) {
    const raw = String(text || '')
      .toLowerCase()
      .replace(/[\u2018\u2019]/g, "'")
      .match(/[a-z][a-z0-9+#.]{2,}/g);
    return raw || [];
  }

  /* Rough singular form, so "operations" in a CV covers "operation" in a
   * posting. Comparison only — a replacement always uses the real word. */
  function stem(word) {
    const w = String(word || '');
    if (w.length <= 4) return w;
    return w.replace(/(ies)$/, 'y').replace(/(ing|ed|es|s)$/, '');
  }

  /*
   * Words the posting leans on that the CV never says. Frequency decides the
   * order, so the advert's own vocabulary floats to the top. This is a hint
   * list for the user, never an automatic rewrite.
   */
  function missingKeywords(jobText, cvText, limit) {
    const cv = new Set(words(cvText).map(stem));
    const seen = new Map();
    for (const word of words(jobText)) {
      if (STOPWORDS.has(word)) continue;
      if (/^\d+$/.test(word)) continue;
      const key = stem(word);
      if (cv.has(key)) continue;
      const entry = seen.get(key) || { word, count: 0 };
      entry.count++;
      seen.set(key, entry);
    }
    return Array.from(seen.values())
      .sort((a, b) => (b.count - a.count) || a.word.localeCompare(b.word))
      .slice(0, Math.max(1, limit || 12));
  }

  function escapeRe(text) {
    return String(text).replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  }

  /*
   * Whole-word find & replace over plain text.
   *
   * `pairs` is [{ from, to }]. A pair with no `from`, or one that changes
   * nothing, is ignored. Every change is counted and reported so the caller can
   * say "3 words changed" instead of pretending it happened. No formatting is
   * produced: the output is the same text with different words in it.
   */
  function replaceWords(text, pairs, opts) {
    const o = opts || {};
    let out = String(text || '');
    let count = 0;
    const changes = [];
    for (const pair of (pairs || [])) {
      const from = String((pair && pair.from) != null ? pair.from : '').trim();
      const to = String((pair && pair.to) != null ? pair.to : '');
      if (!from || from === to) continue;
      const body = escapeRe(from);
      const pattern = o.wholeWord === false ? body : `(?<![\\w-])${body}(?![\\w-])`;
      let re = null;
      try {
        re = new RegExp(pattern, o.caseSensitive ? 'g' : 'gi');
      } catch (_) {
        continue;
      }
      let n = 0;
      out = out.replace(re, () => { n++; return to; });
      if (n) {
        count += n;
        changes.push({ from, to, count: n });
      }
    }
    return { text: out, count, changes };
  }

  /*
   * Automatic word tailoring for one posting, with no invention in it.
   *
   * The posting's own vocabulary is put at the top of the CV — but only words
   * the CV ALREADY contains. Nothing new is claimed: no skill, tool, employer,
   * date or achievement appears that the user did not write. If the posting and
   * the CV share too few words, the CV is returned unchanged rather than padded.
   *
   * Output is plain text with one added line, so the design cannot change, and
   * the line is replaced (not repeated) if the pass runs more than once.
   */
  const HIGHLIGHT_PREFIX = 'Highlights for this role: ';
  const HIGHLIGHT_RE = /^Highlights for this role:.*(?:\r?\n)?/im;

  function autoTailor(cvText, jobText, opts) {
    const o = opts || {};
    const source = String(cvText || '');
    const job = String(jobText || '');
    const unchanged = (reason) => ({ text: source, added: [], reason, line: '' });
    if (!source.trim() || !job.trim()) return unchanged('no CV text or posting text to compare');

    const supported = new Set(words(source).map(stem));
    const seen = new Map();
    for (const word of words(job)) {
      if (STOPWORDS.has(word)) continue;
      if (/^\d+$/.test(word)) continue;
      const key = stem(word);
      if (!supported.has(key)) continue;
      const entry = seen.get(key) || { word, count: 0 };
      entry.count++;
      seen.set(key, entry);
    }
    const picked = Array.from(seen.values())
      .sort((a, b) => (b.count - a.count) || a.word.localeCompare(b.word))
      .slice(0, Math.max(1, o.max || 8));

    /* Two shared words is a coincidence, not a match. */
    if (picked.length < Math.max(1, o.min || 3)) {
      return unchanged('the posting and this CV share too few words to add a true line');
    }

    const line = HIGHLIGHT_PREFIX + picked.map((p) => p.word).join(' · ');
    const cleaned = source.replace(HIGHLIGHT_RE, '');
    const lines = cleaned.split(/\r?\n/);
    const insertAt = lines.length > 1 ? 2 : 1; // below the name and the headline
    lines.splice(insertAt, 0, line);
    return {
      text: lines.join('\n'),
      added: picked.map((p) => p.word),
      line,
      reason: 'words from the posting that this CV already proves',
    };
  }

  /* The guarantee, in one sentence, for any screen that offers the tool. */
  const WORD_ONLY_NOTE =
    'This tool changes words only. It writes plain text, so it cannot change a font, ' +
    'a heading, a colour, a bullet, a spacing or a page layout. Your uploaded CV file ' +
    'keeps its design and is still the file that gets attached.';

  globalThis.TailorLib = {
    STOPWORDS,
    WORD_ONLY_NOTE,
    HIGHLIGHT_PREFIX,
    words,
    stem,
    missingKeywords,
    replaceWords,
    autoTailor,
  };
})();

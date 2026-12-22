/*
 * DOM field discovery + filling engine.
 * Loaded as a content script. Exposes globalThis.DetectorLib.
 */
(function () {
  'use strict';

  const S = globalThis.SchemaLib;
  const Log = globalThis.JafLog || {
    info: (m) => console.info('[JAF]', m),
    ok: (m) => console.info('[JAF]', m),
    skip: (m) => console.warn('[JAF]', m),
    error: (m) => console.error('[JAF]', m),
  };

  /* Suppresses the page's own change handlers (and our learning capture)
   * while a programmatic fill runs. Mirrored to window.__jafFilling so other
   * scripts (content.js capture) can see it; a plain var keeps detector.js
   * loadable in Node-based unit tests. */
  var gJafFilling = false;
  function setFilling(on) {
    gJafFilling = on;
    try { window.__jafFilling = on; } catch (_) {}
  }

  /* Input types we never auto-fill as TEXT. Checkboxes and radios are
   * handled by their own dedicated collection/filling paths. */
  const EXCLUDED_TYPES = new Set([
    'hidden', 'password', 'submit', 'button', 'reset', 'file',
    'image', 'color', 'range', 'checkbox', 'radio',
  ]);

  /* --------------------------- field discovery --------------------------- */

  /*
   * Shadow DOM piercing. ATS widgets (Workday, some Greenhouse components,
   * styled design systems) render their fields inside shadow roots, which
   * document.querySelectorAll cannot see. We walk the composed tree breadth-
   * first, collecting every open shadow root, with a budget so hostile or
   * huge DOMs can't hang the page.
   */
  const MAX_ROOTS = 150;      // max shadow roots visited
  const MAX_ELEMENTS = 5000;  // max elements inspected while collecting roots

  /** The root the element actually lives in (shadow root or the document). */
  function ownRoot(el) {
    const r = el.getRootNode && el.getRootNode();
    return r && r.nodeType === 11 ? r : el.ownerDocument || document;
  }

  /**
   * Collect every open shadow root under `topRoot` in one pass.
   * Uses a TreeWalker to visit each node once instead of the old
   * approach that called querySelectorAll('*') on every BFS frontier —
   * that was O(n · depth) because each level re-scanned the whole subtree.
   *
   * A scan calls this several times back-to-back (candidates, radios,
   * checkboxes, hasCandidates) and the DOM cannot change meaningfully
   * between them, so document-level results are memoized for a few ms.
   */
  const ROOTS_CACHE_MS = 50;
  let rootsCache = null;
  let rootsCacheAt = 0;
  function collectRoots(topRoot) {
    const isDoc = topRoot === document;
    if (isDoc && rootsCache && Date.now() - rootsCacheAt < ROOTS_CACHE_MS) return rootsCache;
    const roots = [];
    let budget = MAX_ELEMENTS;
    const seen = new Set();
    const stack = [topRoot];
    while (stack.length && roots.length < MAX_ROOTS) {
      const scope = stack.pop();
      if (!scope || seen.has(scope)) continue;
      seen.add(scope);
      const all = scope.querySelectorAll('*');
      for (const el of all) {
        if (--budget < 0) break;
        if (el.shadowRoot && !seen.has(el.shadowRoot)) {
          roots.push(el.shadowRoot);
          stack.push(el.shadowRoot);
        }
      }
      if (budget < 0) break;
    }
    if (isDoc) {
      rootsCache = roots;
      rootsCacheAt = Date.now();
    }
    return roots;
  }

  /*
   * Where the application form actually is.
   *
   * Clearly an Easy Apply form opens as a modal over the job list, which keeps
   * its own controls drawn underneath the dimmer: the tracker's row checkboxes
   * (24 of them, "Select all", "Select Operations Manager") and its filter
   * chips. They are real, visible controls — just not questions in THIS form —
   * and they were listed in the widget and learned as "on". When a visible
   * modal holds fillable controls, that modal is the only place to look.
   */
  function formScope(doc) {
    const roots = [doc, ...collectRoots(doc)];
    for (const root of roots) {
      let nodes = [];
      try { nodes = root.querySelectorAll('[role="dialog"], dialog[open], .artdeco-modal, [aria-modal="true"]'); } catch (_) { continue; }
      for (const el of nodes) {
        if (!el || !el.getBoundingClientRect) continue;
        if (el.id === 'jaf-root' || (el.closest && el.closest('#jaf-root'))) continue;
        const r = el.getBoundingClientRect();
        if (r.width < 40 || r.height < 40) continue;
        let fields = [];
        try { fields = el.querySelectorAll('input:not([type="hidden"]), select, textarea'); } catch (_) {}
        if (fields.length) return el;
      }
    }
    return null;
  }

  /*
   * Bot traps (\"honeypot\" fields).
   *
   * A form can carry a control no human is meant to touch: \"Please leave this
   * field blank\", or a text input hidden off-screen with a name like
   * `nickname_hp…`. Whoever fills it is treated as a bot and the application is
   * silently thrown away by the site's spam filter. Nothing here may collect,
   * fill, learn or offer an answer for such a control — that includes the
   * widget's Answer button, which is why this is checked at collection time.
   */
  const HONEYPOT_TEXT_RE = /leave (this|it|the)?\s*(field|box|input)?\s*(blank|empty)|do not (fill|enter|complete|write)|keep (this|it) (empty|blank)|for (bots|robots|automation) only|honeypot|bot.?trap/i;
  // Names/ids an anti-bot plugin uses: nickname_hp<random>, hp_field, botcheck…
  const HONEYPOT_NAME_RE = /(^|[^a-z])(honeypot|hp|bot|antispam|antibot|nickname_hp|hpc)([^a-z]|$)|nickname_hp|honeypot/i;

  function isHoneypot(el) {
    if (!el || !el.tagName) return false;
    try {
      const attrs = [
        el.id, el.name, el.className,
        el.getAttribute && el.getAttribute('placeholder'),
        el.getAttribute && el.getAttribute('aria-label'),
        el.getAttribute && el.getAttribute('title'),
        el.getAttribute && el.getAttribute('data-testid'),
      ].filter((v) => typeof v === 'string' && v).join(' ');
      if (attrs && HONEYPOT_TEXT_RE.test(attrs)) return true;
      if (attrs && HONEYPOT_NAME_RE.test(attrs)) return true;
      if (el.getAttribute && el.getAttribute('aria-hidden') === 'true') return true;
      // Hidden from humans but still in the form.
      const doc = el.ownerDocument;
      const view = doc && doc.defaultView;
      const style = view && view.getComputedStyle ? view.getComputedStyle(el) : null;
      if (style) {
        if (style.display === 'none' || style.visibility === 'hidden') return true;
        if (parseFloat(style.opacity) === 0) return true;
      }
      if (el.getAttribute && el.getAttribute('tabindex') === '-1' && el.getBoundingClientRect) {
        const r = el.getBoundingClientRect();
        // Off-screen or collapsed wrappers are the other common trap shape.
        if (r && (r.right < 0 || r.bottom < 0)) return true;
      }
    } catch (_) {}
    return false;
  }

  /*
   * A design-system picker's proxy input.
   *
   * Greenhouse's new job-boards (and every react-select form) renders the real
   * picker as `<input class="select__input" id="country">` and, beside it, a
   * bare `<input class="remix-css-…-requiredInput">` that carries no id, name,
   * label or value and exists only so the native form validation has something
   * to fail on. Collecting it made the widget list the same question twice
   * ("Country", "Location (City)") and let a fill type into the proxy, which the
   * picker never reads — so the field still looked empty afterwards. The picker
   * row is the real one; the proxy is skipped.
   *
   * Deliberately narrow: it must be a text input with nothing that identifies it
   * (no id, name, placeholder, aria-label/labelledby, autocomplete) sitting in a
   * wrapper that also holds a picker control. Any label at all and it is a real
   * field.
   */
  function isPickerProxy(el) {
    if (!el || el.tagName !== 'INPUT') return false;
    const type = String(el.type || 'text').toLowerCase();
    if (type !== 'text') return false;
    if (el.id || el.name || el.disabled || el.readOnly) return false;
    for (const attr of ['placeholder', 'aria-label', 'aria-labelledby', 'autocomplete', 'title', 'data-qa', 'data-testid']) {
      if (el.getAttribute && el.getAttribute(attr)) return false;
    }
    const parent = el.parentElement;
    if (!parent || !parent.querySelector) return false;
    const picker = parent.querySelector(
      '[role="combobox"], [aria-haspopup="listbox"], [aria-haspopup="true"], .select__input, .select__control, [class*="select__control" i]'
    );
    return !!(picker && picker !== el);
  }

  /*
   * Is this <select> still sitting on its "choose one" option?
   *
   * "-- Select --", "[ Choose ]", "Please select an option…" and the value
   * `-1` are placeholders, not answers. Both the fill and the learning path
   * need this: a field the user only clicked (never changed) fires `focusout`,
   * and saving `-1` as the remembered answer replaced the real one.
   */
  const SELECT_PLACEHOLDER_RE = /^[-\[\s.]*(please select|please choose|select|choose|select an option|choose an option|none|n a|na|not selected|pick|make a selection)[-\]\s.…]*$/i;
  function isPlaceholderSelect(el) {
    if (!el || el.tagName !== 'SELECT' || el.selectedIndex == null || el.selectedIndex < 0) return false;
    const opt = el.options && el.options[el.selectedIndex];
    if (!opt) return false;
    const txt = String(opt.textContent || opt.text || '').trim();
    if (SELECT_PLACEHOLDER_RE.test(txt)) return true;
    /* A lone option whose value is -1 / '' is the placeholder even when the
     * markup words it differently. */
    const val = String(opt.value == null ? '' : opt.value).trim();
    return (val === '' || val === '-1') && el.options.length <= 2 && !txt;
  }

  /*
   * The site's own language / locale switcher is not an application question.
   *
   * A live Greenhouse form carries "Select language" with the value `ar_AE`, and
   * the learn pass stored it as the user's answer (one of four rows it saved,
   * three of them junk). The label must read as a language switcher AND the value
   * must look like a locale code, so a real question such as "Preferred
   * language" with the answer "Arabic" is untouched.
   */
  const LANGUAGE_LABEL_RE = /^(please\s+)?(select|choose|change)\s+(a\s+|your\s+)?(site\s+|page\s+|display\s+)?(language|locale|lang)\b|^(site\s+|page\s+|display\s+)?(language|locale)\s+(selector|switcher)$/i;
  const LOCALE_VALUE_RE = /^[a-z]{2}([_-][a-z]{2})?$/i;
  function isLocaleSelector(el, label) {
    if (!el) return false;
    const text = String(label || '').trim();
    if (!text || !LANGUAGE_LABEL_RE.test(text)) return false;
    let val = '';
    if (el.tagName === 'SELECT' && el.options && el.selectedIndex >= 0) {
      const opt = el.options[el.selectedIndex];
      val = String((opt && opt.value) || '');
    } else {
      val = String(el.value == null ? '' : el.value);
    }
    return LOCALE_VALUE_RE.test(val.trim());
  }

  function collectCandidates(doc) {
    const out = [];
    const seen = new Set();
    const form = formScope(doc);
    const scopes = form ? [form, ...collectRoots(form)] : [doc, ...collectRoots(doc)];
    const CANDIDATE_SEL = [
      'input',
      'textarea',
      'select',
      '[role="combobox"]',
      '[aria-haspopup="listbox"]',
      '[aria-haspopup="true"]',
      'button[aria-haspopup="listbox"]',
      'button[aria-haspopup="true"]',
      '.b-select',
      '.b-dropdown',
      '.select__control',
      '[class*="css-"][class*="-control"]',
      '.chosen-single',
      '.chosen-choices',
      '.vs__dropdown-toggle',
      '.ng-select-container',
      '.select2-selection',
      '[class*="select-trigger" i]',
      '[class*="dropdown-trigger" i]',
      '[data-dropdown-toggle]',
      '[data-automation-id*="select"]',
      '[data-automation-id*="dropdown"]',
      '[data-automation-id*="combobox"]',
      '[data-qa*="select"]',
      '[data-qa*="dropdown"]',
      '[data-testid*="select"]',
      '[data-testid*="dropdown"]',
    ].join(', ');
    for (const scope of scopes) {
      const nodes = scope.querySelectorAll(CANDIDATE_SEL);
      for (const el of nodes) {
        if (seen.has(el)) continue;
        if (isCaptchaField(el)) continue;
        /* Never touch a bot trap (see isHoneypot): filling one tells the
         * employer's spam filter the application was automated. */
        if (isHoneypot(el)) continue;
        const tag = el.tagName;
        if (tag === 'INPUT') {
          const type = (el.type || 'text').toLowerCase();
          if (type === 'file') {
            const label = (getLabelFor(el) || '').toLowerCase();
            const name = (el.name || '' + el.id || '').toLowerCase();
            const accept = (el.getAttribute('accept') || '').toLowerCase();
            const isResume = /resume|cv|curriculum|bio/i.test(label) ||
              /resume|cv/i.test(name) ||
              /resume|cv/i.test(el.getAttribute('data-qa') || '') ||
              /resume|cv/i.test(el.getAttribute('data-testid') || '') ||
              ((accept.includes('.pdf') || accept.includes('.doc')) && /resume|cv/i.test(el.closest('[id*="resume"], [class*="resume"], [id*="cv"], [class*="cv"], fieldset, .form-group, div')?.textContent || ''));
            if (!isResume) continue;
          } else if (EXCLUDED_TYPES.has(type)) {
            continue;
          }
          if (el.disabled) continue;
          // Greenhouse (and similar ATS) render a visible custom trigger next
          // to the real <select> (id "question_123-ts-control"). It just
          // mirrors the select, so listing/filling it duplicates every row.
          if (el.id && el.id.endsWith('-ts-control')) {
            const baseId = el.id.slice(0, -'-ts-control'.length);
            if (scope.querySelector('#' + CSS.escape(baseId))) continue;
          }
          /* A design-system picker also renders a bare proxy input — one row
           * per question, not two. */
          if (isPickerProxy(el)) continue;
          // Note: Do not skip readOnly input if it is a custom combobox or select trigger
          const isPicker = el.getAttribute('role') === 'combobox' ||
            el.getAttribute('aria-haspopup') === 'listbox' ||
            el.getAttribute('aria-haspopup') === 'true' ||
            el.classList.contains('select__input') ||
            el.classList.contains('select-input');
          // Oracle HCM renders masked date inputs as readOnly text fields —
          // they must be collected (and filled programmatically), not skipped.
          if (el.readOnly && !isPicker && !isDateField(el)) continue;
        } else if (tag === 'TEXTAREA' || tag === 'SELECT') {
          if (el.disabled || el.readOnly) continue;
        } else {
          // Custom combobox/listbox element (div, button, span)
          if (el.getAttribute('aria-disabled') === 'true' || el.hasAttribute('disabled')) continue;
          /* A cosmetic wrapper around a real <select> (Select2, Chosen,
           * vue-select, ng-select) is one question, not two — the select
           * itself is the row. */
          if (el.querySelector && el.querySelector('select')) continue;
          const holder = el.closest && el.closest('.chosen-container, .select2-container, .vs__dropdown-toggle, .ng-select');
          if (holder) {
            const native = holder.querySelector('select')
              || (holder.parentElement && holder.parentElement.querySelector('select'));
            if (native) continue;
          }
        }
        seen.add(el);
        out.push(el);
      }
      // contenteditable rich-text boxes (some ATS use these for cover letters)
      const editable = scope.querySelectorAll('[contenteditable="true"], [contenteditable=""], [contenteditable="plaintext-only"]');
      for (const el of editable) {
        if (!seen.has(el) && out.length < 400) {
          seen.add(el);
          out.push(el);
        }
      }
    }
    return out;
  }

  const BOOL_YES = 'Yes';
  const BOOL_NO = 'No';
  function normalizeBoolAnswer(v) {
    const canon = optionCanon(String(v == null ? '' : v));
    if (canon === 'yes') return BOOL_YES;
    if (canon === 'no') return BOOL_NO;
    return '';
  }

  /**
   * Derive a Yes/No answer for a boolean question from CV facts.
   * Returns 'Yes' | 'No' | '' (unknown).
   *
   * Recognizes the standard "applicant-profile yes/no" question families:
   *  - work authorization / legally allowed to work   → Yes (they are applying)
   *  - visa sponsorship needed/required               → from basics.visaSponsorship (or No when already authorized)
   *  - authorized... sponsors...                      → compound, answers the FIRST clause
   *  - years of experience ≥ N                        → computed from profile.experiences dates
   *  - held THIS role/title before / experience in X  → Yes when the CV has that title/company/skill
   *  - degree / diploma / university                  → Yes when education exists
   *  - born/located/based in <country>                → from basics.country/location
   *  - driver's license / car / vehicle               → from basics (default No — rarely in a CV)
   *  - willing/able to relocate, work weekends/shifts → Yes (job seeker default)
   *  - applied before / worked here before            → No (safe default)
   *
   * Anything unrecognized returns '' so the AI pass can decide instead.
   */
  function boolAnswerFor(profileKey, profile) {
    const b = (profile && profile.basics) || {};
    const n = S.normalizeText(profileKey);
    if (!n) return '';

    // “Do you legally require sponsorship…” vs “are you authorized…”:
    // sponsorship questions are answered from the profile value; authorization
    // questions are Yes unless the profile says otherwise. Compound questions
    // ("authorized to work AND require sponsorship?") answer whichever
    // clause comes FIRST — that is the one the form's Yes/No maps to.
    const asksSponsorship = /sponsor/.test(n);
    const asksAuthorization = /(authoriz|entitl|eligib|right to work|legally|work permit|clearance)/.test(n);
    const answerSponsorship = () => {
      const stored = normalizeBoolAnswer(b.visaSponsorship);
      if (stored) return stored;
      // "Do you require sponsorship" when already authorized → No
      if (/require|need|will|sponsor you|provide/.test(n)) return BOOL_NO;
      return '';
    };
    if (asksAuthorization && asksSponsorship) {
      const aIdx = n.search(/authoriz|entitl|eligib|right to work|legally|work permit|clearance/);
      const sIdx = n.indexOf('sponsor');
      return aIdx <= sIdx ? BOOL_YES : answerSponsorship();
    }
    if (asksAuthorization) return BOOL_YES;
    if (asksSponsorship) return answerSponsorship();

    // Years-of-experience thresholds: "Do you have at least 3 years…"
    const yearsM = n.match(/(\d+)\s*years?/);
    if (yearsM && /(experience|worked|working)/.test(n)) {
      const need = parseInt(yearsM[1], 10);
      const have = totalExperienceYears(profile);
      if (have > 0) {
        const ge = have >= need; // "at least N" → experience ≥ N
        // "less than N / under N / fewer than N" inverts the comparison.
        const inverted = /(less than|fewer than|under)\s/.test(n);
        return (ge !== inverted) ? BOOL_YES : BOOL_NO;
      }
      return '';
    }

    // Citizenship / born in / based in / located in <country>
    // Sentence-safe matching: only ≥5-char names and the unambiguous
    // acronyms uae/usa/uk. Short codes ('in', 'us', 'ca', 'de', 'au') and
    // homographs ('are' is the UAE alpha-3 code!) must NOT match inside
    // sentences — "are you located in the united states" would otherwise
    // canon-match the UAE group via ' are '.
    const padded = ' ' + n + ' ';
    const isSentenceSafeVariant = (v) => v.length >= 5 || v === 'uae' || v === 'usa' || v === 'uk';
    const countryCanon = COUNTRY_SYNONYMS.find(([variants]) =>
      variants.some((v) => isSentenceSafeVariant(v) && padded.includes(' ' + v + ' '))
    );
    if (countryCanon && /(born|citizen|national|based|located|resid|live|live in|from|inside|currently in|present in|situated)/.test(n)) {
      const raw = optionCanon(b.country) || optionCanon(b.location) || optionCanon(b.citizenship);
      const myCanon = raw && raw !== 'yes' && raw !== 'no' ? raw : '';
      return myCanon === countryCanon[1] ? BOOL_YES : myCanon ? BOOL_NO : '';
    }

    // Education: degree/diploma/university/college questions
    if (/(degree|diploma|bachelor|master|university|college|graduat)/.test(n)) {
      const hasEdu = !!(b.degree || b.school || (profile && profile.educations && profile.educations.length));
      if (hasEdu) return BOOL_YES;
      // A NEGATIVE education question ("do you hold a degree?") with no CV education → No
      if (/(do you have|hold|completed|possess)/.test(n)) return BOOL_NO;
      return '';
    }

    // Applied/worked here before → safe default No
    if (/(applied|worked|employed|interviewed).*(before|previously|here|with us|prior)/.test(n) ||
        /(before|previously|prior).*(applied|worked|employed)/.test(n)) {
      return BOOL_NO;
    }

    // Driver's license / vehicle — only Yes when the CV mentions it
    if (/(driving license|driver s license|drivers license|driver license|car|vehicle|own transport)/.test(n)) {
      const resumeText = S.normalizeText((profile && profile.resumeText) || '');
      if (/(driving licen[cs]e|driver s licen[cs]e|full clean driving)/.test(resumeText)) return BOOL_YES;
      return BOOL_NO;
    }

    // Willingness/availability questions — job-seeker defaults to Yes
    if (/(willing|able to|available|open to|flexible|commute|relocat)/.test(n)) return BOOL_YES;
    if (/(weekends|evenings|night shift|shift work|on call|on-site|onsite|remote work|hybrid|travel for)/.test(n) && /(work|worked)/.test(n)) return BOOL_YES;

    // "Are you authorized…" style caught above; catch-all: experience-with-X
    if (/(experience|familiar|proficien|skilled|knowledge).*(with|in|using)/.test(n)) {
      const resumeText = S.normalizeText((profile && profile.resumeText) || '') + ' ' + S.normalizeText(b.skills || '');
      // Match the salient noun after "with/in/using" against CV text tokens
      const m = n.match(/(?:with|in|using)\s+([a-z0-9 ]{3,40})$/);
      let subject = m ? m[1].trim().replace(/^(the|a|an)\s+/, '') : '';
      if (subject && resumeText) {
        // Generic domain subjects ("the hospitality industry") are too vague
        // for a confident No — only concrete skills ("HubSpot") are.
        if (/\b(industry|field|sector|environment|domain|area|discipline)\b/.test(subject)) return '';
        const subjTokens = subject.split(' ').filter((t) => t.length > 2);
        if (subjTokens.length && subjTokens.some((t) => resumeText.includes(t))) return BOOL_YES;
        // Zero token overlap on a concrete subject → confident No.
        if (subjTokens.length) return BOOL_NO;
      }
      return '';
    }

    return '';
  }

  /** Total professional experience in years, derived from profile.experiences
   *  start/end dates. Overlapping jobs are merged (union of intervals). */
  function totalExperienceYears(profile) {
    const xs = (profile && profile.experiences) || [];
    if (!xs.length) return 0;
    const now = new Date();
    const spans = [];
    for (const x of xs) {
      const s = parseMonth(x.startDate);
      if (!s) continue;
      const e = x.endDate && !/present|current|now/i.test(x.endDate) ? parseMonth(x.endDate) : now;
      if (!e || e < s) continue;
      spans.push([s, e]);
    }
    if (!spans.length) return 0;
    spans.sort((a, b) => a[0] - b[0]);
    let total = 0;
    let curStart = spans[0][0];
    let curEnd = spans[0][1];
    for (let i = 1; i < spans.length; i++) {
      const [s, e] = spans[i];
      if (s <= curEnd) {
        if (e > curEnd) curEnd = e; // overlapping/adjacent → extend
      } else {
        total += (curEnd - curStart) / (365.25 * 24 * 3600 * 1000);
        curStart = s;
        curEnd = e;
      }
    }
    total += (curEnd - curStart) / (365.25 * 24 * 3600 * 1000);
    return Math.round(total * 10) / 10;
  }

  function parseMonth(s) {
    const m = String(s || '').trim().match(/^(\d{4})[-\/](\d{1,2})$/);
    if (m) return new Date(+m[1], +m[2] - 1, 1);
    const d = parseDateValue(s);
    return d || null;
  }

  /**
   * Intelligently resolves a profile field key against profile.basics with
   * smart fallbacks (e.g. fullName <-> firstName + lastName, website <-> portfolio).
   */
  /* Convert a duration answer ("1 month") into the unit a question asks for
   * ("Notice period (in days)" → "30 days"). Anything without a number
   * ("Immediately", "ASAP") is returned unchanged. */
  function convertDuration(value, unit) {
    const t = String(value == null ? '' : value).trim();
    if (!t || !unit) return t;
    const m = t.match(/^(\d+(?:\.\d+)?)\s*(day|days|week|weeks|month|months|year|years)?\b/i);
    if (!m) return t;
    const n = parseFloat(m[1]);
    const src = (m[2] || 'days').toLowerCase().replace(/s$/, '');
    const days = src === 'day' ? n : src === 'week' ? n * 7 : src === 'month' ? n * 30 : src === 'year' ? n * 365 : n;
    const out = unit === 'days' ? days : unit === 'weeks' ? days / 7 : unit === 'months' ? days / 30 : days / 365;
    const rounded = Math.round(out * 10) / 10;
    const num = Number.isInteger(rounded) ? String(rounded) : rounded.toFixed(1);
    const word = rounded === 1 ? unit.replace(/s$/, '') : unit;
    return `${num} ${word}`;
  }

  /* resolveProfileValue + the unit a question asks its answer in.
   * "Notice period (in days)" is not filled with the raw "1 month". */
  function resolveProfileValueForLabel(key, profile, label) {
    const value = resolveProfileValue(key, profile);
    if (!value || key !== 'noticePeriod') return value;
    const unit = S.durationUnit ? S.durationUnit(label) : '';
    return unit ? convertDuration(value, unit) : value;
  }

  function resolveProfileValue(key, profile) {
    if (!profile || !profile.basics) return '';
    const b = profile.basics;
    const direct = b[key];
    if (direct != null && String(direct).trim()) return String(direct).trim();

    // Name fallbacks:
    if (key === 'fullName') {
      const combined = [b.firstName, b.lastName].filter(Boolean).join(' ').trim();
      if (combined) return combined;
    }
    if (key === 'firstName') {
      if (b.fullName) {
        const parts = String(b.fullName).trim().split(/\s+/);
        return parts[0] || '';
      }
    }
    if (key === 'lastName') {
      if (b.fullName) {
        const parts = String(b.fullName).trim().split(/\s+/);
        return parts.slice(1).join(' ') || '';
      }
    }
    // Website / Portfolio
    if (key === 'portfolio' || key === 'website') {
      return String(b.portfolio || b.website || '').trim();
    }
    // Phone
    if (key === 'phone') {
      return String(b.phone || b.mobile || b.tel || '').trim();
    }
    // City / Location
    if (key === 'location') {
      if (b.location) return String(b.location).trim();
      const parts = [b.city, b.country].filter(Boolean).map(String).map((s) => s.trim()).filter(Boolean);
      if (parts.length) return parts.join(', ');
      return String(b.address || b.city || b.country || '').trim();
    }
    if (key === 'city') {
      if (b.city) return String(b.city).trim();
      if (b.location) return String(b.location).split(',')[0].trim();
      return String(b.address || '').trim();
    }
    // Country
    if (key === 'country') {
      if (b.country) return String(b.country).trim();
      if (b.location && b.location.includes(',')) {
        const segs = b.location.split(',');
        return segs[segs.length - 1].trim();
      }
      return String(b.nationality || '').trim();
    }
    // Education fallbacks
    if (key === 'degree') {
      if (b.degree) return String(b.degree).trim();
      const firstEdu = profile && profile.educations && profile.educations[0];
      if (firstEdu && firstEdu.degree) return String(firstEdu.degree).trim();
    }
    if (key === 'school' || key === 'university') {
      if (b.school || b.university) return String(b.school || b.university).trim();
      const firstEdu = profile && profile.educations && profile.educations[0];
      if (firstEdu && firstEdu.school) return String(firstEdu.school).trim();
    }
    if (key === 'major' || key === 'field') {
      if (b.major || b.field) return String(b.major || b.field).trim();
      const firstEdu = profile && profile.educations && profile.educations[0];
      if (firstEdu && firstEdu.field) return String(firstEdu.field).trim();
    }
    if (key === 'minor') {
      if (b.minor) return String(b.minor).trim();
      const minorEdu = profile && profile.educations && profile.educations.find((e) => /minor/i.test(e.degree || ''));
      if (minorEdu && minorEdu.field) return String(minorEdu.field).trim();
    }
    if (key === 'graduationYear') {
      if (b.graduationYear || b.graduationDate) return String(b.graduationYear || b.graduationDate).trim();
      const firstEdu = profile && profile.educations && profile.educations[0];
      if (firstEdu && firstEdu.endDate) return String(firstEdu.endDate).trim();
    }
    if (key === 'education') {
      if (b.education) return String(b.education).trim();
      if (profile && profile.educations && profile.educations.length) {
        return profile.educations
          .map((e) => [e.degree, e.field, e.school, e.endDate ? `(${e.endDate})` : ''].filter(Boolean).join(', '))
          .join('\n');
      }
    }
    // Work experience — mirror the education fallback: build a readable
    // history from profile.experiences when basics.experience is empty.
    if (key === 'experience') {
      if (b.experience) return String(b.experience).trim();
      if (profile && profile.experiences && profile.experiences.length) {
        return profile.experiences
          .map((x) => [x.title, x.company, x.startDate || x.endDate ? `(${[x.startDate, x.endDate || (x.current ? 'present' : '')].filter(Boolean).join(' - ')})` : '']
            .filter(Boolean).join(', ') + (x.description ? `\n${x.description}` : ''))
          .join('\n\n');
      }
    }
    // Cover letter: without AI, compose something short and truthful from
    // the summary / resume head — better than leaving the field empty.
    if (key === 'coverLetter') {
      if (b.coverLetter) return String(b.coverLetter).trim();
      const summary = String(b.summary || '').trim();
      if (summary) {
        const { title, company } = { title: b.currentTitle || b.desiredTitle || '', company: b.currentEmployer || '' };
        const who = [b.fullName, title ? `a ${title}` : ''].filter(Boolean).join(', ');
        const at = company ? ` at ${company}` : '';
        return `Dear Hiring Manager,\n\nI am excited to apply for this role. I am ${who}, currently working${at}. ${summary}\n\nI would welcome the opportunity to discuss how my background fits your team.\n\nSincerely,\n${b.fullName || ''}`;
      }
      const resume = String((profile && profile.resumeText) || '').trim();
      if (resume) return resume.slice(0, 800);
    }
    /* --------------- answers derived from the CV, not stored ---------------
     * Every ATS asks these and none of them is a field in basics. They are
     * computed so the field is filled instead of being left to the AI (or
     * skipped) — "How many years of experience do you have?" is a number box
     * that had no answer before this.
     */
    if (key === 'yearsExperience') {
      const stored = b.yearsExperience;
      if (stored != null && String(stored).trim()) return String(stored).trim();
      const years = totalExperienceYears(profile);
      /* Never answer "0". A candidate with eight months of dated history has
       * experience — flooring that to 0 states a fact that is not true, and
       * "0 years of experience" on an application is worse than a blank box.
       * One is the floor for any history the dates support. */
      if (years > 0) return String(Math.max(1, Math.floor(years)));
      // No dated history: count the roles instead of leaving it blank.
      const roles = (profile && profile.experiences) || [];
      if (roles.length === 1) return '1';
    }
    if (key === 'nationality') {
      // Deliberately not basics.citizenship: that field holds the Yes/No
      // answer to "are you authorized to work", and copying "Yes" into a
      // nationality box is worse than leaving it empty.
      const v = b.nationality || b.country;
      if (v && String(v).trim()) return String(v).trim();
    }
    if (key === 'dateOfBirth') {
      const v = b.dateOfBirth || b.dob;
      if (v && String(v).trim()) return String(v).trim();
    }
    if (key === 'maritalStatus' && b.maritalStatus) return String(b.maritalStatus).trim();

    // Date / Availability
    if (key === 'startDate') {
      if (b.startDate) return String(b.startDate).trim();
      if (b.noticePeriod) return String(b.noticePeriod).trim();
      return 'Immediately';
    }
    // Salary
    if (key === 'salaryExpectation' || key === 'salary') {
      if (b.salaryExpectation) return String(b.salaryExpectation).trim();
    }
    // ZIP / Postal
    if (key === 'zip' || key === 'postal') {
      if (b.zip) return String(b.zip).trim();
      if (b.country && /united arab emirates|uae|dubai|abu dhabi/i.test(b.country)) return '00000';
    }

    /* ---------------- Yes/No /NA boolean reasoner ----------------
     * Derives an answer for boolean (Yes/No) questions from CV facts,
     * instead of leaving every non-dictionary radio group to the AI.
     * Returns 'Yes', 'No', or '' (unknown — let the AI decide).
     */
    const profileKey = key;
    // How heard
    if (key === 'howHeard') {
      if (b.howHeard) return String(b.howHeard).trim();
      return 'LinkedIn';
    }
    return boolAnswerFor(profileKey, profile) || '';
    return '';
  }

  function isOptionText(text, radios) {
    const nt = S.normalizeText(text);
    if (!nt) return true;
    if (nt === 'yes' || nt === 'no' || nt === 'true' || nt === 'false') return true;
    return radios.some((r) => {
      const lab = r.closest('label');
      const lt = lab ? S.normalizeText(stripControlText(lab)) : S.normalizeText(r.value);
      return lt === nt;
    });
  }

  function getRadioGroupLabel(radios) {
    if (!radios || !radios.length) return '';
    const first = radios[0];
    const container = first.closest('fieldset, [role="radiogroup"], .form-group, .field, .question, [data-qa*="question"], [data-testid*="question"]') || (first.parentElement && first.parentElement.parentElement);
    if (container) {
      // 1. Legend
      const legend = container.querySelector('legend');
      if (legend && legend.textContent.trim()) return cleanLabelText(legend.textContent);
      // 2. aria-label or aria-labelledby
      if (container.getAttribute('aria-label')) return cleanLabelText(container.getAttribute('aria-label'));
      const labelledBy = container.getAttribute('aria-labelledby');
      if (labelledBy) {
        const root = ownRoot(first);
        const el = root.getElementById ? root.getElementById(labelledBy) : null;
        if (el && el.textContent.trim()) return el.textContent.trim();
      }
      // 3. Heading inside container
      const heading = container.querySelector('h1, h2, h3, h4, h5, [role="heading"], .label, .field-label, [class*="title"], [class*="label"], [class*="question"]');
      if (heading) {
        const t = cleanLabelText(stripControlText(heading));
        if (t && t.length > 2 && !isOptionText(t, radios)) return t;
      }
      // 3b. Table layouts (iCIMS/Taleo): the question lives in the row's
      //     first cell, the radios in the next cell. Check any control-free
      //     cell BEFORE the previous-sibling fallback — the previous <tr>'s
      //     cell labels a DIFFERENT field.
      if (container.querySelectorAll) {
        for (const cell of container.querySelectorAll('td, th')) {
          if (cell.querySelector('input, textarea, select')) continue;
          const t = stripControlText(cell);
          if (t && t.length > 2 && t.length < 150 && !isOptionText(t, radios)) return t;
        }
      }
      // 4. Previous sibling of the container — only when it can't be a
      //     neighboring row (iCIMS table rows would leak the previous
      //     question's label).
      const prev = container.previousElementSibling;
      if (prev && !(prev.tagName === 'TR' || (prev.parentElement && prev.parentElement.tagName === 'TBODY')) && !prev.querySelector('input, textarea, select')) {
        const t = stripControlText(prev);
        if (t && t.length > 2 && t.length < 150) return t;
      }
    }
    // 4b. Table row: the radios' closest <tr> — its first control-free cell
    //     is the question (iCIMS/Taleo put labels in <td class=fieldlabel>).
    const rowEl = first.closest('tr');
    if (rowEl) {
      for (const cell of rowEl.querySelectorAll('td, th')) {
        if (cell.querySelector('input, textarea, select')) continue;
        const t = stripControlText(cell);
        if (t && t.length > 2 && t.length < 150 && !isOptionText(t, radios)) return t;
      }
    }
    // Fallback: name attribute humanized
    if (first.name) {
      const h = humanize(first.name);
      if (h && h.length > 3 && !/radio|opt|choice/i.test(h)) return h;
    }
    return getLabelFor(first);
  }

  /**
   * A control that draws nothing is not a question.
   *
   * LinkedIn (and other design systems) keep a previous screen's tab strip and
   * job rows in the page as zero-size checkboxes and radios: the `<input>` and
   * its wrapper measure 0x0, and they used to arrive as real fields — "Saved ·
   * 0", "Draft · 41", "Select Operations Manager" — which also got learned.
   * A real control may hide its own input and draw the box in the label, so
   * the label (and a role=radio/checkbox wrapper) counts as drawn too.
   */
  function rendersNothing(el) {
    const drawn = (n) => {
      if (!n || typeof n.getBoundingClientRect !== 'function') return false;
      const r = n.getBoundingClientRect();
      return r.width >= 2 && r.height >= 2;
    };
    if (drawn(el)) return false;
    let proxy = null;
    try { proxy = el.closest && el.closest('label'); } catch (_) {}
    if (!proxy && el.id && el.ownerDocument && typeof CSS !== 'undefined' && CSS.escape) {
      try { proxy = el.ownerDocument.querySelector('label[for="' + CSS.escape(el.id) + '"]'); } catch (_) {}
    }
    if (!proxy && el.closest) {
      try { proxy = el.closest('[role="radio"], [role="checkbox"], [role="option"]'); } catch (_) {}
    }
    return !drawn(proxy);
  }

  /** Radio buttons grouped by name (e.g. Yes/No "work authorization?").
   *  Grouping is per-root: radios in different trees (e.g. two widgets using
   *  the same name) are never merged into one group. */
  function collectRadioGroups(doc, ctx) {
    const groups = new Map();
    const form = formScope(doc);
    const scopes = form ? [form, ...collectRoots(form)] : [doc, ...collectRoots(doc)];
    for (let s = 0; s < scopes.length; s++) {
      for (const r of scopes[s].querySelectorAll('input[type="radio"]')) {
        const name = r.name || r.id;
        if (!name) continue;
        if (r.disabled) continue;
        if (rendersNothing(r)) continue;
        const key = s + '::' + name; // scope index keeps groups root-local
        if (!groups.has(key)) groups.set(key, []);
        groups.get(key).push(r);
      }
    }
    const out = [];
    for (const radios of groups.values()) {
      if (!radios.length) continue;
      const first = radios[0];
      const label = getRadioGroupLabel(radios);
      const memList = (ctx && ctx.memory) || [];
      const res = S.classifyLabel(label, first.getAttribute('autocomplete') || '', memList);
      let value = '';
      let kind = res.kind === 'profile' ? 'radio-profile' : res.kind === 'memory' ? 'radio-memory' : 'radio-other';
      if (res.kind === 'profile') value = resolveProfileValueForLabel(res.profileKey, ctx && ctx.profile, label);
      if (res.kind === 'memory') {
        const m = memList.find((e) => e.id === res.memoryId);
        if (m) value = m.value;
      }
      /* A Yes/No the user taught is used when the CV has no fact for it. */
      if (!value && memList.length && typeof S.bestMemoryFor === 'function') {
        const best = S.bestMemoryFor(label, memList);
        if (best && best.value) {
          value = best.value;
          kind = 'radio-memory';
        }
      }
      out.push({
        kind,
        label,
        labelKey: S.normalizeText(label),
        radios,
        value,
        sensitive: S.isSensitiveLabel(label),
      });
    }
    return out;
  }

  /* --------------------------- checkboxes --------------------------- */

  /*
   * Resolve a checkbox GROUP's question label. Semantics differ by shape:
   *  - single box (T&C, certify, subscribe): the box's own wrap label IS the
   *    question — check it before any container text.
   *  - multi-box ("select all that apply"): wrap labels are the OPTIONS; the
   *    question lives on the grouping container (fieldset legend, heading,
   *    aria). Never fall back to parent.parentElement here — that grabs an
   *    outer section and steals a sibling group's legend.
   */
  function getCheckboxGroupLabel(box, boxes) {
    const all = boxes && boxes.length ? boxes : [box];
    const wrap = box.closest('label');
    const container = box.closest(
      'fieldset, [role="group"], [role="radiogroup"], .form-group, .field, .question, [data-qa*="question"], [data-testid*="question"]'
    );
    const fromContainer = () => {
      if (!container) return '';
      const legend = container.querySelector('legend');
      if (legend && legend.textContent.trim()) return cleanLabelText(legend.textContent);
      if (container.getAttribute('aria-label')) return cleanLabelText(container.getAttribute('aria-label'));
      const labelledBy = container.getAttribute('aria-labelledby');
      if (labelledBy) {
        const root = ownRoot(box);
        const lblEl = root.getElementById ? root.getElementById(labelledBy) : null;
        if (lblEl && lblEl.textContent.trim()) return lblEl.textContent.trim();
      }
      const heading = container.querySelector('h1, h2, h3, h4, h5, [role="heading"], .label, .field-label, [class*="title"], [class*="label"], [class*="question"]');
      if (heading) {
        const t = stripControlText(heading);
        if (t && t.length > 2 && t.length < 200) return t;
      }
      /* 2026 LinkedIn: the question is a <p> just BEFORE the <fieldset>, not a
       * <legend> inside it (measured live: "Current Sector Experience*"). */
      const prev = container.previousElementSibling;
      if (prev) {
        const t = stripControlText(prev);
        if (t && t.length > 2 && t.length < 200) return t;
      }
      return '';
    };

    if (all.length === 1) {
      // Single checkbox: its own label is the question ("I agree with the terms")
      if (wrap) {
        const t = stripControlText(wrap);
        if (t) return t;
      }
      if (box.getAttribute('aria-label')) return cleanLabelText(box.getAttribute('aria-label'));
      const labelledby = box.getAttribute('aria-labelledby');
      if (labelledby) {
        const root = ownRoot(box);
        const lblEl = root.getElementById ? root.getElementById(labelledby) : null;
        if (lblEl && lblEl.textContent.trim()) return lblEl.textContent.trim();
      }
      const viaContainer = fromContainer();
      if (viaContainer) return viaContainer;
      // Last resort for a lone box: the container its parent's parent forms.
      const loose = box.parentElement && box.parentElement.parentElement;
      if (loose) {
        const legend = loose.querySelector && loose.querySelector('legend');
        if (legend && legend.textContent.trim()) return legend.textContent.trim();
        const heading = loose.querySelector && loose.querySelector('h1, h2, h3, h4, h5, [role="heading"], [class*="question"]');
        if (heading) {
          const t = stripControlText(heading);
          if (t && t.length > 2 && t.length < 200) return t;
        }
      }
      const prev = box.previousElementSibling;
      if (prev) {
        const t = stripControlText(prev);
        if (t && t.length > 2 && t.length < 200) return t;
      }
    } else {
      // Multi-box: question comes from the grouping container.
      const viaContainer = fromContainer();
      if (viaContainer) return viaContainer;
      if (box.name && !/^c[bp]?\d|checkbox|check$/i.test(box.name)) return humanize(box.name);
      if (box.getAttribute('aria-label')) return cleanLabelText(box.getAttribute('aria-label'));
      // Last resort: first option text is wrong but better than nothing.
      if (wrap) {
        const t = stripControlText(wrap);
        if (t) return t;
      }
    }
    if (box.name) return humanize(box.name);
    if (box.id) return humanize(box.id);
    return '';
  }

  function getCheckboxOptionText(box) {
    const wrap = box.closest('label');
    let t = wrap ? stripControlText(wrap) : '';
    if (!t && box.value && box.value !== 'on') t = String(box.value);
    if (!t && box.getAttribute('aria-label')) t = box.getAttribute('aria-label');
    /* 2026 LinkedIn: empty <label for> and the option text in a <p> beside the
     * control (same pattern radioOptionText already reads). */
    if (!t) {
      let node = box;
      for (let i = 0; i < 4 && node; i++, node = node.parentElement) {
        const sib = node.nextElementSibling;
        const st = sib ? stripControlText(sib) : '';
        if (st && st.length <= 200) { t = st; break; }
      }
    }
    return (t || '').trim();
  }

  /**
   * Collect checkbox groups. Single named boxes (T&C) become one-element
   * groups. Skips boxes that look like internal UI toggles (show password,
   * remember me inside a login form, our own widget). Returns rows shaped
   * like radio groups so the rest of the pipeline treats them uniformly.
   */
  /*
   * CAPTCHA challenge detection — labels/attributes that mark a checkbox as a
   * human-verification control ("I'm not a robot", reCAPTCHA, hCaptcha…).
   * Exported so unit tests and the e2e suite pin the exact behavior.
   */
  const CAPTCHA_LABEL_RE = /captcha|not a robot|not robot|i am human|im human|are you human|robot verification|human verification/i;
  const CAPTCHA_ATTR_RE = /captcha|not a robot|are you human/i;
  function isCaptchaCheckbox(cb) {
    if (cb.closest && cb.closest('[class*="captcha" i], [class*="recaptcha" i], [id*="captcha" i], [id*="recaptcha" i], [data-qa*="captcha" i], [data-testid*="captcha" i], .g-recaptcha, .h-captcha, .cf-turnstile')) return true;
    const label = (cb.closest('label') && stripControlText(cb.closest('label'))) || cb.getAttribute('aria-label') || '';
    // name/id often use underscores: "not_robot", "g-recaptcha-response".
    const attrText = (s) => String(s || '').replace(/[_-]+/g, ' ');
    return CAPTCHA_LABEL_RE.test(label) ||
      CAPTCHA_ATTR_RE.test(attrText(cb.name)) ||
      CAPTCHA_ATTR_RE.test(attrText(cb.id));
  }

  function collectCheckboxGroups(doc, ctx) {
    const groups = new Map();
    const scopeKeys = new Map();
    const form = formScope(doc);
    const scopes = form ? [form, ...collectRoots(form)] : [doc, ...collectRoots(doc)];
    for (let s = 0; s < scopes.length; s++) {
      for (const cb of scopes[s].querySelectorAll('input[type="checkbox"]')) {
        if (cb.disabled) continue;
        if (rendersNothing(cb)) continue;
        // Never touch our own widget's checkboxes.
        if (cb.closest && cb.closest('#jaf-root')) continue;
        // Never touch CAPTCHA challenges (reCAPTCHA/hCaptcha/Turnstile):
        // ticking a human-verification box is the user's job, and the
        // consent heuristic would otherwise treat "I'm not a robot" as
        // an agreement to tick.
        if (isCaptchaCheckbox(cb)) continue;
        const name = cb.name || '';
        let key;
        if (name) {
          key = s + '::name:' + name;
        } else {
          /* No shared name: a fieldset/group container is the question, so its
           * boxes are one group. 2026 LinkedIn gives each option its own id
           * ("_r_6a_", "_r_6c_"…) and no name — keying by id split one "select
           * all that apply" question into 15 single-checkbox rows. */
          const scope = cb.closest && cb.closest('fieldset, [role="group"], [role="radiogroup"], .form-group, [data-qa*="question"], [data-testid*="question"]');
          if (scope) {
            if (!scopeKeys.has(scope)) scopeKeys.set(scope, 'scope' + scopeKeys.size);
            key = s + '::' + scopeKeys.get(scope);
          } else {
            key = s + '::id:' + (cb.id || 'idx' + groups.size);
          }
        }
        if (!groups.has(key)) groups.set(key, []);
        groups.get(key).push(cb);
      }
    }
    const out = [];
    for (const boxes of groups.values()) {
      if (!boxes.length) continue;
      const first = boxes[0];
      // A checkbox whose label is human-name-ish and value "on" with no
      // visible text is likely a UI toggle (show password). Skip those.
      const label = getCheckboxGroupLabel(first, boxes);
      if (!label || label.length < 3) continue;
      if (/^show\s*$|^show password$|^remember me$|^toggle$/i.test(label)) continue;
      /* The job list's own filters are not questions either: "Filter by Easy
       * Apply" and "Sort by date" sat in the widget and were learned as "on". */
      if (isSiteSearchControl(first, label)) continue;
      const memList = (ctx && ctx.memory) || [];
      const res = S.classifyLabel(label, first.getAttribute('autocomplete') || '', memList);
      const options = boxes.map((b) => ({ el: b, text: getCheckboxOptionText(b) }));
      out.push({
        kind: res.kind === 'profile' ? 'checkbox-profile' : res.kind === 'memory' ? 'checkbox-memory' : res.kind === 'consent' ? 'checkbox-consent' : 'checkbox-other',
        label,
        labelKey: S.normalizeText(label),
        boxes: options,
        value: res.kind === 'profile' ? resolveProfileValueForLabel(res.profileKey, ctx && ctx.profile, label) : (res.kind === 'memory' ? ((memList.find((e) => e.id === res.memoryId) || {}).value || '') : ''),
        profileKey: res.kind === 'profile' ? res.profileKey : null,
        memoryId: res.kind === 'memory' ? res.memoryId : null,
        sensitive: S.isSensitiveLabel(label),
      });
    }
    return out;
  }

  /**
   * Decide which boxes in a group should end up CHECKED given an AI/profile
   * answer. Returns array of box elements to check (and optionally uncheck).
   * `value` can be: true/false, "yes"/"no", an option text, or a
   * comma/semicolon-separated list of option texts.
   */
  function planCheckboxPicks(group, value) {
    if (!group || !group.boxes || !group.boxes.length) return [];
    const v = String(value == null ? '' : value).trim();
    if (!v) return [];
    const nv = S.normalizeText(v);

    // Boolean / yes-no semantics
    if (/^(true|yes|y|check|checked|tick|agree|accepted)$/i.test(nv)) {
      return [group.boxes[0].el];
    }
    if (/^(false|no|n|uncheck|unchecked|skip|decline)$/i.test(nv)) {
      return [];
    }

    // List semantics: "Monday, Wednesday" or "[Monday, Wednesday]"
    const wanted = nv
      .replace(/^\[|\]$/g, '')
      .split(/[,;|]/)
      .map((s) => S.normalizeText(s))
      .filter(Boolean);
    if (!wanted.length) return [];

    const picks = [];
    for (const b of group.boxes) {
      if (!b || !b.el) continue;
      const bt = S.normalizeText(b.text || '');
      const bv = S.normalizeText(b.el.value || '');
      const hit = wanted.some((w) => (bt && (bt === w || bt.includes(w) || w.includes(bt))) || (bv && bv === w));
      if (hit) picks.push(b.el);
    }
    return picks;
  }

  /**
   * Fill a checkbox group from an answer value. Returns true when the group
   * ended up in the requested state (or already was).
   */
  function fillCheckboxGroup(group, value) {
    if (!group || !group.boxes || !group.boxes.length) return false;
    const targets = planCheckboxPicks(group, value);
    const v = String(value == null ? '' : value).trim();
    const negative = /^(false|no|n|uncheck|unchecked|skip|decline)$/i.test(S.normalizeText(v));

    // Already satisfied? (all targets checked, non-targets unchecked)
    const boxState = group.boxes.map((b) => !!b.el.checked);
    const wanted = group.boxes.map((b) => targets.includes(b.el));
    const satisfied = boxState.every((st, i) => st === wanted[i]);
    // A satisfied "No" (nothing checked, nothing to check) IS a success —
    // the group is in the requested state. Previously this returned false,
    // so pre-unticked Yes/No boxes were reported as unfillable and the AI
    // pass re-asked them forever.
    if (satisfied) return true;

    setFilling(true);
    try {
      for (let i = 0; i < group.boxes.length; i++) {
        const el = group.boxes[i].el;
        if (el.checked !== wanted[i]) {
          el.click(); // fires input+change, works for React/Oracle JSF
          el.dispatchEvent(new Event('change', { bubbles: true }));
        }
      }
    } finally {
      setFilling(false);
    }
    return true;
  }

  /* --------------------------- label extraction --------------------------- */

  function stripControlText(labelEl) {
    // Fast path: textContent equals the visible text when the label contains
    // no form controls — the common case. Clone only as fallback.
    if (!labelEl.querySelector('input, textarea, select, button')) {
      return (labelEl.textContent || '').trim();
    }
    const clone = labelEl.cloneNode(true);
    clone.querySelectorAll('input, textarea, select, button').forEach((n) => n.remove());
    return (clone.textContent || '').trim();
  }

  function humanize(name) {
    return String(name)
      .replace(/[_-]+/g, ' ')
      .replace(/([a-z])([A-Z])/g, '$1 $2')
      .replace(/\s+/g, ' ')
      .trim();
  }

  function getLabelFor(el) {
    // Memoize per element with a short TTL: label extraction walks up to 6
    // ancestor levels per field, and a single scan calls it for every
    // candidate (often twice — classify + option matching). The DOM label
    // rarely changes within a scan; a TTL keeps SPA re-renders correct.
    if (!el || el.nodeType !== 1) return '';
    const now = Date.now();
    const c = labelCache.get(el);
    if (c && now - c.at < LABEL_CACHE_TTL_MS) return c.label;
    const label = cleanLabelText(computeLabelFor(el));
    if (labelCache.size > 800) labelCache.clear(); // bound memory on huge pages
    labelCache.set(el, { label, at: now });
    return label;
  }

  /*
   * Flatten and clean a question label.
   *
   * ATS forms put their form markers INSIDE the label. LinkedIn's Easy Apply
   * wraps the question and a screen-reader-only "Required" in the same
   * <label>, so the text read "Whats your Notice Period (in Weeks)? / Required"
   * — the widget showed the marker, and the answer was remembered
   * under a key that the same question loses as soon as it is Optional, so the
   * memory never matched it again. The marker is not part of the question.
   */
  function cleanLabelText(raw) {
    const flat = String(raw == null ? '' : raw).replace(/\s+/g, ' ').trim();
    if (!flat) return '';
    const stripped = flat
      // A trailing asterisk/dagger is the required marker on its own.
      .replace(/[\s*•·\u2020\u2021]+$/, '')
      .replace(/[\s*•·:;,\u2013\u2014-]*(?:\(\s*)?(?:required|optional|mandatory)(?:\s*\))?[\s*•·]*$/i, '')
      .trim();
    return stripped || flat;
  }
  const labelCache = new WeakMap();
  const LABEL_CACHE_TTL_MS = 1500;

  function computeLabelFor(el) {
    const text = (v) => (v && String(v).trim() ? String(v).trim() : '');
    const scope = ownRoot(el); // shadow root when inside one, else the document

    // 1. <label for="id"> — resolve in the element's own root first
    if (el.id) {
      let lab = scope.querySelector(`label[for="${CSS.escape(el.id)}"]`);
      if (!lab && scope !== document) {
        lab = document.querySelector(`label[for="${CSS.escape(el.id)}"]`);
      }
      if (lab) {
        const t = stripControlText(lab);
        if (t) return t;
      }
    }
    // 1b. Shadow-DOM widgets (Oracle JET, some React libs): the inner input
    //    has no label of its own — the HOST carries aria-label/aria-labelledby.
    //    Resolve that before generic structural guesses.
    if (scope !== document) {
      const host = scope.host;
      if (host && (!host.contains || !host.contains(el))) {
        const hostAria = host.getAttribute('aria-label');
        if (hostAria && hostAria.trim()) return text(hostAria);
        const hostBy = host.getAttribute('aria-labelledby');
        if (hostBy) {
          const parts = hostBy.split(/\s+/)
            .map((id) => document.getElementById(id) || (host.getRootNode && host.getRootNode().getElementById ? host.getRootNode().getElementById(id) : null))
            .filter(Boolean);
          const t = text(parts.map((n) => n.textContent).join(' '));
          if (t) return t;
        }
      }
    }
    // 2. wrapped by a <label>
    const wrap = el.closest('label');
    if (wrap) {
      const t = stripControlText(wrap);
      if (t) return t;
    }
    /* 2b. Framework labels that are not <label for>: Angular Material renders
     * <mat-label>, Material UI a class-based label, and plenty of kits put a
     * .form-label / .field-label beside the control. All are invisible to the
     * steps above because they neither wrap the input nor carry for="id". */
    const fieldBox = el.closest(
      '.form-group, .form-field, .mat-form-field, .field, .input-group, [role="group"], fieldset'
    );
    if (fieldBox) {
      const fl = fieldBox.querySelector(
        'mat-label, .mat-form-field-label, .form-label, .field-label, [class*="label" i]'
      );
      if (fl && !fl.contains(el) && fl !== el) {
        const t = stripControlText(fl);
        if (t) return t;
      }
    }
    // 3. aria
    const ariaLabel = el.getAttribute('aria-label');
    if (ariaLabel) return text(ariaLabel);
    const labelledby = el.getAttribute('aria-labelledby');
    if (labelledby) {
      const parts = labelledby.split(/\s+/).map((id) => scope.getElementById(id)).filter(Boolean);
      const t = text(parts.map((n) => n.textContent).join(' '));
      if (t) return t;
    }
    // 4. title / data attributes (placeholder intentionally NOT here — a
    //    placeholder like "mm/dd/yyyy" is a format mask, not a label; it is
    //    consulted as a late fallback after structural labels below).
    if (el.getAttribute('title')) return text(el.getAttribute('title'));
    if (el.getAttribute('data-label')) return text(el.getAttribute('data-label'));
    if (el.getAttribute('data-question')) return text(el.getAttribute('data-question'));
    if (el.getAttribute('data-field')) return humanize(el.getAttribute('data-field'));
    if (el.getAttribute('data-automation-id')) return humanize(el.getAttribute('data-automation-id'));
    if (el.getAttribute('data-qa')) return humanize(el.getAttribute('data-qa'));
    if (el.getAttribute('data-testid')) return humanize(el.getAttribute('data-testid'));
    // 5. name / id — a real fallback, but a structural label beats it:
    //    forms often name inputs "email" while the visible label is
    //    "Work email", "Email (optional)", etc.
    // 6. nearby container text
    // A form control can't be someone else's label — an <input>'s "text" is
    // its value, a <select>'s text is its options, a <button>'s is its
    // caption, and none of them describe a sibling field.
    const CONTROL_TAGS = new Set(['INPUT', 'TEXTAREA', 'SELECT', 'BUTTON']);
    const hasControls = (n) =>
      CONTROL_TAGS.has(n.tagName) ||
      !!(n.querySelector && n.querySelector('input, textarea, select, button'));
    // Text that is just a list of select options ("Yes No Please Select")
    // or a button caption ("Apply for this Job") is never a field label.
    const SPEW_WORDS = new Set([
      'yes', 'no', 'please', 'select', 'choose', 'other', 'none', 'n a', 'na',
      'true', 'false', 'prefer', 'not', 'to', 'say', 'apply', 'submit', 'save',
      'next', 'continue', 'search', 'upload', 'send', 'ok', 'cancel', 'back',
      'sign', 'in', 'up', 'register', 'for', 'this', 'job', 'or', 'may', 'also',
    ]);
    const isSpewText = (t) => {
      if (/^\d+\s*[\/\-]\s*\d+$/.test(t)) return true; // Character counters like 0/1500, 8/1500
      if (/^\d+\s*(characters?|words?|max|remaining)/i.test(t)) return true;
      // "YesNoPlease Select" joins options without spaces — split camelCase
      // boundaries so "YesNoPlease" becomes "Yes No Please".
      const spaced = String(t).replace(/([a-z])([A-Z])/g, '$1 $2');
      const toks = spaced.toLowerCase().split(/\s+/).filter(Boolean);
      return toks.length > 0 && toks.every((w) => SPEW_WORDS.has(w));
    };
    const looksLikeLabel = (node) => {
      const tag = node.tagName;
      const cls = String(node.className || '').toLowerCase();
      return (
        tag === 'LABEL' || tag === 'TH' || tag === 'TD' || tag === 'LEGEND' ||
        tag === 'H1' || tag === 'H2' || tag === 'H3' || tag === 'H4' || tag === 'H5' ||
        /label|legend|heading|question|title|field-label|prompt/.test(cls)
      );
    };
    // The element's own previous sibling is very often the label:
    //   <span>Email</span><input>, <td>Name</td><td><input></td>
    const ownPrev = el.previousElementSibling;
    if (ownPrev) {
      const t = text(ownPrev.textContent);
      if (t && t.length < 180 && !hasControls(ownPrev) && !isSpewText(t)) {
        if (looksLikeLabel(ownPrev) || (t.length <= 120 && !/[.!?][\s]/.test(t)) || t.includes('?')) return t;
      }
    }

    // Cached control counts for ancestor containers — avoids a querySelectorAll
    // on every ancestor on every field. Only computed on demand and reused.
    const controlCountCache = new Map();
    function controlCount(scope) {
      if (!scope || !scope.querySelectorAll) return 0;
      const key = scope;
      if (controlCountCache.has(key)) return controlCountCache.get(key);
      const c = scope.querySelectorAll(
        'input:not([type=hidden]):not([type=submit]):not([type=button]):not([type=radio]):not([type=checkbox]), textarea, select'
      ).length;
      controlCountCache.set(key, c);
      return c;
    }

    /*
     * A section heading is not a field label.
     *
     * "Add your experience" repeats as: a group heading (`Experience (+ Add)`)
     * and then the row's own inputs ("Company", "Job title", dates). The child
     * label below used to return the heading, so every input in the section got
     * the same label — the fill then tried to put the whole employment history
     * into a one-line "Company" box and gave up, leaving the row empty. When the
     * wrapper holds more than one control, a heading-shaped label names the
     * group, not this field; the placeholder/name further down is the real label.
     */
    const SECTION_HEADING_RE = /^(work |professional |employment |job |relevant |career |academic |education )?(experience|history|employment|education|qualifications|background|details|personal details|additional information|personal information|profile|contact information|contact details)$/;
    const isSectionHeading = (labelText) => {
      const t = S.normalizeText(labelText)
        .replace(/\b(optional|required|if any|if applicable)\b/g, ' ')
        .replace(/\s+/g, ' ')
        .trim();
      return !!t && SECTION_HEADING_RE.test(t);
    };

    // Walk up the tree up to 6 levels to find question headings/labels across
    // React trees (Indeed, Greenhouse, HiBob, Workday)
    for (let p = el.parentElement, depth = 0; p && depth < 6; p = p.parentElement, depth++) {
      const cls = String(p.className || '').toLowerCase();

      // 1. <legend> — inside a <fieldset>
      if (p.querySelector) {
        const legend = p.querySelector(':scope > legend, legend');
        if (legend && legend.textContent.trim()) {
          const lt = text(legend.textContent);
          if (lt && !isSpewText(lt)) return lt;
        }
      }

      // 2. Headings, labels, and question containers
      const cCount = controlCount(p);
      if (cCount <= 1 || depth <= 3) {
        // Direct heading
        const heading = p.querySelector && p.querySelector('h1, h2, h3, h4, h5, h6, [role="heading"]');
        if (heading && heading !== el && heading.textContent.trim()) {
          const ht = text(heading.textContent);
          /* "Details" / "Profile" above a group of controls titles the section,
           * not this input — keep walking, the field's own label is nearer. */
          const groupHeading = cCount > 1 && isSectionHeading(ht);
          if (ht && ht.length < 200 && !isSpewText(ht) && !groupHeading) return ht;
        }
        // Labeled child inside a question/field wrapper
        const child = p.querySelector('label, .label, [class*="label" i], [class*="question" i], [class*="title" i], [class*="prompt" i], [data-qa*="question" i], [data-testid*="question" i]');
        if (child && child !== el) {
          const t = text(child.textContent);
          const groupHeading = cCount > 1 && isSectionHeading(t);
          if (t && t.length < 200 && !isSpewText(t) && !hasControls(child) && !groupHeading) return t;
        }
      }

      // 3. Previous sibling of any container level
      const prev = p.previousElementSibling;
      if (prev) {
        const t = text(prev.textContent);
        if (t && t.length < 200 && !hasControls(prev) && !isSpewText(t)) {
          const prevCls = String(prev.className || '').toLowerCase();
          /* `<h3>Profile</h3><form>…` above a group of controls is the page's
           * section title, not this field's label. */
          if (cCount > 1 && isSectionHeading(t)) {
            /* keep walking */
          } else if (
            prev.tagName === 'LABEL' || prev.tagName === 'TH' || prev.tagName === 'TD' || prev.tagName === 'LEGEND' ||
            prev.tagName === 'H1' || prev.tagName === 'H2' || prev.tagName === 'H3' || prev.tagName === 'H4' ||
            /label|legend|heading|question|title|field-label|prompt/.test(prevCls) ||
            /label|legend|heading|question|title|field-label|prompt/.test(cls) ||
            t.includes('?')
          ) {
            return t;
          }
          if (!(cCount > 1 && isSectionHeading(t)) && t.length <= 80 && !/[.!?][\s]/.test(t) && !t.endsWith('.')) {
            if (!prev.querySelector('input, textarea, select')) return t;
          }
        }
      }
    }
    // 7. placeholder BEFORE name/id: a visible placeholder is the label the
    //    user actually sees, while auto-generated names ("exp_company",
    //    "q_17") humanize into noise. A format mask like "mm/dd/yyyy" loses
    //    nothing here — date fields are classified by isDateField regardless.
    const phEarly = el.getAttribute && el.getAttribute('placeholder');
    if (phEarly) return text(phEarly);
    /* 7b. aria-describedby: the accessible description often carries the real
     * question when the visible label is only "Answer" or a bare asterisk.
     * Kept late (after placeholder) and only when it reads like prose. */
    const describedBy = el.getAttribute('aria-describedby');
    if (describedBy) {
      const parts = describedBy.split(/\s+/)
        .map((id) => scope.getElementById(id))
        .filter(Boolean);
      const t = text(parts.map((n) => n.textContent).join(' '));
      if (t && t.length <= 160 && !isSpewText(t)) return t;
    }
    // 8. name / id
    if (el.name) return humanize(el.name);
    if (el.id) return humanize(el.id);
    // 9. autocomplete attribute as last resort
    const ac = el.getAttribute && el.getAttribute('autocomplete');
    if (ac && ac !== 'off' && ac !== 'on') return ac;

    // 10. inside a shadow field with no markup of its own: fall back to the
    //    host element's attributes (Widgets often put the label there).
    if (scope !== document) {
      const host = scope.host;
      if (host) {
        const hv =
          text(host.getAttribute('aria-label')) ||
          text(host.getAttribute('title')) ||
          text(host.getAttribute('data-label')) ||
          text(host.getAttribute('name')) ||
          text(host.getAttribute('id'));
        if (hv) return hv;
      }
    }
    return '';
  }

  /* ----------------------------- classification ----------------------------- */

  /*
   * A site search / filter / sort control is not an application field.
   *
   * The user's error log showed the fill pass answering a page's "Search" box
   * and a typeahead with the CV's location, then failing on the suggestion
   * list — and, on a results page, considering the filter checkboxes. Typing
   * into those changes the site's own query: the search they ran, the filters
   * they picked. `isResultsListPage()` blocks a recognised results page, but a
   * company page, an ATS job list and a posting with a header search bar are
   * not one, so the rule has to be about the control itself.
   *
   * Attribute evidence (type/role/search form) is deliberately broader than
   * label evidence: a label only counts when it STARTS with the word, so a real
   * question such as "How did you search for this job?" is still a question.
   */
  const SEARCH_ATTR_RE = /\b(search|query|keyword|keywords|filter|refine|sort|typeahead|autocomplete)\b/i;
  const SEARCH_LABEL_RE = /^(search|find|query|keywords?|filter|sort|refine)\b/i;

  function isSiteSearchControl(el, label) {
    try {
      if (!el || !el.getAttribute) return false;
      const tag = String(el.tagName || '').toUpperCase();
      const type = String(el.type || '').toLowerCase();
      if (type === 'search') return true;
      if (String(el.getAttribute('role') || '').toLowerCase() === 'searchbox') return true;
      if (el.closest && el.closest('form[role="search"], [role="search"], search')) return true;
      /*
       * A places/address autocomplete is not the site's search, even when its
       * name ends in `[query]`. Teamtailor's address box is
       * `candidate[location][query]` with autocomplete="street-address", and
       * the word "query" in that name made it a `search` row — so the CV's
       * address was never typed there.
       */
      const auto = String(el.getAttribute('autocomplete') || '').toLowerCase();
      if (/^(street-address|address-line|postal-code|country|organization|name$|email$|tel)/.test(auto)) return false;
      const attrs = [
        el.getAttribute('name'),
        el.getAttribute('id'),
        el.getAttribute('aria-label'),
        el.getAttribute('placeholder'),
        el.getAttribute('data-testid'),
        el.getAttribute('data-qa'),
      ].filter(Boolean).join(' ');
      if (attrs && SEARCH_ATTR_RE.test(attrs)) return true;
      /* A bare "Search" / "Filter by…" label. Never a full question: only the
       * leading word counts, and only for a control that is not a textarea. */
      if (tag !== 'TEXTAREA' && label && SEARCH_LABEL_RE.test(String(label).trim())) return true;
      return false;
    } catch (_) {
      return false;
    }
  }

  function classify(el, ctx) {
    let label = getLabelFor(el);
    /*
     * Search/filter/sort controls are reported as their own kind so every fill
     * path can refuse them by name (content.js) instead of patterning on their
     * labels — the popup then shows why nothing was typed there.
     */
    if (isSiteSearchControl(el, label)) {
      return {
        el,
        label,
        labelKey: S.normalizeText(label),
        kind: 'search',
        profileKey: null,
        profileValue: null,
        memoryValue: null,
        autocomplete: '',
        sensitive: false,
      };
    }
    // File inputs that survived collectCandidates' isResume gate are resume
    // uploads BY CONSTRUCTION. Reclassifying their (often generic — "Drop
    // your file", "Additional files") labels would drop them to 'unknown'
    // and they'd lose the profile-attach path in fillLocal.
    if (el.tagName === 'INPUT' && (el.type || '').toLowerCase() === 'file') {
      return {
        el,
        label,
        labelKey: S.normalizeText(label),
        kind: 'resume',
        profileKey: null,
        profileValue: null,
        memoryValue: null,
        autocomplete: '',
        sensitive: false,
      };
    }
    // "Resume Text", "Paste your CV", "Paste resume" textareas ask for the
    // resume TEXT — classifyLabel's `resume` check would otherwise mark the
    // element as a file-upload (kind 'resume') and it would never receive
    // the profile's resumeText. File uploads are <input type=file> only.
    if (el.tagName === 'TEXTAREA' && /resume|\bcv\b/i.test(label)) {
      return {
        el,
        label,
        labelKey: S.normalizeText(label),
        kind: 'profile',
        profileKey: 'resumeText',
        profileValue: (ctx && ctx.profile && ctx.profile.resumeText) || '',
        memoryValue: null,
        autocomplete: '',
        sensitive: S.isSensitiveLabel(label),
      };
    }
    // Safety net: a select whose "label" is really its own option list
    // ("Please Select No Yes Yes") has no usable label — some markup paths
    // surface the dropdown's text. Treat it as unlabeled.
    if (label && el.tagName === 'SELECT') {
      const opts = Array.from(el.options)
        .map((o) => S.normalizeText(o.textContent || o.text || ''))
        .filter((t) => t.length >= 2);
      const nl = S.normalizeText(label);
      if (opts.length && opts.some((o) => nl.includes(o))) label = '';
    }
    const autocomplete = (el.getAttribute && el.getAttribute('autocomplete')) || el.autocomplete || '';
    const memList = (ctx && ctx.memory) || [];
    const res = S.classifyLabel(label, autocomplete, memList);

    let kind = res.kind;
    let profileKey = null;
    let memoryValue = null;
    let profileValue = null;

    if (res.kind === 'profile') {
      profileKey = res.profileKey;
      profileValue = resolveProfileValueForLabel(profileKey, ctx && ctx.profile, label);
      /*
       * No fact in the CV for this question, but the user already taught the
       * answer: a remembered answer to the same question wins. Without this a
       * "How many years of …?" that was learned still read as an empty profile
       * value and was skipped on the next application.
       */
      if (!profileValue && memList.length && typeof S.bestMemoryFor === 'function') {
        const best = S.bestMemoryFor(label, memList);
        if (best && best.value) {
          memoryValue = best.value;
          kind = 'memory';
        }
      }
    } else if (res.kind === 'memory') {
      const m = memList.find((e) => e.id === res.memoryId);
      if (m) memoryValue = m.value;
    }

    const isSelectOrCombobox = el.tagName === 'SELECT' ||
      el.getAttribute('role') === 'combobox' ||
      el.getAttribute('aria-haspopup') === 'listbox' ||
      el.getAttribute('aria-haspopup') === 'true';

    if (isSelectOrCombobox && kind === 'profile') kind = 'select-profile';
    else if (isSelectOrCombobox && kind !== 'memory' && kind !== 'question') kind = 'select-other';

    return {
      el,
      label,
      labelKey: S.normalizeText(label),
      kind,
      profileKey,
      profileValue,
      memoryValue,
      autocomplete,
      sensitive: S.isSensitiveLabel(label),
    };
  }

  /* ------------------------------- dates ------------------------------- */

  /*
   * Date-ish field detection: input[type=date|datetime-local|month],
   * class/placeholder mentioning date/calendar, masked placeholders
   * (mm/dd/yyyy, dd-mm-yy …) or date-question labels (Oracle HCM uses a
   * readOnly masked input with placeholder "mm/dd/yy").
   */
  function isDateField(el) {
    if (!el || el.nodeType !== 1 || el.tagName !== 'INPUT') return false;
    const type = (el.type || '').toLowerCase();
    if (type === 'date' || type === 'datetime-local' || type === 'month') return true;
    const cls = String(el.className || '');
    if (/date|calendar/i.test(cls)) return true;
    const ph = String(el.getAttribute('placeholder') || '');
    if (/(dd|mm|yyyy|yy)[^a-z]*(dd|mm|yyyy|yy)/i.test(ph)) return true;
    const label = (getLabelFor(el) || '').toLowerCase();
    if (/date of birth|birth date|available from|date available|availability date|start date|earliest start|when can you start|graduation date|date you can/i.test(label)) return true;
    return false;
  }

  const MONTH_NAMES = {
    jan: 0, feb: 1, mar: 2, apr: 3, may: 4, jun: 5,
    jul: 6, aug: 7, sep: 8, oct: 9, nov: 10, dec: 11,
  };

  /** Parse a free-form date-ish value into a Date (or null). */
  function parseDateValue(v) {
    const s = String(v == null ? '' : v).trim();
    if (!s) return null;
    if (/^immediately$|^now$|^asap$|^as soon as possible$/i.test(s)) return new Date();
    // ISO yyyy-mm-dd / yyyy/mm/dd
    let m = s.match(/^(\d{4})[-\/](\d{1,2})[-\/](\d{1,2})$/);
    if (m) return new Date(+m[1], +m[2] - 1, +m[3]);
    // yyyy-mm (month precision)
    m = s.match(/^(\d{4})[-\/](\d{1,2})$/);
    if (m) return new Date(+m[1], +m[2] - 1, 1);
    // dd/mm/yyyy or mm/dd/yyyy — resolve ambiguity when possible
    m = s.match(/^(\d{1,2})[-\/](\d{1,2})[-\/](\d{4})$/);
    if (m) {
      const a = +m[1], b = +m[2], y = +m[3];
      if (a > 12) return new Date(y, b - 1, a);      // must be dd/mm
      if (b > 12) return new Date(y, a - 1, b);      // must be mm/dd
      return new Date(y, a - 1, b);                   // default mm/dd
    }
    // dd/mm/yy or mm/dd/yy
    m = s.match(/^(\d{1,2})[-\/](\d{1,2})[-\/](\d{2})$/);
    if (m) {
      const a = +m[1], b = +m[2], y = 2000 + +m[3];
      if (a > 12) return new Date(y, b - 1, a);
      if (b > 12) return new Date(y, a - 1, b);
      return new Date(y, a - 1, b);
    }
    // dd/mm or dd-mm (no year)
    m = s.match(/^(\d{1,2})[-\/](\d{1,2})$/);
    if (m) return new Date(new Date().getFullYear(), +m[2] - 1, +m[1]);
    // mm/yyyy
    m = s.match(/^(\d{1,2})[-\/](\d{4})$/);
    if (m) return new Date(+m[2], +m[1] - 1, 1);
    // "Jan 2026" / "January 15, 2026"
    m = s.match(/^([a-z]{3,9})[ .,-]+(\d{1,2})?[ .,-]+(\d{4})$/i);
    if (m) {
      const mo = MONTH_NAMES[m[1].slice(0, 3).toLowerCase()];
      if (mo != null) return new Date(+m[3], mo, m[2] ? +m[2] : 1);
    }
    const d = new Date(s);
    return isNaN(d.getTime()) ? null : d;
  }

  /**
   * Render `d` in the format the field expects.
   * Order of evidence: explicit `fmt` arg → placeholder mask → input type →
   * mm/dd/yyyy default.
   */
  function formatDateForField(el, d, fmt) {
    const yyyy = String(d.getFullYear());
    const yy = yyyy.slice(2);
    const mm = String(d.getMonth() + 1).padStart(2, '0');
    const dd = String(d.getDate()).padStart(2, '0');
    const type = (el && el.type || '').toLowerCase();
    if (!fmt && type === 'date') return `${yyyy}-${mm}-${dd}`;
    if (!fmt && type === 'datetime-local') return `${yyyy}-${mm}-${dd}T00:00`;
    if (!fmt && type === 'month') return `${yyyy}-${mm}`;
    let mask = fmt || String((el && el.getAttribute('placeholder')) || '');
    if (fmt == null && !mask) {
      // No placeholder — fall back to label hints, then a sane default.
      const label = (getLabelFor(el) || '').toLowerCase();
      mask = /dd[-\/.]mm|mm[-\/.]dd|yyyy/.test(label) ? label.match(/(dd|mm|yyyy|yy)([^a-z]+(dd|mm|yyyy|yy))+/i) : '';
      if (mask && mask[0]) mask = mask[0]; else mask = 'mm/dd/yyyy';
    }
    if (fmt) mask = fmt;
    const sep = (mask.match(/[^a-z]/) || ['/'])[0];
    const parts = mask.toLowerCase().split(/[^a-z]+/).filter(Boolean);
    const val = { dd, mm, yyyy, yy };
    return parts.map((p) => val[p] != null ? val[p] : p).join(sep);
  }

  /**
   * Fill a date/calendar field. Works for native date inputs, masked
   * readOnly inputs (Oracle HCM), and inputs that just need typing.
   */
  function fillDateElement(el, value, fmt) {
    const d = parseDateValue(value);
    if (!d) return false;

    /*
     * A date field accepts exactly one format, and the page does not tell you
     * which until it rejects the wrong one (a masked input keeps "mm/dd/yyyy",
     * a native control empties itself on a bad value, a JS-validated field
     * marks itself invalid). So: try the best guess, READ IT BACK, and fall
     * through the plausible formats only while the field still looks empty.
     */
    const yyyy = String(d.getFullYear());
    const yy = yyyy.slice(2);
    const mm = String(d.getMonth() + 1).padStart(2, '0');
    const dd = String(d.getDate()).padStart(2, '0');
    const candidates = [];
    const push = (s) => { if (s && !candidates.includes(s)) candidates.push(s); };
    push(formatDateForField(el, d, fmt));
    push(`${yyyy}-${mm}-${dd}`);
    push(`${dd}/${mm}/${yyyy}`);
    push(`${mm}/${dd}/${yyyy}`);
    push(`${dd}-${mm}-${yyyy}`);
    push(`${dd}/${mm}/${yy}`);
    push(`${mm}/${dd}/${yy}`);
    push(`${dd} ${['Jan','Feb','Mar','Apr','May','Jun','Jul','Aug','Sep','Oct','Nov','Dec'][d.getMonth()]} ${yyyy}`);

    /* What the field looks like when it took nothing: empty, or still the
     * placeholder mask. Anything else is a value. */
    const maskOf = () => String((el.getAttribute && el.getAttribute('placeholder')) || '').toLowerCase();
    const looksUnfilled = () => {
      const cur = String(el.value == null ? '' : el.value).trim();
      if (!cur) return true;
      const mask = maskOf();
      if (mask && cur.toLowerCase() === mask) return true;
      if (/^(dd|mm|yyyy|yy)([^a-z]+(dd|mm|yyyy|yy))+$/i.test(cur)) return true;
      if (el.validity && el.validity.badInput) return true;
      return false;
    };

    // Declared out here on purpose: the result is returned after the finally
    // block, and a `const` inside the try made that return a ReferenceError
    // ("filledOk is not defined") — every date fill threw instead of filling.
    let filledOk = false;
    setFilling(true);
    try {
      let applied = false;
      for (const str of candidates) {
        try { el.focus(); } catch (_) {}
        setNativeValue(el, str);
        dispatchEvents(el, str);
        if (!looksUnfilled()) { applied = true; break; }
      }
      if (!applied) {
        /* Nothing stuck (a readOnly mask with a dead formatter, a control that
         * only accepts a picker click). Put the best guess back so the user
         * can see what was attempted, and report the truth to the caller —
         * "a date was attempted" is not "a date was filled". */
        setNativeValue(el, candidates[0]);
      }
      filledOk = applied;
      // Close any calendar popup that opened, and blur like a real user.
      setTimeout(() => {
        try {
          const root = ownRoot(el);
          const cal = root.querySelector('.b-calendar, .b-date-picker, .datepicker, [class*="calendar"], [class*="date-picker"]');
          if (cal) {
            const dayBtn = Array.from(cal.querySelectorAll('button, td, div, span')).find(
              (b) => b.textContent && b.textContent.trim() === String(d.getDate()) && (b.offsetParent !== null || b.offsetHeight > 0)
            );
            if (dayBtn) dayBtn.click();
          }
          el.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', keyCode: 27, bubbles: true }));
          el.blur();
        } catch (_) {}
      }, 50);
    } finally {
      setFilling(false);
    }
    return filledOk;
  }

  /* ------------------------------- filling ------------------------------- */

  function setNativeValue(el, value) {
    const proto = el.tagName === 'TEXTAREA' ? HTMLTextAreaElement.prototype : HTMLInputElement.prototype;
    try {
      const desc = Object.getOwnPropertyDescriptor(proto, 'value') ||
        Object.getOwnPropertyDescriptor(HTMLElement.prototype, 'value');
      const setter = desc && desc.set;
      // Clear tracker BEFORE setting so React sees old→new transition.
      const tracker = el._valueTracker;
      if (tracker && tracker.getValue) {
        // Record the current value as "previous" so the change is detectable.
        if (tracker.setValue) tracker.setValue(tracker.getValue());
      } else if (tracker && tracker.setValue) {
        tracker.setValue('');
      }
      if (setter) setter.call(el, value);
      else el.value = value;
    } catch (e) {
      try { el.value = value; } catch (_) {}
    }
  }

  /*
   * A <select> value must be set through HTMLSelectElement's own setter: React
   * (and every framework that patches `value`) tracks the property on the
   * prototype, and assigning `el.value = x` after `selectedIndex` can leave
   * the framework's state on the placeholder while the DOM looks right.
   */
  function setSelectValue(el, optionValue) {
    try {
      const desc = Object.getOwnPropertyDescriptor(HTMLSelectElement.prototype, 'value');
      if (desc && desc.set) desc.set.call(el, optionValue);
      else el.value = optionValue;
    } catch (_) {
      try { el.value = optionValue; } catch (__) {}
    }
  }

  const SYNONYMS = [
    [['yes', 'y', 'true', 'authorized', 'eligible', 'require', 'will require', 'i will', 'i do', 'agreed'], 'yes'],
    [['no', 'n', 'false', 'not authorized', 'ineligible', 'do not require', 'will not require', 'i will not', 'i do not', 'none'], 'no'],
    /* The cities are here so a COUNTRY select still resolves from a CV that
     * stores "Abu Dhabi" — but they must never stand in for each other, which
     * is what CITY_ALIASES guards in matchesOption. */
    [['uae', 'united arab emirates', 'emirates', 'dubai', 'abu dhabi', 'ae', 'are'], 'uae'],
    [['usa', 'us', 'united states', 'united states of america', 'usa'], 'usa'],
    [['uk', 'united kingdom', 'great britain', 'england', 'gb', 'gbr'], 'uk'],
    [['ca', 'canada', 'can'], 'canada'],
    [['de', 'germany', 'deutschland', 'deu'], 'germany'],
    [['ch', 'switzerland', 'che'], 'switzerland'],
    [['sg', 'singapore', 'sgp'], 'singapore'],
    [['au', 'australia', 'aus'], 'australia'],
    [['in', 'india', 'ind'], 'india'],
  ];

  /* Country/region alias groups (non-boolean). */
  const COUNTRY_SYNONYMS = SYNONYMS.filter(([, canon]) => canon !== 'yes' && canon !== 'no');

  /** Exact country-alias canon, or null when the text isn't a listed alias.
   * Used for ≤2-char codes where the fuzzy variant match would be too loose
   * (e.g. "in" canon-matching the status option "In progress"). */
  function countryCanonExact(text) {
    const n = S.normalizeText(text);
    if (!n) return null;
    for (const [variants, canon] of COUNTRY_SYNONYMS) {
      if (variants.includes(n)) return canon;
    }
    return null;
  }

  /**
   * Canonical value of a Yes/No/Country-style option, or null when the text
   * doesn't resolve to one.
   */
  function optionCanon(text) {
    const n = S.normalizeText(text);
    if (!n) return null;
    // Country/region aliases (USA, UK, UAE…) via exact word-ish variant match.
    for (const [variants, canon] of COUNTRY_SYNONYMS) {
      if (variants.some((v) => n === v || n.startsWith(v + ' ') || n.endsWith(' ' + v) || n.includes(' ' + v + ' '))) {
        return canon;
      }
    }
    // Yes/No via negation-aware phrase analysis
    if (/(choose not to|prefer not to|wish not to|decline to|rather not|do not wish|dont wish|do not want|do not choose)/.test(n)) return null;
    if (/\b(no|not|never|without|wont|dont|doesnt|isnt|ineligible|unauthori[sz]ed)\b/.test(n)) return 'no';
    if (/\b(yes|y|true|authorized|eligible|require|will|veteran|disability|agree|am|have)\b/.test(n)) return 'yes';
    return null;
  }

  /*
   * Cities in the UAE synonym group make the country resolvable from a city
   * value — and, without this guard, also made Dubai and Abu Dhabi equal, so a
   * City dropdown could select the wrong city ("no option matched" in one log,
   * a silently wrong city in another). Two different cities never match; a city
   * and a country still do.
   */
  const CITY_ALIASES = new Set([
    'dubai', 'abu dhabi', 'sharjah', 'ajman', 'al ain', 'fujairah',
    'ras al khaimah', 'umm al quwain',
  ]);

  function cityOf(text) {
    const head = String(text == null ? '' : text).split(',')[0];
    const n = S.normalizeText(head);
    return CITY_ALIASES.has(n) ? n : '';
  }

  function matchesOption(optionText, value) {
    const a = S.normalizeText(optionText);
    const b = S.normalizeText(value);
    if (!a || !b) return false;
    if (a === b) return true;
    const cityA = cityOf(optionText);
    const cityB = cityOf(value);
    if (cityA && cityB && cityA !== cityB) return false;
    // Very short values (country codes "AE", option values "-1" → "1")
    // must match EXACTLY — substring matching makes "6 10".includes("1")
    // true and selects the placeholder option. 2-char country codes still
    // alias-match ("CA" ↔ Canada) when both sides are exact group members.
    if (a.length <= 2 || b.length <= 2) {
      const ca = countryCanonExact(a);
      const cb = countryCanonExact(b);
      return !!(ca && cb && ca === cb);
    }
    if (a.includes(b) || b.includes(a)) return true;
    if (a.startsWith(b) || b.startsWith(a)) return true;

    // Synonym sets (e.g. Yes/No, Country codes)
    const ca = optionCanon(a);
    const cb = optionCanon(b);
    if (ca && cb && ca === cb) return true;

    const ta = a.split(' '), tb = b.split(' ');
    const setB = new Set(tb);
    let overlap = 0;
    for (const t of ta) if (setB.has(t)) overlap++;
    const maxLen = Math.max(ta.length, tb.length);
    const minLen = Math.min(ta.length, tb.length);
    return (overlap / maxLen >= 0.4) || (overlap / minLen >= 0.6);
  }

  function dispatchEvents(el, value) {
    try { el.focus(); } catch (_) {}
    try { el.dispatchEvent(new FocusEvent('focus', { bubbles: true, composed: true })); } catch (_) {}
    try {
      el.dispatchEvent(new InputEvent('input', {
        bubbles: true, composed: true,
        inputType: 'insertFromPaste',
        data: typeof value === 'string' ? value : null,
      }));
    } catch (_) {
      try { el.dispatchEvent(new Event('input', { bubbles: true, composed: true })); } catch (__) {}
    }
    try { el.dispatchEvent(new Event('change', { bubbles: true, composed: true })); } catch (_) {}
    try { el.dispatchEvent(new FocusEvent('blur', { bubbles: true, composed: true })); } catch (_) {}
    try { el.blur(); } catch (_) {}
  }

  function isPicker(el) {
    if (!el || !el.getAttribute) return false;
    // Date inputs, time inputs, and calendar controls are not dropdown comboboxes
    if (el.type === 'date' || el.type === 'time' || el.type === 'datetime-local') return false;
    const cls = String(el.className || '');
    if ((/date|calendar/i.test(cls) || /date/i.test(el.placeholder || '')) && !/select|dropdown/i.test(cls)) return false;

    return el.getAttribute('role') === 'combobox' ||
      el.getAttribute('aria-haspopup') === 'listbox' ||
      el.getAttribute('aria-haspopup') === 'true' ||
      /b-select|b-dropdown|select__control|select__input|select__value-container|css-.*-control|dropdown-toggle|chosen-single|chosen-choices|vs__dropdown|ng-select|select2-selection/i.test(cls) ||
      (el.tagName !== 'INPUT' && /select|combo|picker|dropdown/i.test(cls + ' ' + (el.id || ''))) ||
      (el.readOnly && el.tagName === 'INPUT' && /select|combo|picker|dropdown/i.test(cls + (el.id || '')));
  }

  /**
   * Update visible custom UI wrappers (TomSelect on Greenhouse, Select2, Choices.js).
   */
  function updateCustomSelectUI(selectEl, selectedOption) {
    if (!selectEl || !selectedOption) return;
    const parent = selectEl.parentElement || document;

    // 1. TomSelect (Greenhouse)
    const tsWrapper = parent.querySelector('.ts-wrapper') || selectEl.nextElementSibling;
    if (tsWrapper && (tsWrapper.classList.contains('ts-wrapper') || tsWrapper.querySelector('.ts-control'))) {
      const tsControl = tsWrapper.querySelector('.ts-control');
      if (tsControl) {
        const existingItem = tsControl.querySelector('.item');
        if (existingItem) {
          existingItem.textContent = selectedOption.text;
          existingItem.setAttribute('data-value', selectedOption.value);
        } else {
          const input = tsControl.querySelector('input');
          const item = document.createElement('div');
          item.className = 'item';
          item.setAttribute('data-value', selectedOption.value);
          item.textContent = selectedOption.text;
          if (input) tsControl.insertBefore(item, input);
          else tsControl.appendChild(item);
        }
        tsWrapper.classList.add('has-items');
      }
      const tsOpt = tsWrapper.querySelector(`.ts-dropdown .option[data-value="${CSS.escape(selectedOption.value)}"]`);
      if (tsOpt) {
        tsOpt.classList.add('selected', 'active');
      }
    }

    // 2. Select2
    const s2Container = parent.querySelector('.select2-container') || selectEl.nextElementSibling;
    if (s2Container && s2Container.classList.contains('select2-container')) {
      const rendered = s2Container.querySelector('.select2-selection__rendered');
      if (rendered) {
        rendered.textContent = selectedOption.text;
        rendered.title = selectedOption.text;
      }
    }

    // 3. Choices.js
    const choicesWrapper = selectEl.closest('.choices');
    if (choicesWrapper) {
      const item = choicesWrapper.querySelector('.choices__item--selectable');
      if (item) {
        item.textContent = selectedOption.text;
        item.setAttribute('data-value', selectedOption.value);
      }
    }
  }

  /*
   * ---------------------------- async pickers ----------------------------
   *
   * A custom combobox is asynchronous by nature: the menu mounts after a click
   * (often in a portal), and a country/typeahead list is fetched from the
   * server only once you type. The synchronous path below tries once and gives
   * up, which is why dropdowns "were not filled": the option existed 120 ms
   * later, after the run had moved on to the next field.
   *
   * These helpers wait for the list, type to filter it, click the matching
   * option, and then READ THE CONTROL BACK — a pick only counts when the
   * control shows the option, never because a click was dispatched.
   */
  const PICKER_WAIT_MS = 1600;
  const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

  const OPTION_SELECTORS = [
    '[role="listbox"] [role="option"]',
    '[role="option"]',
    'ul[role="listbox"] > li',
    '.select__menu [role="option"]',
    '.select__option',
    '[class*="option-item"]',
    '[class*="dropdown-item"]',
    '[class*="menu-item"]',
    '[class*="select-option"]',
    '[class*="select__option"]',
    '.b-select__option',
    '.b-dropdown__item',
    '.b-menu-item',
    '.ts-dropdown .option',
    '.chosen-results li.active-result',
    '.chosen-results li',
    '.vs__dropdown-option',
    '.ng-option',
    '.select2-results__option',
    '[data-qa*="option"]',
    '[data-testid*="option"]',
    'div[data-radix-popper-content-wrapper] [role="option"]',
  ];

  /** Every visible option-like element on the page, portals and shadow roots
   * included, with the text a user would read. */
  function visibleOptions() {
    const out = [];
    const seen = new Set();
    let roots = [document];
    try { roots = [document, ...collectRoots(document)]; } catch (_) { /* older build */ }
    for (const scope of roots) {
      for (const sel of OPTION_SELECTORS) {
        let nodes = [];
        try { nodes = Array.from(scope.querySelectorAll(sel)); } catch (_) { continue; }
        for (const n of nodes) {
          if (seen.has(n)) continue;
          const visible = n.offsetParent !== null || n.offsetHeight > 0;
          if (!visible) continue;
          const text = String(n.textContent || n.innerText || '').replace(/\s+/g, ' ').trim();
          if (!text || text.length > 120) continue;
          seen.add(n);
          out.push({ el: n, text });
        }
      }
    }
    return out;
  }

  /* react-select writes the chosen label into `.select__single-value` and
   * CLEARS its search input after a pick, so the input's value is no proof. */
  const CHOSEN_VALUE_SELECTORS = [
    '.select__single-value',
    '[class*="single-value" i]',
    '[class*="singlevalue" i]',
    '[class*="singleValue"]',
    '.ts-control .item',
    '.select2-selection__rendered',
    '.chosen-single span',
    '.chosen-choices .search-choice span',
    '.vs__selected',
    '.ng-value',
    '[class*="multi-value"]',
  ];

  function cleanText(node) {
    return String((node && node.textContent) || '').replace(/\s+/g, ' ').trim();
  }

  /**
   * The element a design-system picker opens from. react-select's wrapper is
   * `.select__control` — note the underscores, so a `-control` pattern missed
   * it entirely — and emotion renders `css-xxxxx-control`.
   */
  function pickerControl(el) {
    if (!el || !el.closest) return null;
    let ctl = null;
    try { ctl = el.closest('.select__control, [class*="__control" i], [class*="-control" i], [class*="control" i][class*="select" i]'); } catch (_) { ctl = null; }
    if (ctl && ctl !== el) return ctl;
    const parent = el.parentElement;
    if (parent && parent !== el && parent.tagName !== 'BODY') return parent;
    return null;
  }

  /**
   * The value the picker has COMMITTED — never the query we typed into its
   * search box. Reading `input.value` on a react-select reports "empty" right
   * after a successful pick, because the component clears that box and renders
   * the choice in `.select__single-value`.
   */
  function pickerChosenText(el) {
    if (!el) return '';
    if (el.tagName === 'SELECT') {
      const o = el.options && el.selectedIndex >= 0 ? el.options[el.selectedIndex] : null;
      return o ? String(o.textContent || '').trim() : '';
    }
    const scope = pickerControl(el) || el;
    for (const sel of CHOSEN_VALUE_SELECTORS) {
      let node = null;
      try { node = scope.querySelector ? scope.querySelector(sel) : null; } catch (_) { continue; }
      if (!node) continue;
      const visible = node.offsetParent !== null || (node.getClientRects && node.getClientRects().length > 0);
      if (!visible) continue;
      const t = cleanText(node);
      if (t) return t;
    }
    if (el.tagName === 'INPUT' || el.tagName === 'TEXTAREA') return '';
    return cleanText(el);
  }

  /**
   * What the control currently SHOWS (not what a hidden input holds). This is
   * the only trustworthy success signal for a custom select.
   */
  function comboboxText(el) {
    if (!el) return '';
    if (el.tagName === 'SELECT') {
      const o = el.options[el.selectedIndex];
      return o ? String(o.textContent || '').trim() : '';
    }
    /* A hidden/wrapped <select> is the real state for TomSelect, Select2 and
     * most design-system selects — check it before the cosmetic layer. */
    try {
      const holder = el.closest && el.closest('.ts-wrapper, .select2, .choices, [class*="select-container"], [class*="select-wrapper"]');
      const linked = holder && holder.querySelector('select');
      if (linked && linked.selectedIndex >= 0 && linked.options[linked.selectedIndex]) {
        return String(linked.options[linked.selectedIndex].textContent || '').trim();
      }
    } catch (_) {}
    if (el.tagName === 'INPUT') {
      const typed = String(el.value || '').trim();
      if (typed) return typed;
      return pickerChosenText(el);
    }
    const active = el.getAttribute && el.getAttribute('aria-activedescendant');
    if (active) {
      const root = ownRoot(el);
      const node = (root.getElementById && root.getElementById(active)) || document.getElementById(active);
      if (node) return String(node.textContent || '').replace(/\s+/g, ' ').trim();
    }
    return String(el.textContent || '').replace(/\s+/g, ' ').trim();
  }

  /** Type into a typeahead without the blur that would close its menu. */
  function typeInto(el, value) {
    setNativeValue(el, value);
    try { el.focus(); } catch (_) {}
    try { el.dispatchEvent(new Event('focus', { bubbles: true })); } catch (_) {}
    try { el.dispatchEvent(new KeyboardEvent('keydown', { key: 'a', bubbles: true })); } catch (_) {}
    try {
      el.dispatchEvent(new InputEvent('input', { bubbles: true, composed: true, inputType: 'insertText', data: value }));
    } catch (_) {
      try { el.dispatchEvent(new Event('input', { bubbles: true })); } catch (__) {}
    }
    try { el.dispatchEvent(new KeyboardEvent('keyup', { key: 'a', bubbles: true })); } catch (_) {}
  }

  /** Click an option the way a user does — pointer, mouse, then click. */
  function clickOption(node) {
    try { node.scrollIntoView && node.scrollIntoView({ block: 'nearest' }); } catch (_) {}
    try { node.focus && node.focus(); } catch (_) {}
    try { node.dispatchEvent(new PointerEvent('pointerdown', { bubbles: true, cancelable: true })); } catch (_) {}
    try { node.dispatchEvent(new MouseEvent('mousedown', { bubbles: true, cancelable: true })); } catch (_) {}
    try { node.dispatchEvent(new MouseEvent('mouseup', { bubbles: true, cancelable: true })); } catch (_) {}
    try { node.click(); } catch (_) {}
  }

  /** Fire the start of a full, primary-button mouse sequence on a node. */
  function mouseSequence(node) {
    try {
      node.dispatchEvent(new PointerEvent('pointerdown', { bubbles: true, cancelable: true, button: 0, buttons: 1 }));
    } catch (_) {}
    try {
      node.dispatchEvent(new MouseEvent('mousedown', { bubbles: true, cancelable: true, button: 0, buttons: 1 }));
    } catch (_) {}
  }

  /**
   * Open a design-system picker from its control, the way a real click does.
   * react-select opens its menu from a mousedown on `.select__control` and
   * IGNORES one whose target is the inner <input> (`event.target.tagName ===
   * 'INPUT'` returns early). Dispatching only on the input is why the live
   * Greenhouse "Country" picker never opened while it showed a known value.
   */
  function openPickerControl(control, el) {
    if (!control) return;
    mouseSequence(control);
    if (el && el !== control) {
      mouseSequence(el);
      /* An ARIA combobox on a div/button opens on `click`, not on the
       * mousedown a react-select listens for. An <input> is never clicked:
       * react-select ignores that and it would only move the caret. */
      if (el.tagName !== 'INPUT') {
        try { el.dispatchEvent(new MouseEvent('mouseup', { bubbles: true, cancelable: true, button: 0 })); } catch (_) {}
        try { el.click(); } catch (_) {}
      }
    }
    try {
      control.dispatchEvent(new MouseEvent('mouseup', { bubbles: true, cancelable: true, button: 0 }));
    } catch (_) {}
  }

  /** Second way in: the dropdown arrow, or ArrowDown on the focused input. */
  function openPickerAlt(el, input, control) {
    let ind = null;
    try { ind = (control || el).querySelector('[class*="indicator" i], [class*="arrow" i]'); } catch (_) { ind = null; }
    if (ind) {
      mouseSequence(ind);
      try { ind.dispatchEvent(new MouseEvent('mouseup', { bubbles: true, cancelable: true, button: 0 })); } catch (_) {}
    }
    if (input) {
      try { input.focus(); } catch (_) {}
      try {
        input.dispatchEvent(new KeyboardEvent('keydown', { key: 'ArrowDown', keyCode: 40, which: 40, bubbles: true }));
      } catch (_) {}
    }
    if (!ind && control) {
      mouseSequence(control);
      try { control.click(); } catch (_) {}
    }
  }

  /**
   * Async, verified fill for a custom combobox. Returns true only when the
   * control displays the value afterwards.
   */
  async function fillCustomComboboxAsync(el, value) {
    const v = String(value == null ? '' : value);
    if (!el || !v) return false;
    if (matchesOption(comboboxText(el), v)) return true;

    setFilling(true);
    try {
      /* A typeahead needs the text BEFORE the list can have the option: the
       * word you type is the query the server filters on. */
      const input = el.tagName === 'INPUT' ? el : el.querySelector('input:not([type="hidden"])');
      const control = pickerControl(el);

      /* Wait for the menu. It may be a portal rendered a frame later, or a
       * fetch that takes a few hundred milliseconds. */
      const waitForOptions = async (ms) => {
        const deadline = Date.now() + ms;
        for (;;) {
          const found = visibleOptions();
          if (found.length) return found;
          if (Date.now() >= deadline) return [];
          await sleep(70);
        }
      };

      /* Step 1 — open it from the control, which is where react-select, MUI,
       * Radix and the ARIA pickers all listen. */
      let options = [];
      if (control) {
        openPickerControl(control, el);
      } else {
        mouseSequence(el);
        try { el.click(); } catch (_) {}
      }
      options = await waitForOptions(800);

      /* "No options" is a notice, not a choice. */
      const matchIn = (list) => list.find((o) => matchesOption(o.text, v) && !/^no (options|results|matches)/i.test(o.text));
      let match = matchIn(options);

      /* Step 2 — an async typeahead (Greenhouse "Location") loads its list only
       * after a query is typed; typing also filters a long country list. */
      let typed = '';
      if (!match && input && !input.readOnly && !input.disabled) {
        typeInto(input, v);
        typed = String(input.value || '');
        options = await waitForOptions(PICKER_WAIT_MS);
        match = matchIn(options);
      }

      /* Step 3 — last resort: the dropdown arrow, or ArrowDown, because a
       * react-select that is already focused opens only from those. */
      if (!match) {
        openPickerAlt(el, input, control);
        options = await waitForOptions(900);
        match = matchIn(options);
      }
      if (!match) return false;

      clickOption(match.el);

      /*
       * Read it back. The menu closing is not proof; the control's committed
       * value is. For a react-select that is `.select__single-value` — its
       * search input is cleared by the pick, so `input.value` alone always
       * said "empty" and a successful pick was logged as a miss.
       */
      for (let i = 0; i < 18; i++) {
        await sleep(60);
        if (matchesOption(pickerChosenText(el), v)) return true;
        /* A plain typeahead keeps the answer in its own input. Accept that
         * only when the text is not just the query we typed ourselves. */
        const inInput = String((el.tagName === 'INPUT' ? el.value : (input && input.value)) || '').trim();
        if (inInput && inInput !== typed && matchesOption(inInput, v)) return true;
      }
      return false;
    } finally {
      setFilling(false);
    }
  }

  /* --------------------------- realistic typing --------------------------- */
  /*
   * A real application is typed, not pasted. A form that receives the whole
   * answer in one input event looks like a bot to every anti-fraud signal and
   * leaves the site's own live validation (character counters, React state,
   * "minimum 20 characters" hints) in a state a real user never sees. These
   * helpers write one character at a time with human timing, so the page sees
   * the same event stream it sees from a person at a keyboard.
   *
   * They are opt-in (autopilot.humanize, on by default) and only used where the
   * caller can await. Numbers, dates, selects and pickers keep the exact path
   * they already have — typing `2024-01-01` into a masked calendar is slower and
   * less reliable, not more human.
   */
  const TYPE_MIN_MS = 2;
  const TYPE_MAX_MS = 7;
  const TYPE_BUDGET_MS = 2500;
  const sleepMs = (ms) => new Promise((r) => setTimeout(r, ms));

  function isTypeable(el) {
    if (!el || !el.tagName) return false;
    if (el.disabled || el.readOnly) return false;
    if (el.tagName === 'TEXTAREA') return true;
    if (el.tagName !== 'INPUT') return false;
    const t = String(el.type || 'text').toLowerCase();
    return ['text', 'email', 'tel', 'url', 'search', ''].includes(t);
  }

  /* A plausible neighbour key: the kind of slip a person makes and then fixes. */
  const NEIGHBOURS = { a: 's', b: 'v', c: 'x', d: 'f', e: 'r', f: 'g', g: 'h', h: 'j', i: 'o', j: 'k', k: 'l', l: 'k', m: 'n', n: 'm', o: 'p', p: 'o', q: 'w', r: 't', s: 'd', t: 'y', u: 'i', v: 'c', w: 'e', x: 'z', y: 'u', z: 'x' };

  function caretToEnd(el) {
    try { el.setSelectionRange(el.value.length, el.value.length); } catch (_) {}
  }

  function keyEvents(el, ch) {
    try {
      el.dispatchEvent(new KeyboardEvent('keydown', { key: ch, bubbles: true, cancelable: true }));
    } catch (_) {}
    try {
      el.dispatchEvent(new KeyboardEvent('keypress', { key: ch, charCode: ch.length === 1 ? ch.charCodeAt(0) : 0, bubbles: true, cancelable: true }));
    } catch (_) {}
    try {
      el.dispatchEvent(new InputEvent('beforeinput', { bubbles: true, cancelable: true, inputType: 'insertText', data: ch }));
    } catch (_) {}
  }

  /*
   * Type `value` into `el` like a person: click in, one character at a time,
   * a pause after punctuation, an occasional slip corrected with Backspace.
   * Returns true only when the field ends up holding the value.
   */
  async function typeHuman(el, value) {
    if (!isTypeable(el)) return false;
    const v = String(value == null ? '' : value);
    if (!v) return false;
    /* A one-line input takes one line (same rule as fillElement). */
    if (el.tagName === 'INPUT' && v.indexOf('\n') !== -1) return false;

    try { el.scrollIntoView({ block: 'center', behavior: 'smooth' }); } catch (_) {}
    await sleepMs(10 + Math.random() * 20);
    try { el.focus(); } catch (_) {}
    try {
      const r = el.getBoundingClientRect();
      const opts = { bubbles: true, cancelable: true, view: window, clientX: r.left + r.width * (0.25 + Math.random() * 0.5), clientY: r.top + r.height / 2 };
      el.dispatchEvent(new MouseEvent('mouseover', opts));
      el.dispatchEvent(new MouseEvent('mousemove', opts));
      el.dispatchEvent(new MouseEvent('mousedown', opts));
      el.dispatchEvent(new MouseEvent('mouseup', opts));
      el.dispatchEvent(new MouseEvent('click', opts));
    } catch (_) {}

    setFilling(true);
    const started = Date.now();
    try {
      /* Start from empty, the way a person clears a box before typing. */
      if (String(el.value || '')) {
        setNativeValue(el, '');
        try { el.dispatchEvent(new InputEvent('input', { bubbles: true, inputType: 'deleteContentBackward', data: null })); } catch (_) {}
      } else if (el.isContentEditable) {
        el.textContent = '';
      }
      let typedText = '';
      const chars = Array.from(v);
      for (let i = 0; i < chars.length; i++) {
        const ch = chars[i];
        keyEvents(el, ch);
        /*
         * A slip, then the Backspace that fixes it (~2% of letters) — only in a
         * long text answer. In a short one ("No", "6", a name) a slip that the
         * page's own handler eats leaves "Np" in the box.
         */
        const slip = v.length >= 14 && /[a-z]/i.test(ch) && Math.random() < 0.02;
        if (slip) {
          const wrong = NEIGHBOURS[ch.toLowerCase()] || ch;
          typedText += wrong;
          setNativeValue(el, typedText);
          caretToEnd(el);
          try { el.dispatchEvent(new InputEvent('input', { bubbles: true, inputType: 'insertText', data: wrong })); } catch (_) {}
          await sleepMs(5 + Math.random() * 10);
          typedText = typedText.slice(0, -1);
          setNativeValue(el, typedText);
          caretToEnd(el);
          try { el.dispatchEvent(new InputEvent('input', { bubbles: true, inputType: 'deleteContentBackward', data: null })); } catch (_) {}
          try { el.dispatchEvent(new KeyboardEvent('keydown', { key: 'Backspace', bubbles: true })); } catch (_) {}
        }
        typedText += ch;
        setNativeValue(el, typedText);
        caretToEnd(el);
        try { el.dispatchEvent(new InputEvent('input', { bubbles: true, inputType: 'insertText', data: ch })); } catch (_) {}

        /* Timing: a small pause between keys, a longer one at a word break or
         * the end of a sentence, and a thinking pause on a new line. */
        let wait = TYPE_MIN_MS + Math.random() * (TYPE_MAX_MS - TYPE_MIN_MS);
        if (ch === ' ') wait += 1 + Math.random() * 4;
        if (/[.,;:!?]/.test(ch)) wait += 5 + Math.random() * 12;
        if (ch === '\n') wait += 10 + Math.random() * 20;
        if (i > 0 && i % 28 === 0) wait += 5 + Math.random() * 12;
        if (Date.now() - started > TYPE_BUDGET_MS) {
          /*
           * A long answer (a pasted CV, a 3,000-word cover letter) would take
           * minutes character by character. Human timing has been paid for by
           * now: put the rest in at once and stop dispatching one event per
           * character, which used to hold a whole run at this step.
           */
          setNativeValue(el, v);
          caretToEnd(el);
          try { el.dispatchEvent(new InputEvent('input', { bubbles: true, inputType: 'insertText', data: v.slice(i) })); } catch (_) {}
          break;
        }
        if (wait > 0) await sleepMs(wait);
      }
      try { el.dispatchEvent(new Event('change', { bubbles: true, composed: true })); } catch (_) {}
      try { el.blur(); } catch (_) {}
      const ok = String(el.value || '').trim() === v.trim() || (el.isContentEditable && String(el.textContent || '').trim() === v.trim());
      if (ok) Log.ok(`typeHuman: typed ${v.length} char(s) into ${el.tagName}`);
      else Log.skip(`typeHuman: the field holds "${String(el.value || '').slice(0, 40)}" instead of the answer`);
      return ok;
    } catch (_) {
      return false;
    } finally {
      setFilling(false);
    }
  }

  /*
   * A click where a person would click: the button is scrolled into view, the
   * pointer moves onto a random point inside it, presses and releases, and only
   * then does the element's own click handler run. LinkedIn's Easy Apply and
   * every React/Vue form listen for the pointer sequence, so a bare .click()
   * leaves their pressed state and analytics untouched — one of the signals a
   * site uses to tell a script from a person.
   */
  function humanClick(el) {
    if (!el) return false;
    try { el.scrollIntoView({ block: 'center', behavior: 'smooth' }); } catch (_) {}
    let r = null;
    try { r = el.getBoundingClientRect(); } catch (_) {}
    const x = r ? r.left + r.width * (0.3 + Math.random() * 0.4) : 0;
    const y = r ? r.top + r.height * (0.35 + Math.random() * 0.3) : 0;
    const base = { bubbles: true, cancelable: true, view: window, clientX: x, clientY: y, screenX: x, screenY: y };
    const fire = (type, extra) => {
      try {
        const Ctor = /^pointer/.test(type) && typeof PointerEvent === 'function' ? PointerEvent : MouseEvent;
        el.dispatchEvent(new Ctor(type, Object.assign({}, base, extra || {})));
      } catch (_) {}
    };
    fire('pointerover', { pointerId: 1, pointerType: 'mouse', isPrimary: true });
    fire('mouseover');
    fire('pointermove', { pointerId: 1, pointerType: 'mouse', isPrimary: true });
    fire('mousemove');
    fire('pointerdown', { pointerId: 1, pointerType: 'mouse', isPrimary: true, buttons: 1, pressure: 0.5 });
    fire('mousedown', { buttons: 1 });
    try { el.focus(); } catch (_) {}
    fire('pointerup', { pointerId: 1, pointerType: 'mouse', isPrimary: true, buttons: 0 });
    fire('mouseup', { buttons: 0 });
    try {
      if (typeof el.click === 'function') {
        el.click();
        return true;
      }
    } catch (_) {}
    fire('click', { detail: 1 });
    return true;
  }

  /**
   * The async twin of fillElement, for the paths that can await (fillLocal and
   * therefore autopilot + popup). Two things it fixes over the sync version:
   * the picker is awaited and verified, and the date is retried in the other
   * plausible formats when the field rejects the first one. Everything else is
   * exactly fillElement — there is one implementation per control type.
   *
   * opts.human: type into plain text fields one character at a time (a real
   * application looks typed). Falls back to the normal fill if typing did not
   * leave the value in place, so speed or a masked field can never lose an
   * answer.
   */
  async function fillElementAsync(el, value, opts) {
    if (!el) return false;
    /* Dates are handled by fillElement first (see its comment); only a genuine
     * combobox — not one that happens to open a calendar — is awaited here. */
    if (el.tagName !== 'SELECT' && isPicker(el) && !isDateField(el)) {
      const ok = await fillCustomComboboxAsync(el, value);
      if (!ok) Log.skip('picker SKIP: no option matched ' + JSON.stringify(String(value).slice(0, 60)));
      return ok;
    }
    if (opts && opts.human && isTypeable(el) && !isCaptchaField(el) && !isDateField(el)) {
      const typed = await typeHuman(el, value);
      if (typed) return true;
      /*
       * Typing did not leave the answer in the box (a slip, a mask, a
       * maxlength). Write it properly instead of reporting success: a real
       * LinkedIn application kept the slip "Np" this way.
       */
      Log.skip(`typeHuman ended wrong — setting "${String(value).slice(0, 40)}" directly`);
      return fillElement(el, value);
    }
    return fillElement(el, value);
  }

  /**
   * Try to find and click an option for custom comboboxes (HiBob, React-Select, Radix, ARIA listbox, Greenhouse Location).
   */
  function fillCustomCombobox(el, value) {
    const v = String(value == null ? '' : value);
    if (!v) return false;

    // 1. If combobox already has matching text, don't re-click
    const curText = S.normalizeText(el.textContent || el.value || '');
    if (matchesOption(curText, v)) return true;

    setFilling(true);

    // 2. If element is an input (e.g. Greenhouse Location city input)
    if (el.tagName === 'INPUT') {
      setNativeValue(el, v);
      dispatchEvents(el, v);

      // Auto-click suggestions if an autocomplete list appears
      setTimeout(() => {
        const root = ownRoot(el);
        const suggestionSelectors = [
          '.location-autocomplete__suggestions li',
          '.pac-container .pac-item',
          '[role="listbox"] [role="option"]',
          '.suggestions li',
          '.ts-dropdown .option',
        ];
        for (const sel of suggestionSelectors) {
          const items = root.querySelectorAll(sel);
          if (items && items.length > 0) {
            for (const item of items) {
              if (matchesOption(item.textContent, v) || (item.textContent && item.textContent.toLowerCase().includes('abu dhabi'))) {
                item.click();
                break;
              }
            }
            break;
          }
        }
      }, 350);

      setFilling(false);
      return true;
    }

    // 3. Open it from the control a real click lands on (react-select ignores
    //    a mousedown whose target is its inner input).
    try {
      el.focus();
      const control = pickerControl(el);
      if (control) openPickerControl(control, el);
      else { el.click(); mouseSequence(el); }
    } catch (e) {}

    // 4. Search for the opened listbox / dropdown container in document or shadow root
    const root = ownRoot(el);
    const candidateScopes = [root, document];
    const selectors = [
      '[role="listbox"] [role="option"]',
      '[role="option"]',
      'ul[role="listbox"] > li',
      '.select__menu [role="option"]',
      '.select__option',
      '[class*="option-item"]',
      '[class*="dropdown-item"]',
      '[class*="menu-item"]',
      '[class*="select-option"]',
      '[class*="select__option"]',
      '.b-select__option',
      '.b-dropdown__item',
      '.b-menu-item',
      '[data-qa*="option"]',
      '[data-testid*="option"]',
      'div[data-radix-popper-content-wrapper] [role="option"]',
    ];

    function trySelectOption() {
      for (const s of candidateScopes) {
        for (const sel of selectors) {
          const optionEls = Array.from(s.querySelectorAll(sel)).filter((o) => o.offsetParent !== null || o.offsetHeight > 0);
          if (optionEls.length) {
            const match = optionEls.find((o) => matchesOption(o.textContent || o.innerText, v));
            if (match) {
              match.focus && match.focus();
              match.dispatchEvent(new MouseEvent('mousedown', { bubbles: true, cancelable: true }));
              match.click();
              match.dispatchEvent(new MouseEvent('mouseup', { bubbles: true, cancelable: true }));
              setFilling(false);
              return true;
            }
          }
        }
      }
      return false;
    }

    if (trySelectOption()) return true;

    // Retry after next tick / animation when dropdown mounts in portal, or
    // renders lazily inside ANY open shadow root on the page (some design
    // systems portal the menu into a shadow host away from the trigger).
    setTimeout(trySelectOption, 60);
    setTimeout(trySelectOption, 200);
    setTimeout(() => {
      const roots = [document, ...collectRoots(document)];
      for (const scope of roots) {
        const optionEls = Array.from(scope.querySelectorAll(selectors.join(', ')))
          .filter((o) => o.offsetParent !== null || o.offsetHeight > 0);
        const match = optionEls.find((o) => matchesOption(o.textContent || o.innerText, v));
        if (match) {
          match.click();
          break;
        }
      }
    }, 350);

    setFilling(false);
    return false;
  }

  /*
   * CAPTCHA plumbing. Sites render a hidden `g-recaptcha-response` textarea (and
   * hCaptcha/Turnstile equivalents) that the challenge widget writes a token
   * into. Typing our own value there is useless at best — the token is verified
   * server-side — and at worst it looks like tampering and gets the application
   * rejected. These fields are never collected and never filled.
   */
  const CAPTCHA_SIG_RE = /(g-recaptcha-response|grecaptcha|g-recaptcha|hcaptcha|h-captcha|cf-turnstile|turnstile|recaptcha-token|arkose|funcaptcha)/i;
  function isCaptchaField(el) {
    if (!el) return false;
    const sig = [el.id, el.name, typeof el.className === 'string' ? el.className : '',
      el.getAttribute && el.getAttribute('data-sitekey')].filter(Boolean).join(' ');
    return CAPTCHA_SIG_RE.test(sig);
  }

  /**
   * A control whose options don't exist until the list is opened and populated
   * from the server (BambooHR/Fabric country selects, some Workday pickers).
   * Filling cannot succeed synchronously, so callers report it as "pick this by
   * hand" instead of a failure — it is a page that hasn't loaded options, not a
   * value the app got wrong.
   */
  function isLazyPicker(el) {
    if (!el) return false;
    if (el.tagName === 'SELECT') {
      const opts = el.options ? el.options.length : 0;
      if (opts > 1) return false;
      // A single blank placeholder option is the same thing as zero.
      if (opts === 0) return true;
      return !String(el.options[0].textContent || '').trim();
    }
    return isPicker(el) && getAvailableOptions(el).length === 0;
  }

  /**
   * Fill a single element. Returns true when a value was applied.
   */
  function fillElement(el, value) {
    const v = String(value == null ? '' : value);
    const tag = el ? el.tagName : 'null';
    const dbg = `[JAF] fillElement(${tag} id="${el && el.id}" name="${el && el.name}")`;

    /* Defence in depth for password fields: this function logs the value it set,
     * and a credential fill must never leave the password in a log line (the
     * log ring buffer is stored in chrome.storage.local). The caller also wraps
     * the fill in JafLog.withRedaction(). */
    const isSecret = !!(el && el.type === 'password');
    const show = (x) => (isSecret ? '[redacted]' : x);

    if (!v) { Log.skip(dbg + ' SKIP: empty value'); return false; }
    if (!el) { Log.skip(dbg + ' SKIP: null element'); return false; }
    /* A one-line input takes one line. Guarding here covers every writer, so a
     * verbose model answer (a paragraph stitched from the CV header) can never
     * end up in a 60-character address box. Textareas are untouched. */
    if (el.tagName === 'INPUT' && v.indexOf('\n') !== -1) {
      Log.skip(dbg + ' SKIP: multi-line value will not fit a one-line field');
      return false;
    }
    if (el.disabled) { Log.skip(dbg + ' SKIP: element is disabled'); return false; }
    if (isCaptchaField(el)) { Log.skip(dbg + ' SKIP: CAPTCHA response field — never filled'); return false; }

    /*
     * Dates first. A date control often also carries aria-haspopup (it opens a
     * calendar), so testing "picker" first sent it down the dropdown path,
     * looked for a list of options that never existed, and reported a failure
     * while the calendar sat there untouched. A `<select>` of months is the one
     * date-ish control that is genuinely a list, and it is excluded here.
     */
    // Date fields (incl. Oracle's masked readOnly inputs) get their own path.
    if (isDateField(el)) {
      const parsed = parseDateValue(v) != null;
      const ok = fillDateElement(el, v);
      if (!ok && !parsed) Log.skip(dbg + ' SKIP: could not parse date value ' + JSON.stringify(v));
      else if (!ok) Log.skip(dbg + ' SKIP: date field rejected ' + JSON.stringify(v) + ' in every format (it is still empty)' + (el.readOnly ? ' — the field is readOnly, pick it with the page\'s own calendar' : ''));
      else Log.ok(dbg + ' OK DATE: set to "' + show(el.value) + '"');
      return ok;
    }

    if (isPicker(el) && el.tagName !== 'SELECT') {
      const ok = fillCustomCombobox(el, v);
      if (!ok) Log.skip(dbg + ' SKIP: custom combobox — no matching option for ' + JSON.stringify(v));
      return ok;
    }

    if (el.readOnly && !/date|calendar/i.test(el.className || '')) { Log.skip(dbg + ' SKIP: element is readOnly'); return false; }

    // Checkbox reached through the generic path — treat it as a single-box
    // group so Yes/true/check and No/false/uncheck both work.
    if (el.type === 'checkbox') {
      return fillCheckboxGroup({ boxes: [{ el, text: getCheckboxOptionText(el) }] }, v);
    }
    // Lone radio (no group context available) — check it when the answer is
    // truthy/yes or matches its own option text.
    if (el.type === 'radio') {
      const t = radioOptionText(el);
      if (matchesOption(t, v) || normalizeBoolAnswer(v) === 'Yes') {
        setFilling(true);
        el.click();
        el.dispatchEvent(new Event('change', { bubbles: true }));
        setFilling(false);
        return true;
      }
      Log.skip(dbg + ' SKIP: radio does not match "' + v.slice(0, 40) + '"');
      return false;
    }

    if (el.tagName === 'SELECT') {
      /* A multi-select holds several answers ("Yes, No" or "Excel, Word").
       * Tick every option that matches one of the comma-separated answers. */
      if (el.multiple) {
        const wants = String(v).split(/\s*[,;|]\s*/).map((s) => s.trim()).filter(Boolean);
        const picks = [];
        for (const w of wants.length ? wants : [v]) {
          const o = Array.from(el.options).find(
            (opt) => matchesOption(opt.textContent || opt.text || '', w) || matchesOption(opt.value, w)
          );
          if (o && !picks.includes(o)) picks.push(o);
        }
        if (!picks.length) {
          Log.skip(dbg + ' SKIP: multi-select — no option matches "' + String(v).slice(0, 80) + '"');
          return false;
        }
        setFilling(true);
        try {
          for (const o of el.options) o.selected = picks.includes(o);
          dispatchEvents(el, picks[0].value);
        } finally {
          setFilling(false);
        }
        Log.ok(dbg + ' OK multi-select: ' + picks.map((o) => o.text).join(', '));
        return true;
      }
      let opt = Array.from(el.options).find((o) => matchesOption(o.textContent || o.text, v) || matchesOption(o.value, v));
      if (!opt) {
        const opts = Array.from(el.options).map((o) => (o.textContent || o.text || '').trim());
        Log.skip(dbg + ' SKIP: SELECT — no option matches "' + v + '". Available: ' + opts.join(' | ').slice(0, 200));
        return false;
      }
      setFilling(true);
      try {
        const prev = el.value;
        const tracker = el._valueTracker;
        if (tracker && tracker.getValue) {
          if (tracker.setValue) tracker.setValue(tracker.getValue());
        } else if (tracker && tracker.setValue) {
          tracker.setValue(prev);
        }
        el.selectedIndex = opt.index;
        setSelectValue(el, opt.value);
        dispatchEvents(el, opt.value);
        updateCustomSelectUI(el, opt);
      } finally {
        setFilling(false);
      }
      Log.ok(dbg + ' OK SELECT: "' + opt.text + '" for value "' + v + '"');
      return true;
    }

    setFilling(true);
    try {
      if (el.isContentEditable || el.getAttribute('contenteditable') != null) {
        el.focus();
        try {
          if (!document.execCommand('insertText', false, v)) {
            el.textContent = v;
          }
        } catch (_) {
          el.textContent = v;
        }
      } else if (el.type === 'number') {
        // Only extract a number from SHORT values ("6", "20,000 AED"). A
        // long blob (work-history text) would yield a bogus year like 2024.
        const numMatch = v.length <= 40 ? v.match(/\d+(\.\d+)?/) : null;
        if (!numMatch) { Log.skip(dbg + ' SKIP: number input, no clean number in ' + JSON.stringify(v.slice(0, 60))); setFilling(false); return false; }
        setNativeValue(el, numMatch[0]);
      } else if (el.type === 'range') {
        const num = parseFloat(v.replace(/[^0-9.]/g, ''));
        if (isNaN(num)) { Log.skip(dbg + ' SKIP: range input, no number in value'); setFilling(false); return false; }
        setNativeValue(el, String(Math.min(Math.max(num, parseFloat(el.min || 0)), parseFloat(el.max || 100))));
      } else if (el.type === 'tel') {
        // Tel inputs: strip formatting spaces that strict validators reject.
        setNativeValue(el, v.trim());
      } else {
        setNativeValue(el, v);
      }
      dispatchEvents(el, v);
    } catch (err) {
      Log.error(dbg + ' ERROR during fill: ' + (err && err.message ? err.message : String(err)));
      setFilling(false);
      return false;
    } finally {
      setFilling(false);
    }
    Log.ok(dbg + ' OK: set to "' + show(v.slice(0, 80)) + '"');
    return true;
  }

  /** Fill a radio group: click the option whose label matches `value`. */
  function radioOptionText(r) {
    const clean = (s) => String(s || '').replace(/\s+/g, ' ').trim();
    // Wrapping <label> is the common case; label[for] covers table layouts.
    const wrap = r.closest('label');
    if (wrap) {
      const t = stripControlText(wrap);
      if (t) return t;
    }
    if (r.id) {
      const root = ownRoot(r);
      const lab = root.querySelector(`label[for="${CSS.escape(r.id)}"]`)
        || (root !== document ? document.querySelector(`label[for="${CSS.escape(r.id)}"]`) : null);
      if (lab) {
        const t = stripControlText(lab);
        if (t) return t;
      }
    }
    /*
     * LinkedIn's Yes/No radio has an EMPTY label[for] and puts the word in a
     * <p> beside the control, while aria-label holds the QUESTION:
     *   <div><input type=radio aria-label="Do you have a degree?"><label for=…></label></div>
     *   <div><p>Yes</p></div>
     */
    let node = r;
    for (let i = 0; i < 4 && node; i++, node = node.parentElement) {
      const sib = node.nextElementSibling;
      const t = sib ? clean(sib.textContent) : '';
      if (t && t.length <= 24) return t;
    }
    const aria = clean(r.getAttribute('aria-label'));
    const inGroup = r.closest && r.closest('fieldset, [role="radiogroup"], [role="group"]');
    if (aria && !inGroup) return aria;
    const v = String(r.value || '').trim();
    return /^(on|off)$/i.test(v) ? '' : v;
  }

  function fillRadioGroup(group, value) {
    if (!group || !value) return false;
    const nv = S.normalizeText(value);
    const radio = group.radios.find((r) => {
      const t = radioOptionText(r);
      if (!t) return false;
      return matchesOption(t, value) || S.normalizeText(t).includes(nv);
    });
    if (!radio) return false;
    setFilling(true);
    radio.click();
    radio.dispatchEvent(new Event('change', { bubbles: true }));
    setFilling(false);
    return true;
    /* Both the click and the explicit change stay inside the flag: a change
     * fired after it was our own fill, and the learning listener saved every
     * auto-filled Yes/No as if the user had answered it. */
  }

  /** Flash a filled field so the user sees what changed. */
  /*
   * A number question only takes a number.
   *
   * "How many years of work experience do you have with X?" is a text box on
   * LinkedIn, and a Yes/No fact from the CV ("No") was typed into it — then
   * learned — on a real application. The question kind says it wants a number,
   * so anything that is not one is refused.
   */
  function isNumberQuestion(label, el) {
    if (el) {
      const type = String(el.type || '').toLowerCase();
      const mode = String((el.getAttribute && el.getAttribute('inputmode')) || '').toLowerCase();
      if (type === 'number' || mode === 'numeric' || mode === 'decimal') return true;
    }
    try {
      if (globalThis.SchemaLib && globalThis.SchemaLib.questionKind) {
        return globalThis.SchemaLib.questionKind(label || '') === 'number';
      }
    } catch (_) {}
    return /\b(how many|how much|number of)\b/i.test(String(label || ''));
  }

  /* The number in an answer, or '' when there is none ("No" → ''). */
  function numericAnswer(value) {
    const t = String(value == null ? '' : value).trim();
    if (!t) return '';
    const m = t.match(/-?\d+(?:\.\d+)?/);
    return m ? m[0] : '';
  }

  function highlight(el) {
    if (!el || el.nodeType !== 1) return;
    const prev = el.style.outline;
    const prevOutlineOffset = el.style.outlineOffset;
    el.style.outline = '2px solid #22c55e';
    el.style.outlineOffset = '1px';
    setTimeout(() => {
      el.style.outline = prev;
      el.style.outlineOffset = prevOutlineOffset;
    }, 1600);
  }

  /**
   * Extract available choices/options from a select, combobox, or radio group.
   */
  function getAvailableOptions(target) {
    if (!target) return [];
    if (target.radios && Array.isArray(target.radios)) {
      return target.radios.map((r) => radioOptionText(r)).filter(Boolean);
    }
    // Checkbox groups: option text of each box (Yes/No singletons included).
    if (target.boxes && Array.isArray(target.boxes)) {
      const opts = target.boxes.map((b) => (b && (b.text || (b.el && b.el.value) || '')) || '').filter(Boolean);
      if (opts.length) return opts;
      // Unlabeled single checkbox — its label is the question; the answer is
      // boolean, so present Yes/No to the AI.
      return ['Yes', 'No'];
    }
    const el = target.el || target;
    if (!el) return [];

    // 1. Native <select>
    if (el.tagName === 'SELECT') {
      const opts = Array.from(el.options)
        .map((o) => (o.textContent || o.text || '').trim())
        .filter((t) => t && !/^(select|choose|please select|--)/i.test(t));
      if (opts.length) return opts;
    }

    // 2. Custom combobox with a linked hidden/wrapped <select>
    const container = el.closest && el.closest('.form-group, .field, .control, [class*="select"], [class*="dropdown"], div');
    if (container) {
      const linkedSelect = container.querySelector('select');
      if (linkedSelect && linkedSelect !== el && linkedSelect.options && linkedSelect.options.length) {
        const opts = Array.from(linkedSelect.options)
          .map((o) => (o.textContent || o.text || '').trim())
          .filter((t) => t && !/^(select|choose|please select|--)/i.test(t));
        if (opts.length) return opts;
      }
    }

    // 3. Aria-controls or aria-owns listbox (also walks INTO shadow roots —
    //    some design systems render the listbox inside the host's shadow DOM
    //    with the id only resolvable from within)
    const controlsId = el.getAttribute && (el.getAttribute('aria-controls') || el.getAttribute('aria-owns'));
    if (controlsId) {
      for (const scope of [ownRoot(el), document]) {
        const listbox = scope.getElementById ? scope.getElementById(controlsId) : null;
        if (listbox) {
          const items = Array.from(listbox.querySelectorAll('[role="option"], li, button'))
            .map((n) => (n.textContent || '').trim())
            .filter(Boolean);
          if (items.length) return items;
        }
      }
    }

    // 3b. Shadow-host combobox: <select> or listbox INSIDE the element's own
    //     shadow root is invisible to the container-based searches above.
    if (el.shadowRoot) {
      const innerSelect = el.shadowRoot.querySelector('select');
      if (innerSelect && innerSelect.options.length) {
        const opts = Array.from(innerSelect.options)
          .map((o) => (o.textContent || o.text || '').trim())
          .filter((t) => t && !/^(select|choose|please select|--)/i.test(t));
        if (opts.length) return opts;
      }
      const innerListbox = el.shadowRoot.querySelector('[role="option"], [role="listbox"] [role="option"]');
      if (innerListbox) {
        const items = Array.from(el.shadowRoot.querySelectorAll('[role="option"]'))
          .map((n) => (n.textContent || '').trim())
          .filter(Boolean);
        if (items.length) return items;
      }
    }

    // 3c. <input list="..."> bound to a <datalist> — a native dropdown most
    //     detectors miss entirely.
    const listId = el.getAttribute && el.getAttribute('list');
    if (listId) {
      const dl = (ownRoot(el).getElementById && ownRoot(el).getElementById(listId)) || document.getElementById(listId);
      if (dl && dl.tagName === 'DATALIST') {
        const opts = Array.from(dl.options || [])
          .map((o) => (o.value || o.textContent || '').trim())
          .filter(Boolean);
        if (opts.length) return opts;
      }
    }

    // 4. Fallback dictionary based on field label / classification
    const lbl = (target.label || (el ? getLabelFor(el) : '')).toLowerCase();
    if (/country|nationality|citizenship/i.test(lbl) && !/visa|sponsorship|status/i.test(lbl)) {
      return ['United Arab Emirates', 'United States', 'United Kingdom', 'Canada', 'Saudi Arabia', 'Qatar', 'Lebanon', 'Germany', 'France', 'Australia', 'India', 'Other'];
    }
    if (/currency/i.test(lbl) || (lbl.includes('salary') && el.tagName === 'BUTTON')) {
      return ['AED', 'USD', 'EUR', 'GBP', 'SAR', 'CAD'];
    }
    if (/how did you hear|how did you learn|job source|referral source/i.test(lbl)) {
      return ['LinkedIn', 'Company Website', 'Indeed', 'Employee Referral', 'Glassdoor', 'Job Board', 'Other'];
    }
    if (/gender/i.test(lbl)) {
      return ['Male', 'Female', 'Non-binary', 'Prefer not to say'];
    }
    if (/veteran/i.test(lbl)) {
      return ['I am not a protected veteran', 'I identify as one or more of the classifications of protected veteran', 'I choose not to self-identify'];
    }
    if (/disability/i.test(lbl)) {
      return ['No, I do not have a disability', 'Yes, I have a disability', 'I choose not to disclose'];
    }
    if (/authorized to work|sponsorship|are you|do you|will you|have you|can you/i.test(lbl)) {
      return ['Yes', 'No'];
    }

    return [];
  }

  /**
   * Helper to retrieve or construct a File object for the candidate's resume.
   */
  async function getResumeFile(profile) {
    // 1. User uploaded a file in Settings (base64)
    if (profile && profile.resumeFile && profile.resumeFile.base64) {
      try {
        const binStr = atob(profile.resumeFile.base64);
        const len = binStr.length;
        const bytes = new Uint8Array(len);
        for (let i = 0; i < len; i++) bytes[i] = binStr.charCodeAt(i);
        const blob = new Blob([bytes], { type: profile.resumeFile.type || 'application/pdf' });
        return new File([blob], profile.resumeFile.name || 'Richard_Najem_Resume.pdf', {
          type: profile.resumeFile.type || 'application/pdf',
        });
      } catch (e) {
        Log.error('Failed to decode resumeFile base64: ' + (e && e.message ? e.message : String(e)));
      }
    }

    // 2. Bundled PDF file from extension assets
    try {
      if (typeof extApi !== 'undefined' && extApi.runtime && extApi.runtime.getURL) {
        const url = extApi.runtime.getURL('assets/Richard_Najem_Resume.pdf');
        const res = await fetch(url);
        if (res.ok) {
          const blob = await res.blob();
          return new File([blob], 'Richard_Najem_Resume.pdf', { type: 'application/pdf' });
        }
      }
    } catch (_) {}

    // 3. Fallback: text resume file from resumeText
    const text = (profile && profile.resumeText) ||
      'Richard Najem\nAbu Dhabi, UAE\n+971 54 192 1269\nrichard.najem4@gmail.com\nlinkedin.com/in/richard-najem';
    const blob = new Blob([text], { type: 'text/plain' });
    return new File([blob], (profile && profile.resumeFile && profile.resumeFile.name) || 'Richard_Najem_Resume.txt', {
      type: 'text/plain',
    });
  }

  /**
   * Programmatically attach the resume file to a file input or ATS attach container.
   */
  async function fillResumeUpload(targetEl, profile) {
    if (!targetEl) return false;
    let fileInput = targetEl;
    if (fileInput.tagName !== 'INPUT' || (fileInput.type || '').toLowerCase() !== 'file') {
      const container = fileInput.closest('fieldset, .form-group, .field, [id*="resume"], [class*="resume"]') || fileInput.parentElement;
      fileInput = container ? container.querySelector('input[type="file"]') : null;
      if (!fileInput) {
        fileInput = document.querySelector('input[type="file"][id*="resume"], input[type="file"][name*="resume"], input[type="file"][data-qa*="resume"]');
      }
    }
    if (!fileInput) return false;

    try {
      const fileObj = await getResumeFile(profile);
      const dt = new DataTransfer();
      dt.items.add(fileObj);
      fileInput.files = dt.files;
      dispatchEvents(fileInput);
      Log.ok('Attached resume file to input: ' + fileObj.name);
      return true;
    } catch (err) {
      Log.error('Failed to attach resume file: ' + (err && err.message ? err.message : String(err)));
      return false;
    }
  }

  /**
   * Strict label matching for routing AI answers back to the field that was
   * ASKED. matchesOption is intentionally loose for option selection (a
   * 40% token overlap legitimately selects "United States of America" for
   * "USA"), but that looseness makes "What is your current salary?" match
   * "What is your notice period?" (3 shared tokens). Use this for labels.
   */
  function matchesOptionStrict(a, b) {
    const na = S.normalizeText(a);
    const nb = S.normalizeText(b);
    if (!na || !nb) return false;
    if (na === nb) return true;
    if (na.length >= 8 && nb.length >= 8 && (na.includes(nb) || nb.includes(na))) return true;
    return false;
  }

  globalThis.DetectorLib = {
    collectRoots,
    ownRoot,
    collectCandidates,
    collectRadioGroups,
    collectCheckboxGroups,
    getCheckboxGroupLabel,
    getCheckboxOptionText,
    planCheckboxPicks,
    fillCheckboxGroup,
    getRadioGroupLabel,
    getLabelFor,
    cleanLabelText,
    isSiteSearchControl,
    isNumberQuestion,
    numericAnswer,
    rendersNothing,
    stripControlText,
    optionCanon,
    classify,
    isPicker,
    isCaptchaField,
    isLazyPicker,
    isDateField,
    parseDateValue,
    fillElement,
    fillElementAsync,
    typeHuman,
    isTypeable,
    humanClick,
    fillCustomComboboxAsync,
    comboboxText,
    pickerChosenText,
    pickerControl,
    visibleOptions,
    fillRadioGroup,
    fillDateElement,
    matchesOption,
    matchesOptionStrict,
    getAvailableOptions,
    highlight,
    resolveProfileValue,
    resolveProfileValueForLabel,
    convertDuration,
    boolAnswerFor,
    totalExperienceYears,
    fillResumeUpload,
    getResumeFile,
    isCaptchaCheckbox,
    isHoneypot,
    isPickerProxy,
    isPlaceholderSelect,
    isLocaleSelector,
  };
})();
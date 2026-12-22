/*
 * Shared field schema + label classification.
 * Used by: content script (detection), popup, options page, tests, desktop app.
 * Exposes globalThis.SchemaLib with pure functions (no DOM, no storage).
 */
(function () {
  'use strict';

  /* ---------------------------- text helpers ---------------------------- */

  function normalizeText(text) {
    return String(text == null ? '' : text)
      .toLowerCase()
      .replace(/[\u2019\u2018]/g, "'")
      .replace(/[^a-z0-9]+/g, ' ')
      .replace(/\s+/g, ' ')
      .trim();
  }

  function tokens(text) {
    return normalizeText(text).split(' ').filter(Boolean);
  }

  /**
   * Similarity between two labels, 0..1.
   * Jaccard on tokens, with a bonus when one label is contained in the other.
   */
  function labelSimilarity(a, b) {
    const ta = tokens(a);
    const tb = tokens(b);
    if (!ta.length || !tb.length) return 0;
    if (a === b) return 1;
    const na = normalizeText(a);
    const nb = normalizeText(b);
    if (na.includes(nb) || nb.includes(na)) {
      const shorter = Math.min(ta.length, tb.length);
      return Math.max(0.75, shorter / Math.max(ta.length, tb.length));
    }
    const setB = new Set(tb);
    let overlap = 0;
    for (const t of ta) if (setB.has(t)) overlap++;
    return overlap / (ta.length + tb.length - overlap);
  }

  /*
   * Are two labels the same question?
   *
   * Plain similarity is not enough: "years of experience with python" and
   * "years of experience with java" score 0.6 alike, so one remembered answer
   * used to be handed to the other question. A remembered answer is only reused
   * when nothing that identifies the question changed — the wording that carries
   * no meaning ("what", "your", "do", "please") is ignored, every other word
   * is a distinguishing one. When a label names something the remembered one
   * does not, they are different questions and the user answers it once (the
   * widget's Answer button) instead of inheriting the wrong value.
   */
  const FILLER_TOKENS = new Set([
    'a', 'an', 'the', 'of', 'in', 'on', 'at', 'to', 'for', 'by', 'from', 'with', 'and', 'or',
    'is', 'are', 'was', 'were', 'be', 'been', 'am', 'do', 'does', 'did', 'have', 'has', 'had',
    'you', 'your', 'yours', 'we', 'our', 'i', 'my', 'me', 'it', 'its', 'this', 'that', 'these',
    'those', 'what', 'which', 'who', 'whom', 'how', 'many', 'much', 'please', 'kindly', 'state',
    'provide', 'enter', 'select', 'choose', 'if', 'any', 'all', 'as', 'per', 'about', 'so',
    'previously', 'before', 'ever', 'already', 'again', 'currently', 'still',
    'detail', 'details', 'briefly', 'short', 'full', 'exact',
  ]);

  /*
   * Question numbering is not part of the question.
   *
   * Applications number their questions ("1. Notice period", "Q3: Do you have
   * a driving licence?"). The number was a "distinctive" word, so the same
   * question asked on two sites — or on the same site after a re-render — was
   * two different questions and the saved answer was never reused. A token that
   * is only a number ("1", "12a") or a numbered marker ("q3", "question 7",
   * "5.") says nothing about what is being asked.
   */
  const NUMBERING_TOKEN_RE = /^(q|question|no|num|item|field)?\d+[a-z]?$/;

  /*
   * Drop a LEADING question number, and nothing else.
   *
   * Forms prefix their numbering ("1. Notice period", "Q3: Salary"), so only the
   * first token can be a marker. A number anywhere else may be the point of the
   * question ("Years of experience in the last 5" or the label "Question 2"),
   * and stripping it would merge questions that are not the same. A label that
   * is only a marker keeps it — an empty key would lose the answer entirely.
   */
  function questionTokens(text) {
    const list = tokens(text);
    if (list.length <= 1 || !NUMBERING_TOKEN_RE.test(list[0])) return list;
    const rest = list.slice(1);
    return rest.some((t) => !NUMBERING_TOKEN_RE.test(t) && !FILLER_TOKENS.has(t)) ? rest : list;
  }

  function distinctiveTokens(text) {
    return new Set(questionTokens(text).filter((t) => !FILLER_TOKENS.has(t)));
  }

  /*
   * The stable key for "this question" — the normalized label with its numbering
   * removed. Used by the answer memory so one question keeps one row even when a
   * form numbers it ("2. Notice period" and "Notice period" are one row).
   */
  function questionKey(text) {
    return questionTokens(text).join(' ');
  }

  /** True when both labels ask for the same thing, wording aside. */
  function sameQuestionLabel(a, b) {
    const da = distinctiveTokens(a);
    const db = distinctiveTokens(b);
    if (da.size !== db.size) return false;
    for (const t of da) if (!db.has(t)) return false;
    return true;
  }

  /* ------------------------------ schema ------------------------------ */

  /**
   * The fields a job application asks for, mapped to keys in profile.basics.
   * `autocomplete` = standard HTML autocomplete attribute values.
   * `keywords`    = label phrases/tokens, most specific first.
   */
  const PROFILE_FIELDS = [
    { key: 'fullName', label: 'Full name', autocomplete: ['name'], keywords: ['full name', 'legal full name', 'legal name', 'your name', 'applicant name', 'name'] },
    { key: 'firstName', label: 'First name', autocomplete: ['given-name'], keywords: ['first name', 'given name', 'preferred first name', 'preferred name', 'forename', 'first'] },
    { key: 'lastName', label: 'Last name', autocomplete: ['family-name'], keywords: ['last name', 'family name', 'surname', 'last'] },
    { key: 'middleName', label: 'Middle name', autocomplete: ['additional-name'], keywords: ['middle name', 'middle initial', 'middle names'] },
    { key: 'email', label: 'Email', type: 'email', autocomplete: ['email'], keywords: ['email address', 'email', 'e mail', 'e-mail', 'mail address'] },
    { key: 'phone', label: 'Phone', type: 'tel', autocomplete: ['tel', 'tel-national', 'tel-country-code'], keywords: ['phone number', 'telephone number', 'mobile number', 'phone', 'telephone', 'mobile', 'cell', 'contact number'] },
    { key: 'address', label: 'Street address', autocomplete: ['address-line1'], keywords: ['street address', 'personal address', 'home address', 'address line 1', 'address', 'street'] },
    { key: 'city', label: 'City', autocomplete: ['address-level2'], keywords: ['city', 'town'] },
    { key: 'state', label: 'State / Province', autocomplete: ['address-level1'], keywords: ['state', 'province', 'region'] },
    { key: 'zip', label: 'ZIP / Postal code', autocomplete: ['postal-code'], keywords: ['zip code', 'postal code', 'postcode', 'zip', 'postal'] },
    { key: 'country', label: 'Country', autocomplete: ['country-name'], keywords: ['country of residence', 'select country', 'country'] },
    { key: 'location', label: 'Current location', keywords: ['current location', 'location', 'where are you based', 'where are you located', 'based in', 'place of residence', 'residence'] },
    { key: 'linkedin', label: 'LinkedIn URL', keywords: ['linkedin profile', 'linkedin url', 'linkedin', 'linked in'] },
    { key: 'github', label: 'GitHub URL', keywords: ['github profile', 'github url', 'github', 'git hub'] },
    { key: 'portfolio', label: 'Portfolio / Website', keywords: ['portfolio url', 'personal website', 'personal site', 'website url', 'portfolio', 'homepage', 'web site'] },
    { key: 'pronouns', label: 'Pronouns', keywords: ['pronouns', 'pronoun'] },
    { key: 'currentEmployer', label: 'Current employer', keywords: ['current employer', 'current company', 'present employer', 'employer name', 'company name'] },
    { key: 'currentTitle', label: 'Current job title', keywords: ['current title', 'current position', 'current job title', 'present position', 'job title'] },
    { key: 'desiredTitle', label: 'Desired role', keywords: ['desired title', 'desired position', 'position applying for', 'role applying for', 'desired job title', 'applying for'] },
    // "Desired Pay" is BambooHR's label for the same question; without these
    // forms the field was left blank with no model running, even though the CV
    // holds the answer.
    { key: 'salaryExpectation', label: 'Salary expectation', keywords: ['salary expectation', 'expected salary', 'desired salary', 'desired pay', 'expected pay', 'pay expectation', 'desired rate', 'expected rate', 'desired compensation', 'salary requirements', 'compensation expectation', 'annual salary', 'salary'] },
    { key: 'currentSalary', label: 'Current salary', keywords: ['current salary', 'current compensation', 'current pay', 'salary history', 'present salary', 'last drawn salary', 'last salary', 'monthly salary', 'current ctc', 'current package'] },
    { key: 'noticePeriod', label: 'Notice period', keywords: ['notice period', 'notice required'] },
    { key: 'startDate', label: 'Start date / availability', keywords: ['start date', 'available date', 'date available', 'availability date', 'available from', 'earliest start', 'when can you start', 'start working', 'available to start'] },
    { key: 'yearsExperience', label: 'Years of experience', keywords: ['total years of work experience', 'total years of experience', 'total years', 'total experience', 'years of experience', 'years experience', 'yrs of experience', 'years of work experience', 'years of relevant experience', 'years relevant experience', 'years in the industry', 'how many years'] },
    { key: 'citizenship', label: 'Work authorization', keywords: ['legally authorized to work', 'legally entitled to work', 'authorized to work', 'entitled to work', 'work authorization', 'work authorisation', 'country of employment', 'eligible to work', 'right to work', 'work eligibility', 'citizenship', 'permanent resident'] },
    { key: 'nationality', label: 'Nationality', keywords: ['nationality', 'country of citizenship', 'citizen of', 'nationality as per passport'] },
    { key: 'dateOfBirth', label: 'Date of birth', type: 'date', keywords: ['date of birth', 'birth date', 'birthdate', 'birthday', 'dob'] },
    { key: 'maritalStatus', label: 'Marital status', keywords: ['marital status', 'marital', 'married', 'marriage status'] },
    { key: 'drivingLicense', label: 'Driving licence', keywords: ['driving license', 'driving licence', "driver's license", 'driver license', 'drivers license', 'valid driving', 'full driving licence'] },
    { key: 'securityClearance', label: 'Security clearance', keywords: ['security clearance', 'clearance level', 'security vetting', 'police clearance', 'criminal record check', 'background check'] },
    { key: 'relocation', label: 'Willing to relocate', keywords: ['willing to relocate', 'open to relocation', 'relocation', 'relocate', 'willing to move'] },
    { key: 'shiftPreference', label: 'Shift preference', keywords: ['shift preference', 'preferred shift', 'shift work', 'night shift', 'rotating shift', 'work shift'] },
    { key: 'travel', label: 'Willing to travel', keywords: ['willing to travel', 'travel requirement', 'business travel', 'travel for work', 'travel availability'] },
    { key: 'visaSponsorship', label: 'Visa sponsorship', keywords: ['visa sponsorship', 'require visa sponsorship', 'require sponsorship', 'require visa', 'need visa sponsorship', 'sponsorship now or in future', 'sponsorship now or in the future', 'visa required', 'visa status'] },
    { key: 'gender', label: 'Gender', keywords: ['gender', 'sex'] },
    { key: 'veteranStatus', label: 'Veteran status', keywords: ['veteran status', 'veteran', 'military status', 'armed forces'] },
    { key: 'disabilityStatus', label: 'Disability status', keywords: ['disability status', 'disability', 'disabilities', 'accommodation'] },
    { key: 'race', label: 'Race / Ethnicity', keywords: ['race', 'ethnicity', 'ethnic', 'hispanic'] },
    { key: 'languages', label: 'Languages', keywords: ['languages', 'language'] },
    { key: 'summary', label: 'Professional summary', type: 'textarea', keywords: ['professional summary', 'profile summary', 'about me', 'summary', 'bio', 'introduce yourself', 'tell me about yourself'] },
    { key: 'skills', label: 'Skills', type: 'textarea', keywords: ['skills', 'skill set', 'technical skills', 'core competencies'] },
    { key: 'experience', label: 'Work experience', type: 'textarea', keywords: ['work experience', 'employment history', 'professional experience', 'work history', 'relevant experience', 'experience'] },
    { key: 'education', label: 'Education summary', type: 'textarea', keywords: ['education summary', 'educational background', 'academic background', 'education'] },
    { key: 'school', label: 'School / University', keywords: ['school name', 'university name', 'college name', 'institution name', 'university', 'college', 'institution', 'school'] },
    { key: 'degree', label: 'Degree earned', keywords: ['highest degree', 'degree earned', 'degree type', 'level of education', 'degree'] },
    { key: 'major', label: 'Major / Field of study', keywords: ['major field', 'field of study', 'discipline', 'area of study', 'major'] },
    { key: 'minor', label: 'Minor', keywords: ['minor field', 'academic minor', 'minor'] },
    { key: 'graduationYear', label: 'Graduation Year / Date', keywords: ['graduation year', 'year of graduation', 'graduation date', 'completion year', 'grad year'] },
    { key: 'coverLetter', label: 'Cover letter', type: 'textarea', keywords: ['cover letter', 'cover note', 'motivation letter', 'letter of motivation'] },
    { key: 'howHeard', label: 'How did you hear about this job', keywords: ['how did you hear about us', 'how did you learn about this job opening', 'how did you hear about this job', 'how did you hear about this position', 'how did you learn about this job', 'learn about this job opening', 'how did you hear', 'how did you learn', 'learn about this job', 'how did you find out', 'referral source', 'job source', 'heard about us', 'heard about this job', 'where did you hear', 'how did you find'] },
    { key: 'referral', label: 'Referral contact', keywords: ['referral name', 'referral contact', 'referral', 'employee referral'] },
    { key: 'headline', label: 'Professional title / Headline', keywords: ['headline', 'professional title', 'profile title', 'sub title', 'subtitle'] },
    { key: 'certifications', label: 'Certifications', type: 'textarea', keywords: ['certifications', 'certification', 'licenses', 'certificates', 'accreditations', 'professional certifications'] },
    { key: 'memberships', label: 'Professional memberships', type: 'textarea', keywords: ['professional memberships', 'memberships', 'professional bodies', 'affiliations', 'chartered member'] },
    { key: 'awards', label: 'Awards & honours', type: 'textarea', keywords: ['awards', 'honours', 'honors', 'achievements', 'recognitions', 'accomplishments'] },
    { key: 'volunteering', label: 'Volunteering', type: 'textarea', keywords: ['volunteering', 'volunteer work', 'volunteer experience', 'community service'] },
    { key: 'hobbies', label: 'Interests & hobbies', type: 'textarea', keywords: ['hobbies', 'hobbies and interests', 'personal interests', 'outside interests'] },
    { key: 'projects', label: 'Projects & Highlights', type: 'textarea', keywords: ['projects and highlights', 'projects', 'key projects', 'project highlights', 'project portfolio', 'major projects', 'notable projects'] },
    { key: 'references', label: 'References', type: 'textarea', keywords: ['references', 'reference name', 'professional references'] },
    { key: 'resumeText', label: 'Paste resume / CV', type: 'textarea', keywords: ['paste your resume', 'paste resume', 'resume text', 'cv text'] },
  ];

  /*
   * Precompiled keyword tables. classifyLabel runs once per field per scan,
   * so every keyword is normalized/tokenized once at load time instead of on
   * every call. Scoring semantics are identical to matching on PROFILE_FIELDS.
   */
  const COMPILED_FIELDS = PROFILE_FIELDS.map((field) => {
    const phrases = [];
    const words = [];
    for (const kw of field.keywords) {
      const k = normalizeText(kw);
      if (!k) continue;
      if (k.includes(' ')) phrases.push({ text: k, words: k.split(' ').length });
      else words.push(k);
    }
    return { key: field.key, autocomplete: field.autocomplete || null, phrases, words };
  });

  /* Never memorize or auto-fill these (privacy). */
  const SENSITIVE_TOKENS = [
    'password', 'passwd', 'pwd', 'ssn', 'social security', 'credit card', 'card number',
    'cvv', 'cvc', 'security question', 'security answer', 'routing', 'bank account',
    'bank number', 'tax id', 'tax identification', 'ein', 'driver s license number',
    'passport number', 'one time code', 'otp', 'pin code',
  ];

  /* Words/phrases that mark a field as an open-ended question.
   * Note: These should NOT overlap with PROFILE_FIELDS keywords for fields
   * that have dedicated profile keys (e.g. 'notice period' -> noticePeriod,
   * 'salary expectation' -> salaryExpectation). Those are handled by the
   * profile matching first; only the open-ended variants reach here.
   */
  const QUESTION_HINTS = [
    'tell me about', 'tell us about', 'describe', 'explain', 'why do you', 'why are you',
    'why should we', 'why us', 'what is your', 'what are your', 'what would', 'how do you',
    'how would', 'how many', 'have you', 'do you', 'are you', 'would you', 'could you',
    'can you', 'what makes', 'where do you', 'when can you', 'additional information',
    'additional comments', 'anything else', 'anything you would like', 'anything we should',
    'more about you', 'about yourself', 'short introduction',
    'years of experience', 'years experience', 'please share', 'briefly describe',
    'in a few sentences', 'what interests you', 'what excites you', 'why do want',
    'willing to relocate', 'hybrid or remote', 'preferred shift',
    // Conditions, follow-ups and prompts that read as instructions, not labels.
    'if yes', 'if so', 'if applicable', 'if any', 'please specify', 'please provide',
    'please list', 'please explain', 'please describe', 'please indicate',
    'in your own words', 'give an example', 'provide an example', 'reason for',
    'details of', 'which of the following', 'rate your', 'how long', 'how soon',
    'what date', 'any additional', 'share your', 'your experience with',
    'do you have any', 'is there anything',
  ];

  /* Phrases that mark a field as a terms/agreement control. */
  const CONSENT_HINTS = ['agree', 'consent', 'terms', 'certify', 'acknowledge', 'authorize us', 'permission'];

  function isSensitiveLabel(label) {
    const n = normalizeText(label);
    if (!n) return false;
    /*
     * Whole words only. A substring match flagged real questions as sensitive:
     * "Were you familiar with Capital.com before seeing this role?" matched
     * "ein" inside "seeing", so the field was skipped and the answer the user
     * typed was never learned. A trailing plural "s" or digit is tolerated
     * ("passwords", "cvv2") so those are still refused.
     */
    return SENSITIVE_TOKENS.some((t) => {
      const pattern = t.replace(/[.*+?^${}()|[\]\\]/g, '\\$&').replace(/ /g, '\\s+');
      return new RegExp(`(?:^| )${pattern}(?:s|\\d+)?(?: |$)`).test(n);
    });
  }

  function isQuestionLabel(label) {
    // Check the raw text first: if it contains '?', it's a question (even if followed by '*' or '(Required)')
    const raw = String(label == null ? '' : label).trim();
    if (raw.includes('?')) return true;
    const n = normalizeText(label);
    if (!n) return false;
    if (QUESTION_HINTS.some((h) => n.includes(h))) return true;
    // A sentence that OPENS with an auxiliary verb is a question even when the
    // form forgot the question mark ("Do you require sponsorship" — Taleo,
    // iCIMS and Workday all ship those). Two words minimum so a bare "Is" or
    // a field literally named "Can" is not mistaken for one.
    const words = n.split(' ');
    return words.length >= 2 && AUX_QUESTION_START.test(n);
  }

  const AUX_QUESTION_START = /^(do|does|did|are|is|was|were|have|has|had|can|could|will|would|shall|should|may|might|must)\b/;

  /* Words/phrases that make a radio, checkbox or select group a question even
   * though those groups keep their own kind (radio-other, checkbox-other,
   * select-other). Used by the popup and widget counters. */
  const QUESTION_GROUP_KINDS = new Set(['radio-other', 'checkbox-other', 'select-other']);
  function isQuestionRow(row) {
    if (!row) return false;
    if (row.kind === 'question') return true;
    return QUESTION_GROUP_KINDS.has(row.kind) && isQuestionLabel(row.label || row.labelKey || '');
  }

  /* ---------------------------- answer quality ---------------------------- */

  /*
   * Not everything typed into a field is an answer.
   *
   * The capture path saved whatever a field held when it lost focus, so a live
   * session left "diididi", "asdf", "test" and "hahaha" in the answer memory.
   * That junk then came back on real applications ("Notice period: diididi").
   * One pure check decides; the capture path, the manual Learn, the widget's
   * Answer, the AI path and StorageLib.saveMemoryEntry all ask it.
   *
   * It is deliberately conservative. A value with a digit or an `@`, `.`, `/`,
   * `:` or `\` is never judged (dates, salaries, emails, URLs and phone numbers
   * are answers), a value under four letters is always kept ("Yes", "UAE",
   * "Sr"), and a short real word such as "Didi" stays.
   */
  const JUNK_PLACEHOLDER_RE = /^(test|testing|tests? answer|asdf+|asdfasdf|qwerty|qwertyuiop|zxcv+|abc|abcd|abcdef|aaa+|xxxx+|yyyy+|zzzz+|lorem ipsum|placeholder|sample|dummy text)$/i;

  const AI_REFUSAL_RE = /(i'?m|i am) (unable|sorry)|i (can'?t|cannot) (help|answer|provide|assist|determine)|as an ai\b|without (specific|more|additional) (context|information|details)|not enough (context|information)|unable to (provide|answer|determine)/i;

  /** '' when the text is a real answer, else a short reason why it is not. */
  function junkAnswerReason(text) {
    const t = String(text == null ? '' : text).trim();
    if (!t) return 'empty';
    if (AI_REFUSAL_RE.test(t)) return 'a refusal, not an answer';
    if (t.length > 300) return 'too long to be an answer';
    if (JUNK_PLACEHOLDER_RE.test(t)) return 'placeholder text';
    /* A digit or a URL/email mark means a real value — never judged. */
    if (/[0-9@./:\\]/.test(t)) return '';
    if (!/^[A-Za-z][A-Za-z '\-]*$/.test(t)) return '';
    const letters = t.replace(/[^a-z]/gi, '').toLowerCase();
    if (letters.length < 4) return '';
    if (letters.length >= 5 && new Set(letters).size <= 3) return 'the same few letters again and again';
    if (letters.length >= 8 && /^(.{2,8}?)\1+$/.test(letters)) return 'the same word repeated';
    if (letters.length >= 6 && /^(.{1,4}?)\1{2,}$/.test(letters)) return 'the same letters repeated';
    if (!/[aeiouy]/.test(letters)) return 'no vowels — a keyboard mash';
    /* A run of neighbouring keys: "asdfgh", "qwerty", "zxcv". */
    if (!/\s/.test(t) && isKeyboardRun(letters)) return 'a run of keyboard keys';
    return '';
  }

  /*
   * A junk question is a junk answer waiting to happen.
   *
   * The rule above judges the value; a row whose *label* is "asdfgh" or "test"
   * is just as useless — it can never match a real field, and it sits in the
   * list forever. This judges the question with the same shape rules, but only
   * for a single token: a real sentence ("Do you require sponsorship?") is a
   * question even when its words are short.
   */
  function junkLabelReason(label) {
    const t = String(label == null ? '' : label).trim();
    if (!t) return 'no question';
    if (AI_REFUSAL_RE.test(t)) return 'a refusal, not a question';
    if (t.length > 300) return 'too long to be a question';
    if (JUNK_PLACEHOLDER_RE.test(t)) return 'placeholder text';
    if (/[0-9@./:\\]/.test(t)) return '';
    if (!/^[A-Za-z][A-Za-z '\-]*$/.test(t)) return '';
    if (/\s/.test(t)) return ''; // a sentence is a question
    const letters = t.replace(/[^a-z]/gi, '').toLowerCase();
    if (letters.length < 4) return '';
    if (isKeyboardRun(letters)) return 'a run of keyboard keys';
    if (letters.length >= 5 && new Set(letters).size <= 3) return 'the same few letters again and again';
    if (/^(.{1,4}?)\1{2,}$/.test(letters)) return 'the same letters repeated';
    if (!/[aeiouy]/.test(letters)) return 'no vowels — a keyboard mash';
    return '';
  }

  function isJunkLabel(label) {
    return junkLabelReason(label) !== '';
  }

  const KEYBOARD_ROWS = ['qwertyuiop', 'asdfghjkl', 'zxcvbnm'];

  /* True for a four-letter-or-longer run of neighbouring keys ("asdfgh"). */
  function isKeyboardRun(word) {
    if (word.length < 4) return false;
    return KEYBOARD_ROWS.some((row) => row.includes(word));
  }

  function isJunkAnswer(text) {
    return junkAnswerReason(text) !== '';
  }

  /**
   * What shape of answer a question wants, so the filler can pick the right
   * strategy (a number box, a date box, a Yes/No group, or free text).
   *   'yesno'  → Do you…? / Are you…? / Have you…?
   *   'number' → How many years…, number of months…
   *   'date'   → When can you start?, available from, date of…
   *   'text'   → everything else (an AI or memory answer)
   */
  function questionKind(label) {
    const n = normalizeText(label);
    if (!n) return 'text';
    if (AUX_QUESTION_START.test(n)) return 'yesno';
    if (/\b(how many|how much|number of)\b/.test(n)) return 'number';
    if (/\b(years|months)\b/.test(n) && /\b(experience|worked|working|tenure)\b/.test(n)) return 'number';
    if (/\bdate of\b/.test(n) || /\bwhen (can|will|are|did|would)\b/.test(n) || /\bavailable from\b/.test(n)) return 'date';
    return 'text';
  }

  /* ---------------------------- classification --------------------------- */

  /*
   * The time unit a question asks its answer in.
   *
   * "Notice period (in days)" and "Notice period (in months)" are two
   * questions with two answers ("30 days" vs "1 month"). The unit word stays
   * in the question key, so the saved answers never mix; this only names the
   * unit so the CV value ("1 month") can be converted when it is filled.
   */
  function durationUnit(label) {
    const n = normalizeText(label);
    if (!n) return '';
    if (/\bdays?\b/.test(n)) return 'days';
    if (/\bweeks?\b/.test(n)) return 'weeks';
    if (/\bmonths?\b/.test(n)) return 'months';
    if (/\byears?\b/.test(n)) return 'years';
    return '';
  }

  /**
   * Classify a form-field label.
   * Returns one of:
   *   { kind: 'profile', profileKey, score }
   *   { kind: 'memory',  memoryId, memoryLabel, score }
   *   { kind: 'question', score }
   *   { kind: 'resume', score }    // a resume/CV upload field
   *   { kind: 'consent', score }   // terms/agreement — never auto-check
   *   { kind: 'unknown', score: 0 }
   */
  function classifyLabel(label, autocomplete, memory) {
    const n = normalizeText(label);
    const ac = String(autocomplete || '').toLowerCase().trim();

    if (n.includes('resume') || n.includes('upload cv') || n === 'cv') {
      return { kind: 'resume', score: 5 };
    }
    const consentHints = CONSENT_HINTS;
    if (consentHints.some((h) => n.includes(h)) && !n.includes('work authorization')) {
      return { kind: 'consent', score: 5 };
    }

    let best = null;
    const nTokens = n.split(' ');
    const nWords = new Set(nTokens);
    for (const field of COMPILED_FIELDS) {
      let score = 0;
      let firstIdx = Infinity; // earliest matched keyword position — tie-breaker
      let autoHit = false;
      const matched = new Set(); // words of this field that actually matched
      if (field.autocomplete && ac && field.autocomplete.includes(ac)) {
        score += 12;
        firstIdx = -1;
        autoHit = true;
      }
      for (const p of field.phrases) {
        if (n.includes(p.text)) {
          score += 6 + p.words;
          const at = n.indexOf(p.text);
          if (at < firstIdx) firstIdx = at;
          for (const w of p.text.split(' ')) matched.add(w);
        }
      }
      for (const w of field.words) {
        if (nWords.has(w)) {
          score += 2;
          const at = nTokens.indexOf(w);
          if (at >= 0 && at < firstIdx) firstIdx = at;
          matched.add(w);
        } else if (w.length >= 5 && n.includes(w)) {
          score += 1;
          const at = n.indexOf(w);
          if (at >= 0 && at < firstIdx) firstIdx = at;
          matched.add(w);
        }
      }
      if (score > 0 &&
          (!best || score > best.score || (score === best.score && firstIdx < best.firstIdx))) {
        best = { kind: 'profile', profileKey: field.key, score, firstIdx, matched, autoHit };
      }
    }

    // Check the RAW label: normalizeText drops the '?', and a question that
    // lost its question mark fell through to a weak single-word profile match
    // ("…contract you closed in the last 24 months?" → last name, from "last").
    const question = isQuestionLabel(label);

    // A question mark usually means "answer in your own words" → treat as
    // question, unless there's a strong (phrase/autocomplete) profile match
    // that is what the question is ABOUT. A long question that merely mentions
    // a keyword in passing ("…for a role based in Dubai…" → location) is not a
    // location field: the match must cover a real share of the question's
    // meaningful words (at least a third of them).
    if (best && question && !best.autoHit) {
      if (best.score < 6) {
        best = null;
      } else {
        const words = distinctiveTokens(label);
        if (words.size) {
          let hit = 0;
          for (const w of words) if (best.matched.has(w)) hit++;
          if (hit * 3 < words.size) best = null;
        }
      }
    }
    const profileMatch = best ? { kind: 'profile', profileKey: best.profileKey, score: best.score } : null;

    /* Saved answers. A remembered answer to the SAME question wins over a
     * profile guess, and an EXACT match (same wording after normalization,
     * numbering aside) wins over everything — it is the user's own answer, or
     * one they confirmed. Before this, a weak one-word profile match came
     * first, so a saved screening question was not filled when it came back
     * without a question mark ("…last 24 months" → last name).
     */
    let memoryHit = null;
    if (Array.isArray(memory) && memory.length) {
      const labelKey = questionKey(label);
      for (const m of memory) {
        const memLabel = m.labelKey || m.label || '';
        // A similar question is not the same question (see sameQuestionLabel).
        if (!sameQuestionLabel(n, memLabel)) continue;
        const s = labelSimilarity(n, memLabel);
        if (s < 0.5) continue;
        const exact = questionKey(memLabel) === labelKey;
        if (!memoryHit || (exact && !memoryHit.exact) ||
            (exact === memoryHit.exact && s > memoryHit.score)) {
          memoryHit = { kind: 'memory', memoryId: m.id, memoryLabel: m.label, score: s, exact };
        }
      }
    }
    if (memoryHit && memoryHit.exact) return memoryHit;

    // A strong profile match (phrase/autocomplete) beats a merely similar
    // remembered answer: the CV fact wins over unverified text.
    if (profileMatch && profileMatch.score >= 6) return profileMatch;
    if (memoryHit) return memoryHit;

    if (question) return { kind: 'question', score: 1 };
    if (profileMatch) return profileMatch; // weak single-token match

    // Last resort before declaring the label unknown: token-similarity match
    // against the dictionary (e.g. "Contact number" -> phone).
    const fuzzy = bestProfileKeyFor(n);
    if (fuzzy) return fuzzy;
    return { kind: 'unknown', score: 0 };
  }

  /**
   * Fuzzy fallback: a label that shares no keyword with the dictionary but is
   * still close to a known CV field's label/keywords (token similarity) maps
   * to that profile field. Catches near-miss labels like "Contact number" or
   * "Phone (mobile)" so more fields get filled from the CV.
   * Returns { kind: 'profile', profileKey, score } or null.
   */
  function bestProfileKeyFor(label) {
    const n = normalizeText(label);
    if (!n) return null;
    let best = null;
    for (const field of PROFILE_FIELDS) {
      for (const candidate of [field.label].concat(field.keywords)) {
        const s = labelSimilarity(n, candidate);
        if (s >= 0.5 && (!best || s > best.score)) {
          best = { kind: 'profile', profileKey: field.key, score: s };
        }
      }
    }
    return best;
  }

  /**
   * Best memory answer similar to a label (used to seed AI answers).
   * Strict on purpose: a memory entry must be about the SAME question, not
   * merely share a keyword with it. "What is your current salary?" must not
   * resurface an answer saved for "What is your notice period?" just because
   * both contain "your". Accepted matches, best first:
   *   1. identical normalized labels (exact)
   *   2. one label contains the other AND the shorter is a real phrase
   *      (≥2 words) — "salary expectations" ⊂ "what are your salary expectations"
   *   3. at least half of the label's meaningful (non-stopword) tokens
   *      appear in the memory label — filler-only overlaps ("what is your…")
   *      and single generic adjectives ("current") never match on their own.
   */
  const STOPWORDS = new Set([
    'what', 'is', 'your', 'you', 'the', 'a', 'an', 'are', 'do', 'does', 'did',
    'of', 'in', 'on', 'for', 'to', 'and', 'or', 'with', 'please', 'tell', 'us',
    'me', 'about', 'this', 'that', 'it', 'be', 'was', 'were', 'have', 'has',
    'can', 'could', 'would', 'will', 'if', 'at', 'as', 'by', 'from', 'my',
    'describe', 'explain', 'share', 'briefly', 'detail',
    'current', 'present', 'ideal',
  ]);
  function bestMemoryFor(label, memory) {
    if (!Array.isArray(memory) || !memory.length) return null;
    const nl = normalizeText(label);
    if (!nl) return null;
    const lTokens = tokens(nl).filter((t) => !STOPWORDS.has(t));
    let best = null;
    for (const m of memory) {
      const mk = normalizeText(m.labelKey || m.label || '');
      if (!mk) continue;
      // Same rule as the field matcher: a merely similar question is not the
      // same question, so its answer is never offered as context either.
      if (!sameQuestionLabel(nl, mk)) continue;
      let score = 0;
      if (mk === nl) {
        score = 1;
      } else {
        const longer = mk.length >= nl.length ? mk : nl;
        const shorter = mk.length >= nl.length ? nl : mk;
        const contained = longer.includes(shorter);
        const shortWords = tokens(shorter).length;
        if (contained && shortWords >= 2) {
          score = 0.75;
        } else {
          const s = labelSimilarity(nl, mk);
          // Decisive-token check: at least one meaningful (non-stopword)
          // token of the label must appear in the memory label, AND a
          // meaningful share of the label's decisive tokens must match.
          // Filler-only overlap ("what is your …") never matches, and a
          // single shared generic adjective ("current") is not enough when
          // the questions differ — "current location" ≠ "current salary".
          const mTok = new Set(tokens(mk));
          const mDecisive = tokens(mk).filter((t) => !STOPWORDS.has(t));
          const shared = lTokens.filter((t) => mTok.has(t));
          const decisiveRatio = shared.length / Math.min(lTokens.length, mDecisive.length || 1);
          if (shared.length > 0 && (decisiveRatio >= 0.5 || lTokens.length === 1) && s >= 0.15) {
            score = s + 0.1 * shared.length; // more decisive overlaps = better
          }
        }
      }
      if (score > 0 && (!best || score > best.score)) best = { entry: m, score };
    }
    return best ? best.entry : null;
  }

  globalThis.SchemaLib = {
    PROFILE_FIELDS,
    normalizeText,
    tokens,
    labelSimilarity,
    distinctiveTokens,
    questionKey,
    sameQuestionLabel,
    isSensitiveLabel,
    isQuestionLabel,
    isQuestionRow,
    junkAnswerReason,
    isJunkAnswer,
    junkLabelReason,
    isJunkLabel,
    questionKind,
    durationUnit,
    classifyLabel,
    bestMemoryFor,
    bestProfileKeyFor,
  };
})();
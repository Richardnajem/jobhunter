'use strict';

const { test } = require('node:test');
const assert = require('node:assert/strict');

require('../lib/schema.js');
const S = globalThis.SchemaLib;

function classify(label, autocomplete, memory) {
  return S.classifyLabel(label, autocomplete || '', memory || []);
}

test('normalizeText lowercases and strips punctuation', () => {
  assert.equal(S.normalizeText('  First Name * '), 'first name');
  assert.equal(S.normalizeText('E-mail (optional)'), 'e mail optional');
});

test('profile fields: name variants', () => {
  assert.equal(classify('First Name').profileKey, 'firstName');
  assert.equal(classify('Preferred First Name *').profileKey, 'firstName');
  assert.equal(classify('Preferred Name').profileKey, 'firstName');
  assert.equal(classify('Last Name').profileKey, 'lastName');
  assert.equal(classify('Full Name').profileKey, 'fullName');
  assert.equal(classify('Legal Name').profileKey, 'fullName');
  assert.equal(classify('Your name').profileKey, 'fullName');
});

test('profile fields: contact details', () => {
  assert.equal(classify('Email address').profileKey, 'email');
  assert.equal(classify('E-mail').profileKey, 'email');
  assert.equal(classify('Phone number').profileKey, 'phone');
  assert.equal(classify('Mobile').profileKey, 'phone');
  assert.equal(classify('City').profileKey, 'city');
  assert.equal(classify('Current Location *').profileKey, 'location');
  assert.equal(classify('Where are you based?').profileKey, 'location');
  assert.equal(classify('ZIP / Postal Code').profileKey, 'zip');
  assert.equal(classify('Country').profileKey, 'country');
});

test('profile fields: professional links', () => {
  assert.equal(classify('LinkedIn profile URL').profileKey, 'linkedin');
  assert.equal(classify('GitHub').profileKey, 'github');
  assert.equal(classify('Portfolio website').profileKey, 'portfolio');
});

test('profile fields: job-specific', () => {
  assert.equal(classify('Current employer').profileKey, 'currentEmployer');
  assert.equal(classify('What is your desired salary?').profileKey, 'salaryExpectation');
  assert.equal(classify('Cover letter').profileKey, 'coverLetter');
});

test('autocomplete attribute is a strong signal', () => {
  assert.equal(classify('', 'given-name').profileKey, 'firstName');
  assert.equal(classify('', 'email').profileKey, 'email');
  assert.equal(classify('', 'address-level1').profileKey, 'state');
});

test('questions are detected as questions, not profile fields', () => {
  assert.equal(classify('Why do you want to work here?').kind, 'question');
  assert.equal(classify('Tell us about yourself').kind, 'question');
  // NOT "How many years of experience…": that one is answerable from the CV
  // now (yearsExperience), so it is deliberately a profile field.
  assert.equal(classify('What would you change about our product?').kind, 'question');
  assert.equal(classify('Describe a challenge you overcame').kind, 'question');
});

test('authorization question with strong phrase stays a profile field', () => {
  // "authorized to work" is a strong phrase match → fill from CV
  assert.equal(classify('Are you authorized to work in the US?').profileKey, 'citizenship');
  assert.equal(classify('Are you legally authorized to work in the country of employment for this position?').profileKey, 'citizenship');
  assert.equal(classify('Will you require visa sponsorship now or in the future?').profileKey, 'visaSponsorship');
  assert.equal(classify('How did you learn about this job opening?').profileKey, 'howHeard');
  assert.equal(classify('How did you hear about us?').profileKey, 'howHeard');
});

test('memory matching reuses previously answered questions', () => {
  const memory = [
    { id: 'm1', labelKey: 'greatest strength', label: 'What is your greatest strength?', value: 'Problem solving' },
  ];
  const res = classify('What is your greatest strength?', '', memory);
  assert.equal(res.kind, 'memory');
  assert.equal(res.memoryId, 'm1');
});

test('a field the CV can answer wins over a remembered answer', () => {
  const memory = [
    { id: 'm1', labelKey: 'how many years of experience do you have', label: 'How many years of experience do you have?', value: '5 years' },
  ];
  // The remembered text is unverified; the work history is a fact.
  assert.equal(classify('Years of experience?', '', memory).profileKey, 'yearsExperience');
});

test('memory does not override a strong profile match', () => {
  const memory = [
    { id: 'm1', labelKey: 'email', label: 'Email', value: 'someone@else.com' },
  ];
  const res = classify('Email address', '', memory);
  assert.equal(res.kind, 'profile');
  assert.equal(res.profileKey, 'email');
});

test('sensitive labels are flagged', () => {
  assert.equal(S.isSensitiveLabel('Social Security Number'), true);
  assert.equal(S.isSensitiveLabel('Password'), true);
  assert.equal(S.isSensitiveLabel('Credit card number'), true);
  assert.equal(S.isSensitiveLabel('First name'), false);
});

test('sensitive labels match whole words only, so real questions are not skipped', () => {
  // "ein" inside "seeing" used to flag the whole question as sensitive.
  assert.equal(S.isSensitiveLabel('Were you familiar with Capital.com as an employer before seeing this role?'), false);
  assert.equal(S.isSensitiveLabel('What is your notice period?'), false);
  assert.equal(S.isSensitiveLabel('Why are you interested in this position?'), false);
  assert.equal(S.isSensitiveLabel('Please enter your SSN'), true);
  assert.equal(S.isSensitiveLabel('EIN number'), true);
  assert.equal(S.isSensitiveLabel('CVV2'), true);
  assert.equal(S.isSensitiveLabel('Your passwords'), true);
  assert.equal(S.isSensitiveLabel('Do you have a PIN code?'), true);
});

test('resume and consent are special kinds', () => {
  assert.equal(classify('Upload your resume').kind, 'resume');
  assert.equal(classify('I agree to the terms and conditions').kind, 'consent');
});

test('unknown labels stay unknown', () => {
  assert.equal(classify('Qwerty asdfgh').kind, 'unknown');
});

test('fuzzy fallback maps near-miss labels to a profile field', () => {
  // "Given" shares no keyword token, but is similar to the "given name"
  // candidate → still maps to firstName so it gets filled from the CV.
  assert.equal(classify('Given').profileKey, 'firstName');
  assert.equal(classify('Contact number').profileKey, 'phone');
});

test('bestMemoryFor finds similar questions', () => {
  const memory = [
    { id: 'm2', labelKey: 'what are your salary expectations', value: 'Open to discussion' },
  ];
  const hit = S.bestMemoryFor('Salary expectations?', memory);
  assert.ok(hit);
  assert.equal(hit.value, 'Open to discussion');
  // "current salary" and "salary expectations" are two different questions, so
  // the expectation one must not inherit the current-salary answer.
  assert.equal(S.bestMemoryFor('What are your salary expectations?',
    [{ id: 'm9', labelKey: 'what is your current salary', value: '14,000 AED' }]), null);
});

/*
 * Question numbering is not part of the question.
 *
 * Forms number their questions ("1. Notice period", "Q3: …"). The number used
 * to count as a distinctive word, so the same question asked on another site was
 * a different question and the saved answer was never reused.
 */
test('question numbering does not make a new question', () => {
  assert.equal(S.sameQuestionLabel('2. Notice period', 'Notice period'), true);
  assert.equal(S.sameQuestionLabel('Q3: What is your salary expectation?', 'Salary expectation'), true);
  assert.equal(S.questionKey('12. Notice Period?'), 'notice period');
  assert.equal(S.questionKey('Q3: Salary expectation'), 'salary expectation');
  const mem = [{ id: 'm1', labelKey: 'notice period', label: 'Notice period', value: '1 month' }];
  assert.equal((S.bestMemoryFor('2. Notice period', mem) || {}).value, '1 month');
  /* Strip the number, not the subject: two numbered questions that name
   * different employers are still two questions. */
  assert.equal(S.sameQuestionLabel('1. Have you worked at Kangaroo Rewards?', '2. Have you worked at Salient Fidelity?'), false);
});

test('bestMemoryFor does NOT match random keywords from a different question', () => {
  const memory = [
    { id: 'm1', labelKey: 'what is your current salary', value: '14,000 AED' },
    { id: 'm2', labelKey: 'describe your notice period', value: 'One month' },
  ];
  // Shares filler words ("what is your") but is a different question.
  assert.equal(S.bestMemoryFor('What is your current location?', memory), null);
  // Shares only generic prompt verbs, no decisive token.
  assert.equal(S.bestMemoryFor('Describe your ideal team and work style', memory), null);
  // A different question that merely shares a keyword is not answered: an
  // expectation is not what the user is paid today.
  assert.equal(S.bestMemoryFor('What is your salary expectation for this role?', memory), null);
  // Containment of a real 2+-word phrase still matches its own question.
  const hit2 = S.bestMemoryFor('Please describe your notice period in detail', memory);
  assert.ok(hit2);
  assert.equal(hit2.value, 'One month');
});
/* ── Fields the dictionary used to miss (identity, entitlement, activity) ── */

test('profile fields: identity and entitlement', () => {
  assert.equal(classify('Middle name').profileKey, 'middleName');
  assert.equal(classify('Nationality').profileKey, 'nationality');
  assert.equal(classify('Country of citizenship').profileKey, 'nationality');
  assert.equal(classify('Date of birth').profileKey, 'dateOfBirth');
  assert.equal(classify('DOB').profileKey, 'dateOfBirth');
  assert.equal(classify('Marital status').profileKey, 'maritalStatus');
  assert.equal(classify('Do you have a valid driving licence?').profileKey, 'drivingLicense');
  assert.equal(classify('Security clearance level').profileKey, 'securityClearance');
});

test('profile fields: activity and preferences', () => {
  assert.equal(classify('Willing to relocate').profileKey, 'relocation');
  assert.equal(classify('Preferred shift').profileKey, 'shiftPreference');
  assert.equal(classify('Willing to travel').profileKey, 'travel');
  assert.equal(classify('Professional memberships').profileKey, 'memberships');
  assert.equal(classify('Awards and honours').profileKey, 'awards');
  assert.equal(classify('Volunteering').profileKey, 'volunteering');
  assert.equal(classify('Hobbies and interests').profileKey, 'hobbies');
});

test('years of experience is a numeric field, not an unanswerable question', () => {
  const q = classify('How many years of experience do you have?');
  assert.equal(q.kind, 'profile');
  assert.equal(q.profileKey, 'yearsExperience');
  assert.equal(classify('Years of experience').profileKey, 'yearsExperience');
  assert.equal(classify('Total years of work experience *').profileKey, 'yearsExperience');
});

test('question detection: conditional follow-ups and prompts', () => {
  assert.equal(classify('If yes, please explain').kind, 'question');
  assert.equal(classify('Please specify').kind, 'question');
  assert.equal(classify('Reason for leaving').kind, 'question');
  assert.equal(classify('Rate your English').kind, 'question');
  assert.equal(classify('Do you have any questions for us').kind, 'question');
});

test('question detection: an auxiliary verb opening is a question without a "?"', () => {
  assert.equal(S.isQuestionLabel('Do you require sponsorship'), true);
  assert.equal(S.isQuestionLabel('Are you currently employed'), true);
  assert.equal(S.isQuestionLabel('Have you worked here before'), true);
  // A single word is never treated as a sentence question.
  assert.equal(S.isQuestionLabel('Can'), false);
  assert.equal(S.isQuestionLabel('Email address'), false);
});

/* ---------------- similar questions keep distinct answers ---------------- */

// Site-specific questions — the CV dictionary covers neither, so these are
// answered from memory alone.
const memoryRows = [
  { id: 'm1', labelKey: 'have you worked at salient fidelity before', label: 'Have you worked at Salient Fidelity before?', value: 'Yes' },
];

test('memory: the same question asked differently gets its remembered answer', () => {
  const r = classify('Have you previously worked at Salient Fidelity?', '', memoryRows);
  assert.equal(r.kind, 'memory');
  assert.equal(r.memoryId, 'm1');
});

test('memory: a similar question about a different thing does NOT inherit the answer', () => {
  // One word apart, 0.4 alike — the old similarity rule could answer this with
  // the other employer's answer; now the user answers it once (widget "Answer").
  const other = classify('Have you previously worked at Kangaroo Rewards?', '', memoryRows);
  assert.notEqual(other.kind, 'memory');
  assert.equal(S.sameQuestionLabel('have you worked at salient fidelity before', 'have you previously worked at kangaroo rewards'), false);
  assert.equal(S.sameQuestionLabel('have you previously worked at salient fidelity', 'have you worked at salient fidelity before'), true);
});

test('memory: an AI answer is never seeded from a different question', () => {
  assert.equal(S.bestMemoryFor('Have you previously worked at Kangaroo Rewards?', memoryRows), null);
  assert.equal(S.bestMemoryFor('Have you previously worked at Salient Fidelity?', memoryRows).id, 'm1');
});

test('questionKind routes an answer strategy', () => {
  assert.equal(S.questionKind('Do you require sponsorship?'), 'yesno');
  assert.equal(S.questionKind('Are you currently employed?'), 'yesno');
  assert.equal(S.questionKind('How many years of experience do you have?'), 'number');
  assert.equal(S.questionKind('Number of months in the role'), 'number');
  assert.equal(S.questionKind('When can you start?'), 'date');
  assert.equal(S.questionKind('Date of joining'), 'date');
  assert.equal(S.questionKind('Tell us about a challenge you solved'), 'text');
  assert.equal(S.questionKind(''), 'text');
});

/*
 * A question keeps its question mark.
 *
 * classifyLabel used to test isQuestionLabel on the normalized label, which
 * has already dropped the '?'. A long screening question then fell through to
 * a weak single-word profile match: "…contract you closed in the last 24
 * months?" became last name (from "last"), and "…for a role based in Dubai…"
 * became location (from "based in").
 */
test('long screening questions stay questions, not weak keyword matches', () => {
  assert.equal(classify('What is the largest B2B Learning & Development contract you personally closed in the last 24 months?*').kind, 'question');
  assert.equal(classify('What is your salary budget expectation for a role based in Dubai, and would you be comfortable with it?*').kind, 'question');
  assert.equal(classify('How many years of professional experience do you have in B2B sales or business development?*').kind, 'question');
  // Short questions that ARE about a profile field still map to it.
  assert.equal(classify('Do you have valid UAE driving license?*').profileKey, 'drivingLicense');
  assert.equal(classify('What is your notice period?').profileKey, 'noticePeriod');
  assert.equal(classify('How many years of experience do you have?').profileKey, 'yearsExperience');
});

test('isQuestionRow counts question-labelled groups as questions', () => {
  assert.equal(S.isQuestionRow({ kind: 'radio-other', label: 'Have you personally sold L&D solutions?' }), true);
  assert.equal(S.isQuestionRow({ kind: 'radio-other', label: 'Preferred start month' }), false);
  assert.equal(S.isQuestionRow({ kind: 'question', label: 'Anything else?' }), true);
});

/*
 * A saved answer to the same question is filled again — even when the form
 * drops the question mark. A weak one-word profile match used to come first,
 * so a saved screening question was not reused.
 */
test('a saved answer to the exact same question wins over a weak profile match', () => {
  const q = 'What is the largest B2B Learning & Development contract you personally closed in the last 24 months';
  const memory = [{ id: 'm1', labelKey: S.normalizeText(q), label: q, value: '5M AED' }];
  const res = classify(q, '', memory);
  assert.equal(res.kind, 'memory');
  assert.equal(res.memoryId, 'm1');
  assert.equal(classify(q + '?*', '', memory).kind, 'memory');
});

/*
 * Notice period in days and in months are two questions with two answers:
 * they never share a saved answer, and each keeps its own key.
 */
test('notice period questions keep their unit apart', () => {
  assert.equal(S.questionKey('Notice period (in days)'), 'notice period in days');
  assert.equal(S.questionKey('Notice period (in months)'), 'notice period in months');
  assert.equal(S.sameQuestionLabel('notice period in days', 'notice period in months'), false);
  assert.equal(S.durationUnit('Notice period (in days)'), 'days');
  assert.equal(S.durationUnit('Notice period in weeks'), 'weeks');
  assert.equal(S.durationUnit('Notice period'), '');
  const memory = [{ id: 'm2', labelKey: 'notice period in days', label: 'Notice period (in days)', value: '45 days' }];
  assert.equal(classify('Notice period (in days)', '', memory).kind, 'memory');
  assert.notEqual(classify('Notice period (in months)', '', memory).kind, 'memory');
});

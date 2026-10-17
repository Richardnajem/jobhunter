'use strict';

const { test } = require('node:test');
const assert = require('node:assert/strict');

require('../lib/prompt.js');
const P = globalThis.PromptLib;

const sampleProfile = {
  basics: {
    fullName: 'Alex Johnson',
    email: 'alex@example.com',
    city: 'Austin',
    state: 'TX',
    summary: 'Backend engineer with 6 years of experience in Node.js and Python.',
    skills: 'Node.js, Python, PostgreSQL, Docker',
    salaryExpectation: '$110k–$130k',
  },
  experiences: [
    { title: 'Senior Backend Engineer', company: 'Acme Corp', startDate: '2021-01', endDate: '', current: true, description: 'Led API platform serving 2M users.' },
  ],
  educations: [
    { school: 'State University', degree: 'BSc', field: 'Computer Science' },
  ],
};

test('profile context includes the CV facts', () => {
  const ctx = P.buildProfileContext(sampleProfile);
  assert.ok(ctx.includes('Alex Johnson'));
  assert.ok(ctx.includes('Acme Corp'));
  assert.ok(ctx.includes('State University'));
  assert.ok(ctx.includes('$110k–$130k'));
});

test('question messages include question, profile, and safety rules', () => {
  const messages = P.buildQuestionMessages('Why do you want to work here?', sampleProfile, []);
  assert.equal(messages[0].role, 'system');
  assert.ok(messages[0].content.includes('Never invent'));
  assert.ok(messages[1].content.includes('Why do you want to work here?'));
  assert.ok(messages[1].content.includes('Acme Corp'));
});

test('similar answers are seeded into the user message', () => {
  const messages = P.buildQuestionMessages('Describe a challenge you overcame', sampleProfile, [
    { value: 'I fixed a flaky CI pipeline.' },
  ]);
  assert.ok(messages[1].content.includes('flaky CI pipeline'));
});

test('NEEDS_INPUT detection', () => {
  assert.equal(P.isNeedsInput('NEEDS_INPUT: I do not have salary info in the CV.'), true);
  assert.equal(P.isNeedsInput('needs_input: cannot answer from profile'), true);
  assert.equal(P.isNeedsInput('I am excited about this role because…'), false);
});

test('empty profile produces a helpful context', () => {
  const ctx = P.buildProfileContext({ basics: {} });
  assert.equal(ctx, '');
  const messages = P.buildQuestionMessages('Tell me about yourself', { basics: {} }, []);
  assert.ok(messages[1].content.includes('no profile saved yet'));
});

test('buildChoiceQuestionMessages builds prompt with options and profile context', () => {
  const messages = P.buildChoiceQuestionMessages(
    'Are you legally authorized to work in the UAE?',
    ['Yes', 'No', 'Will require sponsorship'],
    sampleProfile
  );
  assert.equal(messages[0].role, 'system');
  assert.ok(messages[0].content.includes('multiple-choice question or dropdown'));
  assert.ok(messages[1].content.includes('Available options:'));
  assert.ok(messages[1].content.includes('1. Yes'));
  assert.ok(messages[1].content.includes('2. No'));
  assert.ok(messages[1].content.includes('3. Will require sponsorship'));
});

test('buildExtractCVMessages builds structured extraction prompt', () => {
  assert.equal(P.buildExtractCVMessages(''), null);
  const messages = P.buildExtractCVMessages('Richard Najem\nAbu Dhabi\nrichard@example.com');
  assert.equal(messages.length, 2);
  assert.equal(messages[0].role, 'system');
  assert.ok(messages[0].content.includes('resume and CV data extractor'));
  assert.ok(messages[1].content.includes('Richard Najem'));
  assert.ok(messages[1].content.includes('"basics"'));
});

test('parseExtractedCV correctly parses raw JSON and markdown code fences', () => {
  assert.equal(P.parseExtractedCV(null), null);
  assert.equal(P.parseExtractedCV('bad json string'), null);

  const rawJson = JSON.stringify({
    basics: { fullName: 'Richard Najem', email: 'richard@example.com' },
    experiences: [{ title: 'Operations Manager', company: 'Gozilla' }],
    educations: [{ school: 'LAU', degree: 'BS' }],
  });

  // Plain JSON
  const p1 = P.parseExtractedCV(rawJson);
  assert.ok(p1 !== null);
  assert.equal(p1.basics.fullName, 'Richard Najem');
  assert.equal(p1.experiences[0].company, 'Gozilla');

  // Markdown code fence wrapped JSON
  const fenced = '```json\n' + rawJson + '\n```';
  const p2 = P.parseExtractedCV(fenced);
  assert.ok(p2 !== null);
  assert.equal(p2.basics.fullName, 'Richard Najem');
  assert.equal(p2.educations[0].school, 'LAU');
});

test('buildCoverLetterPrompt builds 3-paragraph tailored cover letter prompt', () => {
  const messages = P.buildCoverLetterPrompt('Cybersecurity Sales Specialist', 'Fortinet', sampleProfile);
  assert.equal(messages.length, 2);
  assert.equal(messages[0].role, 'system');
  assert.ok(messages[0].content.includes('expert career consultant'));
  assert.ok(messages[0].content.includes('3 concise, impactful paragraphs'));
  assert.ok(messages[0].content.includes('Never invent'));
  assert.equal(messages[1].role, 'user');
  assert.ok(messages[1].content.includes('Position applying for: Cybersecurity Sales Specialist'));
  assert.ok(messages[1].content.includes('Company name: Fortinet'));
  assert.ok(messages[1].content.includes('Alex Johnson'));
});

test('buildQuestionMessages includes guidance for years of experience and residency deduction', () => {
  const messages = P.buildQuestionMessages('How many years of experience do you have in sales?', sampleProfile, []);
  assert.ok(messages[0].content.includes('calculate the total cumulative years'));
  assert.ok(messages[0].content.includes('cross-reference the applicant'));
});

test('buildVisionAssistMessages builds multimodal prompt with screenshot and field context', () => {
  const unfilled = [
    { label: 'Desired salary', type: 'text', options: ['AED', 'USD'] },
    { label: 'Country of employment', type: 'select', options: ['United Arab Emirates', 'Other'] },
  ];
  const screenshot = 'data:image/jpeg;base64,mockImageData123';
  const messages = P.buildVisionAssistMessages(unfilled, sampleProfile, screenshot);
  assert.equal(messages.length, 2);
  assert.equal(messages[0].role, 'system');
  assert.ok(messages[0].content.includes('vision capabilities'));
  // The candidate line is built from the profile, not hardcoded.
  assert.ok(messages[0].content.includes('Candidate: Alex Johnson'));
  assert.equal(messages[1].role, 'user');
  assert.ok(Array.isArray(messages[1].content));
  assert.equal(messages[1].content[0].type, 'image_url');
  assert.equal(messages[1].content[0].image_url.url, screenshot);
  assert.equal(messages[1].content[1].type, 'text');
  assert.ok(messages[1].content[1].text.includes('Desired salary'));
});

test('parseVisionAnswers parses JSON response and markdown code fences', () => {
  const jsonResp = '```json\n{\n  "answers": [\n    { "index": 1, "label": "Describe your Capabilities", "value": "Experienced B2B sales and operations professional." },\n    { "index": 2, "label": "Can you Join immediately ?", "value": "Yes, I am available immediately." }\n  ],\n  "summary": "Filled 2 fields based on CV."\n}\n```';
  const parsed = P.parseVisionAnswers(jsonResp);
  assert.equal(parsed.answers.length, 2);
  assert.equal(parsed.answers[0].index, 1);
  assert.equal(parsed.answers[0].value, 'Experienced B2B sales and operations professional.');
  assert.equal(parsed.answers[1].value, 'Yes, I am available immediately.');
  assert.equal(parsed.summary, 'Filled 2 fields based on CV.');
});

test('buildBatchQuestionMessages and parseBatchAnswers correctly handle multi-question batching', () => {
  const questions = [
    { label: 'Describe your Capabilities - Briefly' },
    { label: 'Are you Civil, or MEP project Manager ?' },
    { label: 'Can you Join immediately ?' },
  ];
  const messages = P.buildBatchQuestionMessages(questions, sampleProfile);
  assert.equal(messages.length, 2);
  assert.equal(messages[0].role, 'system');
  assert.ok(messages[0].content.includes('Answer EVERY question in the FIRST PERSON'));
  assert.equal(messages[1].role, 'user');
  assert.ok(messages[1].content.includes('Describe your Capabilities - Briefly'));
  assert.ok(messages[1].content.includes('Are you Civil, or MEP project Manager ?'));

  const modelOutput = '```json\n{\n  "answers": [\n    { "index": 1, "value": "6+ years in B2B sales and operations." },\n    { "index": 2, "value": "Operations and technical project manager." },\n    { "index": 3, "value": "Yes, I can join immediately." }\n  ]\n}\n```';
  const answers = P.parseBatchAnswers(modelOutput);
  assert.equal(answers.length, 3);
  assert.equal(answers[0].index, 1);
  assert.equal(answers[0].value, '6+ years in B2B sales and operations.');
  assert.equal(answers[2].value, 'Yes, I can join immediately.');
});
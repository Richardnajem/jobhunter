'use strict';

const test = require('node:test');
const assert = require('node:assert');
const { importResume, extractBasics, extractCv, MIN_TEXT_CHARS } = require('../lib/resume-import');
require('../../extension/lib/prompt.js');
const PromptLib = globalThis.PromptLib;

/** A one-page, text-based PDF — the same minimal writer the tools use. */
function makePdf(lines) {
  const content = (lines || []).map((line, i) => {
    const y = 750 - i * 18;
    const safe = String(line).replace(/\\/g, '\\\\').replace(/\(/g, '\\(').replace(/\)/g, '\\)');
    return `BT /F1 12 Tf 50 ${y} Td (${safe}) Tj ET`;
  }).join('\n');
  const stream = Buffer.from(content, 'latin1');
  const objs = [
    '1 0 obj<< /Type /Catalog /Pages 2 0 R >>endobj',
    '2 0 obj<< /Type /Pages /Kids [3 0 R] /Count 1 >>endobj',
    '3 0 obj<< /Type /Page /Parent 2 0 R /MediaBox [0 0 612 792] /Contents 4 0 R /Resources << /Font << /F1 5 0 R >> >> >>endobj',
    `4 0 obj<< /Length ${stream.length} >>stream\n${content}\nendstream\nendobj`,
    '5 0 obj<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica >>endobj',
  ];
  let body = '%PDF-1.4\n';
  const offsets = [0];
  for (const obj of objs) {
    offsets.push(Buffer.byteLength(body, 'latin1'));
    body += obj + '\n';
  }
  const xrefStart = Buffer.byteLength(body, 'latin1');
  let xref = `xref\n0 ${objs.length + 1}\n0000000000 65535 f \n`;
  for (let i = 1; i <= objs.length; i++) {
    xref += String(offsets[i]).padStart(10, '0') + ' 00000 n \n';
  }
  body += xref + `trailer<< /Size ${objs.length + 1} /Root 1 0 R >>\nstartxref\n${xrefStart}\n%%EOF\n`;
  return body;
}

const CV_LINES = [
  'Jordan Demo',
  'Abu Dhabi, United Arab Emirates',
  'jordan.demo@example.com',
  '+971 50 123 4567',
  'linkedin.com/in/jordan-demo',
  '',
  'Operations Specialist with sample experience in scheduling and reporting.',
];

function pdfFile(lines) {
  const buf = Buffer.from(makePdf(lines), 'latin1');
  return { name: 'jordan-demo-cv.pdf', type: 'application/pdf', base64: buf.toString('base64') };
}

test('extracts contact details that are literally in the text', () => {
  const found = extractBasics(CV_LINES.join('\n'));
  assert.equal(found.fullName, 'Jordan Demo');
  assert.equal(found.firstName, 'Jordan');
  assert.equal(found.lastName, 'Demo');
  assert.equal(found.email, 'jordan.demo@example.com');
  assert.equal(found.phone, '+971 50 123 4567');
  assert.equal(found.linkedin, 'https://linkedin.com/in/jordan-demo');
});

test('does not mistake a date range for a phone number', () => {
  const found = extractBasics('Jordan Demo\n2019 - 2024\njordan@example.com');
  assert.equal(found.phone, undefined);
});

test('imports a text-based PDF into resumeText and resumeFile', async () => {
  const file = pdfFile(CV_LINES);
  const result = await importResume({ basics: {}, resumeText: '' }, file);
  assert.equal(result.ok, true, result.error);
  assert.ok(result.text.includes('Jordan Demo'));
  assert.ok(result.text.includes('jordan.demo@example.com'));
  assert.equal(result.pages, 1);
  assert.equal(result.profile.resumeMeta.name, 'jordan-demo-cv.pdf');
  assert.equal(result.profile.resumeFile.type, 'application/pdf');
  assert.equal(result.profile.resumeFile.base64, file.base64);
  assert.equal(result.profile.basics.email, 'jordan.demo@example.com');
  assert.ok(result.filled.includes('fullName'));

  // This is the exact profile object the AI prompt builder receives.
  const context = PromptLib.buildProfileContext(result.profile);
  assert.ok(context.includes('Full resume text:'));
  assert.ok(context.includes('Operations Specialist with sample experience'));
});

test('never overwrites contact details the user already saved', async () => {
  const result = await importResume({
    basics: { email: 'keep@example.com', fullName: 'Existing Name' },
  }, pdfFile(CV_LINES));
  assert.equal(result.ok, true, result.error);
  assert.equal(result.profile.basics.email, 'keep@example.com');
  assert.equal(result.profile.basics.fullName, 'Existing Name');
  assert.ok(!result.filled.includes('email'));
  assert.ok(!result.filled.includes('fullName'));
});

test('imports plain text and markdown resumes', async () => {
  const text = 'Jordan Demo\njordan@example.com\n' + 'x'.repeat(MIN_TEXT_CHARS);
  for (const name of ['cv.txt', 'cv.md']) {
    const result = await importResume({}, {
      name,
      type: 'text/plain',
      base64: Buffer.from(text).toString('base64'),
    });
    assert.equal(result.ok, true, result.error);
    assert.ok(result.profile.resumeText.includes('jordan@example.com'));
  }
});

test('rejects a PDF with no selectable text instead of storing an empty CV', async () => {
  const result = await importResume({}, pdfFile([]));
  assert.equal(result.ok, false);
  assert.match(result.error, /no selectable text|too little text/i);
});

test('rejects unsupported types and files that only claim to be PDFs', async () => {
  const docx = await importResume({}, {
    name: 'cv.docx',
    base64: Buffer.from('not a docx').toString('base64'),
  });
  assert.equal(docx.ok, false);
  assert.match(docx.error, /Unsupported/);

  const fake = await importResume({}, {
    name: 'cv.pdf',
    type: 'application/pdf',
    base64: Buffer.from('this is not a pdf').toString('base64'),
  });
  assert.equal(fake.ok, false);
  assert.match(fake.error, /not a PDF/);
});

/* ── full-CV extraction ─────────────────────────────────────────────────── */

const FULL_CV = [
  'Jordan Demo',
  'Operations Specialist | Scheduling & Reporting',
  'Abu Dhabi, United Arab Emirates | +971 50 123 4567 | jordan.demo@example.com | linkedin.com/in/jordan-demo | Visa Status: Employment Visa',
  'Summary',
  'Operations Specialist with sample experience in scheduling and reporting across logistics teams.',
  'Experience',
  'Senior Scheduler | Acme Logistics UAE 01/2023 – Current',
  '• Built the weekly dispatch plan for 40 vehicles.',
  '• Cut reporting time by 30% with automated sheets.',
  'Planner | Beta Freight 03/2021 – 12/2022',
  '• Owned route planning for the northern region.',
  'EDUCATION & LANGUAGES',
  'Education: B.Sc. in Industrial Engineering, Minor in Statistics – Demo University (09/2016 – 06/2020)',
  'Languages: English (Fluent), Arabic (Native)',
  'SKILLS',
  'Scheduling: route planning, dispatch, KPI reporting',
  'CERTIFICATIONS',
  'Six Sigma Yellow Belt',
  'PROJECTS & HIGHLIGHTS',
  'Route AI: automated dispatch suggestions using a local model.',
].join('\n');

test('extracts the whole CV, not just the contact block', () => {
  const r = extractCv(FULL_CV);
  assert.equal(r.basics.city, 'Abu Dhabi');
  assert.equal(r.basics.country, 'United Arab Emirates');
  assert.equal(r.basics.location, 'Abu Dhabi, United Arab Emirates');
  assert.equal(r.basics.citizenship, 'Employment Visa');
  assert.equal(r.basics.headline, 'Operations Specialist | Scheduling & Reporting');
  assert.equal(r.basics.currentTitle, 'Operations Specialist');
  assert.match(r.basics.summary, /sample experience in scheduling/);
  assert.match(r.basics.skills, /route planning/);
  assert.match(r.basics.languages, /English \(Fluent\)/);
  assert.equal(r.basics.certifications, 'Six Sigma Yellow Belt');
  assert.match(r.basics.projects, /Route AI/);
});

test('work history: YYYY-MM dates, newest first, bullets only under their own role', () => {
  const r = extractCv(FULL_CV);
  assert.equal(r.experiences.length, 2);
  const [first, second] = r.experiences;
  assert.equal(first.title, 'Senior Scheduler');
  assert.equal(first.company, 'Acme Logistics UAE');
  assert.equal(first.startDate, '2023-01');
  assert.equal(first.endDate, 'Present');
  assert.equal(first.current, true);
  assert.match(first.description, /dispatch plan for 40 vehicles/);
  assert.equal(second.title, 'Planner');
  assert.equal(second.startDate, '2021-03');
  assert.equal(second.endDate, '2022-12');
  assert.equal(second.current, false);
  // The dates are in the format the fill engine parses for "years of experience".
  for (const x of r.experiences) assert.match(x.startDate, /^\d{4}-\d{2}$/);
});

test('bullets that follow no role line are never attached to a role', () => {
  const text = [
    'Jordan Demo',
    'jordan.demo@example.com',
    'Experience',
    '• A stray bullet above the first role.',
    'Senior Scheduler | Acme Logistics 01/2023 – 12/2023',
  ].join('\n');
  const r = extractCv(text);
  assert.equal(r.experiences.length, 1);
  assert.equal(r.experiences[0].description, '');
});

test('education line splits into degree / major / minor / school / graduation year', () => {
  const r = extractCv(FULL_CV);
  assert.equal(r.educations.length, 1);
  const e = r.educations[0];
  assert.equal(e.degree, 'B.Sc. in Industrial Engineering');
  assert.equal(e.major, 'Industrial Engineering');
  assert.equal(e.minor, 'Statistics');
  assert.equal(e.school, 'Demo University');
  assert.equal(e.startDate, '2016-09');
  assert.equal(e.endDate, '2020-06');
  assert.equal(r.basics.graduationYear, '2020');
  assert.equal(r.basics.graduationDate, '2020-06');
  // The one-line summary keeps the CV's own wording (label removed, dates kept).
  assert.equal(r.basics.education, 'B.Sc. in Industrial Engineering, Minor in Statistics – Demo University (09/2016 – 06/2020)');
  assert.ok(!/^education\s*:/i.test(r.basics.education));
});

test('a CV with no history or education produces no such keys — and says so', async () => {
  const text = 'Jordan Demo\njordan.demo@example.com\n\n' + 'x'.repeat(MIN_TEXT_CHARS);
  const r = extractCv(text);
  assert.equal(r.experiences.length, 0);
  assert.equal(r.educations.length, 0);
  assert.equal('degree' in r.basics, false);
  assert.equal('school' in r.basics, false);

  const imported = await importResume({}, {
    name: 'cv.txt',
    type: 'text/plain',
    base64: Buffer.from(text).toString('base64'),
  });
  assert.equal(imported.ok, true, imported.error);
  assert.deepEqual(imported.profile.experiences, []);
  assert.ok(imported.warnings.some((w) => /No dated work history/.test(w)));
  assert.ok(imported.warnings.some((w) => /No education line/.test(w)));
});

test('imports the whole CV into the profile the AI prompt reads', async () => {
  const result = await importResume({}, {
    name: 'jordan-demo-cv.txt',
    type: 'text/plain',
    base64: Buffer.from(FULL_CV).toString('base64'),
  });
  assert.equal(result.ok, true, result.error);
  assert.equal(result.profile.experiences.length, 2);
  assert.equal(result.profile.educations.length, 1);
  assert.ok(result.filled.some((f) => /^experiences \(2\)$/.test(f)));
  assert.ok(result.filled.some((f) => /^educations \(1\)$/.test(f)));

  // This is the context the local model is given for every question.
  const context = PromptLib.buildProfileContext(result.profile);
  assert.ok(context.includes('Work experience:'), context);
  assert.ok(context.includes('Senior Scheduler at Acme Logistics UAE'), context);
  assert.ok(context.includes('Education:'), context);
  assert.ok(context.includes('Demo University'), context);
  assert.ok(context.includes('Languages: English (Fluent)'), context);
});

test('history the user already has is never replaced by an import', async () => {
  const mine = [{ title: 'My own role', company: 'My employer', startDate: '2019-01', endDate: '2020-01' }];
  const result = await importResume({ basics: {}, experiences: mine, educations: [] }, {
    name: 'jordan-demo-cv.txt',
    type: 'text/plain',
    base64: Buffer.from(FULL_CV).toString('base64'),
  });
  assert.equal(result.ok, true, result.error);
  assert.deepEqual(result.profile.experiences, mine);
  assert.ok(!result.filled.some((f) => f.startsWith('experiences')));
  assert.equal(result.profile.educations.length, 1);
});

/* ── the layouts real exported CVs use ──────────────────────────────────── */

const BLOCK_CV = [
  'RICHARD NAJEM',
  'Property & Facilities Manager',
  'Dubai, UAE | +971 50 888 1234 | richard.najem@example.com',
  'linkedin.com/in/richardnajem | Nationality: Lebanese',
  '',
  'PROFESSIONAL SUMMARY',
  'Facilities and property management professional with 12+ years leading',
  'multi-site operations, lease administration and collections.',
  '',
  'WORK EXPERIENCE',
  'Facilities Manager',
  'Salient Fidelity LLC, Abu Dhabi',
  'Jan 2020 - Present',
  '- Managed 42 buildings and 300+ tenants.',
  'Senior Property Officer at Foresight Group',
  'March 2014 to December 2019',
  '- Handled contracts and rent collection.',
  'EDUCATION',
  'Bachelor of Engineering in Civil Engineering',
  'Lebanese American University, 2014',
  'SKILLS',
  'Lease administration, Yardi, MS Excel',
  'LANGUAGES: Arabic (native), English (fluent)',
  'CERTIFICATIONS: OSHA 30, PMP',
].join('\n');

test('reads role blocks written over separate title / employer / date lines', () => {
  const r = extractCv(BLOCK_CV);
  assert.equal(r.experiences.length, 2);
  const [first, second] = r.experiences;
  assert.equal(first.title, 'Facilities Manager');
  assert.equal(first.company, 'Salient Fidelity LLC');
  assert.equal(first.location, 'Abu Dhabi');
  assert.equal(first.startDate, '2020-01');
  assert.equal(first.endDate, 'Present');
  assert.equal(first.current, true);
  assert.match(first.description, /42 buildings/);
  assert.equal(second.title, 'Senior Property Officer');
  assert.equal(second.company, 'Foresight Group');
  assert.equal(second.startDate, '2014-03');
  assert.equal(second.endDate, '2019-12');
  assert.equal(second.current, false);
  assert.match(second.description, /rent collection/);
});

test('month names and two-digit years become the same ISO months the fill engine uses', () => {
  const r = extractCv([
    'Jordan Demo',
    'jordan@example.com',
    'Experience',
    'Developer | Acme Ltd',
    "Feb '19 – Sep 2021",
  ].join('\n'));
  assert.equal(r.experiences.length, 1);
  assert.equal(r.experiences[0].startDate, '2019-02');
  assert.equal(r.experiences[0].endDate, '2021-09');
  assert.equal(r.experiences[0].current, false);
});

test('a title, employer line above a date line is split on the comma', () => {
  const r = extractCv([
    'Jordan Demo',
    'jordan@example.com',
    'Experience',
    'Facilities Manager, Salient Fidelity LLC',
    '01/2020 – Present',
  ].join('\n'));
  assert.equal(r.experiences.length, 1);
  assert.equal(r.experiences[0].title, 'Facilities Manager');
  assert.equal(r.experiences[0].company, 'Salient Fidelity LLC');
});

test('education on two lines keeps degree, school and graduation year', () => {
  const r = extractCv(BLOCK_CV);
  assert.equal(r.educations.length, 1);
  const e = r.educations[0];
  assert.equal(e.degree, 'Bachelor of Engineering in Civil Engineering');
  assert.equal(e.major, 'Civil Engineering');
  assert.equal(e.school, 'Lebanese American University');
  assert.equal(e.endDate, '2014');
  assert.equal(r.basics.graduationYear, '2014');
  assert.equal(r.basics.school, 'Lebanese American University');
  assert.ok(!/^\s*education\s*:/i.test(r.basics.education || ''));
});

test('labelled languages and certifications never leak into the skills string', () => {
  const r = extractCv(BLOCK_CV);
  assert.equal(r.basics.skills, 'Lease administration, Yardi, MS Excel');
  assert.equal(r.basics.languages, 'Arabic (native), English (fluent)');
  assert.equal(r.basics.certifications, 'OSHA 30, PMP');
});

test('a lone date inside the summary never invents a job', () => {
  const r = extractCv([
    'Jordan Demo',
    'jordan@example.com',
    'Summary',
    'Worked across the region 2015 - 2019 on logistics.',
    'Some Other Heading',
    '2015 - 2019',
  ].join('\n'));
  assert.equal(r.experiences.length, 0);
});

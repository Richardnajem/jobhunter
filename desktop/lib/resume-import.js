'use strict';

/*
 * Resume/CV import for the console.
 *
 * The extension attaches `profile.resumeFile` on file-upload inputs and feeds
 * `profile.resumeText` to the local model. Importing a PDF here produces:
 *   • the extracted text (AI questions are grounded in it),
 *   • the original bytes as base64 (so the extension can upload the real PDF),
 *   • every fact a CV literally states — contact block, location, headline,
 *     summary, skills, languages, certifications, projects, education, and the
 *     work-history rows (with their bullets when they directly follow the role).
 *
 * Two rules this file does not bend:
 *   1. **Nothing is invented.** A section that isn't in the text produces no
 *      key. A bullet block that doesn't sit under a role header is left in
 *      `resumeText` (the model can still use it) instead of being guessed onto
 *      the wrong employer. A scanned PDF with no text layer is rejected with an
 *      explanation instead of storing an empty resume.
 *   2. **A value the applicant typed always wins.** Merging only fills blanks.
 *
 * No Electron imports here so `node --test` can exercise it directly.
 */

const path = require('path');

const MAX_BYTES = 15 * 1024 * 1024;
const MIN_TEXT_CHARS = 40;
const ALLOWED = new Set(['pdf', 'txt', 'md']);

const MIME = {
  pdf: 'application/pdf',
  txt: 'text/plain',
  md: 'text/markdown',
};

function fail(error, extra) {
  return Object.assign({ ok: false, error }, extra || {});
}

function normaliseText(raw) {
  return String(raw || '')
    .replace(/\r\n?/g, '\n')
    .replace(/\u00a0/g, ' ')
    .replace(/[ \t]+\n/g, '\n')
    .replace(/\n{3,}/g, '\n\n')
    .trim();
}

/** First match, cleaned up. Returns '' when absent. */
function firstMatch(text, re) {
  const m = String(text || '').match(re);
  return m ? String(m[0]).trim().replace(/[,;:]+$/, '') : '';
}

function looksLikeName(line) {
  const s = String(line || '').trim();
  if (!s || s.length < 3 || s.length > 50) return false;
  if (/[@|<>•·\d]/.test(s)) return false;
  if (/(resume|curriculum|vitae|\bcv\b|profile|contact|email|phone|mobile)/i.test(s)) return false;
  const words = s.split(/\s+/);
  if (words.length < 2 || words.length > 4) return false;
  if (!words.every((w) => /^[A-Za-z][A-Za-z'.-]*$/.test(w))) return false;
  // Avoid a headline in all-lowercase or a sentence.
  return words.some((w) => /^[A-Z]/.test(w));
}

/* ── sectioning ─────────────────────────────────────────────────────────── */

const SECTION_ALIASES = [
  ['summary', /^(summary|professional summary|profile|about( me)?|objective)\s*:?$/i],
  ['experience', /^(work\s+)?(experience|employment(\s+history)?|professional experience|career history)\s*:?$/i],
  ['education', /^(education(\s*&\s*languages?)?|academic(\s+background)?|qualifications)\s*:?$/i],
  ['skills', /^(skills|core competencies|key skills|technical skills|skills\s*&\s*tools|competencies)\s*:?$/i],
  ['languages', /^(languages)\s*:?$/i],
  ['certifications', /^(certifications?|certificates?|licen[cs]es?|courses)\s*:?$/i],
  ['projects', /^(projects?(\s*&\s*highlights?)?|highlights?|selected projects?)\s*:?$/i],
];

function sectionFor(line) {
  const s = String(line || '').trim();
  if (!s || s.length > 48) return '';
  for (const [name, re] of SECTION_ALIASES) if (re.test(s)) return name;
  return '';
}

/**
 * Split into sections by their heading lines. Content before the first heading
 * is the preamble (name / headline / contact block / any role strip).
 */
function splitSections(lines) {
  const sections = {};
  const preamble = [];
  let current = null;
  for (const line of lines) {
    const name = sectionFor(line);
    if (name) {
      current = name;
      if (!sections[name]) sections[name] = [];
      continue;
    }
    if (current) sections[current].push(line);
    else preamble.push(line);
  }
  return { sections, preamble };
}

/* Labelled one-liners such as "Education: …" / "Languages: …" that live inside
 * a combined section ("EDUCATION & LANGUAGES" is common). */
const LABEL_RE = {
  education: /^education\s*:\s*(.+)$/i,
  languages: /^languages\s*:\s*(.+)$/i,
  certifications: /^certifications?\s*:\s*(.+)$/i,
  skills: /^skills\s*:\s*(.+)$/i,
  summary: /^summary\s*:\s*(.+)$/i,
};

/* ── dates ──────────────────────────────────────────────────────────────── */

const CURRENT_WORD = /^(current|present|now|ongoing|to date|today)$/i;

/* CVs write dates as 01/2020, Jan 2020, January 2020, Jan'20 or just 2020. */
const MONTHS = {
  jan: 1, feb: 2, mar: 3, apr: 4, may: 5, jun: 6,
  jul: 7, aug: 8, sep: 9, oct: 10, nov: 11, dec: 12,
};
const MONTH_TOKEN = '(?:jan|feb|mar|apr|may|jun|jul|aug|sept?|oct|nov|dec)[a-z]*\\.?';
const DATE_TOKEN = `(?:\\d{1,2}\\/\\d{4}|\\d{1,2}\\/\\d{2}|${MONTH_TOKEN}\\s*,?\\s*'?\\d{2,4}|\\d{4})`;
const DATE_RANGE_RE = new RegExp(
  `(${DATE_TOKEN})\\s*(?:–|—|--|-|to|until)\\s*(${DATE_TOKEN}|current|present|now|ongoing|to date|today)`,
  'i'
);
/* A line that is *only* a date range (optionally with a duration or a location
 * after a dot/bullet separator): "Jan 2020 – Present", "(03/2021 - 12/2022)". */
function dateOnlyRange(line) {
  const s = String(line || '').trim().replace(/^[([\s]+|[)\]]+$/g, '');
  if (!s) return null;
  const m = s.match(DATE_RANGE_RE);
  if (!m || m.index !== 0) return null;
  const rest = s.slice(m[0].length).trim();
  // "· Dubai" is a location; "(2 yrs 3 mos)" is noise; anything else means the
  // line is prose that happens to contain dates.
  let location = '';
  const loc = rest.match(/^[·•|,–—-]+\s*([A-Za-z][A-Za-z .,'-]{1,40})$/);
  if (loc) location = loc[1].trim();
  else if (rest && !/^[(\[]?[\d\s.,+a-z]*\b(yrs?|years?|mos?|months?)\b[\s\S]*[)\]]?$/i.test(rest)) return null;
  return { startRaw: m[1], endRaw: m[2], location };
}

function isoMonth(raw) {
  const s = String(raw || '').trim().replace(/\.$/, '');
  let m = s.match(/^(\d{1,2})\/(\d{4})$/);
  if (m) return `${m[2]}-${String(m[1]).padStart(2, '0')}`;
  m = s.match(/^(\d{1,2})\/(\d{2})$/);
  if (m) return `20${m[2]}-${String(m[1]).padStart(2, '0')}`;
  m = s.match(/^(\d{4})[-/](\d{1,2})$/);
  if (m) return `${m[1]}-${String(m[2]).padStart(2, '0')}`;
  m = s.match(/^([a-z]+)\.?\s*,?\s*'?(\d{2,4})$/i);
  if (m) {
    const month = MONTHS[m[1].slice(0, 3).toLowerCase()];
    if (month) {
      const year = m[2].length === 2 ? `20${m[2]}` : m[2];
      return `${year}-${String(month).padStart(2, '0')}`;
    }
  }
  m = s.match(/^(\d{4})$/);
  if (m) return m[1];
  return '';
}

function isBullet(line) {
  return /^\s*[•·*▪◦‣-]\s+/.test(line);
}

function bulletText(line) {
  return String(line).replace(/^\s*[•·*▪◦‣-]\s+/, '').trim();
}

/* ── work history ───────────────────────────────────────────────────────── */

/**
 * One role line → one experience row. Only two shapes are accepted, because
 * both keep the employer and the title literally separable:
 *   "Senior Coordinator | Salient Fidelity LLC UAE 09/2025 – Current"
 *   "Senior Coordinator at Salient Fidelity LLC 09/2025 – Current"
 * Anything else is left to the model rather than guessed at.
 */
function parseRoleLine(line) {
  const s = String(line || '').trim();
  if (!s) return null;
  const m = s.match(DATE_RANGE_RE);
  if (!m) return null;

  const head = s.slice(0, m.index).replace(/[\s|,–—-]+$/, '').trim();
  if (!head) return null;

  let title = '';
  let company = '';
  if (head.includes('|')) {
    const parts = head.split('|').map((p) => p.trim()).filter(Boolean);
    title = parts.shift() || '';
    company = parts.join(' | ');
  } else {
    const at = head.match(/^(.+?)\s+at\s+(.+)$/i);
    if (!at) return null;
    title = at[1].trim();
    company = at[2].trim();
  }
  if (!title || !company) return null;
  // A "role" with a sentence in it is a summary line, not a job.
  if (title.length > 90 || company.length > 90) return null;

  const startRaw = m[1];
  const endRaw = m[2];
  const current = CURRENT_WORD.test(endRaw);
  const startDate = isoMonth(startRaw);
  const endDate = current ? 'Present' : isoMonth(endRaw);
  if (!startDate) return null;
  if (!current && !endDate) return null;

  const where = splitLocation(company);
  return { title, company: where.company, location: where.location, startDate, endDate, current, description: '' };
}

/* "Salient Fidelity LLC, Dubai" / "Salient Fidelity LLC (Dubai)" → company +
 * location. Only a short trailing place name is split off, never a trade name. */
const COMPANY_SUFFIX = /(ltd|llc|l\.l\.c|inc|corp|co\.|company|group|holdings|industries|trading|contracting|consult\w*|solutions|services|systems|bank|university|college|school|institute|hospital|plc|gmbh|sarl|est\.|establishment)/i;
function splitLocation(raw) {
  let company = String(raw || '').trim().replace(/[\s|,;–—-]+$/, '').trim();
  let location = '';
  const paren = company.match(/\(([^)]{2,40})\)/);
  if (paren && !COMPANY_SUFFIX.test(paren[1])) {
    location = paren[1].trim();
    company = (company.slice(0, paren.index) + company.slice(paren.index + paren[0].length)).replace(/\s+/g, ' ').trim();
  }
  const comma = company.match(/^(.+?),\s*([A-Za-z][A-Za-z .'-]{1,30})$/);
  if (comma && !COMPANY_SUFFIX.test(comma[2]) && comma[2].split(/\s+/).length <= 3) {
    company = comma[1].trim();
    if (!location) location = comma[2].trim();
  }
  return { company, location };
}

function looksLikeCompany(line) {
  return COMPANY_SUFFIX.test(String(line || '')) || /[,]\s*[A-Z][a-z]/.test(String(line || ''));
}

/* A line that can't be a job title or an employer: a sentence, a bullet, a
 * heading, a date, a contact detail, or something far too long. */
function isBlockNoise(line) {
  const s = String(line || '').trim();
  if (!s || s.length > 90) return true;
  if (isBullet(s) || sectionFor(s)) return true;
  if (dateOnlyRange(s) || parseRoleLine(s)) return true;
  if (/@|https?:|linkedin|\+\d|www\./i.test(s)) return true;
  if (/\.$/.test(s) && s.split(/\s+/).length > 8) return true;
  return false;
}

/**
 * The very common three-line block:
 *
 *     Facilities Manager        ← title
 *     Salient Fidelity LLC, AD  ← employer (+ place)
 *     Jan 2020 – Present        ← dates on their own line
 *
 * Walk backwards from the date line and keep up to two usable lines. The order
 * (title vs employer) is decided by which line looks like a company; when
 * neither does, the CV convention (title first) is used.
 */
function parseRoleBlock(lines, dateIdx) {
  const range = dateOnlyRange(lines[dateIdx]);
  if (!range) return null;
  const above = [];
  for (let i = dateIdx - 1; i >= 0 && above.length < 2; i--) {
    const line = String(lines[i] || '').trim();
    if (!line) break;
    if (isBlockNoise(line)) {
      // A heading or a previous role ends the block; anything else is ignored.
      if (sectionFor(line) || dateOnlyRange(line) || parseRoleLine(line)) break;
      continue;
    }
    above.unshift(line);
  }
  if (!above.length) return null;

  let title = '';
  let company = '';
  if (above.length === 2) {
    const [a, b] = above;
    if (looksLikeCompany(b) && !looksLikeCompany(a)) [title, company] = [a, b];
    else if (looksLikeCompany(a) && !looksLikeCompany(b)) [company, title] = [a, b];
    else [title, company] = [a, b];
  } else {
    const only = above[0];
    const pipe = only.split(/\s*[|–—]\s*|\s+-\s+/).map((p) => p.trim()).filter(Boolean);
    const at = only.match(/^(.+?)\s+at\s+(.+)$/i);
    const comma = only.split(',').map((p) => p.trim()).filter(Boolean);
    if (at) [title, company] = [at[1].trim(), at[2].trim()];
    else if (pipe.length >= 2) [title, company] = [pipe[0], pipe.slice(1).join(', ')];
    else if (comma.length >= 2 && looksLikeCompany(comma.slice(1).join(', '))) [title, company] = [comma[0], comma.slice(1).join(', ')];
    else if (looksLikeCompany(only)) company = only;
    else title = only;
  }

  // A lone "title" with no employer is a heading, not a job we can cite.
  if (!title || !company) return null;
  if (title.length > 90 || company.length > 90) return null;

  const startDate = isoMonth(range.startRaw);
  const current = CURRENT_WORD.test(range.endRaw);
  const endDate = current ? 'Present' : isoMonth(range.endRaw);
  if (!startDate) return null;
  if (!current && !endDate) return null;

  const where = splitLocation(company);
  return {
    title: title.replace(/[\s|,;–—-]+$/, '').trim(),
    company: where.company,
    location: where.location || range.location || '',
    startDate,
    endDate,
    current,
    description: '',
  };
}

/**
 * Roles from every line of the document, deduped. Bullets are attached only when
 * they directly follow the role line or its date line.
 *
 * `scope` (usually the Experience section) enables the multi-line block shape;
 * without it only single-line roles are read, so a date on its own line inside
 * another section can never invent a job.
 */
function extractExperiences(lines, scope) {
  const out = [];
  const seen = new Set();
  const push = (role, source, at) => {
    const key = `${role.title}|${role.company}|${role.startDate}|${role.endDate}`.toLowerCase();
    if (seen.has(key)) return;
    const bullets = [];
    for (let j = at + 1; j < source.length && isBullet(source[j]); j++) bullets.push(bulletText(source[j]));
    if (bullets.length) role.description = bullets.join('\n');
    seen.add(key);
    out.push(role);
  };

  for (let i = 0; i < lines.length; i++) {
    const role = parseRoleLine(lines[i]);
    if (role) push(role, lines, i);
  }

  if (scope && scope.length) {
    for (let i = 0; i < scope.length; i++) {
      if (!dateOnlyRange(scope[i])) continue;
      const role = parseRoleBlock(scope, i);
      if (role) push(role, scope, i);
    }
  }
  // Newest first — presentation only, the dates themselves stay untouched.
  return out
    .map((x, idx) => ({ x, idx }))
    .sort((a, b) => {
      if (a.x.current !== b.x.current) return a.x.current ? -1 : 1;
      const c = String(b.x.startDate).localeCompare(String(a.x.startDate));
      return c !== 0 ? c : a.idx - b.idx;
    })
    .map((p) => p.x);
}

/* ── education ──────────────────────────────────────────────────────────── */

function looksLikeSchool(s) {
  return /(university|college|institute|academy|school|polytechnic|lau|aub|nyu|ucl)/i.test(s);
}

/**
 * "Education: B.S. in Biology (Pre-Med), Minor in Business Management – LAU (01/2020 – 01/2025)"
 * → degree / major / minor / school / dates, each only when the line states it.
 */
function parseEducationLine(line) {
  let s = String(line || '').trim().replace(LABEL_RE.education, '$1').trim();
  if (!s) return null;

  const range = s.match(/\(?\s*(\d{1,2}\/\d{4}|\d{4})\s*(?:–|—|-|to)\s*(\d{1,2}\/\d{4}|\d{4})\s*\)?/i);
  let startDate = '';
  let endDate = '';
  if (range) {
    startDate = isoMonth(range[1]);
    endDate = isoMonth(range[2]);
    s = (s.slice(0, range.index) + s.slice(range.index + range[0].length)).replace(/\s+/g, ' ').trim();
  }
  s = s.replace(/[\s,;–—-]+$/, '').trim();
  if (!s) return null;

  let minor = '';
  const minorM = s.match(/,?\s*minor\s+in\s+([^,;–—]+)/i);
  if (minorM) {
    minor = minorM[1].trim();
    s = s.replace(minorM[0], '').replace(/\s{2,}/g, ' ').replace(/[\s,;]+$/, '').trim();
  }

  // Split the school off when the tail names an institution.
  let degree = s;
  let school = '';
  const pieces = s.split(/\s+[–—]\s+|\s+-\s+/).map((p) => p.trim()).filter(Boolean);
  if (pieces.length > 1 && looksLikeSchool(pieces[pieces.length - 1])) {
    school = pieces.pop();
    degree = pieces.join(' – ').trim();
  } else {
    const tail = s.match(/^(.*?)[,\u2013\u2014-]\s*([^,–—]+)$/);
    if (tail && looksLikeSchool(tail[2])) {
      school = tail[2].trim();
      degree = tail[1].trim();
    }
  }

  let major = '';
  // "Bachelor of Engineering in Civil Engineering" → "Civil Engineering": the
  // LAST "in/of" names the field, the earlier one is part of the degree.
  const majorM = degree.match(/^.*\b(?:in|of)\s+(.+)$/i);
  if (majorM) {
    const candidate = majorM[1].replace(/\(([^)]*)\)\s*$/, (all, inner) => (/pre-?med|honou?rs|hons/i.test(inner) ? all : '')).trim();
    major = candidate || majorM[1].trim();
  }
  // "(Pre-Med)" belongs to the field, not to a trailing parenthetical noise.
  const field = major || degree;

  const entry = {};
  if (degree) entry.degree = degree;
  if (field) entry.field = field;
  if (major) entry.major = major;
  if (minor) entry.minor = minor;
  if (school) entry.school = school;
  if (startDate) entry.startDate = startDate;
  if (endDate) entry.endDate = endDate;
  return entry;
}

const DEGREE_WORD_RE = /(bachelor|master|m\.?b\.?a|b\.?sc|b\.?s\b|b\.?a\b|m\.?sc|m\.?a\b|ph\.?d|doctor|diploma|associate|high[\s-]?school|secondary|degree|licen[cs]e)/i;

/**
 * Education written over two or three lines — the shape most exported CVs use:
 *
 *     Bachelor of Engineering in Civil Engineering
 *     Lebanese American University, 2014
 *
 * Degree, school and dates are each taken from the line that states them. When
 * the block names no degree at all, nothing is stored (a bare date or a bare
 * school name is not an education entry).
 */
function parseEducationBlock(rawLines) {
  const clean = rawLines
    .map((l) => String(l).trim().replace(LABEL_RE.education, '$1').trim())
    .filter((l) => l && !isBullet(l))
    .filter((l) => !LABEL_RE.languages.test(l) && !LABEL_RE.certifications.test(l) && !LABEL_RE.summary.test(l));
  if (!clean.length) return null;

  const degreeIdx = clean.findIndex((l) => DEGREE_WORD_RE.test(l));
  if (degreeIdx < 0) return null;
  const degreeLine = clean[degreeIdx];
  const entry = parseEducationLine(degreeLine) || {};

  // School: an institution line that isn't the degree line.
  let school = entry.school || '';
  if (!school) {
    const schoolLine = clean.find((l, i) => i !== degreeIdx && looksLikeSchool(l)) || '';
    let endYear = '';
    const tail = schoolLine.match(/[,\u2013\u2014\-\s]+((?:19|20)\d{2})\s*$/);
    if (tail) {
      endYear = tail[1];
      school = schoolLine.slice(0, tail.index).trim();
    } else {
      school = schoolLine.trim();
    }
    school = school.replace(/[,\s;]+$/, '').trim();
    if (!entry.endDate && endYear) entry.endDate = endYear;
  }
  if (school) entry.school = school;

  // Dates: a range anywhere in the block, else the year the block states.
  if (!entry.startDate || !entry.endDate) {
    const block = clean.join(' | ');
    const range = block.match(/(\d{1,2}\/\d{4}|\b(?:19|20)\d{2})\s*(?:\u2013|\u2014|--|-|to)\s*(\d{1,2}\/\d{4}|\b(?:19|20)\d{2})/i);
    if (range) {
      if (!entry.startDate) entry.startDate = isoMonth(range[1]);
      if (!entry.endDate) entry.endDate = isoMonth(range[2]);
    } else if (!entry.endDate) {
      const year = block.match(/\b(?:19|20)\d{2}\b/);
      if (year) entry.endDate = year[0];
    }
  }
  if (entry.startDate === entry.endDate) delete entry.startDate;

  const dates = entry.startDate && entry.endDate ? `${entry.startDate} \u2013 ${entry.endDate}` : entry.endDate || '';
  const head = [entry.degree || degreeLine, entry.school || ''].filter(Boolean).join(' \u2013 ');
  return { entry, display: dates ? `${head} (${dates})` : head };
}

/* ── the whole CV ───────────────────────────────────────────────────────── */

function contactBlock(lines) {
  return lines.slice(0, 8).join('\n');
}

function cityCountryFrom(segment) {
  const m = String(segment || '').trim().match(/^([A-Za-z][A-Za-z .'-]{1,40}),\s*([A-Za-z][A-Za-z .'-]{1,40})$/);
  if (!m) return null;
  return { city: m[1].trim(), country: m[2].trim() };
}

function isUrlish(segment) {
  const s = String(segment || '').trim();
  if (!s || /@/.test(s) || /\s/.test(s)) return false;
  if (/linkedin\.com/i.test(s)) return false;
  return /^(https?:\/\/)?(www\.)?[a-z0-9-]+(\.[a-z0-9-]+)*\.[a-z]{2,}(\/\S*)?$/i.test(s);
}

/**
 * Everything the CV states, in profile shape: { basics, experiences, educations }.
 * Pure function — no storage, no Electron.
 */
function extractCv(text) {
  const lines = String(text || '').split('\n').map((l) => l.trim()).filter(Boolean);
  const { sections, preamble } = splitSections(lines);

  const basics = {};

  const email = firstMatch(text, /[A-Za-z0-9._%+-]+@[A-Za-z0-9.-]+\.[A-Za-z]{2,}/);
  if (email) basics.email = email;

  const linkedin = firstMatch(text, /(?:https?:\/\/)?(?:www\.)?linkedin\.com\/in\/[A-Za-z0-9_-]+/i);
  if (linkedin) basics.linkedin = linkedin.startsWith('http') ? linkedin : 'https://' + linkedin;

  // A phone must have 9–15 digits. Check labelled lines first, then any line.
  const phoneLines = lines.filter((l) => /(phone|mobile|tel|telephone|whatsapp|\+)/i.test(l));
  for (const pool of [phoneLines, lines]) {
    for (const line of pool) {
      const candidates = line.match(/\+?\d[\d\s().-]{6,}\d/g) || [];
      for (const candidate of candidates) {
        const digits = candidate.replace(/\D/g, '');
        if (digits.length < 9 || digits.length > 15) continue;
        // Reject a date such as 2020 - 2024.
        if (/^\d{4}\s*[-–]\s*\d{4}$/.test(candidate.trim())) continue;
        basics.phone = candidate.trim();
        break;
      }
      if (basics.phone) break;
    }
    if (basics.phone) break;
  }

  const nameLine = lines.slice(0, 10).find(looksLikeName);
  if (nameLine) {
    const words = nameLine.replace(/\s+/g, ' ').trim().split(' ');
    basics.fullName = words.join(' ');
    basics.firstName = words[0];
    basics.lastName = words.slice(1).join(' ');
  }

  // Contact block: "Abu Dhabi, UAE | +971 … | mail@x.com | linkedin…/in/x | Visa Status: …"
  const contact = contactBlock(lines);
  for (const segment of contact.split(/\n|\|/)) {
    const trimmed = segment.trim();
    if (!trimmed) continue;
    const cc = cityCountryFrom(trimmed);
    if (cc) {
      if (!basics.city) basics.city = cc.city;
      if (!basics.country) basics.country = cc.country;
      if (!basics.location) basics.location = `${cc.city}, ${cc.country}`;
      if (!basics.address) basics.address = `${cc.city}, ${cc.country}`;
      continue;
    }
    if (!basics.portfolio && isUrlish(trimmed)) {
      basics.portfolio = /^https?:\/\//i.test(trimmed) ? trimmed : 'https://' + trimmed;
    }
  }
  const visa = firstMatch(contact, /visa\s+status\s*:\s*([^|\n]+)/i);
  if (visa) {
    const value = visa.replace(/^visa\s+status\s*:\s*/i, '').trim();
    if (value) basics.citizenship = value;
  }

  // Headline: the first preamble line that is not the name, a contact line, or a
  // role line. A CV's tagline sits exactly there.
  const contactHas = (line) => /@|linkedin|\+\d|phon|mobile/i.test(line) || !!cityCountryFrom(line.split('|')[0] || '');
  const headlineLine = preamble.find((line) => line !== nameLine && !contactHas(line) && !parseRoleLine(line) && line.length <= 140);
  if (headlineLine) {
    basics.headline = headlineLine;
    const first = headlineLine.split(/\s*[|–—]\s*|\s{2,}/).map((p) => p.trim()).filter(Boolean)[0] || '';
    if (first && first.length <= 70) basics.currentTitle = first;
  }

  // Sections → profile keys.
  const textOf = (name) => (sections[name] || []).join('\n').trim();
  const labelledAny = (key) => {
    for (const body of Object.values(sections)) {
      for (const line of body) {
        const m = line.match(LABEL_RE[key]);
        if (m) return m[1].trim();
      }
    }
    return '';
  };

  /* A body line that is really another labelled section ("Languages: …" or
   * "Certifications: …" under a SKILLS heading) belongs to that section, not to
   * the one it happens to sit in. */
  const foreignLabel = (line) =>
    ['languages', 'certifications', 'education', 'summary'].some((k) => LABEL_RE[k].test(line));
  const bodyOf = (name) => (sections[name] || []).filter((l) => !foreignLabel(l)).join('\n').trim();

  const summary = textOf('summary') || labelledAny('summary');
  if (summary) basics.summary = summary.replace(/\s*\n\s*/g, ' ').replace(/\s{2,}/g, ' ').trim();

  const skills = labelledAny('skills') || bodyOf('skills');
  if (skills) basics.skills = skills;

  const certifications = labelledAny('certifications') || bodyOf('certifications');
  if (certifications) basics.certifications = certifications;

  // "EDUCATION & LANGUAGES" is one section in most CVs, so a labelled line is
  // looked for in every section, not only in a section with that exact name.
  const languages = labelledAny('languages') || bodyOf('languages');
  if (languages) basics.languages = languages;

  const projects = textOf('projects');
  if (projects) basics.projects = projects;

  // Education — one labelled line, or the usual 2–3 line degree/school block.
  const educationLines = (sections.education || []).filter((l) => l.trim());
  const educationLabel = educationLines.find((l) => LABEL_RE.education.test(l));
  const educations = [];
  let edu = null;
  let educationText = '';
  if (educationLabel) {
    edu = parseEducationLine(educationLabel);
    educationText = educationLabel.replace(LABEL_RE.education, '$1').trim();
  } else if (educationLines.length > 1) {
    const block = parseEducationBlock(educationLines);
    if (block) {
      edu = block.entry;
      educationText = block.display;
    }
  }
  if (!edu && educationLines.length) {
    const single = educationLines.find((l) => parseRoleLine(l) === null && l.length > 8 && /[A-Za-z]/.test(l)) || '';
    edu = parseEducationLine(single);
    if (edu) educationText = single.replace(LABEL_RE.education, '$1').trim();
  }
  if (edu) {
    educations.push(edu);
    for (const key of ['degree', 'major', 'minor', 'school']) if (edu[key]) basics[key] = edu[key];
    if (edu.endDate) {
      basics.graduationDate = edu.endDate;
      const y = String(edu.endDate).match(/^(\d{4})/);
      if (y) basics.graduationYear = y[1];
    }
    if (educationText) basics.education = educationText;
  }

  const experiences = extractExperiences(lines, sections.experience || []);
  if (experiences.length) {
    const current = experiences.find((x) => x.current) || experiences[0];
    if (current) {
      if (current.title && !basics.currentTitle) basics.currentTitle = current.title;
      if (current.company) basics.currentEmployer = current.company;
    }
  }

  return { basics, experiences, educations };
}

/** Back-compat: the contact/basics half of extractCv (used by tests and callers). */
function extractBasics(text) {
  return extractCv(text).basics;
}

/* ── PDF text ───────────────────────────────────────────────────────────── */

async function pdfText(buffer) {
  // pdf-parse v2 exposes a class and picks its own worker; no network needed.
  const { PDFParse } = require('pdf-parse');
  const parser = new PDFParse({ data: buffer });
  try {
    const result = await parser.getText();
    return {
      text: normaliseText(result && result.text),
      pages: (result && (result.total || (Array.isArray(result.pages) ? result.pages.length : null))) || null,
    };
  } finally {
    if (parser && typeof parser.destroy === 'function') {
      await parser.destroy().catch(() => {});
    }
  }
}

/**
 * Import one uploaded CV.
 *
 * @param {object} profile  current stored profile (never mutated)
 * @param {{name:string,type?:string,base64:string}} file
 * @returns {Promise<{ok:boolean, profile?:object, text?:string, pages?:number|null,
 *   filled?:string[], warnings?:string[], meta?:object, error?:string}>}
 */
async function importResume(profile, file) {
  const current = profile && typeof profile === 'object' ? profile : {};
  const name = path.basename(String((file && file.name) || 'resume'));
  const ext = path.extname(name).slice(1).toLowerCase();
  const base64 = String((file && file.base64) || '');

  if (!ALLOWED.has(ext)) {
    return fail(`Unsupported resume type ".${ext || "?"}" — use PDF, TXT or MD.`);
  }
  if (!base64) return fail('The resume file was empty.');

  let buffer;
  try {
    buffer = Buffer.from(base64, 'base64');
  } catch (_) {
    return fail('The resume file could not be decoded.');
  }
  if (!buffer.length) return fail('The resume file was empty.');
  if (buffer.length > MAX_BYTES) {
    return fail(`That file is ${(buffer.length / 1024 / 1024).toFixed(1)} MB — the limit is 15 MB.`);
  }

  let text = '';
  let pages = null;
  let kind = ext;
  if (ext === 'pdf') {
    if (!buffer.subarray(0, 5).equals(Buffer.from('%PDF-'))) {
      return fail('That file is named .pdf but is not a PDF.');
    }
    try {
      const parsed = await pdfText(buffer);
      text = parsed.text;
      pages = parsed.pages;
    } catch (e) {
      const msg = e && e.message ? e.message : String(e);
      if (/password|encrypt/i.test(msg)) {
        return fail('This PDF is password-protected — remove the password and try again.');
      }
      return fail('Could not read that PDF: ' + msg);
    }
  } else {
    text = normaliseText(buffer.toString('utf8'));
  }

  if (text.length < MIN_TEXT_CHARS) {
    return fail(
      ext === 'pdf'
        ? 'This PDF has no selectable text (it is probably a scan). Export a text-based PDF, or paste the CV text into the resume box.'
        : 'That file has too little text to use as a resume.'
    );
  }

  const extracted = extractCv(text);
  const basics = Object.assign({}, current.basics || {});
  const filled = [];
  // Only fill blanks: a value the user typed or corrected always wins.
  for (const [key, value] of Object.entries(extracted.basics)) {
    if (!String(basics[key] || '').trim()) {
      basics[key] = value;
      filled.push(key);
    }
  }

  // History rows are all-or-nothing: a partially merged work history would read
  // as if the missing roles never happened.
  const experiences = Array.isArray(current.experiences) ? current.experiences : [];
  const educations = Array.isArray(current.educations) ? current.educations : [];
  const nextExperiences = experiences.length ? experiences : extracted.experiences;
  const nextEducations = educations.length ? educations : extracted.educations;
  if (!experiences.length && nextExperiences.length) filled.push(`experiences (${nextExperiences.length})`);
  if (!educations.length && nextEducations.length) filled.push(`educations (${nextEducations.length})`);

  const meta = { name, size: buffer.length, addedAt: Date.now(), pages };
  const warnings = [];
  if (!extracted.basics.email) warnings.push('No email found in the text — fill it in manually.');
  if (!extracted.basics.fullName) warnings.push('No name found in the text — fill it in manually.');
  if (!nextExperiences.length) warnings.push('No dated work history found — add the roles by hand so experience questions can be answered.');
  if (!nextEducations.length) warnings.push('No education line found — add it by hand so degree questions can be answered.');

  return {
    ok: true,
    text,
    pages,
    filled,
    warnings,
    meta,
    extracted,
    profile: Object.assign({}, current, {
      basics,
      experiences: nextExperiences,
      educations: nextEducations,
      resumeText: text,
      resumeMeta: meta,
      resumeFile: {
        name,
        type: (file && file.type) || MIME[kind] || 'application/octet-stream',
        base64,
      },
    }),
  };
}

module.exports = {
  ALLOWED,
  MAX_BYTES,
  MIN_TEXT_CHARS,
  extractBasics,
  extractCv,
  extractExperiences,
  parseEducationLine,
  parseRoleLine,
  importResume,
  normaliseText,
};

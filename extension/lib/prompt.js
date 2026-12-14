/*
 * LLM prompt construction — turns the saved CV/profile into context and
 * builds chat messages for answering job-application questions.
 * Pure functions; used by the content script, background worker, tests, and
 * the desktop app. Exposes globalThis.PromptLib.
 */
(function () {
  'use strict';

  const NEEDS_INPUT = 'NEEDS_INPUT';

  /*
   * Hard cap on how much resume text we send to the LLM. Resumes can be
   * multi-page; everything past the cap gets dropped, which is fine because
   * the head of the resume (contact, skills, recent roles) is what matters.
   */
  const RESUME_CHARS_MAX = 6000;

  function truncateResume(text) {
    const t = String(text || '');
    if (t.length <= RESUME_CHARS_MAX) return t;
    return t.slice(0, RESUME_CHARS_MAX) + '\n[resume truncated]';
  }

  /*
   * The posting the form belongs to. lib/jobcontext.js analyzes the page; this
   * turns the result into a short block for the prompt so answers can be
   * tailored to the role without inventing anything the CV does not say.
   */
  function buildJobContext(job) {
    if (!job || (!job.title && !job.description)) return '';
    const lines = [];
    if (job.title) lines.push(`Job title: ${String(job.title).slice(0, 200)}`);
    if (job.company) lines.push(`Company: ${String(job.company).slice(0, 160)}`);
    if (job.location) lines.push(`Location: ${String(job.location).slice(0, 160)}`);
    if (job.category && job.category !== 'any') lines.push(`Job field: ${String(job.category).replace(/-/g, ' ')}`);
    if (job.description) {
      lines.push('Job description (excerpt):');
      lines.push(String(job.description).replace(/\s+/g, ' ').slice(0, 2500));
    }
    return lines.join('\n');
  }

  /** Serialize the profile into a readable fact sheet for the LLM. */
  function buildProfileContext(profile) {
    const b = (profile && profile.basics) || {};
    const resume = truncateResume(profile && profile.resumeText);
    const lines = [];
    const push = (k, v) => {
      if (v && String(v).trim()) lines.push(`${k}: ${String(v).trim()}`);
    };
    push('Name', b.fullName || [b.firstName, b.lastName].filter(Boolean).join(' '));
    push('Email', b.email);
    push('Phone', b.phone);
    push('Location', [b.city, b.state, b.country].filter(Boolean).join(', '));
    push('LinkedIn', b.linkedin);
    push('GitHub', b.github);
    push('Portfolio', b.portfolio);
    push('Headline', b.headline);
    push('Current role', b.currentTitle);
    push('Current employer', b.currentEmployer);
    push('Desired role', b.desiredTitle);
    push('Notice period', b.noticePeriod);
    push('Salary expectation', b.salaryExpectation);
    push('Current salary', b.currentSalary);
    push('Work authorization', b.citizenship);
    push('Visa sponsorship', b.visaSponsorship);
    push('Availability', b.startDate);
    push('Languages', b.languages);
    push('Professional summary', b.summary);
    push('Skills', b.skills);
    push('Certifications', b.certifications);
    push('Projects & Highlights', b.projects);

    const exps = (profile && profile.experiences) || [];
    if (exps.length) {
      lines.push('Work experience:');
      for (const x of exps) {
        if (!x || !x.title) continue;
        const head = [x.title, x.company].filter(Boolean).join(' at ');
        const period = [x.startDate, x.endDate || (x.current ? 'present' : '')].filter(Boolean).join(' to ');
        lines.push(`- ${head}${period ? ' (' + period + ')' : ''}${x.description ? '\n  ' + x.description : ''}`);
      }
    }

    const edus = (profile && profile.educations) || [];
    if (edus.length) {
      lines.push('Education:');
      for (const e of edus) {
        if (!e || !e.school) continue;
        const head = [e.degree, e.field].filter(Boolean).join(' in ');
        const period = [e.startDate, e.endDate].filter(Boolean).join(' to ');
        lines.push(`- ${[head, e.school].filter(Boolean).join(', ')}${period ? ' (' + period + ')' : ''}`);
      }
    }

    if (resume) {
      lines.push('Full resume text:');
      lines.push(resume);
    }
    return lines.join('\n');
  }

  /**
   * Build chat messages (system + user) for answering `question` using the
   * profile. `similarAnswers` = previous memory answers to similar questions.
   */
  function buildQuestionMessages(question, profile, similarAnswers, job) {
    const context = buildProfileContext(profile);
    const jobContext = buildJobContext(job);
    const system = [
      'You are helping a job applicant fill out an online application form.',
      'Write concise, professional answers in the FIRST PERSON, as if the applicant is typing them.',
      'Use ONLY facts present in the CV/profile provided below. Never invent employers, titles, dates, degrees, skills, salaries, or numbers.',
      'A job posting is provided too. Use it to decide WHICH real experience to highlight and to match the role\'s wording, never as a source of new facts about the applicant.',
      'When asked about years of experience in a field or skill (such as B2B sales, SaaS, operations, client solutions, or technology), calculate the total cumulative years by analyzing the roles, start/end dates, and job descriptions in the CV.',
      'When asked about location, residency, or work authorization (e.g. "Are you currently based in UAE?"), cross-reference the applicant\'s current location and employment details (e.g. Abu Dhabi, UAE -> Yes, based in UAE).',
      'When asked about availability or joining (e.g. "Can you join immediately?"), check the applicant\'s availability/notice period (e.g. Immediately -> Yes, I can join immediately).',
      'When asked about capabilities, strengths, or summary (e.g. "Describe your Capabilities"), provide a concise, high-impact 2-3 sentence overview highlighting relevant experience, project execution, and solutions management from the CV.',
      'When asked about tendering, estimation, or proposals, highlight experience in proposal preparation, RFPs, pricing estimation, and commercial negotiation from the CV.',
      'Keep answers 2-4 sentences unless the question clearly asks for more detail or a specific number.',
      `If the question cannot be answered from the provided information, reply with exactly the marker ${NEEDS_INPUT} followed by a short explanation, and nothing else.`,
      'Never mention that you are an AI or a language model.',
    ].join('\n');

    let user = `My CV/profile:\n\n${context || '(no profile saved yet — say what information is missing)'}`;
    if (jobContext) user += `\n\nThe job I am applying for:\n${jobContext}`;
    user += `\n\nJob application question:\n"${question}"\n\nWrite my answer as I would type it into the form.`;
    if (Array.isArray(similarAnswers) && similarAnswers.length) {
      user +=
        '\n\nI previously answered a similar question like this (use it as a starting point and improve it with my CV):\n' +
        similarAnswers
          .slice(0, 3)
          .map((a) => `- "${a.value}"`)
          .join('\n');
    }
    return [
      { role: 'system', content: system },
      { role: 'user', content: user },
    ];
  }

  /**
   * Build messages for answering multiple form questions in a single fast batch request.
   */
  function buildBatchQuestionMessages(questions, profile, job) {
    const context = buildProfileContext(profile);
    const jobContext = buildJobContext(job);
    const name = (profile && profile.basics && (profile.basics.fullName || [profile.basics.firstName, profile.basics.lastName].filter(Boolean).join(' '))) || 'the applicant';
    const qList = (questions || []).map((q, idx) => {
      const opts = (q.options && q.options.length) ? ` (Options: ${q.options.join(', ')})` : '';
      return `${idx + 1}. "${q.label || q.question || 'Question'}"${opts}`;
    }).join('\n');

    const system = [
      'You are helping a job applicant fill out an online application form.',
      `Candidate: ${name}. Ground EVERY answer strictly in the CV/profile facts below — never invent employers, titles, dates, degrees, skills, salaries, or numbers.`,
      'The job posting below says what this role needs. Use it to choose which real experience to mention and to match the role, never to add facts.',
      'Answer EVERY question in the FIRST PERSON ("I"), as the applicant would type it.',
      'Field-type rules:',
      '- Yes/No or boolean questions (including checkboxes): reply exactly "Yes" or "No" — capitalized, one word. Deduce the truthful answer from the CV facts (e.g. located in Abu Dhabi + "based in UAE?" → "Yes"; 6+ years experience + "at least 3 years?" → "Yes"). Reply "Yes" only when the CV clearly supports it.',
      '- Agreement / terms / consent checkboxes: reply "Yes" (the applicant agrees to proceed).',
      '- Multiple choice / dropdowns / radio groups: reply with the exact matching option text — no extras. Choose ONLY from the options listed for THAT question.',
      '- "Select all that apply" checkbox lists: reply with the exact option texts joined by ", ".',
      '- Each numbered question is INDEPENDENT: answer ONLY what it asks. Never reuse or adapt an answer written for a different question (a salary answer must never be pasted into a notice-period field, etc.). If two questions look similar, re-read the specific wording and answer each one on its own terms.',
      '- Date questions (start date, availability, date of birth): reply as a plain date like "01/15/2026" or "Immediately" when that is what the CV says.',
      '- Number questions (years of experience, salary): reply with just the number or a short phrase containing it.',
      '- Open questions: 2-4 concise sentences unless the form asks for more detail.',
      `If a question cannot be answered from the CV, reply with exactly the marker ${NEEDS_INPUT} for that question's value.`,
      'Return your response as a JSON object with this exact format:',
      '{',
      '  "answers": [',
      '    { "index": 1, "value": "Answer text for question 1" }',
      '  ]',
      '}',
      'Never mention you are an AI or language model.',
    ].join('\n');

    const user = [
      'My CV/profile:',
      context || '(no profile saved)',
      ...(jobContext ? ['', 'The job I am applying for:', jobContext] : []),
      '',
      'Application Questions to answer:',
      qList,
      '',
      'Provide the JSON object with "answers" containing the answer for each numbered question.',
    ].join('\n');

    return [
      { role: 'system', content: system },
      { role: 'user', content: user },
    ];
  }

  function parseBatchAnswers(rawText) {
    if (!rawText || typeof rawText !== 'string') return [];
    let text = rawText.trim();
    if (text.startsWith('```')) {
      text = text.replace(/^```[a-zA-Z]*\n?/, '').replace(/\n?```$/, '').trim();
    }
    const start = text.indexOf('{');
    const end = text.lastIndexOf('}');
    if (start >= 0 && end > start) {
      text = text.slice(start, end + 1);
    }
    try {
      const parsed = JSON.parse(text);
      if (Array.isArray(parsed.answers)) return parsed.answers;
      if (Array.isArray(parsed)) return parsed;
    } catch (_) {}

    // Truncated-JSON rescue: models with small max_tokens emit
    // `{"answers":[{"index":1,"value":"..."},{"index":2,"value":"..."` and
    // then stop. Salvage every COMPLETE object in the answers array.
    const salvage = [];
    const objRe = /\{[^{}]*\}/g;
    let m;
    while ((m = objRe.exec(text)) !== null) {
      try {
        const o = JSON.parse(m[0]);
        if (o && (o.index != null || o.value != null)) salvage.push({ index: o.index, value: String(o.value == null ? '' : o.value) });
      } catch (_) {}
    }
    if (salvage.length) return salvage;

    // Fallback: parse numbered lines "1. Answer" or "1: Answer"
    const out = [];
    const lines = rawText.split('\n');
    for (const line of lines) {
      const m2 = line.match(/^(\d+)[\.\:\)]\s*(.+)$/);
      if (m2) {
        out.push({ index: parseInt(m2[1], 10), value: m2[2].trim().replace(/^["']|["']$/g, '') });
      }
    }
    return out;
  }

  /**
   * Build messages to rewrite/improve a draft answer using the CV + resume.
   * Returns messages, or null when there is nothing to work with.
   */
  function buildImproveMessages(question, draft, profile) {
    const context = buildProfileContext(profile);
    if (!context || !String(draft || '').trim()) return null;
    const system = [
      'You are helping a job applicant improve an answer for an online application form.',
      'Rewrite the draft so it is concise, professional and in the FIRST PERSON.',
      'Use ONLY facts present in the CV/resume below. Never invent employers, titles, dates, degrees, skills, salaries, or numbers.',
      'Keep it 2-4 sentences unless the question clearly asks for more detail.',
      'Never mention that you are an AI or a language model.',
      'Output ONLY the improved answer text — no preamble, no quotes.',
    ].join('\n');
    const user =
      `My CV/resume:\n\n${context}\n\nQuestion:\n"${question}"\n\nMy draft answer:\n"${draft}"\n\nRewrite my draft answer.`;
    return [
      { role: 'system', content: system },
      { role: 'user', content: user },
    ];
  }

  /**
   * Build messages for choice/dropdown/radio questions where options are provided.
   * Prompts the AI to pick the most truthful option matching the CV facts.
   */
  function buildChoiceQuestionMessages(question, options, profile, job) {
    const context = buildProfileContext(profile);
    const jobContext = buildJobContext(job);
    const optsList = (options || []).map((o, idx) => `${idx + 1}. ${o}`).join('\n');
    const system = [
      'You are helping a job applicant choose the correct option for a multiple-choice question or dropdown on a job application form.',
      'Use ONLY facts present in the CV/profile provided below.',
      'Carefully deduce answers from CV facts: for example, if the question asks if the applicant is based in the United Arab Emirates and the CV location is Abu Dhabi, UAE, choose "Yes". If asked about years of experience, calculate the range from the work experience dates.',
      'Select the option that most accurately represents the applicant based on the CV.',
      'Output ONLY the exact text of the chosen option from the list — no numbering, no preamble, no markdown, no quotes.',
      `If none of the options fit or there is not enough information in the CV/profile, reply with exactly the marker ${NEEDS_INPUT} followed by a brief explanation.`,
    ].join('\n');

    const user = [
      'My CV/profile:',
      context || '(no profile saved yet)',
      ...(jobContext ? ['', 'The job I am applying for:', jobContext] : []),
      '',
      `Question: "${question}"`,
      '',
      'Available options:',
      optsList || '(none provided)',
      '',
      'Which option should I pick? Reply with ONLY the exact option text.',
    ].join('\n');

    return [
      { role: 'system', content: system },
      { role: 'user', content: user },
    ];
  }

  /**
   * Build messages to generate a tailored, professional cover letter based on the CV.
   */
  function buildCoverLetterPrompt(jobTitle, company, profile, job) {
    const context = buildProfileContext(profile);
    const jobContext = buildJobContext(job);
    const role = String(jobTitle || 'this position').trim();
    const comp = String(company || 'your organization').trim();

    const system = [
      'You are an expert career consultant writing a personalized cover letter on behalf of a job applicant in the FIRST PERSON ("I").',
      'Use ONLY real achievements, roles, tools, and background facts from the applicant\'s CV/profile provided below.',
      'Never invent companies, projects, degrees, metrics, or years of experience.',
      'Structure the letter cleanly into 3 concise, impactful paragraphs:',
      '1. Introduction: Express enthusiastic interest in the role and mention why the company/mission aligns with your background.',
      '2. Core Value & Achievements: Highlight 2-3 specific, quantifiable accomplishments from past experience that directly demonstrate readiness and relevant skills.',
      '3. Closing: Reiterate value proposition and include a professional call to action for an interview.',
      'Keep the tone confident, professional, and authentic.',
      'Do NOT include placeholder tokens like [Date] or [Hiring Manager Name] if unknown — start directly with a professional opening like "Dear Hiring Team,".',
      'Never mention that you are an AI or language model.',
    ].join('\n');

    const user = [
      'My CV/profile:',
      context || '(no profile saved yet)',
      '',
      `Position applying for: ${role}`,
      `Company name: ${comp}`,
      ...(jobContext ? ['', 'The job posting:', jobContext] : []),
      '',
      'Please write a tailored, professional cover letter for this position based strictly on my CV facts.',
    ].join('\n');

    return [
      { role: 'system', content: system },
      { role: 'user', content: user },
    ];
  }

  /**
   * Builds prompt messages instructing the AI to extract personal details,
   * work history, and education from CV/resume text into structured JSON.
   */
  function buildExtractCVMessages(cvText) {
    const text = String(cvText || '').trim();
    if (!text) return null;

    const system = [
      'You are an expert resume and CV data extractor.',
      'Your task is to analyze the provided CV/resume text and extract all details into a strictly valid JSON object.',
      'Output ONLY the raw JSON object — no markdown code fences, no explanations, no prefix, no suffix.',
      'Ensure the JSON strictly adheres to the requested schema.',
    ].join(' ');

    const user = [
      'Extract all information from the following CV/resume into this JSON format:',
      '',
      '{',
      '  "basics": {',
      '    "headline": "Professional title / Headline",',
      '    "fullName": "Full name",',
      '    "firstName": "First name",',
      '    "lastName": "Last name",',
      '    "email": "Email address",',
      '    "phone": "Phone number with country code",',
      '    "city": "City",',
      '    "state": "State / Province",',
      '    "country": "Country",',
      '    "address": "Street address or area",',
      '    "linkedin": "Full LinkedIn URL (https://...)",',
      '    "github": "Full GitHub URL",',
      '    "portfolio": "Portfolio / personal website URL",',
      '    "currentTitle": "Current job title",',
      '    "currentEmployer": "Current company / employer",',
      '    "citizenship": "Work authorization / visa status",',
      '    "visaSponsorship": "Visa sponsorship needed (Yes/No)",',
      '    "languages": "Languages spoken (e.g. English (Fluent), Arabic (Native))",',
      '    "summary": "Professional summary or bio",',
      '    "skills": "Key skills, tools, and methodologies",',
      '    "certifications": "Certifications held",',
      '    "projects": "Projects & Highlights (e.g. bullet points of key projects)"',
      '  },',
      '  "experiences": [',
      '    {',
      '      "title": "Job title",',
      '      "company": "Company name",',
      '      "location": "Location",',
      '      "startDate": "Start date (e.g. 2021-06)",',
      '      "endDate": "End date or Present (e.g. 2023-08)",',
      '      "description": "Key achievements and responsibilities (bullet points or text)"',
      '    }',
      '  ],',
      '  "educations": [',
      '    {',
      '      "school": "University or school name",',
      '      "degree": "Degree earned (e.g. B.S. in Biology)",',
      '      "field": "Field of study / major",',
      '      "startDate": "Start year/month",',
      '      "endDate": "End year/month"',
      '    }',
      '  ]',
      '}',
      '',
      'CV/Resume text:',
      text.slice(0, 15000),
    ].join('\n');

    return [
      { role: 'system', content: system },
      { role: 'user', content: user },
    ];
  }

  /**
   * Parses the AI response into a validated profile object { basics, experiences, educations }.
   * Strips markdown fences or extra wrapper text if present.
   */
  function parseExtractedCV(rawText) {
    if (!rawText || typeof rawText !== 'string') return null;
    let text = rawText.trim();
    // Strip markdown code fences if model enclosed JSON in ```json ... ```
    if (text.startsWith('```')) {
      text = text.replace(/^```[a-zA-Z]*\n?/, '').replace(/\n?```$/, '').trim();
    }
    // Find first { and last }
    const start = text.indexOf('{');
    const end = text.lastIndexOf('}');
    if (start >= 0 && end > start) {
      text = text.slice(start, end + 1);
    }
    try {
      const parsed = JSON.parse(text);
      if (!parsed || typeof parsed !== 'object') return null;
      const basics = (parsed.basics && typeof parsed.basics === 'object') ? parsed.basics : {};
      const experiences = Array.isArray(parsed.experiences) ? parsed.experiences : [];
      const educations = Array.isArray(parsed.educations) ? parsed.educations : [];
      return { basics, experiences, educations };
    } catch (_) {
      return null;
    }
  }

  /**
   * Build messages for vision/multimodal screenshot analysis of unfilled form fields.
   */
  function buildVisionAssistMessages(unfilledFields, profile, screenshotDataUri) {
    const context = buildProfileContext(profile);
    const fieldsList = (unfilledFields || []).map((f, idx) => {
      const opts = (f.options && f.options.length) ? ` [Options: ${f.options.slice(0, 8).join(', ')}]` : '';
      return `${idx + 1}. Label: "${f.label || f.name || 'unlabeled'}" (Type: ${f.type || f.tag || 'input'})${opts}`;
    }).join('\n');

    const name = (profile && profile.basics && (profile.basics.fullName || [profile.basics.firstName, profile.basics.lastName].filter(Boolean).join(' '))) || 'the applicant';
    const system = [
      'You are an expert AI form-filling assistant with vision capabilities.',
      'You are analyzing a screenshot of a job application form alongside the applicant\'s CV profile.',
      `Candidate: ${name}. Ground EVERY answer strictly in the CV/profile facts below — never invent facts.`,
      'The numbered field list below was extracted from the page DOM and is authoritative; the screenshot confirms layout and may reveal fields the list missed.',
      'Match each answer to the numbered field it belongs to — use the SAME index as the list. Verify each index against the field label before answering: an answer with the wrong index fills the wrong form field.',
      'Write answers in the FIRST PERSON ("I"), grounded strictly in the CV facts.',
      'Field-type rules:',
      '- Yes/No or boolean fields: reply exactly "Yes" or "No" (or the exact option text when options are listed).',
      '- Agreement / consent checkboxes: reply "Yes".',
      '- "Select all that apply" checkboxes: reply with the exact option texts joined by ", ".',
      '- Dropdowns / radio groups: reply with the exact option text from the options listed for THAT field only.',
      '- Each numbered field is INDEPENDENT: answer ONLY what its label asks. Never reuse an answer written for a different field (a salary answer must never go into a notice-period field, etc.).',
      '- Date fields: reply a plain date like "01/15/2026" or "Immediately" per the CV.',
      '- Open questions: 2-4 concise sentences unless the form asks for more detail.',
      `If a field cannot be answered from the CV, use exactly the marker ${NEEDS_INPUT} as its value.`,
      'You MUST return your response as a JSON object with this exact structure:',
      '{',
      '  "answers": [',
      '    { "index": 1, "label": "Exact or approximate field label", "value": "Exact text or option value to fill" }',
      '  ],',
      '  "summary": "Short 2-3 sentence overview of what was answered and any tips for the applicant"',
      '}',
      'Never mention that you are an AI or language model.',
    ].join('\n');

    const promptText = [
      'Candidate CV / Profile:',
      context || '(no profile saved)',
      '',
      'Unfilled / Empty Form Fields detected on this page:',
      fieldsList || '(none explicitly listed — inspect the screenshot directly)',
      '',
      'Please inspect the screenshot of the form, generate the best truthful answers for each empty field based on my CV, and return the JSON object with "answers" and "summary".',
    ].join('\n');

    const userContent = [];
    if (screenshotDataUri) {
      userContent.push({
        type: 'image_url',
        image_url: { url: screenshotDataUri },
      });
    }
    userContent.push({
      type: 'text',
      text: promptText,
    });

    return [
      { role: 'system', content: system },
      { role: 'user', content: userContent },
    ];
  }

  /**
   * Parse vision answers from LLM JSON response.
   */
  function parseVisionAnswers(rawText) {
    if (!rawText || typeof rawText !== 'string') return { answers: [], summary: '' };
    let text = rawText.trim();
    if (text.startsWith('```')) {
      text = text.replace(/^```[a-zA-Z]*\n?/, '').replace(/\n?```$/, '').trim();
    }
    const start = text.indexOf('{');
    const end = text.lastIndexOf('}');
    if (start >= 0 && end > start) {
      text = text.slice(start, end + 1);
    }
    try {
      const parsed = JSON.parse(text);
      const answers = Array.isArray(parsed.answers) ? parsed.answers : [];
      const summary = typeof parsed.summary === 'string' ? parsed.summary : '';
      return { answers, summary };
    } catch (_) {}

    // Truncated-JSON rescue: small max_tokens budgets stop mid-array, e.g.
    // `{"answers":[{"index":1,"value":"..."},{"index":2,"label":"...`.
    // Salvage every COMPLETE {"index"/"label"/"value"} object before the cut.
    const salvage = [];
    const objRe = /\{[^{}]*\}/g;
    let m;
    while ((m = objRe.exec(text)) !== null) {
      try {
        const o = JSON.parse(m[0]);
        if (o && (o.value != null || o.index != null)) {
          salvage.push({ index: o.index, label: o.label != null ? String(o.label) : undefined, value: String(o.value == null ? '' : o.value) });
        }
      } catch (_) {}
    }
    if (salvage.length) return { answers: salvage, summary: '' };

    // Fallback: parse numbered lines "1. Label: value" if the model returned prose
    const answers = [];
    const lines = rawText.split('\n');
    for (const line of lines) {
      const mm = line.match(/^(\d+)\.\s*(.+?)[:\-]\s*(.+)$/);
      if (mm) {
        answers.push({ index: parseInt(mm[1], 10), label: mm[2].trim(), value: mm[3].trim() });
      }
    }
    return { answers, summary: answers.length ? '' : rawText };
  }

  /** True when the model said it cannot answer from the CV. */
  function isNeedsInput(response) {
    const t = String(response || '').trim().toLowerCase();
    return t.startsWith('needs_input') || t.includes('needs_input:');
  }

  globalThis.PromptLib = {
    NEEDS_INPUT,
    buildProfileContext,
    buildQuestionMessages,
    buildBatchQuestionMessages,
    parseBatchAnswers,
    buildChoiceQuestionMessages,
    buildCoverLetterPrompt,
    buildImproveMessages,
    buildExtractCVMessages,
    buildVisionAssistMessages,
    parseVisionAnswers,
    parseExtractedCV,
    isNeedsInput,
  };
})();
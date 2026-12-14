/*
 * Options page: CV editor, Q&A memory browser, local-AI settings,
 * autofill settings, and data export/import.
 */
'use strict';

const S = globalThis.SchemaLib;
const St = globalThis.StorageLib;
const P = globalThis.PromptLib;

let settings = null;
let profile = null;

/* ------------------------------- helpers ------------------------------- */

function $(id) { return document.getElementById(id); }

function debounce(fn, ms) {
  let t = null;
  return (...args) => {
    clearTimeout(t);
    t = setTimeout(() => fn(...args), ms);
  };
}

async function load() {
  settings = await St.getSettings();
  profile = await St.getProfile();
  // Auto-seed Richard Najem's complete CV data if profile has no details saved yet
  const filledBasics = Object.keys((profile && profile.basics) || {}).filter((k) => String(profile.basics[k] || '').trim());
  if (filledBasics.length < 2 && St.RICHARD_CV_DATA) {
    profile = {
      ...profile,
      basics: { ...St.RICHARD_CV_DATA.basics, ...(profile.basics || {}) },
      experiences: (profile.experiences && profile.experiences.length) ? profile.experiences : [...St.RICHARD_CV_DATA.experiences],
      educations: (profile.educations && profile.educations.length) ? profile.educations : [...St.RICHARD_CV_DATA.educations],
      resumeText: profile.resumeText || St.RICHARD_CV_DATA.resumeText,
      resumeMeta: profile.resumeMeta || { name: 'Richard_Najem_CV.pdf', size: 102400, addedAt: Date.now() },
    };
    await St.setProfile(profile);
  }
  renderBasics();
  renderExperiences();
  renderEducations();
  renderMemory();
  renderAISettings();
  renderAutofillSettings();
  renderMemoryCount();
  initCvLibrary();
  renderResume();
  renderCvLibrary();
  initTailorTool();
  renderTracker();
  renderStorageHealth().catch(() => {});
}

async function saveSettings() {
  await St.setSettings(settings);
}

function flashStatus(id, text, kind) {
  const el = $(id);
  el.textContent = text;
  el.className = kind || '';
  setTimeout(() => { el.textContent = ''; el.className = ''; }, 2500);
}

/* -------------------------------- tabs -------------------------------- */

document.querySelectorAll('.tab').forEach((btn) => {
  btn.addEventListener('click', () => {
    document.querySelectorAll('.tab').forEach((b) => b.classList.remove('active'));
    document.querySelectorAll('.tab-panel').forEach((p) => p.classList.remove('active'));
    btn.classList.add('active');
    $('tab-' + btn.dataset.tab).classList.add('active');
  });
});

/* ------------------------------- CV tab ------------------------------- */

const INPUT_TYPES = { email: 'email', tel: 'tel' };

function renderBasics() {
  const form = $('basics-form');
  form.innerHTML = '';
  for (const field of S.PROFILE_FIELDS) {
    const wrap = document.createElement('div');
    wrap.className = 'field' + (field.type === 'textarea' ? ' full' : '');
    const label = document.createElement('label');
    label.textContent = field.label;
    label.htmlFor = 'pf-' + field.key;
    const input = document.createElement(field.type === 'textarea' ? 'textarea' : 'input');
    input.id = 'pf-' + field.key;
    if (field.type !== 'textarea') input.type = INPUT_TYPES[field.type] || 'text';
    input.rows = 2;
    input.value = profile.basics[field.key] || '';
    const saveImmediate = async () => {
      profile.basics[field.key] = input.value;
      await St.setProfile(profile);
      flashStatus('cv-status', 'Saved ✓');
    };
    input.addEventListener('input', debounce(saveImmediate, 300));
    input.addEventListener('change', saveImmediate);
    input.addEventListener('blur', saveImmediate);
    wrap.append(label, input);
    form.appendChild(wrap);
  }
}

function experienceRow(x) {
  const card = document.createElement('div');
  card.className = 'exp-card';
  const fields = [
    ['title', 'Job title'], ['company', 'Company'],
    ['location', 'Location'], ['startDate', 'Start (e.g. 2021-06)'],
    ['endDate', 'End (e.g. 2023-08)'],
  ];
  const row = document.createElement('div');
  row.className = 'row';
  for (const [key, label] of fields) {
    const wrap = document.createElement('div');
    const lab = document.createElement('label');
    lab.textContent = label;
    const input = document.createElement('input');
    input.value = x[key] || '';
    input.addEventListener('input', () => { x[key] = input.value; saveProfileSoon(); });
    wrap.append(lab, input);
    row.appendChild(wrap);
  }
  const desc = document.createElement('textarea');
  desc.rows = 3;
  desc.placeholder = 'What you did, achievements, numbers…';
  desc.value = x.description || '';
  desc.addEventListener('input', () => { x.description = desc.value; saveProfileSoon(); });
  const actions = document.createElement('div');
  actions.className = 'card-actions';
  const remove = document.createElement('button');
  remove.className = 'remove-btn';
  remove.textContent = 'Remove';
  remove.addEventListener('click', () => {
    profile.experiences = profile.experiences.filter((e) => e !== x);
    card.remove();
    saveProfileSoon();
  });
  actions.appendChild(remove);
  card.append(row, desc, actions);
  return card;
}

function educationRow(e) {
  const card = document.createElement('div');
  card.className = 'edu-card';
  const fields = [
    ['school', 'School / university'], ['degree', 'Degree'], ['field', 'Field of study'],
    ['startDate', 'Start'], ['endDate', 'End'],
  ];
  const row = document.createElement('div');
  row.className = 'row';
  for (const [key, label] of fields) {
    const wrap = document.createElement('div');
    const lab = document.createElement('label');
    lab.textContent = label;
    const input = document.createElement('input');
    input.value = e[key] || '';
    input.addEventListener('input', () => { e[key] = input.value; saveProfileSoon(); });
    wrap.append(lab, input);
    row.appendChild(wrap);
  }
  const actions = document.createElement('div');
  actions.className = 'card-actions';
  const remove = document.createElement('button');
  remove.className = 'remove-btn';
  remove.textContent = 'Remove';
  remove.addEventListener('click', () => {
    profile.educations = profile.educations.filter((x) => x !== e);
    card.remove();
    saveProfileSoon();
  });
  actions.appendChild(remove);
  card.append(row, actions);
  return card;
}

const saveProfileSoon = debounce(async () => {
  await St.setProfile(profile);
  flashStatus('cv-status', 'Saved ✓');
}, 500);

function renderExperiences() {
  $('experiences').innerHTML = '';
  for (const x of profile.experiences) $('experiences').appendChild(experienceRow(x));
}
function renderEducations() {
  $('educations').innerHTML = '';
  for (const e of profile.educations) $('educations').appendChild(educationRow(e));
}

$('add-exp').addEventListener('click', () => {
  const x = { title: '', company: '', location: '', startDate: '', endDate: '', description: '' };
  profile.experiences.push(x);
  $('experiences').appendChild(experienceRow(x));
  saveProfileSoon();
});
$('add-edu').addEventListener('click', () => {
  const e = { school: '', degree: '', field: '', startDate: '', endDate: '' };
  profile.educations.push(e);
  $('educations').appendChild(educationRow(e));
  saveProfileSoon();
});

$('cv-load-richard').addEventListener('click', async () => {
  if (St.RICHARD_CV_DATA) {
    profile = {
      ...profile,
      basics: { ...St.RICHARD_CV_DATA.basics },
      experiences: [...St.RICHARD_CV_DATA.experiences],
      educations: [...St.RICHARD_CV_DATA.educations],
      resumeText: St.RICHARD_CV_DATA.resumeText,
      resumeMeta: { name: 'Richard_Najem_CV.pdf', size: 102400, addedAt: Date.now() },
    };
    await St.setProfile(profile);
    renderBasics();
    renderExperiences();
    renderEducations();
    renderResume();
    flashStatus('cv-status', "Loaded Richard Najem's complete CV! ✓");
  }
});

$('cv-ai-extract').addEventListener('click', async () => {
  const text = profile.resumeText || ($('resume-text') && $('resume-text').value) || '';
  await extractProfileWithAI(text, 'cv-status');
});

/* ----------------------------- memory tab ----------------------------- */

async function renderMemoryCount() {
  const mem = await St.getMemory();
  $('mem-count').textContent = mem.length;
  $('mem-count').hidden = mem.length === 0;
}

function memoryRow(m) {
  const tr = document.createElement('tr');
  const qTd = document.createElement('td');
  qTd.className = 'q-col';
  qTd.textContent = m.label || m.labelKey;
  qTd.title = m.labelKey || '';
  const aTd = document.createElement('td');
  aTd.className = 'a-col';
  aTd.textContent = m.value;
  const srcTd = document.createElement('td');
  srcTd.className = 'src';
  const badge = document.createElement('span');
  badge.className = 'src-badge ' + (m.source === 'ai' ? 'ai' : 'me');
  badge.textContent = m.source === 'ai' ? 'AI' : 'Me';
  badge.title = m.source === 'ai' ? 'Written by the local AI' : 'Typed by you in a form';
  srcTd.appendChild(badge);
  const usedTd = document.createElement('td');
  usedTd.className = 'used';
  usedTd.textContent = m.count || 1;

  const actTd = document.createElement('td');
  const editBtn = document.createElement('button');
  editBtn.className = 'mini-btn';
  editBtn.textContent = 'Edit';
  const delBtn = document.createElement('button');
  delBtn.className = 'mini-btn danger';
  delBtn.textContent = 'Delete';

  editBtn.addEventListener('click', async () => {
    const ta = document.createElement('textarea');
    ta.className = 'mem-edit';
    ta.rows = 2;
    ta.value = m.value;
    aTd.textContent = '';
    aTd.appendChild(ta);
    editBtn.textContent = 'Save';
    editBtn.replaceWith(editBtn);
    const done = async () => {
      const v = ta.value.trim();
      if (v) {
        m.value = v;
        await St.updateMemoryEntry(m.id, { value: v });
        aTd.textContent = v;
        flashStatus('ai-status', 'Memory updated ✓');
      } else {
        aTd.textContent = m.value;
      }
      editBtn.textContent = 'Edit';
      renderMemoryCount();
    };
    editBtn.onclick = done;
    ta.addEventListener('keydown', (e) => { if (e.key === 'Enter' && (e.ctrlKey || e.metaKey)) done(); });
    ta.focus();
  });

  delBtn.addEventListener('click', async () => {
    await St.deleteMemoryEntry(m.id);
    tr.remove();
    renderMemoryCount();
  });

  const improveBtn = document.createElement('button');
  improveBtn.className = 'mini-btn ai';
  improveBtn.textContent = '✨';
  improveBtn.title = 'Rewrite this answer with the local AI using your CV/resume';
  improveBtn.addEventListener('click', async () => {
    if (!settings.llm.enabled || !settings.llm.endpoint || !settings.llm.model) {
      flashStatus('ai-status', 'Configure the Local AI first (Local AI tab)', 'err');
      return;
    }
    improveBtn.disabled = true;
    improveBtn.textContent = '…';
    const messages = P.buildImproveMessages(m.label || m.labelKey, m.value, profile);
    const res = messages
      ? await extApi.runtime.sendMessage({ type: 'llm.complete', payload: { messages, settings: settings.llm } })
      : { ok: false };
    improveBtn.disabled = false;
    improveBtn.textContent = '✨';
    if (res && res.ok && !P.isNeedsInput(res.content)) {
      m.value = String(res.content).trim();
      await St.updateMemoryEntry(m.id, { value: m.value, source: 'ai' });
      aTd.textContent = m.value;
      badge.className = 'src-badge ai';
      badge.textContent = 'AI';
      flashStatus('ai-status', 'Answer rewritten with AI ✓');
    } else {
      flashStatus('ai-status', 'AI could not improve this one', 'err');
    }
  });
  actTd.append(improveBtn, editBtn, delBtn);
  tr.append(qTd, aTd, srcTd, usedTd, actTd);
  return tr;
}

let memSourceFilter = '';

async function renderMemory(filter) {
  const mem = await St.getMemory();
  const body = $('mem-rows');
  body.innerHTML = '';
  const f = (filter || '').toLowerCase().trim();
  const list = mem.filter((m) => {
    if (memSourceFilter && (m.source || 'captured') !== memSourceFilter) return false;
    if (!f) return true;
    return (m.label || '').toLowerCase().includes(f) || (m.labelKey || '').includes(f) || (m.value || '').toLowerCase().includes(f);
  });
  $('mem-empty').hidden = mem.length > 0;
  for (const m of list) body.appendChild(memoryRow(m));
}

$('mem-search').addEventListener('input', debounce((e) => renderMemory(e.target.value), 250));
$('mem-source').addEventListener('change', (e) => {
  memSourceFilter = e.target.value;
  renderMemory($('mem-search').value);
});
$('mem-export').addEventListener('click', async () => {
  const mem = await St.getMemory();
  downloadCsv(
    'jobautofill-answers.csv',
    ['Question', 'Answer', 'Source', 'Times used', 'Last used'],
    mem.map((m) => [m.label || m.labelKey, m.value, m.source || 'captured', m.count || 1, new Date(m.lastUsed || Date.now()).toISOString()])
  );
});
/* One press: drop the rows that are not answers ("diididi", "asdf"…). The same
 * pass runs once at start-up; this is for "show me now". */
$('mem-clean').addEventListener('click', async () => {
  const res = await St.pruneJunkAnswers();
  renderMemory($('mem-search').value);
  renderMemoryCount();
  flashStatus('mem-status', res && res.removed
    ? `Removed ${res.removed} junk answer${res.removed > 1 ? 's' : ''} ✓`
    : 'No junk answers found');
});

$('mem-clear').addEventListener('click', async () => {
  if (!confirm('Forget all remembered answers?')) return;
  await St.clearMemory();
  renderMemory();
  renderMemoryCount();
});

/* ------------------------------ AI tab ------------------------------ */

/** Per-provider defaults so fields auto-populate when provider changes. */
const PROVIDER_DEFAULTS = {
  openrouter: {
    endpoint: 'https://openrouter.ai/api',
    model: 'openai/gpt-4o-mini',
    modelSub: 'Model slug from openrouter.ai/models — e.g. openai/gpt-4o-mini or meta-llama/llama-3.1-8b-instruct:free',
    apiKeyPlaceholder: 'OpenRouter API key (sk-or-v1-…)',
    apiKeySub: 'Get a free key at openrouter.ai/keys',
    showKey: true,
  },
  openai: {
    endpoint: 'http://127.0.0.1:1234/v1',
    model: 'local-model',
    modelSub: 'LM Studio serves whatever model you have loaded — "local-model" always works',
    apiKeyPlaceholder: 'Only needed if your server requires authentication',
    apiKeySub: '',
    showKey: true,
  },
  ollama: {
    endpoint: 'http://127.0.0.1:11434',
    model: 'llama3.2',
    modelSub: 'Run: ollama pull llama3.2  (or qwen2.5:7b, gemma3:4b, etc.)',
    apiKeyPlaceholder: '',
    apiKeySub: '',
    showKey: false,
  },
};

function applyProviderUX(provider, setFields) {
  const d = PROVIDER_DEFAULTS[provider] || PROVIDER_DEFAULTS.openai;
  // OpenRouter hint block
  const hintEl = $('openrouter-hint');
  if (hintEl) hintEl.hidden = provider !== 'openrouter';

  // API-key row
  $('apikey-row').hidden = !d.showKey;
  $('llm-apikey').placeholder = d.apiKeyPlaceholder;
  const apikeySub = $('apikey-sub');
  if (apikeySub) apikeySub.textContent = d.apiKeySub;

  // Model sub-text
  $('model-sub').textContent = d.modelSub;

  if (setFields) {
    $('llm-endpoint').value = d.endpoint;
    $('llm-model').value = d.model;
  }
}

function renderAISettings() {
  const llm = settings.llm;
  $('llm-provider').value = llm.provider || 'openai';
  $('llm-endpoint').value = llm.endpoint || '';
  $('llm-model').value = llm.model || '';
  $('llm-apikey').value = llm.apiKey || '';
  $('llm-temp').value = llm.temperature ?? 0.4;
  $('temp-val').textContent = (llm.temperature ?? 0.4).toFixed(2);
  $('llm-max').value = llm.maxTokens || 600;
  $('llm-enabled').checked = llm.enabled !== false;
  $('autoai').checked = settings.autofill.autoAnswerAI;

  // Apply provider-specific UX without overwriting saved endpoint/model
  applyProviderUX(llm.provider || 'openai', false);
}

function bindAISettings() {
  const saveLlm = debounce(async () => {
    settings.llm = {
      provider: $('llm-provider').value,
      endpoint: $('llm-endpoint').value.trim(),
      model: $('llm-model').value.trim() || 'local-model',
      apiKey: $('llm-apikey').value.trim(),
      temperature: parseFloat($('llm-temp').value),
      maxTokens: parseInt($('llm-max').value, 10) || 600,
      enabled: $('llm-enabled').checked,
    };
    settings.autofill.autoAnswerAI = $('autoai').checked;
    await saveSettings();
    maybeRequestHostPermission(settings.llm.endpoint);
    flashStatus('ai-status', 'Saved ✓');
  }, 400);

  $('llm-provider').addEventListener('change', () => {
    const provider = $('llm-provider').value;
    // When switching provider, auto-fill endpoint + model with sensible defaults
    // but only if the fields still hold a previous provider's default (or are empty)
    const prevDefaults = Object.values(PROVIDER_DEFAULTS).map((d) => d.endpoint);
    const currentEndpoint = $('llm-endpoint').value.trim();
    const setFields = !currentEndpoint || prevDefaults.includes(currentEndpoint);
    applyProviderUX(provider, setFields);
    saveLlm();
  });

  ['llm-endpoint', 'llm-model', 'llm-apikey', 'llm-max'].forEach((id) => {
    $(id).addEventListener('input', saveLlm);
  });

  $('llm-temp').addEventListener('input', () => {
    $('temp-val').textContent = parseFloat($('llm-temp').value).toFixed(2);
    saveLlm();
  });

  $('llm-enabled').addEventListener('change', saveLlm);
  $('autoai').addEventListener('change', saveLlm);

  let loadedModels = [];
  let currentModelFilter = 'all';

  function renderModelList(filterText, filterCategory) {
    const container = $('model-items');
    if (!container) return;
    container.innerHTML = '';

    const q = (filterText || '').toLowerCase().trim();
    const cat = filterCategory || currentModelFilter;

    const filtered = loadedModels.filter((m) => {
      const id = String(m.id || m || '').toLowerCase();
      const name = String(m.name || '').toLowerCase();

      // Category filter
      if (cat === 'free' && !id.includes(':free') && !id.includes('/free')) return false;
      if (cat === 'openai' && !id.startsWith('openai/')) return false;
      if (cat === 'anthropic' && !id.startsWith('anthropic/')) return false;
      if (cat === 'google' && !id.startsWith('google/')) return false;
      if (cat === 'meta' && !id.startsWith('meta-llama/') && !id.includes('llama')) return false;

      // Search query filter
      if (q && !id.includes(q) && !name.includes(q)) return false;
      return true;
    });

    const countEl = $('model-count');
    if (countEl) countEl.textContent = filtered.length;

    if (!filtered.length) {
      const empty = document.createElement('p');
      empty.className = 'sub';
      empty.style.padding = '12px';
      empty.textContent = loadedModels.length
        ? 'No models match your search or filter.'
        : 'No models returned by server.';
      container.appendChild(empty);
      return;
    }

    const currentSelected = $('llm-model').value.trim();

    // Limit rendered items to 150 for smooth UI performance
    const renderBatch = filtered.slice(0, 150);
    for (const m of renderBatch) {
      const modelId = typeof m === 'string' ? m : m.id;
      const modelName = typeof m === 'string' ? m : (m.name || m.id);
      const isFree = modelId.includes(':free');

      const btn = document.createElement('button');
      btn.type = 'button';
      btn.className = 'model-btn' + (modelId === currentSelected ? ' selected' : '');

      const top = document.createElement('div');
      top.className = 'model-btn-top';

      const nameSpan = document.createElement('span');
      nameSpan.className = 'model-btn-name';
      nameSpan.textContent = modelId;
      top.appendChild(nameSpan);

      if (isFree) {
        const freeBadge = document.createElement('span');
        freeBadge.className = 'model-badge-free';
        freeBadge.textContent = 'Free';
        top.appendChild(freeBadge);
      }
      btn.appendChild(top);

      if (typeof m === 'object' && m.description) {
        const desc = document.createElement('div');
        desc.className = 'model-btn-desc';
        desc.textContent = m.description;
        btn.appendChild(desc);
      } else if (modelName && modelName !== modelId) {
        const desc = document.createElement('div');
        desc.className = 'model-btn-desc';
        desc.textContent = modelName;
        btn.appendChild(desc);
      }

      btn.addEventListener('click', () => {
        $('llm-model').value = modelId;
        saveLlm();
        flashStatus('ai-status', 'Model selected: ' + modelId + ' ✓');
        // Update selection UI
        container.querySelectorAll('.model-btn').forEach((b) => b.classList.remove('selected'));
        btn.classList.add('selected');
      });

      container.appendChild(btn);
    }

    if (filtered.length > 150) {
      const more = document.createElement('p');
      more.className = 'sub';
      more.style.textAlign = 'center';
      more.style.padding = '8px';
      more.textContent = `Showing first 150 of ${filtered.length} matching models. Refine search above for more.`;
      container.appendChild(more);
    }
  }

  // Model search input
  $('model-search').addEventListener('input', debounce((e) => {
    renderModelList(e.target.value, currentModelFilter);
  }, 200));

  // Model category filter chips
  document.querySelectorAll('.filter-chip').forEach((chip) => {
    chip.addEventListener('click', () => {
      document.querySelectorAll('.filter-chip').forEach((c) => c.classList.remove('active'));
      chip.classList.add('active');
      currentModelFilter = chip.dataset.filter || 'all';
      renderModelList($('model-search').value, currentModelFilter);
    });
  });

  $('llm-test').addEventListener('click', async () => {
    const status = $('llm-status');
    status.textContent = 'Connecting & loading models…';
    status.className = 'status';
    const llm = {
      provider: $('llm-provider').value,
      endpoint: $('llm-endpoint').value.trim(),
      apiKey: $('llm-apikey').value.trim(),
    };
    const r = await extApi.runtime.sendMessage({ type: 'llm.test', payload: { settings: llm } });
    if (!r.ok) {
      status.textContent = '✗ ' + r.error;
      status.className = 'status err';
      return;
    }
    status.textContent = `✓ Connected (${r.models.length} models available)`;
    status.className = 'status ok';

    loadedModels = r.models || [];
    const listEl = $('llm-models');
    listEl.hidden = false;

    // Show or hide filter chips depending on whether it's OpenRouter
    const chipsEl = $('model-filter-chips');
    if (chipsEl) {
      chipsEl.hidden = llm.provider !== 'openrouter';
    }

    // Reset search & filter
    $('model-search').value = '';
    document.querySelectorAll('.filter-chip').forEach((c) => c.classList.remove('active'));
    const allChip = document.querySelector('.filter-chip[data-filter="all"]');
    if (allChip) allChip.classList.add('active');
    currentModelFilter = 'all';

    renderModelList('', 'all');
  });
}

/* -------------------------- autofill tab -------------------------- */

function renderAutofillSettings() {
  const a = settings.autofill;
  $('af-enabled').checked = a.enabled !== false;
  $('af-disabled-hint').hidden = a.enabled !== false;
  $('af-onload').checked = a.enabled !== false && a.onLoad !== false;
  $('af-jobpages').checked = a.jobPagesOnly !== false; // on unless the user turned it off
  $('af-autotailor').checked = a.autoTailor !== false;
  $('af-overwrite').checked = a.enabled !== false && !!a.overwrite;
  $('af-highlight').checked = a.enabled !== false && a.highlight !== false;
  $('af-learn').checked = a.enabled !== false && a.learn !== false;
  $('af-blocked').value = (settings.blockedSites || []).join('\n');
}

function bindAutofillSettings() {
  const save = debounce(async () => {
    settings.autofill.enabled = $('af-enabled').checked;
    const on = settings.autofill.enabled;
    settings.autofill.onLoad = on && $('af-onload').checked;
    settings.autofill.jobPagesOnly = $('af-jobpages').checked;
    settings.autofill.autoTailor = $('af-autotailor').checked;
    settings.autofill.overwrite = on && $('af-overwrite').checked;
    settings.autofill.highlight = on && $('af-highlight').checked;
    settings.autofill.learn = on && $('af-learn').checked;
    settings.blockedSites = $('af-blocked').value.split('\n').map((s) => s.trim().toLowerCase()).filter(Boolean);
    await saveSettings();
    flashStatus('af-status', 'Saved ✓');
  }, 400);
  $('af-enabled').addEventListener('change', () => {
    const on = $('af-enabled').checked;
    $('af-disabled-hint').hidden = on;
    $('af-onload').disabled = !on;
    $('af-jobpages').disabled = !on;
    $('af-autotailor').disabled = !on;
    $('af-overwrite').disabled = !on;
    $('af-highlight').disabled = !on;
    $('af-learn').disabled = !on;
    save();
  });
  ['af-onload', 'af-overwrite', 'af-highlight', 'af-learn'].forEach((id) => $(id).addEventListener('change', save));
  $('af-blocked').addEventListener('input', save);
}

/* ---------------------------- host permission ---------------------------- */

async function maybeRequestHostPermission(endpoint) {
  try {
    const url = new URL(endpoint);
    const origin = url.origin + '/*';
    const has = await extApi.permissions.contains({ origins: [origin] });
    if (!has) {
      const granted = await extApi.permissions.request({ origins: [origin] });
      if (!granted) {
        flashStatus('ai-status', 'Note: grant access to ' + origin + ' in the prompt for AI to work', 'err');
      }
    }
  } catch (e) {
    /* invalid URL — ignore */
  }
}

/* ------------------------------ data tab ------------------------------ */

$('data-export').addEventListener('click', async () => {
  const [stored] = await Promise.all([extApi.storage.local.get(['profile', 'memory', 'settings'])]);
  const blob = new Blob([JSON.stringify({ app: 'jobautofill', version: 1, exportedAt: new Date().toISOString(), ...stored }, null, 2)], { type: 'application/json' });
  const url = URL.createObjectURL(blob);
  const a = document.createElement('a');
  a.href = url;
  a.download = 'jobautofill-backup.json';
  a.click();
  URL.revokeObjectURL(url);
});

$('data-import').addEventListener('click', () => $('data-import-file').click());
$('data-import-file').addEventListener('change', async (e) => {
  const file = e.target.files[0];
  if (!file) return;
  try {
    const text = await file.text();
    const data = JSON.parse(text);
    if (!data || typeof data !== 'object') throw new Error('bad file');
    await extApi.storage.local.set({
      profile: data.profile || { basics: {}, experiences: [], educations: [] },
      memory: Array.isArray(data.memory) ? data.memory : [],
      settings: data.settings || St.DEFAULT_SETTINGS,
    });
    flashStatus('data-status', 'Imported ✓');
    load();
  } catch (err) {
    flashStatus('data-status', 'Import failed: ' + err.message, 'err');
  }
  e.target.value = '';
});

/*
 * Storage health: the worker owns the merged failure list (its own failures plus
 * every report a content script or the popup sent before it closed). Ask it; if
 * it is unreachable, fall back to this page's own list plus the session mirror so
 * the panel still says something true rather than nothing.
 */
async function readStorageHealth() {
  let report = null;
  try {
    report = await extApi.runtime.sendMessage({ type: 'storage-health' });
  } catch (_) {
    report = null;
  }
  if (!report || !Array.isArray(report.failures)) {
    const own = (St.getStorageHealth && St.getStorageHealth()) || { failures: [] };
    let mirrored = [];
    try {
      const res = await extApi.storage.session.get(['storageFailureLog']);
      mirrored = (res && res.storageFailureLog) || [];
    } catch (_) {}
    const all = mirrored.concat(own.failures || []);
    all.sort((a, b) => (a.at || 0) - (b.at || 0));
    report = { failures: all, lastFailureAt: all.length ? all[all.length - 1].at : 0 };
  }
  let bytes = null;
  try {
    if (extApi.storage.local.getBytesInUse) bytes = await extApi.storage.local.getBytesInUse(null);
  } catch (_) {}
  return { failures: report.failures || [], bytes };
}

function formatBytes(n) {
  if (typeof n !== 'number' || !isFinite(n) || n < 0) return '';
  if (n < 1024) return `${n} B`;
  if (n < 1024 * 1024) return `${(n / 1024).toFixed(1)} KB`;
  return `${(n / (1024 * 1024)).toFixed(2)} MB`;
}

async function renderStorageHealth() {
  const { failures, bytes } = await readStorageHealth();
  const summary = $('health-summary');
  const used = formatBytes(bytes);
  if (!failures.length) {
    summary.textContent = used ? `All writes succeeded · ${used} stored` : 'All writes succeeded';
    summary.className = 'status ok';
  } else {
    const newest = failures[failures.length - 1];
    summary.textContent = `${failures.length} failed write${failures.length === 1 ? '' : 's'}` +
      (used ? ` · ${used} stored` : '') + ` · newest: ${newest.message}`;
    summary.className = 'status err';
  }
  const list = $('health-list');
  list.innerHTML = '';
  for (const item of failures.slice().reverse()) {
    const row = document.createElement('div');
    row.className = 'log-entry error';
    const ts = document.createElement('span');
    ts.className = 'log-ts';
    ts.textContent = new Date(item.at || 0).toLocaleString();
    const msg = document.createElement('span');
    msg.className = 'log-msg';
    msg.textContent = item.message || 'unknown storage error';
    row.append(ts, msg);
    list.appendChild(row);
  }
}

$('health-refresh').addEventListener('click', async () => {
  await renderStorageHealth();
});

document.querySelectorAll('.tab').forEach((btn) => {
  if (btn.dataset.tab === 'data') btn.addEventListener('click', () => { renderStorageHealth().catch(() => {}); });
});

$('data-wipe').addEventListener('click', async () => {
  if (!confirm('Delete ALL data (profile, memory, settings)? This cannot be undone.')) return;
  await extApi.storage.local.clear();
  load();
  flashStatus('data-status', 'All data deleted');
  renderStorageHealth().catch(() => {});
});

/* ------------------------------ resume tab ------------------------------ */

function renderResume() {
  $('resume-text').value = profile.resumeText || '';
  const meta = profile.resumeMeta;
  $('resume-meta').textContent = meta
    ? `${meta.name} (${Math.max(1, Math.round(meta.size / 1024))} KB)`
    : profile.resumeText
      ? 'Resume saved ✓'
      : '';
}

$('resume-file-btn').addEventListener('click', () => $('resume-file').click());

async function readFileAsText(file) {
  if (file.type === 'text/plain' || file.name.endsWith('.txt') || file.name.endsWith('.md')) {
    return await file.text();
  }
  if (file.type === 'application/pdf' || file.name.endsWith('.pdf')) {
    // pdf-parse is Node.js-only and cannot run in a browser extension.
    // Use PDF.js (Mozilla) loaded from cdnjs instead.
    try {
      if (!globalThis.pdfjsLib) {
        await new Promise((resolve, reject) => {
          const s = document.createElement('script');
          s.src = 'https://cdnjs.cloudflare.com/ajax/libs/pdf.js/4.4.168/pdf.min.mjs';
          s.type = 'module';
          s.onload = resolve;
          s.onerror = () => reject(new Error('Could not load PDF.js from CDN'));
          document.head.appendChild(s);
        });
        // Give the module a moment to register itself
        await new Promise((r) => setTimeout(r, 200));
      }
      const pdfjs = globalThis.pdfjsLib;
      if (!pdfjs) throw new Error('PDF.js did not initialize');
      pdfjs.GlobalWorkerOptions.workerSrc =
        'https://cdnjs.cloudflare.com/ajax/libs/pdf.js/4.4.168/pdf.worker.min.mjs';
      const buffer = await file.arrayBuffer();
      const doc = await pdfjs.getDocument({ data: buffer }).promise;
      const pages = [];
      for (let i = 1; i <= doc.numPages; i++) {
        const page = await doc.getPage(i);
        const content = await page.getTextContent();
        pages.push(content.items.map((item) => item.str).join(' '));
      }
      return pages.join('\n');
    } catch (cdnErr) {
      // CDN unavailable or PDF.js failed — ask the user to paste
      throw new Error(
        'PDF parsing requires internet access to load PDF.js. ' +
        'Please copy your resume text and paste it in the text box below. (' + cdnErr.message + ')'
      );
    }
  }
  throw new Error('Unsupported file type — use .txt or .md (or paste your resume text below)');
}

$('resume-file').addEventListener('change', async (e) => {
  const file = e.target.files[0];
  if (!file) return;
  try {
    const text = await readFileAsText(file);
    if (!text.trim()) throw new Error('File appears to be empty');
    profile.resumeText = text;

    // Convert file to base64 so JobHunter can upload it directly to job application forms
    let base64 = null;
    try {
      const buffer = await file.arrayBuffer();
      const bytes = new Uint8Array(buffer);
      let binary = '';
      const chunk = 8192;
      for (let i = 0; i < bytes.length; i += chunk) {
        binary += String.fromCharCode.apply(null, bytes.subarray(i, i + chunk));
      }
      base64 = btoa(binary);
    } catch (binErr) {
      console.warn('Could not encode binary file:', binErr);
    }

    profile.resumeFile = {
      name: file.name,
      type: file.type || 'application/pdf',
      base64: base64,
      size: file.size,
    };
    profile.resumeMeta = { name: file.name, size: file.size, addedAt: Date.now() };
    $('resume-text').value = text;
    $('resume-meta').textContent = `${file.name} (${Math.max(1, Math.round(file.size / 1024))} KB)`;
    await St.setProfile(profile);
    flashStatus('resume-status', 'Resume saved ✓');
  } catch (err) {
    flashStatus('resume-status', 'Could not read file: ' + err.message, 'err');
  }
  e.target.value = '';
});

$('resume-save').addEventListener('click', async () => {
  profile.resumeText = $('resume-text').value;
  if (!profile.resumeMeta) {
    profile.resumeMeta = { name: 'pasted-resume.txt', size: profile.resumeText.length, addedAt: Date.now() };
  } else {
    profile.resumeMeta.size = profile.resumeText.length;
    profile.resumeMeta.addedAt = Date.now();
  }
  await St.setProfile(profile);
  renderResume();
  flashStatus('resume-status', 'Resume saved ✓');
});

$('resume-clear').addEventListener('click', async () => {
  if (!confirm('Remove the saved resume text?')) return;
  profile.resumeText = '';
  profile.resumeMeta = null;
  await St.setProfile(profile);
  renderResume();
  flashStatus('resume-status', 'Resume removed');
});

/* ---------------------- CV library (one per job category) ---------------------- */
/*
 * Several CVs, each with a category and optional keywords. On a job page the
 * extension analyzes the posting (lib/jobcontext.js) and attaches the best
 * match; the main resume above is the fallback.
 */

let pendingCvFile = null;

function cvCategoryOptions() {
  const JC = globalThis.JobContextLib;
  const ids = JC && JC.CATEGORIES ? Object.keys(JC.CATEGORIES) : ['operations', 'sales', 'any'];
  return ['any'].concat(ids.filter((id) => id !== 'any'));
}

function cvCategoryLabel(id) {
  if (!id || id === 'any') return 'Any field';
  return id.replace(/-/g, ' ').replace(/\b\w/g, (c) => c.toUpperCase());
}

function initCvLibrary() {
  const sel = $('cvv-category');
  if (!sel) return;
  sel.innerHTML = '';
  for (const id of cvCategoryOptions()) {
    const opt = document.createElement('option');
    opt.value = id;
    opt.textContent = cvCategoryLabel(id);
    sel.appendChild(opt);
  }
}

async function fileToBase64(file) {
  const buffer = await file.arrayBuffer();
  const bytes = new Uint8Array(buffer);
  let binary = '';
  const chunk = 8192;
  for (let i = 0; i < bytes.length; i += chunk) {
    binary += String.fromCharCode.apply(null, bytes.subarray(i, i + chunk));
  }
  return btoa(binary);
}

function renderCvLibrary() {
  const host = $('cv-variants');
  if (!host || !profile) return;
  profile.cvVariants = profile.cvVariants || [];
  host.innerHTML = '';
  if (!profile.cvVariants.length) {
    const note = document.createElement('p');
    note.className = 'empty-note';
    note.textContent = 'No extra CVs yet — the main resume is used for every job.';
    host.appendChild(note);
    return;
  }
  profile.cvVariants.forEach((variant, index) => host.appendChild(cvVariantCard(variant, index)));
}

function cvVariantCard(variant, index) {
  const card = document.createElement('div');
  card.className = 'exp-card';

  const row1 = document.createElement('div');
  row1.className = 'row';
  const name = document.createElement('input');
  name.value = variant.name || '';
  name.placeholder = 'CV name';
  name.addEventListener('input', () => { variant.name = name.value; saveProfileSoon(); });
  const category = document.createElement('select');
  for (const id of cvCategoryOptions()) {
    const opt = document.createElement('option');
    opt.value = id;
    opt.textContent = cvCategoryLabel(id);
    category.appendChild(opt);
  }
  category.value = variant.category || 'any';
  category.addEventListener('change', () => { variant.category = category.value; saveProfileSoon(); });
  row1.appendChild(name);
  row1.appendChild(category);

  const row2 = document.createElement('div');
  row2.className = 'row';
  const keywords = document.createElement('input');
  keywords.value = Array.isArray(variant.keywords) ? variant.keywords.join(', ') : String(variant.keywords || '');
  keywords.placeholder = 'Extra keywords, comma separated';
  keywords.addEventListener('input', () => {
    variant.keywords = keywords.value.split(',').map((k) => k.trim()).filter(Boolean);
    saveProfileSoon();
  });
  row2.appendChild(keywords);

  const meta = document.createElement('div');
  meta.className = 'row';
  const fileText = document.createElement('span');
  fileText.className = 'status';
  fileText.textContent = variant.resumeFile && variant.resumeFile.name
    ? variant.resumeFile.name
    : variant.resumeText ? 'CV text saved' : 'No CV file or text';
  if (variant.isDefault) {
    const badge = document.createElement('span');
    badge.className = 'cv-default-badge';
    badge.textContent = 'default';
    fileText.appendChild(badge);
  }
  meta.appendChild(fileText);

  const actions = document.createElement('div');
  actions.className = 'card-actions';
  if (!variant.isDefault) {
    const defBtn = document.createElement('button');
    defBtn.className = 'mini-btn';
    defBtn.textContent = 'Make default';
    defBtn.addEventListener('click', async () => {
      profile.cvVariants.forEach((v) => { v.isDefault = v === variant; });
      await St.setProfile(profile);
      renderCvLibrary();
    });
    actions.appendChild(defBtn);
  }
  const remove = document.createElement('button');
  remove.className = 'mini-btn danger';
  remove.textContent = 'Remove';
  remove.addEventListener('click', async () => {
    if (!confirm(`Remove the CV "${variant.name || 'unnamed'}"?`)) return;
    profile.cvVariants.splice(index, 1);
    await St.setProfile(profile);
    renderCvLibrary();
  });
  actions.appendChild(remove);

  card.appendChild(row1);
  card.appendChild(row2);
  card.appendChild(meta);
  card.appendChild(actions);
  return card;
}

$('cvv-file-btn').addEventListener('click', () => $('cvv-file').click());

$('cvv-file').addEventListener('change', async (e) => {
  const file = e.target.files[0];
  e.target.value = '';
  if (!file) return;
  try {
    const text = await readFileAsText(file);
    const base64 = await fileToBase64(file).catch(() => null);
    pendingCvFile = { name: file.name, size: file.size, type: file.type || 'application/pdf', text, base64 };
    $('cvv-file-meta').textContent = `${file.name} (${Math.max(1, Math.round(file.size / 1024))} KB)`;
  } catch (err) {
    pendingCvFile = null;
    flashStatus('cvv-status', 'Could not read file: ' + err.message, 'err');
  }
});

$('cvv-add').addEventListener('click', async () => {
  const name = $('cvv-name').value.trim();
  const category = $('cvv-category').value || 'any';
  const keywords = $('cvv-keywords').value.split(',').map((k) => k.trim()).filter(Boolean);
  const text = $('cvv-text').value.trim();
  const file = pendingCvFile;
  if (!name) { flashStatus('cvv-status', 'Give this CV a name first', 'err'); return; }
  if (!text && !file) { flashStatus('cvv-status', 'Add a CV file or paste its text', 'err'); return; }

  profile.cvVariants = profile.cvVariants || [];
  const variant = {
    id: 'cv-' + Date.now().toString(36),
    name,
    category,
    keywords,
    isDefault: profile.cvVariants.length === 0,
    addedAt: Date.now(),
  };
  if (text) variant.resumeText = text;
  if (file) {
    variant.resumeFile = {
      name: file.name,
      type: file.type,
      base64: file.base64 || undefined,
      size: file.size,
    };
    variant.resumeMeta = { name: file.name, size: file.size, addedAt: Date.now() };
  }
  profile.cvVariants.push(variant);
  await St.setProfile(profile);

  $('cvv-name').value = '';
  $('cvv-keywords').value = '';
  $('cvv-text').value = '';
  $('cvv-file-meta').textContent = '';
  pendingCvFile = null;
  renderCvLibrary();
  flashStatus('cvv-status', 'CV added ✓');
});

/* ------------------ Tailor CV words for one job (developer tool) ------------------ */
/*
 * The words of a CV, never its design.
 *
 * The tool edits plain text (lib/tailor.js has no formatting at all), so a font,
 * a heading, a bullet or a page layout cannot be changed from here — the file the
 * user uploaded keeps its design and is still the file that gets attached. The
 * result is saved on ONE posting (job.resume), so the master CV stays as it is.
 */

let twUndo = [];
let twJobs = [];

function twVariantIndex(id) {
  return (profile.cvVariants || []).findIndex((v, i) => (v.id || 'cv' + i) === id);
}

function twSourceText(id) {
  if (!id || id === 'main') return String(profile.resumeText || '');
  const i = twVariantIndex(id);
  return i === -1 ? '' : String(profile.cvVariants[i].resumeText || '');
}

function renderTwSources() {
  const sel = $('tw-source');
  if (!sel) return;
  const keep = sel.value;
  sel.innerHTML = '';
  const options = [{ id: 'main', name: 'Main resume' }];
  (profile.cvVariants || []).forEach((v, i) => options.push({ id: v.id || 'cv' + i, name: v.name || 'unnamed CV' }));
  for (const opt of options) {
    const o = document.createElement('option');
    o.value = opt.id;
    o.textContent = opt.name;
    sel.appendChild(o);
  }
  if (keep && options.some((o) => o.id === keep)) sel.value = keep;
}

function twRefreshCount(extra) {
  const text = $('tw-text').value || '';
  const words = text.trim() ? text.trim().split(/\s+/).length : 0;
  $('tw-count').textContent = `${text.length} characters · ${words} words` + (extra ? ` · ${extra}` : '');
}

function twLoadSource() {
  const text = twSourceText($('tw-source').value);
  twUndo = [];
  $('tw-text').value = text;
  twRefreshCount();
  $('tw-source-note').textContent = text ? '' : 'That CV has no text saved — paste it, or add it in My CVs above.';
}

async function twLoadJobs() {
  const jobs = await St.getJobs();
  twJobs = Array.isArray(jobs) ? jobs.slice(0, 80) : [];
  const sel = $('tw-job');
  if (!sel) return;
  sel.innerHTML = '';
  if (!twJobs.length) {
    const o = document.createElement('option');
    o.value = '';
    o.textContent = 'No saved postings yet — open a job page and run “Read all tabs”';
    sel.appendChild(o);
    return;
  }
  for (const job of twJobs) {
    const o = document.createElement('option');
    o.value = job.id;
    o.textContent = [job.title || 'Untitled role', job.company || job.host || ''].filter(Boolean).join(' — ').slice(0, 120);
    sel.appendChild(o);
  }
}

function renderGapChips(gaps) {
  const host = $('tw-gap-list');
  host.innerHTML = '';
  if (!gaps.length) {
    const p = document.createElement('span');
    p.className = 'status';
    p.textContent = 'No missing words found.';
    host.appendChild(p);
    return;
  }
  for (const gap of gaps) {
    const chip = document.createElement('button');
    chip.type = 'button';
    chip.className = 'tailor-chip';
    chip.textContent = `${gap.word}${gap.count > 1 ? ' ×' + gap.count : ''}`;
    chip.title = 'Put this word in the “word to change” box';
    chip.addEventListener('click', () => { $('tw-from').value = gap.word; $('tw-to').focus(); });
    host.appendChild(chip);
  }
}

function initTailorTool() {
  if (!$('tw-text') || !globalThis.TailorLib) return;
  renderTwSources();
  twLoadSource();
  twLoadJobs().catch(() => {});

  $('tw-source').addEventListener('change', twLoadSource);
  $('tw-text').addEventListener('input', () => twRefreshCount());
  $('tw-refresh').addEventListener('click', () => {
    twLoadJobs().then(() => flashStatus('tw-status', 'Postings reloaded ✓')).catch((e) => flashStatus('tw-status', String(e && e.message || e), 'err'));
  });

  $('tw-gaps').addEventListener('click', () => {
    const posting = $('tw-posting').value.trim();
    if (!posting) { flashStatus('tw-gap-note', 'Paste the posting first', 'err'); return; }
    const gaps = globalThis.TailorLib.missingKeywords(posting, $('tw-text').value, 14);
    renderGapChips(gaps);
    $('tw-gap-note').textContent = gaps.length ? `${gaps.length} word(s) the posting uses and this CV does not` : '';
  });

  $('tw-replace').addEventListener('click', () => {
    const from = $('tw-from').value.trim();
    const to = $('tw-to').value;
    if (!from) { flashStatus('tw-status', 'Type the word to change first', 'err'); return; }
    const before = $('tw-text').value;
    const res = globalThis.TailorLib.replaceWords(before, [{ from, to }]);
    if (!res.count) { flashStatus('tw-status', `“${from}” is not in these words`, 'err'); return; }
    twUndo.push(before);
    $('tw-text').value = res.text;
    twRefreshCount(`${res.count} word(s) changed`);
    flashStatus('tw-status', `Changed ${res.count} ✓`);
  });

  $('tw-undo').addEventListener('click', () => {
    if (!twUndo.length) { flashStatus('tw-status', 'Nothing to undo', 'err'); return; }
    $('tw-text').value = twUndo.pop();
    twRefreshCount('undone');
  });

  $('tw-save-job').addEventListener('click', async () => {
    const id = $('tw-job').value;
    if (!id) { flashStatus('tw-status', 'Pick a posting first (↻ Reload postings)', 'err'); return; }
    const text = $('tw-text').value.trim();
    if (!text) { flashStatus('tw-status', 'There are no words to save', 'err'); return; }
    try {
      const res = await extApi.runtime.sendMessage({ type: 'job.resume', id, text });
      if (res && res.ok) flashStatus('tw-status', 'Saved for this job ✓ — the master CV is unchanged');
      else flashStatus('tw-status', (res && res.error) || 'Could not save', 'err');
    } catch (e) {
      flashStatus('tw-status', 'Could not save: ' + (e && e.message ? e.message : e), 'err');
    }
  });

  $('tw-save-cv').addEventListener('click', async () => {
    const text = $('tw-text').value.trim();
    if (!text) { flashStatus('tw-status', 'There are no words to save', 'err'); return; }
    const job = twJobs.find((j) => j.id === $('tw-job').value);
    profile.cvVariants = profile.cvVariants || [];
    profile.cvVariants.push({
      id: 'cv-' + Date.now().toString(36),
      name: 'Words for ' + ((job && job.title) || 'a job').slice(0, 50),
      category: 'any',
      keywords: [],
      resumeText: text,
      isDefault: false,
      addedAt: Date.now(),
    });
    await St.setProfile(profile);
    renderCvLibrary();
    renderTwSources();
    flashStatus('tw-status', 'Added to My CVs ✓');
  });

  $('tw-download').addEventListener('click', () => {
    const text = $('tw-text').value;
    if (!text.trim()) { flashStatus('tw-status', 'There are no words to download', 'err'); return; }
    const blob = new Blob([text], { type: 'text/plain;charset=utf-8' });
    const a = document.createElement('a');
    a.href = URL.createObjectURL(blob);
    a.download = 'cv-words.txt';
    document.body.appendChild(a);
    a.click();
    setTimeout(() => { URL.revokeObjectURL(a.href); a.remove(); }, 1000);
    flashStatus('tw-status', 'Downloaded ✓');
  });
}

$('resume-ai-extract').addEventListener('click', async () => {
  const text = ($('resume-text') && $('resume-text').value) || profile.resumeText || '';
  await extractProfileWithAI(text, 'resume-status');
});

/**
 * Calls the configured AI provider to extract structured CV fields
 * from resume text and merges them into the saved profile.
 */
async function extractProfileWithAI(sourceText, statusTargetId) {
  const text = String(sourceText || '').trim();
  const sid = statusTargetId || 'resume-status';
  if (!text) {
    flashStatus(sid, 'No resume text found — upload a file or paste text in Resume tab first', 'err');
    return;
  }
  const llm = settings && settings.llm;
  if (!llm || !llm.enabled || !llm.endpoint || !llm.model) {
    flashStatus(sid, 'Connect AI in "AI Settings" tab first (OpenRouter or Local AI)', 'err');
    return;
  }
  const statusEl = $(sid);
  if (statusEl) {
    statusEl.textContent = 'Extracting details with AI…';
    statusEl.className = 'status';
  }

  const messages = P.buildExtractCVMessages(text);
  if (!messages) {
    flashStatus(sid, 'Could not build prompt from resume text', 'err');
    return;
  }

  try {
    const res = await extApi.runtime.sendMessage({
      type: 'llm.complete',
      payload: {
        messages,
        settings: { ...llm, maxTokens: 3000 },
      },
    });

    if (!res || !res.ok) {
      flashStatus(sid, 'AI extraction failed: ' + ((res && res.error) || 'unknown error'), 'err');
      return;
    }

    const extracted = P.parseExtractedCV(res.content);
    if (!extracted || (!Object.keys(extracted.basics).length && !extracted.experiences.length)) {
      flashStatus(sid, 'AI did not return valid CV data — try again or check AI connection', 'err');
      return;
    }

    // Merge extracted data into current profile
    profile.basics = { ...(profile.basics || {}), ...extracted.basics };
    if (extracted.experiences && extracted.experiences.length) {
      profile.experiences = extracted.experiences;
    }
    if (extracted.educations && extracted.educations.length) {
      profile.educations = extracted.educations;
    }
    profile.resumeText = text;

    await St.setProfile(profile);
    renderBasics();
    renderExperiences();
    renderEducations();
    renderResume();

    const count = Object.keys(extracted.basics).filter((k) => extracted.basics[k]).length;
    flashStatus(sid, `Extracted ${count} fields + history with AI! ✓`, 'ok');
    flashStatus('cv-status', `Updated with ${count} fields from AI ✓`, 'ok');
  } catch (err) {
    flashStatus(sid, 'Error: ' + err.message, 'err');
  }
}

/* ----------------------------- tracker tab ----------------------------- */

const TRK_STATUSES = ['saved', 'applied', 'interview', 'offer', 'rejected'];

function fmtDate(ts) {
  return new Date(ts).toLocaleDateString(undefined, { month: 'short', day: 'numeric' }) +
    ' ' + new Date(ts).toLocaleTimeString(undefined, { hour: '2-digit', minute: '2-digit' });
}

async function renderTracker(filter) {
  const list = await St.getTracker();
  const body = $('trk-rows');
  body.innerHTML = '';
  const f = (filter || '').toLowerCase().trim();
  const shown = f
    ? list.filter((t) => (t.title || '').toLowerCase().includes(f) || (t.company || '').toLowerCase().includes(f) || (t.host || '').toLowerCase().includes(f))
    : list;
  $('trk-empty').hidden = list.length > 0;
  const pill = $('trk-count');
  pill.textContent = list.length;
  pill.hidden = list.length === 0;
  for (const t of shown) {
    const tr = document.createElement('tr');
    const titleTd = document.createElement('td');
    titleTd.className = 'q-col';
    const link = document.createElement('a');
    link.href = t.url || '#';
    link.textContent = t.title;
    link.className = 'trk-link';
    if (t.url) { link.target = '_blank'; link.rel = 'noopener'; }
    titleTd.appendChild(link);
    const compTd = document.createElement('td');
    compTd.textContent = t.company || t.host || ''; compTd.title = t.url || '';
    const dateTd = document.createElement('td');
    dateTd.className = 'used';
    dateTd.textContent = fmtDate(t.savedAt);
    dateTd.title = 'Filled ' + (t.filled || 0) + ' fields' + (t.aiAnswered ? ', ' + t.aiAnswered + ' AI answers' : '');
    const filledTd = document.createElement('td');
    filledTd.className = 'used';
    filledTd.textContent = t.filled || 0;
    const statusTd = document.createElement('td');
    const sel = document.createElement('select');
    sel.className = 'status-select';
    for (const s of TRK_STATUSES) {
      const opt = document.createElement('option');
      opt.value = s;
      opt.textContent = s;
      if (t.status === s) opt.selected = true;
      sel.appendChild(opt);
    }
    sel.addEventListener('change', async () => {
      await St.updateTrackerEntry(t.id, { status: sel.value });
      flashStatus('data-status', 'Status updated ✓');
    });
    statusTd.appendChild(sel);
    const actTd = document.createElement('td');
    const delBtn = document.createElement('button');
    delBtn.className = 'mini-btn danger';
    delBtn.textContent = 'Delete';
    delBtn.addEventListener('click', async () => {
      await St.deleteTrackerEntry(t.id);
      tr.remove();
      renderTracker($('trk-search').value);
    });
    actTd.appendChild(delBtn);
    tr.append(titleTd, compTd, dateTd, filledTd, statusTd, actTd);
    body.appendChild(tr);
  }
}

$('trk-search').addEventListener('input', debounce((e) => renderTracker(e.target.value), 250));
$('trk-clear').addEventListener('click', async () => {
  if (!confirm('Delete the whole application history?')) return;
  await St.clearTracker();
  renderTracker();
});
$('trk-export').addEventListener('click', async () => {
  const list = await St.getTracker();
  downloadCsv(
    'jobautofill-applications.csv',
    ['Position', 'Company', 'URL', 'Filled fields', 'Status', 'Saved at'],
    list.map((t) => [t.title, t.company || t.host, t.url, t.filled || 0, t.status, new Date(t.savedAt).toISOString()])
  );
});

/* ---------------------------- csv helper --------------------------- */

function downloadCsv(filename, headers, rows) {
  const cell = (v) => {
    const s = String(v == null ? '' : v);
    return /[",\n]/.test(s) ? '"' + s.replace(/"/g, '""') + '"' : s;
  };
  const csv = [headers, ...rows].map((r) => r.map(cell).join(',')).join('\r\n');
  const blob = new Blob(['\ufeff' + csv], { type: 'text/csv;charset=utf-8' });
  const url = URL.createObjectURL(blob);
  const a = document.createElement('a');
  a.href = url;
  a.download = filename;
  a.click();
  URL.revokeObjectURL(url);
}

/* ======================== LOGS TAB ======================== */

async function renderLogs() {
  const banner = $('log-profile-status');
  const container = $('log-entries');

  // Profile status banner
  const prof = await St.getProfile();
  const basics = (prof && prof.basics) || {};
  const filledKeys = Object.keys(basics).filter((k) => String(basics[k] || '').trim());
  if (filledKeys.length === 0) {
    banner.style.display = 'block';
    banner.className = 'log-profile-banner warn';
    banner.textContent = '⚠ Your CV profile is empty! Go to the "My CV" tab and fill in your details — without this, the fill button can\'t fill anything.';
  } else {
    banner.style.display = 'block';
    banner.className = 'log-profile-banner ok';
    banner.textContent = `✓ Profile has ${filledKeys.length} fields: ${filledKeys.join(', ')}`;
  }

  const logs = await St.getJafLogs();
  container.innerHTML = '';

  if (!logs.length) {
    container.innerHTML = '<p class="empty-note">No logs yet — click "Autofill this page" on a job form, then click ↺ Refresh.</p>';
    return;
  }

  // Show newest first
  for (const entry of [...logs].reverse()) {
    const div = document.createElement('div');
    div.className = 'log-entry ' + (entry.level || 'info');

    const ts = document.createElement('span');
    ts.className = 'log-ts';
    const d = new Date(entry.ts || 0);
    ts.textContent = d.toLocaleTimeString(undefined, { hour: '2-digit', minute: '2-digit', second: '2-digit' });

    const msg = document.createElement('span');
    msg.className = 'log-msg';
    msg.textContent = entry.msg || '';

    div.append(ts, msg);
    container.appendChild(div);
  }
}

// Auto-refresh when Logs tab is clicked
document.querySelectorAll('.tab').forEach((btn) => {
  if (btn.dataset.tab === 'logs') {
    btn.addEventListener('click', () => renderLogs());
  }
});

$('log-refresh').addEventListener('click', async () => {
  await renderLogs();
  flashStatus('log-status', 'Refreshed ✓');
});
$('log-clear').addEventListener('click', async () => {
  await St.clearJafLogs();
  await renderLogs();
  flashStatus('log-status', 'Logs cleared');
});

/* -----------------------------------------------------------------------
 * Bootstrap: attach all event listeners then load data.
 * bindAISettings() and bindAutofillSettings() MUST be called once —
 * they wire up the change/input listeners that save settings. Without
 * these calls the AI and Autofill tabs would be permanently read-only.
 * ----------------------------------------------------------------------- */
bindAISettings();
bindAutofillSettings();
load();
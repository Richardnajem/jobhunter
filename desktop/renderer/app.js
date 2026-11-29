/*
 * JobHunter Console renderer.
 *
 * All data comes through window.consoleApi (preload) — which is the same
 * storage layer the browser extension uses, so every number here is what the
 * extension actually collected: the CV it fills from, the questions it
 * remembered, the postings it captured from open tabs, the lessons it learned
 * from failed runs, and the errors it filed.
 *
 * Everything user-supplied is written with textContent (never innerHTML):
 * job titles, question labels and error messages all come from arbitrary pages.
 */
'use strict';

const api = window.consoleApi;

const NAV = [
  { id: 'dashboard', label: 'Dashboard', icon: '◎' },
  { id: 'profile', label: 'My CV', icon: '☰' },
  { id: 'questions', label: 'Q&A Memory', icon: '❓', count: 'memory' },
  { id: 'tabs', label: 'Browser tabs', icon: '▤' },
  { id: 'jobs', label: 'Jobs', icon: '⌗', count: 'jobs' },
  { id: 'applications', label: 'Applications', icon: '⇄', count: 'applications' },
  { id: 'lessons', label: 'Lessons learned', icon: '✦', count: 'lessons' },
  { id: 'errors', label: 'Errors', icon: '⚠', count: 'errors' },
  { id: 'runs', label: 'Autopilot runs', icon: '≡', count: 'runs' },
  { id: 'models', label: 'Models', icon: '◈' },
  { id: 'data', label: 'Data & Sync', icon: '⇅' },
];

const TITLES = {
  dashboard: ['Dashboard', 'Everything JobHunter has collected, in one local place'],
  profile: ['My CV', 'The profile the extension fills every application from'],
  questions: ['Q&A Memory', 'Questions the extension answered and remembered'],
  tabs: ['Browser tabs', 'What the extension can see in Opera GX right now — and what it would fill'],
  jobs: ['Jobs', 'Postings captured from the tabs you had open'],
  applications: ['Applications', 'Every application the autopilot started or finished'],
  lessons: ['Lessons learned', 'Per-site fixes discovered from failed runs'],
  errors: ['Errors', 'Structured failures filed by the fill engine and autopilot'],
  runs: ['Autopilot runs', 'Run-by-run history with the exact step log'],
  models: ['Models', 'LM Studio connection, Hermes text model and vision model'],
  data: ['Data & Sync', 'Backups, imports, the desktop bridge and resets'],
};

const BASICS_FIELDS = [
  ['fullName', 'Full name'], ['firstName', 'First name'], ['lastName', 'Last name'],
  ['email', 'Email'], ['phone', 'Phone'], ['city', 'City'], ['country', 'Country'],
  ['address', 'Address'], ['linkedin', 'LinkedIn'], ['portfolio', 'Portfolio / website'],
  ['github', 'GitHub'], ['headline', 'Headline'], ['currentTitle', 'Current title'],
  ['currentEmployer', 'Current employer'], ['desiredTitle', 'Desired role'],
  ['salaryExpectation', 'Salary expectation'], ['noticePeriod', 'Notice period'],
  ['startDate', 'Available from'], ['citizenship', 'Work authorization'],
  ['visaSponsorship', 'Needs sponsorship'], ['languages', 'Languages'],
  ['howHeard', 'How did you hear'], ['skills', 'Skills'], ['certifications', 'Certifications'],
];

const STATUSES = ['found', 'saved', 'applied', 'interview', 'offer', 'rejected'];

const state = {
  view: 'dashboard',
  query: '',
  counts: {},
  bridge: {},
  settings: {},
  presets: { text: [], vision: [] },
  boardIds: [],
  localModels: [],
  profile: null,
};

const $ = (id) => document.getElementById(id);

/* --------------------------------- helpers -------------------------------- */

function el(tag, className, text) {
  const n = document.createElement(tag);
  if (className) n.className = className;
  if (text != null) n.textContent = String(text);
  return n;
}

function btn(label, className, onClick) {
  const b = el('button', className || 'mini', label);
  b.type = 'button';
  b.addEventListener('click', onClick);
  return b;
}

function tag(text, kind) {
  return el('span', 'tag' + (kind ? ' ' + kind : ''), text);
}

function panel(title, hint, opts) {
  const p = el('section', 'panel');
  const head = el('div', 'panel-head');
  if (title) head.appendChild(el('h3', null, title));
  if (hint) head.appendChild(el('span', 'hint', hint));
  head.appendChild(el('div', 'grow'));
  for (const extra of (opts && opts.headButtons) || []) head.appendChild(extra);
  p.appendChild(head);
  const body = el('div', 'panel-body' + (opts && opts.tight ? ' tight' : ''));
  p.appendChild(body);
  p.body = body;
  return p;
}

function statCard(label, value, meta, kind) {
  const c = el('div', 'card' + (kind ? ' ' + kind : ''));
  c.appendChild(el('div', 'k', label));
  c.appendChild(el('b', null, value));
  if (meta) c.appendChild(el('div', 'm', meta));
  return c;
}

function emptyState(icon, text) {
  const e = el('div', 'empty');
  e.appendChild(el('span', 'big', icon));
  e.appendChild(el('div', null, text));
  return e;
}

/* A CV can arrive as JSON (our own export), PDF, TXT or MD. PDFs are parsed in
 * the main process, so the renderer only has to hand over the bytes. */
function fileToBase64(file) {
  return new Promise((resolve, reject) => {
    const reader = new FileReader();
    reader.onload = () => resolve(String(reader.result || '').split(',')[1] || '');
    reader.onerror = () => reject(reader.error || new Error('could not read the file'));
    reader.readAsDataURL(file);
  });
}

async function importCvFile(file) {
  if (!file) return;
  const isJson = /\.json$/i.test(file.name) || file.type === 'application/json';
  if (isJson) {
    const r = await api.profileImport(JSON.parse(await file.text()));
    if (!r.ok) throw new Error(r.error || 'import failed');
    toast(`CV imported — ${r.filledBasics} fields filled`, 'ok');
    await reloadAll();
    return;
  }

  status('Reading ' + file.name + '…');
  const base64 = await fileToBase64(file);
  const r = await api.profileImportFile({ name: file.name, type: file.type, base64 });
  if (!r.ok) {
    status('✗ ' + r.error, 'err');
    return;
  }
  const bits = [`${r.chars} characters of text`];
  if (r.pages) bits.push(`${r.pages} page${r.pages === 1 ? '' : 's'}`);
  if ((r.filled || []).length) bits.push(`${r.filled.length} contact field${r.filled.length === 1 ? '' : 's'} filled`);
  toast('CV imported — ' + bits.join(' · '), 'ok');
  if ((r.warnings || []).length) status(r.warnings.join(' · '), '');
  await reloadAll();
}

function pickCvFile() {
  const input = document.createElement('input');
  input.type = 'file';
  input.accept = '.json,.pdf,.txt,.md,application/json,application/pdf,text/plain,text/markdown';
  input.addEventListener('change', async () => {
    const file = input.files && input.files[0];
    if (!file) return;
    try {
      await importCvFile(file);
    } catch (e) {
      status('✗ CV import failed: ' + (e && e.message ? e.message : e), 'err');
      toast('CV import failed', 'err');
    }
  });
  input.click();
}

function toast(text, kind) {
  const t = $('toast');
  t.textContent = text;
  t.className = 'toast ' + (kind || '');
  t.hidden = false;
  clearTimeout(toast._t);
  toast._t = setTimeout(() => { t.hidden = true; }, 4200);
}

function status(text, kind) {
  const s = $('status');
  s.className = 'chip' + (kind ? ' ' + kind : '');
  s.textContent = text || '';
}

function fmtTime(ts) {
  if (!ts) return '—';
  try {
    const d = new Date(ts);
    const diff = Date.now() - d.getTime();
    if (diff < 60000) return 'just now';
    if (diff < 3600000) return Math.round(diff / 60000) + ' min ago';
    if (diff < 86400000) return Math.round(diff / 3600000) + ' h ago';
    return d.toLocaleString();
  } catch (_) {
    return '—';
  }
}

function link(url, label) {
  const a = el('a', null, label || url);
  a.href = url;
  a.title = url;
  a.rel = 'noreferrer';
  return a;
}

function host(url) {
  try { return new URL(url).hostname.replace(/^www\./, ''); } catch (_) { return url || ''; }
}

function initials(name) {
  const parts = String(name || '').trim().split(/\s+/).filter(Boolean);
  if (!parts.length) return 'CV';
  return (parts[0][0] + (parts[1] ? parts[1][0] : '')).toUpperCase();
}

function matches(...values) {
  if (!state.query) return true;
  const q = state.query.toLowerCase();
  return values.some((v) => String(v == null ? '' : v).toLowerCase().includes(q));
}

function confidenceBar(value) {
  const wrap = el('span', 'conf');
  wrap.appendChild(el('span', null, 'confidence ' + (value || 0).toFixed(2)));
  const bar = el('span', 'bar');
  const fill = el('span', 'fill' + ((value || 0) < 0.5 ? ' low' : ''));
  fill.style.width = Math.max(4, Math.round((value || 0) * 100)) + '%';
  bar.appendChild(fill);
  wrap.appendChild(bar);
  return wrap;
}

function download(filename, text, mime) {
  const blob = new Blob([text], { type: mime || 'application/json' });
  const a = document.createElement('a');
  a.href = URL.createObjectURL(blob);
  a.download = filename;
  a.click();
  URL.revokeObjectURL(a.href);
  toast('Saved ' + filename, 'ok');
}

function toCsv(headers, rows) {
  const cell = (v) => {
    const s = String(v == null ? '' : v);
    return /[",\n]/.test(s) ? '"' + s.replace(/"/g, '""') + '"' : s;
  };
  return [headers].concat(rows).map((r) => r.map(cell).join(',')).join('\r\n');
}

function stamp() {
  return new Date().toISOString().slice(0, 10);
}

/* ---------------------------------- shell --------------------------------- */

function renderNav() {
  const nav = $('nav');
  nav.textContent = '';
  for (const item of NAV) {
    const b = el('button', item.id === state.view ? 'active' : '');
    b.type = 'button';
    b.appendChild(el('span', 'nav-ico', item.icon));
    b.appendChild(el('span', 'nav-label', item.label));
    if (item.count) {
      const c = state.counts[item.count];
      b.appendChild(el('span', 'count', c == null ? '0' : String(c)));
    }
    b.addEventListener('click', () => {
      state.view = item.id;
      state.query = '';
      $('search').value = '';
      renderNav();
      render();
    });
    nav.appendChild(b);
  }
}

function renderChips() {
  const b = state.bridge || {};
  const chip = $('bridge-chip');
  const dot = chip.querySelector('.dot');
  dot.className = 'dot ' + (b.running ? 'ok' : 'off');
  $('bridge-text').textContent = b.running ? 'bridge live · ' + b.port : 'bridge off';
  chip.title = b.running
    ? 'The browser extension can push/pull data on ' + b.url
    : (b.error || 'Desktop bridge not running');

  const ap = (state.settings && state.settings.autopilot) || {};
  const c = $('mode-chip');
  c.querySelector('.dot').className = 'dot ' + (ap.enabled ? 'ok' : '');
  $('mode-text').textContent = 'autopilot: ' + (ap.enabled ? (ap.mode || 'fill-and-step') : 'off');
}

async function refreshMeta() {
  const r = await api.bundle();
  state.counts = r.counts || {};
  state.steps = r.steps || [];
  state.stepsAt = r.stepsAt || 0;
  state.bridge = r.bridge || {};
  state.presets = r.presets || state.presets;
  state.boardIds = r.boardIds || [];
  const s = await api.settings();
  state.settings = s.settings || {};
}

/* --------------------------------- dashboard ------------------------------- */

function viewDashboard() {
  const v = $('view');
  const c = state.counts || {};
  const llm = state.settings.llm || {};
  const ap = state.settings.autopilot || {};

  const cards = el('div', 'cards');
  cards.appendChild(statCard('Jobs captured', c.jobs || 0, 'from open tabs', 'good'));
  cards.appendChild(statCard('Applications', c.applications || 0, 'fill + step runs'));
  cards.appendChild(statCard('Questions remembered', c.memory || 0, 'answered once, reused'));
  cards.appendChild(statCard('Lessons learned', c.lessons || 0, 'per-site fixes', 'good'));
  cards.appendChild(statCard('Open errors', c.errors || 0, 'grouped by site', (c.errors || 0) ? 'alert' : 'good'));
  cards.appendChild(statCard('Runs', c.runs || 0, 'autopilot history'));
  v.appendChild(cards);

  /* Live run steps: the browser's own log, streamed through the bridge. This is
   * the answer to "what is it doing right now?" — before this the console only
   * showed totals after the fact. */
  const livePanel = panel('Live run — steps as they happen', 'Straight from the browser; nothing here is invented', { tight: true });
  livePanel.body.id = 'live-steps';
  renderLiveSteps(livePanel.body);
  v.appendChild(livePanel);

  /* What the extension actually collected, and where it lives. */
  const collected = panel(
    'What the extension has collected',
    'Shared with the browser — press "Push to desktop" there, or pull from here',
    { tight: true }
  );
  const rows = [
    ['CV profile', `${state.profileStats ? state.profileStats.filledBasics : 0} fields filled`, 'Used for every fill', 'profile'],
    ['Work experience', `${state.profileStats ? state.profileStats.experiences : 0} roles`, 'Used for history questions', 'profile'],
    ['Resume text', `${state.profileStats ? state.profileStats.resumeChars : 0} characters`, 'Grounds the AI answers', 'profile'],
    ['Q&A memory', `${c.memory || 0} answers`, 'Reused before asking AI', 'questions'],
    ['Captured jobs', `${c.jobs || 0} postings`, 'From the "Read all tabs" pass', 'jobs'],
    ['Lessons', `${c.lessons || 0} learned`, 'Tried before built-in selectors', 'lessons'],
    ['Errors', `${c.errors || 0} filed`, 'What keeps breaking, by site', 'errors'],
  ];
  const table = el('table');
  const tb = el('tbody');
  for (const [what, count, why, target] of rows) {
    const tr = el('tr');
    tr.appendChild(el('td', null, what));
    tr.appendChild(el('td', 'num', count));
    tr.appendChild(el('td', 'wrap', why));
    const go = el('td');
    go.appendChild(btn('Open', 'mini', () => {
      state.view = target;
      renderNav();
      render();
    }));
    tr.appendChild(go);
    tb.appendChild(tr);
  }
  table.appendChild(tb);
  collected.body.appendChild(table);
  v.appendChild(collected);

  const pair = el('div', 'grid-2');
  const models = panel('Model roles', 'Local AI over LM Studio');
  const texts = [];
  texts.push(['Text model', llm.model || 'not set', llm.model ? 'accent' : 'warn']);
  texts.push(['Vision model', llm.visionModel || 'not set', llm.visionModel ? 'accent' : 'warn']);
  texts.push(['Server', llm.endpoint || 'not set', 'info']);
  for (const [k, val, kind] of texts) {
    const row = el('div', 'row');
    row.appendChild(el('label', null, k));
    row.appendChild(tag(val, kind));
    models.body.appendChild(row);
  }
  if (!llm.visionModel) {
    models.body.appendChild(el('p', 'hint', 'No vision model — screenshots are skipped and the reason is written to Errors. Hermes cannot read images; pair it with a Qwen-VL or LLaVA model.'));
  }
  models.body.appendChild(btn('Configure models', 'mini', () => {
    state.view = 'models';
    renderNav();
    render();
  }));
  pair.appendChild(models);

  const autopilotPanel = panel('Autopilot', 'How the next application will behave');
  const apRows = [
    ['Enabled', ap.enabled ? 'yes' : 'no', ap.enabled ? 'ok' : 'warn'],
    ['Mode', ap.mode || 'fill-and-step', 'accent'],
    ['Final Submit', ap.mode === 'full' ? 'clicked automatically' : 'left to you', ap.mode === 'full' ? 'err' : 'ok'],
    ['Boards allowed', (ap.boards && ap.boards.allow && ap.boards.allow.length) ? ap.boards.allow.join(', ') : 'all', 'info'],
    ['Boards blocked', (ap.boards && ap.boards.block && ap.boards.block.length) ? ap.boards.block.join(', ') : 'none', 'info'],
  ];
  for (const [k, val, kind] of apRows) {
    const row = el('div', 'row');
    row.appendChild(el('label', null, k));
    row.appendChild(tag(val, kind));
    autopilotPanel.body.appendChild(row);
  }
  autopilotPanel.body.appendChild(el('p', 'hint', 'Autopilot runs inside the browser — the extension decides autonomously, this console records what happened.'));
  pair.appendChild(autopilotPanel);
  v.appendChild(pair);

  /* Recent activity: jobs + runs side by side. */
  const recent = el('div', 'grid-2');
  const jobsPanel = panel('Latest postings');
  const jobs = (state.jobsCache || []).slice(0, 5);
  if (!jobs.length) jobsPanel.body.appendChild(emptyState('⌗', 'No postings yet — run "Read all tabs" in the extension.'));
  for (const j of jobs) {
    const item = el('div', 'item');
    const head = el('div', 'item-head');
    head.appendChild(el('b', null, j.title || 'Untitled role'));
    head.appendChild(tag(j.board || 'generic', 'info'));
    head.appendChild(el('span', 'when', fmtTime(j.capturedAt)));
    item.appendChild(head);
    item.appendChild(el('div', 'note', [j.company, j.location].filter(Boolean).join(' · ') || host(j.url)));
    jobsPanel.body.appendChild(item);
  }
  recent.appendChild(jobsPanel);

  const runsPanel = panel('Latest runs');
  const runs = (state.runsCache || []).slice(0, 5);
  if (!runs.length) runsPanel.body.appendChild(emptyState('≡', 'No autopilot runs recorded yet.'));
  for (const r of runs) {
    const item = el('div', 'item' + (r.ok === false ? ' failed' : ''));
    const head = el('div', 'item-head');
    head.appendChild(el('b', null, r.host || host(r.url) || 'unknown site'));
    head.appendChild(tag(r.board || 'generic', 'info'));
    if (r.awaitingUser) head.appendChild(tag('stopped before Submit', 'ok'));
    head.appendChild(el('span', 'when', fmtTime(r.ts)));
    item.appendChild(head);
    item.appendChild(el('div', 'note',
      `${r.filled || 0} filled · ${r.aiAnswered || 0} AI${r.stopReason ? ' · ' + r.stopReason : ''}`));
    runsPanel.body.appendChild(item);
  }
  recent.appendChild(runsPanel);
  v.appendChild(recent);
}

/* ------------------------------- live steps ------------------------------- */

const LIVE_WINDOW_MS = 90000;

function stepClock(at) {
  const d = new Date(at || 0);
  return isNaN(d.getTime()) ? '--:--:--' : d.toTimeString().slice(0, 8);
}

function renderLiveSteps(box) {
  if (!box) return;
  const steps = state.steps || [];
  const lastAt = state.stepsAt || (steps.length ? (steps[steps.length - 1].at || 0) : 0);
  const age = lastAt ? Date.now() - lastAt : 0;
  const live = !!lastAt && age < LIVE_WINDOW_MS;

  box.textContent = '';
  const head = el('div', 'live-head');
  head.appendChild(el('span', 'live-dot' + (live ? ' on' : '')));
  head.appendChild(el('b', null, live ? 'Running now' : (steps.length ? 'Idle — last run finished' : 'Nothing yet')));
  if (lastAt) {
    head.appendChild(el('span', 'when', live
      ? `last step ${Math.max(1, Math.round(age / 1000))}s ago`
      : `last step ${fmtTime(lastAt)}`));
  }
  box.appendChild(head);

  if (!steps.length) {
    box.appendChild(el('p', 'hint', 'Start a run in the browser (⚡ Run on this tab, or Start auto-applying). Every step it takes shows up here within a couple of seconds.'));
    return;
  }

  const list = el('div', 'live-steps');
  for (const s of steps.slice(-16).reverse()) {
    const level = s.level || 'info';
    const row = el('div', 'step lvl-' + level);
    row.appendChild(el('span', 'step-time', stepClock(s.at)));
    const phase = [s.host, s.phase, s.stepIndex ? `#${s.stepIndex}` : ''].filter(Boolean).join(' · ');
    if (phase) row.appendChild(el('span', 'step-phase', phase));
    row.appendChild(el('span', 'step-msg', s.message || ''));
    list.appendChild(row);
  }
  box.appendChild(list);
}

/* Two-second refresh keeps the list and the "Xs ago" honest without a full
 * re-render (which would fight the filter box on this view). */
async function liveTick() {
  if (state.view !== 'dashboard') return;
  try {
    const r = await api.bundle();
    state.steps = r.steps || [];
    state.stepsAt = r.stepsAt || 0;
    renderLiveSteps($('live-steps'));
  } catch (_) { /* console briefly busy — next tick will catch up */ }
}

/* ------------------------------------ CV ---------------------------------- */

function viewProfile() {
  const v = $('view');
  const p = state.profile || { basics: {}, experiences: [], educations: [], resumeText: '' };
  const basics = p.basics || {};
  const stats = state.profileStats || {};

  const hero = panel(null);
  hero.classList.add('cv-hero-panel');
  const heroRow = el('div', 'cv-hero');
  heroRow.appendChild(el('div', 'avatar', initials(basics.fullName || basics.firstName)));

  const who = el('div', 'who');
  who.appendChild(el('h3', null, basics.fullName || [basics.firstName, basics.lastName].filter(Boolean).join(' ') || 'No name set'));
  who.appendChild(el('div', 'headline', basics.headline || basics.currentTitle || 'Add a headline in the field below'));
  const chips = el('div', 'chips');
  const contact = [
    ['✉', basics.email], ['☎', basics.phone],
    ['⌖', [basics.city, basics.country].filter(Boolean).join(', ')],
    ['in', basics.linkedin], ['⌂', basics.portfolio],
  ];
  for (const [ico, val] of contact) {
    if (!val) continue;
    const c = el('span', 'chip', ico + ' ' + val);
    chips.appendChild(c);
  }
  if (!chips.childElementCount) chips.appendChild(el('span', 'chip', 'No contact details yet'));
  who.appendChild(chips);
  heroRow.appendChild(who);

  const meter = el('div', 'meter');
  const set = BASICS_FIELDS.filter(([k]) => String(basics[k] || '').trim()).length;
  const pct = Math.round((set / BASICS_FIELDS.length) * 100);
  const mlbl = el('div', 'lbl');
  mlbl.appendChild(el('span', null, 'CV completeness'));
  mlbl.appendChild(el('span', null, pct + '%'));
  meter.appendChild(mlbl);
  const bar = el('div', 'bar');
  const fill = el('div', 'fill');
  fill.style.width = pct + '%';
  bar.appendChild(fill);
  meter.appendChild(bar);
  meter.appendChild(el('div', 'm', `${set} of ${BASICS_FIELDS.length} fields · ${stats.experiences || 0} roles · ${stats.educations || 0} education entries`));
  heroRow.appendChild(meter);
  hero.body.appendChild(heroRow);
  v.appendChild(hero);

  /* Editable basics — what the extension actually fills from. */
  const editPanel = panel(
    'Profile fields',
    'Saved straight into the same store the extension reads',
    {
      headButtons: [
        btn('⤓ Export CV', 'mini', async () => {
          const { json } = await api.profileExport();
          download(`jobhunter-cv-${stamp()}.json`, json);
        }),
        btn('⤒ Import CV (PDF/TXT)', 'mini', pickCvFile),
      ],
    }
  );
  const grid = el('div', 'grid-keys');
  const inputs = {};
  for (const [key, label] of BASICS_FIELDS) {
    const f = el('div', 'key-field');
    f.appendChild(el('label', null, label));
    const input = el('input');
    input.type = 'text';
    input.value = basics[key] || '';
    input.placeholder = '—';
    inputs[key] = input;
    f.appendChild(input);
    grid.appendChild(f);
  }
  editPanel.body.appendChild(grid);

  const actions = el('div', 'row');
  actions.style.marginTop = '14px';
  actions.appendChild(btn('Save profile', 'primary', async () => {
    const next = Object.assign({}, p, { basics: Object.assign({}, basics) });
    for (const [key, input] of Object.entries(inputs)) {
      const val = input.value.trim();
      if (val) next.basics[key] = val;
      else delete next.basics[key];
    }
    const r = await api.profileSave(next);
    if (r && r.ok) {
      toast('Profile saved — the extension will use it on the next fill', 'ok');
      await reloadAll();
    } else {
      toast('Could not save profile', 'err');
    }
  }));
  actions.appendChild(btn('↻ Revert changes', 'mini', () => reloadAll()));
  editPanel.body.appendChild(actions);
  v.appendChild(editPanel);

  /* Experience + education. */
  const two = el('div', 'grid-2');
  const expPanel = panel('Work experience', `${(p.experiences || []).length} roles`);
  if (!(p.experiences || []).length) expPanel.body.appendChild(emptyState('☰', 'No roles stored.'));
  const tl = el('div', 'timeline');
  for (const x of p.experiences || []) {
    const item = el('div', 'tl-item');
    const rail = el('div', 'tl-rail');
    rail.appendChild(el('div', 'tl-node'));
    rail.appendChild(el('div', 'tl-line'));
    item.appendChild(rail);
    const body = el('div', 'tl-body');
    body.appendChild(el('div', 'tl-title', [x.title, x.company].filter(Boolean).join(' · ') || 'Role'));
    body.appendChild(el('div', 'tl-meta', [[x.startDate, x.endDate || 'present'].filter(Boolean).join(' – '), x.location].filter(Boolean).join(' · ')));
    if (x.description) body.appendChild(el('div', 'tl-text', x.description));
    item.appendChild(body);
    tl.appendChild(item);
  }
  expPanel.body.appendChild(tl);
  two.appendChild(expPanel);

  const eduPanel = panel('Education', `${(p.educations || []).length} entries`);
  if (!(p.educations || []).length) eduPanel.body.appendChild(emptyState('⌂', 'No education stored.'));
  for (const e of p.educations || []) {
    const item = el('div', 'item');
    item.appendChild(el('div', 'tl-title', [e.degree, e.field].filter(Boolean).join(' in ') || 'Qualification'));
    item.appendChild(el('div', 'tl-meta', [e.school, [e.startDate, e.endDate].filter(Boolean).join(' – ')].filter(Boolean).join(' · ')));
    eduPanel.body.appendChild(item);
  }
  two.appendChild(eduPanel);
  v.appendChild(two);

  /* Resume text. */
  const resumePanel = panel(
    'Resume text',
    `${(p.resumeText || '').length} characters · used to ground AI answers`,
    {
      headButtons: [
        btn('⤓ Export CV', 'mini', async () => {
          const { json } = await api.profileExport();
          download(`jobhunter-cv-${stamp()}.json`, json);
        }),
        btn('⤒ Import PDF / TXT', 'mini', pickCvFile),
      ],
    }
  );
  const area = el('textarea');
  area.value = p.resumeText || '';
  area.rows = 14;
  area.spellcheck = false;
  resumePanel.body.appendChild(area);
  const resumeActions = el('div', 'row');
  resumeActions.style.marginTop = '10px';
  resumeActions.appendChild(btn('Save resume text', 'primary', async () => {
    const next = Object.assign({}, p, { resumeText: area.value });
    await api.profileSave(next);
    toast('Resume text saved', 'ok');
    await reloadAll();
  }));
  resumeActions.appendChild(el('span', 'hint', stats.hasResumeFile
    ? `Attached: ${(p.resumeMeta && p.resumeMeta.name) || 'resume file'} — uploaded on file inputs, text used for AI answers.`
    : 'No resume file attached — import a PDF/TXT, or paste the text here.'));
  resumePanel.body.appendChild(resumeActions);
  v.appendChild(resumePanel);
}

/* -------------------------------- questions -------------------------------- */

async function viewQuestions() {
  const v = $('view');
  const { memory } = await api.memory();
  const filtered = memory.filter((m) => matches(m.label, m.labelKey, m.value, m.source));

  const p = panel(
    `Remembered answers (${filtered.length}${filtered.length !== memory.length ? ' of ' + memory.length : ''})`,
    'Answered once on a form, reused on every later form',
    {
      headButtons: [
        btn('⤓ JSON', 'mini', () => download(`jobhunter-answers-${stamp()}.json`, JSON.stringify({ kind: 'jobhunter-memory', exportedAt: Date.now(), memory: filtered }, null, 2))),
        btn('⤓ CSV', 'mini', () => download(`jobhunter-answers-${stamp()}.csv`, toCsv(
          ['question', 'answer', 'used', 'source', 'firstSeen', 'lastUsed'],
          filtered.map((m) => [m.label || m.labelKey, m.value, m.count || 1, m.source || '', new Date(m.firstSeen || 0).toISOString(), new Date(m.lastUsed || 0).toISOString()])
        ), 'text/csv')),
        btn('Forget all', 'danger', async () => {
          await api.memoryClear();
          await reloadAll();
        }),
      ],
    }
  );

  if (!memory.length) {
    p.body.appendChild(emptyState('❓', 'Nothing remembered yet. Answers you type into application forms show up here.'));
  } else if (!filtered.length) {
    p.body.appendChild(emptyState('⌕', 'No answer matches "' + state.query + '".'));
  } else {
    const table = el('table');
    const thead = el('thead');
    const hr = el('tr');
    for (const h of ['Question', 'Answer', 'Used', 'Source', 'Last used', '']) hr.appendChild(el('th', null, h));
    thead.appendChild(hr);
    table.appendChild(thead);
    const tb = el('tbody');
    for (const m of filtered) {
      const tr = el('tr');
      tr.appendChild(el('td', 'wrap', m.label || m.labelKey));
      tr.appendChild(el('td', 'wrap', m.value));
      tr.appendChild(el('td', 'num', m.count || 1));
      const srcCell = el('td');
      srcCell.appendChild(tag(m.source || 'captured', m.source === 'ai' ? 'accent' : 'info'));
      tr.appendChild(srcCell);
      tr.appendChild(el('td', 'num', fmtTime(m.lastUsed)));
      const act = el('td');
      act.appendChild(btn('Forget', 'mini', async () => {
        await api.memoryDelete(m.id);
        await reloadAll();
      }));
      tr.appendChild(act);
      tb.appendChild(tr);
    }
    table.appendChild(tb);
    p.body.appendChild(table);
  }
  v.appendChild(p);

  /* Per-site answer lessons the learning engine keeps. */
  const { lessons } = await api.lessons();
  const siteAnswers = lessons.filter((l) => l.kind === 'answer' && matches(l.host, l.value));
  if (siteAnswers.length) {
    const ap = panel('Site-specific answers', 'Tighter than the global memory: these were accepted on one site');
    for (const l of siteAnswers) {
      const item = el('div', 'item');
      const head = el('div', 'item-head');
      head.appendChild(tag('answer', 'accent'));
      head.appendChild(el('b', null, l.host));
      head.appendChild(el('span', 'when', fmtTime(l.lastSeen)));
      item.appendChild(head);
      item.appendChild(el('div', 'note', l.name));
      item.appendChild(el('div', 'value', l.value));
      ap.body.appendChild(item);
    }
    v.appendChild(ap);
  }
}

/* ----------------------------------- jobs --------------------------------- */

async function viewJobs() {
  const v = $('view');
  const { jobs } = await api.jobs();
  const filtered = jobs.filter((j) => matches(j.title, j.company, j.location, j.board, j.url));

  const p = panel(
    `Captured postings (${filtered.length}${filtered.length !== jobs.length ? ' of ' + jobs.length : ''})`,
    'Harvested by "Read all tabs" — schema.org data when the page provides it',
    {
      headButtons: [
        btn('⤓ JSON', 'mini', () => download(`jobhunter-jobs-${stamp()}.json`, JSON.stringify({ kind: 'jobhunter-jobs', exportedAt: Date.now(), jobs: filtered }, null, 2))),
        btn('⤓ CSV', 'mini', () => download(`jobhunter-jobs-${stamp()}.csv`, toCsv(
          ['title', 'company', 'location', 'board', 'status', 'url', 'capturedAt'],
          filtered.map((j) => [j.title, j.company, j.location, j.board, j.status, j.url, new Date(j.capturedAt || 0).toISOString()])
        ), 'text/csv')),
        btn('Clear', 'danger', async () => {
          await api.jobsClear();
          await reloadAll();
        }),
      ],
    }
  );

  if (!jobs.length) {
    p.body.appendChild(emptyState('⌗', 'No postings captured yet. Open job tabs, then press "Read all tabs" in the extension popup.'));
  } else if (!filtered.length) {
    p.body.appendChild(emptyState('⌕', 'No posting matches "' + state.query + '".'));
  } else {
    const table = el('table');
    const thead = el('thead');
    const hr = el('tr');
    for (const h of ['Role', 'Company', 'Location', 'Board', 'Status', 'Captured', '']) hr.appendChild(el('th', null, h));
    thead.appendChild(hr);
    table.appendChild(thead);
    const tb = el('tbody');
    for (const j of filtered) {
      const tr = el('tr');
      const title = el('td', 'wrap');
      title.appendChild(link(j.url, j.title || j.url));
      tr.appendChild(title);
      tr.appendChild(el('td', 'wrap', j.company || '—'));
      tr.appendChild(el('td', 'wrap', j.location || '—'));
      const boardCell = el('td');
      boardCell.appendChild(tag(j.board || 'generic', 'info'));
      tr.appendChild(boardCell);
      const sel = el('select');
      for (const s of STATUSES) {
        const o = el('option', null, s);
        o.value = s;
        if (j.status === s) o.selected = true;
        sel.appendChild(o);
      }
      sel.addEventListener('change', async () => {
        await api.jobUpdate(j.id, { status: sel.value });
        toast('Status saved', 'ok');
      });
      const st = el('td');
      st.appendChild(sel);
      tr.appendChild(st);
      tr.appendChild(el('td', 'num', fmtTime(j.capturedAt)));
      const act = el('td');
      act.appendChild(btn('Delete', 'mini', async () => {
        await api.jobDelete(j.id);
        await reloadAll();
      }));
      tr.appendChild(act);
      tb.appendChild(tr);
    }
    table.appendChild(tb);
    p.body.appendChild(table);
  }
  v.appendChild(p);
}

/* ------------------------------- browser tabs ------------------------------ */

/*
 * What the browser actually has open, asked through the bridge's read-only
 * query channel. Two questions, both answered by the extension without touching
 * a page: which tabs exist (and which the run gate would accept), and what
 * fields one tab has.
 */
function probeVerdict(row) {
  if (row.sensitive) return ['never filled', 'bad'];
  if (row.disabled) return ['disabled on the page', 'bad'];
  if (row.readOnly && !row.picker && !row.date) return ['read-only', 'bad'];
  if (!row.engineValue) return ['no value in your CV', 'warn'];
  if (row.optionCount && !row.options.length) return ['no options loaded yet', 'warn'];
  if (row.lazy) return ['options load on open', 'warn'];
  return ['would fill: ' + row.engineValue, 'ok'];
}

function renderProbe(box, result) {
  box.textContent = '';
  if (!result) return;
  if (result.ok === false) {
    box.appendChild(emptyState('⚠', result.error || 'the page did not answer'));
    return;
  }
  const rows = Array.isArray(result.rows) ? result.rows : [];
  if (!rows.length) {
    box.appendChild(emptyState('∅', 'This page has no fields the engine recognises — it is not an application form.'));
    return;
  }
  const head = el('div', 'row');
  head.appendChild(el('strong', null, `${rows.length} field${rows.length === 1 ? '' : 's'} on this page`));
  head.appendChild(el('div', 'grow'));
  if (result.profileLoaded === false) head.appendChild(tag('no CV loaded', 'warn'));
  box.appendChild(head);

  const table = el('table');
  const thead = el('thead');
  const hr = el('tr');
  for (const h of ['Field', 'Control', 'On the page now', 'Options', 'Verdict']) hr.appendChild(el('th', null, h));
  thead.appendChild(hr);
  table.appendChild(thead);
  const tb = el('tbody');
  for (const r of rows) {
    const tr = el('tr');
    tr.appendChild(el('td', 'wrap', r.label || '(no label)'));
    const control = el('td');
    control.appendChild(tag(r.date ? 'date' : r.picker ? 'picker' : (r.kind || r.type || 'input'), 'info'));
    if (r.tag && r.tag !== 'INPUT') control.appendChild(tag(r.tag.toLowerCase(), 'info'));
    tr.appendChild(control);
    tr.appendChild(el('td', 'wrap', r.value ? String(r.value).slice(0, 60) : '—'));
    tr.appendChild(el('td', 'wrap', r.optionCount
      ? `${r.optionCount}: ${r.options.slice(0, 5).join(' · ')}${r.optionCount > 5 ? ' …' : ''}`
      : '—'));
    const verdict = probeVerdict(r);
    const vcell = el('td', 'wrap');
    vcell.appendChild(tag(verdict[0], verdict[1]));
    tr.appendChild(vcell);
    tb.appendChild(tr);
  }
  table.appendChild(tb);
  box.appendChild(table);
}

async function viewTabs() {
  const v = $('view');
  const p = panel(
    'Open in the browser',
    'Read through the extension — nothing on these pages is changed by looking',
    {
      headButtons: [
        btn('↻ Read open tabs', 'primary', async () => {
          await loadTabs(p);
        }),
      ],
    }
  );
  const listBody = el('div');
  const probeBody = el('div');
  probeBody.style.marginTop = '14px';
  p.body.appendChild(listBody);
  p.body.appendChild(probeBody);
  p.listBody = listBody;
  p.probeBody = probeBody;
  v.appendChild(p);

  if (state.bridge && state.bridge.running === false) {
    listBody.appendChild(emptyState('⚠', 'The desktop bridge is not running, so the console cannot ask the browser anything: ' + (state.bridge.error || 'start the app from start.bat and keep it open.')));
    return;
  }
  await loadTabs(p);
}

async function loadTabs(p) {
  const body = p.listBody;
  const probeBody = p.probeBody;
  probeBody.textContent = '';
  body.textContent = '';
  body.appendChild(el('p', 'hint', 'Asking the extension…'));

  const res = await api.query('tabs.list', {});
  body.textContent = '';
  if (!res || res.ok === false) {
    body.appendChild(emptyState('⚠', (res && res.error) || 'the browser did not answer'));
    return;
  }
  const tabs = Array.isArray(res.tabs) ? res.tabs : (res.result && res.result.tabs) || [];
  if (!tabs.length) {
    body.appendChild(emptyState('▤', 'The browser has no readable tabs open (or the extension is not loaded there).'));
    return;
  }

  const jobTabs = tabs.filter((t) => t.jobPage).length;
  const head = el('div', 'row');
  head.appendChild(el('strong', null, `${tabs.length} tab${tabs.length === 1 ? '' : 's'}`));
  head.appendChild(tag(`${jobTabs} the run would accept`, jobTabs ? 'ok' : 'warn'));
  head.appendChild(el('div', 'grow'));
  head.appendChild(el('span', 'hint', 'Press “Test fields” to see every field the engine finds on that page'));
  body.appendChild(head);

  const table = el('table');
  const thead = el('thead');
  const hr = el('tr');
  for (const h of ['Page', 'Address', 'Run would…', '']) hr.appendChild(el('th', null, h));
  thead.appendChild(hr);
  table.appendChild(thead);
  const tb = el('tbody');
  for (const t of tabs) {
    const tr = el('tr');
    const page = el('td', 'wrap');
    page.appendChild(link(t.url, t.title || t.host || t.url));
    page.appendChild(el('div', 'hint', t.host || ''));
    tr.appendChild(page);

    const addr = el('td', 'wrap');
    addr.appendChild(tag(t.kind || (t.scriptable ? 'page' : 'not readable'), t.jobPage ? 'ok' : 'info'));
    tr.appendChild(addr);

    const runCell = el('td', 'wrap');
    if (t.jobPage) runCell.appendChild(tag('run here', 'ok'));
    else runCell.appendChild(tag(t.reason ? 'refuse' : 'no run', 'warn'));
    if (!t.jobPage && t.reason) runCell.appendChild(el('div', 'hint', t.reason));
    tr.appendChild(runCell);

    const act = el('td');
    act.appendChild(btn('Test fields', 'mini', async () => {
      probeBody.textContent = '';
      probeBody.appendChild(el('p', 'hint', 'Reading the fields on “' + (t.title || t.host) + '”…'));
      const probe = await api.query('fields.probe', { tabId: t.tabId });
      probeBody.textContent = '';
      const box = el('section', 'panel');
      const h = el('div', 'panel-head');
      h.appendChild(el('h3', null, 'Fields: ' + (t.title || t.host)));
      box.appendChild(h);
      const inner = el('div', 'panel-body');
      box.appendChild(inner);
      probeBody.appendChild(box);
      renderProbe(inner, probe && probe.ok === false ? probe : (probe.result || probe));
    }));
    tr.appendChild(act);
    tb.appendChild(tr);
  }
  table.appendChild(tb);
  body.appendChild(table);
}

/* ------------------------------- applications ------------------------------ */

async function viewApplications() {
  const v = $('view');
  const { tracker } = await api.tracker();
  const filtered = tracker.filter((t) => matches(t.title, t.company, t.host, t.notes, t.status));

  const p = panel(
    `Applications (${filtered.length}${filtered.length !== tracker.length ? ' of ' + tracker.length : ''})`,
    'One row per autopilot run that touched a form',
    {
      headButtons: [
        btn('⤓ JSON', 'mini', () => download(`jobhunter-applications-${stamp()}.json`, JSON.stringify({ kind: 'jobhunter-applications', exportedAt: Date.now(), tracker: filtered }, null, 2))),
        btn('⤓ CSV', 'mini', () => download(`jobhunter-applications-${stamp()}.csv`, toCsv(
          ['title', 'company', 'host', 'status', 'filled', 'aiAnswered', 'notes', 'url', 'savedAt'],
          filtered.map((t) => [t.title, t.company, t.host, t.status, t.filled, t.aiAnswered, t.notes, t.url, new Date(t.savedAt || 0).toISOString()])
        ), 'text/csv')),
        btn('Clear', 'danger', async () => {
          await api.trackerClear();
          await reloadAll();
        }),
      ],
    }
  );

  if (!tracker.length) {
    p.body.appendChild(emptyState('⇄', 'No applications yet. The first autopilot run on a form adds an entry.'));
  } else if (!filtered.length) {
    p.body.appendChild(emptyState('⌕', 'No application matches "' + state.query + '".'));
  } else {
    const table = el('table');
    const thead = el('thead');
    const hr = el('tr');
    for (const h of ['Role', 'Company', 'Filled', 'AI', 'Status', 'Notes', 'Updated', '']) hr.appendChild(el('th', null, h));
    thead.appendChild(hr);
    table.appendChild(thead);
    const tb = el('tbody');
    for (const t of filtered) {
      const tr = el('tr');
      const title = el('td', 'wrap');
      title.appendChild(link(t.url, t.title || t.url));
      tr.appendChild(title);
      tr.appendChild(el('td', 'wrap', t.company || t.host || '—'));
      tr.appendChild(el('td', 'num', t.filled || 0));
      tr.appendChild(el('td', 'num', t.aiAnswered || 0));
      const sel = el('select');
      for (const s of STATUSES) {
        const o = el('option', null, s);
        o.value = s;
        if (t.status === s) o.selected = true;
        sel.appendChild(o);
      }
      sel.addEventListener('change', async () => {
        await api.trackerUpdate(t.id, { status: sel.value });
        toast('Status saved', 'ok');
      });
      const st = el('td');
      st.appendChild(sel);
      tr.appendChild(st);
      const notes = el('td');
      const ta = el('textarea');
      ta.rows = 2;
      ta.style.minHeight = '52px';
      ta.style.width = '190px';
      ta.value = t.notes || '';
      ta.placeholder = 'notes…';
      ta.addEventListener('blur', async () => {
        if (ta.value === (t.notes || '')) return;
        await api.trackerUpdate(t.id, { notes: ta.value });
        toast('Note saved', 'ok');
      });
      notes.appendChild(ta);
      tr.appendChild(notes);
      tr.appendChild(el('td', 'num', fmtTime(t.updatedAt)));
      const act = el('td');
      act.appendChild(btn('Delete', 'mini', async () => {
        await api.trackerDelete(t.id);
        await reloadAll();
      }));
      tr.appendChild(act);
      tb.appendChild(tr);
    }
    table.appendChild(tb);
    p.body.appendChild(table);
  }
  v.appendChild(p);
}

/* --------------------------------- lessons -------------------------------- */

async function viewLessons() {
  const v = $('view');
  const { lessons, summary } = await api.lessons();
  const filtered = lessons.filter((l) => matches(l.host, l.name, l.value, l.kind, l.explanation));

  const p = panel(
    `Learned lessons (${filtered.length}${filtered.length !== lessons.length ? ' of ' + lessons.length : ''})`,
    summary.total
      ? `${summary.heuristic} from real outcomes · ${summary.llm} from AI reflection · avg confidence ${summary.avgConfidence.toFixed(2)}`
      : 'Learned selectors are tried before the built-in ones on the site where they were learned',
    {
      headButtons: [
        btn('⤓ JSON', 'mini', () => download(`jobhunter-lessons-${stamp()}.json`, JSON.stringify({ kind: 'jobhunter-lessons', exportedAt: Date.now(), lessons: filtered }, null, 2))),
        btn('Forget all', 'danger', async () => {
          await api.lessonsClear();
          await reloadAll();
        }),
      ],
    }
  );

  if (!lessons.length) {
    p.body.appendChild(emptyState('✦', 'Nothing learned yet. Lessons appear when an autopilot run fails to make progress.'));
  } else if (!filtered.length) {
    p.body.appendChild(emptyState('⌕', 'No lesson matches "' + state.query + '".'));
  } else {
    /* Group by site so "what does JobHunter know about this site" is one glance. */
    const byHost = new Map();
    for (const l of filtered) {
      if (!byHost.has(l.host)) byHost.set(l.host, []);
      byHost.get(l.host).push(l);
    }
    for (const [h, list] of byHost) {
      const group = el('div', 'item');
      const head = el('div', 'item-head');
      head.appendChild(el('b', null, h));
      head.appendChild(tag(list.length + ' lesson' + (list.length === 1 ? '' : 's'), 'accent'));
      head.appendChild(el('span', 'when', fmtTime(Math.max(...list.map((l) => l.lastSeen || 0)))));
      group.appendChild(head);

      for (const l of list) {
        const sub = el('div', 'item');
        sub.style.marginTop = '9px';
        const sh = el('div', 'item-head');
        sh.appendChild(tag(l.kind, l.source === 'llm' ? 'warn' : 'info'));
        sh.appendChild(el('span', null, l.name));
        sh.appendChild(el('span', 'when', `${l.successes || 0}✓ ${l.failures || 0}✗`));
        sub.appendChild(sh);
        sub.appendChild(el('div', 'value', l.value));
        if (l.explanation) sub.appendChild(el('div', 'note', l.explanation));
        const meta = el('div', 'meta');
        meta.appendChild(confidenceBar(l.confidence || 0));
        meta.appendChild(document.createTextNode(`  ·  ${l.source}` + (l.rejectedValues && l.rejectedValues.length ? `  ·  rejected: ${l.rejectedValues.join(', ')}` : '')));
        sub.appendChild(meta);
        const acts = el('div', 'item-actions');
        acts.appendChild(btn('Forget', 'mini', async () => {
          await api.lessonDelete(l.id);
          await reloadAll();
        }));
        acts.appendChild(btn('Ask AI to improve', 'mini', async () => {
          status('Asking the local model…');
          const r = await api.reflect({ host: l.host, stage: 'step', message: `existing lesson ${l.kind}:${l.name} = ${l.value}` });
          status(r.ok ? `${r.lessons.length} more lesson(s)` : '✗ ' + r.error, r.ok ? '' : 'err');
          await reloadAll();
        }));
        sub.appendChild(acts);
        group.appendChild(sub);
      }
      p.body.appendChild(group);
    }
  }
  v.appendChild(p);
}

/* ---------------------------------- errors -------------------------------- */

async function viewErrors() {
  const v = $('view');
  const { errors } = await api.errors();
  const filtered = errors.filter((e) => matches(e.host, e.stage, e.message, e.detail));
  const open = errors.filter((e) => !e.resolved).length;

  const p = panel(
    `Errors (${open} open · ${errors.length} total)`,
    'Grouped by site + stage; ×N shows how often the same problem came back',
    {
      headButtons: [
        btn('⤓ JSON', 'mini', () => download(`jobhunter-errors-${stamp()}.json`, JSON.stringify({ kind: 'jobhunter-errors', exportedAt: Date.now(), errors: filtered }, null, 2))),
        btn('Clear all', 'danger', async () => {
          await api.errorsClear();
          await reloadAll();
        }),
      ],
    }
  );

  if (!errors.length) {
    p.body.appendChild(emptyState('✓', 'No errors recorded.'));
  } else if (!filtered.length) {
    p.body.appendChild(emptyState('⌕', 'No error matches "' + state.query + '".'));
  } else {
    for (const e of filtered) {
      const item = el('div', 'item' + (e.resolved ? ' resolved' : '') + (e.level === 'error' && !e.resolved ? ' failed' : ''));
      const head = el('div', 'item-head');
      head.appendChild(tag(e.stage, e.resolved ? 'ok' : 'err'));
      head.appendChild(el('b', null, e.host || '(no host)'));
      head.appendChild(tag(e.count + '×', 'warn'));
      if (e.resolved) head.appendChild(tag('resolved', 'ok'));
      head.appendChild(el('span', 'when', fmtTime(e.lastSeen)));
      item.appendChild(head);
      item.appendChild(el('div', 'note', e.message));
      if (e.detail) {
        const det = el('details');
        det.appendChild(el('summary', null, 'details'));
        det.appendChild(el('pre', null, e.detail));
        item.appendChild(det);
      }
      const acts = el('div', 'item-actions');
      acts.appendChild(btn('Ask AI for a fix', 'mini', async () => {
        status('Asking the local model…');
        const r = await api.reflect({ host: e.host, stage: e.stage, message: e.message, url: e.url });
        status(r.ok ? `${(r.lessons || []).length} lesson(s) — ${r.diagnosis || ''}` : '✗ ' + r.error, r.ok ? '' : 'err');
        await reloadAll();
      }));
      if (!e.resolved) {
        acts.appendChild(btn('Mark resolved', 'mini', async () => {
          await api.errorResolve(e.host, e.stage);
          await reloadAll();
        }));
      }
      item.appendChild(acts);
      p.body.appendChild(item);
    }
  }
  v.appendChild(p);
}

/* ----------------------------------- runs --------------------------------- */

async function viewRuns() {
  const v = $('view');
  const { runs } = await api.runs();
  const filtered = runs.filter((r) => matches(r.host, r.url, r.board, r.mode, r.stopReason));

  const p = panel(
    `Autopilot runs (${filtered.length}${filtered.length !== runs.length ? ' of ' + runs.length : ''})`,
    'Which board, which mode, how many fields, and exactly where it stopped',
    {
      headButtons: [
        btn('⤓ JSON', 'mini', () => download(`jobhunter-runs-${stamp()}.json`, JSON.stringify({ kind: 'jobhunter-runs', exportedAt: Date.now(), runs: filtered }, null, 2))),
        btn('Clear history', 'danger', async () => {
          await api.runsClear();
          await reloadAll();
        }),
      ],
    }
  );

  if (!runs.length) {
    p.body.appendChild(emptyState('≡', 'No runs recorded yet.'));
  } else if (!filtered.length) {
    p.body.appendChild(emptyState('⌕', 'No run matches "' + state.query + '".'));
  } else {
    for (const r of filtered) {
      const item = el('div', 'item' + (r.ok === false ? ' failed' : ''));
      const head = el('div', 'item-head');
      head.appendChild(el('b', null, r.host || host(r.url) || 'unknown'));
      head.appendChild(tag(r.board || 'generic', 'info'));
      head.appendChild(tag(r.mode || 'fill-and-step', 'accent'));
      if (r.awaitingUser) head.appendChild(tag('stopped before Submit', 'ok'));
      if (r.ok === false) head.appendChild(tag('failed', 'err'));
      head.appendChild(el('span', 'when', fmtTime(r.ts)));
      item.appendChild(head);
      item.appendChild(el('div', 'note',
        `${r.filled || 0} filled · ${r.aiAnswered || 0} AI answers · step ${r.phase || '—'}${r.stopReason ? ' · ' + r.stopReason : ''}`));
      if (r.steps && r.steps.length) {
        const det = el('details');
        det.appendChild(el('summary', null, `${r.steps.length} log line(s)`));
        det.appendChild(el('pre', null, r.steps.join('\n')));
        item.appendChild(det);
      }
      p.body.appendChild(item);
    }
  }
  v.appendChild(p);
}

/* ---------------------------------- models -------------------------------- */

function presetRow(pr, role) {
  const row = el('div', 'preset' + (pr.recommended ? ' recommended' : ''));
  const main = el('div', 'preset-main');
  main.appendChild(el('div', 'preset-label', pr.label + (pr.recommended ? '  ★ recommended' : '')));
  main.appendChild(el('div', 'preset-sub', `${pr.family} · ${pr.params} · ${pr.lmStudioId}`));
  main.appendChild(el('div', 'preset-note', pr.notes || ''));
  row.appendChild(main);
  row.appendChild(btn('Use', 'mini', async () => {
    const llm = Object.assign({}, state.settings.llm);
    if (role === 'vision') llm.visionModel = pr.lmStudioId;
    else { llm.model = pr.lmStudioId; llm.preset = pr.id; }
    const r = await api.saveSettings({ llm });
    state.settings = r.settings;
    toast(`${role === 'vision' ? 'Vision' : 'Text'} model → ${pr.lmStudioId}`, 'ok');
    render();
  }));
  return row;
}

function viewModels() {
  const v = $('view');
  const llm = state.settings.llm || {};

  const conn = panel('Local model server', 'LM Studio, Ollama or any OpenAI-compatible endpoint');
  const prow = el('div', 'row');
  prow.appendChild(el('label', null, 'Provider'));
  const provider = el('select');
  for (const p of ['openai', 'ollama']) {
    const o = el('option', null, p);
    o.value = p;
    if ((llm.provider || 'openai') === p) o.selected = true;
    provider.appendChild(o);
  }
  prow.appendChild(provider);
  prow.appendChild(el('label', null, 'Endpoint'));
  const endpoint = el('input', 'grow');
  endpoint.type = 'text';
  endpoint.value = llm.endpoint || 'http://127.0.0.1:1234/v1';
  prow.appendChild(endpoint);
  conn.body.appendChild(prow);

  const hrow = el('div', 'row');
  hrow.appendChild(el('label', null, 'API key'));
  const key = el('input', 'grow');
  key.type = 'text';
  key.placeholder = 'only if your server needs one';
  key.value = llm.apiKey || '';
  hrow.appendChild(key);
  conn.body.appendChild(hrow);

  const mrow = el('div', 'row');
  mrow.appendChild(el('label', null, 'Text model'));
  const textModel = el('input', 'grow');
  textModel.type = 'text';
  textModel.value = llm.model || '';
  textModel.placeholder = 'nousresearch/hermes-3-llama-3.1-8b';
  mrow.appendChild(textModel);
  conn.body.appendChild(mrow);

  const vrow = el('div', 'row');
  vrow.appendChild(el('label', null, 'Vision model'));
  const visionModel = el('input', 'grow');
  visionModel.type = 'text';
  visionModel.value = llm.visionModel || '';
  visionModel.placeholder = 'qwen/qwen2.5-vl-7b-instruct';
  vrow.appendChild(visionModel);
  conn.body.appendChild(vrow);

  const brow = el('div', 'row');
  brow.appendChild(btn('Save', 'primary', async () => {
    const r = await api.saveSettings({
      llm: Object.assign({}, state.settings.llm, {
        provider: provider.value,
        endpoint: endpoint.value.trim(),
        apiKey: key.value.trim(),
        model: textModel.value.trim(),
        visionModel: visionModel.value.trim(),
      }),
    });
    state.settings = r.settings;
    toast('Model settings saved', 'ok');
    render();
  }));
  brow.appendChild(btn('Test connection', 'mini', async () => {
    status('Connecting…');
    const r = await api.testLlm({ provider: provider.value, endpoint: endpoint.value.trim(), apiKey: key.value.trim() });
    if (!r.ok) {
      status('✗ ' + r.error, 'err');
      return;
    }
    state.localModels = r.models || [];
    const vision = state.localModels.filter((m) => m.vision).length;
    status(`${state.localModels.length} models · ${vision} vision-capable`, '');
    render();
  }));
  if (!llm.visionModel) {
    brow.appendChild(el('span', 'hint', 'Hermes cannot read screenshots — pick a vision model to enable the screenshot pass.'));
  }
  conn.body.appendChild(brow);
  v.appendChild(conn);

  if (state.localModels.length) {
    const found = panel(`Models on the server (${state.localModels.length})`);
    for (const m of state.localModels) {
      const row = el('div', 'preset');
      const main = el('div', 'preset-main');
      main.appendChild(el('div', 'preset-label', m.name || m.id));
      main.appendChild(el('div', 'preset-sub', [
        m.vision ? 'vision-capable' : 'text-only',
        m.preset ? 'known preset: ' + m.preset : '',
        m.context_length ? Math.round(m.context_length / 1024) + 'k context' : '',
      ].filter(Boolean).join(' · ')));
      row.appendChild(main);
      row.appendChild(btn('Use as text', 'mini', async () => {
        const r = await api.saveSettings({ llm: Object.assign({}, state.settings.llm, { model: m.id }) });
        state.settings = r.settings;
        toast('Text model saved', 'ok');
        render();
      }));
      if (m.vision) {
        row.appendChild(btn('Use as vision', 'mini', async () => {
          const r = await api.saveSettings({ llm: Object.assign({}, state.settings.llm, { visionModel: m.id }) });
          state.settings = r.settings;
          toast('Vision model saved', 'ok');
          render();
        }));
      }
      found.body.appendChild(row);
    }
    v.appendChild(found);
  }

  const two = el('div', 'grid-2');
  const textPresets = panel('Hermes text presets', 'Questions, cover letters and failure reflection');
  for (const pr of state.presets.text || []) textPresets.body.appendChild(presetRow(pr, 'text'));
  two.appendChild(textPresets);

  const visionPresets = panel('Vision presets', 'Reads screenshots of forms the DOM pass could not solve');
  for (const pr of state.presets.vision || []) visionPresets.body.appendChild(presetRow(pr, 'vision'));
  two.appendChild(visionPresets);
  v.appendChild(two);
}

/* ----------------------------------- data --------------------------------- */

async function viewData() {
  const v = $('view');
  const b = state.bridge || {};

  /* CV on its own — the most portable thing to move around. */
  const cv = panel(
    'My CV',
    'Profile, work history and resume text in one file',
    {
      headButtons: [
        btn('⤓ Export CV', 'mini', async () => {
          const { json } = await api.profileExport();
          download(`jobhunter-cv-${stamp()}.json`, json);
        }),
        btn('⤒ Import CV (PDF/TXT)', 'mini', pickCvFile),
      ],
    }
  );
  cv.body.appendChild(el('p', 'hint', 'JSON merges field by field; a PDF/TXT is parsed for resume text and contact details, filling only fields that are empty. A CV file missing a section never blanks the section you already have.'));
  v.appendChild(cv);

  /* Everything, for a full backup or a move to another machine. */
  const backup = panel(
    'Full backup',
    'CV + answers + jobs + applications + lessons + errors + settings',
    {
      headButtons: [
        btn('⤓ Export everything', 'primary', async () => {
          const { json } = await api.exportBundle();
          download(`jobhunter-backup-${stamp()}.json`, json);
        }),
        btn('⤒ Import a backup', 'mini', () => {
          const input = document.createElement('input');
          input.type = 'file';
          input.accept = '.json,application/json';
          input.addEventListener('change', async () => {
            try {
              const r = await api.importBundle(JSON.parse(await input.files[0].text()));
              toast(`Imported: ${(r.imported || []).join(', ') || 'nothing recognized'}`, 'ok');
              await reloadAll();
            } catch (e) {
              toast('Import failed: ' + e.message, 'err');
            }
          });
          input.click();
        }),
      ],
    }
  );
  const perDataset = el('div', 'row');
  perDataset.appendChild(btn('⤓ Questions', 'mini', async () => {
    const { memory } = await api.memory();
    download(`jobhunter-answers-${stamp()}.json`, JSON.stringify({ kind: 'jobhunter-memory', exportedAt: Date.now(), memory }, null, 2));
  }));
  perDataset.appendChild(btn('⤓ Jobs', 'mini', async () => {
    const { jobs } = await api.jobs();
    download(`jobhunter-jobs-${stamp()}.json`, JSON.stringify({ kind: 'jobhunter-jobs', exportedAt: Date.now(), jobs }, null, 2));
  }));
  perDataset.appendChild(btn('⤓ Applications', 'mini', async () => {
    const { tracker } = await api.tracker();
    download(`jobhunter-applications-${stamp()}.json`, JSON.stringify({ kind: 'jobhunter-applications', exportedAt: Date.now(), tracker }, null, 2));
  }));
  perDataset.appendChild(btn('⤓ Lessons', 'mini', async () => {
    const { lessons } = await api.lessons();
    download(`jobhunter-lessons-${stamp()}.json`, JSON.stringify({ kind: 'jobhunter-lessons', exportedAt: Date.now(), lessons }, null, 2));
  }));
  backup.body.appendChild(perDataset);
  v.appendChild(backup);

  /* Bridge. */
  const sync = panel('Sync with the browser extension', b.running ? `Listening on ${b.url} (loopback only)` : 'Bridge not running');
  sync.body.appendChild(el('p', 'hint', b.running
    ? 'In the extension: Settings → Data & Sync → "Push to desktop" sends the browser\'s data here; "Pull from desktop" loads this console\'s data into the browser. Nothing leaves your machine and nothing on your network can reach the port.'
    : (b.error || 'Start the console and the bridge comes up with it. The extension keeps working standalone — only syncing needs it.')));
  const srow = el('div', 'row');
  srow.appendChild(btn('↻ Re-check bridge', 'mini', async () => {
    state.bridge = await api.bridgeInfo();
    renderChips();
    render();
  }));
  srow.appendChild(el('span', 'mono', `expected endpoint: http://127.0.0.1:8787`));
  sync.body.appendChild(srow);
  v.appendChild(sync);

  /* Boards + danger zone. */
  const two = el('div', 'grid-2');
  const boards = panel('Boards the autopilot knows', state.boardIds.length + ' adapters');
  boards.body.appendChild(el('p', 'mono', state.boardIds.join(' · ')));
  boards.body.appendChild(el('p', 'hint', 'Any other site falls back to the generic adapter, which matches Apply / Next / Submit by selector and by visible text.'));
  two.appendChild(boards);

  const danger = panel('Reset', 'Irreversible for data stored in this console');
  danger.body.appendChild(el('p', 'hint', 'The browser extension keeps its own copy until you sync or clear it there.'));
  danger.body.appendChild(btn('Delete all local data', 'danger', async () => {
    await api.wipe();
    toast('Local data deleted', 'ok');
    await reloadAll();
  }));
  two.appendChild(danger);
  v.appendChild(two);
}

/* ---------------------------------- router -------------------------------- */

async function render() {
  const [title, sub] = TITLES[state.view] || ['JobHunter', ''];
  $('view-title').textContent = title;
  $('view-sub').textContent = sub;
  const v = $('view');
  v.textContent = '';
  try {
    if (state.view === 'dashboard') viewDashboard();
    else if (state.view === 'profile') viewProfile();
    else if (state.view === 'questions') await viewQuestions();
    else if (state.view === 'tabs') await viewTabs();
    else if (state.view === 'jobs') await viewJobs();
    else if (state.view === 'applications') await viewApplications();
    else if (state.view === 'lessons') await viewLessons();
    else if (state.view === 'errors') await viewErrors();
    else if (state.view === 'runs') await viewRuns();
    else if (state.view === 'models') viewModels();
    else if (state.view === 'data') await viewData();
  } catch (e) {
    v.appendChild(emptyState('⚠', 'Could not render this view: ' + (e && e.message ? e.message : e)));
  }
}

async function reloadAll() {
  await refreshMeta();
  const prof = await api.profile();
  state.profile = prof.profile;
  state.profileStats = prof.stats;
  if (!state.jobsCache) {
    state.jobsCache = (await api.jobs()).jobs || [];
    state.runsCache = (await api.runs()).runs || [];
  }
  renderNav();
  renderChips();
  await render();
}

/* ---------------------------------- wiring -------------------------------- */

$('search').addEventListener('input', (e) => {
  state.query = e.target.value.trim();
  render();
});

$('btn-screen-fill').addEventListener('click', () => api.openScreenFill());
$('btn-quick-export').addEventListener('click', async () => {
  const { json } = await api.exportBundle();
  download(`jobhunter-backup-${stamp()}.json`, json);
});

api.onStoreChanged(() => {
  state.jobsCache = null;
  state.runsCache = null;
  toast('Data updated from the extension', 'ok');
  reloadAll().catch(() => {});
});

/* ------------------------- start auto-applying ---------------------------- */
/*
 * The console cannot drive a browser, so this queues the run on the bridge and
 * the extension's service worker picks it up. The chip always says which of the
 * two is happening — queued, running, or what came back — because a button that
 * silently waits for a minute looks broken.
 */
/*
 * Draw the last run tab by tab.
 *
 * The chip is a summary; "9 failed" on its own is the least useful thing a run
 * can say. Every row here is a tab the browser actually looked at, with the
 * reason it produced — a blocked site, an already-applied posting, a results
 * page that belongs to the search flow, or a page the extension could not read.
 */
function renderRunReport(result) {
  const box = $('auto-report');
  if (!box) return;
  if (!result) {
    /* No run yet (or the button was just pressed): nothing to explain. */
    box.textContent = '';
    box.hidden = true;
    return;
  }
  const r = result.result || {};
  const rows = [];

  const push = (kind, className, title, why) => rows.push({ kind, className, title, why });

  if (result.ok === false) {
    push('error', 'bad', (r.error || 'the browser could not run it'), detailOf(result));
  } else {
    const search = r.search || {};
    if ((search.tabs || []).length) {
      const read = search.tabs.map((t) => `${t.cards} posting(s)`).join(' + ');
      push('search', 'good', `${read} read from your results page`,
        `${(search.matched || []).length} match your CV · ${(search.skipped || []).length} skipped`);
    }
    for (const e of search.errors || []) {
      push('results', 'bad', e.url || 'results page', e.error || 'could not be read');
    }
    for (const m of (search.matched || []).slice(0, 6)) {
      push('match', 'good', m.title || m.url,
        `${m.company ? m.company + ' · ' : ''}${m.score || 0}/100 · ${m.easyApply ? 'Easy Apply' : 'external apply'}${m.reason ? ' · ' + m.reason : ''}`);
    }
    for (const o of (r.openedTabs || []).filter((x) => !x.ok).slice(0, 4)) {
      push('open', 'bad', o.title || o.url || 'saved job page', 'could not open — ' + (o.error || 'unknown error'));
    }
    const results = r.results || [];
    for (const t of results) {
      const title = t.title || t.host || t.url || `tab ${t.tabId}`;
      if (t.ok === false) {
        push('failed', 'bad', title, t.reason || t.error || 'no reason recorded');
      } else if (t.awaitingUser) {
        push('stopped', 'skip', title, `filled ${t.filled || 0}, waiting for your Submit`);
      } else {
        push('ran', 'good', title,
          `${t.filled || 0} filled · ${t.aiAnswered || 0} AI answer(s)${t.stopReason ? ' · ' + t.stopReason : ''}`);
      }
    }
    for (const s of (r.skipped || []).slice(0, 8)) {
      push('skipped', 'skip', s.title || s.host || s.url || `tab ${s.tabId}`, s.reason || 'unknown reason');
    }
    if (r.reason) push('nothing', 'bad', 'Nothing ran', r.reason);
  }

  box.textContent = '';
  if (!rows.length) {
    box.hidden = true;
    return;
  }
  box.hidden = false;

  /* `build` is the extension version that produced this report. An old browser
   * build answers without it (and with the old all-tabs rows), so seeing the
   * version here is how "did my reload take?" gets answered. */
  const build = String((result && result.result && result.result.build) || '');
  const head = document.createElement('h4');
  head.textContent = (result && result.at
    ? `Last run · ${new Date(result.at).toLocaleTimeString()}`
    : 'Last run') + (build ? ` · extension v${build}` : ' · extension build unknown (reload the extension)');
  box.appendChild(head);

  const shown = rows.slice(0, 18);
  for (const row of shown) {
    const line = document.createElement('div');
    line.className = 'run-line ' + row.className;
    const kind = document.createElement('span');
    kind.className = 'run-kind';
    kind.textContent = row.kind;
    const body = document.createElement('span');
    const title = document.createElement('span');
    title.className = 'run-title';
    title.textContent = row.title;
    const why = document.createElement('span');
    why.className = 'run-why';
    why.textContent = row.why ? ' — ' + row.why : '';
    body.appendChild(title);
    body.appendChild(why);
    line.appendChild(kind);
    line.appendChild(body);
    box.appendChild(line);
  }
  if (rows.length > shown.length) {
    const more = document.createElement('div');
    more.className = 'run-line skip';
    more.textContent = `… and ${rows.length - shown.length} more (full list in Runs and Errors)`;
    box.appendChild(more);
  }
}

function detailOf(result) {
  if (!result) return '';
  if (result.at) return `queued at ${new Date(result.at).toLocaleTimeString()}`;
  return '';
}

function renderCommand(state) {
  const chip = $('auto-status');
  const btn = $('btn-auto-apply');
  if (!chip || !btn) return;
  const pending = state && state.pending;
  const result = state && state.result;

  if (pending && !result) {
    chip.hidden = false;
    chip.textContent = '⟳ waiting for the browser…';
    btn.disabled = true;
    btn.textContent = '⚡ Starting…';
    renderRunReport(null);
    return;
  }

  btn.disabled = false;
  btn.textContent = '⚡ Start auto-applying';
  if (!result) {
    chip.hidden = true;
    chip.textContent = '';
    renderRunReport(null);
    return;
  }

  const r = result.result || {};
  chip.hidden = false;
  if (result.ok) {
    const opened = (r.openedTabs || []).filter((o) => o.ok).length;
    const bits = [`ran ${r.ran || 0} tab(s)`];
    /* Name which page the run worked from: the user's own open search, or one it
     * opened at page 1 from Settings. "opened N saved page(s)" was the old
     * flow's wording and described a run that no longer exists. */
    if (r.searchTab) {
      bits.push(r.searchTab.created
        ? 'opened your search (page 1)'
        : r.searchTab.adopted
          ? 'used your open search'
          : 'reused your search page');
    }
    if (opened) bits.push(`${opened} posting(s), one at a time`);
    if (r.awaitingUser) bits.push(`${r.awaitingUser} waiting for your Submit`);
    if (r.failed) bits.push(`${r.failed} failed`);
    if (r.jobsSaved) bits.push(`${r.jobsSaved} job page(s) saved`);
    chip.textContent = '✅ ' + bits.join(' · ');
  } else {
    chip.textContent = '⚠ ' + (r.error || 'the browser could not run it');
  }
  renderRunReport(result);
}

async function refreshCommand() {
  try {
    renderCommand(await api.commandStatus());
  } catch (_) {
    /* the bridge is not the reason the console exists — never fatal */
  }
}

$('btn-auto-apply').addEventListener('click', async () => {
  try {
    const res = await api.startAutoApply({});
    renderCommand(res && res.state);
    toast('Queued — the browser picks it up on its next check (within a minute).', 'ok');
  } catch (e) {
    toast('Could not queue the run: ' + (e && e.message ? e.message : e), 'err');
  }
});

api.onCommand(renderCommand);
/* A push is the normal path; this poll only covers a missed event. */
setInterval(refreshCommand, 5000);
setInterval(liveTick, 2000);
refreshCommand();

reloadAll().catch((e) => {
  status('✗ ' + (e && e.message ? e.message : e), 'err');
});

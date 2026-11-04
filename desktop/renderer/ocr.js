/*
 * JobHunter Desktop — renderer.
 * Captures the screen, OCRs it with tesseract.js, groups words into label
 * lines, classifies them via the main process, and lets the user fill each
 * field (click + paste) or answer questions with the local AI.
 */
'use strict';

/*
 * The preload exposes `bridge` through contextBridge, which installs it as a
 * NON-CONFIGURABLE global. A top-level `const bridge = window.bridge` is then a
 * SyntaxError ("Identifier 'bridge' has already been declared") — which killed
 * this whole file, so the Screen Fill window rendered but nothing it defines
 * ever ran. Keep the alias distinct from the exposed global.
 */
const desktopBridge = window.bridge;

let rows = [];
let scale = { x: 1, y: 1 };
let busy = false;

/* --------------------------------- capture -------------------------------- */

async function captureCanvas() {
  const sources = await desktopBridge.getSources();
  const src =
    sources.find((s) => /entire|screen|primary|display 1/i.test(s.name)) || sources[0];
  if (!src) throw new Error('No screen found to capture');
  const stream = await navigator.mediaDevices.getUserMedia({
    audio: false,
    video: {
      mandatory: {
        chromeMediaSource: 'desktop',
        chromeMediaSourceId: src.id,
        maxWidth: 2560,
        maxHeight: 1600,
      },
    },
  });
  const video = document.createElement('video');
  video.srcObject = stream;
  await video.play();
  const canvas = document.createElement('canvas');
  canvas.width = video.videoWidth || 1920;
  canvas.height = video.videoHeight || 1080;
  canvas.getContext('2d').drawImage(video, 0, 0);
  stream.getTracks().forEach((t) => t.stop());
  return canvas;
}

function groupLines(words) {
  const lines = [];
  const sorted = [...words].sort((a, b) => a.y - b.y || a.x - b.x);
  for (const w of sorted) {
    const t = String(w.text || '').trim();
    if (!t || /^\W+$/.test(t)) continue;
    const last = lines[lines.length - 1];
    const yCenter = w.y + w.h / 2;
    const lastCenter = last ? last.y + last.h / 2 : 0;
    if (last && Math.abs(yCenter - lastCenter) < Math.max(16, w.h * 0.75)) {
      last.text += ' ' + t;
      const x1 = Math.max(last.x + last.w, w.x + w.w);
      const y1 = Math.max(last.y + last.h, w.y + w.h);
      last.x = Math.min(last.x, w.x);
      last.y = Math.min(last.y, w.y);
      last.w = x1 - last.x;
      last.h = y1 - last.y;
    } else {
      lines.push({ text: t, x: w.x, y: w.y, w: w.w, h: w.h });
    }
  }
  return lines;
}

async function scan() {
  if (busy) return;
  busy = true;
  setBusyUI(true);
  try {
    const canvas = await captureCanvas();
    const screenSize = await desktopBridge.getScreen();
    scale = { x: screenSize.width / canvas.width, y: screenSize.height / canvas.height };

    setStatus('OCR reading screen…', '');
    const result = await Tesseract.recognize(canvas, 'eng', {
      logger: (m) => {
        if (m.status === 'recognizing text') {
          setStatus('OCR: ' + Math.round((m.progress || 0) * 100) + '%', '');
        }
      },
    });

    const words = result.data.words.map((w) => ({
      text: w.text,
      x: w.bbox.x0,
      y: w.bbox.y0,
      w: w.bbox.x1 - w.bbox.x0,
      h: w.bbox.y1 - w.bbox.y0,
    }));
    const lines = groupLines(words);
    // Ignore tiny lines and obvious noise
    const meaningful = lines.filter((l) => l.text.length >= 2 && l.text.length <= 200);
    rows = await desktopBridge.classifyBatch(meaningful);
    render();
    setStatus(`Found ${rows.length} label${rows.length === 1 ? '' : 's'}. Confirm each row.`, 'ok');
  } catch (err) {
    setStatus('Scan failed: ' + (err && err.message ? err.message : err), 'err');
  } finally {
    busy = false;
    setBusyUI(false);
  }
}

/* -------------------------------- render -------------------------------- */

const KIND_LABELS = {
  profile: 'CV',
  memory: 'Mem',
  question: 'Q',
  resume: 'Resume',
  consent: 'Agree',
  unknown: '?',
};
const KIND_CLASSES = { profile: 'cv', memory: 'mem', question: 'q', consent: 'cv', unknown: 'unk', resume: 'unk' };

function escapeHtml(s) {
  return String(s).replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
}

function render() {
  const tbody = document.getElementById('rows');
  tbody.innerHTML = '';
  const table = document.getElementById('results');
  const placeholder = document.getElementById('results-placeholder');
  table.hidden = rows.length === 0;
  placeholder.hidden = rows.length > 0;

  for (const row of rows) {
    const tr = document.createElement('tr');

    const badgeTd = document.createElement('td');
    const badge = document.createElement('span');
    badge.className = 'badge ' + (KIND_CLASSES[row.kind] || 'unk');
    badge.textContent = KIND_LABELS[row.kind] || '?';
    badgeTd.appendChild(badge);

    const labelTd = document.createElement('td');
    labelTd.textContent = row.text;

    const valueTd = document.createElement('td');
    if (row.value) {
      valueTd.textContent = row.fileUpload
        ? row.value.slice(0, 160) + (row.value.length > 160 ? '…' : '')
        : row.value;
      if (row.fileUpload) valueTd.title = 'CV text on file — press Copy, then attach the PDF in the app';
    } else if (row.kind === 'question') {
      valueTd.textContent = '— ask AI —';
      valueTd.style.color = '#9ca3af';
    } else {
      valueTd.textContent = '—';
      valueTd.style.color = '#9ca3af';
    }

    const actTd = document.createElement('td');
    const acts = document.createElement('div');
    acts.className = 'row-actions';

    if (row.value && row.kind !== 'question' && !row.fileUpload) {
      const fill = document.createElement('button');
      fill.className = 'mini fill';
      fill.textContent = 'Fill';
      fill.addEventListener('click', () => doFill(row, row.value));
      acts.appendChild(fill);
    }
    if (row.kind === 'question' || (!row.value && /[?]/.test(row.text))) {
      const ai = document.createElement('button');
      ai.className = 'mini ai';
      ai.textContent = '✨ AI';
      ai.addEventListener('click', () => doAi(row));
      acts.appendChild(ai);
    }
    const copy = document.createElement('button');
    copy.className = 'mini';
    copy.textContent = 'Copy';
    copy.addEventListener('click', async () => {
      await navigator.clipboard.writeText(row.value || row.text);
      setStatus('Copied to clipboard — paste into the field', 'ok');
    });
    acts.appendChild(copy);

    actTd.appendChild(acts);
    tr.append(badgeTd, labelTd, valueTd, actTd);
    tbody.appendChild(tr);
  }
}

/* -------------------------------- actions -------------------------------- */

async function doFill(row, value) {
  if (busy) return;
  if (!row.value) return;
  const x = (row.x + row.w + 30) * scale.x; // just right of the label text
  const y = (row.y + row.h / 2) * scale.y;
  setStatus('Filling…', '');
  const res = await desktopBridge.fillField(x, y, value, row.text);
  if (res && res.copiedOnly) {
    setStatus('Copied — click the field and paste (auto-click needs Windows)', 'ok');
  } else if (res && res.ok) {
    setStatus('Filled ✓ (value also memorized)', 'ok');
  } else {
    setStatus('Fill failed: ' + (res && res.error ? res.error : 'unknown'), 'err');
  }
}

async function doAi(row) {
  if (busy) return;
  busy = true;
  setBusyUI(true);
  try {
    setStatus('Asking local AI…', '');
    const r = await desktopBridge.llmComplete(row.text);
    if (!r.ok) {
      setStatus('AI error: ' + r.error, 'err');
      return;
    }
    if (/^needs_input/i.test(String(r.content || '').trim())) {
      setStatus('AI: needs your input — check the question', 'err');
      return;
    }
    row.value = r.content;
    row.kind = 'memory';
    render();
    setStatus('AI answered ✓ — review and press Fill if it looks good', 'ok');
  } finally {
    busy = false;
    setBusyUI(false);
  }
}

function setBusyUI(on) {
  document.getElementById('btn-capture').disabled = on;
}

function setStatus(text, cls) {
  const el = document.getElementById('ocr-status');
  el.textContent = text;
  el.className = 'status ' + cls;
}

/* -------------------------------- settings -------------------------------- */

async function loadSettings() {
  const data = await desktopBridge.getData();
  const llm = (data.settings && data.settings.llm) || {};
  document.getElementById('llm-provider').value = llm.provider || 'openai';
  document.getElementById('llm-endpoint').value = llm.endpoint || 'http://127.0.0.1:1234/v1';
  document.getElementById('llm-model').value = llm.model || 'local-model';
  document.getElementById('llm-apikey').value = llm.apiKey || '';
  document.getElementById('hide-window').checked = data.settings ? data.settings.hideWindow !== false : true;
  const hasProfile = data.profile && Object.keys(data.profile.basics || {}).length > 0;
  document.getElementById('data-note').textContent = hasProfile
    ? `Profile loaded (${Object.keys(data.profile.basics).length} fields, ${data.memory.length} remembered answers).`
    : 'No profile imported yet. Export from the extension (Data tab) and import here.';

  // Mirror the extension's provider hints: OpenRouter needs a key and uses model slugs.
  const providerEl = document.getElementById('llm-provider');
  if (providerEl) {
    // (The desktop renderer keeps its own provider select in sync via the change
    // listener below; this is mostly a no-op on load but keeps the branch reachable.)
  }
}

async function saveSettings() {
  const data = await desktopBridge.getData();
  const settings = (data.settings || {});
  settings.llm = {
    provider: document.getElementById('llm-provider').value,
    endpoint: document.getElementById('llm-endpoint').value.trim(),
    model: document.getElementById('llm-model').value.trim() || 'local-model',
    apiKey: document.getElementById('llm-apikey').value.trim(),
    temperature: 0.4,
    maxTokens: 600,
    enabled: true,
  };
  settings.hideWindow = document.getElementById('hide-window').checked;
  await desktopBridge.saveSettings(settings);
}

document.getElementById('btn-test').addEventListener('click', async () => {
  await saveSettings();
  const llm = {
    provider: document.getElementById('llm-provider').value,
    endpoint: document.getElementById('llm-endpoint').value.trim(),
    apiKey: document.getElementById('llm-apikey').value.trim(),
  };
  const status = document.getElementById('llm-status');
  status.textContent = 'Testing…';
  status.className = 'status';
  const r = await desktopBridge.testLlm(llm);
  if (!r.ok) {
    status.textContent = '✗ ' + r.error;
    status.className = 'status err';
  } else {
    status.textContent = '✓ Connected' + (r.models && r.models.length ? ' — ' + r.models.join(', ') : '');
    status.className = 'status ok';
  }
});

// Keep the API-key field visible for any remote server (OpenRouter / LM Studio on a
// networked host), but hide it for the typical local-only LM Studio install if you
// prefer that UX. For OpenRouter specifically the key is required.
function syncApiKeyRowVisibility() {
  const provider = document.getElementById('llm-provider').value;
  const row = document.getElementById('llm-apikey');
  if (!row) return;
  // simplest consistent rule: show the key field for remote/unknown providers
  if (provider === 'ollama') {
    row.type = 'password';
    row.placeholder = 'only if required';
  } else {
    row.type = 'password';
    row.placeholder = provider === 'openrouter'
      ? 'OpenRouter key (sk-or-v1-...)'
      : 'API key (required for remote hosts)';
  }
}

const providerEl = document.getElementById('llm-provider');
if (providerEl) {
  providerEl.addEventListener('change', () => {
    syncApiKeyRowVisibility();
    saveSettings();
  });
}
syncApiKeyRowVisibility();

document.getElementById('btn-import').addEventListener('click', () => document.getElementById('import-file').click());
document.getElementById('import-file').addEventListener('change', async (e) => {
  const file = e.target.files[0];
  if (!file) return;
  try {
    const data = JSON.parse(await file.text());
    if (!data || typeof data !== 'object') throw new Error('bad file');
    const res = await desktopBridge.importData({
      profile: data.profile,
      memory: Array.isArray(data.memory) ? data.memory : [],
      settings: data.settings,
    });
    if (res.ok) {
      setStatus('Imported ✓', 'ok');
      loadSettings();
    }
  } catch (err) {
    setStatus('Import failed: ' + err.message, 'err');
  }
  e.target.value = '';
});

['llm-provider', 'llm-endpoint', 'llm-model', 'llm-apikey', 'hide-window'].forEach((id) => {
  document.getElementById(id).addEventListener('change', saveSettings);
});

document.getElementById('btn-capture').addEventListener('click', scan);

loadSettings();
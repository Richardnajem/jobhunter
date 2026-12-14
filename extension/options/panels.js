/*
 * Settings panels added by the JobHunter merge: Models, Autopilot, Learning
 * and Errors.
 *
 * Kept in its own file (loaded after options.js) so the original CV / memory /
 * tracker code stays untouched — and wrapped in an IIFE because options.js
 * declares its helpers at global scope.
 */
(function () {
  'use strict';

  const St = globalThis.StorageLib;
  const M = globalThis.ModelLib;
  const JB = globalThis.JobBoards;
  const Match = globalThis.MatchingLib;
  const L = globalThis.LearningLib;
  const api = globalThis.extApi;

  const $ = (id) => document.getElementById(id);

  let settings = null;
  let localModels = [];

  async function currentSettings() {
    if (!settings) settings = await St.getSettings();
    return settings;
  }

  function status(id, text, kind) {
    const el = $(id);
    if (!el) return;
    el.textContent = text || '';
    el.className = 'status ' + (kind || '');
  }

  function el(tag, className, text) {
    const n = document.createElement(tag);
    if (className) n.className = className;
    if (text != null) n.textContent = text;
    return n;
  }

  function fmtTime(ts) {
    if (!ts) return '';
    try {
      return new Date(ts).toLocaleString();
    } catch (_) {
      return '';
    }
  }

  /* ============================== MODELS ============================== */

  function renderPresetList(container, presets, role) {
    container.textContent = '';
    for (const p of presets) {
      const row = el('div', 'preset' + (p.recommended ? ' recommended' : ''));
      const main = el('div', 'preset-main');
      main.appendChild(el('div', 'preset-label', p.label + (p.recommended ? ' ★' : '')));
      main.appendChild(el('div', 'preset-sub', M.describe(p)));
      main.appendChild(el('div', 'preset-note', p.notes || ''));
      row.appendChild(main);

      const use = el('button', 'mini-btn', 'Use');
      use.type = 'button';
      use.addEventListener('click', async () => {
        const s = await currentSettings();
        s.llm = M.applyPresetToLLM(s.llm, p.id);
        await St.setSettings(s);
        settings = s;
        renderModels();
        status('mdl-status', `${role === 'vision' ? 'Vision' : 'Text'} model set to ${p.lmStudioId}`, 'ok');
      });
      row.appendChild(use);
      container.appendChild(row);
    }
  }

  function renderModels() {
    const llm = (settings && settings.llm) || {};
    $('mdl-text').value = llm.model || '';
    $('mdl-vision').value = llm.visionModel || '';
    $('mdl-autovision').checked = llm.autoVisionFallback !== false;

    renderPresetList($('mdl-text-presets'), M.textPresets(), 'text');
    renderPresetList($('mdl-vision-presets'), M.visionPresets(), 'vision');

    // Warn early rather than at the moment a screenshot is needed.
    const resolved = M.resolveVisionModel(llm);
    const warn = $('mdl-vision-warn');
    if (!llm.visionModel) {
      warn.hidden = false;
      warn.textContent = `⚠ ${resolved.reason}`;
    } else if (!M.visionCapable(llm.visionModel)) {
      warn.hidden = false;
      warn.textContent = `⚠ "${llm.visionModel}" does not look image-capable — vision calls will probably fail.`;
    } else {
      warn.hidden = true;
    }
    if (llm.model && M.isHermes(llm.model)) {
      const t = el('span');
      // Hermes is text-only; say so where the user picks it.
      $('mdl-text').title = 'Hermes models are text-only — pair them with a vision model below.';
      void t;
    }
  }

  function renderFoundModels() {
    const box = $('mdl-found');
    const list = $('mdl-found-list');
    list.textContent = '';
    if (!localModels.length) {
      box.hidden = true;
      return;
    }
    box.hidden = false;
    for (const m of localModels) {
      const row = el('div', 'preset');
      const main = el('div', 'preset-main');
      main.appendChild(el('div', 'preset-label', m.name || m.id));
      const bits = [];
      if (m.vision) bits.push('vision-capable');
      if (m.preset) bits.push(`matches preset ${m.preset}`);
      if (m.context_length) bits.push(`${Math.round(m.context_length / 1024)}k ctx`);
      main.appendChild(el('div', 'preset-sub', bits.join(' · ')));
      row.appendChild(main);

      const asText = el('button', 'mini-btn', 'Use as text');
      asText.addEventListener('click', async () => {
        const s = await currentSettings();
        s.llm.model = m.id;
        await St.setSettings(s);
        settings = s;
        renderModels();
        status('mdl-status', `Text model set to ${m.id}`, 'ok');
      });
      row.appendChild(asText);

      if (m.vision) {
        const asVision = el('button', 'mini-btn', 'Use as vision');
        asVision.addEventListener('click', async () => {
          const s = await currentSettings();
          s.llm.visionModel = m.id;
          await St.setSettings(s);
          settings = s;
          renderModels();
          status('mdl-status', `Vision model set to ${m.id}`, 'ok');
        });
        row.appendChild(asVision);
      }
      list.appendChild(row);
    }
  }

  function wireModels() {
    $('mdl-save').addEventListener('click', async () => {
      const s = await currentSettings();
      s.llm.model = $('mdl-text').value.trim();
      s.llm.visionModel = $('mdl-vision').value.trim();
      s.llm.autoVisionFallback = $('mdl-autovision').checked;
      if (!s.llm.model) {
        status('mdl-status', '✗ A text model id is required.', 'err');
        return;
      }
      await St.setSettings(s);
      settings = s;
      renderModels();
      status('mdl-status', '✓ Model roles saved', 'ok');
    });

    $('mdl-test').addEventListener('click', async () => {
      const s = await currentSettings();
      status('mdl-status', 'Connecting…');
      try {
        const r = await api.runtime.sendMessage({ type: 'llm.test', payload: { settings: s.llm } });
        if (!r || !r.ok) {
          status('mdl-status', '✗ ' + ((r && r.error) || 'connection failed'), 'err');
          return;
        }
        localModels = r.models || [];
        const visionCount = localModels.filter((m) => m.vision).length;
        status('mdl-status', `✓ Connected — ${localModels.length} model(s), ${visionCount} vision-capable`, 'ok');
        renderFoundModels();
      } catch (e) {
        status('mdl-status', '✗ ' + (e && e.message ? e.message : e), 'err');
      }
    });
  }

  /* ============================= AUTOPILOT ============================= */

  function renderAutopilot() {
    const ap = (settings && settings.autopilot) || {};
    const boards = ap.boards || {};
    $('ap-enabled').checked = !!ap.enabled;
    $('ap-mode-sel').value = ap.mode || 'fill-and-step';
    $('ap-confirm').checked = ap.confirmBeforeSubmit !== false;
    $('ap-answer').checked = ap.answerQuestions !== false;
    $('ap-vision').checked = ap.visionFallback !== false;
    $('ap-sensitive').checked = ap.skipSensitive !== false;
    $('ap-humanize').checked = ap.humanize !== false;
    $('ap-dmin').value = ap.delayMinMs == null ? 700 : ap.delayMinMs;
    $('ap-dmax').value = ap.delayMaxMs == null ? 2200 : ap.delayMaxMs;
    $('ap-maxsteps').value = ap.maxSteps == null ? 12 : ap.maxSteps;
    $('ap-maxtabs').value = ap.maxTabsPerRun == null ? 10 : ap.maxTabsPerRun;
    $('ap-scantabs').checked = ap.scanAllTabs !== false;
    $('ap-allow').value = (boards.allow || []).join(', ');
    $('ap-block').value = (boards.block || []).join(', ');
    $('ap-board-ids').textContent = JB.BOARDS.map((b) => b.id).join(', ');

    /* CV-matched job search (a results page → a queue of applications). */
    const search = ap.search || {};
    $('ap-search-enabled').checked = search.enabled !== false;
    $('ap-search-submit').checked = search.autoSubmit !== false;
    $('ap-search-min').value = search.minScore == null ? 50 : search.minScore;
    $('ap-search-max').value = search.maxJobsPerRun == null ? 8 : search.maxJobsPerRun;
    $('ap-search-extra').value = (search.extraKeywords || []).join(', ');
    $('ap-search-families').value = (search.families || []).join(', ');
    $('ap-search-family-ids').textContent = Match ? Match.describeFamilies() : '';

    /* The one results page a run opens (lib/searchurl.js). */
    $('ap-search-page').checked = search.openSearchPage !== false;
    $('ap-search-keywords').value = search.keywords == null ? '' : search.keywords;
    $('ap-search-location').value = search.location == null ? '' : search.location;
    $('ap-search-geoid').value = search.geoId == null ? '' : search.geoId;
    $('ap-search-posted').value = postedSelectValue(search.postedWithin);
    $('ap-search-exp').value = (search.experience || []).join(',');
    $('ap-search-easy').checked = search.easyApply !== false;
    $('ap-search-under10').checked = search.under10Applicants !== false;
    $('ap-search-network').checked = search.inNetwork !== false;
    $('ap-search-newest').checked = search.newestFirst !== false;
    $('ap-search-industries').value = (search.industries || []).join(',');
    $('ap-search-params').value = search.extraParams || '';
    renderSearchUrlPreview();
  }

  function parseList(value) {
    return String(value || '')
      .split(',')
      .map((s) => s.trim().toLowerCase())
      .filter(Boolean);
  }

  /* A stored alias ("24h") must still select the right option ("day"). */
  function postedSelectValue(value) {
    const win = SearchUrl ? SearchUrl.postedWindow(value) : '';
    if (win === 'r3600') return 'hour';
    if (win === 'r86400') return 'day';
    if (win === 'r604800') return 'week';
    if (win === 'r2592000') return 'month';
    return 'any';
  }

  /*
   * The Matched-job-search block, read straight off the form. Used by Save and
   * by the URL preview, so what the preview shows is exactly what gets stored.
   */
  function searchFromForm(base) {
    return Object.assign({}, base || {}, {
      enabled: $('ap-search-enabled').checked,
      autoSubmit: $('ap-search-submit').checked,
      minScore: Math.max(0, Math.min(100, Number($('ap-search-min').value) || 0)),
      maxJobsPerRun: Math.max(0, Math.min(50, Number($('ap-search-max').value) || 0)),
      extraKeywords: parseList($('ap-search-extra').value),
      families: parseList($('ap-search-families').value),
      openSearchPage: $('ap-search-page').checked,
      keywords: $('ap-search-keywords').value.trim(),
      location: $('ap-search-location').value.trim(),
      geoId: $('ap-search-geoid').value.trim(),
      postedWithin: $('ap-search-posted').value,
      experience: SearchUrl ? SearchUrl.ids($('ap-search-exp').value, 1, 6) : [],
      easyApply: $('ap-search-easy').checked,
      under10Applicants: $('ap-search-under10').checked,
      inNetwork: $('ap-search-network').checked,
      newestFirst: $('ap-search-newest').checked,
      industries: SearchUrl ? SearchUrl.ids($('ap-search-industries').value, 1, 999999) : [],
      extraParams: $('ap-search-params').value.trim(),
    });
  }

  /* Show the page-1 URL a run would open, as the fields are edited. */
  function renderSearchUrlPreview() {
    const el = $('ap-search-url');
    if (!el || !SearchUrl) return;
    el.textContent = SearchUrl.build(searchFromForm());
  }

  /*
   * Spell out what happened to every tab. "Ran on 0 tab(s)" with no reason is
   * the single most confusing outcome, so failures and skips are always listed
   * with the reason the queue recorded.
   */
  function reportRun(r) {
    const bits = [`Ran on ${r.ran} tab(s)`];
    if (r.autoEnabled) bits.push('autopilot switched on for this run');
    if (r.awaitingUser) bits.push(`${r.awaitingUser} waiting for your Submit`);
    if (r.failed) bits.push(`${r.failed} failed`);
    if ((r.skipped || []).length) bits.push(`${r.skipped.length} skipped`);
    if (!r.ran) {
      /* "Ran on 0 tab(s)" alone tells the user nothing; the worker sends the
       * reason, so show it and mark it as a failure rather than a tidy zero. */
      status('ap-status', `✗ Nothing ran — ${r.reason || 'no reason recorded'}`, 'err');
    } else {
      status('ap-status', `✓ ${bits.join(' · ')}`, r.failed ? 'err' : 'ok');
    }

    const box = $('ap-run-detail');
    if (!box) return;
    box.textContent = '';
    const add = (label, rows) => {
      if (!rows.length) return;
      box.appendChild(el('div', 'run-group-title', label));
      for (const row of rows) box.appendChild(row);
    };

    const failed = (r.results || []).filter((x) => x.ok === false).map((x) => {
      const row = el('div', 'run-row failed');
      row.appendChild(el('div', 'run-head', `${x.title || x.host || x.url || 'tab'} — could not run`));
      row.appendChild(el('div', 'run-summary', x.reason || x.error || 'no reason recorded'));
      return row;
    });
    const skipped = (r.skipped || []).map((x) => {
      const row = el('div', 'run-row');
      row.appendChild(el('div', 'run-head', x.title || x.host || x.url || `tab ${x.tabId}`));
      row.appendChild(el('div', 'run-summary', 'skipped: ' + (x.reason || 'unknown reason')));
      return row;
    });
    const ran = (r.results || []).filter((x) => x.ok !== false).map((x) => {
      const row = el('div', 'run-row');
      row.appendChild(el('div', 'run-head', x.title || x.host || x.url || 'tab'));
      row.appendChild(el('div', 'run-summary',
        `${x.filled || 0} filled · ${x.aiAnswered || 0} AI${x.awaitingUser ? ' · stopped before Submit' : ''}${x.stopReason ? ' · ' + x.stopReason : ''}`));
      return row;
    });
    add('Could not run', failed);
    add('Skipped', skipped);
    add('Ran', ran);
  }

  async function renderRuns() {
    const runs = await St.getTabRuns();
    const box = $('ap-runs');
    box.textContent = '';
    if (!runs.length) {
      box.appendChild(el('p', 'empty-note', 'No autopilot runs yet.'));
      return;
    }
    for (const r of runs.slice(0, 25)) {
      const row = el('div', 'run-row' + (r.ok === false ? ' failed' : ''));
      const head = el('div', 'run-head');
      head.appendChild(el('b', null, r.host || r.url || 'unknown site'));
      head.appendChild(el('span', 'run-meta', `${r.board || ''} · ${r.mode || ''} · ${fmtTime(r.ts)}`));
      row.appendChild(head);
      row.appendChild(el('div', 'run-summary',
        `${r.filled || 0} filled · ${r.aiAnswered || 0} AI${r.awaitingUser ? ' · stopped before Submit' : ''}${r.stopReason ? ' · ' + r.stopReason : ''}`));
      if (r.steps && r.steps.length) {
        const det = el('details');
        det.appendChild(el('summary', null, `${r.steps.length} log line(s)`));
        det.appendChild(el('pre', 'run-steps', r.steps.join('\n')));
        row.appendChild(det);
      }
      box.appendChild(row);
    }
  }

  function wireAutopilot() {
    $('ap-save').addEventListener('click', async () => {
      const s = await currentSettings();
      s.autopilot = Object.assign({}, s.autopilot, {
        enabled: $('ap-enabled').checked,
        mode: $('ap-mode-sel').value,
        confirmBeforeSubmit: $('ap-confirm').checked,
        answerQuestions: $('ap-answer').checked,
        visionFallback: $('ap-vision').checked,
        skipSensitive: $('ap-sensitive').checked,
        humanize: $('ap-humanize').checked,
        delayMinMs: Number($('ap-dmin').value) || 0,
        delayMaxMs: Number($('ap-dmax').value) || 0,
        maxSteps: Number($('ap-maxsteps').value) || 12,
        maxTabsPerRun: Number($('ap-maxtabs').value) || 10,
        scanAllTabs: $('ap-scantabs').checked,
        boards: {
          allow: parseList($('ap-allow').value),
          block: parseList($('ap-block').value),
        },
        /* Keep the exclude list and any unknown keys the user already had. */
        search: searchFromForm((s.autopilot || {}).search),
      });
      if (s.autopilot.delayMaxMs < s.autopilot.delayMinMs) s.autopilot.delayMaxMs = s.autopilot.delayMinMs;
      await St.setSettings(s);
      settings = s;
      status('ap-status', '✓ Autopilot settings saved', 'ok');
    });

    /* Live preview of the page the run opens, so a mistyped filter is visible
     * before a run spends an application on it. */
    const previewIds = [
      'ap-search-page', 'ap-search-keywords', 'ap-search-location', 'ap-search-geoid',
      'ap-search-posted', 'ap-search-exp', 'ap-search-easy', 'ap-search-under10',
      'ap-search-network', 'ap-search-newest', 'ap-search-industries', 'ap-search-params',
    ];
    for (const id of previewIds) {
      const input = $(id);
      if (!input) continue;
      input.addEventListener('input', renderSearchUrlPreview);
      input.addEventListener('change', renderSearchUrlPreview);
    }

    $('ap-scan').addEventListener('click', async () => {
      status('ap-status', 'Reading every open tab…');
      const r = await api.runtime.sendMessage({ type: 'tabs.scan-all' });
      if (!r || !r.ok) {
        status('ap-status', '✗ ' + ((r && r.error) || 'scan failed'), 'err');
        return;
      }
      const jobTabs = (r.tabs || []).filter((t) => t.jobPage).length;
      status('ap-status', `✓ ${(r.tabs || []).length} tab(s) read · ${jobTabs} job page(s) · ${r.jobsSaved || 0} saved`, 'ok');
    });

    $('ap-run').addEventListener('click', async () => {
      status('ap-status', 'Running on job tabs — one at a time…');
      // userInitiated: an explicit click is the opt-in, so the queue turns
      // autopilot on for this run instead of refusing every tab.
      const r = await api.runtime.sendMessage({
        type: 'autopilot.run-all',
        payload: { mode: $('ap-mode-sel').value, userInitiated: true },
      });
      if (!r || !r.ok) {
        status('ap-status', '✗ ' + ((r && r.error) || 'run failed'), 'err');
      } else {
        reportRun(r);
      }
      renderRuns();
    });

    $('ap-stop').addEventListener('click', async () => {
      const r = await api.runtime.sendMessage({ type: 'autopilot.stop-all' });
      status('ap-status', `Stopped ${(r && r.stopped) || 0} tab(s).`, 'ok');
    });
  }

  /* ============================= LEARNING ============================= */

  async function renderLearning() {
    const ln = (settings && settings.learning) || {};
    $('ln-enabled').checked = ln.enabled !== false;
    $('ln-apply').checked = ln.applyLessons !== false;
    $('ln-reflect').checked = ln.reflectWithLLM !== false;
    $('ln-minconf').value = ln.minConfidence == null ? 0.5 : ln.minConfidence;

    const lessons = await St.getLessons();
    const summary = L.summarize(lessons);
    $('ln-summary').textContent = summary.total
      ? `${summary.total} lesson(s) · ${summary.heuristic} from outcomes, ${summary.llm} from AI reflection · avg confidence ${summary.avgConfidence.toFixed(2)}`
      : 'Nothing learned yet — run autopilot on a form and lessons will appear here.';

    const box = $('ln-list');
    box.textContent = '';
    for (const lesson of lessons) {
      const row = el('div', 'lesson-row');
      const main = el('div', 'lesson-main');
      const title = el('div', 'lesson-title');
      title.appendChild(el('span', 'lesson-kind', lesson.kind));
      title.appendChild(el('span', 'lesson-host', lesson.host));
      title.appendChild(el('span', 'lesson-name', lesson.name));
      main.appendChild(title);
      main.appendChild(el('div', 'lesson-value', lesson.value));
      if (lesson.explanation) main.appendChild(el('div', 'lesson-note', lesson.explanation));
      const meta = el('div', 'lesson-meta',
        `confidence ${(lesson.confidence || 0).toFixed(2)} · ${lesson.successes || 0}✓ ${lesson.failures || 0}✗ · ${lesson.source} · ${fmtTime(lesson.lastSeen)}`);
      main.appendChild(meta);
      row.appendChild(main);

      const del = el('button', 'mini-btn', 'Forget');
      del.addEventListener('click', async () => {
        await St.deleteLesson(lesson.id);
        await renderLearning();
        status('ln-status', 'Lesson removed', 'ok');
      });
      row.appendChild(del);
      box.appendChild(row);
    }
  }

  function wireLearning() {
    $('ln-save').addEventListener('click', async () => {
      const s = await currentSettings();
      s.learning = Object.assign({}, s.learning, {
        enabled: $('ln-enabled').checked,
        applyLessons: $('ln-apply').checked,
        reflectWithLLM: $('ln-reflect').checked,
        minConfidence: Number($('ln-minconf').value),
      });
      await St.setSettings(s);
      settings = s;
      status('ln-status', '✓ Learning settings saved', 'ok');
    });
    $('ln-refresh').addEventListener('click', () => renderLearning());
    $('ln-clear').addEventListener('click', async () => {
      await St.clearLessons();
      await renderLearning();
      status('ln-status', 'All lessons forgotten', 'ok');
    });
  }

  /* ============================== ERRORS ============================== */

  async function renderErrors() {
    const errors = await St.getErrors();
    $('err-count').textContent = String(errors.filter((e) => !e.resolved).length);
    const box = $('err-list');
    box.textContent = '';
    if (!errors.length) {
      box.appendChild(el('p', 'empty-note', 'No errors recorded. 🎉'));
      return;
    }
    for (const e of errors) {
      const row = el('div', 'error-row' + (e.resolved ? ' resolved' : '') + ' ' + (e.level || 'error'));
      const main = el('div', 'error-main');
      const head = el('div', 'error-head');
      head.appendChild(el('span', 'error-stage', e.stage));
      head.appendChild(el('span', 'error-host', e.host || '(no host)'));
      head.appendChild(el('span', 'error-count', `${e.count}×`));
      head.appendChild(el('span', 'error-time', fmtTime(e.lastSeen)));
      main.appendChild(head);
      main.appendChild(el('div', 'error-message', e.message));
      if (e.detail) {
        const det = el('details');
        det.appendChild(el('summary', null, 'details'));
        det.appendChild(el('pre', 'error-detail', e.detail));
        main.appendChild(det);
      }
      row.appendChild(main);

      const btns = el('div', 'error-actions');
      if (!e.resolved) {
        const fix = el('button', 'mini-btn', 'Resolve');
        fix.addEventListener('click', async () => {
          await St.resolveErrors(e.host, e.stage);
          await renderErrors();
        });
        btns.appendChild(fix);
      }
      const reflect = el('button', 'mini-btn', 'Ask AI');
      reflect.title = 'Send this failure to the local model and save whatever lessons it proposes';
      reflect.addEventListener('click', async () => {
        status('err-status', 'Asking the local model…');
        const r = await api.runtime.sendMessage({
          type: 'learning.reflect',
          payload: { host: e.host, stage: e.stage, message: e.message, url: e.url },
        });
        if (!r || !r.ok) {
          status('err-status', '✗ ' + ((r && r.error) || 'reflection failed'), 'err');
          return;
        }
        status('err-status', r.lessons && r.lessons.length
          ? `✓ ${r.lessons.length} lesson(s) learned — ${r.diagnosis || ''}`
          : `No lessons found. ${r.diagnosis || ''}`, 'ok');
        await renderLearning();
      });
      btns.appendChild(reflect);
      row.appendChild(btns);
      box.appendChild(row);
    }
  }

  function wireErrors() {
    $('err-refresh').addEventListener('click', () => renderErrors());
    $('err-clear').addEventListener('click', async () => {
      await St.clearErrors();
      await renderErrors();
      status('err-status', 'Errors cleared', 'ok');
    });
  }

  /* ============================ DESKTOP SYNC ============================ */
  /*
   * The Electron console is optional. Every call here fails soft with the
   * bridge's own wording ("not reachable at http://127.0.0.1:8787 …") so the
   * user can tell "console not started" apart from "sync broke".
   */
  function wireSync() {
    const push = $('sync-push');
    const pull = $('sync-pull');
    const check = $('sync-check');
    if (!push || !pull || !check) return;

    check.addEventListener('click', async () => {
      status('sync-status', 'Checking…');
      const r = await api.runtime.sendMessage({ type: 'bridge.health' });
      if (!r || !r.ok) {
        status('sync-status', '✗ ' + ((r && r.error) || 'no bridge'), 'err');
        return;
      }
      const c = (r.data && r.data.counts) || {};
      status('sync-status', `✓ Console running · ${c.jobs || 0} jobs · ${c.applications || 0} applications · ${c.lessons || 0} lessons`, 'ok');
    });

    push.addEventListener('click', async () => {
      status('sync-status', 'Sending…');
      const r = await api.runtime.sendMessage({ type: 'sync.push' });
      if (!r || !r.ok) {
        status('sync-status', '✗ ' + ((r && r.error) || 'push failed'), 'err');
        return;
      }
      const imported = (r.data && r.data.imported) || [];
      status('sync-status', `✓ Pushed: ${imported.join(', ') || 'nothing changed'}`, 'ok');
    });

    pull.addEventListener('click', async () => {
      status('sync-status', 'Loading…');
      const r = await api.runtime.sendMessage({ type: 'sync.pull' });
      if (!r || !r.ok) {
        status('sync-status', '✗ ' + ((r && r.error) || 'pull failed'), 'err');
        return;
      }
      status('sync-status', `✓ Loaded from the console: ${(r.imported || []).join(', ') || 'nothing'}`, 'ok');
      settings = null;
      await currentSettings();
      renderModels();
      renderAutopilot();
      await renderLearning();
      await renderErrors();
    });
  }

  /* ============================== BOOTSTRAP ============================== */

  function refreshVisiblePanel(tabName) {
    if (tabName === 'models') renderModels();
    else if (tabName === 'autopilot') { renderAutopilot(); renderRuns(); }
    else if (tabName === 'learning') renderLearning();
    else if (tabName === 'errors') renderErrors();
  }

  async function boot() {
    await currentSettings();
    renderModels();
    renderAutopilot();
    await renderLearning();
    await renderErrors();
    await renderRuns();

    wireModels();
    wireAutopilot();
    wireLearning();
    wireErrors();
    wireSync();

    // The tab switcher lives in options.js; hook the click to lazily refresh.
    document.querySelectorAll('.tab').forEach((btn) => {
      btn.addEventListener('click', () => refreshVisiblePanel(btn.dataset.tab));
    });

    // Live progress from a run started in the popup while Settings is open.
    api.runtime.onMessage.addListener((msg) => {
      if (!msg || !msg.type) return;
      if (msg.type === 'autopilot-progress') {
        const p = msg.payload || {};
        status('ap-status', `${p.host || ''} · ${p.message || ''}`);
      } else if (msg.type === 'autopilot-run-finished') {
        status('ap-status', `Run finished — ${(msg.payload && msg.payload.ran) || 0} tab(s)`, 'ok');
        renderRuns();
      }
    });
  }

  boot().catch((e) => console.error('JobHunter settings panels failed to start:', e));
})();

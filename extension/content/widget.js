/*
 * On-page floating widget: FAB + panel listing detected fields.
 * Loaded as a content script. Exposes globalThis.WidgetLib.
 */
(function () {
  'use strict';

  const NAMESPACE = 'jaf';

  let handle = null;

  const KIND_LABELS = {
    profile: 'CV',
    'select-profile': 'CV',
    'radio-profile': 'CV',
    'checkbox-profile': 'CV',
    memory: 'Mem',
    'radio-memory': 'Mem',
    'checkbox-memory': 'Mem',
    question: 'Q',
    unknown: '?',
    'select-other': 'Select',
    'radio-other': 'Radio',
    'checkbox-other': 'Check',
    'checkbox-consent': 'Agree',
    resume: 'Resume',
    consent: 'Agree',
  };

  const KIND_CLASSES = {
    profile: 'cv',
    'select-profile': 'cv',
    'radio-profile': 'cv',
    'checkbox-profile': 'cv',
    memory: 'mem',
    'radio-memory': 'mem',
    'checkbox-memory': 'mem',
    question: 'q',
    unknown: 'unk',
    'select-other': 'sel',
    'radio-other': 'sel',
    'checkbox-other': 'sel',
    'checkbox-consent': 'consent',
    resume: 'resume',
    consent: 'consent',
  };

  function el(tag, cls, html) {
    const node = document.createElement(tag);
    if (cls) node.className = NAMESPACE + '-' + cls;
    if (html != null) node.innerHTML = html;
    return node;
  }

  function buildWidget(handlers) {
    const root = el('div', 'root');
    root.id = NAMESPACE + '-root';

    // Restore a position saved by the user dragging the icon.
    const pos = handlers && handlers.pos;
    if (pos && typeof pos.x === 'number' && typeof pos.y === 'number') {
      root.style.left = pos.x + 'px';
      root.style.top = pos.y + 'px';
      root.style.right = 'auto';
      root.style.bottom = 'auto';
    }

    // FAB
    const fab = el('button', 'fab', '<svg viewBox="0 0 24 24" width="22" height="22" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M13 2 3 14h7l-1 8 10-12h-7l1-8z"/></svg>');
    fab.type = 'button';
    fab.title = 'JobHunter — drag to move, click to show detected fields';
    fab.setAttribute('aria-label', 'JobHunter');
    fab.style.cursor = 'grab';

    // Panel
    const panel = el('div', 'panel');
    panel.hidden = true;

    const header = el('div', 'panel-header');
    header.innerHTML = '<span class="' + NAMESPACE + '-logo">⚡</span><strong>JobHunter</strong>';
    const closeBtn = el('button', 'icon-btn', '&times;');
    closeBtn.type = 'button';
    closeBtn.title = 'Hide';
    header.appendChild(closeBtn);

    const stats = el('div', 'stats');
    const actions = el('div', 'actions');
    const fillBtn = el('button', 'btn primary', 'Fill matched fields');
    fillBtn.type = 'button';
    const aiBtn = el('button', 'btn', '✨ Answer questions');
    aiBtn.type = 'button';
    const visionBtn = el('button', 'btn', '📸 Vision AI');
    visionBtn.type = 'button';
    visionBtn.title = 'Analyze screenshot of page with AI to assist on unfilled fields';
    const learnBtn = el('button', 'btn', '📥 Learn answers');
    learnBtn.type = 'button';
    learnBtn.title = 'Save every answer currently typed in this form to memory';
    const rescanBtn = el('button', 'btn small', '↻');
    rescanBtn.title = 'Re-scan the page';
    const gearBtn = el('button', 'btn small', '⚙');
    gearBtn.title = 'Open settings';
    actions.append(fillBtn, aiBtn, visionBtn, learnBtn, rescanBtn, gearBtn);

    const listWrap = el('div', 'list');
    const footer = el('div', 'footer');

    const learnLabel = el('label', 'learn');
    const learnCheck = document.createElement('input');
    learnCheck.type = 'checkbox';
    learnCheck.id = NAMESPACE + '-learn';
    learnLabel.appendChild(learnCheck);
    learnLabel.appendChild(document.createTextNode(' Learn my answers'));
    const blockBtn = el('button', 'link-btn', 'Don\u2019t run on this site');
    footer.append(learnLabel, blockBtn);

    panel.append(header, stats, actions, listWrap, footer);
    root.append(fab, panel);
    document.documentElement.appendChild(root);

    let rows = [];
    let busy = false;

    /* -------- wiring -------- */
    let dragged = false; // set when the FAB was dragged (vs clicked)

    fab.addEventListener('click', () => {
      if (dragged) return; // it was a drag, not a click
      panel.hidden = !panel.hidden;
      if (!panel.hidden) {
        // If the icon was dragged near the top of the page, open the panel
        // downward instead of upward so it stays on screen.
        const nearTop = root.getBoundingClientRect().top < 320;
        panel.style.bottom = nearTop ? 'auto' : '58px';
        panel.style.top = nearTop ? '58px' : 'auto';
        if (handlers.onRescan) handlers.onRescan();
      }
    });
    closeBtn.addEventListener('click', () => (panel.hidden = true));
    fillBtn.addEventListener('click', () => handlers.onFill && handlers.onFill());
    aiBtn.addEventListener('click', () => handlers.onAi && handlers.onAi());
    visionBtn.addEventListener('click', () => handlers.onVision && handlers.onVision());
    learnBtn.addEventListener('click', () => handlers.onLearn && handlers.onLearn());
    rescanBtn.addEventListener('click', () => handlers.onRescan && handlers.onRescan());
    gearBtn.addEventListener('click', () => handlers.onOptions && handlers.onOptions());
    learnCheck.addEventListener('change', () => handlers.onToggleLearn && handlers.onToggleLearn(learnCheck.checked));
    blockBtn.addEventListener('click', () => handlers.onBlockSite && handlers.onBlockSite());

    /* -------- drag to move the FAB -------- */
    let dragging = false;
    let startX = 0, startY = 0, startLeft = 0, startTop = 0;

    function dragStart(x, y) {
      const rect = root.getBoundingClientRect();
      startLeft = rect.left;
      startTop = rect.top;
      startX = x;
      startY = y;
      dragged = false;
      dragging = true;
      // Switch from right/bottom anchoring to explicit coordinates.
      root.style.left = startLeft + 'px';
      root.style.top = startTop + 'px';
      root.style.right = 'auto';
      root.style.bottom = 'auto';
      fab.style.cursor = 'grabbing';
    }

    function dragMove(x, y) {
      if (!dragging) return;
      const dx = x - startX, dy = y - startY;
      if (Math.abs(dx) + Math.abs(dy) > 4) dragged = true;
      const maxX = Math.max(0, window.innerWidth - root.offsetWidth);
      const maxY = Math.max(0, window.innerHeight - root.offsetHeight);
      root.style.left = Math.max(0, Math.min(startLeft + dx, maxX)) + 'px';
      root.style.top = Math.max(0, Math.min(startTop + dy, maxY)) + 'px';
    }

    function dragEnd() {
      if (!dragging) return;
      dragging = false;
      fab.style.cursor = 'grab';
      if (dragged && handlers.onMove) {
        handlers.onMove({
          x: Math.round(parseFloat(root.style.left) || startLeft),
          y: Math.round(parseFloat(root.style.top) || startTop),
        });
      }
    }

    fab.addEventListener('mousedown', (e) => {
      if (e.button !== 0) return;
      e.preventDefault(); // avoid text selection while dragging
      dragStart(e.clientX, e.clientY);
    });
    window.addEventListener('mousemove', (e) => dragMove(e.clientX, e.clientY));
    window.addEventListener('mouseup', dragEnd);
    fab.addEventListener('touchstart', (e) => {
      const t = e.touches && e.touches[0];
      if (t) dragStart(t.clientX, t.clientY);
    }, { passive: true });
    window.addEventListener('touchmove', (e) => {
      if (dragging) e.preventDefault();
      const t = e.touches && e.touches[0];
      if (t) dragMove(t.clientX, t.clientY);
    }, { passive: false });
    window.addEventListener('touchend', dragEnd);

    /* -------- rendering -------- */
    function render() {
      const counts = { profile: 0, memory: 0, question: 0, unknown: 0, other: 0, resume: 0, consent: 0 };
      for (const r of rows) {
        if (r.sensitive) continue;
        if (r.kind === 'profile' || r.kind === 'select-profile' || r.kind === 'radio-profile' || r.kind === 'checkbox-profile') counts.profile++;
        else if (r.kind === 'memory' || r.kind === 'radio-memory' || r.kind === 'checkbox-memory') counts.memory++;
        else if (r.kind === 'question') counts.question++;
        else if (globalThis.SchemaLib && globalThis.SchemaLib.isQuestionRow && globalThis.SchemaLib.isQuestionRow(r)) counts.question++;
        else if (r.kind === 'resume') counts.resume++;
        else if (r.kind === 'consent' || r.kind === 'checkbox-consent') counts.consent++;
        else counts.unknown++;
      }
      const parts = [];
      // Headline count: how many of the detected fields we can actually act
      // on (CV + remembered) out of everything fillable (incl. AI questions).
      const fillable = counts.profile + counts.memory;
      const total = fillable + counts.question + counts.unknown;
      if (total) parts.push(`<b>${fillable}</b>/${total} fields`);
      if (counts.profile) parts.push(`<b>${counts.profile}</b> from CV`);
      if (counts.memory) parts.push(`<b>${counts.memory}</b> remembered`);
      if (counts.question) parts.push(`<b>${counts.question}</b> questions`);
      if (counts.unknown) parts.push(`<b>${counts.unknown}</b> unknown`);
      if (counts.resume) parts.push('<b>resume</b> upload (manual)');
      if (counts.consent) parts.push('<b>agreement</b> (you tick it)');
      stats.innerHTML = parts.length ? parts.join(' &middot; ') : 'No form fields detected yet';
      // Machine-readable counts for the e2e suite ("right amount of fields").
      // data-counts="profile:N memory:N question:N unknown:N total:N"
      stats.dataset.counts =
        `profile:${counts.profile} memory:${counts.memory} question:${counts.question} ` +
        `unknown:${counts.unknown} resume:${counts.resume} consent:${counts.consent} ` +
        `total:${fillable + counts.question + counts.unknown}`;

      listWrap.innerHTML = '';
      const shown = rows.filter((r) => !r.sensitive);
      if (!shown.length) {
        listWrap.appendChild(el('div', 'empty', 'No fields found. If this is a job form, click ↻ after it loads.'));
      }
      shown.slice(0, 60).forEach((r) => {
        const row = el('div', 'row');
        const rowKind = (globalThis.SchemaLib && globalThis.SchemaLib.isQuestionRow && globalThis.SchemaLib.isQuestionRow(r)) ? 'question' : r.kind;
        const badge = el('span', 'badge ' + (KIND_CLASSES[rowKind] || 'unk'), KIND_LABELS[rowKind] || '?');
        const label = el('span', 'row-label', escapeHtml(r.label || r.labelKey || 'unlabeled'));
        label.title = r.label || r.labelKey || '';
        row.appendChild(badge);
        row.appendChild(label);

        const acts = el('div', 'row-actions');
        if (r.kind === 'profile' || r.kind === 'select-profile' || r.kind === 'memory' ||
            r.kind === 'radio-profile' || r.kind === 'radio-memory' || r.kind === 'checkbox-profile' || r.kind === 'checkbox-memory') {
          const fill = el('button', 'mini', 'Fill');
          fill.type = 'button';
          fill.addEventListener('click', () => handlers.onFillField && handlers.onFillField(r));
          acts.appendChild(fill);
        }
        if (r.kind === 'question' || r.kind === 'unknown' || r.kind === 'select-other' || r.kind === 'radio-other' || r.kind === 'checkbox-other' || r.kind === 'checkbox-consent') {
          const ai = el('button', 'mini ai', '✨');
          ai.title = 'Answer with local AI';
          ai.addEventListener('click', () => handlers.onAiField && handlers.onAiField(r));
          acts.appendChild(ai);
        }
        /*
         * "Answer" — the no-model path. A field the CV and the memory cannot
         * answer (a site-specific question, "Province", a board's own "Desired
         * Pay") is answered once, here: the value fills the field and is stored
         * against that exact question, so it fills itself next time. Only rows
         * with no value and a single control get it — a resume upload, a consent
         * box, a search box and a radio/checkbox group need a different kind of
         * answer, not a text box.
         */
        const canAnswer = r.el && !r.profileValue && !r.memoryValue &&
          !r.sensitive && ['resume', 'consent', 'checkbox-consent', 'search'].indexOf(r.kind) === -1;
        if (canAnswer) {
          const ans = el('button', 'mini answer', 'Answer');
          ans.type = 'button';
          ans.title = 'Type the answer once \u2014 it fills this field and is remembered for this question';
          ans.addEventListener('click', () => {
            if (typeof handlers.onTeachField !== 'function') return;
            acts.innerHTML = '';
            const input = document.createElement('input');
            input.className = 'jaf-teach-input';
            input.type = 'text';
            input.placeholder = 'Your answer';
            input.setAttribute('aria-label', 'Answer for ' + (r.label || 'this field'));
            const save = el('button', 'mini answer', 'Save');
            save.type = 'button';
            const cancel = el('button', 'mini', '\u2715');
            cancel.type = 'button';
            cancel.title = 'Cancel';
            const submit = () => {
              const value = String(input.value || '').trim();
              if (!value) { input.focus(); return; }
              handlers.onTeachField(r, value);
              render();
            };
            save.addEventListener('click', submit);
            cancel.addEventListener('click', () => render());
            input.addEventListener('keydown', (e) => {
              if (e.key === 'Enter') { e.preventDefault(); submit(); }
              if (e.key === 'Escape') { e.preventDefault(); render(); }
            });
            acts.appendChild(input);
            acts.appendChild(save);
            acts.appendChild(cancel);
            input.focus();
          });
          acts.appendChild(ans);
        }
        if (r.kind !== 'resume' && r.kind !== 'consent' && r.kind !== 'checkbox-consent') {
          const learn = el('button', 'mini learn', 'Learn');
          learn.title = 'Save this field\u2019s current value to memory';
          learn.addEventListener('click', () => handlers.onLearnField && handlers.onLearnField(r));
          acts.appendChild(learn);
        }
        if (r.kind === 'resume') {
          const note = el('span', 'note', 'attach manually');
          acts.appendChild(note);
        }
        row.appendChild(acts);
        listWrap.appendChild(row);
      });
    }

    function setBusy(text) {
      busy = !!text;
      fillBtn.disabled = busy;
      aiBtn.disabled = busy;
      visionBtn.disabled = busy;
      learnBtn.disabled = busy;
      if (text) {
        const b = el('div', 'busy', escapeHtml(text));
        listWrap.innerHTML = '';
        listWrap.appendChild(b);
      } else if (!busy) {
        render();
      }
    }

    function setRows(next) {
      rows = next || [];
      if (!busy) render();
    }

    function setLearn(on) {
      learnCheck.checked = !!on;
    }

    return { root, render, setRows, setBusy, setLearn, toggle: () => (panel.hidden = !panel.hidden) };
  }

  function escapeHtml(s) {
    return String(s).replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
  }

  function toast(msg, ms) {
    const t = el('div', 'toast', escapeHtml(msg));
    /* The toast's styles are scoped to `#jaf-root .jaf-toast`, so it must live
     * INSIDE the widget. Appended to <html> it had no styles at all: it was one
     * unstyled line at the end of the document, so "Not saved — …" looked like
     * nothing had happened (found in a real browser run on a live BambooHR
     * form). The body is the fallback for a page with no widget. */
    const host = document.getElementById('jaf-root') || document.body || document.documentElement;
    host.appendChild(t);
    setTimeout(() => t.classList.add('out'), ms || 2600);
    setTimeout(() => t.remove(), (ms || 2600) + 400);
  }

  function showAiVisionModal(content, onApply) {
    try {
      const old = document.getElementById('jaf-vision-overlay');
      if (old) old.remove();

      const overlay = document.createElement('div');
      overlay.id = 'jaf-vision-overlay';

      const modal = document.createElement('div');
      modal.id = 'jaf-vision-modal';

      const head = document.createElement('div');
      head.className = 'jaf-modal-header';
      head.innerHTML = '<span>📸 AI Vision Form Assistant</span>';
      const close = document.createElement('button');
      close.type = 'button';
      close.className = 'jaf-icon-btn';
      close.innerHTML = '&times;';
      close.onclick = () => overlay.remove();
      head.appendChild(close);

      const body = document.createElement('div');
      body.className = 'jaf-modal-body';
      body.textContent = content;

      const foot = document.createElement('div');
      foot.className = 'jaf-modal-footer';

      const copyBtn = document.createElement('button');
      copyBtn.type = 'button';
      copyBtn.className = 'jaf-modal-btn';
      copyBtn.textContent = '📋 Copy Instructions';
      copyBtn.onclick = () => {
        try {
          navigator.clipboard.writeText(content);
          copyBtn.textContent = '✓ Copied!';
          setTimeout(() => { copyBtn.textContent = '📋 Copy Instructions'; }, 2000);
        } catch (_) {}
      };

      const applyBtn = document.createElement('button');
      applyBtn.type = 'button';
      applyBtn.className = 'jaf-modal-btn primary';
      applyBtn.textContent = '✨ Fill & Re-scan';
      applyBtn.onclick = () => {
        overlay.remove();
        if (onApply) onApply();
      };

      const closeBottomBtn = document.createElement('button');
      closeBottomBtn.type = 'button';
      closeBottomBtn.className = 'jaf-modal-btn';
      closeBottomBtn.textContent = 'Close';
      closeBottomBtn.onclick = () => overlay.remove();

      foot.append(copyBtn, applyBtn, closeBottomBtn);
      modal.append(head, body, foot);
      overlay.appendChild(modal);
      document.documentElement.appendChild(overlay);
    } catch (e) {
      console.error('[JAF] showAiVisionModal error:', e);
    }
  }

  globalThis.WidgetLib = {
    createWidget(handlers) {
      handle = buildWidget(handlers);
      return handle;
    },
    toast,
    showAiVisionModal,
  };
})();
/*
 * Model registry — everything the extension knows about picking local models
 * served by LM Studio (or any OpenAI-compatible server).
 *
 * Two roles matter here:
 *   text    → answering application questions, writing cover letters,
 *             reflecting on a failed run (Hermes family works well and is
 *             what the request asked for).
 *   vision  → reading a screenshot of a page the DOM pass could not solve.
 *             Hermes models are text-only, so a vision-capable id has to be
 *             selected separately; otherwise vision calls fail loudly with a
 *             clear reason instead of quietly doing nothing.
 *
 * Pure data + pure functions so the content script, background worker, tests
 * and the Electron console can all share it. Exposes globalThis.ModelLib.
 */
(function () {
  'use strict';

  /*
   * `lmStudioId` is the id LM Studio normally shows in its model list. It is a
   * *default*, not a promise: users rename/quantize models, so the Settings UI
   * always lets the free-text field win.
   */
  const TEXT_PRESETS = [
    {
      id: 'hermes-3-8b',
      label: 'Nous Hermes 3 · Llama 3.1 8B',
      family: 'Hermes 3',
      lmStudioId: 'nousresearch/hermes-3-llama-3.1-8b',
      params: '8B',
      contextLength: 131072,
      notes: 'Best all-round default. Strong instruction following and JSON answers at a size that runs on a 8–12 GB GPU.',
      recommended: true,
    },
    {
      id: 'hermes-3-70b',
      label: 'Nous Hermes 3 · Llama 3.1 70B',
      family: 'Hermes 3',
      lmStudioId: 'nousresearch/hermes-3-llama-3.1-70b',
      params: '70B',
      contextLength: 131072,
      notes: 'Noticeably better at long free-text answers; needs ~48 GB VRAM or a heavily quantized build.',
    },
    {
      id: 'hermes-2-pro-8b',
      label: 'Nous Hermes 2 Pro · Llama 3 8B',
      family: 'Hermes 2 Pro',
      lmStudioId: 'nousresearch/hermes-2-pro-llama-3-8b',
      params: '8B',
      contextLength: 8192,
      notes: 'Older but very obedient with strict output formats. Good fallback if Hermes 3 over-explains.',
    },
    {
      id: 'hermes-2-pro-mistral-7b',
      label: 'Nous Hermes 2 Pro · Mistral 7B',
      family: 'Hermes 2 Pro',
      lmStudioId: 'nousresearch/hermes-2-pro-mistral-7b',
      params: '7B',
      contextLength: 32768,
      notes: 'Lightest Hermes option — runs on almost anything, including CPU-only.',
    },
    {
      id: 'openhermes-2.5-mistral-7b',
      label: 'OpenHermes 2.5 · Mistral 7B',
      family: 'OpenHermes',
      lmStudioId: 'teknium/openhermes-2.5-mistral-7b',
      params: '7B',
      contextLength: 32768,
      notes: 'Legacy Hermes lineage, still widely quantized and fast.',
    },
    {
      id: 'qwen2.5-7b-instruct',
      label: 'Qwen2.5 7B Instruct (non-Hermes)',
      family: 'Qwen',
      lmStudioId: 'qwen/qwen2.5-7b-instruct',
      params: '7B',
      contextLength: 32768,
      notes: 'Not a Hermes model, but the most reliable at returning valid JSON — handy for batch question answering.',
    },
  ];

  const VISION_PRESETS = [
    {
      id: 'qwen2.5-vl-7b',
      label: 'Qwen2.5-VL 7B Instruct',
      family: 'Qwen-VL',
      lmStudioId: 'qwen/qwen2.5-vl-7b-instruct',
      params: '7B',
      contextLength: 32768,
      notes: 'Best accuracy-per-GB at reading dense form screenshots and small labels.',
      recommended: true,
    },
    {
      id: 'qwen2-vl-7b',
      label: 'Qwen2-VL 7B Instruct',
      family: 'Qwen-VL',
      lmStudioId: 'qwen/qwen2-vl-7b',
      params: '7B',
      contextLength: 32768,
      notes: 'Previous generation of the above; keep if it is already downloaded.',
    },
    {
      id: 'gemma-3-12b',
      label: 'Gemma 3 12B (vision)',
      family: 'Gemma',
      lmStudioId: 'google/gemma-3-12b',
      params: '12B',
      contextLength: 131072,
      notes: 'Multimodal Gemma; strong at layout reasoning, heavier than the Qwen-VL options.',
    },
    {
      id: 'llama-3.2-11b-vision',
      label: 'Llama 3.2 11B Vision Instruct',
      family: 'Llama Vision',
      lmStudioId: 'meta-llama-3.2-11b-vision-instruct',
      params: '11B',
      contextLength: 131072,
      notes: 'Good general vision model; sometimes chatty, so the vision prompt asks for JSON only.',
    },
    {
      id: 'llava-v1.6-mistral-7b',
      label: 'LLaVA 1.6 Mistral 7B',
      family: 'LLaVA',
      lmStudioId: 'llava-v1.6-mistral-7b',
      params: '7B',
      contextLength: 32768,
      notes: 'The classic screenshot reader — fastest to load, weakest on tiny text.',
    },
    {
      id: 'minicpm-v-2.6',
      label: 'MiniCPM-V 2.6 8B',
      family: 'MiniCPM',
      lmStudioId: 'openbmb/minicpm-v-2_6',
      params: '8B',
      contextLength: 32768,
      notes: 'Compact multimodal model with excellent OCR on UI screenshots.',
    },
    {
      id: 'pixtral-12b',
      label: 'Pixtral 12B',
      family: 'Pixtral',
      lmStudioId: 'mistralai/pixtral-12b',
      params: '12B',
      contextLength: 131072,
      notes: 'Strong document/layout understanding via LM Studio.',
    },
  ];

  const PRESETS = TEXT_PRESETS.concat(VISION_PRESETS);

  /* Substrings that mark a model id as able to accept images. Used to warn in
   * the Settings UI before a vision request fails at runtime. */
  const VISION_HINTS = [
    'vl', 'vision', 'llava', 'minicpm-v', 'pixtral', 'gemma-3', 'moondream',
    'internvl', 'idefics', 'phi-3.5-vision', 'avatar', 'smolvlm', 'granite-vision',
  ];

  /* Hermes is deliberately detected by name rather than by a whitelist so a
   * user's own quantized build (e.g. "hermes-3-8b.Q5_K_M.gguf") is recognized. */
  const HERMES_HINTS = ['hermes'];

  function byId(id) {
    const key = String(id || '').trim().toLowerCase();
    if (!key) return null;
    return PRESETS.find((p) => p.id.toLowerCase() === key) || null;
  }

  function textPresets() { return TEXT_PRESETS.slice(); }
  function visionPresets() { return VISION_PRESETS.slice(); }

  function isHermes(modelId) {
    const m = String(modelId || '').toLowerCase();
    if (HERMES_HINTS.some((h) => m.includes(h))) return true;
    // Also trust the registry's family field for ids users have renamed.
    return String((byId(modelId) || {}).family || '').toLowerCase().startsWith('hermes');
  }

  /* True when the id looks image-capable. Word-boundary-ish check so
   * "openhermes-2.5-mistral-7b" is not mistaken for a vision model. */
  function visionCapable(modelId) {
    const m = String(modelId || '').toLowerCase();
    if (!m) return false;
    const preset = byId(modelId);
    if (preset) return VISION_PRESETS.some((p) => p.id === preset.id);
    return VISION_HINTS.some((h) => {
      if (h === 'vl') return /(^|[^a-z])vl([^a-z]|$)/.test(m) || m.includes('-vl-') || m.includes('vl2');
      return m.includes(h);
    });
  }

  /*
   * Which model should serve a vision request?
   * Returns { ok, model, reason } — the caller logs `reason` when ok is false
   * so the Logs/Errors tab explains the skip instead of showing nothing.
   */
  function resolveVisionModel(llm) {
    const cfg = llm || {};
    const configured = String(cfg.visionModel || '').trim();
    if (configured) {
      return { ok: true, model: configured, reason: 'using the vision model set in Settings' };
    }
    const fallback = String(cfg.model || '').trim();
    if (fallback && visionCapable(fallback)) {
      return { ok: true, model: fallback, reason: 'main model is vision-capable, reusing it' };
    }
    if (fallback && isHermes(fallback)) {
      return {
        ok: false,
        model: '',
        reason: `"${fallback}" is a Hermes text model and cannot read screenshots — pick a vision model in Settings → Models`,
      };
    }
    return { ok: false, model: '', reason: 'no vision model configured' };
  }

  /* Recommended text+vision pair, used as the Settings default. */
  function pairRecommendation() {
    const text = TEXT_PRESETS.find((p) => p.recommended) || TEXT_PRESETS[0];
    const vision = VISION_PRESETS.find((p) => p.recommended) || VISION_PRESETS[0];
    return { text, vision };
  }

  /*
   * Apply a preset id to a settings object. Pure: returns a deep-ish clone of
   * the `llm` section so callers can persist it without surprising mutation.
   * Unknown ids are a no-op so a stale saved value can't blank the config.
   */
  function applyPresetToLLM(llm, presetId) {
    const next = Object.assign({}, llm || {});
    const preset = byId(presetId);
    if (!preset) return next;
    const isVision = VISION_PRESETS.some((p) => p.id === preset.id);
    if (isVision) next.visionModel = preset.lmStudioId;
    else {
      next.model = preset.lmStudioId;
      next.preset = preset.id;
    }
    return next;
  }

  function describe(preset) {
    if (!preset) return '';
    const kind = VISION_PRESETS.some((p) => p.id === preset.id) ? 'vision' : 'text';
    const bits = [preset.family, preset.params, `${Math.round((preset.contextLength || 0) / 1024)}k ctx`];
    return `${bits.join(' · ')} — ${kind}`;
  }

  /* Suggested sampling for each role. Reasoning-heavy reflection gets a lower
   * temperature than free-text cover letters. */
  function samplingFor(role) {
    switch (role) {
      case 'reflection': return { temperature: 0.2, maxTokens: 700 };
      case 'vision': return { temperature: 0.1, maxTokens: 900 };
      case 'cover-letter': return { temperature: 0.5, maxTokens: 800 };
      case 'question':
      default: return { temperature: 0.3, maxTokens: 400 };
    }
  }

  globalThis.ModelLib = {
    TEXT_PRESETS,
    VISION_PRESETS,
    PRESETS,
    textPresets,
    visionPresets,
    byId,
    isHermes,
    visionCapable,
    resolveVisionModel,
    pairRecommendation,
    applyPresetToLLM,
    describe,
    samplingFor,
  };
})();

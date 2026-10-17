'use strict';

const { test } = require('node:test');
const assert = require('node:assert/strict');

require('../lib/models.js');
const M = globalThis.ModelLib;

test('every preset id is unique and has an LM Studio id', () => {
  const ids = M.PRESETS.map((p) => p.id);
  assert.equal(new Set(ids).size, ids.length);
  for (const p of M.PRESETS) {
    assert.ok(p.lmStudioId, `${p.id} needs lmStudioId`);
    assert.ok(p.label && p.notes, `${p.id} needs label and notes`);
  }
});

test('Hermes presets exist for both 7-8B and larger sizes', () => {
  const families = M.textPresets().filter((p) => M.isHermes(p.lmStudioId));
  assert.ok(families.length >= 3, 'expected several Hermes options');
  assert.ok(families.every((p) => p.lmStudioId.includes('hermes')));
});

test('isHermes recognises user-quantized Hermes builds', () => {
  assert.equal(M.isHermes('nousresearch/hermes-3-llama-3.1-8b'), true);
  assert.equal(M.isHermes('Hermes-3-Llama-3.1-8B.Q5_K_M.gguf'), true);
  assert.equal(M.isHermes('qwen2.5-7b-instruct'), false);
  assert.equal(M.isHermes(''), false);
});

test('visionCapable separates vision models from Hermes text models', () => {
  assert.equal(M.visionCapable('qwen/qwen2.5-vl-7b-instruct'), true);
  assert.equal(M.visionCapable('llava-v1.6-mistral-7b'), true);
  assert.equal(M.visionCapable('meta-llama-3.2-11b-vision-instruct'), true);
  assert.equal(M.visionCapable('nousresearch/hermes-3-llama-3.1-8b'), false);
  assert.equal(M.visionCapable('openhermes-2.5-mistral-7b'), false);
  assert.equal(M.visionCapable('qwen2.5-7b-instruct'), false);
});

test('resolveVisionModel prefers the configured vision model', () => {
  const r = M.resolveVisionModel({ model: 'hermes-3', visionModel: 'qwen/qwen2.5-vl-7b-instruct' });
  assert.equal(r.ok, true);
  assert.equal(r.model, 'qwen/qwen2.5-vl-7b-instruct');
});

test('resolveVisionModel reuses the main model when it can see', () => {
  const r = M.resolveVisionModel({ model: 'llava-v1.6-mistral-7b', visionModel: '' });
  assert.equal(r.ok, true);
  assert.equal(r.model, 'llava-v1.6-mistral-7b');
});

test('resolveVisionModel refuses a Hermes text model with a readable reason', () => {
  const r = M.resolveVisionModel({ model: 'nousresearch/hermes-3-llama-3.1-8b', visionModel: '' });
  assert.equal(r.ok, false);
  assert.match(r.reason, /Hermes text model/);
  assert.match(r.reason, /Settings → Models/);
});

test('resolveVisionModel reports when nothing is configured at all', () => {
  assert.equal(M.resolveVisionModel({}).ok, false);
  assert.equal(M.resolveVisionModel(null).ok, false);
});

test('applyPresetToLLM routes text and vision presets to the right field', () => {
  const base = { model: 'old', visionModel: '', preset: 'x' };
  const withText = M.applyPresetToLLM(base, 'hermes-3-8b');
  assert.equal(withText.model, 'nousresearch/hermes-3-llama-3.1-8b');
  assert.equal(withText.preset, 'hermes-3-8b');
  assert.equal(withText.visionModel, '', 'text preset must not touch the vision model');

  const withVision = M.applyPresetToLLM(base, 'qwen2.5-vl-7b');
  assert.equal(withVision.visionModel, 'qwen/qwen2.5-vl-7b-instruct');
  assert.equal(withVision.model, 'old', 'vision preset must not touch the text model');
});

test('applyPresetToLLM is a no-op for an unknown id and never mutates the input', () => {
  const base = { model: 'keep', visionModel: 'keep-v', preset: 'keep-p' };
  const out = M.applyPresetToLLM(base, 'does-not-exist');
  assert.deepEqual(out, base);
  M.applyPresetToLLM(base, 'hermes-3-8b');
  assert.equal(base.model, 'keep', 'input object must be left alone');
});

test('byId is case-insensitive and returns null for junk', () => {
  assert.ok(M.byId('HERMES-3-8B'));
  assert.equal(M.byId(''), null);
  assert.equal(M.byId(null), null);
});

test('pairRecommendation suggests one text and one vision model', () => {
  const pair = M.pairRecommendation();
  assert.ok(pair.text && pair.vision);
  assert.notEqual(pair.text.id, pair.vision.id);
  assert.equal(M.visionCapable(pair.vision.lmStudioId), true);
});

test('samplingFor gives reflection a lower temperature than cover letters', () => {
  assert.ok(M.samplingFor('reflection').temperature < M.samplingFor('cover-letter').temperature);
  assert.ok(M.samplingFor('vision').temperature <= 0.2);
  assert.ok(M.samplingFor(undefined).maxTokens > 0);
});

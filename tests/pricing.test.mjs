import { test } from 'node:test';
import assert from 'node:assert/strict';
import { gatewayModels } from '../packages/studio/src/models.js';
import { PRICES, UNITS, estimateCost, estimateBatch } from '../packages/studio/src/pricing.js';

test('every gateway endpoint has a valid PRICES entry', () => {
  for (const [endpoint, model] of Object.entries(gatewayModels)) {
    const p = PRICES[endpoint];
    assert.ok(p, `missing price for ${endpoint}`);
    assert.ok(UNITS.includes(p.unit), `${endpoint}: bad unit ${p.unit}`);
    assert.ok(p.usd === null || (typeof p.usd === 'number' && p.usd > 0), `${endpoint}: bad usd`);
    assert.equal(p.source, `https://fal.ai/models/${model.fal.id}`);
    assert.equal(p.checked, endpoint.startsWith('tripo-') ? '2026-10-24' : '2026-10-22');
    assert.ok(typeof p.notes === 'string' && p.notes.length > 10, `${endpoint}: notes`);
  }
  for (const endpoint of Object.keys(PRICES)) assert.ok(gatewayModels[endpoint], `stale price ${endpoint}`);
});

const positive = (est) => {
  assert.equal(typeof est.usd, 'number', est.basis);
  assert.ok(est.usd > 0, est.basis);
  assert.ok(est.basis.length > 0);
};

test('flux-schnell: one 1 MP image at $0.003/MP', () => {
  const est = estimateCost('flux-schnell', { prompt: 'a cat', aspect_ratio: '16:9' });
  positive(est);
  assert.equal(est.usd, 0.003);
  assert.match(est.basis, /1 output MP/);
});

test('seedance-2.5: 10 s at the default 720p', () => {
  const est = estimateCost('seedance-2.5', { prompt: 'x', duration: 10, aspect_ratio: '16:9' });
  positive(est);
  assert.equal(est.usd, 4.73);
  assert.match(est.basis, /10s × \$0\.473\/s @ 720p/);
  // 1080p costs more; 21:9 adds padding; missing duration falls back to the catalog default (5 s).
  assert.ok(estimateCost('seedance-2.5', { duration: 10, resolution: '1080p' }).usd > est.usd);
  assert.ok(estimateCost('seedance-2.5', { duration: 10, aspect_ratio: '21:9' }).usd > est.usd);
  assert.match(estimateCost('seedance-2.5', {}).basis, /default 5s/);
});

test('heygen-avatar-iv: per second, from audio length or script length', () => {
  const fromAudio = estimateCost('heygen-avatar-iv', {}, { mediaSeconds: 30 });
  positive(fromAudio);
  assert.equal(fromAudio.usd, 3);
  const fromScript = estimateCost('heygen-avatar-iv', { prompt: 'Hello there, welcome to Life Safe training.' });
  positive(fromScript);
  assert.match(fromScript.basis, /chars ≈ \d+s/);
  assert.equal(estimateCost('heygen-avatar-iv', {}).usd, null);
});

test('kokoro TTS: priced per 1000 characters of prompt', () => {
  const text = 'a'.repeat(2500);
  const est = estimateCost('kokoro-en', { prompt: text });
  positive(est);
  assert.equal(est.usd, 0.05);
  assert.match(est.basis, /2500 chars/);
});

test('flux-2-klein-edit: input megapixels are billed too', () => {
  const est = estimateCost('flux-2-klein-edit', { prompt: 'x', aspect_ratio: '1:1' }, { inputImages: 2 });
  positive(est);
  assert.equal(est.usd, 0.033); // 1 MP out + 2 MP in at $0.011
  assert.match(est.basis, /2 input MP/);
  assert.equal(estimateCost('flux-2-klein-edit', { images_list: ['a', 'b', 'c'] }).usd, 0.044);
});

test('music: elevenlabs rounds up to whole minutes', () => {
  assert.equal(estimateCost('elevenlabs-music', { prompt: 'x', music_length_ms: 30000 }).usd, 0.6);
  assert.equal(estimateCost('elevenlabs-music', { prompt: 'x', music_length_ms: 90000 }).usd, 1.2);
});

test('unknown endpoint → null', () => {
  assert.deepEqual(estimateCost('no-such-model', {}), { usd: null, basis: 'unknown' });
});

test('every endpoint estimates with defaults or says why not', () => {
  for (const endpoint of Object.keys(gatewayModels)) {
    const est = estimateCost(endpoint, { prompt: 'hello world', text: 'hello world' }, { mediaSeconds: 5, inputImages: 1 });
    assert.ok(est.usd === null ? est.basis === 'unknown' : est.usd > 0, `${endpoint}: ${JSON.stringify(est)}`);
  }
});

test('estimateBatch sums rows and flags unknowns', () => {
  const batch = estimateBatch([
    { endpoint: 'flux-schnell', params: { aspect_ratio: '1:1' }, count: 10 },
    { endpoint: 'seedance-2.5', params: { duration: 10 } },
    { endpoint: 'nope' },
  ]);
  assert.equal(batch.usd, 4.76);
  assert.equal(batch.unknown, 1);
  assert.equal(batch.complete, false);
  assert.equal(batch.items.length, 3);
});

// Comfy-inspired quick wins: Cinema look layer, palette, takes, video parts, video tools.
import test from 'node:test';
import assert from 'node:assert/strict';

import { lookPhrases, palettePhrase, nameColor, dominantColors, closestAspect, CINEMA_MODELS, LOOK_GROUPS } from '../packages/studio/src/cinema/look.js';
import { maxInputSeconds, aspectDiffers, anchorPrompt, ANCHOR_MODEL } from '../packages/studio/src/videoParts.js';
import { trimRange, trimArgs, fitFilter } from '../lib/media/tools.js';
import { gatewayModels } from '../packages/studio/src/models.js';

test('look phrases follow the chosen options and skip unset ones', () => {
  assert.deepEqual(lookPhrases({}), []);
  const phrases = lookPhrases({ shot: 'Close-up', light: 'Golden hour', film: 'Kodak Portra 400', grade: 'Teal & orange', look: 'nonsense', palette: ['#104850', '#cc5c20'] });
  assert.equal(phrases.length, 5);
  assert.match(phrases[0], /close-up/);
  assert.match(phrases.at(-1), /^colour palette of deep teal and burnt orange$/);
  for (const g of LOOK_GROUPS) assert.ok(Object.keys(g.options).length >= 6, g.key);
});

test('palette: dominant colours are ranked, distinct and named', () => {
  const px = [];
  const push = (rgb, n) => { for (let i = 0; i < n; i++) px.push(...rgb, 255); };
  push([16, 72, 80], 60); push([18, 74, 82], 20); push([204, 92, 32], 30); push([240, 232, 208], 10); push([0, 0, 0], 5);
  push([255, 0, 0], 3); px.push(255, 0, 0, 0); // transparent pixel ignored
  const colors = dominantColors(new Uint8ClampedArray(px), { max: 3 });
  assert.equal(colors.length, 3);
  assert.deepEqual(colors.map(nameColor), ['deep teal', 'burnt orange', 'ivory']);
  assert.equal(palettePhrase(['#cc5c20']), 'colour palette of burnt orange');
  assert.equal(palettePhrase([]), '');
});

test('cinema models exist in the catalog and fall back to a supported aspect ratio', () => {
  for (const m of CINEMA_MODELS) {
    assert.ok(gatewayModels[m.id], m.id);
    if (m.edit) assert.ok(gatewayModels[m.edit], m.edit);
  }
  assert.equal(closestAspect('21:9', ['1:1', '4:3', '3:4', '16:9', '9:16']), '16:9');
  assert.equal(closestAspect('4:5', ['1:1', '4:3', '3:4', '16:9', '9:16']), '3:4');
  assert.equal(closestAspect('16:9', ['16:9']), '16:9');
});

test('video parts: model input limits, shape check, anchor prompt', () => {
  assert.equal(maxInputSeconds('kling-v3-pro-motion-control'), 10);
  assert.equal(maxInputSeconds('kling-v3-pro-motion-control', { characterOrientation: 'video' }), 30);
  assert.equal(maxInputSeconds('flux-schnell'), null);
  assert.ok(aspectDiffers({ width: 1080, height: 1920 }, { width: 1280, height: 720 }));
  assert.ok(!aspectDiffers({ width: 1920, height: 1080 }, { width: 1280, height: 720 }));
  assert.ok(!aspectDiffers(null, { width: 1, height: 1 }));
  assert.ok(gatewayModels[ANCHOR_MODEL]);
  assert.match(anchorPrompt('keep the glasses'), /image 2.*image 1.*Also: keep the glasses$/s);
});

test('video tools validate trims and build ffmpeg arguments', () => {
  assert.deepEqual(trimRange('2', 12.5), { start: 2, end: 12.5 });
  assert.throws(() => trimRange(5, 5), /end after the start/);
  assert.throws(() => trimRange(0, 0.5), /1–60 seconds/);
  assert.throws(() => trimRange(0, 90), /1–60 seconds/);
  const args = trimArgs('/in.mp4', '/out.mp4', { start: 1, end: 6 });
  assert.deepEqual(args.slice(0, 6), ['-y', '-ss', '1', '-to', '6', '-i']);
  assert.ok(args.includes('libx264'));
  const cover = fitFilter(1081, 1921);
  assert.deepEqual([cover.w, cover.h], [1082, 1922], 'even sizes');
  assert.match(cover.vf, /increase.*crop=1082:1922/);
  assert.match(fitFilter(1280, 720, 'contain').vf, /decrease.*pad=1280:720/);
  assert.throws(() => fitFilter(8000, 720), /16–4096/);
});

test('MiniMax H3 reference swap: lists, prompt, duration and price', async () => {
  const { toFalInput, getGatewayModel } = await import('../lib/falGateway.js');
  const { referenceSwapPrompt, referenceSwapDuration } = await import('../packages/studio/src/videoParts.js');
  const { estimateCost } = await import('../packages/studio/src/pricing.js');
  const model = getGatewayModel('minimax-h3-swap');
  const input = toFalInput(model, { video_url: 'https://a/v.mp4', image_url: 'https://a/i.png', prompt: referenceSwapPrompt('keep the glasses'), duration: 5 });
  assert.deepEqual(input, {
    resolution: '768P',
    aspect_ratio: 'adaptive',
    prompt: input.prompt,
    reference_video_urls: ['https://a/v.mp4'],
    reference_image_urls: ['https://a/i.png'],
    duration: 5,
  });
  assert.match(input.prompt, /Video 1.*Image 1.*Also: keep the glasses$/s);
  assert.equal(referenceSwapDuration(4.8), 5, 'shorter sources get the 5 s minimum');
  assert.equal(referenceSwapDuration(7.2), 8, 'rounded up');
  assert.equal(referenceSwapDuration(7.02), 7, 'within 0.05 s of a whole second is not rounded up');
  assert.equal(referenceSwapDuration(40), 15, 'H3 makes at most 15 s');
  assert.equal(referenceSwapDuration(undefined), 5);
  assert.equal(maxInputSeconds('minimax-h3-swap'), 15);
  assert.equal(estimateCost('minimax-h3-swap', { duration: 5 }).usd, 0.3, '768p: $0.06/s');
  assert.equal(estimateCost('minimax-h3-swap', { duration: 10, resolution: '2K' }).usd, 1.3);
});

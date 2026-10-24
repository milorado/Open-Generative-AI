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

test('Re-shoot: angle presets, prompts, H3 request and price', async () => {
  const { ANGLE_PRESETS, DEFAULT_ANGLE, RESHOOT_MODEL, anglePreset, reangleFramePrompt, reshootPrompt } = await import('../packages/studio/src/reshoot.js');
  const { toFalInput, getGatewayModel } = await import('../lib/falGateway.js');
  const { estimateCost, costRange } = await import('../packages/studio/src/pricing.js');
  const { kindForEndpoint } = await import('../lib/library/kinds.js');

  const ids = ANGLE_PRESETS.map((p) => p.id);
  assert.equal(new Set(ids).size, ids.length, 'unique preset ids');
  assert.ok(ids.includes(DEFAULT_ANGLE));
  assert.equal(anglePreset('nope').id, DEFAULT_ANGLE, 'unknown ids fall back to the default');

  const frame = reangleFramePrompt('low', 'keep the defibrillator visible');
  assert.match(frame, /low angle.*Same people.*Also: keep the defibrillator visible$/s);
  const shot = reshootPrompt('reverse');
  assert.match(shot, /^Video 1 is a motion reference only/);
  assert.match(shot, /Image 1 shows it: the reverse angle.*Start exactly on Image 1/s);
  assert.doesNotMatch(reshootPrompt('reverse', '', { hasAnchor: false }), /Image 1/, 'no anchor, no Image 1');

  const model = getGatewayModel(RESHOOT_MODEL);
  assert.equal(model.fal.id, 'minimax/h3/reference-to-video');
  const input = toFalInput(model, { prompt: shot, video_url: 'https://a/v.mp4', image_url: 'https://a/f.png', duration: 6 });
  assert.deepEqual(input.reference_video_urls, ['https://a/v.mp4']);
  assert.deepEqual(input.reference_image_urls, ['https://a/f.png']);
  assert.equal(input.duration, 6);
  assert.equal(input.resolution, '768P');
  const noAnchor = toFalInput(model, { prompt: shot, video_url: 'https://a/v.mp4', duration: 5 });
  assert.equal(noAnchor.reference_image_urls, undefined);

  assert.equal(estimateCost(RESHOOT_MODEL, { duration: 5 }).usd, 0.3);
  assert.deepEqual(costRange(RESHOOT_MODEL, { duration: 5 }), { low: 0.3, high: 0.3, capped: false });
  assert.equal(kindForEndpoint(RESHOOT_MODEL), 'video');
});

test('Re-shoot modes: New angle animates the anchor with the described action', async () => {
  const { RESHOOT_MODES, DEFAULT_MODE, RESHOOT_FRAME_MODEL, reshootMode, reshootFromFramePrompt } = await import('../packages/studio/src/reshoot.js');
  const { toFalInput, getGatewayModel } = await import('../lib/falGateway.js');
  const { estimateCost } = await import('../packages/studio/src/pricing.js');

  assert.equal(DEFAULT_MODE, 'frame', 'New angle is the default (it held the angle in testing)');
  assert.equal(reshootMode('frame').model, RESHOOT_FRAME_MODEL);
  assert.equal(reshootMode('nope').id, RESHOOT_MODES[0].id);

  const prompt = reshootFromFramePrompt('low', 'A man gives chest compressions.', 'keep his face visible');
  assert.match(prompt, /^A man gives chest compressions\. The camera stays where this first frame shows it, a low angle.*Also: keep his face visible$/s);

  const model = getGatewayModel(RESHOOT_FRAME_MODEL);
  assert.equal(model.fal.id, 'minimax/h3/image-to-video');
  assert.deepEqual(toFalInput(model, { prompt, image_url: 'https://a/f.png', duration: 5, video_url: 'https://a/v.mp4' }), {
    resolution: '768P', prompt, image_url: 'https://a/f.png', duration: 5,
  }, 'no video goes to image-to-video');
  assert.equal(estimateCost(RESHOOT_FRAME_MODEL, { duration: 5 }).usd, 0.3);
});

test('clip describer: request carries the frames, reply becomes one paragraph', async () => {
  const { buildActionRequest, parseActionReply, ACTION_SYSTEM } = await import('../lib/media/describe.js');
  const frames = [0, 1, 2].map((index) => ({ index, label: `f${index}`, media_type: 'image/jpeg', data: 'AAAA' }));
  const { body } = buildActionRequest(frames, { duration: 5.04 });
  assert.equal(body.system, ACTION_SYSTEM);
  assert.match(ACTION_SYSTEM, /Never mention the camera/);
  const content = body.messages[0].content;
  assert.equal(content.filter((c) => c.type === 'image').length, 3);
  assert.match(content[0].text, /3 frames from one 5 s clip/);
  assert.equal(parseActionReply({ content: [{ type: 'text', text: '  A man\n kneels.  ' }] }), 'A man kneels.');
  assert.throws(() => parseActionReply({ stop_reason: 'refusal', content: [] }), /declined/);
  assert.throws(() => parseActionReply({ content: [] }), /no description/);
});

test('anchor preview: a run pauses until approved; redo starts a fresh anchor', async () => {
  const { anchorAwaitsReview, redoAnchorPatch } = await import('../packages/studio/src/videoParts.js');
  const run = { inputs: { previewAnchor: true, prompt: 'old' }, frameUrl: 'https://f', anchorUrl: 'https://a', anchorRequestId: 'r1', anchorKey: 'k1' };
  assert.equal(anchorAwaitsReview(run), true);
  assert.equal(anchorAwaitsReview({ ...run, anchorApproved: true }), false, 'approved runs go on');
  assert.equal(anchorAwaitsReview({ ...run, anchorUrl: null }), false, 'no anchor (skipped or failed), nothing to review');
  assert.equal(anchorAwaitsReview({ ...run, inputs: { previewAnchor: false } }), false, 'preview off');
  assert.equal(anchorAwaitsReview({ anchorUrl: 'https://a' }), false, 'runs saved before previews existed');

  const patch = redoAnchorPatch(run, { directionKey: 'prompt', direction: 'keep the glasses', key: 'k2' });
  assert.equal(patch.inputs.prompt, 'keep the glasses');
  assert.equal(patch.inputs.previewAnchor, true, 'other inputs kept');
  assert.equal(patch.anchorUrl, null);
  assert.equal(patch.anchorRequestId, null, 'a new request, not a resume of the old one');
  assert.equal(patch.anchorKey, 'k2', 'a new idempotency key, so the gateway really runs it again');
  assert.equal(patch.anchorTries, 2);
  assert.equal(patch.frameUrl, undefined, 'the extracted first frame is kept (not in the patch)');
  assert.equal(redoAnchorPatch(run, { directionKey: 'prompt', key: 'k3' }).inputs.prompt, 'old', 'no new direction keeps the old one');
  assert.equal(redoAnchorPatch({ ...run, anchorTries: 2 }, { directionKey: 'direction', direction: '', key: 'k4' }).anchorTries, 3);
});

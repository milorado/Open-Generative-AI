import test from 'node:test';
import assert from 'node:assert/strict';

import { gatewayModels } from '../packages/studio/src/models.js';
import { getGatewayModel, toFalInput, extractOutputs, encodeRequestId, decodeRequestId } from '../lib/falGateway.js';

// Where each studio-side input lands on the fal side.
function falFieldFor(model, key) {
    if (key === 'aspect_ratio' && model.fal.size === 'image_size') return 'image_size';
    if (key === 'images_list') return model.fal.images;
    return model.fal.rename?.[key] ?? key;
}

test('every catalog input reaches a field the fal model accepts', () => {
    for (const model of Object.values(gatewayModels)) {
        for (const key of Object.keys(model.inputs || {})) {
            assert.ok(model.fal.fields.includes(falFieldFor(model, key)), `${model.id}: input ${key} is dropped`);
        }
        for (const field of [model.imageField, model.lastImageField, model.videoField]) {
            if (!field || field === 'images_list') continue;
            // A single image/video can go into a list field instead (fal.images / fal.videos).
            const target = field === model.imageField && model.fal.images ? model.fal.images
                : field === model.videoField && model.fal.videos ? model.fal.videos : field;
            assert.ok(model.fal.fields.includes(target), `${model.id}: ${field} is dropped`);
        }
        if (model.imageField === 'images_list') assert.ok(model.fal.images, `${model.id}: images_list has no target`);
        if (model.hasPrompt) assert.ok(model.fal.fields.includes(falFieldFor(model, 'prompt')), `${model.id}: prompt is dropped`);
    }
});

test('Hunyuan Foley sends the studio prompt as text_prompt', () => {
    const input = toFalInput(getGatewayModel('hunyuan-foley'), { video_url: 'https://a/v.mp4', prompt: 'rain on a tin roof' });
    assert.deepEqual(input, { video_url: 'https://a/v.mp4', text_prompt: 'rain on a tin roof' });
});

test('LTX 2.5 keeps an integer duration and audio on by default', () => {
    const input = toFalInput(getGatewayModel('ltx-2.5-fast-i2v'), { prompt: 'x', image_url: 'https://a/i.png', duration: '8', resolution: '1080p' });
    assert.deepEqual(input, { generate_audio: true, prompt: 'x', image_url: 'https://a/i.png', duration: 8, resolution: '1080p' });
});

test('Cinema Studio request: resolution is uppercased and empty references are dropped', () => {
    const input = toFalInput(getGatewayModel('nano-banana-pro'), {
        prompt: 'a lighthouse',
        aspect_ratio: '16:9',
        resolution: '2k',
        negative_prompt: 'blurry',
        images_list: [],
    });
    assert.deepEqual(input, { prompt: 'a lighthouse', aspect_ratio: '16:9', resolution: '2K' });
});

test('size-preset models get image_size instead of aspect_ratio', () => {
    const input = toFalInput(getGatewayModel('flux-schnell'), { prompt: 'x', aspect_ratio: '9:16', image_url: null, strength: 0.6 });
    assert.deepEqual(input, { prompt: 'x', image_size: 'portrait_16_9' });
});

test('image edits send images_list as image_urls', () => {
    const input = toFalInput(getGatewayModel('nano-banana-pro-edit'), { prompt: 'x', images_list: ['https://a/1.png', 'https://a/2.png'] });
    assert.deepEqual(input.image_urls, ['https://a/1.png', 'https://a/2.png']);
    assert.equal(input.images_list, undefined);
});

test('Seedance image-to-video: string duration and audio on by default', () => {
    const input = toFalInput(getGatewayModel('seedance-2.5-i2v'), { prompt: 'x', image_url: 'https://a/1.png', duration: 10, resolution: '720p' });
    assert.deepEqual(input, { generate_audio: true, prompt: 'x', image_url: 'https://a/1.png', duration: '10', resolution: '720p' });
});

test('Kling 4 image-to-video keeps an integer duration and start/end frames', () => {
    const input = toFalInput(getGatewayModel('kling-v4-i2v'), { prompt: 'x', start_image_url: 'https://a/s.png', end_image_url: 'https://a/e.png', duration: '15' });
    assert.deepEqual(input, { prompt: 'x', start_image_url: 'https://a/s.png', end_image_url: 'https://a/e.png', duration: 15 });
});

test('Marketing Studio ad maps product/avatar images and clips to reference inputs', () => {
    const input = toFalInput(getGatewayModel('seedance-2.5-reference'), {
        prompt: 'ad', aspect_ratio: '9:16', duration: 5, resolution: '1080p',
        images_list: ['https://a/product.png', 'https://a/avatar.png'], video_files: ['https://a/clip.mp4'],
    });
    assert.deepEqual(input.image_urls, ['https://a/product.png', 'https://a/avatar.png']);
    assert.deepEqual(input.video_urls, ['https://a/clip.mp4']);
    assert.equal(input.duration, '5');
});

test('studio values override catalog defaults', () => {
    const input = toFalInput(getGatewayModel('kling-v3-pro-motion-control'), { video_url: 'v', image_url: 'i', character_orientation: 'video' });
    assert.equal(input.character_orientation, 'video');
});

test('request ids round-trip and unknown models are rejected', () => {
    const id = encodeRequestId('flux-schnell', 'abc-123');
    const decoded = decodeRequestId(id);
    assert.equal(decoded.model.id, 'flux-schnell');
    assert.equal(decoded.falRequestId, 'abc-123');

    const forged = Buffer.from(JSON.stringify({ m: 'toString', r: 'x' })).toString('base64url');
    assert.equal(decodeRequestId(forged), null);
    assert.equal(decodeRequestId('not-base64-json'), null);
});

test('outputs are read from images, video and audio results', () => {
    assert.deepEqual(extractOutputs({ images: [{ url: 'a' }, { url: 'b' }] }), ['a', 'b']);
    assert.deepEqual(extractOutputs({ video: { url: 'v' }, seed: 1 }), ['v']);
    assert.deepEqual(extractOutputs({ audio: { url: 'au' } }), ['au']);
    assert.deepEqual(extractOutputs(null), []);
});

test('HeyGen Avatar IV drops an empty script when audio is given', () => {
    const input = toFalInput(getGatewayModel('heygen-avatar-iv'), { image_url: 'https://a/i.png', audio_url: 'https://a/v.mp3', prompt: '', voice: 'Jenny', caption: true });
    assert.deepEqual(input, { voice: 'Jenny', image_url: 'https://a/i.png', audio_url: 'https://a/v.mp3', caption: true });
});

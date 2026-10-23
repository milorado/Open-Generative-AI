import test from 'node:test';
import assert from 'node:assert/strict';

import { createArkClient, classifyArkError, isBytePlusConfigured, bytePlusModelId, SEEDANCE_25_MODEL, BytePlusError } from '../lib/byteplus/client.js';
import {
    BYTEPLUS_ENDPOINTS,
    toArkTask,
    toGatewayStatus,
    encodeRequestId,
    decodeRequestId,
    isBytePlusRequestId,
    createSlots,
    concurrencyLimit,
} from '../lib/byteplus/seedance.js';
import { submitWithFallback } from '../lib/backendFallback.js';
import { encodeRequestId as encodeFalRequestId } from '../lib/falGateway.js';
import { estimateBytePlusSeedance, estimateCost, PRICES } from '../packages/studio/src/pricing.js';

const MODEL = { model: SEEDANCE_25_MODEL };

test('only the three Seedance 2.5 endpoints run on BytePlus', () => {
    assert.deepEqual([...BYTEPLUS_ENDPOINTS].sort(), ['seedance-2.5', 'seedance-2.5-i2v', 'seedance-2.5-reference']);
    for (const endpoint of BYTEPLUS_ENDPOINTS) assert.ok(PRICES[endpoint], `${endpoint} has a fal price for the fallback`);
});

test('text-to-video maps to a text item and Ark parameters', () => {
    const task = toArkTask('seedance-2.5', { prompt: 'a lighthouse at dusk', aspect_ratio: '9:16', duration: 10, resolution: '1080p' }, MODEL);
    assert.deepEqual(task, {
        model: SEEDANCE_25_MODEL,
        content: [{ type: 'text', text: 'a lighthouse at dusk' }],
        ratio: '9:16',
        duration: 10,
        generate_audio: true,
        watermark: false,
        resolution: '1080p',
    });
});

test('image-to-video sends first/last frames and forces an adaptive ratio', () => {
    const task = toArkTask('seedance-2.5-i2v', { prompt: 'x', image_url: 'https://a/s.png', end_image_url: 'https://a/e.png', aspect_ratio: '16:9', duration: 8 }, MODEL);
    assert.deepEqual(task.content.slice(1), [
        { type: 'image_url', image_url: { url: 'https://a/s.png' }, role: 'first_frame' },
        { type: 'image_url', image_url: { url: 'https://a/e.png' }, role: 'last_frame' },
    ]);
    assert.equal(task.ratio, 'adaptive');
    assert.equal(task.duration, 8);
});

test('reference-to-video sends images and clips as references, never as frames', () => {
    const task = toArkTask('seedance-2.5-reference', {
        prompt: 'ad', aspect_ratio: '9:16', duration: 5, resolution: '720p',
        images_list: ['https://a/p.png', 'https://a/av.png'], video_files: ['https://a/c.mp4'],
    }, MODEL);
    assert.deepEqual(task.content.map((c) => c.role || c.type), ['text', 'reference_image', 'reference_image', 'reference_video']);
    assert.equal(task.content[3].video_url.url, 'https://a/c.mp4');
    assert.equal(task.ratio, '9:16');
});

test('auto aspect and auto duration become adaptive and -1; durations are clamped to 4-30', () => {
    const auto = toArkTask('seedance-2.5', { prompt: 'x', aspect_ratio: 'auto', duration: 'auto' }, MODEL);
    assert.equal(auto.ratio, 'adaptive');
    assert.equal(auto.duration, -1);
    assert.equal(toArkTask('seedance-2.5', { prompt: 'x', duration: 45 }, MODEL).duration, 30);
    assert.equal(toArkTask('seedance-2.5', { prompt: 'x', duration: 2 }, MODEL).duration, 4);
    assert.equal(toArkTask('seedance-2.5', { prompt: 'x', generate_audio: false }, MODEL).generate_audio, false);
    assert.throws(() => toArkTask('kling-v4', { prompt: 'x' }, MODEL), /Not a BytePlus/);
});

test('Ark task states map to the gateway poll shape', () => {
    assert.deepEqual(toGatewayStatus({ status: 'queued' }), { status: 'processing' });
    assert.deepEqual(toGatewayStatus({ status: 'running' }), { status: 'processing' });
    assert.deepEqual(toGatewayStatus({ status: 'succeeded', content: { video_url: 'https://x.volces.com/v.mp4' } }), { status: 'completed', outputs: ['https://x.volces.com/v.mp4'] });
    assert.equal(toGatewayStatus({ status: 'succeeded', content: {} }).status, 'failed');
    assert.deepEqual(toGatewayStatus({ status: 'failed', error: { code: 'InputImageSensitiveContentDetected', message: 'real face' } }), { status: 'failed', error: 'BytePlus: real face' });
    assert.equal(toGatewayStatus({ status: 'expired' }).status, 'failed');
});

test('request ids round-trip and never collide with fal or Higgsfield ids', () => {
    const id = encodeRequestId('seedance-2.5-i2v', 'cgt-20261022-abc');
    assert.ok(isBytePlusRequestId(id));
    assert.deepEqual(decodeRequestId(id), { endpoint: 'seedance-2.5-i2v', taskId: 'cgt-20261022-abc' });
    assert.equal(decodeRequestId(encodeFalRequestId('seedance-2.5', 'x')), null);
    assert.equal(decodeRequestId('hf_abc'), null);
    const foreign = 'bp_' + Buffer.from(JSON.stringify({ m: 'kling-v4', r: 'x' })).toString('base64url');
    assert.equal(decodeRequestId(foreign), null);
    const bad = 'bp_' + Buffer.from(JSON.stringify({ m: 'seedance-2.5', r: '../../x' })).toString('base64url');
    assert.equal(decodeRequestId(bad), null);
    assert.equal(decodeRequestId('bp_not-json'), null);
});

test('concurrency slots cap running tasks and expire stale ones', () => {
    let now = 0;
    const slots = createSlots({ limit: 3, now: () => now });
    ['a', 'b', 'c'].forEach((id) => slots.take(id));
    assert.equal(slots.available(), false);
    slots.release('b');
    assert.equal(slots.available(), true);
    slots.take('d');
    now = 2 * 60 * 60 * 1000;
    assert.equal(slots.count(), 0);
    assert.equal(concurrencyLimit({}), 3);
    assert.equal(concurrencyLimit({ BYTEPLUS_MAX_CONCURRENCY: '10' }), 10);
    assert.equal(concurrencyLimit({ BYTEPLUS_MAX_CONCURRENCY: 'x' }), 3);
});

test('the Ark client sends bearer auth and the task body, and maps errors', async () => {
    const calls = [];
    const ok = (body) => ({ ok: true, status: 200, text: async () => JSON.stringify(body) });
    const client = createArkClient({ apiKey: 'k1', baseUrl: 'https://ark.example/api/v3/', fetchImpl: async (url, init) => { calls.push({ url, init }); return ok({ id: 'cgt-1' }); } });
    assert.equal(await client.createTask({ model: 'm', content: [] }), 'cgt-1');
    assert.equal(calls[0].url, 'https://ark.example/api/v3/contents/generations/tasks');
    assert.equal(calls[0].init.headers.Authorization, 'Bearer k1');
    assert.deepEqual(JSON.parse(calls[0].init.body), { model: 'm', content: [] });

    const failing = (status, body) => createArkClient({ apiKey: 'k', fetchImpl: async () => ({ ok: false, status, text: async () => JSON.stringify(body) }) });
    await assert.rejects(failing(401, { error: { message: 'bad key' } }).getTask('t'), (e) => e instanceof BytePlusError && e.httpStatus === 502);
    await assert.rejects(failing(429, { error: { message: 'busy' } }).getTask('t'), (e) => e.httpStatus === 429 && e.retryable);
    await assert.rejects(failing(400, { error: { code: 'InvalidParameter', message: 'ratio' } }).createTask({}), (e) => e.httpStatus === 400 && e.code === 'InvalidParameter');
    const offline = createArkClient({ apiKey: 'k', fetchImpl: async () => { throw new Error('ECONNRESET'); } });
    await assert.rejects(offline.getTask('t'), (e) => e.httpStatus === 502 && e.retryable);
    assert.throws(() => createArkClient({ apiKey: '' }), (e) => e.httpStatus === 503);
    assert.equal(classifyArkError(503, null).retryable, true);
});

test('BytePlus stays off until a key is set; the model id can be overridden', () => {
    assert.equal(isBytePlusConfigured({}), false);
    assert.equal(isBytePlusConfigured({ BYTEPLUS_API_KEY: ' ' }), false);
    assert.equal(isBytePlusConfigured({ BYTEPLUS_API_KEY: 'k' }), true);
    assert.equal(bytePlusModelId({}), SEEDANCE_25_MODEL);
    assert.equal(bytePlusModelId({ BYTEPLUS_SEEDANCE_MODEL: 'dreamina-seedance-2-5-x' }), 'dreamina-seedance-2-5-x');
});

test('BytePlus prices match its token formula and undercut fal', () => {
    assert.equal(estimateBytePlusSeedance('seedance-2.5', { duration: 10, resolution: '720p' }).usd, 2.3112);
    assert.equal(estimateBytePlusSeedance('seedance-2.5', { duration: 10, resolution: '1080p' }).usd, 5.6862);
    assert.equal(estimateBytePlusSeedance('seedance-2.5', { duration: 10, resolution: '480p' }).usd, 1.0281);
    const withVideo = estimateBytePlusSeedance('seedance-2.5-reference', { duration: 5, resolution: '720p', video_files: ['x'] });
    assert.match(withVideo.basis, /30s input video/);
    assert.equal(estimateBytePlusSeedance('seedance-2.5-reference', { duration: 5, resolution: '720p', video_files: ['x'] }, { inputVideoSeconds: 5 }).usd, 1.3824);
    assert.match(estimateBytePlusSeedance('seedance-2.5-i2v', {}).basis, /5s @ 720p/);
    assert.equal(estimateBytePlusSeedance('kling-v4', {}).usd, null);
    for (const resolution of ['480p', '720p', '1080p']) {
        const bp = estimateBytePlusSeedance('seedance-2.5', { duration: 10, resolution }).usd;
        const fal = estimateCost('seedance-2.5', { duration: 10, resolution }).usd;
        assert.ok(bp < fal, `${resolution}: BytePlus ${bp} should be below fal ${fal}`);
    }
});

test('fallback: busy or refusing preferred backends hand the request on', async () => {
    const backend = (name, extra = {}) => ({ name, configured: () => true, ...extra });
    const tried = [];
    const attempt = (results) => async (b) => { tried.push(b.name); return results[b.name]; };

    // Refused submit -> next backend.
    let res = await submitWithFallback(
        [backend('byteplus', { fallbackOnError: true }), backend('fal')],
        attempt({ byteplus: { ok: false, response: 'bp-error', error: new Error('x') }, fal: { ok: true, response: 'fal-ok' } }),
    );
    assert.equal(res, 'fal-ok');
    assert.deepEqual(tried, ['byteplus', 'fal']);

    // Busy -> skipped without an attempt.
    tried.length = 0;
    res = await submitWithFallback([backend('byteplus', { busy: () => true }), backend('fal')], attempt({ fal: { ok: true, response: 'fal-ok' } }));
    assert.equal(res, 'fal-ok');
    assert.deepEqual(tried, ['fal']);

    // A final answer (e.g. a 402 spend refusal) is returned as-is.
    tried.length = 0;
    res = await submitWithFallback([backend('byteplus', { fallbackOnError: true }), backend('fal')], attempt({ byteplus: { ok: true, response: '402' } }));
    assert.equal(res, '402');
    assert.deepEqual(tried, ['byteplus']);

    // Fallback target not configured -> the preferred backend's error is returned.
    res = await submitWithFallback(
        [backend('byteplus', { fallbackOnError: true }), backend('fal', { configured: () => false })],
        attempt({ byteplus: { ok: false, response: 'bp-error', error: new Error('x') } }),
    );
    assert.equal(res, 'bp-error');

    // The last candidate is always tried even when busy.
    res = await submitWithFallback([backend('fal', { busy: () => true })], attempt({ fal: { ok: true, response: 'fal-ok' } }));
    assert.equal(res, 'fal-ok');
});

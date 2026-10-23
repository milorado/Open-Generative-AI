import test from 'node:test';
import assert from 'node:assert/strict';

import { createArkClient, classifyArkError, describeArkError, isBytePlusConfigured, bytePlusModelId, safetyIdentifier, SEEDANCE_25_MODEL, BytePlusError, isFaceBlock, FACE_BLOCK_HELP } from '../lib/byteplus/client.js';
import { toArkImageRequest, estimateBytePlusImage, encodeImageRequestId, decodeImageRequestId, imageUrlFrom } from '../lib/byteplus/seedream.js';
import { bytePlusT2iModels } from '../packages/studio/src/bytePlusModels.js';
import {
    BYTEPLUS_ENDPOINTS,
    toArkTask,
    toGatewayStatus,
    encodeRequestId,
    decodeRequestId,
    isBytePlusRequestId,
    createSlots,
    concurrencyLimit,
    queuesWhenBusy,
    requiresBytePlus,
    isBytePlusOnlyUrl,
    hasVideoInput,
    TASK_EXPIRES_AFTER_S,
} from '../lib/byteplus/seedance.js';
import { submitWithFallback } from '../lib/backendFallback.js';
import { encodeRequestId as encodeFalRequestId } from '../lib/falGateway.js';
import { estimateBytePlusSeedance, bytePlusSeedanceUsd, estimateCost, PRICES } from '../packages/studio/src/pricing.js';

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
        return_last_frame: true,
        execution_expires_after: TASK_EXPIRES_AFTER_S,
        resolution: '1080p',
    });
    assert.equal(TASK_EXPIRES_AFTER_S, 3 * 60 * 60);
    const tagged = toArkTask('seedance-2.5', { prompt: 'x' }, { ...MODEL, safetyIdentifier: 'abc' });
    assert.equal(tagged.safety_identifier, 'abc');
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
    assert.equal(toArkTask('seedance-2.5', { prompt: 'x', duration: -1 }, MODEL).duration, -1);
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
    assert.deepEqual(decodeRequestId(id), { endpoint: 'seedance-2.5-i2v', taskId: 'cgt-20261022-abc', videoInput: false });
    assert.equal(decodeRequestId(encodeRequestId('seedance-2.5-reference', 'cgt-1', { videoInput: true })).videoInput, true);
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
    assert.equal(slots.count(), 3, 'a queued task can outlive an hour');
    now = TASK_EXPIRES_AFTER_S * 1000 + 1;
    assert.equal(slots.count(), 0);
    assert.equal(queuesWhenBusy({}), true);
    assert.equal(queuesWhenBusy({ BYTEPLUS_WHEN_BUSY: 'fal' }), false);
    assert.equal(concurrencyLimit({}), 3);
    assert.equal(concurrencyLimit({ BYTEPLUS_MAX_CONCURRENCY: '10' }), 10);
    assert.equal(concurrencyLimit({ BYTEPLUS_MAX_CONCURRENCY: 'x' }), 3);
});

test('finished tasks report what Ark billed; failures explain the error code', () => {
    const done = toGatewayStatus({ status: 'succeeded', resolution: '720p', content: { video_url: 'https://x.volces.com/v.mp4' }, usage: { completion_tokens: 216000 } });
    assert.deepEqual(done.usage, { tokens: 216000, usd: bytePlusSeedanceUsd(216000, { resolution: '720p' }) });
    assert.equal(bytePlusSeedanceUsd(1e6, { resolution: '720p' }), 10.7);
    assert.equal(bytePlusSeedanceUsd(1e6, { resolution: '1080p', videoInput: true }), 7);
    assert.equal(bytePlusSeedanceUsd(1e6, {}), 11.7, 'unknown resolution prices at the 1080p rate');
    assert.equal(toGatewayStatus({ status: 'succeeded', resolution: '720p', content: { video_url: 'https://x.volces.com/v.mp4' }, usage: { completion_tokens: 1e6 } }, { videoInput: true }).usage.usd, 6.4);
    assert.equal(toGatewayStatus({ status: 'succeeded', content: { video_url: 'https://x.volces.com/v.mp4' } }).usage, undefined);
    const moderated = toGatewayStatus({ status: 'failed', error: { code: 'OutputVideoSensitiveContentDetected', message: 'blocked' } });
    assert.match(moderated.error, /wasn't billed/);
    assert.match(toGatewayStatus({ status: 'expired' }).error, /expired.*not billed/);
    assert.match(describeArkError('InputImageSensitiveContentDetected.PolicyViolation', 'x'), /copyright/);
    assert.equal(hasVideoInput({ content: [{ role: 'reference_video' }] }), true);
    assert.equal(hasVideoInput({ content: [{ role: 'reference_image' }] }), false);
});

test('Ark errors are classed by error code: account problems, busy, content', () => {
    const err = (status, code, message = 'x') => classifyArkError(status, { error: { code, message } });
    for (const code of ['SetLimitExceeded', 'ModelNotOpen', 'AccountOverdueError', 'AccessDenied', 'AuthenticationError', 'InvalidEndpointOrModel.NotFound']) {
        const e = err(code === 'SetLimitExceeded' ? 429 : 403, code);
        assert.equal(e.httpStatus, 502, code);
        assert.equal(e.retryable, false, code);
        assert.match(e.message, /account problem/, code);
    }
    assert.equal(err(429, 'QuotaExceeded', 'Your account [a] has exhausted its free trial quota for the [m] model.').httpStatus, 502);
    for (const code of ['QuotaExceeded', 'ServerOverloaded', 'RequestBurstTooFast', 'InflightBatchsizeExceeded', 'RateLimitExceeded.EndpointRPMExceeded', 'ModelAccountRpmRateLimitExceeded']) {
        const e = err(429, code, 'The request has exceeded the quota.');
        assert.equal(e.httpStatus, 429, code);
        assert.equal(e.retryable, true, code);
    }
    assert.match(err(400, 'InputVideoSensitiveContentDetected.PolicyViolation').message, /copyright/);
    assert.equal(err(400, 'InputVideoSensitiveContentDetected.PolicyViolation').httpStatus, 400);
});

test('the safety identifier is a fixed 32-character hash per deployment', () => {
    const a = safetyIdentifier({});
    assert.match(a, /^[0-9a-f]{32}$/);
    assert.equal(safetyIdentifier({}), a);
    assert.notEqual(safetyIdentifier({ BYTEPLUS_SAFETY_ID: 'life-safe' }), a);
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
    const cancels = [];
    await createArkClient({ apiKey: 'k', fetchImpl: async (url, init) => { cancels.push([init.method, url]); return ok({}); } }).cancelTask('cgt-9');
    assert.deepEqual(cancels, [['DELETE', `${'https://ark.ap-southeast.bytepluses.com/api/v3'}/contents/generations/tasks/cgt-9`]]);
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

test('finished Seedance tasks also return their last frame (a trusted face source)', () => {
    assert.deepEqual(
        toGatewayStatus({ status: 'succeeded', content: { video_url: 'https://a.volces.com/v.mp4', last_frame_url: 'https://a.volces.com/f.png' } }),
        { status: 'completed', outputs: ['https://a.volces.com/v.mp4', 'https://a.volces.com/f.png'] },
    );
});

test('asset:// and BytePlus originals pin a request to BytePlus', () => {
    assert.ok(isBytePlusOnlyUrl('asset://asset-123'));
    assert.ok(isBytePlusOnlyUrl('https://ark-content-generation-ap-southeast-1.tos-ap-southeast-1.volces.com/x.png'));
    assert.ok(!isBytePlusOnlyUrl('https://v3.fal.media/files/x.png'));
    assert.ok(!isBytePlusOnlyUrl('http://evil.volces.com/x.png'));
    assert.ok(!isBytePlusOnlyUrl('https://volces.com.evil.io/x.png'));
    assert.ok(requiresBytePlus({ prompt: 'x', images_list: ['https://v3.fal.media/a.png', 'asset://asset-1'] }));
    assert.ok(requiresBytePlus({ image_url: 'https://x.tos-ap-southeast-1.volces.com/f.png' }));
    assert.ok(!requiresBytePlus({ prompt: 'x', image_url: 'https://v3.fal.media/a.png' }));
    // asset:// passes through the fal-shaped mapping untouched.
    const task = toArkTask('seedance-2.5-reference', { prompt: 'x', images_list: ['asset://asset-1'] }, MODEL);
    assert.equal(task.content[1].image_url.url, 'asset://asset-1');
});

test('face blocks get a clear explanation and no fal fallback', async () => {
    assert.ok(isFaceBlock('InputImageSensitiveContentDetected.PrivacyInformation'));
    assert.ok(isFaceBlock('InputVideoSensitiveContentDetected.PrivacyInformation'));
    assert.ok(!isFaceBlock('InputImageSensitiveContentDetected'));
    const error = classifyArkError(400, { error: { code: 'InputImageSensitiveContentDetected.PrivacyInformation', message: 'The input image may contain real person.' } });
    assert.equal(error.httpStatus, 400);
    assert.ok(error.message.startsWith(FACE_BLOCK_HELP));
    assert.match(error.message, /may contain real person/);

    const tried = [];
    const backends = [
        { name: 'byteplus', configured: () => true, fallbackOnError: (e) => !isFaceBlock(e?.code) },
        { name: 'fal', configured: () => true },
    ];
    const res = await submitWithFallback(backends, async (b) => { tried.push(b.name); return b.name === 'byteplus' ? { ok: false, response: 'face-help', error } : { ok: true, response: 'fal' }; });
    assert.equal(res, 'face-help');
    assert.deepEqual(tried, ['byteplus']);
});

test('pinned requests never move to another backend', async () => {
    const pinned = { name: 'byteplus', configured: () => true, fallbackOnError: true, pins: () => true };
    const fal = { name: 'fal', configured: () => true };
    let res = await submitWithFallback([{ ...pinned, busy: () => true }, fal], async () => ({ ok: true, response: 'ran' }), { payload: {}, busyResponse: () => 'busy-429' });
    assert.equal(res, 'busy-429');
    const tried = [];
    res = await submitWithFallback([pinned, fal], async (b) => { tried.push(b.name); return { ok: false, response: 'bp-error', error: new Error('x') }; }, { payload: {} });
    assert.equal(res, 'bp-error');
    assert.deepEqual(tried, ['byteplus']);
});

test('Seedream trusted-face requests are text-only with the 1.5K size for the ratio', () => {
    assert.deepEqual(bytePlusT2iModels.map((m) => m.endpoint), ['bp-seedream-5-pro', 'bp-seedream-5-flash']);
    const req = toArkImageRequest('bp-seedream-5-pro', { prompt: 'portrait of an invented paramedic', aspect_ratio: '9:16', images_list: ['https://x/ref.png'] });
    assert.deepEqual(req, {
        model: 'dola-seedream-5-0-pro-260628',
        prompt: 'portrait of an invented paramedic',
        size: '1152x2048',
        sequential_image_generation: 'disabled',
        response_format: 'url',
        watermark: false,
    });
    assert.equal(toArkImageRequest('bp-seedream-5-flash', { prompt: 'x', aspect_ratio: '5:7' }).size, '1152x2048');
    assert.throws(() => toArkImageRequest('bp-seedream-5-pro', { prompt: ' ' }), /prompt is required/);
    assert.equal(estimateBytePlusImage('bp-seedream-5-pro').usd, 0.045);
    assert.equal(estimateBytePlusImage('bp-seedream-5-flash').usd, 0.018);
});

test('Seedream image ids carry the image URL and only accept BytePlus storage', () => {
    const url = 'https://ark-content-generation-ap-southeast-1.tos-ap-southeast-1.volces.com/img.jpeg';
    const id = encodeImageRequestId('bp-seedream-5-pro', url);
    assert.deepEqual(decodeImageRequestId(id), { endpoint: 'bp-seedream-5-pro', url });
    assert.equal(decodeImageRequestId(encodeImageRequestId('bp-seedream-5-pro', 'https://evil.example/x.png')), null);
    assert.equal(decodeImageRequestId(encodeImageRequestId('seedance-2.5', url)), null);
    assert.equal(decodeRequestId(id), null); // not a Seedance task id
    assert.equal(imageUrlFrom({ data: [{ url, size: '1152x2048' }] }), url);
    assert.throws(() => imageUrlFrom({ data: [{ error: { message: 'blocked' } }] }), /blocked/);
});

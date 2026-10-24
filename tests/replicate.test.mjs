import test from 'node:test';
import assert from 'node:assert/strict';

import { createReplicateClient, classifyReplicateError, isReplicateConfigured, ReplicateError } from '../lib/replicate/client.js';
import {
    REPLICATE_ENDPOINTS,
    REPLICATE_MEDIA_HOSTS,
    toReplicateRequest,
    toGatewayStatus,
    encodeRequestId,
    decodeRequestId,
    isReplicateRequestId,
} from '../lib/replicate/models.js';
import { hostMatches } from '../lib/library/copy.js';
import { decodeRequestId as decodeFalRequestId, encodeRequestId as encodeFalRequestId } from '../lib/falGateway.js';
import { decodeRequestId as decodeBytePlusRequestId } from '../lib/byteplus/seedance.js';
import { estimateReplicate, estimateCost, REPLICATE_PRICES, PRICES } from '../packages/studio/src/pricing.js';
import { HEYGEN_LANGUAGES } from '../packages/studio/src/models.js';

test('every Replicate endpoint is a catalog model with a fal price to fall back on', () => {
    assert.deepEqual([...REPLICATE_ENDPOINTS].sort(), Object.keys(REPLICATE_PRICES).sort());
    for (const endpoint of REPLICATE_ENDPOINTS) assert.ok(PRICES[endpoint], endpoint);
});

test('LTX-2.5 fast maps frames, tiers and durations, and leaves what Replicate lacks to fal', () => {
    assert.deepEqual(toReplicateRequest('ltx-2.5-fast-i2v', {
        prompt: 'a lighthouse', image_url: 'https://v3.fal.media/a.png', end_image_url: 'https://v3.fal.media/b.png',
        aspect_ratio: '9:16', duration: 8, resolution: '1440p',
    }), {
        model: 'lightricks/ltx-2.5-fast',
        input: { prompt: 'a lighthouse', image: 'https://v3.fal.media/a.png', last_frame_image: 'https://v3.fal.media/b.png', resolution: '2k', duration: 8, aspect_ratio: '9:16', generate_audio: true },
    });
    assert.equal(toReplicateRequest('ltx-2.5-fast', { prompt: 'x', resolution: '2160p', duration: 6 }).input.resolution, '4k');
    assert.equal(toReplicateRequest('ltx-2.5-fast-i2v', { prompt: 'x', image_url: 'https://a/i.png', aspect_ratio: 'auto' }), null, "no 'auto' ratio on Replicate");
    assert.equal(toReplicateRequest('ltx-2.5-fast', { prompt: 'x', resolution: '1440p', duration: 16 }), null, 'over 10 s only at 720p/1080p');
    assert.equal(toReplicateRequest('ltx-2.5-fast-i2v', { prompt: 'x' }), null, 'image-to-video needs an image');
});

test('FLUX.3 and Nano Banana 2.1 map references, ratios and resolution', () => {
    const flux = toReplicateRequest('flux-3-edit', { prompt: 'swap', images_list: ['https://a/1.png', 'https://a/2.png'], aspect_ratio: 'auto', resolution: '2k' });
    assert.deepEqual(flux, { model: 'black-forest-labs/flux-3-image', input: { prompt: 'swap', images: ['https://a/1.png', 'https://a/2.png'], aspect_ratio: 'auto', resolution: '2k', grounding: false, output_format: 'png' } });
    assert.equal(toReplicateRequest('flux-3-edit', { prompt: 'x' }), null);
    assert.equal(toReplicateRequest('flux-3-edit', { prompt: 'x', images_list: Array.from({ length: 11 }, (_, i) => `https://a/${i}.png`) }), null);

    const nano = toReplicateRequest('nano-banana-2.1-edit', { prompt: 'p', images_list: ['https://a/1.png'], aspect_ratio: 'auto', resolution: '4k', seed: 7 });
    assert.deepEqual(nano.input, { prompt: 'p', image_input: ['https://a/1.png'], aspect_ratio: 'match_input_image', resolution: '4K', output_format: 'png' });
    assert.equal(toReplicateRequest('nano-banana-2.1', { prompt: 'p', aspect_ratio: '16:9', resolution: '1k' }).input.aspect_ratio, '16:9');
});

test('Kling motion control picks std/pro by endpoint; HeyGen translate runs in precision mode', () => {
    const payload = { prompt: 'dance', image_url: 'https://a/c.png', video_url: 'https://a/m.mp4', character_orientation: 'video' };
    assert.deepEqual(toReplicateRequest('kling-v3-pro-motion-control', payload).input, { prompt: 'dance', image: 'https://a/c.png', video: 'https://a/m.mp4', character_orientation: 'video', mode: 'pro' });
    assert.equal(toReplicateRequest('kling-v3-standard-motion-control', payload).input.mode, 'std');
    assert.equal(toReplicateRequest('kling-v3-pro-motion-control', { image_url: 'https://a/c.png' }), null);
    assert.deepEqual(toReplicateRequest('heygen-translate', { video_url: 'https://a/v.mp4', output_language: 'French (Canada)' }), {
        model: 'heygen/video-translate',
        input: { video: 'https://a/v.mp4', output_language: 'French (Canada)', mode: 'precision' },
    });
    assert.ok(HEYGEN_LANGUAGES.includes('French (Canada)'));
    assert.equal(toReplicateRequest('kling-v4', { prompt: 'x' }), null);
});

test('prediction states map to the gateway poll shape', () => {
    assert.deepEqual(toGatewayStatus({ status: 'starting' }), { status: 'processing' });
    assert.deepEqual(toGatewayStatus({ status: 'processing' }), { status: 'processing' });
    assert.deepEqual(toGatewayStatus({ status: 'succeeded', output: 'https://replicate.delivery/x/out.mp4' }), { status: 'completed', outputs: ['https://replicate.delivery/x/out.mp4'] });
    assert.deepEqual(toGatewayStatus({ status: 'succeeded', output: ['https://a.replicate.delivery/1.png', null] }).outputs, ['https://a.replicate.delivery/1.png']);
    assert.equal(toGatewayStatus({ status: 'succeeded', output: null }).status, 'failed');
    assert.deepEqual(toGatewayStatus({ status: 'failed', error: 'NSFW' }), { status: 'failed', error: 'Replicate: NSFW' });
    assert.equal(toGatewayStatus({ status: 'aborted' }).status, 'failed');
    assert.equal(toGatewayStatus({ status: 'canceled' }).status, 'failed');
});

test('request ids round-trip and never collide with fal or BytePlus ids', () => {
    const id = encodeRequestId('flux-3', 'abc123xyz');
    assert.ok(isReplicateRequestId(id));
    assert.deepEqual(decodeRequestId(id), { endpoint: 'flux-3', predictionId: 'abc123xyz' });
    assert.equal(decodeFalRequestId(id), null);
    assert.equal(decodeBytePlusRequestId(id), null);
    assert.equal(decodeRequestId(encodeFalRequestId('flux-3', 'x')), null);
    assert.equal(decodeRequestId('rp_' + Buffer.from(JSON.stringify({ m: 'kling-v4', r: 'x' })).toString('base64url')), null);
    assert.equal(decodeRequestId('rp_' + Buffer.from(JSON.stringify({ m: 'flux-3', r: '../x' })).toString('base64url')), null);
    assert.equal(decodeRequestId('rp_junk'), null);
});

test('Replicate outputs are copied from replicate.delivery and its subdomains only', () => {
    assert.ok(hostMatches('replicate.delivery', REPLICATE_MEDIA_HOSTS));
    assert.ok(hostMatches('tjzk.replicate.delivery', REPLICATE_MEDIA_HOSTS));
    assert.ok(!hostMatches('replicate.delivery.evil.com', REPLICATE_MEDIA_HOSTS));
    assert.ok(!hostMatches('fal.media', REPLICATE_MEDIA_HOSTS));
});

test('Replicate prices undercut fal for the same request', () => {
    const cases = [
        ['ltx-2.5-fast', { resolution: '1080p', duration: 10 }, 0.6],
        ['ltx-2.5-fast-i2v', { resolution: '720p', duration: 6 }, 0.18],
        ['flux-3', { resolution: '2k' }, 0.05],
        ['flux-3-edit', { resolution: '1k', images_list: ['a', 'b', 'c'] }, 0.024],
        ['nano-banana-2.1', { resolution: '1k' }, 0.0336],
        ['kling-v3-pro-motion-control', {}, 1.2],
        ['kling-v3-standard-motion-control', {}, 0.7],
        ['heygen-translate', {}, 32.016],
    ];
    for (const [endpoint, params, usd] of cases) {
        const replicate = estimateReplicate(endpoint, params);
        assert.equal(replicate.usd, usd, endpoint);
        assert.match(replicate.basis, /^Replicate: /);
        assert.ok(replicate.usd < estimateCost(endpoint, params).usd, `${endpoint} is cheaper on Replicate`);
    }
    assert.deepEqual(estimateReplicate('kling-v4', {}), { usd: null, basis: 'unknown' });
    assert.equal(REPLICATE_PRICES['flux-3'].checked, '2026-10-23');
});

test('the Replicate client sends bearer auth and the input, and maps errors', async () => {
    const calls = [];
    const ok = (body) => ({ ok: true, status: 201, text: async () => JSON.stringify(body) });
    const client = createReplicateClient({ token: 't1', baseUrl: 'https://api.example/v1/', fetchImpl: async (url, init) => { calls.push({ url, init }); return ok({ id: 'p1', status: 'starting' }); } });
    assert.equal((await client.createPrediction('lightricks/ltx-2.5-fast', { prompt: 'x' })).id, 'p1');
    assert.equal(calls[0].url, 'https://api.example/v1/models/lightricks/ltx-2.5-fast/predictions');
    assert.equal(calls[0].init.headers.Authorization, 'Bearer t1');
    assert.deepEqual(JSON.parse(calls[0].init.body), { input: { prompt: 'x' } });
    await client.getPrediction('p1');
    assert.equal(calls[1].url, 'https://api.example/v1/predictions/p1');
    await client.cancelPrediction('p1');
    assert.deepEqual([calls[2].init.method, calls[2].url], ['POST', 'https://api.example/v1/predictions/p1/cancel']);

    const failing = (status, body) => createReplicateClient({ token: 't', fetchImpl: async () => ({ ok: false, status, text: async () => JSON.stringify(body) }) });
    await assert.rejects(failing(401, { title: 'Unauthenticated', detail: 'bad token' }).getPrediction('p'), (e) => e instanceof ReplicateError && e.httpStatus === 502);
    await assert.rejects(failing(402, { detail: 'You have insufficient credit' }).getPrediction('p'), (e) => e.httpStatus === 502 && /billing/.test(e.message));
    await assert.rejects(failing(429, { detail: 'slow down' }).getPrediction('p'), (e) => e.httpStatus === 429 && e.retryable);
    await assert.rejects(failing(422, { detail: 'invalid input' }).createPrediction('a/b', {}), (e) => e.httpStatus === 400);
    const offline = createReplicateClient({ token: 't', fetchImpl: async () => { throw new Error('ECONNRESET'); } });
    await assert.rejects(offline.getPrediction('p'), (e) => e.httpStatus === 502 && e.retryable);
    assert.throws(() => createReplicateClient({ token: '' }), (e) => e.httpStatus === 503);
    assert.equal(classifyReplicateError(503, null).retryable, true);
});

test('Replicate stays off until a token is set', () => {
    assert.equal(isReplicateConfigured({}), false);
    assert.equal(isReplicateConfigured({ REPLICATE_API_TOKEN: '  ' }), false);
    assert.equal(isReplicateConfigured({ REPLICATE_API_TOKEN: 'r8_x' }), true);
});

test('re-host cache: reuse the fal copies the Library recorded, never Replicate links', async () => {
    const { recordedRehost } = await import('../lib/replicate/rehost.js');
    const fal = [{ url: 'https://v3b.fal.media/files/b/x/a.png' }, { url: 'https://v3b.fal.media/files/b/x/b.png' }];
    assert.deepEqual(recordedRehost(fal, 2), ['https://v3b.fal.media/files/b/x/a.png', 'https://v3b.fal.media/files/b/x/b.png']);
    assert.equal(recordedRehost(fal, 3), null, 'a different number of outputs: re-host again');
    assert.equal(recordedRehost([], 1), null, 'nothing recorded yet');
    assert.equal(recordedRehost(null, 1), null);
    assert.equal(recordedRehost([{ url: 'https://replicate.delivery/xezq/out.png' }], 1), null, 're-hosting failed last time: try again');
    assert.equal(recordedRehost([{ url: '' }], 1), null);
});

test('a finished, recorded Replicate job is answered from the Library', async () => {
    const { recordedResult } = await import('../lib/replicate/rehost.js');
    const rows = [{ url: 'https://v3b.fal.media/files/b/x/a.png' }];
    const lib = (status, out = rows) => ({ jobByRequestId: () => (status ? { status } : null), outputsForRequest: () => out });
    assert.deepEqual(recordedResult(lib('completed'), 'rp_x'), { status: 'completed', outputs: ['https://v3b.fal.media/files/b/x/a.png'] });
    assert.equal(recordedResult(lib('running'), 'rp_x'), null, 'still running: ask Replicate');
    assert.equal(recordedResult(lib(null), 'rp_x'), null, 'unknown job');
    assert.equal(recordedResult(lib('completed', [{ url: 'https://replicate.delivery/a.png' }]), 'rp_x'), null, 'not re-hosted yet');
    assert.equal(recordedResult(lib('completed', []), 'rp_x'), null);
    assert.equal(recordedResult(null, 'rp_x'), null);
});

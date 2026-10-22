import test from 'node:test';
import assert from 'node:assert/strict';

import { higgsfieldGatewayModels, higgsfieldModels, higgsfieldT2iModels, higgsfieldRecastModels } from '../packages/studio/src/higgsfieldModels.js';
import { gatewayModels as falGatewayModels } from '../packages/studio/src/models.js';
import { decodeRequestId as decodeFalRequestId, encodeRequestId as encodeFalRequestId } from '../lib/falGateway.js';
import {
    getHiggsfieldModel, isHiggsfieldEndpoint, toHiggsfieldInput, extractOutputs, toGatewayStatus,
    encodeRequestId, decodeRequestId, isHiggsfieldRequestId, submitHiggsfield, pollHiggsfield,
} from '../lib/higgsfield/gateway.js';
import {
    createHiggsfieldClient, getCredentials, isHiggsfieldConfigured, classifyHttpError, higgsfieldErrorResponse,
    HiggsfieldError, HiggsfieldAuthError, HiggsfieldCreditsError, HiggsfieldValidationError, HiggsfieldRateLimitError,
    HiggsfieldNotFoundError, HiggsfieldUnavailableError, HiggsfieldConfigError,
} from '../lib/higgsfield/client.js';

const UUID = 'd7e6c0f3-6699-4f6c-bb45-2ad7fd9158ff';
const CREDS = { keyId: 'kid', secret: 'sec' };

// A fetch double: answers from a queue of { status, body, headers } and records calls.
function mockFetch(...responses) {
    const calls = [];
    const fn = async (url, init = {}) => {
        calls.push({ url, ...init, headers: init.headers || {}, body: init.body });
        const next = responses.length > 1 ? responses.shift() : responses[0];
        if (next instanceof Error) throw next;
        const { status = 200, body, headers = {} } = next;
        const text = body === undefined ? '' : (typeof body === 'string' ? body : JSON.stringify(body));
        return {
            ok: status >= 200 && status < 300,
            status,
            headers: { get: (k) => headers[k] ?? headers[k.toLowerCase()] ?? null },
            text: async () => text,
        };
    };
    fn.calls = calls;
    return fn;
}
const client = (fetch, extra = {}) => createHiggsfieldClient({ credentials: CREDS, fetch, sleep: async () => {}, ...extra });

// ─── Catalog ─────────────────────────────────────────────────────────────────

// Where each studio-side input lands on the Higgsfield side.
function hfFieldFor(model, key) {
    if (key === 'images_list' || key === 'image_url') return model.hf.images ?? model.hf.image;
    if (key === 'videos_list') return model.hf.videos;
    return model.hf.rename?.[key] ?? key;
}

test('every catalog input reaches a field the Higgsfield model accepts', () => {
    for (const model of higgsfieldModels) {
        if (model.hf.lifecycle === 'custom-reference') continue; // checked separately below
        for (const key of Object.keys(model.inputs || {})) {
            assert.ok(model.hf.fields.includes(hfFieldFor(model, key)), `${model.id}: input ${key} is dropped`);
        }
        for (const field of [model.imageField, model.lastImageField, model.videoField]) {
            if (!field) continue;
            assert.ok(model.hf.fields.includes(hfFieldFor(model, field)), `${model.id}: ${field} is dropped`);
        }
        if (model.hasPrompt) assert.ok(model.hf.fields.includes('prompt'), `${model.id}: prompt is dropped`);
        for (const key of Object.keys(model.hf.defaults || {})) assert.ok(model.hf.fields.includes(key), `${model.id}: default ${key} is dropped`);
        for (const key of model.hf.auto || []) assert.equal(model.inputs[key]?.default, 'auto', `${model.id}: ${key} should default to auto`);
    }
});

test('catalog entries have the models.js shape, hf- endpoints and a doc link', () => {
    const ids = new Set();
    for (const model of higgsfieldModels) {
        assert.ok(!ids.has(model.id), `duplicate id ${model.id}`);
        ids.add(model.id);
        assert.ok(model.endpoint.startsWith('hf-'), `${model.id}: endpoint must be hf- prefixed`);
        assert.equal(model.provider, 'higgsfield');
        assert.equal(model.provider_name, 'Higgsfield');
        assert.ok(model.name && model.family, `${model.id}: name/family`);
        assert.ok(model.hf.path && !model.hf.path.startsWith('/'), `${model.id}: path`);
        assert.ok(model.hf.doc.startsWith('https://docs.higgsfield.ai/docs/models/'), `${model.id}: doc url`);
        assert.equal(model.fal, undefined, `${model.id}: must not carry a fal block`);
        assert.ok(!Object.hasOwn(falGatewayModels, model.endpoint), `${model.id}: clashes with a fal endpoint`);
        for (const input of Object.values(model.inputs || {})) {
            if (input.enum) assert.ok(input.enum.includes(input.default), `${model.id}: ${input.name} default not in enum`);
        }
    }
    assert.equal(Object.keys(higgsfieldGatewayModels).length, higgsfieldModels.length);
    assert.ok(isHiggsfieldEndpoint('hf-soul-2'));
    assert.ok(!isHiggsfieldEndpoint('nano-banana-pro'));
    assert.ok(!isHiggsfieldEndpoint('toString'));
    assert.ok(higgsfieldT2iModels.length > 0 && higgsfieldRecastModels.length > 0);
});

// ─── Input mapping ───────────────────────────────────────────────────────────

test('Soul 2: studio t2i payload maps to the documented fields', () => {
    const input = toHiggsfieldInput(getHiggsfieldModel('hf-soul-2'), {
        prompt: 'editorial portrait', aspect_ratio: '9:16', resolution: '1080p', image_url: null, seed: -1,
        custom_reference_id: '3db34ab5-3439-4317-9e03-08dc30852e69', custom_reference_strength: 0.8, strength: 0.6,
    });
    assert.deepEqual(input, {
        prompt: 'editorial portrait', aspect_ratio: '9:16', resolution: '1080p',
        custom_reference_id: '3db34ab5-3439-4317-9e03-08dc30852e69', custom_reference_strength: 0.8,
    });
});

test('Soul (v1) sends the reference image as image_reference_url and never resolution', () => {
    const input = toHiggsfieldInput(getHiggsfieldModel('hf-soul'), { prompt: 'x', image_url: 'https://v3.fal.media/a.png', resolution: '1080p', seed: '42' });
    assert.deepEqual(input, { prompt: 'x', image_reference_url: 'https://v3.fal.media/a.png', seed: 42 });
});

test('Cinema Studio: int duration, audio on, auto controls omitted, references as arrays', () => {
    const input = toHiggsfieldInput(getHiggsfieldModel('hf-cinema-studio-4'), {
        prompt: 'a chase through <<<image_1>>>', aspect_ratio: '21:9', duration: '8', resolution: '720p',
        genre: 'noir', era: 'auto', camera_movement: 'dolly-in', color_palette: 'auto',
        images_list: ['https://a/1.png'], videos_list: ['https://a/v.mp4'],
    });
    assert.deepEqual(input, {
        generate_audio: true, prompt: 'a chase through <<<image_1>>>', aspect_ratio: '21:9', duration: 8, resolution: '720p',
        genre: 'noir', camera_movement: 'dolly-in', image_urls: ['https://a/1.png'], video_urls: ['https://a/v.mp4'],
    });
});

test('Genjutsu recast: the single studio image_url becomes image_urls[]', () => {
    for (const endpoint of ['hf-genjutsu-motion-transfer', 'hf-genjutsu-object-swap']) {
        const input = toHiggsfieldInput(getHiggsfieldModel(endpoint), {
            video_url: 'https://a/v.mp4', image_url: 'https://a/c.png', prompt: 'keep the lighting', aspect_ratio: '16:9', character_orientation: 'image',
        });
        assert.deepEqual(input, { video_url: 'https://a/v.mp4', image_urls: ['https://a/c.png'], prompt: 'keep the lighting' });
    }
});

test('Seedance video edit drops empty reference arrays (schema has minItems 1)', () => {
    const input = toHiggsfieldInput(getHiggsfieldModel('hf-seedance-2.5-video-edit'), { video_url: 'https://a/v.mp4', prompt: 'make it snow', images_list: [], resolution: '1080p' });
    assert.deepEqual(input, { generate_audio: true, video_url: 'https://a/v.mp4', prompt: 'make it snow', resolution: '1080p' });
});

test('Soul ID: images_list becomes input_images objects', () => {
    const model = getHiggsfieldModel('hf-soul-id');
    assert.deepEqual(toHiggsfieldInput(model, { name: 'Ava', images_list: ['https://a/1.jpg', 'https://a/2.jpg'] }), {
        name: 'Ava', model_version: 'v2',
        input_images: [{ type: 'image_url', image_url: 'https://a/1.jpg' }, { type: 'image_url', image_url: 'https://a/2.jpg' }],
    });
    assert.throws(() => toHiggsfieldInput(model, { name: 'Ava' }), HiggsfieldValidationError);
    // Every field the builder emits is one the schema declares.
    for (const key of Object.keys(toHiggsfieldInput(model, { image_url: 'https://a/1.jpg' }))) assert.ok(model.hf.fields.includes(key));
});

// ─── Outputs and status ──────────────────────────────────────────────────────

test('extractOutputs reads images, video, audio and audios without duplicates', () => {
    assert.deepEqual(extractOutputs({ status: 'completed', images: [{ url: 'https://c/1.jpg' }, { url: 'https://c/2.jpg' }] }), ['https://c/1.jpg', 'https://c/2.jpg']);
    assert.deepEqual(extractOutputs({ video: { url: 'https://c/v.mp4' }, zip: { url: 'https://c/x.zip' } }), ['https://c/v.mp4']);
    assert.deepEqual(extractOutputs({ audio: { url: 'https://c/a.mp3' }, audios: [{ url: 'https://c/a.mp3' }] }), ['https://c/a.mp3']);
    assert.deepEqual(extractOutputs(null), []);
});

test('toGatewayStatus maps every Higgsfield state', () => {
    const soul = getHiggsfieldModel('hf-soul-2');
    assert.deepEqual(toGatewayStatus(soul, { status: 'queued' }), { status: 'processing' });
    assert.deepEqual(toGatewayStatus(soul, { status: 'in_progress' }), { status: 'processing' });
    assert.deepEqual(toGatewayStatus(soul, { status: 'completed', images: [{ url: 'https://c/1.jpg' }] }), { status: 'completed', outputs: ['https://c/1.jpg'] });
    assert.deepEqual(toGatewayStatus(soul, { status: 'failed', error: 'Generation failed' }), { status: 'failed', error: 'Generation failed' });
    assert.equal(toGatewayStatus(soul, { status: 'nsfw' }).status, 'failed');
    assert.equal(toGatewayStatus(soul, { status: 'canceled' }).status, 'failed');

    const soulId = getHiggsfieldModel('hf-soul-id');
    assert.deepEqual(toGatewayStatus(soulId, { id: 'ref1', status: 'not_ready' }), { status: 'processing' });
    assert.deepEqual(toGatewayStatus(soulId, { id: 'ref1', status: 'completed', thumbnail_url: 'https://c/t.jpg' }), { status: 'completed', outputs: ['https://c/t.jpg'], custom_reference_id: 'ref1' });
    assert.deepEqual(toGatewayStatus(soulId, { id: 'ref1', status: 'failed', fail_reason: 'no face' }), { status: 'failed', error: 'no face' });
});

// ─── Request ids ─────────────────────────────────────────────────────────────

test('request ids round-trip and cannot be confused with fal ids', () => {
    const id = encodeRequestId('hf-soul-2', UUID);
    assert.ok(isHiggsfieldRequestId(id));
    const decoded = decodeRequestId(id);
    assert.equal(decoded.hfRequestId, UUID);
    assert.equal(decoded.model.endpoint, 'hf-soul-2');

    // fal ids are rejected here, and our ids are rejected by fal's decoder.
    const falId = encodeFalRequestId('nano-banana-pro', 'abc-123');
    assert.ok(!isHiggsfieldRequestId(falId));
    assert.equal(decodeRequestId(falId), null);
    assert.equal(decodeFalRequestId(id), null);
});

test('decodeRequestId rejects tampered and unknown ids', () => {
    assert.equal(decodeRequestId(encodeRequestId('nano-banana-pro', UUID)), null); // fal endpoint in an hf id
    assert.equal(decodeRequestId(encodeRequestId('hf-nope', UUID)), null);
    assert.equal(decodeRequestId(encodeRequestId('hf-soul-2', '../../v1/billing')), null);
    assert.equal(decodeRequestId(encodeRequestId('hf-soul-2', 'not-a-uuid')), null);
    assert.equal(decodeRequestId('hf_%%%'), null);
    assert.equal(decodeRequestId('hf_' + Buffer.from('[1,2]').toString('base64url')), null);
    assert.equal(decodeRequestId(null), null);
    // Soul ID refs use the custom-reference id, not a request uuid.
    assert.equal(decodeRequestId(encodeRequestId('hf-soul-id', 'ref_123')).hfRequestId, 'ref_123');
});

// ─── Client ──────────────────────────────────────────────────────────────────

test('credentials come only from env and both values are required', () => {
    assert.deepEqual(getCredentials({ HIGGSFIELD_API_KEY: 'k', HIGGSFIELD_SECRET: 's' }), { keyId: 'k', secret: 's' });
    assert.equal(getCredentials({ HIGGSFIELD_API_KEY: 'k' }), null);
    assert.equal(isHiggsfieldConfigured({}), false);
    assert.throws(() => createHiggsfieldClient({ credentials: null, fetch: mockFetch({ body: {} }) }), HiggsfieldConfigError);
    assert.equal(higgsfieldErrorResponse(new HiggsfieldConfigError()).status, 503);
});

test('submit posts to the model path with Key auth and an idempotency key', async () => {
    const fetch = mockFetch({ body: { status: 'queued', request_id: UUID, status_url: `https://api.higgsfield.ai/requests/${UUID}/status` } });
    const res = await client(fetch).submit('higgsfield-ai/soul/v2/standard', { prompt: 'x' });
    assert.equal(res.request_id, UUID);
    const [call] = fetch.calls;
    assert.equal(call.url, 'https://api.higgsfield.ai/higgsfield-ai/soul/v2/standard');
    assert.equal(call.method, 'POST');
    assert.equal(call.headers.Authorization, 'Key kid:sec');
    assert.match(call.headers['Idempotency-Key'], /^[0-9a-f-]{36}$/);
    assert.deepEqual(JSON.parse(call.body), { prompt: 'x' });
});

test('submit retries a 5xx with the same idempotency key', async () => {
    const fetch = mockFetch({ status: 500, body: { detail: 'boom' } }, { body: { status: 'queued', request_id: UUID } });
    await client(fetch).submit('higgsfield-ai/soul/cinema', { prompt: 'x' });
    assert.equal(fetch.calls.length, 2);
    assert.equal(fetch.calls[0].headers['Idempotency-Key'], fetch.calls[1].headers['Idempotency-Key']);
});

test('submit refuses path traversal and malformed responses', async () => {
    const fetch = mockFetch({ body: { status: 'queued' } });
    await assert.rejects(client(fetch).submit('../v1/billing', {}), HiggsfieldValidationError);
    await assert.rejects(client(fetch).submit('higgsfield-ai/soul/cinema', {}), /no request_id/);
});

test('status validates the id and returns the payload', async () => {
    const fetch = mockFetch({ body: { status: 'completed', request_id: UUID, video: { url: 'https://c/v.mp4' } } });
    const c = client(fetch);
    const data = await c.status(UUID);
    assert.equal(fetch.calls[0].url, `https://api.higgsfield.ai/requests/${UUID}/status`);
    assert.equal(fetch.calls[0].method, 'GET');
    assert.equal(data.video.url, 'https://c/v.mp4');
    await assert.rejects(c.status('../../etc'), HiggsfieldNotFoundError);
    assert.equal((await c.result(UUID)).status, 'completed');
});

test('HTTP errors map to typed errors and route statuses', () => {
    const cases = [
        [401, { detail: 'Invalid credentials' }, HiggsfieldAuthError, 502],
        [403, { detail: 'Not enough credits' }, HiggsfieldCreditsError, 402],
        [400, { detail: 'Maximum number of concurrent requests (4) has been reached' }, HiggsfieldRateLimitError, 429],
        [429, { detail: 'slow down' }, HiggsfieldRateLimitError, 429],
        [400, { detail: 'Invalid aspect ratio' }, HiggsfieldValidationError, 400],
        [422, { detail: [{ loc: ['body', 'prompt'], msg: 'Field required' }] }, HiggsfieldValidationError, 422],
        [404, { detail: 'Not found' }, HiggsfieldNotFoundError, 404],
        [423, { detail: 'Model is temporarily blocked' }, HiggsfieldUnavailableError, 503],
        [503, { detail: 'Model disabled' }, HiggsfieldUnavailableError, 503],
        [500, { detail: 'oops' }, HiggsfieldError, 502],
    ];
    for (const [status, body, Type, httpStatus] of cases) {
        const err = classifyHttpError(status, body);
        assert.ok(err instanceof Type, `${status} -> ${err.name}`);
        assert.equal(err.httpStatus, httpStatus, `${status} route status`);
        assert.equal(higgsfieldErrorResponse(err).status, httpStatus);
    }
    assert.match(classifyHttpError(422, { detail: [{ loc: ['body', 'prompt'], msg: 'Field required' }] }).message, /prompt: Field required/);
    // Credentials never leak into an error body.
    assert.doesNotMatch(JSON.stringify(higgsfieldErrorResponse(classifyHttpError(401, { detail: 'Invalid credentials' }))), /sec/);
});

test('client surfaces API errors with the correlation id', async () => {
    const fetch = mockFetch({ status: 403, body: { detail: 'Insufficient credits' }, headers: { 'X-Correlation-ID': 'corr-1' } });
    await assert.rejects(client(fetch).submit('higgsfield-ai/soul/cinema', { prompt: 'x' }), (err) => {
        assert.ok(err instanceof HiggsfieldCreditsError);
        assert.equal(err.correlationId, 'corr-1');
        return true;
    });
    const offline = mockFetch(new TypeError('fetch failed'));
    await assert.rejects(client(offline).status(UUID), (err) => err instanceof HiggsfieldError && err.httpStatus === 502);
});

test('upload: presign, then PUT with upload_headers and no credentials', async () => {
    const fetch = mockFetch(
        { body: { public_url: 'https://cdn/x.png', upload_url: 'https://storage/presigned', content_type: 'image/png', upload_headers: { 'Content-Type': 'image/png', 'x-amz-tagging': 'retention=temporary' } } },
        { status: 200 },
    );
    const url = await client(fetch).upload(Buffer.from('png'), 'image/png');
    assert.equal(url, 'https://cdn/x.png');
    assert.equal(fetch.calls[0].url, 'https://api.higgsfield.ai/files/generate-upload-url');
    assert.deepEqual(JSON.parse(fetch.calls[0].body), { content_type: 'image/png' });
    assert.equal(fetch.calls[1].method, 'PUT');
    assert.equal(fetch.calls[1].headers['x-amz-tagging'], 'retention=temporary');
    assert.equal(fetch.calls[1].headers.Authorization, undefined);
    await assert.rejects(client(fetch).upload(Buffer.from(''), 'video/quicktime'), HiggsfieldValidationError);
});

test('v1 routes can use split headers when configured', async () => {
    const fetch = mockFetch({ body: { id: 'ref1', status: 'queued' } });
    await client(fetch, { v1Auth: 'split' }).createCustomReference({ name: 'a', input_images: [] });
    assert.equal(fetch.calls[0].headers['hf-api-key'], 'kid');
    assert.equal(fetch.calls[0].headers['hf-secret'], 'sec');
    assert.equal(fetch.calls[0].headers.Authorization, undefined);
});

// ─── Route helpers end to end (mocked) ───────────────────────────────────────

test('submitHiggsfield + pollHiggsfield: generation request', async () => {
    const fetch = mockFetch(
        { body: { status: 'queued', request_id: UUID } },
        { body: { status: 'in_progress', request_id: UUID } },
        { body: { status: 'completed', request_id: UUID, images: [{ url: 'https://c/1.png' }] } },
    );
    const c = client(fetch);
    const { request_id } = await submitHiggsfield(c, 'hf-soul-cinema', { prompt: 'x', aspect_ratio: '16:9' });
    assert.ok(request_id.startsWith('hf_'));
    assert.equal(fetch.calls[0].url, 'https://api.higgsfield.ai/higgsfield-ai/soul/cinema');
    assert.deepEqual(await pollHiggsfield(c, request_id), { status: 'processing' });
    assert.deepEqual(await pollHiggsfield(c, request_id), { status: 'completed', outputs: ['https://c/1.png'] });
    await assert.rejects(pollHiggsfield(c, encodeFalRequestId('nano-banana-pro', 'x')), HiggsfieldNotFoundError);
    await assert.rejects(submitHiggsfield(c, 'nano-banana-pro', {}), HiggsfieldNotFoundError);
});

test('submitHiggsfield + pollHiggsfield: Soul ID training', async () => {
    const fetch = mockFetch(
        { body: { id: 'ref_9', status: 'not_ready' } },
        { body: { id: 'ref_9', status: 'completed', thumbnail_url: 'https://c/t.jpg' } },
    );
    const c = client(fetch);
    const { request_id } = await submitHiggsfield(c, 'hf-soul-id', { name: 'Ava', images_list: ['https://a/1.jpg'], model_version: 'cinema' });
    assert.equal(fetch.calls[0].url, 'https://api.higgsfield.ai/v1/custom-references');
    assert.equal(JSON.parse(fetch.calls[0].body).model_version, 'cinema');
    const result = await pollHiggsfield(c, request_id);
    assert.equal(fetch.calls[1].url, 'https://api.higgsfield.ai/v1/custom-references/ref_9');
    assert.deepEqual(result, { status: 'completed', outputs: ['https://c/t.jpg'], custom_reference_id: 'ref_9' });
});

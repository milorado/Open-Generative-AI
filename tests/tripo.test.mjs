import test from 'node:test';
import assert from 'node:assert/strict';

import { createTripoClient, classifyTripoError, isTripoConfigured, isContentPolicy, TripoError } from '../lib/tripo/client.js';
import {
    TRIPO_ENDPOINTS,
    TRIPO_MEDIA_HOSTS,
    DEFAULT_RIG_SPEC,
    toTripoRequest,
    toGatewayStatus,
    encodeRequestId,
    decodeRequestId,
    isTripoRequestId,
} from '../lib/tripo/models.js';
import { extractOutputs, encodeRequestId as encodeFalRequestId, decodeRequestId as decodeFalRequestId } from '../lib/falGateway.js';
import { decodeRequestId as decodeReplicateRequestId } from '../lib/replicate/models.js';
import { kindForEndpoint, kindForOutput, KINDS } from '../lib/library/kinds.js';
import { contentTypeFor, extensionFor } from '../lib/library/paths.js';
import { parseListQuery } from '../lib/library/db.js';
import { hostMatches } from '../lib/library/copy.js';
import { estimateCost, estimateTripo, TRIPO_PRICES, PRICES } from '../packages/studio/src/pricing.js';
import { threeDModels } from '../packages/studio/src/models.js';
import { directorProfile } from '../lib/director/prompts.js';

test('the four 3D endpoints run on Tripo, with a fal listing and price to fall back on', () => {
    assert.deepEqual([...TRIPO_ENDPOINTS].sort(), threeDModels.map((m) => m.endpoint).sort());
    for (const endpoint of TRIPO_ENDPOINTS) {
        assert.ok(PRICES[endpoint] && TRIPO_PRICES[endpoint], endpoint);
        assert.equal(kindForEndpoint(endpoint), 'model');
    }
    assert.equal(DEFAULT_RIG_SPEC, 'mixamo');
});

test('P2 image to 3D maps to a Tripo image-to-model body', () => {
    assert.deepEqual(toTripoRequest('tripo-p2-image', {
        image_url: 'https://v3.fal.media/files/a/boat.png', texture: true, pbr: true, texture_quality: 'detailed',
        quad: true, face_limit: '8000', auto_size: true, prompt: 'ignored for image models',
    }), {
        path: '/generation/image-to-model',
        body: { model: 'P2-20260801', input: 'https://v3.fal.media/files/a/boat.png', texture: true, pbr: true, texture_quality: 'detailed', face_limit: 8000, auto_size: true, quad: true },
    });
    const fast = toTripoRequest('tripo-p2-image', { image_url: 'https://a/b.png', texture_quality: 'fast' });
    assert.equal(fast.body.texture_version, 'v3.5-20260815', "'fast' needs Tripo's newer texture model");
});

test('H3.1 text to 3D sends the prompt, geometry quality and no P-only options', () => {
    const req = toTripoRequest('tripo-h31-text', { prompt: 'a wooden fishing boat', negative_prompt: 'text', geometry_quality: 'detailed', quad: true, texture: false, pbr: false });
    assert.deepEqual(req, {
        path: '/generation/text-to-model',
        body: { model: 'v3.1-20260211', prompt: 'a wooden fishing boat', negative_prompt: 'text', texture: false, pbr: false, geometry_quality: 'detailed' },
    });
});

test('requests Tripo cannot fetch or run go to fal', () => {
    assert.equal(toTripoRequest('tripo-p2-image', { image_url: '/api/media/2026-10/abc.png' }), null, 'local file');
    assert.equal(toTripoRequest('tripo-h31-image', { image_url: 'http://insecure/a.png' }), null);
    assert.equal(toTripoRequest('tripo-p2-image', {}), null);
    assert.equal(toTripoRequest('tripo-h31-text', { prompt: '' }), null);
    assert.equal(toTripoRequest('flux-3', { prompt: 'x' }), null);
});

test('Tripo task states map to the gateway poll shape, with credits as the billed amount', () => {
    assert.deepEqual(toGatewayStatus({ status: 'queued', progress: 0 }), { status: 'processing', progress: 0 });
    assert.deepEqual(toGatewayStatus({ status: 'running', progress: 55 }), { status: 'processing', progress: 55 });
    const done = toGatewayStatus({ status: 'success', output: { model_url: 'https://cdn.tripo3d.ai/o/model.glb', rendered_image_url: 'https://cdn.tripo3d.ai/o/p.png' }, credits_consumed: 110 });
    assert.deepEqual(done, { status: 'completed', outputs: ['https://cdn.tripo3d.ai/o/model.glb', 'https://cdn.tripo3d.ai/o/p.png'], usage: { usd: 1.1, credits: 110 } });
    assert.deepEqual(toGatewayStatus({ status: 'success', output: { pbr_model_url: 'https://cdn.tripo3d.ai/m.glb' } }).outputs, ['https://cdn.tripo3d.ai/m.glb']);
    assert.equal(toGatewayStatus({ status: 'success', output: {} }).status, 'failed');
    assert.match(toGatewayStatus({ status: 'banned' }).error, /content policy/);
    assert.match(toGatewayStatus({ status: 'failed', error_code: 2008 }).error, /content policy/);
    assert.deepEqual(toGatewayStatus({ status: 'failed', error_message: 'GPU fault' }), { status: 'failed', error: 'Tripo: GPU fault' });
    assert.equal(toGatewayStatus({ status: 'expired' }).status, 'failed');
});

test('request ids round-trip and never collide with fal or Replicate ids', () => {
    const id = encodeRequestId('tripo-p2-text', 'task_abc123');
    assert.ok(isTripoRequestId(id));
    assert.deepEqual(decodeRequestId(id), { endpoint: 'tripo-p2-text', taskId: 'task_abc123' });
    assert.equal(decodeFalRequestId(id), null);
    assert.equal(decodeReplicateRequestId(id), null);
    assert.equal(decodeRequestId(encodeFalRequestId('tripo-p2-text', 'x')), null);
    assert.equal(decodeRequestId('tp_' + Buffer.from(JSON.stringify({ m: 'flux-3', r: 'task_1' })).toString('base64url')), null);
    assert.equal(decodeRequestId('tp_' + Buffer.from(JSON.stringify({ m: 'tripo-p2-text', r: '../x' })).toString('base64url')), null);
});

test('Tripo errors are classed by code: account, busy, content policy', () => {
    const err = (status, code) => classifyTripoError(status, { code, message: 'm', suggestion: 's' });
    for (const [status, code] of [[401, 1000], [401, 1001], [403, 2010], [400, 2015]]) {
        const e = err(status, code);
        assert.equal(e.httpStatus, 502, String(code));
        assert.match(e.message, /account problem/);
        assert.equal(e.retryable, false);
    }
    for (const code of [1007, 2000]) assert.equal(err(429, code).httpStatus, 429);
    assert.equal(err(429, 2000).retryable, true);
    const policy = err(400, 2008);
    assert.equal(policy.httpStatus, 400);
    assert.ok(isContentPolicy(policy.code));
    assert.equal(err(400, 2002).httpStatus, 400);
    assert.equal(classifyTripoError(503, null).retryable, true);
});

test('the Tripo client sends bearer auth, unwraps data and treats a non-zero code as an error', async () => {
    const calls = [];
    const reply = (body, status = 200) => ({ ok: status < 400, status, text: async () => JSON.stringify(body) });
    const client = createTripoClient({ apiKey: 'tk', baseUrl: 'https://tripo.example/v3/', fetchImpl: async (url, init) => { calls.push({ url, init }); return reply({ code: 0, data: { task_id: 'task_9' } }); } });
    assert.equal(await client.createTask('/generation/text-to-model', { model: 'P2-20260801', prompt: 'x' }), 'task_9');
    assert.equal(calls[0].url, 'https://tripo.example/v3/generation/text-to-model');
    assert.equal(calls[0].init.headers.Authorization, 'Bearer tk');
    assert.deepEqual(JSON.parse(calls[0].init.body), { model: 'P2-20260801', prompt: 'x' });

    const failing = (status, body) => createTripoClient({ apiKey: 'k', fetchImpl: async () => reply(body, status) });
    await assert.rejects(failing(403, { code: 2010, message: 'no credit' }).getTask('task_1'), (e) => e instanceof TripoError && e.httpStatus === 502 && e.code === 2010);
    await assert.rejects(failing(200, { code: 2002, message: 'bad field' }).getTask('task_1'), (e) => e.httpStatus === 400);
    const offline = createTripoClient({ apiKey: 'k', fetchImpl: async () => { throw new Error('ECONNRESET'); } });
    await assert.rejects(offline.getTask('task_1'), (e) => e.httpStatus === 502 && e.retryable);
    assert.throws(() => createTripoClient({ apiKey: ' ' }), (e) => e.httpStatus === 503);
    assert.equal(isTripoConfigured({}), false);
    assert.equal(isTripoConfigured({ TRIPO_API_KEY: 'tsk_x' }), true);
});

test('3D prices: bare vs textured, texture quality, detailed geometry, quad', () => {
    assert.equal(estimateCost('tripo-p2-image', {}).usd, 1.1, 'PBR is on by default, so textured');
    assert.equal(estimateCost('tripo-p2-text', { texture: false, pbr: false }).usd, 1);
    assert.equal(estimateCost('tripo-p2-image', { texture_quality: 'extreme' }).usd, 1.3);
    assert.equal(estimateCost('tripo-p2-image', { quad: true }).usd, 1.1, 'quad is free on fal P2');
    assert.equal(estimateTripo('tripo-p2-image', { quad: true }).usd, 1.15, 'Tripo lists quad at +5 credits');
    assert.equal(estimateCost('tripo-h31-text', { texture: false, pbr: false }).usd, 0.1);
    assert.equal(estimateCost('tripo-h31-image', {}).usd, 0.3);
    assert.equal(estimateCost('tripo-h31-image', { texture_quality: 'detailed', geometry_quality: 'detailed', quad: true }).usd, 0.65);
    assert.match(estimateTripo('tripo-h31-text', {}).basis, /^Tripo: /);
    assert.deepEqual(estimateTripo('flux-3', {}), { usd: null, basis: 'unknown' });
});

test('fal 3D results put the mesh first and the preview second', () => {
    assert.deepEqual(extractOutputs({
        model_mesh: { url: 'https://v3.fal.media/m.glb' },
        model_urls: { glb: { url: 'https://v3.fal.media/m.glb' }, fbx: { url: 'https://v3.fal.media/m.fbx' } },
        rendered_image: { url: 'https://v3.fal.media/p.webp' },
        task_id: 'abc',
    }), ['https://v3.fal.media/m.glb', 'https://v3.fal.media/p.webp']);
    assert.deepEqual(extractOutputs({ model_glb: { url: 'https://v3.fal.media/h.glb' }, thumbnail: { url: 'https://v3.fal.media/t.png' } }), ['https://v3.fal.media/h.glb', 'https://v3.fal.media/t.png']);
    assert.deepEqual(extractOutputs({ images: [{ url: 'https://a/1.png' }] }), ['https://a/1.png']);
});

test('the library knows 3D files: kind, extension, served type and filter', () => {
    assert.ok(KINDS.includes('model'));
    assert.equal(kindForOutput({ contentType: 'model/gltf-binary' }), 'model');
    assert.equal(kindForOutput({ url: 'https://cdn.tripo3d.ai/o/model.glb?sig=1' }), 'model');
    assert.equal(kindForOutput({ url: 'https://cdn.tripo3d.ai/o/preview.png' }), 'image');
    assert.equal(extensionFor('model/gltf-binary', 'https://x/a'), 'glb');
    assert.equal(extensionFor('application/octet-stream', 'https://x/a.glb'), 'glb');
    assert.equal(extensionFor('application/octet-stream', 'https://x/a.fbx'), 'fbx');
    assert.equal(contentTypeFor('2026-10/a.glb', 'model/gltf-binary'), 'model/gltf-binary');
    assert.equal(contentTypeFor('2026-10/a.glb', 'application/octet-stream'), 'model/gltf-binary');
    assert.equal(contentTypeFor('2026-10/a.fbx', null), 'application/octet-stream');
    assert.equal(parseListQuery({ kind: 'model' }).kind, 'model');
    assert.ok(hostMatches('cdn.tripo3d.ai', TRIPO_MEDIA_HOSTS));
    assert.ok(!hostMatches('tripo3d.ai.evil.com', TRIPO_MEDIA_HOSTS));
});

test('text-to-3D models get 3D prompt guidance; image ones take no prompt', () => {
    assert.ok(directorProfile('tripo-p2-text').blocks.some((b) => b.startsWith('3D model specifics')));
    assert.equal(directorProfile('tripo-p2-image'), null);
});

// ─── Phase 2: rig check, rig, animate, export ───────────────────────────────

import { toTripoToolRequest, TRIPO_TOOLS, TRIPO_ONLY_TOOLS, isTripoEndpoint, RIG_MODEL } from '../lib/tripo/models.js';
import { resolveModelSource } from '../lib/tripo/source.js';
import { ANIMATION_PRESETS, MAX_ANIMATIONS, isViewableModel, presetLabel } from '../packages/studio/src/threeD.js';
import { gatewayModels } from '../packages/studio/src/models.js';

test('rig, rig check, animate and export map onto Tripo bodies', () => {
    assert.deepEqual(toTripoToolRequest('tripo-rig-check', { tripo_input: 'task_g1' }), { path: '/animations/rig-check', body: { input: 'task_g1' } });
    assert.deepEqual(toTripoToolRequest('tripo-rig', { tripo_input: 'task_g1' }), {
        path: '/animations/rig',
        body: { input: 'task_g1', model: RIG_MODEL, rig_type: 'biped', out_format: 'glb', spec: 'mixamo' },
    }, 'Mixamo bones by default');
    assert.equal(toTripoToolRequest('tripo-rig', { tripo_input: 'task_g1', spec: 'unity' }).body.spec, 'unity');
    assert.equal(toTripoToolRequest('tripo-rig', { tripo_input: 'task_g1', spec: 'bogus' }).body.spec, 'mixamo');
    const quad = toTripoToolRequest('tripo-rig', { tripo_input: 'https://v3.fal.media/m.glb', rig_type: 'quadruped', spec: 'unity' });
    assert.equal(quad.body.rig_type, 'quadruped');
    assert.equal(quad.body.spec, undefined, 'bone naming is biped-only');

    const one = toTripoToolRequest('tripo-animate', { tripo_input: 'task_r1', animations: ['preset:idle'], animate_in_place: true });
    assert.deepEqual(one.body, { input: 'task_r1', out_format: 'glb', animate_in_place: true, animation: 'preset:idle' });
    const many = toTripoToolRequest('tripo-animate', { tripo_input: 'task_r1', animations: ['preset:idle', 'preset:walk', 'preset:idle', 'preset:run', 'preset:jump', 'preset:turn', 'preset:fall', 'bad preset!'] });
    assert.deepEqual(many.body.animations, ['preset:idle', 'preset:walk', 'preset:run', 'preset:jump', 'preset:turn'], 'deduped, filtered, max 5');
    assert.equal(toTripoToolRequest('tripo-animate', { tripo_input: 'https://x/m.glb', animations: ['preset:idle'] }), null, 'retarget needs a Tripo rig task');
    assert.equal(toTripoToolRequest('tripo-animate', { tripo_input: 'file_abc', animations: ['preset:idle'] }), null);
    assert.equal(toTripoToolRequest('tripo-animate', { tripo_input: '1d6f5eea-d3e7-477b-b19e-03ae02621761', animations: ['preset:walk'] }).body.animation, 'preset:walk', 'real Tripo task ids are UUIDs');
    assert.equal(toTripoToolRequest('tripo-animate', { tripo_input: 'task_r1', animations: [] }), null);

    assert.deepEqual(toTripoToolRequest('tripo-export', { tripo_input: 'task_g1', format: 'usdz' }).body, { input: 'task_g1', format: 'USDZ' });
    assert.equal(toTripoToolRequest('tripo-export', { tripo_input: 'task_g1', format: 'exe' }).body.format, 'FBX');
    assert.equal(toTripoToolRequest('tripo-rig', {}), null, 'no resolved source');
    assert.equal(toTripoRequest('tripo-rig', { tripo_input: 'task_g1' }).path, '/animations/rig', 'toTripoRequest dispatches tools');
});

test('tool endpoints: ids round-trip, only auto-rig has a fal (Meshy) backup', () => {
    for (const endpoint of Object.keys(TRIPO_TOOLS)) {
        assert.ok(isTripoEndpoint(endpoint));
        assert.deepEqual(decodeRequestId(encodeRequestId(endpoint, 'task_t')), { endpoint, taskId: 'task_t' });
        assert.ok(TRIPO_PRICES[endpoint], endpoint);
    }
    assert.ok(gatewayModels['tripo-rig']?.fal?.id === 'fal-ai/meshy/rigging');
    for (const endpoint of TRIPO_ONLY_TOOLS) assert.equal(gatewayModels[endpoint], undefined, `${endpoint} never reaches fal`);
    assert.equal(kindForEndpoint('tripo-rig'), 'model');
});

test('a rig check returns a verdict, not a file', () => {
    assert.deepEqual(toGatewayStatus({ status: 'success', output: { riggable: true, rig_type: 'quadruped' }, credits_consumed: 0 }), { status: 'completed', outputs: [], data: { riggable: true, rig_type: 'quadruped' } });
    assert.deepEqual(toGatewayStatus({ status: 'success', output: { riggable: false } }).data, { riggable: false, rig_type: null });
});

test('the source model resolves to a Tripo task, a public URL, or an upload', async () => {
    const tripoGen = encodeRequestId('tripo-p2-image', 'task_gen');
    const tripoRig = encodeRequestId('tripo-rig', 'task_rig');
    const rows = {
        [tripoGen]: [{ kind: 'model', url: 'https://tripo-data.rg1.data.tripo3d.com/m.glb', local_path: '2026-10/a.glb' }, { kind: 'image', url: 'https://tripo-data.rg1.data.tripo3d.com/p.webp' }],
        [tripoRig]: [{ kind: 'model', url: 'https://tripo-data.rg1.data.tripo3d.com/rigged.glb', local_path: '2026-10/b.glb' }],
        falGen: [{ kind: 'image', url: 'https://v3b.fal.media/p.png' }, { kind: 'model', url: 'https://v3b.fal.media/m.glb', local_path: '2026-10/c.glb' }],
        localOnly: [{ kind: 'model', url: 'not a url', local_path: '2026-10/d.glb' }],
        notSaved: [],
    };
    const deps = { outputsFor: (id) => rows[id] || [], uploadLocal: async (o) => `file_${o.local_path.split('/')[1]}` };
    assert.deepEqual(await resolveModelSource(tripoGen, deps), { tripoInput: 'task_gen', publicUrl: 'https://tripo-data.rg1.data.tripo3d.com/m.glb', tripoTask: { endpoint: 'tripo-p2-image', taskId: 'task_gen' } });
    const rig = await resolveModelSource(tripoRig, deps);
    assert.equal(rig.tripoInput, 'task_rig', 'Tripo rigs and animations go by task id too (keeps animation on convert)');
    assert.equal(rig.tripoTask.endpoint, 'tripo-rig', 'the route uses this to animate');
    assert.deepEqual(await resolveModelSource('falGen', deps), { tripoInput: 'https://v3b.fal.media/m.glb', publicUrl: 'https://v3b.fal.media/m.glb', tripoTask: null });
    assert.deepEqual(await resolveModelSource('localOnly', deps), { tripoInput: 'file_d.glb', publicUrl: null, tripoTask: null });
    await assert.rejects(resolveModelSource('notSaved', deps), (e) => e.httpStatus === 400 && /not in the Library/.test(e.message));
    await assert.rejects(resolveModelSource('', deps), (e) => e.httpStatus === 400);
    await assert.rejects(resolveModelSource('localOnly', { outputsFor: deps.outputsFor }), /no copy Tripo can read/);
});

test('tool prices: free check, $0.25 rig, $0.10 per animation, $0.05 export; $0.80 Meshy backup', () => {
    assert.equal(estimateTripo('tripo-rig-check', {}).usd, 0);
    assert.equal(estimateTripo('tripo-rig', { rig_type: 'biped' }).usd, 0.25);
    assert.equal(estimateTripo('tripo-animate', { animations: ['preset:idle', 'preset:walk', 'preset:run'] }).usd, 0.3);
    assert.equal(estimateTripo('tripo-animate', {}).usd, 0.1);
    assert.equal(estimateTripo('tripo-export', { format: 'FBX' }).usd, 0.05);
    assert.equal(estimateCost('tripo-rig', {}).usd, 0.8);
});

test('Meshy rigging output: the rigged GLB is the model', () => {
    assert.deepEqual(extractOutputs({ rigged_character_glb: { url: 'https://v3.fal.media/r.glb' }, rigged_character_fbx: { url: 'https://v3.fal.media/r.fbx' }, basic_animations: {} }), ['https://v3.fal.media/r.glb']);
});

test('studio helpers: presets per rig type, viewable files', () => {
    assert.ok(ANIMATION_PRESETS.biped.length >= 10 && ANIMATION_PRESETS.biped.length > MAX_ANIMATIONS);
    assert.equal(presetLabel('preset:quadruped:walk'), 'walk');
    assert.ok(isViewableModel('/api/media/2026-10/a.glb'));
    assert.ok(!isViewableModel('/api/media/2026-10/a.fbx'));
});

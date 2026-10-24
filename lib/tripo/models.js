// The 3D catalog endpoints (packages/studio/src/models.js, threeDModels) on
// Tripo's own API. Each request is first normalised exactly as the fal gateway
// would send it (toFalInput), so both backends see the same request, then
// mapped onto Tripo's V3 body (docs read 2026-10-24). Pure; the route does the
// HTTP calls.

import { getGatewayModel, toFalInput } from '../falGateway.js';
import { isContentPolicy } from './client.js';

// Hosts Tripo serves outputs from. Only an example host is documented
// (cdn.tripo3d.ai); outputs are copied to the library as soon as a task ends.
export const TRIPO_MEDIA_HOSTS = ['tripo3d.ai', '*.tripo3d.ai', '*.tripo3d.com'];

export const TRIPO_CREDIT_USD = 0.01;
// Skeleton naming for biped rigs (phase 2): Mixamo is the most portable, and
// Unity retargets it.
export const DEFAULT_RIG_SPEC = 'mixamo';
// Tripo's texture model that adds texture_quality 'fast'.
const FAST_TEXTURE_VERSION = 'v3.5-20260815';

export const TRIPO_MODELS = {
    'tripo-p2-text': { path: '/generation/text-to-model', model: 'P2-20260801', series: 'p' },
    'tripo-p2-image': { path: '/generation/image-to-model', model: 'P2-20260801', series: 'p' },
    'tripo-h31-text': { path: '/generation/text-to-model', model: 'v3.1-20260211', series: 'h' },
    'tripo-h31-image': { path: '/generation/image-to-model', model: 'v3.1-20260211', series: 'h' },
};

export const TRIPO_ENDPOINTS = new Set(Object.keys(TRIPO_MODELS));

const isEmpty = (v) => v === undefined || v === null || v === '';
const compact = (body) => Object.fromEntries(Object.entries(body).filter(([, v]) => !isEmpty(v)));
const intOrUndefined = (v) => (isEmpty(v) || !Number.isFinite(Number(v)) ? undefined : Math.round(Number(v)));
const isHttps = (v) => {
    try { return new URL(v).protocol === 'https:'; } catch { return false; }
};

/** The Tripo request for a studio payload, or null if Tripo can't run it as asked. */
export function toTripoRequest(endpoint, payload) {
    const spec = TRIPO_MODELS[endpoint];
    const catalogModel = getGatewayModel(endpoint);
    if (!spec || !catalogModel) return null;
    const input = toFalInput(catalogModel, payload || {});
    const fromImage = spec.path.endsWith('image-to-model');
    // Tripo fetches the image itself, so it has to be a public https URL.
    if (fromImage && !isHttps(input.image_url)) return null;
    if (!fromImage && isEmpty(input.prompt)) return null;
    const body = compact({
        model: spec.model,
        prompt: fromImage ? undefined : input.prompt,
        negative_prompt: fromImage ? undefined : input.negative_prompt,
        input: fromImage ? input.image_url : undefined,
        texture: input.texture,
        pbr: input.pbr,
        texture_quality: input.texture_quality,
        texture_version: input.texture_quality === 'fast' ? FAST_TEXTURE_VERSION : undefined,
        face_limit: intOrUndefined(input.face_limit),
        auto_size: input.auto_size,
        model_seed: intOrUndefined(input.model_seed),
        texture_seed: intOrUndefined(input.texture_seed),
        quad: spec.series === 'p' ? input.quad : undefined,
        geometry_quality: spec.series === 'h' ? input.geometry_quality : undefined,
    });
    return { path: spec.path, body };
}

// Tripo task → { status: 'processing' | 'completed' | 'failed', outputs?, error?, usage?, progress? }
// outputs = [model (GLB), preview render]; usage.usd from credits_consumed.
export function toGatewayStatus(task) {
    const status = String(task?.status || '').toLowerCase();
    if (status === 'success') {
        const output = task?.output || {};
        const model = output.model_url || output.pbr_model_url || output.base_model_url;
        if (!model) return { status: 'failed', error: 'Tripo finished without a model file' };
        const result = { status: 'completed', outputs: [model, output.rendered_image_url].filter(Boolean) };
        const credits = Number(task?.credits_consumed);
        if (Number.isFinite(credits) && credits > 0) result.usage = { usd: Math.round(credits * TRIPO_CREDIT_USD * 10000) / 10000, credits };
        return result;
    }
    if (status === 'banned' || isContentPolicy(task?.error_code)) {
        return { status: 'failed', error: 'Tripo refused this input under its content policy — change the prompt or image. Not billed.' };
    }
    if (status === 'failed' || status === 'cancelled' || status === 'expired') {
        const detail = task?.error_message || (task?.error_code ? `error ${task.error_code}` : status);
        return { status: 'failed', error: `Tripo: ${detail}` };
    }
    const progress = Number(task?.progress);
    return Number.isFinite(progress) ? { status: 'processing', progress } : { status: 'processing' };
}

// Our request ids for Tripo tasks: 'tp_' + base64url({ m: endpoint, r: task id }).
export const TP_ID_PREFIX = 'tp_';
export const isTripoRequestId = (id) => typeof id === 'string' && id.startsWith(TP_ID_PREFIX);

export function encodeRequestId(endpoint, taskId) {
    return TP_ID_PREFIX + Buffer.from(JSON.stringify({ m: endpoint, r: taskId })).toString('base64url');
}

export function decodeRequestId(id) {
    if (!isTripoRequestId(id)) return null;
    try {
        const { m, r } = JSON.parse(Buffer.from(id.slice(TP_ID_PREFIX.length), 'base64url').toString('utf8'));
        if (typeof m !== 'string' || typeof r !== 'string' || !/^[A-Za-z0-9_.:-]{1,128}$/.test(r)) return null;
        if (!TRIPO_ENDPOINTS.has(m)) return null;
        return { endpoint: m, taskId: r };
    } catch {
        return null;
    }
}

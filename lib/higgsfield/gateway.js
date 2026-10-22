// Higgsfield counterpart of lib/falGateway.js: reshapes the studio's
// MuAPI-shaped requests for Higgsfield models (packages/studio/src/higgsfieldModels.js,
// `hf` blocks) and turns Higgsfield status payloads into the gateway's
// { status, outputs } poll response. Dispatch rules: ./README.md.

import { higgsfieldGatewayModels } from 'studio/src/higgsfieldModels.js';
import { HiggsfieldNotFoundError, HiggsfieldValidationError } from './client.js';

export function getHiggsfieldModel(endpoint) {
    return typeof endpoint === 'string' && Object.hasOwn(higgsfieldGatewayModels, endpoint) ? higgsfieldGatewayModels[endpoint] : null;
}

export const isHiggsfieldEndpoint = (endpoint) => getHiggsfieldModel(endpoint) !== null;

const isEmpty = (v) => v === undefined || v === null || v === '' || (Array.isArray(v) && v.length === 0);

function referenceImages(payload) {
    if (!isEmpty(payload.images_list)) return payload.images_list;
    if (!isEmpty(payload.image_url)) return [payload.image_url];
    return null;
}

export function toHiggsfieldInput(model, payload = {}) {
    const spec = model.hf;
    const images = referenceImages(payload);

    // Soul ID training has its own body shape.
    if (spec.lifecycle === 'custom-reference') {
        if (!images) throw new HiggsfieldValidationError('Soul ID needs at least one image', { status: 400 });
        const input = {
            name: String(isEmpty(payload.name) ? (model.inputs?.name?.default ?? 'Character') : payload.name).slice(0, 100),
            input_images: images.slice(0, 100).map((url) => ({ type: 'image_url', image_url: url })),
        };
        const version = isEmpty(payload.model_version) ? model.inputs?.model_version?.default : payload.model_version;
        if (version) input.model_version = version;
        return input;
    }

    const input = { ...spec.defaults };
    for (const [key, value] of Object.entries(payload)) {
        if (!isEmpty(value)) input[key] = value;
    }

    if (images) {
        if (spec.images) input[spec.images] = images;
        else if (spec.image) input[spec.image] = images[0];
    }
    const videos = !isEmpty(payload.videos_list) ? payload.videos_list : (!isEmpty(payload.video_files) ? payload.video_files : null);
    if (spec.videos && videos) input[spec.videos] = videos;

    if (input.duration !== undefined && spec.duration === 'int') input.duration = Math.round(Number(input.duration));
    for (const key of ['batch_size', 'seed']) {
        if (input[key] !== undefined) input[key] = Math.round(Number(input[key]));
    }
    // The studio's "-1 = random seed" convention: Higgsfield wants the field omitted.
    if (input.seed !== undefined && !(input.seed >= 1)) delete input.seed;
    // 'auto' in the UI means "let the director choose"; the API rejects the literal.
    for (const key of spec.auto || []) {
        if (input[key] === 'auto') delete input[key];
    }
    for (const [from, to] of Object.entries(spec.rename || {})) {
        if (input[from] === undefined) continue;
        input[to] = input[from];
        delete input[from];
    }

    return Object.fromEntries(Object.entries(input).filter(([key, value]) => spec.fields.includes(key) && !isEmpty(value) && !Number.isNaN(value)));
}

// Completed status payloads carry media as images[] / video / audio / audios[],
// each { url } (OpenAPI MediaOutput). Some video/3D operations add zip/mov/jsx/fbx/ply
// artifacts; those are not media the studio can show, so they are left out.
export function extractOutputs(data) {
    if (!data || typeof data !== 'object') return [];
    const urlOf = (item) => (typeof item === 'string' ? item : item?.url);
    const urls = [];
    for (const key of ['images', 'audios']) {
        if (Array.isArray(data[key])) urls.push(...data[key].map(urlOf));
    }
    for (const key of ['video', 'audio']) {
        if (data[key]) urls.push(urlOf(data[key]));
    }
    return [...new Set(urls.filter((u) => typeof u === 'string' && u))];
}

const PENDING = new Set(['queued', 'in_progress', 'not_ready']);

/**
 * Map a Higgsfield status payload to the gateway's poll response:
 *   { status: 'processing' } | { status: 'completed', outputs } | { status: 'failed', error }
 */
export function toGatewayStatus(model, data) {
    const status = String(data?.status || '').toLowerCase();
    if (model?.hf?.lifecycle === 'custom-reference') {
        if (status === 'completed') {
            return { status: 'completed', outputs: data.thumbnail_url ? [data.thumbnail_url] : [], custom_reference_id: data.id };
        }
        if (status === 'failed') return { status: 'failed', error: data.fail_reason || 'Soul ID training failed' };
        return { status: 'processing' };
    }
    if (status === 'completed') return { status: 'completed', outputs: extractOutputs(data) };
    if (status === 'failed') return { status: 'failed', error: data.error || 'Generation failed' };
    if (status === 'nsfw') return { status: 'failed', error: 'Rejected by Higgsfield content moderation (not charged)' };
    if (status === 'canceled' || status === 'cancelled') return { status: 'failed', error: 'Request was canceled' };
    if (PENDING.has(status)) return { status: 'processing' };
    return { status: 'processing' };
}

// ─── Request ids ─────────────────────────────────────────────────────────────
// fal gateway ids are base64url(JSON) and so always start with "eyJ". Ours are
// "hf_" + base64url(JSON { m: endpoint, r: higgsfield id }): the prefix tells the
// route which backend to poll, and fal's decodeRequestId() can't parse them
// (the 3-char prefix breaks base64 alignment, so JSON.parse fails). Decoded ids
// are only trusted after the endpoint is looked up in the Higgsfield catalog again
// and the Higgsfield id matches the expected shape.
export const HF_ID_PREFIX = 'hf_';
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const TOKEN = /^[A-Za-z0-9_-]{1,128}$/;

export const isHiggsfieldRequestId = (id) => typeof id === 'string' && id.startsWith(HF_ID_PREFIX);

export function encodeRequestId(endpoint, hfRequestId) {
    return HF_ID_PREFIX + Buffer.from(JSON.stringify({ m: endpoint, r: hfRequestId })).toString('base64url');
}

export function decodeRequestId(id) {
    if (!isHiggsfieldRequestId(id)) return null;
    try {
        const { m, r } = JSON.parse(Buffer.from(id.slice(HF_ID_PREFIX.length), 'base64url').toString('utf8'));
        if (typeof m !== 'string' || typeof r !== 'string') return null;
        const model = getHiggsfieldModel(m);
        if (!model) return null;
        const shape = model.hf.lifecycle === 'custom-reference' ? TOKEN : UUID;
        return shape.test(r) ? { model, hfRequestId: r } : null;
    } catch {
        return null;
    }
}

// ─── Route-level helpers ─────────────────────────────────────────────────────
// `client` is createHiggsfieldClient() from ./client.js. Both throw HiggsfieldError
// subclasses; the route turns them into a response with higgsfieldErrorResponse().

/** POST /api/api/v1/{endpoint} for a Higgsfield endpoint -> { request_id } */
export async function submitHiggsfield(client, endpoint, payload) {
    const model = getHiggsfieldModel(endpoint);
    if (!model) throw new HiggsfieldNotFoundError(`Unknown Higgsfield endpoint: ${endpoint}`, { status: 404 });
    const input = toHiggsfieldInput(model, payload || {});
    if (model.hf.lifecycle === 'custom-reference') {
        const ref = await client.createCustomReference(input);
        return { request_id: encodeRequestId(endpoint, ref.id) };
    }
    const { request_id } = await client.submit(model.hf.path, input);
    return { request_id: encodeRequestId(endpoint, request_id) };
}

/** GET /api/api/v1/predictions/{id}/result for an hf_ id -> { status, outputs?, error? } */
export async function pollHiggsfield(client, id) {
    const decoded = decodeRequestId(id);
    if (!decoded) throw new HiggsfieldNotFoundError('Unknown request id', { status: 404 });
    const { model, hfRequestId } = decoded;
    const data = model.hf.lifecycle === 'custom-reference'
        ? await client.getCustomReference(hfRequestId)
        : await client.status(hfRequestId);
    return toGatewayStatus(model, data);
}

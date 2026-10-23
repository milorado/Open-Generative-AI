// Seedance 2.5 on BytePlus ModelArk: turns the studio's request for one of our
// fal Seedance 2.5 endpoints into an Ark task, reads Ark task results back into
// the gateway's poll shape, and keeps the per-server concurrency count.
// Pure apart from the in-memory slot map; the route does the HTTP calls.

import { getGatewayModel, toFalInput } from '../falGateway.js';
import { BYTEPLUS_SEEDANCE_PRICES } from 'studio/src/pricing.js';

export const BYTEPLUS_ENDPOINTS = new Set(BYTEPLUS_SEEDANCE_PRICES.endpoints);

// Hosts Ark serves finished videos from (copied to the library; URLs expire after 24 h).
export const BYTEPLUS_MEDIA_HOSTS = ['*.volces.com'];

const isEmpty = (v) => v === undefined || v === null || v === '' || (Array.isArray(v) && v.length === 0);
const asList = (v) => (isEmpty(v) ? [] : Array.isArray(v) ? v : [v]);

// Ark wants duration 4–30 or -1 (the model picks); fal's 'auto' maps to -1.
function arkDuration(value) {
    const n = Number(value);
    if (!Number.isFinite(n)) return -1;
    return Math.min(30, Math.max(4, Math.round(n)));
}

/**
 * Builds the Ark task body. The studio payload is first normalised exactly as
 * the fal gateway would send it (toFalInput), so both backends see the same
 * request; then fal's field names become Ark content items and parameters.
 */
export function toArkTask(endpoint, payload, { model: arkModel }) {
    const catalogModel = getGatewayModel(endpoint);
    if (!catalogModel || !BYTEPLUS_ENDPOINTS.has(endpoint)) throw new Error(`Not a BytePlus Seedance endpoint: ${endpoint}`);
    const input = toFalInput(catalogModel, payload || {});

    const content = [];
    if (!isEmpty(input.prompt)) content.push({ type: 'text', text: String(input.prompt) });

    // Image-to-video: first/last frame. Ark then requires ratio 'adaptive'
    // (the output follows the first frame's aspect).
    const framed = !isEmpty(input.image_url) || !isEmpty(input.end_image_url);
    if (!isEmpty(input.image_url)) content.push({ type: 'image_url', image_url: { url: input.image_url }, role: 'first_frame' });
    if (!isEmpty(input.end_image_url)) content.push({ type: 'image_url', image_url: { url: input.end_image_url }, role: 'last_frame' });

    // Reference-to-video: images, videos and audio as references.
    for (const url of asList(input.image_urls)) content.push({ type: 'image_url', image_url: { url }, role: 'reference_image' });
    for (const url of asList(input.video_urls)) content.push({ type: 'video_url', video_url: { url }, role: 'reference_video' });
    for (const url of asList(input.audio_urls)) content.push({ type: 'audio_url', audio_url: { url }, role: 'reference_audio' });

    const ratio = framed || isEmpty(input.aspect_ratio) || input.aspect_ratio === 'auto' ? 'adaptive' : input.aspect_ratio;
    const task = {
        model: arkModel,
        content,
        ratio,
        duration: arkDuration(input.duration),
        generate_audio: input.generate_audio !== false,
        watermark: false,
        // The last frame is a trusted face source on this account for 30 days:
        // the start frame for the next shot or a branch's continuation.
        return_last_frame: true,
    };
    if (!isEmpty(input.resolution)) task.resolution = input.resolution;
    return task;
}

// Ark task → { status: 'processing' | 'completed' | 'failed', outputs?, error? }
export function toGatewayStatus(task) {
    const status = String(task?.status || '').toLowerCase();
    if (status === 'succeeded') {
        const url = task?.content?.video_url;
        if (!url) return { status: 'failed', error: 'BytePlus finished without a video URL' };
        const lastFrame = task?.content?.last_frame_url;
        return { status: 'completed', outputs: lastFrame ? [url, lastFrame] : [url] };
    }
    if (status === 'failed' || status === 'expired' || status === 'cancelled' || status === 'canceled') {
        const detail = task?.error?.message || task?.error?.code || status;
        return { status: 'failed', error: `BytePlus: ${detail}` };
    }
    return { status: 'processing' };
}

// Inputs only BytePlus can use: its asset library (asset://…) and original
// outputs on its storage (trusted face sources). Such requests never fall back
// to fal, which can't read the first and wouldn't trust the second.
const ARK_HOST = /(^|\.)volces\.com$/i;

export function isBytePlusOnlyUrl(value) {
    if (typeof value !== 'string') return false;
    if (value.startsWith('asset://')) return true;
    try {
        const url = new URL(value);
        return url.protocol === 'https:' && ARK_HOST.test(url.hostname);
    } catch {
        return false;
    }
}

export function requiresBytePlus(payload) {
    return Object.values(payload || {}).some((v) => (Array.isArray(v) ? v.some(isBytePlusOnlyUrl) : isBytePlusOnlyUrl(v)));
}

// Our request ids for BytePlus tasks: 'bp_' + base64url({ m: endpoint, r: ark task id }).
export const BP_ID_PREFIX = 'bp_';
export const isBytePlusRequestId = (id) => typeof id === 'string' && id.startsWith(BP_ID_PREFIX);

export function encodeRequestId(endpoint, taskId) {
    return BP_ID_PREFIX + Buffer.from(JSON.stringify({ m: endpoint, r: taskId })).toString('base64url');
}

export function decodeRequestId(id) {
    if (!isBytePlusRequestId(id)) return null;
    try {
        const { m, r } = JSON.parse(Buffer.from(id.slice(BP_ID_PREFIX.length), 'base64url').toString('utf8'));
        if (typeof m !== 'string' || typeof r !== 'string' || !/^[A-Za-z0-9_.:-]{1,128}$/.test(r)) return null;
        if (!BYTEPLUS_ENDPOINTS.has(m)) return null;
        return { endpoint: m, taskId: r };
    } catch {
        return null;
    }
}

// ─── Concurrency ─────────────────────────────────────────────────────────────
// BytePlus allows 3 running tasks on an individual account (10 on enterprise).
// We count our own in-flight tasks; at the limit new Seedance requests go to
// fal instead. Slots free on a terminal poll, or after STALE_MS as a safety net.

const STALE_MS = 60 * 60 * 1000;

export function createSlots({ limit, now = () => Date.now() }) {
    const active = new Map(); // request id -> started at
    const sweep = () => {
        for (const [id, at] of active) if (now() - at > STALE_MS) active.delete(id);
    };
    return {
        get limit() { return limit; },
        available() {
            sweep();
            return active.size < limit;
        },
        take(id) { active.set(id, now()); },
        release(id) { active.delete(id); },
        count() { sweep(); return active.size; },
    };
}

export function concurrencyLimit(env = process.env) {
    const n = Math.floor(Number(env.BYTEPLUS_MAX_CONCURRENCY));
    return Number.isFinite(n) && n > 0 ? n : 3;
}

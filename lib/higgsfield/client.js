// Server-only client for Higgsfield's official API (https://api.higgsfield.ai).
// Never import this from browser code: it reads HIGGSFIELD_API_KEY and
// HIGGSFIELD_SECRET from the environment and sends them on every call.
//
// Lifecycle (https://docs.higgsfield.ai/docs/concepts/requests):
//   POST /{model path}                 JSON params -> { status:'queued', request_id, status_url, cancel_url }
//   GET  /requests/{request_id}/status -> { status, request_id, images?|video?|audio?|audios?, error? }
//   POST /requests/{request_id}/cancel -> 202, empty body (only while queued)
// There is no separate "result" call: the status response carries the output
// once status is 'completed'. Statuses: queued, in_progress (non-terminal);
// completed, failed, nsfw, canceled (terminal). failed/nsfw/canceled are not charged.
//
// Auth (https://docs.higgsfield.ai/docs/authentication):
//   Authorization: Key {key_id}:{key_secret}
// The legacy split headers hf-api-key / hf-secret are also accepted.
//
// Uploads (https://docs.higgsfield.ai/docs/concepts/file-uploads) are optional:
// every model takes public HTTPS URLs, and our studio uploads already live on
// fal's public CDN (v3.fal.media), so the gateway can pass those through.
// createUploadUrl()/upload() exist for server-side use with media that is not
// public yet.
//
// Uses global fetch only (Node 18+ / Next.js runtime); no dependencies.

import { randomUUID } from 'node:crypto';

export const HF_BASE_URL = 'https://api.higgsfield.ai';

// Content types the presigned upload endpoint accepts (docs: concepts/file-uploads).
export const HF_UPLOAD_CONTENT_TYPES = [
    'image/jpeg', 'image/jpg', 'image/png', 'image/webp', 'image/gif',
    'audio/wav', 'audio/x-wav',
    'video/mp4',
];

const DEFAULT_TIMEOUT_MS = 30_000;
const UPLOAD_TIMEOUT_MS = 120_000;
// Model paths come from our catalog; still refuse anything that could escape the API root.
const MODEL_PATH = /^[a-z0-9][a-z0-9._-]*(\/[a-z0-9][a-z0-9._-]*)*$/i;
// Higgsfield request ids are UUIDs (OpenAPI: format uuid). Custom-reference ids
// are documented as ids only, so accept a conservative token shape.
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const TOKEN = /^[A-Za-z0-9_-]{1,128}$/;

// ─── Errors ──────────────────────────────────────────────────────────────────
// `status` is Higgsfield's HTTP status (0 for transport failures);
// `httpStatus` is what our gateway route should answer the browser with.
// Mirrors the fal route's falError(): problems with OUR server credentials are
// reported as 502 (bad gateway), never as 401/403 to the user.

export class HiggsfieldError extends Error {
    constructor(message, { status = 0, httpStatus = 502, body = null, correlationId = null, retryable = false } = {}) {
        super(message);
        this.name = 'HiggsfieldError';
        this.status = status;
        this.httpStatus = httpStatus;
        this.body = body;
        this.correlationId = correlationId;
        this.retryable = retryable;
    }
}

/** HIGGSFIELD_API_KEY / HIGGSFIELD_SECRET are not set. Route: 503, like the fal route's missingKey(). */
export class HiggsfieldConfigError extends HiggsfieldError {
    constructor(message = 'HIGGSFIELD_API_KEY and HIGGSFIELD_SECRET are not configured on the server') {
        super(message, { httpStatus: 503 });
        this.name = 'HiggsfieldConfigError';
    }
}

/** 401: our server's key/secret is missing or invalid. Route: 502. */
export class HiggsfieldAuthError extends HiggsfieldError {
    constructor(message, opts) { super(message, { ...opts, httpStatus: 502 }); this.name = 'HiggsfieldAuthError'; }
}

/** 403: the Higgsfield account is out of credits. Route: 402. */
export class HiggsfieldCreditsError extends HiggsfieldError {
    constructor(message, opts) { super(message, { ...opts, httpStatus: 402 }); this.name = 'HiggsfieldCreditsError'; }
}

/** 400/422: invalid parameters, rejected input, or idempotency-key mismatch. Route: same status. */
export class HiggsfieldValidationError extends HiggsfieldError {
    constructor(message, opts) { super(message, { ...opts, httpStatus: opts?.status === 422 ? 422 : 400 }); this.name = 'HiggsfieldValidationError'; }
}

/** 400 "Maximum number of concurrent requests" or 429. Route: 429. */
export class HiggsfieldRateLimitError extends HiggsfieldError {
    constructor(message, opts) { super(message, { ...opts, httpStatus: 429, retryable: true }); this.name = 'HiggsfieldRateLimitError'; }
}

/** 404: request id or model not found for this account. Route: 404. */
export class HiggsfieldNotFoundError extends HiggsfieldError {
    constructor(message, opts) { super(message, { ...opts, httpStatus: 404 }); this.name = 'HiggsfieldNotFoundError'; }
}

/** 423 (model temporarily blocked) / 503 (model disabled or not ready). Route: 503. */
export class HiggsfieldUnavailableError extends HiggsfieldError {
    constructor(message, opts) { super(message, { ...opts, httpStatus: 503, retryable: true }); this.name = 'HiggsfieldUnavailableError'; }
}

// FastAPI envelope: { detail: "..." } or { detail: [{ loc, msg, ... }] } for validation.
export function errorDetail(body, fallback) {
    const detail = body && typeof body === 'object' ? body.detail : undefined;
    if (typeof detail === 'string' && detail) return detail;
    if (Array.isArray(detail) && detail.length) {
        return detail.map((d) => {
            if (typeof d === 'string') return d;
            const loc = Array.isArray(d?.loc) ? d.loc.filter((p) => p !== 'body').join('.') : '';
            const msg = d?.msg || JSON.stringify(d);
            return loc ? `${loc}: ${msg}` : msg;
        }).join('; ');
    }
    if (typeof body === 'string' && body) return body.slice(0, 500);
    if (body && typeof body === 'object' && typeof body.message === 'string') return body.message;
    return fallback;
}

// Status table: https://docs.higgsfield.ai/docs/concepts/errors
export function classifyHttpError(status, body, correlationId = null) {
    const message = errorDetail(body, `Higgsfield HTTP ${status}`);
    const opts = { status, body, correlationId };
    if (status === 401) return new HiggsfieldAuthError(`Higgsfield rejected the server credentials: ${message}`, opts);
    if (status === 403) return new HiggsfieldCreditsError(`Higgsfield account has insufficient credits: ${message}`, opts);
    if (status === 429 || (status === 400 && /concurren/i.test(message))) return new HiggsfieldRateLimitError(message, opts);
    if (status === 400 || status === 422) return new HiggsfieldValidationError(message, opts);
    if (status === 404) return new HiggsfieldNotFoundError(message, opts);
    if (status === 423 || status === 503) return new HiggsfieldUnavailableError(message, opts);
    return new HiggsfieldError(message, { ...opts, httpStatus: 502, retryable: status >= 500 });
}

/** Route helper: { status, body } to answer the browser with (body never contains credentials). */
export function higgsfieldErrorResponse(error) {
    if (error instanceof HiggsfieldError) return { status: error.httpStatus, body: { error: error.message } };
    return { status: 500, body: { error: error?.message || 'Internal error' } };
}

// ─── Credentials ─────────────────────────────────────────────────────────────

export function getCredentials(env = process.env) {
    const keyId = env.HIGGSFIELD_API_KEY?.trim();
    const secret = env.HIGGSFIELD_SECRET?.trim();
    return keyId && secret ? { keyId, secret } : null;
}

export function isHiggsfieldConfigured(env = process.env) {
    return getCredentials(env) !== null;
}

// ─── Client ──────────────────────────────────────────────────────────────────

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

/**
 * @param {object} [options]
 * @param {{keyId: string, secret: string}} [options.credentials]  defaults to env
 * @param {typeof fetch} [options.fetch]
 * @param {string} [options.baseUrl]
 * @param {number} [options.retries]  extra attempts on network errors / 5xx (default 1)
 * @param {(ms: number) => Promise<void>} [options.sleep]
 * @param {'key'|'split'} [options.v1Auth]  auth style for /v1/* routes (see below)
 */
export function createHiggsfieldClient(options = {}) {
    const credentials = options.credentials ?? getCredentials();
    if (!credentials?.keyId || !credentials?.secret) throw new HiggsfieldConfigError();
    const fetchImpl = options.fetch ?? globalThis.fetch;
    const baseUrl = (options.baseUrl ?? HF_BASE_URL).replace(/\/+$/, '');
    const retries = options.retries ?? 1;
    const wait = options.sleep ?? sleep;
    // The docs use `Authorization: Key …` for /v1/custom-references and
    // /v1/text2image/soul-styles too. The MIT reference client
    // (Hikhakk/higgsfield-mcp-unified) sends the legacy split headers to /v1/*
    // instead; set HIGGSFIELD_V1_AUTH=split if the Key scheme is refused there.
    const v1Auth = options.v1Auth ?? (process.env.HIGGSFIELD_V1_AUTH === 'split' ? 'split' : 'key');

    function authHeaders(path) {
        if (v1Auth === 'split' && path.startsWith('/v1/')) {
            return { 'hf-api-key': credentials.keyId, 'hf-secret': credentials.secret };
        }
        return { Authorization: `Key ${credentials.keyId}:${credentials.secret}` };
    }

    async function request(method, path, { body, headers = {}, query, retry = 0, okEmpty = false } = {}) {
        const url = new URL(baseUrl + path);
        for (const [k, v] of Object.entries(query || {})) if (v !== undefined && v !== null) url.searchParams.set(k, String(v));
        for (let attempt = 0; ; attempt++) {
            let response;
            try {
                response = await fetchImpl(url.toString(), {
                    method,
                    headers: {
                        Accept: 'application/json',
                        ...(body !== undefined ? { 'Content-Type': 'application/json' } : {}),
                        ...authHeaders(path),
                        ...headers,
                    },
                    body: body !== undefined ? JSON.stringify(body) : undefined,
                    signal: AbortSignal.timeout(DEFAULT_TIMEOUT_MS),
                });
            } catch (error) {
                if (attempt < retry) { await wait(500 * 2 ** attempt); continue; }
                throw new HiggsfieldError(`Higgsfield request failed: ${error?.message || error}`, { status: 0, httpStatus: 502, retryable: true });
            }
            const correlationId = response.headers?.get?.('X-Correlation-ID') ?? null;
            const text = await response.text();
            let data = null;
            if (text) {
                try { data = JSON.parse(text); } catch { data = text; }
            }
            if (!response.ok) {
                if (response.status >= 500 && attempt < retry) { await wait(500 * 2 ** attempt); continue; }
                throw Object.assign(classifyHttpError(response.status, data, correlationId), { submissionRejected: response.status >= 400 && response.status < 500 && response.status !== 408 });
            }
            if (okEmpty) return data;
            if (!data || typeof data !== 'object') {
                throw new HiggsfieldError(`Higgsfield returned a non-JSON response for ${method} ${path}`, { status: response.status, correlationId });
            }
            return data;
        }
    }

    function modelUrlPath(modelPath) {
        const p = String(modelPath || '').replace(/^\/+/, '');
        if (!MODEL_PATH.test(p) || p.split('/').some((seg) => seg === '.' || seg === '..')) {
            throw new HiggsfieldValidationError(`Invalid Higgsfield model path: ${modelPath}`, { status: 400 });
        }
        return `/${p}`;
    }

    function requestPath(requestId, suffix) {
        if (!UUID.test(String(requestId))) throw new HiggsfieldNotFoundError(`Invalid Higgsfield request id: ${requestId}`, { status: 404 });
        return `/requests/${requestId}/${suffix}`;
    }

    return {
        /**
         * Submit a generation. Sends an Idempotency-Key (generated unless given) and
         * retries network errors / 5xx with the SAME key, which the API turns into a
         * replay of the original request instead of a second charge (docs: concepts/idempotency).
         * @returns {Promise<{request_id: string, status: string, status_url?: string, cancel_url?: string}>}
         */
        async submit(modelPath, input, { idempotencyKey = randomUUID(), webhookUrl } = {}) {
            const data = await request('POST', modelUrlPath(modelPath), {
                body: input ?? {},
                headers: { 'Idempotency-Key': idempotencyKey },
                query: webhookUrl ? { hf_webhook: webhookUrl } : undefined,
                retry: retries,
            });
            if (typeof data.request_id !== 'string' || !data.request_id) {
                throw new HiggsfieldError('Higgsfield submit response has no request_id', { status: 200, body: data });
            }
            return data;
        },

        /** Current state; output fields (images/video/audio/audios) are present once completed. */
        async status(requestId) {
            return request('GET', requestPath(requestId, 'status'), { retry: retries });
        },

        /** Same call as status(): the API has no separate result endpoint. Throws unless completed. */
        async result(requestId) {
            const data = await this.status(requestId);
            if (data.status !== 'completed') {
                throw new HiggsfieldError(`Higgsfield request ${requestId} is ${data.status}${data.error ? `: ${data.error}` : ''}`, { status: 200, httpStatus: 409, body: data });
            }
            return data;
        },

        /** Only while queued; 400 once processing has started. */
        async cancel(requestId) {
            await request('POST', requestPath(requestId, 'cancel'), { okEmpty: true });
        },

        /** Price a request without running it: { credits: "1.500", usd: "0.094" } (docs: concepts/billing-and-retention). */
        async estimate(modelPath, input) {
            return request('POST', `/estimate${modelUrlPath(modelPath)}`, { body: input ?? {}, retry: retries });
        },

        /** Presigned upload: { public_url, upload_url, content_type, upload_headers }. URL valid for 1 hour. */
        async createUploadUrl(contentType) {
            if (!HF_UPLOAD_CONTENT_TYPES.includes(contentType)) {
                throw new HiggsfieldValidationError(`Higgsfield uploads do not accept ${contentType}`, { status: 400 });
            }
            const data = await request('POST', '/files/generate-upload-url', { body: { content_type: contentType } });
            if (typeof data.upload_url !== 'string' || typeof data.public_url !== 'string') {
                throw new HiggsfieldError('Higgsfield returned no upload URL', { status: 200, body: data });
            }
            return data;
        },

        /**
         * Server-side upload of bytes; returns the public URL to pass as image_url/video_url/….
         * The PUT carries every upload_headers entry and NO API credentials.
         */
        async upload(data, contentType) {
            const target = await this.createUploadUrl(contentType);
            let put;
            try {
                put = await fetchImpl(target.upload_url, {
                    method: 'PUT',
                    headers: { 'Content-Type': contentType, ...(target.upload_headers || {}) },
                    body: data,
                    signal: AbortSignal.timeout(UPLOAD_TIMEOUT_MS),
                });
            } catch (error) {
                throw new HiggsfieldError(`Higgsfield upload failed: ${error?.message || error}`, { httpStatus: 502, retryable: true });
            }
            if (!put.ok) throw new HiggsfieldError(`Higgsfield upload PUT failed: HTTP ${put.status}`, { status: put.status, httpStatus: 502 });
            return target.public_url;
        },

        // ─── Soul ID (character training; its own lifecycle, not /requests) ───
        // https://docs.higgsfield.ai/docs/models/soul-id/create-character
        /** body: { name, model_version: 'v1'|'v2'|'cinema', input_images: [{ type:'image_url', image_url }] } -> { id, status, … } */
        async createCustomReference(body) {
            const data = await request('POST', '/v1/custom-references', { body });
            if (typeof data.id !== 'string' || !data.id) {
                throw new HiggsfieldError('Higgsfield custom-reference response has no id', { status: 200, body: data });
            }
            return data;
        },

        /** -> { id, name, model_version, status: not_ready|queued|in_progress|completed|failed, thumbnail_url, fail_reason, … } */
        async getCustomReference(id) {
            if (!TOKEN.test(String(id))) throw new HiggsfieldNotFoundError(`Invalid custom reference id: ${id}`, { status: 404 });
            return request('GET', `/v1/custom-references/${id}`, { retry: retries });
        },

        // ─── Catalog lookups the studio UI may want ───
        /** Soul (v1) styles: [{ id, name, description, preview_url }] — docs: models/soul-standard/generate */
        async listSoulStyles() { return request('GET', '/v1/text2image/soul-styles', { retry: retries }); },
        /** Soul V2 styles — docs: models/soul-2/generate */
        async listSoulV2Styles() { return request('GET', '/v1/text2image/soul-styles/v2', { retry: retries }); },
        /** Genjutsu Restyle presets: { model, items: [{ id, name, preview_url }] } — docs: models/genjutsu/restyle */
        async listRestylePresets() { return request('GET', '/models/higgsfield/genjutsu/restyle/v1.0/presets', { retry: retries }); },
        /** Marketing Studio Image presets: { total, cursor, items } — docs: models/marketing-studio-image/flare */
        async listMarketingPresets({ search, size, cursor } = {}) {
            return request('GET', '/marketing-studio/image/presets', { query: { search, size, cursor }, retry: retries });
        },
    };
}

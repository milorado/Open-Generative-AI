// BytePlus ModelArk (ByteDance's international API) — the video generation task API.
// Docs: https://ai.byteplus.com/ark/region:ap-southeast-1/docs/seedance-2-5
//       https://ai.byteplus.com/ark/region:ap-southeast-1/docs/video-generation-tutorial
//   POST {base}/contents/generations/tasks   { model, content: [...], ratio, duration, ... } -> { id }
//   GET  {base}/contents/generations/tasks/{id}  -> { status, content: { video_url }, error, usage, ... }
//   DELETE {base}/contents/generations/tasks/{id}  cancels a queued task
// Server-only; the key comes from BYTEPLUS_API_KEY and never reaches the browser.

import { createHash } from 'node:crypto';

export const ARK_BASE_URL = 'https://ark.ap-southeast.bytepluses.com/api/v3';
export const SEEDANCE_25_MODEL = 'dreamina-seedance-2-5-260628';

export class BytePlusError extends Error {
    constructor(message, { status = 502, code = null, retryable = false } = {}) {
        super(message);
        this.name = 'BytePlusError';
        this.httpStatus = status;
        this.code = code;
        this.retryable = retryable;
    }
}

export function isBytePlusConfigured(env = process.env) {
    return Boolean(env.BYTEPLUS_API_KEY?.trim());
}

// safety_identifier on every task: one fixed value per end user, hashed. The
// studio has one login, so it's one value per deployment (BYTEPLUS_SAFETY_ID
// overrides the seed, e.g. per brand).
export function safetyIdentifier(env = process.env) {
    const seed = env.BYTEPLUS_SAFETY_ID?.trim() || `fal-studio:${env.NEXT_PUBLIC_STUDIO_NAME || 'studio'}`;
    return createHash('sha256').update(seed).digest('hex').slice(0, 32);
}

export function bytePlusModelId(env = process.env) {
    return env.BYTEPLUS_SEEDANCE_MODEL?.trim() || SEEDANCE_25_MODEL;
}

// Seedance's "this looks like a real person" input block
// (InputImageSensitiveContentDetected.PrivacyInformation and the video variant).
export const isFaceBlock = (code) => typeof code === 'string' && code.endsWith('.PrivacyInformation');

export const FACE_BLOCK_HELP = 'BytePlus refused a face it takes for a real person (it often flags AI characters too). '
    + 'Use a face it trusts: an unedited image from "Seedream 5 · trusted face (BytePlus)" or a Seedance last frame made on this BytePlus account in the last 30 days (use the original link, within 24 h), '
    + 'a digital character from the ModelArk Playground (asset://…), or an asset from your private portrait library.';

// Ark error codes (docs/error-codes) that need the owner in the BytePlus console,
// not a retry: billing, activation, the account's own spend limit, credentials.
const ACCOUNT_HELP = {
    AuthenticationError: 'the API key is missing or invalid — check BYTEPLUS_API_KEY',
    AccessDenied: 'this API key has no access to the model — check its permissions and project in the ModelArk console',
    AccountOverdueError: 'the BytePlus account is overdue — top it up in the Billing Center',
    ModelNotOpen: 'the model is not activated on this account — activate it under ModelArk → Model activation',
    SetLimitExceeded: 'the account hit its own inference limit (Safe Experience Mode) — raise or turn off the limit under ModelArk → Model activation',
};
const ACCOUNT_PREFIXES = ['InvalidEndpointOrModel'];

// Ark is busy or rate-limiting us: fine to retry later or run elsewhere.
const BUSY_CODES = new Set(['ServerOverloaded', 'RequestBurstTooFast', 'InflightBatchsizeExceeded', 'AccountRateLimitExceeded', 'APIAccountRpmRateLimitExceeded']);
const isBusyCode = (code) => BUSY_CODES.has(code) || /^(RateLimitExceeded\.|ModelAccount\w*RateLimitExceeded$)/.test(code);

export const isCopyrightBlock = (code) => typeof code === 'string' && code.endsWith('.PolicyViolation');
export const isOutputModeration = (code) => typeof code === 'string' && /^Output\w*SensitiveContentDetected/.test(code);

function accountProblem(code, message) {
    if (code === 'QuotaExceeded') return /trial/i.test(message) ? 'the free trial quota for this model is used up — buy credits or a resource pack in the ModelArk console' : null;
    if (ACCOUNT_HELP[code]) return ACCOUNT_HELP[code];
    if (ACCOUNT_PREFIXES.some((p) => code?.startsWith(p))) return 'the model or endpoint is not available to this account — check BYTEPLUS_SEEDANCE_MODEL and model activation';
    return null;
}

// Plain-English text for an Ark error code (submit errors and failed tasks alike).
export function describeArkError(code, raw) {
    if (isFaceBlock(code)) return `${FACE_BLOCK_HELP} (${raw})`;
    if (isCopyrightBlock(code)) return `BytePlus refused this as possibly copyrighted material (a brand, character or artwork) — change the prompt or reference. (${raw})`;
    if (isOutputModeration(code)) return `BytePlus's filter blocked the result, so it wasn't billed — try again, or reword the prompt if it repeats. (${raw})`;
    if (code === 'OutputImageSensitiveContentDetected.DeepFake') return `BytePlus refused an image that looks like an ID document or certificate. (${raw})`;
    return raw;
}

// Maps an Ark HTTP error onto what our gateway answers the browser with, by
// error code first (docs/error-codes), then HTTP status. Account problems are a
// 502 like a bad server key (the owner fixes them); busy/rate limits are 429.
export function classifyArkError(status, body) {
    const code = body?.error?.code ?? null;
    const raw = body?.error?.message || `BytePlus request failed (${status})`;
    const account = accountProblem(code, raw);
    if (account) return new BytePlusError(`BytePlus account problem: ${account}. (${raw})`, { status: 502, code });
    if (isBusyCode(code) || code === 'QuotaExceeded') return new BytePlusError(`BytePlus is busy: ${raw}`, { status: 429, code, retryable: true });
    const message = describeArkError(code, raw);
    if (status === 401 || status === 403) return new BytePlusError(`BytePlus rejected the server credentials: ${message}`, { status: 502, code });
    if (status === 429) return new BytePlusError(message, { status: 429, code, retryable: true });
    if (status === 400 || status === 422) return new BytePlusError(message, { status: 400, code });
    if (status === 404) return new BytePlusError(message, { status: 404, code });
    return new BytePlusError(message, { status: 502, code, retryable: status >= 500 });
}

export function createArkClient({ apiKey = process.env.BYTEPLUS_API_KEY, baseUrl = process.env.BYTEPLUS_BASE_URL || ARK_BASE_URL, fetchImpl = fetch, timeoutMs = 60_000 } = {}) {
    if (!apiKey?.trim()) throw new BytePlusError('BYTEPLUS_API_KEY is not configured on the server', { status: 503 });
    const base = baseUrl.replace(/\/+$/, '');

    async function request(method, path, body) {
        let res;
        try {
            res = await fetchImpl(`${base}${path}`, {
                method,
                headers: { Authorization: `Bearer ${apiKey.trim()}`, 'Content-Type': 'application/json' },
                body: body === undefined ? undefined : JSON.stringify(body),
                signal: AbortSignal.timeout(timeoutMs),
            });
        } catch (error) {
            throw new BytePlusError(`BytePlus is unreachable: ${error.message}`, { status: 502, retryable: true });
        }
        const text = await res.text();
        let data = null;
        try { data = text ? JSON.parse(text) : null; } catch { /* non-JSON error page */ }
        if (!res.ok) throw Object.assign(classifyArkError(res.status, data), { submissionRejected: res.status >= 400 && res.status < 500 && res.status !== 408 });
        return data;
    }

    return {
        async createTask(task) {
            const data = await request('POST', '/contents/generations/tasks', task);
            if (!data?.id) throw new BytePlusError('BytePlus returned no task id', { status: 502 });
            return data.id;
        },
        getTask: (id) => request('GET', `/contents/generations/tasks/${encodeURIComponent(id)}`),
        // Only a task still 'queued' can be cancelled; a running one finishes (and bills).
        cancelTask: (id) => request('DELETE', `/contents/generations/tasks/${encodeURIComponent(id)}`),
        // Image generation is synchronous: { data: [{ url, size }], usage }.
        // Image URLs expire 24 h after generation.
        generateImage: (body) => request('POST', '/images/generations', body),
    };
}

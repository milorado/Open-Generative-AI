// BytePlus ModelArk (ByteDance's international API) — the video generation task API.
// Docs: https://ai.byteplus.com/ark/region:ap-southeast-1/docs/seedance-2-5
//       https://ai.byteplus.com/ark/region:ap-southeast-1/docs/video-generation-tutorial
//   POST {base}/contents/generations/tasks   { model, content: [...], ratio, duration, ... } -> { id }
//   GET  {base}/contents/generations/tasks/{id}  -> { status, content: { video_url }, error, usage, ... }
// Server-only; the key comes from BYTEPLUS_API_KEY and never reaches the browser.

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

export function bytePlusModelId(env = process.env) {
    return env.BYTEPLUS_SEEDANCE_MODEL?.trim() || SEEDANCE_25_MODEL;
}

// Seedance's "this looks like a real person" input block
// (InputImageSensitiveContentDetected.PrivacyInformation and the video variant).
export const isFaceBlock = (code) => typeof code === 'string' && code.endsWith('.PrivacyInformation');

export const FACE_BLOCK_HELP = 'BytePlus refused a face it takes for a real person (it often flags AI characters too). '
    + 'Use a face it trusts: an unedited image from "Seedream 5 · trusted face (BytePlus)" or a Seedance last frame made on this BytePlus account in the last 30 days (use the original link, within 24 h), '
    + 'a digital character from the ModelArk Playground (asset://…), or an asset from your private portrait library.';

// Maps an Ark HTTP error onto what our gateway answers the browser with.
// 401/403 mean our server key or account (activation, region) is wrong: 502, like fal.
export function classifyArkError(status, body) {
    const code = body?.error?.code ?? null;
    const raw = body?.error?.message || `BytePlus request failed (${status})`;
    const message = isFaceBlock(code) ? `${FACE_BLOCK_HELP} (${raw})` : raw;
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
        if (!res.ok) throw classifyArkError(res.status, data);
        return data;
    }

    return {
        async createTask(task) {
            const data = await request('POST', '/contents/generations/tasks', task);
            if (!data?.id) throw new BytePlusError('BytePlus returned no task id', { status: 502 });
            return data.id;
        },
        getTask: (id) => request('GET', `/contents/generations/tasks/${encodeURIComponent(id)}`),
        // Image generation is synchronous: { data: [{ url, size }], usage }.
        // Image URLs expire 24 h after generation.
        generateImage: (body) => request('POST', '/images/generations', body),
    };
}

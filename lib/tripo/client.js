// Tripo's own API (V3), the primary backend for the 3D models
// (lib/tripo/models.js). Docs: https://developers.tripo3d.ai/llms.txt
//   POST {base}/generation/text-to-model | image-to-model  { model, ... } -> { code: 0, data: { task_id } }
//   GET  {base}/tasks/{task_id}  -> { code: 0, data: { status, progress, output, credits_consumed, error_code, error_message } }
// Errors: { code, message, suggestion, request_id } with an HTTP status.
// Server-only; the key comes from TRIPO_API_KEY and never reaches the browser.

export const TRIPO_BASE_URL = 'https://openapi.tripo3d.ai/v3';

export class TripoError extends Error {
    constructor(message, { status = 502, code = null, retryable = false } = {}) {
        super(message);
        this.name = 'TripoError';
        this.httpStatus = status;
        this.code = code;
        this.retryable = retryable;
    }
}

export function isTripoConfigured(env = process.env) {
    return Boolean(env.TRIPO_API_KEY?.trim());
}

// Content-policy refusal (code 2008, or a task that ends 'banned'). The same
// Tripo model on fal would refuse it too, so it is never retried there.
export const CONTENT_POLICY = 2008;
export const isContentPolicy = (code) => Number(code) === CONTENT_POLICY;

// Account problems the owner fixes on developers.tripo3d.ai, not by retrying.
const ACCOUNT_HELP = {
    1000: 'the API key is invalid or was deleted — check TRIPO_API_KEY',
    1001: 'the API key is missing — check TRIPO_API_KEY',
    2010: 'the account is out of credits — buy more at developers.tripo3d.ai/en/pricing',
    2015: 'this API version is deprecated — update lib/tripo',
};
// Rate (1007) and concurrency (2000, per task category) limits: busy, try fal.
const BUSY = new Set([1007, 2000]);
// Bad parameters or input files: the request itself has to change.
const BAD_INPUT = new Set([1004, 2002, 2003, 2004, 2018]);

// Maps a Tripo error onto what our gateway answers the browser with, by Tripo's
// code first (docs/error-handling), then HTTP status.
export function classifyTripoError(status, body) {
    const code = Number.isFinite(Number(body?.code)) ? Number(body.code) : null;
    const raw = [body?.message, body?.suggestion].filter(Boolean).join(' ') || `Tripo request failed (${status})`;
    if (ACCOUNT_HELP[code]) return new TripoError(`Tripo account problem: ${ACCOUNT_HELP[code]}. (${raw})`, { status: 502, code });
    if (BUSY.has(code) || status === 429) return new TripoError(`Tripo is busy: ${raw}`, { status: 429, code, retryable: true });
    if (isContentPolicy(code)) return new TripoError(`Tripo refused this input under its content policy — change the prompt or image. (${raw})`, { status: 400, code });
    if (status === 401 || status === 403) return new TripoError(`Tripo rejected the server key: ${raw}`, { status: 502, code });
    if (BAD_INPUT.has(code) || status === 400 || status === 422) return new TripoError(raw, { status: 400, code });
    if (status === 404) return new TripoError(raw, { status: 404, code });
    return new TripoError(raw, { status: 502, code, retryable: status >= 500 });
}

export function createTripoClient({ apiKey = process.env.TRIPO_API_KEY, baseUrl = process.env.TRIPO_BASE_URL || TRIPO_BASE_URL, fetchImpl = fetch, timeoutMs = 60_000 } = {}) {
    if (!apiKey?.trim()) throw new TripoError('TRIPO_API_KEY is not configured on the server', { status: 503 });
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
            throw new TripoError(`Tripo is unreachable: ${error.message}`, { status: 502, retryable: true });
        }
        const text = await res.text();
        let data = null;
        try { data = text ? JSON.parse(text) : null; } catch { /* non-JSON error page */ }
        if (!res.ok || (data && data.code !== undefined && data.code !== 0)) throw Object.assign(classifyTripoError(res.status, data), { submissionRejected: (res.status >= 400 && res.status < 500 && res.status !== 408) || (res.ok && data?.code !== undefined && data.code !== 0) });
        return data?.data ?? null;
    }

    return {
        async createTask(path, body) {
            const data = await request('POST', path, body);
            if (!data?.task_id) throw new TripoError('Tripo returned no task id', { status: 502 });
            return data.task_id;
        },
        getTask: (id) => request('GET', `/tasks/${encodeURIComponent(id)}`),
        getBalance: () => request('GET', '/account/balance'),
        // Uploads a model or image file (multipart) -> file_token for `input`.
        async uploadFile(bytes, filename, contentType = 'application/octet-stream') {
            const form = new FormData();
            form.append('file', new Blob([bytes], { type: contentType }), filename);
            let res;
            try {
                res = await fetchImpl(`${base}/files`, {
                    method: 'POST',
                    headers: { Authorization: `Bearer ${apiKey.trim()}` },
                    body: form,
                    signal: AbortSignal.timeout(Math.max(timeoutMs, 300_000)),
                });
            } catch (error) {
                throw new TripoError(`Tripo upload failed: ${error.message}`, { status: 502, retryable: true });
            }
            const text = await res.text();
            let data = null;
            try { data = text ? JSON.parse(text) : null; } catch { /* non-JSON error page */ }
            if (!res.ok || (data && data.code !== 0)) throw classifyTripoError(res.status, data);
            if (!data?.data?.file_token) throw new TripoError('Tripo returned no file token', { status: 502 });
            return data.data.file_token;
        },
    };
}

// Replicate's HTTP API, for the official model listings we run there
// (lib/replicate/models.js). Docs: https://replicate.com/docs/reference/http
//   POST {base}/models/{owner}/{name}/predictions  { input }  -> prediction
//   GET  {base}/predictions/{id}                               -> prediction
//   POST {base}/predictions/{id}/cancel
// prediction = { id, status: starting|processing|succeeded|failed|canceled|aborted, output, error }
// Inputs, outputs and their files are deleted an hour after an API prediction,
// so the gateway watches every prediction and copies its output to the library.
// Server-only; the token comes from REPLICATE_API_TOKEN and never reaches the browser.

export const REPLICATE_BASE_URL = 'https://api.replicate.com/v1';

export class ReplicateError extends Error {
    constructor(message, { status = 502, retryable = false } = {}) {
        super(message);
        this.name = 'ReplicateError';
        this.httpStatus = status;
        this.retryable = retryable;
    }
}

export function isReplicateConfigured(env = process.env) {
    return Boolean(env.REPLICATE_API_TOKEN?.trim());
}

// Maps a Replicate HTTP error onto what our gateway answers the browser with.
// Token and billing problems are the owner's to fix (502, like a bad fal key).
export function classifyReplicateError(status, body) {
    const detail = typeof body?.detail === 'string' ? body.detail : body?.title || `Replicate request failed (${status})`;
    if (status === 401 || status === 403) return new ReplicateError(`Replicate rejected the server token: ${detail}`, { status: 502 });
    if (status === 402) return new ReplicateError(`Replicate account problem: ${detail} — add credit at replicate.com/account/billing`, { status: 502 });
    if (status === 429) return new ReplicateError(`Replicate is rate-limiting us: ${detail}`, { status: 429, retryable: true });
    if (status === 400 || status === 422) return new ReplicateError(detail, { status: 400 });
    if (status === 404) return new ReplicateError(detail, { status: 404 });
    return new ReplicateError(detail, { status: 502, retryable: status >= 500 });
}

export function createReplicateClient({ token = process.env.REPLICATE_API_TOKEN, baseUrl = process.env.REPLICATE_BASE_URL || REPLICATE_BASE_URL, fetchImpl = fetch, timeoutMs = 60_000 } = {}) {
    if (!token?.trim()) throw new ReplicateError('REPLICATE_API_TOKEN is not configured on the server', { status: 503 });
    const base = baseUrl.replace(/\/+$/, '');

    async function request(method, path, body) {
        let res;
        try {
            res = await fetchImpl(`${base}${path}`, {
                method,
                headers: { Authorization: `Bearer ${token.trim()}`, 'Content-Type': 'application/json' },
                body: body === undefined ? undefined : JSON.stringify(body),
                signal: AbortSignal.timeout(timeoutMs),
            });
        } catch (error) {
            throw new ReplicateError(`Replicate is unreachable: ${error.message}`, { status: 502, retryable: true });
        }
        const text = await res.text();
        let data = null;
        try { data = text ? JSON.parse(text) : null; } catch { /* non-JSON error page */ }
        if (!res.ok) throw Object.assign(classifyReplicateError(res.status, data), { submissionRejected: res.status >= 400 && res.status < 500 && res.status !== 408 });
        return data;
    }

    return {
        async createPrediction(model, input) {
            const data = await request('POST', `/models/${model}/predictions`, { input });
            if (!data?.id) throw new ReplicateError('Replicate returned no prediction id', { status: 502 });
            return data;
        },
        getPrediction: (id) => request('GET', `/predictions/${encodeURIComponent(id)}`),
        cancelPrediction: (id) => request('POST', `/predictions/${encodeURIComponent(id)}/cancel`),
    };
}

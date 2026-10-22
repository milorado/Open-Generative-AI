// What of a studio request is stored with a library item. The studio never
// sends credentials (the gateway holds them), but the params are stored and
// shown back, so anything that looks secret is dropped anyway, query-string
// signatures are redacted from URLs, and large blobs (data: URIs) are cut.

const SECRET_KEY = /(^|_|-)(api_?key|key|token|secret|password|passwd|authorization|auth|cookie|session|signature|credential)s?($|_|-)/i;
const SECRET_QUERY = /^(x-amz-signature|x-amz-credential|x-amz-security-token|x-goog-signature|x-goog-credential|signature|sig|token|access_token|key|api_key|apikey|auth|expires)$/i;

const MAX_STRING = 4000;
const MAX_ARRAY = 50;
const MAX_DEPTH = 4;
const MAX_JSON = 32 * 1024;

function redactUrl(value) {
    if (!/^https?:\/\//i.test(value)) return value;
    try {
        const url = new URL(value);
        let changed = false;
        for (const name of [...url.searchParams.keys()]) {
            if (SECRET_QUERY.test(name)) {
                url.searchParams.set(name, 'REDACTED');
                changed = true;
            }
        }
        if (url.username || url.password) {
            url.username = '';
            url.password = '';
            changed = true;
        }
        return changed ? url.toString() : value;
    } catch {
        return value;
    }
}

function clean(value, depth) {
    if (value === null || typeof value === 'boolean') return value;
    if (typeof value === 'number') return Number.isFinite(value) ? value : null;
    if (typeof value === 'string') {
        if (value.startsWith('data:')) return `[data URI, ${value.length} chars]`;
        const v = redactUrl(value);
        return v.length > MAX_STRING ? `${v.slice(0, MAX_STRING)}…` : v;
    }
    if (depth >= MAX_DEPTH) return undefined;
    if (Array.isArray(value)) return value.slice(0, MAX_ARRAY).map((v) => clean(v, depth + 1)).filter((v) => v !== undefined);
    if (typeof value === 'object') {
        const out = {};
        for (const [k, v] of Object.entries(value)) {
            if (SECRET_KEY.test(k)) continue;
            const c = clean(v, depth + 1);
            if (c !== undefined) out[k] = c;
        }
        return out;
    }
    return undefined; // functions, symbols, bigint
}

/** A JSON-safe, secret-free copy of the request params (at most ~32 KB serialized). */
export function sanitizeParams(params) {
    if (!params || typeof params !== 'object' || Array.isArray(params)) return {};
    const out = clean(params, 0) || {};
    if (JSON.stringify(out).length <= MAX_JSON) return out;
    // Still too big: keep the scalar settings, drop long values.
    const slim = {};
    for (const [k, v] of Object.entries(out)) {
        if (typeof v !== 'string' || v.length <= 500) slim[k] = Array.isArray(v) ? v.slice(0, 10) : v;
    }
    return JSON.stringify(slim).length <= MAX_JSON ? slim : {};
}

/** The prompt to show and search for an item: the studio's prompt, text or script field. */
export function promptOf(params) {
    if (!params || typeof params !== 'object') return null;
    for (const key of ['prompt', 'text', 'script', 'text_prompt', 'tags', 'lyrics']) {
        if (typeof params[key] === 'string' && params[key].trim()) return params[key].slice(0, 20000);
    }
    return null;
}

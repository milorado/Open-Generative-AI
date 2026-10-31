// /api/qc input handling: body validation, the media URL policy, a capped
// streaming download, and the per-server QC slot (one QC at a time, a short
// wait queue).
//
// URL policy: https only. Outside production (NODE_ENV !== 'production') plain
// http is also accepted for localhost / 127.0.0.1 / [::1] so a locally served
// test clip can be QC'd. In production, hosts that are loopback, private,
// link-local or metadata IP literals (and "localhost") are refused, and every
// redirect hop is re-checked. Names that only resolve to private addresses
// (DNS rebinding) are not detected; the route sits behind the studio password.

import { createWriteStream } from 'node:fs';
import { rm } from 'node:fs/promises';
import path from 'node:path';
import { Readable } from 'node:stream';
import { pipeline } from 'node:stream/promises';
import { BRAND_IDS, REMIX_VALUES } from './brands.js';

const envNumber = (name, fallback) => {
    const n = Number(process.env[name]);
    return Number.isFinite(n) && n > 0 ? n : fallback;
};

export const LIMITS = Object.freeze({
    maxBytes: envNumber('QC_MAX_MB', 200) * 1024 * 1024,
    maxSeconds: envNumber('QC_MAX_SECONDS', 180),
    maxUrl: 2048,
    maxPrompt: 8000,
    maxTranscript: 20000,
    maxDisclosure: 500,
    maxId: 120,
    downloadTimeoutMs: 120_000,
    maxRedirects: 3,
});

export class QcInputError extends Error {
    constructor(message, status = 400) {
        super(message);
        this.status = status;
    }
}

const LOCAL_HOSTS = new Set(['localhost', '127.0.0.1', '[::1]', '::1']);

function isPrivateHost(hostname) {
    const h = hostname.toLowerCase().replace(/^\[|\]$/g, '');
    if (h === 'localhost' || h.endsWith('.localhost') || h.endsWith('.internal') || h === 'metadata.google.internal') return true;
    const v4 = h.match(/^(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})$/);
    if (v4) {
        const [a, b] = [Number(v4[1]), Number(v4[2])];
        return a === 0 || a === 10 || a === 127 || (a === 169 && b === 254) || (a === 172 && b >= 16 && b <= 31)
            || (a === 192 && b === 168) || (a === 100 && b >= 64 && b <= 127) || a >= 224;
    }
    if (h.includes(':')) {
        return h === '::' || h === '::1' || h.startsWith('fc') || h.startsWith('fd') || h.startsWith('fe80') || h.startsWith('::ffff:');
    }
    return false;
}

// Returns null when the URL may be fetched, else the reason.
export function mediaUrlProblem(value, { nodeEnv = process.env.NODE_ENV } = {}) {
    if (typeof value !== 'string' || !value.trim()) return 'url is required';
    if (value.length > LIMITS.maxUrl) return `url is longer than ${LIMITS.maxUrl} characters`;
    let url;
    try {
        url = new URL(value.trim());
    } catch {
        return 'url is not a valid URL';
    }
    if (url.username || url.password) return 'url must not carry credentials';
    const dev = nodeEnv !== 'production';
    const local = LOCAL_HOSTS.has(url.hostname.toLowerCase());
    if (url.protocol === 'http:' && dev && local) return null;
    if (url.protocol !== 'https:') {
        return dev ? 'url must be https (http is allowed only for localhost outside production)' : 'url must be https';
    }
    if (!dev && isPrivateHost(url.hostname)) return 'url points at a private or local address';
    if (dev && isPrivateHost(url.hostname) && !local) return 'url points at a private address';
    return null;
}

const optString = (body, key, max) => {
    const v = body[key];
    if (v === undefined || v === null) return { value: '' };
    if (typeof v !== 'string') return { error: `${key} must be a string` };
    if (v.length > max) return { error: `${key} is longer than ${max} characters` };
    return { value: v.trim() };
};

const optBool = (body, key) => {
    const v = body[key];
    if (v === undefined || v === null || v === '') return { value: false };
    if (typeof v === 'boolean') return { value: v };
    return { error: `${key} must be true or false` };
};

// Validates POST { url, prompt?, brand?, loop?, transcript?, disclosure?, allow_silent?, final_cut?, remix?, id? }.
// final_cut: the clip is a finished cut (end card added), so BRAND_MISSING and
// CTA_LATE are judged. remix: 'recreate' | 'format' when the clip remixes a
// source video ('recreate' turns on SOURCE_PERSON_KEPT).
// Returns { error } or the normalized input.
export function validateQcInput(body, { nodeEnv } = {}) {
    if (!body || typeof body !== 'object' || Array.isArray(body)) return { error: 'Expected a JSON object' };
    const urlProblem = mediaUrlProblem(body.url, { nodeEnv });
    if (urlProblem) return { error: urlProblem };

    const fields = {
        prompt: optString(body, 'prompt', LIMITS.maxPrompt),
        transcript: optString(body, 'transcript', LIMITS.maxTranscript),
        disclosure: optString(body, 'disclosure', LIMITS.maxDisclosure),
        id: optString(body, 'id', LIMITS.maxId),
        brand: optString(body, 'brand', 40),
        loop: optBool(body, 'loop'),
        allow_silent: optBool(body, 'allow_silent'),
        final_cut: optBool(body, 'final_cut'),
        remix: optString(body, 'remix', 20),
    };
    for (const f of Object.values(fields)) if (f.error) return { error: f.error };
    const brand = fields.brand.value === 'none' ? '' : fields.brand.value;
    if (brand && !BRAND_IDS.includes(brand)) return { error: `brand must be one of ${BRAND_IDS.join(', ')} (or empty)` };
    const remix = fields.remix.value === 'none' ? '' : fields.remix.value;
    if (!REMIX_VALUES.includes(remix)) return { error: 'remix must be recreate, format or empty' };

    return {
        url: body.url.trim(),
        prompt: fields.prompt.value,
        transcript: fields.transcript.value,
        disclosure: fields.disclosure.value,
        id: fields.id.value || 'clip',
        brand,
        loop: fields.loop.value,
        allowSilent: fields.allow_silent.value,
        finalCut: fields.final_cut.value,
        remix,
    };
}

const MEDIA_EXT = /\.(mp4|mov|m4v|webm|mkv)$/i;

// Streams url into dir with a byte cap and a timeout, following at most
// maxRedirects redirects (each re-checked against the URL policy).
export async function fetchMedia(url, dir, { maxBytes = LIMITS.maxBytes, timeoutMs = LIMITS.downloadTimeoutMs, fetchImpl = fetch, nodeEnv } = {}) {
    const signal = AbortSignal.timeout(timeoutMs);
    let current = url;
    let res;
    for (let hop = 0; ; hop++) {
        const problem = mediaUrlProblem(current, { nodeEnv });
        if (problem) throw new QcInputError(hop ? `redirect refused: ${problem}` : problem);
        try {
            res = await fetchImpl(current, { redirect: 'manual', signal, headers: { 'user-agent': 'Mozilla/5.0 studio-qc' } });
        } catch (error) {
            throw new QcInputError(error?.name === 'TimeoutError' ? 'download timed out' : `could not download the clip: ${error.message}`, 422);
        }
        if (res.status >= 300 && res.status < 400 && res.headers.get('location')) {
            if (hop >= LIMITS.maxRedirects) throw new QcInputError('too many redirects', 422);
            current = new URL(res.headers.get('location'), current).toString();
            continue;
        }
        break;
    }
    if (!res.ok) throw new QcInputError(`download failed: HTTP ${res.status}`, 422);
    const type = res.headers.get('content-type') || '';
    if (/^(text\/html|application\/json|image\/)/i.test(type)) throw new QcInputError(`url is not a video (content-type ${type.split(';')[0]})`, 422);
    const length = Number(res.headers.get('content-length') || 0);
    if (length > maxBytes) throw new QcInputError(`clip is larger than ${Math.round(maxBytes / 1048576)} MB`, 413);
    if (!res.body) throw new QcInputError('download returned no body', 422);

    const ext = (new URL(current).pathname.match(MEDIA_EXT)?.[0] || '.mp4').toLowerCase();
    const file = path.join(dir, `input${ext}`);
    let bytes = 0;
    const counter = async function* count(source) {
        for await (const chunk of source) {
            bytes += chunk.length;
            if (bytes > maxBytes) throw new QcInputError(`clip is larger than ${Math.round(maxBytes / 1048576)} MB`, 413);
            yield chunk;
        }
    };
    try {
        await pipeline(Readable.fromWeb(res.body), counter, createWriteStream(file));
    } catch (error) {
        await rm(file, { force: true });
        if (error instanceof QcInputError) throw error;
        throw new QcInputError(error?.name === 'TimeoutError' || error?.name === 'AbortError' ? 'download timed out' : `download failed: ${error.message}`, 422);
    }
    if (!bytes) throw new QcInputError('downloaded clip is empty', 422);
    return { file, bytes };
}

// One QC at a time per server; up to maxWaiting more wait their turn, the rest
// are refused (the caller answers 429). acquire() resolves to a release fn.
export function createSlot({ concurrency = 1, maxWaiting = 4 } = {}) {
    let active = 0;
    const waiting = [];
    const next = () => {
        while (active < concurrency && waiting.length) {
            active++;
            waiting.shift()(release);
        }
    };
    function release() {
        active--;
        next();
    }
    return {
        acquire() {
            if (active < concurrency) {
                active++;
                let done = false;
                return Promise.resolve(() => {
                    if (!done) {
                        done = true;
                        release();
                    }
                });
            }
            if (waiting.length >= maxWaiting) return null;
            return new Promise((resolve) => {
                waiting.push((rel) => {
                    let done = false;
                    resolve(() => {
                        if (!done) {
                            done = true;
                            rel();
                        }
                    });
                });
            });
        },
        get active() {
            return active;
        },
        get waiting() {
            return waiting.length;
        },
    };
}

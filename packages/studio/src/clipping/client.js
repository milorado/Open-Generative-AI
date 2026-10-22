// Clipping studio logic (no React): calls to /api/clipping, polling, and the
// small formatters the studio uses. Options live in options.js (shared with
// the server).

import { DEFAULT_OPTIONS, normalizeClippingOptions, normalizeVideoUrl } from './options.js';

export * from './options.js';

export const CLIPPING_URL = '/api/clipping';
export const POLL_MS = 3000;
export const MAX_UPLOAD_BYTES = 4 * 1024 * 1024 * 1024;
export const TERMINAL_STATUSES = ['done', 'failed', 'canceled'];

export class ClippingError extends Error {
    constructor(message, status, data) {
        super(message);
        this.name = 'ClippingError';
        this.status = status;
        this.data = data;
    }
}

async function call(path, { method = 'GET', body, fetchImpl = globalThis.fetch, signal } = {}) {
    let res;
    try {
        res = await fetchImpl(path, {
            method,
            headers: body ? { 'Content-Type': 'application/json' } : undefined,
            body: body ? JSON.stringify(body) : undefined,
            signal,
        });
    } catch (error) {
        if (error?.name === 'AbortError') throw error;
        throw new ClippingError('Could not reach the server.', 0);
    }
    const data = await res.json().catch(() => null);
    if (!res.ok) {
        const message = data?.error || (res.status === 404 ? 'The clipping service is not installed on this server.' : `Request failed (${res.status})`);
        throw new ClippingError(message, res.status, data);
    }
    return data;
}

// The POST body for a plan or a job. Throws ClippingError(400) on bad input.
export function jobRequest(videoUrl, options = {}) {
    const url = normalizeVideoUrl(videoUrl || '');
    if (!url) throw new ClippingError('Upload a video or paste an http(s) video URL first.', 400);
    const { options: normalized, error } = normalizeClippingOptions({ ...DEFAULT_OPTIONS, ...options });
    if (error) throw new ClippingError(error, 400);
    return { video_url: url, options: normalized };
}

// GET /api/clipping -> { available, missing, jobs }. Never throws.
export async function checkClipping({ fetchImpl } = {}) {
    try {
        return await call(CLIPPING_URL, { fetchImpl });
    } catch (error) {
        return { available: false, missing: [], jobs: [], reason: error.message };
    }
}

export async function planClipping(videoUrl, options, { fetchImpl } = {}) {
    const data = await call(CLIPPING_URL, { method: 'POST', body: { ...jobRequest(videoUrl, options), plan: true }, fetchImpl });
    return data.plan;
}

// Starts a job at the confirmed price (the server refuses with 409 if the estimate went up).
export async function startClipping(videoUrl, options, { maxUsd, fetchImpl } = {}) {
    const body = jobRequest(videoUrl, options);
    if (Number.isFinite(maxUsd)) body.max_usd = maxUsd;
    return call(CLIPPING_URL, { method: 'POST', body, fetchImpl });
}

export async function getClippingJob(id, { fetchImpl, signal } = {}) {
    return (await call(`${CLIPPING_URL}/${encodeURIComponent(id)}`, { fetchImpl, signal })).job;
}

export async function cancelClippingJob(id, { fetchImpl } = {}) {
    return (await call(`${CLIPPING_URL}/${encodeURIComponent(id)}`, { method: 'DELETE', fetchImpl })).job;
}

export const isTerminal = (job) => TERMINAL_STATUSES.includes(job?.status);

/**
 * Polls a job until it finishes. onUpdate(job) runs on every poll. Network
 * hiccups are retried; a 404 (job gone) stops with an error.
 */
export async function pollClippingJob(id, { onUpdate, signal, intervalMs = POLL_MS, fetchImpl, sleep } = {}) {
    const wait = sleep || ((ms) => new Promise((resolve, reject) => {
        const t = setTimeout(resolve, ms);
        signal?.addEventListener('abort', () => {
            clearTimeout(t);
            reject(new DOMException('Aborted', 'AbortError'));
        }, { once: true });
    }));
    let failures = 0;
    for (;;) {
        if (signal?.aborted) throw new DOMException('Aborted', 'AbortError');
        try {
            const job = await getClippingJob(id, { fetchImpl, signal });
            failures = 0;
            onUpdate?.(job);
            if (isTerminal(job)) return job;
        } catch (error) {
            if (error?.name === 'AbortError') throw error;
            if (error.status === 404 || error.status === 400) throw error;
            failures += 1;
            if (failures >= 10) throw error;
        }
        await wait(intervalMs);
    }
}

// ── Formatting ───────────────────────────────────────────────────────────────

export function formatClock(sec) {
    if (!Number.isFinite(sec)) return '0:00';
    const s = Math.max(0, Math.round(sec));
    const h = Math.floor(s / 3600);
    const m = Math.floor((s % 3600) / 60);
    const r = String(s % 60).padStart(2, '0');
    return h ? `${h}:${String(m).padStart(2, '0')}:${r}` : `${m}:${r}`;
}

export function formatUsd(usd) {
    if (!Number.isFinite(usd)) return '—';
    if (usd > 0 && usd < 0.01) return '< $0.01';
    return `$${usd.toFixed(2)}`;
}

export function formatBytes(bytes) {
    if (!Number.isFinite(bytes) || bytes <= 0) return '';
    if (bytes >= 1024 ** 3) return `${(bytes / 1024 ** 3).toFixed(1)} GB`;
    return `${Math.round(bytes / 1024 ** 2)} MB`;
}

export function clipFileName(clip, ext = 'mp4') {
    const base = clip?.file_name ? clip.file_name.replace(/\.[a-z0-9]+$/i, '') : `clip-${(clip?.index ?? 0) + 1}`;
    return `${base}.${ext}`;
}

// A text file download in the browser (the .srt comes inline with each clip).
export function downloadText(text, filename, type = 'application/x-subrip') {
    const blob = new Blob([text], { type });
    const url = URL.createObjectURL(blob);
    const a = document.createElement('a');
    a.href = url;
    a.download = filename;
    document.body.appendChild(a);
    a.click();
    a.remove();
    setTimeout(() => URL.revokeObjectURL(url), 1000);
}

export async function downloadUrl(url, filename) {
    try {
        const res = await fetch(url);
        if (!res.ok) throw new Error(String(res.status));
        const blob = await res.blob();
        const objectUrl = URL.createObjectURL(blob);
        const a = document.createElement('a');
        a.href = objectUrl;
        a.download = filename;
        document.body.appendChild(a);
        a.click();
        a.remove();
        setTimeout(() => URL.revokeObjectURL(objectUrl), 1000);
    } catch {
        window.open(url, '_blank', 'noopener');
    }
}

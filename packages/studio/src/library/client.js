// Browser helpers for the asset library, spend tracking and HyperFrames export
// (server: app/api/library, app/api/spend, app/api/hyperframes, app/api/media).
// Any studio can use these; estimateLocally() needs no network at all.

import { estimateCost } from '../pricing.js';

async function request(url, options = {}) {
    const response = await fetch(url, {
        ...options,
        headers: { ...(options.body ? { 'Content-Type': 'application/json' } : {}), ...(options.headers || {}) },
    });
    if (response.status === 401 && typeof window !== 'undefined' && window.location.pathname !== '/login') {
        const { pathname, search } = window.location;
        window.location.assign(`/login?next=${encodeURIComponent(pathname + search)}`);
    }
    if (!response.ok) {
        let message = `${response.status} ${response.statusText}`;
        try {
            const body = await response.json();
            if (body?.error) message = body.error;
        } catch { /* not JSON */ }
        const error = new Error(message);
        error.status = response.status;
        throw error;
    }
    return response;
}

const json = async (url, options) => (await request(url, options)).json();

/**
 * List library items.
 * @param {{ kind?, model?, requestId?, q?, tag?, favorite?, from?, to?, limit?, offset?, facets? }} filters
 */
export function listLibrary(filters = {}) {
    const params = new URLSearchParams();
    for (const [key, value] of Object.entries(filters)) {
        if (value === undefined || value === null || value === '' || value === false) continue;
        params.set(key, value === true ? '1' : String(value));
    }
    return json(`/api/library?${params}`);
}

export const getLibraryItem = async (id) => (await json(`/api/library/${encodeURIComponent(id)}`)).item;

/** patch: { favorite?, tags?, title?, notes?, retryCopy? } */
export const updateLibraryItem = async (id, patch) => (await json(`/api/library/${encodeURIComponent(id)}`, { method: 'PATCH', body: JSON.stringify(patch) })).item;

/** Deletes the library row and its local copy (never anything on fal). */
export const deleteLibraryItem = (id) => json(`/api/library/${encodeURIComponent(id)}`, { method: 'DELETE' });

/** Today's and the last 30 days' spend, plus the caps. */
export const getSpend = () => json('/api/spend');

/** Server-side preview of the gateway's spend decision for one request. Records nothing. */
export const checkSpend = (endpoint, params = {}) => json('/api/spend', { method: 'POST', body: JSON.stringify({ endpoint, params }) });

/** Estimate in the browser with the same table the gateway uses: { usd|null, basis, reason? }. */
export const estimateLocally = (endpoint, params = {}) => estimateCost(endpoint, params);

/**
 * Whether a request would fit under today's caps, from an estimate and a getSpend() result.
 * @returns {{ ok: boolean, reason?: string }}
 */
export function fitsCaps(estimate, spend) {
    const caps = spend?.caps || {};
    if (!estimate || estimate.usd === null || estimate.usd === undefined) {
        return caps.unknownPrice === 'block' ? { ok: false, reason: 'Price unknown; unpriced requests are blocked' } : { ok: true, reason: 'Price unknown; allowed and not counted' };
    }
    if (caps.maxRequestUsd !== null && caps.maxRequestUsd !== undefined && estimate.usd > caps.maxRequestUsd) {
        return { ok: false, reason: `Above the per-request max of ${formatUsd(caps.maxRequestUsd)}` };
    }
    if (caps.dailyUsd !== null && caps.dailyUsd !== undefined && (spend.today?.usd || 0) + estimate.usd > caps.dailyUsd) {
        return { ok: false, reason: `Would pass today's cap of ${formatUsd(caps.dailyUsd)}` };
    }
    return { ok: true };
}

export function formatUsd(usd) {
    if (usd === null || usd === undefined || !Number.isFinite(Number(usd))) return '—';
    const n = Number(usd);
    if (n === 0) return '$0';
    if (n >= 1) return `$${n.toFixed(2)}`;
    const fixed = n.toFixed(4).replace(/0+$/, '');
    return `$${fixed.split('.')[1].length < 2 ? n.toFixed(2) : fixed}`;
}

/**
 * Build a HyperFrames project for a video item and download it.
 * @param {string} id
 * @param {object} options  see app/api/hyperframes/route.js
 * @returns {Promise<{ filename: string, renderCommand: string|null }>}
 */
export async function exportHyperframes(id, options = {}) {
    const response = await request('/api/hyperframes', { method: 'POST', body: JSON.stringify({ ...options, id }) });
    const disposition = response.headers.get('Content-Disposition') || '';
    const filename = /filename="([^"]+)"/.exec(disposition)?.[1] || 'hyperframes-project.zip';
    const blob = await response.blob();
    const url = URL.createObjectURL(blob);
    const a = document.createElement('a');
    a.href = url;
    a.download = filename;
    document.body.appendChild(a);
    a.click();
    a.remove();
    setTimeout(() => URL.revokeObjectURL(url), 30000);
    return { filename, renderCommand: response.headers.get('X-Render-Command') };
}

/** What the export would contain (README, files, timeline), without downloading. */
export const previewHyperframes = (id, options = {}) => json('/api/hyperframes', { method: 'POST', body: JSON.stringify({ ...options, id, format: 'json' }) });

/** URL to download an item: the local copy when there is one, else the CDN URL. */
export const downloadUrl = (item) => (item?.localUrl ? `${item.localUrl}?download=1` : item?.remoteUrl || item?.url);

// Measures the input media of a request before it is priced, for models billed
// by the length of an uploaded video or audio (upscalers, lip sync, translate,
// motion control, Foley…) or by input video seconds (Seedance references).
// Without it the estimator assumes each model's documented maximum (60 s for
// the upscalers), which made the daily cap fill up several times too fast.
//
// Probing reuses Clipping's probeRemote: ffprobe reads only the header, every
// redirect hop is checked, and private addresses are refused, so a URL in a
// request can't make the server reach inside the network. Any failure just
// falls back to the old assumption.

import { PRICES, REPLICATE_PRICES, BYTEPLUS_SEEDANCE_PRICES } from 'studio/src/pricing.js';
import { probeRemote } from '../clipping/source.js';

const SINGLE = ['video_url', 'audio_url', 'video', 'audio'];
const LISTS = ['videos_list', 'video_files', 'video_urls', 'audio_files', 'audio_urls'];
const VIDEO_KEYS = new Set(['video_url', 'video', 'videos_list', 'video_files', 'video_urls']);
const MAX_INPUTS = 3;
const CACHE_MS = 10 * 60 * 1000;
const cache = new Map(); // url -> { seconds, at }

const isHttps = (v) => {
    try { return new URL(v).protocol === 'https:'; } catch { return false; }
};

/** The media URLs a payload sends, in order, each tagged video or not. */
export function mediaInputs(payload = {}) {
    const found = [];
    for (const key of [...SINGLE, ...LISTS]) {
        const values = Array.isArray(payload?.[key]) ? payload[key] : [payload?.[key]];
        for (const url of values) {
            if (typeof url === 'string' && isHttps(url) && !found.some((f) => f.url === url)) found.push({ url, video: VIDEO_KEYS.has(key) });
        }
    }
    return found.slice(0, MAX_INPUTS);
}

/** True when some backend prices this endpoint by input media length. */
export function pricedByMediaLength(endpoint) {
    const tables = [PRICES, REPLICATE_PRICES];
    if (tables.some((t) => Object.hasOwn(t, endpoint) && (t[endpoint].length === 'media' || t[endpoint].videoInputMultiplier))) return true;
    return BYTEPLUS_SEEDANCE_PRICES.endpoints.includes(endpoint);
}

async function secondsOf(url, probe) {
    const hit = cache.get(url);
    if (hit && Date.now() - hit.at < CACHE_MS) return hit.seconds;
    const { duration } = await probe(url);
    const seconds = Number.isFinite(duration) && duration > 0 ? Math.round(duration * 100) / 100 : null;
    if (seconds !== null) cache.set(url, { seconds, at: Date.now() });
    return seconds;
}

/**
 * Estimator opts for a request: { mediaSeconds, inputVideoSeconds } when the
 * inputs could be measured, else {} (the estimator then assumes the maximum).
 * mediaSeconds is the first input's length; inputVideoSeconds sums the videos.
 */
export async function measureMedia(endpoint, payload, { probe = probeRemote, timeoutMs = 20_000 } = {}) {
    if (!pricedByMediaLength(endpoint)) return {};
    const inputs = mediaInputs(payload);
    if (!inputs.length) return {};
    try {
        const lengths = await Promise.race([
            Promise.all(inputs.map((i) => secondsOf(i.url, probe))),
            new Promise((_, reject) => setTimeout(() => reject(new Error('probe timed out')), timeoutMs).unref?.()),
        ]);
        const opts = {};
        if (Number.isFinite(lengths[0])) opts.mediaSeconds = lengths[0];
        const videoSeconds = inputs.reduce((sum, input, i) => (input.video && Number.isFinite(lengths[i]) ? sum + lengths[i] : sum), 0);
        if (inputs.some((i) => i.video) && videoSeconds > 0) opts.inputVideoSeconds = Math.round(videoSeconds * 100) / 100;
        return opts;
    } catch (error) {
        console.warn(`[spend] could not measure the input media of ${endpoint}: ${error.message}`);
        return {};
    }
}

// Fetching the source video. The server downloads URLs a user typed, so it
// refuses hosts that resolve to private / loopback / link-local addresses
// (no reaching the VPS's own services), follows redirects by hand so every hop
// is checked, and streams to disk with a byte cap (lib/media's download()
// buffers the whole file in memory, which a 2-hour source cannot afford).

import { lookup } from 'node:dns/promises';
import { createWriteStream } from 'node:fs';
import { isIP } from 'node:net';
import path from 'node:path';
import { Readable, Transform } from 'node:stream';
import { pipeline } from 'node:stream/promises';
import { ffprobe } from '../media/ffmpeg.js';

export class SourceError extends Error {
    constructor(message, status = 400) {
        super(message);
        this.name = 'SourceError';
        this.status = status;
    }
}

// True for addresses a public URL must never point at.
export function isPrivateAddress(address) {
    const kind = isIP(address);
    if (kind === 4) {
        const [a, b] = address.split('.').map(Number);
        return a === 0 || a === 10 || a === 127 || (a === 100 && b >= 64 && b <= 127) || (a === 169 && b === 254)
            || (a === 172 && b >= 16 && b <= 31) || (a === 192 && b === 168) || (a === 198 && (b === 18 || b === 19)) || a >= 224;
    }
    if (kind === 6) {
        const v = new URL(`http://[${address}]/`).hostname.slice(1, -1).toLowerCase();
        if (v === '::' || v === '::1') return true;
        const mapped = v.match(/^::ffff:([a-f0-9]{1,4}):([a-f0-9]{1,4})$/);
        if (mapped) {
            const high = parseInt(mapped[1], 16);
            const low = parseInt(mapped[2], 16);
            return isPrivateAddress(`${high >> 8}.${high & 255}.${low >> 8}.${low & 255}`);
        }
        return /^(fc|fd|fe8|fe9|fea|feb|ff)/.test(v);
    }
    return true;
}

// Throws SourceError unless the URL's host resolves only to public addresses.
// CLIPPING_ALLOW_PRIVATE_URLS=1 turns the check off (local testing).
export async function assertPublicUrl(url, { resolve = lookup } = {}) {
    const parsed = new URL(url);
    if (!['http:', 'https:'].includes(parsed.protocol)) throw new SourceError('Only http(s) video URLs are allowed');
    if (process.env.CLIPPING_ALLOW_PRIVATE_URLS === '1') return parsed;
    const host = parsed.hostname.replace(/^\[|\]$/g, '');
    if (host === 'localhost' || host.endsWith('.localhost') || host.endsWith('.internal')) {
        throw new SourceError('That URL points at a private address');
    }
    let addresses;
    try {
        addresses = isIP(host) ? [{ address: host }] : await resolve(host, { all: true });
    } catch {
        throw new SourceError(`Could not resolve ${host}`);
    }
    if (!addresses.length || addresses.some((a) => isPrivateAddress(a.address))) {
        throw new SourceError('That URL points at a private address');
    }
    return parsed;
}

const EXT = { 'video/mp4': '.mp4', 'video/quicktime': '.mov', 'video/webm': '.webm', 'video/x-matroska': '.mkv', 'video/x-msvideo': '.avi' };

function extensionFor(url, contentType) {
    const fromType = EXT[(contentType || '').split(';')[0].trim().toLowerCase()];
    if (fromType) return fromType;
    const ext = path.extname(new URL(url).pathname).toLowerCase();
    return /^\.[a-z0-9]{2,5}$/.test(ext) ? ext : '.mp4';
}

/**
 * Streams the URL to dir/source.<ext>. Returns { file, bytes }.
 * onProgress(bytes, total|null) is called as data arrives.
 */
export async function downloadSource(url, dir, { maxBytes, signal, onProgress, fetchImpl = fetch, resolve } = {}) {
    let current = url;
    let res;
    for (let hop = 0; hop < 5; hop++) {
        await assertPublicUrl(current, { resolve });
        res = await fetchImpl(current, { redirect: 'manual', signal });
        if (res.status >= 300 && res.status < 400 && res.headers.get('location')) {
            current = new URL(res.headers.get('location'), current).toString();
            continue;
        }
        break;
    }
    if (!res || (res.status >= 300 && res.status < 400)) throw new SourceError('Too many redirects');
    if (!res.ok || !res.body) throw new SourceError(`Download failed: HTTP ${res.status}`, 422);
    const total = Number(res.headers.get('content-length')) || null;
    if (total && total > maxBytes) throw new SourceError(`The video is larger than ${Math.round(maxBytes / 1024 / 1024)} MB`, 413);

    const file = path.join(dir, `source${extensionFor(current, res.headers.get('content-type'))}`);
    let bytes = 0;
    let lastReport = 0;
    const counter = new Transform({
        transform(chunk, _enc, cb) {
            bytes += chunk.length;
            if (bytes > maxBytes) return cb(new SourceError(`The video is larger than ${Math.round(maxBytes / 1024 / 1024)} MB`, 413));
            if (onProgress && Date.now() - lastReport > 500) {
                lastReport = Date.now();
                onProgress(bytes, total);
            }
            cb(null, chunk);
        },
    });
    await pipeline(Readable.fromWeb(res.body), counter, createWriteStream(file), { signal });
    onProgress?.(bytes, total);
    return { file, bytes };
}

/**
 * Reads duration and size of a remote video without downloading it (ffprobe
 * fetches only what it needs). Used by the plan step.
 */
export async function probeRemote(url, { resolve, fetchImpl = fetch } = {}) {
    // Follow redirects ourselves first so every hop is checked, then probe the final URL.
    let current = url;
    for (let hop = 0; ; hop++) {
        if (hop >= 5) throw new SourceError('Too many redirects');
        await assertPublicUrl(current, { resolve });
        let res;
        try {
            res = await fetchImpl(current, { redirect: 'manual', headers: { Range: 'bytes=0-0' }, signal: AbortSignal.timeout(20_000) });
        } catch {
            throw new SourceError('Could not reach the video URL', 422);
        }
        await res.body?.cancel().catch(() => {});
        if (res.status >= 300 && res.status < 400 && res.headers.get('location')) {
            current = new URL(res.headers.get('location'), current).toString();
            continue;
        }
        if (!res.ok) throw new SourceError(`The video URL answered HTTP ${res.status}`, 422);
        break;
    }
    const { stdout } = await ffprobe([
        '-v', 'error',
        '-protocol_whitelist', 'https,http,tls,tcp',
        '-rw_timeout', '20000000',
        '-print_format', 'json', '-show_format', '-show_streams', current,
    ], { timeoutMs: 60_000 }).catch(() => {
        throw new SourceError('Could not read that URL as a video', 422);
    });
    const data = JSON.parse(stdout.toString('utf8'));
    const video = data.streams?.find((s) => s.codec_type === 'video');
    const audio = data.streams?.find((s) => s.codec_type === 'audio');
    return {
        duration: Number(data.format?.duration) || Number(video?.duration) || 0,
        width: video?.width || 0,
        height: video?.height || 0,
        hasVideo: Boolean(video),
        hasAudio: Boolean(audio),
        bytes: Number(data.format?.size) || null,
        raw: data,
    };
}

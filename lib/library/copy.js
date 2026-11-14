// Copies finished outputs from the backend's CDN into DATA_DIR/media so the
// library keeps them after the CDN link expires.
//
// - Runs in the background (scheduleCopies() returns immediately), at most
//   COPY_CONCURRENCY files at a time, so polling stays fast.
// - Only https URLs on the backend's media hosts are fetched (fal: fal.media and
//   *.fal.media), redirects included; anything else is marked 'skipped'.
// - Streams to `<file>.part` and renames when complete; aborts above
//   MEDIA_COPY_MAX_BYTES (default 2 GiB) or after MEDIA_COPY_TIMEOUT_MS.
// - A failed copy marks the output 'error' with the reason; the job itself
//   stays completed and the item falls back to the CDN URL.

import fs from 'node:fs';
import path from 'node:path';
import { Readable, Transform } from 'node:stream';
import { pipeline } from 'node:stream/promises';
import { extensionFor, monthOf } from './paths.js';
import { kindForOutput } from './kinds.js';

export const DEFAULT_MAX_BYTES = 2 * 1024 * 1024 * 1024;
const DEFAULT_TIMEOUT_MS = 30 * 60 * 1000;
const COPY_CONCURRENCY = 2;
const MAX_REDIRECTS = 3;

// Media hosts per backend. Another backend registers its own with
// registerMediaHosts(name, hosts) (see the backends map in the gateway route).
const HOSTS = globalThis.__libraryMediaHosts || (globalThis.__libraryMediaHosts = new Map([['fal', ['fal.media', '*.fal.media']]]));

export function registerMediaHosts(backend, hosts) {
    if (typeof backend === 'string' && Array.isArray(hosts) && hosts.length) HOSTS.set(backend, [...hosts]);
}

export const mediaHostsFor = (backend) => HOSTS.get(backend) || null;

export function hostMatches(hostname, patterns) {
    const host = String(hostname || '').toLowerCase().replace(/\.$/, '');
    return (patterns || []).some((p) => {
        const pattern = String(p).toLowerCase();
        if (pattern.startsWith('*.')) {
            const base = pattern.slice(2);
            return host.endsWith(`.${base}`) && host.length > base.length + 1;
        }
        return host === pattern;
    });
}

/** The URL if it is https on one of the hosts (no credentials, default port), else null. */
export function allowedMediaUrl(value, patterns) {
    let url;
    try {
        url = new URL(value);
    } catch {
        return null;
    }
    if (url.protocol !== 'https:' || url.username || url.password || (url.port && url.port !== '443')) return null;
    return hostMatches(url.hostname, patterns) ? url : null;
}

function readConfig(env = process.env) {
    const max = Number(env.MEDIA_COPY_MAX_BYTES);
    const timeout = Number(env.MEDIA_COPY_TIMEOUT_MS);
    return {
        maxBytes: Number.isFinite(max) && max > 0 ? max : DEFAULT_MAX_BYTES,
        timeoutMs: Number.isFinite(timeout) && timeout > 0 ? timeout : DEFAULT_TIMEOUT_MS,
    };
}

class SkipCopy extends Error {}

async function fetchAllowed(url, patterns, fetchImpl, signal) {
    let current = url;
    for (let hop = 0; hop <= MAX_REDIRECTS; hop++) {
        const res = await fetchImpl(current.toString(), { redirect: 'manual', signal, cache: 'no-store' });
        if (res.status >= 300 && res.status < 400 && res.headers.get('location')) {
            const next = allowedMediaUrl(new URL(res.headers.get('location'), current).toString(), patterns);
            await res.body?.cancel?.().catch(() => {});
            if (!next) throw new SkipCopy(`redirected off the allowed media hosts (${patterns.join(', ')})`);
            current = next;
            continue;
        }
        return res;
    }
    throw new Error('too many redirects');
}

function sizeLimit(maxBytes) {
    let bytes = 0;
    const counter = new Transform({
        transform(chunk, _enc, done) {
            bytes += chunk.length;
            if (bytes > maxBytes) done(new Error(`file is larger than the ${Math.round(maxBytes / 1048576)} MB copy limit`));
            else done(null, chunk);
        },
    });
    return { counter, bytes: () => bytes };
}

/**
 * Copy one claimed output to disk.
 * @param {import('./db.js').Library} library
 * @param {{ id, url, created_at, backend }} output  a row from pendingCopies()
 */
export async function copyOutput(library, output, { fetchImpl = fetch, env = process.env } = {}) {
    if (!library.claimCopy(output.id)) return { status: 'busy' };
    const { maxBytes, timeoutMs } = readConfig(env);
    const patterns = mediaHostsFor(output.backend);
    let tmp = null;
    try {
        if (!patterns) throw new SkipCopy(`no media hosts registered for backend "${output.backend}"`);
        const url = allowedMediaUrl(output.url, patterns);
        if (!url) throw new SkipCopy(`not an https URL on ${patterns.join(', ')}`);

        const signal = AbortSignal.timeout(timeoutMs);
        const res = await fetchAllowed(url, patterns, fetchImpl, signal);
        if (!res.ok || !res.body) throw new Error(`download failed: HTTP ${res.status}`);
        const declared = Number(res.headers.get('content-length'));
        if (Number.isFinite(declared) && declared > maxBytes) throw new Error(`file is larger than the ${Math.round(maxBytes / 1048576)} MB copy limit`);

        const contentType = (res.headers.get('content-type') || '').split(';')[0].trim().toLowerCase() || null;
        const rel = `${monthOf(output.created_at)}/${output.id}.${extensionFor(contentType, url.toString())}`;
        const full = path.join(library.mediaDir, rel);
        fs.mkdirSync(path.dirname(full), { recursive: true });
        tmp = `${full}.part`;

        const limit = sizeLimit(maxBytes);
        const body = typeof res.body.getReader === 'function' ? Readable.fromWeb(res.body) : res.body;
        await pipeline(body, limit.counter, fs.createWriteStream(tmp, { flags: 'w' }), { signal });
        fs.renameSync(tmp, full);
        tmp = null;

        const kind = kindForOutput({ contentType, url: url.toString() });
        if (!library.finishCopy(output.id, { localPath: rel, bytes: limit.bytes(), contentType, kind })) {
            // Deleted while copying: don't leave an orphan file behind.
            fs.rmSync(full, { force: true });
            return { status: 'gone' };
        }
        return { status: 'done', localPath: rel, bytes: limit.bytes() };
    } catch (error) {
        if (tmp) fs.rmSync(tmp, { force: true });
        const skipped = error instanceof SkipCopy;
        const reason = error.name === 'TimeoutError' ? 'download timed out' : error.message;
        library.failCopy(output.id, reason, skipped ? 'skipped' : 'error');
        return { status: skipped ? 'skipped' : 'error', error: reason };
    }
}

// One queue per process (globalThis survives Next dev reloads).
const queue = globalThis.__libraryCopyQueue || (globalThis.__libraryCopyQueue = { running: 0, waiting: [], known: new Set() });

function pump(library, opts) {
    while (queue.running < COPY_CONCURRENCY && queue.waiting.length) {
        const output = queue.waiting.shift();
        queue.running += 1;
        copyOutput(library, output, opts)
            .catch((error) => console.error('[library] copy failed', output.id, error))
            .finally(() => {
                queue.running -= 1;
                queue.known.delete(output.id);
                scheduleCopies(library, opts);
            });
    }
}

/** Queue every pending copy (never throws, never waits). */
export function scheduleCopies(library, opts = {}) {
    try {
        for (const output of library.pendingCopies(50)) {
            if (queue.known.has(output.id)) continue;
            queue.known.add(output.id);
            queue.waiting.push(output);
        }
        pump(library, opts);
    } catch (error) {
        console.error('[library] could not schedule copies', error);
    }
}

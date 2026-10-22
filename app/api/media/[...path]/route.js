import fs from 'node:fs';
import { Readable } from 'node:stream';
import { NextResponse } from 'next/server';
import { resolveMediaPath, mediaRoot, dataDir, contentTypeFor } from '@/lib/library/paths';
import { parseRange } from '@/lib/library/range';

// Serves library media copied to DATA_DIR/media (lib/library/copy.js):
//   GET /api/media/<yyyy-mm>/<id>.<ext>[?download=1]
// proxy.js puts this behind the studio password like every /api route.
// Only that exact two-segment shape is served (lib/library/paths.js), with
// single-range Range support so videos can seek.

export const dynamic = 'force-dynamic';

const notFound = () => NextResponse.json({ error: 'Not found' }, { status: 404 });

async function serve(request, params, headOnly) {
    const { path: segments = [] } = await params;
    const resolved = resolveMediaPath(segments, mediaRoot(dataDir()));
    if (!resolved) return notFound();

    let stat;
    try {
        // lstat: a symlink planted in the media folder is not followed.
        stat = fs.lstatSync(resolved.full);
    } catch {
        return notFound();
    }
    if (!stat.isFile()) return notFound();

    const size = stat.size;
    const type = contentTypeFor(resolved.rel);
    const headers = new Headers({
        'Content-Type': type,
        'Accept-Ranges': 'bytes',
        // Files are immutable (named by id), but private: they sit behind the password gate.
        'Cache-Control': 'private, max-age=31536000, immutable',
        'Last-Modified': stat.mtime.toUTCString(),
        'X-Content-Type-Options': 'nosniff',
        'Content-Security-Policy': "default-src 'none'; sandbox",
    });
    const url = new URL(request.url);
    if (url.searchParams.get('download') === '1' || type === 'application/octet-stream') {
        headers.set('Content-Disposition', `attachment; filename="${segments[1]}"`);
    }

    const range = parseRange(request.headers.get('range'), size);
    if (range === 'unsatisfiable') {
        headers.set('Content-Range', `bytes */${size}`);
        return new Response(null, { status: 416, headers });
    }
    const { start, end } = range || { start: 0, end: size - 1 };
    const length = size === 0 ? 0 : end - start + 1;
    headers.set('Content-Length', String(length));
    if (range) headers.set('Content-Range', `bytes ${start}-${end}/${size}`);
    const status = range ? 206 : 200;

    if (headOnly || length === 0) return new Response(null, { status, headers });
    const stream = fs.createReadStream(resolved.full, { start, end });
    request.signal?.addEventListener('abort', () => stream.destroy(), { once: true });
    return new Response(Readable.toWeb(stream), { status, headers });
}

export function GET(request, { params }) {
    return serve(request, params, false);
}

export function HEAD(request, { params }) {
    return serve(request, params, true);
}

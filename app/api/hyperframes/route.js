import fs from 'node:fs';
import { NextResponse } from 'next/server';
import { openLibraryOr503 } from '@/lib/library/http';
import { copyOutput } from '@/lib/library/copy';
import { resolveMediaPath, mediaRoot } from '@/lib/library/paths';
import { exportOptions, buildBundle } from '@/lib/hyperframes/bundle';
import { prepareZip, zipChunks } from '@/lib/hyperframes/zip';

// POST /api/hyperframes  "Send to HyperFrames" for a library video item.
//   { id, title?, titleSubtitle?, titleSeconds?, endCard?, endSubtitle?, endSeconds?,
//     captions? (SRT/VTT or plain text), keepAudio?, clipDuration?, width?, height?, aspect?,
//     format?: 'zip' (default) | 'html' | 'json' }
// zip:  a ready-to-render project folder (index.html, compositions/, assets/clip.*,
//       captions.srt, README.txt with the render command). The clip is embedded from
//       the library's local copy (made now if it is missing); without one, index.html
//       references the CDN URL.
// html: one self-contained index.html that references the CDN URL.
// json: what the zip would contain (file names, README, timeline) without the bytes.

export const dynamic = 'force-dynamic';

const bad = (error, status = 400) => NextResponse.json({ error }, { status });

function localFileOf(library, item) {
    if (item.copyStatus !== 'done' || !item.localPath) return null;
    const resolved = resolveMediaPath(item.localPath.split('/'), mediaRoot(library.dir));
    if (!resolved) return null;
    try {
        return fs.lstatSync(resolved.full).isFile() ? { localFile: resolved.full, ext: resolved.rel.split('.').pop() } : null;
    } catch {
        return null;
    }
}

export async function POST(request) {
    const body = await request.json().catch(() => null);
    if (!body || typeof body !== 'object' || typeof body.id !== 'string') return bad('Expected a JSON body with the library item id');
    const { library, response } = openLibraryOr503();
    if (response) return response;

    let item = library.getItem(body.id);
    if (!item) return bad('Item not found', 404);
    const { error, options } = exportOptions(item, body);
    if (error) return bad(error);

    let media = localFileOf(library, item);
    if (!media && options.format !== 'html' && (item.copyStatus === 'pending' || item.copyStatus === 'error')) {
        // No local copy yet: make it now so the bundle is self-contained.
        if (item.copyStatus === 'error') library.retryCopy(item.id);
        await copyOutput(library, { id: item.id, url: item.remoteUrl, created_at: item.createdAt, backend: item.backend });
        item = library.getItem(item.id) || item;
        media = localFileOf(library, item);
    }

    const bundle = buildBundle(item, options, media || {});
    if (bundle.error) return bad(bundle.error, 409);

    if (bundle.kind === 'html') {
        return new Response(bundle.html, {
            headers: {
                'Content-Type': 'text/html; charset=utf-8',
                'Content-Disposition': `attachment; filename="${bundle.filename}"`,
                'Cache-Control': 'no-store',
            },
        });
    }
    if (options.format === 'json') {
        return NextResponse.json({
            filename: bundle.filename,
            folder: bundle.folder,
            embedded: bundle.embedded,
            duration: bundle.duration,
            canvas: options.canvas,
            renderCommand: bundle.renderCommand,
            files: bundle.entries.map((e) => e.name),
            timeline: bundle.timeline,
            readme: bundle.readme,
            index: bundle.entries.find((e) => e.name.endsWith('/index.html'))?.data,
        });
    }

    let prepared;
    try {
        prepared = await prepareZip(bundle.entries, { date: new Date(item.createdAt) });
    } catch (zipError) {
        return bad(zipError.message, 500);
    }
    return new Response(ReadableStream.from(zipChunks(prepared)), {
        headers: {
            'Content-Type': 'application/zip',
            'Content-Length': String(prepared.size),
            'Content-Disposition': `attachment; filename="${bundle.filename}"`,
            'Cache-Control': 'no-store',
            'X-Render-Command': bundle.renderCommand,
        },
    });
}

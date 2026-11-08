import { NextResponse } from 'next/server';
import { createSlot } from '@/lib/qc/input';
import { SourceError } from '@/lib/clipping/source';
import { FalCallError } from '@/lib/clipping/fal';
import { assembleVideo } from '@/lib/media/assemble';
import { recordToolResult } from '@/lib/media/record';
import { getLibrary } from '@/lib/library';

// Assemble (lib/media/assemble.js): clips, stills and title cards stitched into
// one MP4 with cuts or dissolves, burned-in titles and captions, and a music
// bed ducked under the clips' sound. ffmpeg on this server plus a fal storage
// upload: free unless speech captions are on.
//   POST { segments: [...], transition?, transitionSeconds?, size?, fit?,
//          captions?: true | 'speech', badge?, music?: { url | itemId, volume?, duck? }, label? }
//     -> { url, duration, width, height, parts, warnings, transcript?, request_id }
// captions: 'speech' transcribes the finished cut with Scribe on fal (about a
// cent a minute, the only paid step) and burns house-style captions.
// Segment shapes are in packages/studio/src/assemble.js. Library media is read
// from the server's own copies; other links must be public https. The result is
// recorded in the Library as a $0 job. One render at a time, two may wait;
// a few minutes of footage takes a minute or two to render.

export const runtime = 'nodejs';
export const maxDuration = 900;

const slot = createSlot({ concurrency: 1, maxWaiting: 2 });

export async function POST(request) {
    let body;
    try {
        body = await request.json();
    } catch {
        return NextResponse.json({ error: 'Expected a JSON body' }, { status: 400 });
    }

    const acquiring = slot.acquire();
    if (!acquiring) return NextResponse.json({ error: 'Another video is being assembled; try again in a minute' }, { status: 429, headers: { 'retry-after': '30' } });
    const release = await acquiring;
    try {
        const result = await assembleVideo(body, { library: getLibrary() });
        const requestId = recordToolResult({ endpoint: 'tool-assemble', name: 'Assemble', label: body?.label, url: result.url });
        return NextResponse.json({ ...result, request_id: requestId });
    } catch (error) {
        if (error instanceof SourceError) return NextResponse.json({ error: error.message }, { status: error.status || 400 });
        if (error instanceof FalCallError) return NextResponse.json({ error: error.message }, { status: error.status || 502 });
        if (/ffmpeg is not installed|ffprobe is not installed|ENOENT/.test(error?.message || '')) {
            return NextResponse.json({ error: 'ffmpeg is not installed on the server' }, { status: 503 });
        }
        console.error('[assemble] failed', error);
        return NextResponse.json({ error: `Assemble failed: ${error.message}` }, { status: 500 });
    } finally {
        release();
    }
}

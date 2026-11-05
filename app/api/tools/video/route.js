import { NextResponse } from 'next/server';
import { createSlot } from '@/lib/qc/input';
import { SourceError } from '@/lib/clipping/source';
import { FalCallError } from '@/lib/clipping/fal';
import { probeVideo, videoFrame, trimVideo, fitVideo, remuxAudio, voiceReference } from '@/lib/media/tools';
import { getLibrary } from '@/lib/library';
import { castNameProblem, withCastTag } from 'studio/src/cast/mentions.js';
import { withRegisterTag } from 'studio/src/cast/voice.js';
import { recordToolResult } from '@/lib/media/record';
import { describeAction } from '@/lib/media/describe';
import { AnthropicError } from '@/lib/anthropic';

// Video tools for the studios (lib/media/tools.js). Free: ffmpeg on this server
// plus fal storage uploads; nothing is sent to a paid model, except `describe`,
// which shows Claude a few frames (about a cent, ANTHROPIC_API_KEY).
//   POST { op: 'probe', url }                         -> { duration, width, height, hasAudio }
//   POST { op: 'frame', url, at? }                    -> { url, width, height }   (PNG on fal storage)
//   POST { op: 'trim',  url, start, end }             -> { url, duration, width, height }
//   POST { op: 'fit',   url, width, height, mode?, label? } -> { url, width, height, request_id }
//   POST { op: 'remux', url, audioFrom, label? }      -> { url, duration, width, height, request_id }
//        (url's picture with audioFrom's sound: "keep the original audio")
//   POST { op: 'describe', url }                      -> { action }  (what happens in the clip, in words)
//   POST { op: 'voiceref', url, name, register?, notes? } -> { url, seconds, padded, trimmed, request_id, item }
//        (a cast voice: the clip's sound over a black screen, saved to the
//        Library titled `name` with the cast tag; see packages/studio/src/cast/voice.js)
// fit and remux results are finished deliverables, so they are also recorded
// in the Library (a $0 job) and copied there; frames and trims are intermediate.
// URLs must be public https; two jobs run at a time, a few more wait.

export const runtime = 'nodejs';
export const maxDuration = 300;

const slot = createSlot({ concurrency: 2, maxWaiting: 6 });
const OPS = new Set(['probe', 'frame', 'trim', 'fit', 'remux', 'describe', 'voiceref']);
const RECORDED = {
    fit: { endpoint: 'tool-fit-to-source', name: 'Fit to source' },
    remux: { endpoint: 'tool-keep-audio', name: 'Original audio' },
    voiceref: { endpoint: 'tool-voice-reference', name: 'Cast voice reference' },
};

function recordTool(op, result, label) {
    return recordToolResult({ ...RECORDED[op], label, url: result.url });
}

// The new Library item becomes the cast member's voice: same title, cast tag.
// `register` ('calm', 'urgent') tags the bed "voice:<register>": one register per bed.
function tagVoiceItem(requestId, name, notes, register) {
    try {
        const library = getLibrary();
        const [output] = library.outputsForRequest(requestId);
        if (!output) return null;
        const patch = { title: name, tags: withRegisterTag(withCastTag([], 'character'), register) };
        if (typeof notes === 'string' && notes.trim()) patch.notes = notes;
        return library.updateItem(output.id, patch);
    } catch (error) {
        console.warn(`[tools] could not tag the voice reference: ${error.message}`);
        return null;
    }
}

export async function POST(request) {
    let body;
    try {
        body = await request.json();
    } catch {
        return NextResponse.json({ error: 'Expected a JSON body' }, { status: 400 });
    }
    const { op, url } = body || {};
    if (!OPS.has(op)) return NextResponse.json({ error: `op must be one of ${[...OPS].join(', ')}` }, { status: 400 });
    if (typeof url !== 'string' || !/^https:\/\//i.test(url)) return NextResponse.json({ error: 'url must be a public https link' }, { status: 400 });
    if (op === 'remux' && (typeof body.audioFrom !== 'string' || !/^https:\/\//i.test(body.audioFrom))) {
        return NextResponse.json({ error: 'audioFrom must be a public https link' }, { status: 400 });
    }

    const castName = typeof body.name === 'string' ? body.name.trim() : '';
    if (op === 'voiceref' && castNameProblem(castName)) {
        return NextResponse.json({ error: castNameProblem(castName) }, { status: 400 });
    }

    if (op === 'describe' && !process.env.ANTHROPIC_API_KEY) {
        return NextResponse.json({ error: 'ANTHROPIC_API_KEY is not configured on the server' }, { status: 503 });
    }

    const acquiring = slot.acquire();
    if (!acquiring) return NextResponse.json({ error: 'Video tools are busy; try again shortly' }, { status: 429, headers: { 'retry-after': '15' } });
    const release = await acquiring;
    try {
        if (op === 'probe') return NextResponse.json(await probeVideo(url));
        if (op === 'frame') return NextResponse.json(await videoFrame(url, { at: body.at }));
        if (op === 'trim') return NextResponse.json(await trimVideo(url, { start: body.start, end: body.end }));
        if (op === 'describe') return NextResponse.json(await describeAction(url, { apiKey: process.env.ANTHROPIC_API_KEY }));
        if (op === 'voiceref') {
            const result = await voiceReference(url);
            const requestId = recordToolResult({
                ...RECORDED.voiceref, label: castName, url: result.url,
                params: { voice_seconds: result.seconds, source_url: url },
            });
            return NextResponse.json({ ...result, request_id: requestId, item: tagVoiceItem(requestId, castName, body.notes, body.register) });
        }
        const result = op === 'remux'
            ? await remuxAudio(url, { audioFrom: body.audioFrom })
            : await fitVideo(url, { width: body.width, height: body.height, mode: body.mode === 'contain' ? 'contain' : 'cover' });
        return NextResponse.json({ ...result, request_id: recordTool(op, result, body.label) });
    } catch (error) {
        if (error instanceof SourceError) return NextResponse.json({ error: error.message }, { status: error.status || 400 });
        if (error instanceof FalCallError) return NextResponse.json({ error: error.message }, { status: error.status || 502 });
        if (error instanceof AnthropicError) return NextResponse.json({ ...error.body, error: error.message }, { status: error.status || 502 });
        if (/ffmpeg is not installed|ffprobe is not installed|ENOENT/.test(error?.message || '')) {
            return NextResponse.json({ error: 'ffmpeg is not installed on the server' }, { status: 503 });
        }
        console.error(`[tools] ${op} failed`, error);
        return NextResponse.json({ error: `${op} failed: ${error.message}` }, { status: 500 });
    } finally {
        release();
    }
}

// Assemble: stitch Library / Storyboard / Cinema media into one finished MP4.
// Free: ffmpeg on this server plus a fal storage upload; no model is called.
//
// Two passes keep memory flat however many parts there are:
//   1. each segment (clip, still or title card) is rendered on its own to the
//      same frame size, frame rate and audio format (segmentArgs);
//   2. the parts are joined (concat for cuts, xfade + acrossfade for
//      dissolves), titles and captions are burned in with one ASS file, the
//      music bed is mixed under the sound and ducked by it, and the mix is
//      brought to -14 LUFS (joinArgs).
// Captions are either typed per part, or (captions: 'speech') the finished
// cut is transcribed with Scribe on fal (about a cent a minute) and burned in
// house style in a third pass. An optional badge ("AI-generated") sits in the
// top-left corner for the whole video.
// Titles, captions and the badge need libass (the Docker image has it;
// Homebrew's slim ffmpeg does not): without it they are left out with a warning.
// Pure argument builders are exported for the tests; assembleVideo() runs them.

import { access, mkdir, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { cleanup, ffmpeg, makeTempDir, probe } from './ffmpeg.js';
import { fitFilter, MAX_INPUT_BYTES } from './tools.js';
import { downloadSource, SourceError } from '../clipping/source.js';
import { transcribe, uploadToFal } from '../clipping/fal.js';
import { displaySize, escapeFilterValue, extractAudio, ffmpegCapabilities, outputFps, TARGET_LRA, TARGET_LUFS, TARGET_TP } from '../clipping/render.js';
import { normalizeWords } from '../clipping/transcript.js';
import { buildAss, chunkTimings, chunkWords } from '../clipping/captions.js';
import { OUTPUT_SIZE } from 'studio/src/clipping/options.js';
import { resolveMediaPath } from '../library/paths.js';
import {
    ASSEMBLE_LIMITS, MUSIC, SIZES, TRANSITIONS, assembleTimeline, outputSize, segmentSeconds,
} from 'studio/src/assemble.js';

const STEREO = 'aresample=48000,aformat=sample_fmts=fltp:channel_layouts=stereo';
const GROUND = '0x0b0b0f'; // title-card background
const MIN_PART = 0.5;
const fmt = (v) => String(Math.round(v * 1000) / 1000);
const clamp = (v, lo, hi) => Math.min(hi, Math.max(lo, v));

// ── Request ────────────────────────────────────────────────────────────────

const ITEM_ID = /^[A-Za-z0-9_-]{1,64}$/;
const MEDIA_PATH = /^\/api\/media\/(\d{4}-\d{2})\/([A-Za-z0-9_-]{1,64}\.[a-z0-9]{1,5})$/;

const cleanText = (value, max) => String(value ?? '')
    .replace(/[\u0000-\u001f\u007f]+/g, ' ')
    .replace(/\s+/g, ' ')
    .trim()
    .slice(0, max);

/** Where a segment's media comes from: a Library item, a stored media path, or a public URL. */
export function sourceRef(value = {}) {
    const ref = {};
    if (typeof value.itemId === 'string' && ITEM_ID.test(value.itemId)) ref.itemId = value.itemId;
    const url = typeof value.url === 'string' ? value.url.trim() : '';
    const media = url.match(MEDIA_PATH);
    if (media) ref.mediaPath = [media[1], media[2]];
    else if (/^https:\/\//i.test(url)) ref.url = url;
    return ref.itemId || ref.mediaPath || ref.url ? ref : null;
}

function normalizeSegment(raw, i) {
    const n = i + 1;
    const type = raw?.type;
    if (type === 'title') {
        const text = cleanText(raw.text, ASSEMBLE_LIMITS.titleText);
        if (!text) throw new SourceError(`Title card ${n} has no text`);
        return { type, text, subtext: cleanText(raw.subtext, ASSEMBLE_LIMITS.titleText), seconds: segmentSeconds({ type, seconds: raw.seconds }) };
    }
    if (type !== 'clip' && type !== 'still') throw new SourceError(`Part ${n} must be a clip, a still or a title card`);
    const ref = sourceRef(raw);
    if (!ref) throw new SourceError(`Part ${n} needs a Library item or a public https link`);
    const segment = { type, ref, caption: cleanText(raw.caption, ASSEMBLE_LIMITS.caption), name: cleanText(raw.name, 80) || `Part ${n}` };
    if (type === 'still') return { ...segment, seconds: segmentSeconds({ type, seconds: raw.seconds }) };
    const start = Number(raw.start);
    const end = Number(raw.end);
    return {
        ...segment,
        start: Number.isFinite(start) && start > 0 ? start : 0,
        end: Number.isFinite(end) && end > 0 ? end : null,
        muted: raw.muted === true,
    };
}

/** Validated assemble request, or throws a 400 SourceError. */
export function normalizeSpec(body = {}) {
    const raw = Array.isArray(body.segments) ? body.segments : [];
    if (!raw.length) throw new SourceError('Add at least one clip');
    if (raw.length > ASSEMBLE_LIMITS.maxSegments) throw new SourceError(`At most ${ASSEMBLE_LIMITS.maxSegments} parts per video`);
    const segments = raw.map(normalizeSegment);
    if (!segments.some((s) => s.type !== 'title')) throw new SourceError('Add at least one clip or still, not only title cards');
    let music = null;
    if (body.music) {
        const ref = sourceRef(body.music);
        if (!ref) throw new SourceError('The music needs a Library item or a public https link');
        const volume = Number(body.music.volume);
        music = {
            ref,
            volume: clamp(Number.isFinite(volume) ? volume : MUSIC.volume, MUSIC.minVolume, MUSIC.maxVolume),
            duck: body.music.duck !== false,
        };
    }
    return {
        segments,
        transition: TRANSITIONS.some((t) => t.id === body.transition) ? body.transition : 'cut',
        transitionSeconds: Number(body.transitionSeconds) || ASSEMBLE_LIMITS.transition.default,
        size: SIZES.some((s) => s.id === body.size) ? body.size : 'first',
        fit: body.fit === 'contain' ? 'contain' : 'cover',
        // true: each part's typed caption; 'speech': transcribed from the sound.
        captions: body.captions === 'speech' ? 'speech' : body.captions === true,
        badge: cleanText(body.badge, ASSEMBLE_LIMITS.badge),
        music,
        label: cleanText(body.label, 80),
    };
}

// ── Pass 1: one segment ────────────────────────────────────────────────────

/**
 * ffmpeg arguments that render one segment to exactly `seconds` at width ×
 * height and fps, with 48 kHz stereo sound (silence when there is none, the
 * clip is muted, or it is a still or a title card).
 */
export function segmentArgs({ segment, file, hasAudio = false, seconds, width, height, fps, fit = 'cover', output, preset = 'superfast' }) {
    const args = ['-y'];
    let video;
    if (segment.type === 'title') {
        args.push('-f', 'lavfi', '-i', `color=c=${GROUND}:s=${width}x${height}:r=${fps}:d=${fmt(seconds)}`);
        video = 'format=yuv420p,setsar=1';
    } else {
        if (segment.type === 'still') args.push('-loop', '1', '-framerate', String(fps), '-t', fmt(seconds), '-i', file);
        else args.push('-ss', fmt(segment.start || 0), '-t', fmt(seconds), '-i', file);
        // tpad holds the last frame if the picture runs out before the sound.
        video = `${fitFilter(width, height, fit).vf},fps=${fps},format=yuv420p,tpad=stop_mode=clone:stop_duration=${fmt(seconds)},trim=duration=${fmt(seconds)},setpts=PTS-STARTPTS`;
    }
    const sound = segment.type === 'clip' && hasAudio && !segment.muted;
    if (!sound) args.push('-f', 'lavfi', '-i', 'anullsrc=r=48000:cl=stereo');
    args.push(
        '-map', '0:v:0', '-map', sound ? '0:a:0' : '1:a:0',
        '-vf', video,
        '-af', `${STEREO},apad,atrim=duration=${fmt(seconds)},asetpts=PTS-STARTPTS`,
        '-t', fmt(seconds), '-r', String(fps), '-fps_mode', 'cfr',
        '-c:v', 'libx264', '-preset', preset, '-crf', '15', '-pix_fmt', 'yuv420p', '-g', String(fps),
        '-c:a', 'aac', '-b:a', '192k', '-ar', '48000', '-ac', '2',
        output,
    );
    return args;
}

// ── Titles and captions ────────────────────────────────────────────────────

export function assTime(sec) {
    const cs = Math.max(0, Math.round(sec * 100));
    const h = Math.floor(cs / 360000);
    const m = Math.floor((cs % 360000) / 6000);
    const s = Math.floor((cs % 6000) / 100);
    return `${h}:${String(m).padStart(2, '0')}:${String(s).padStart(2, '0')}.${String(cs % 100).padStart(2, '0')}`;
}

// Plain text for an ASS event: no override blocks, no escapes.
export const assText = (text) => String(text ?? '').replace(/[{}]/g, '').replace(/\\/g, '/').replace(/\s+/g, ' ').trim();

/**
 * One ASS file for the finished timeline: title cards centred, captions at the
 * bottom on a scrim (higher up on tall frames, clear of phone UI), and an
 * optional badge top-left from 0 to `total`.
 * titles: [{ start, end, text, subtext }], captions: [{ start, end, text }].
 */
export function buildAssembleAss({ width, height, titles = [], captions = [], badge = '', total = 0, font = 'Montserrat' }) {
    const short = Math.min(width, height);
    const fontName = String(font).replace(/[,\r\n]/g, ' ').trim() || 'Montserrat';
    const titleSize = Math.round(short * 0.085);
    const subSize = Math.round(titleSize * 0.45);
    const captionSize = Math.max(28, Math.round(short * 0.048));
    const side = Math.round(width * 0.06);
    const tall = height > width * 1.2;
    const captionMargin = tall ? Math.round(height * 0.32) : Math.round(height * 0.08);
    const badgeSize = Math.max(22, Math.round(short * 0.03));
    const badgeTop = tall ? Math.round(height * 0.09) : Math.round(height * 0.04);
    const events = [
        ...(badge && total > 0 ? [{ start: 0, end: total, style: 'Badge', text: assText(badge) }] : []),
        ...titles.map((t) => {
            const sub = assText(t.subtext);
            return { start: t.start, end: t.end, style: 'Title', text: `{\\fad(300,300)}${assText(t.text)}${sub ? `\\N{\\fs${subSize}\\b0}${sub}` : ''}` };
        }),
        ...captions.map((c) => ({ start: c.start, end: c.end, style: 'Caption', text: `{\\fad(120,120)}${assText(c.text)}` })),
    ].filter((e) => e.end - e.start > 0.05 && e.text.replace(/\{[^}]*\}/g, '').trim());
    return [
        '[Script Info]',
        'ScriptType: v4.00+',
        `PlayResX: ${width}`,
        `PlayResY: ${height}`,
        'WrapStyle: 0',
        'ScaledBorderAndShadow: yes',
        'YCbCr Matrix: TV.709',
        '',
        '[V4+ Styles]',
        'Format: Name, Fontname, Fontsize, PrimaryColour, SecondaryColour, OutlineColour, BackColour, Bold, Italic, Underline, StrikeOut, ScaleX, ScaleY, Spacing, Angle, BorderStyle, Outline, Shadow, Alignment, MarginL, MarginR, MarginV, Encoding',
        `Style: Title,${fontName},${titleSize},&H00FFFFFF,&H00FFFFFF,&H00000000,&H80000000,-1,0,0,0,100,100,0,0,1,0,3,5,${side},${side},0,1`,
        `Style: Caption,${fontName},${captionSize},&H00FFFFFF,&H00FFFFFF,&H60000000,&H60000000,-1,0,0,0,100,100,0,0,3,12,0,2,${side},${side},${captionMargin},1`,
        `Style: Badge,${fontName},${badgeSize},&H20FFFFFF,&H20FFFFFF,&H70000000,&H70000000,0,0,0,0,100,100,0,0,3,8,0,7,${side},${side},${badgeTop},1`,
        '',
        '[Events]',
        'Format: Layer, Start, End, Style, Name, MarginL, MarginR, MarginV, Effect, Text',
        ...events.map((e) => `Dialogue: 0,${assTime(e.start)},${assTime(e.end)},${e.style},,0,0,0,,${e.text}`),
        '',
    ].join('\n');
}

/**
 * Title and caption events on the finished timeline. A caption stays inside its
 * own shot: it starts after the incoming half of a dissolve and ends before
 * the outgoing half, so two never overlap.
 */
export function textEvents(segments, durations, { starts, overlap }, { captions = false } = {}) {
    const titles = [];
    const lines = [];
    segments.forEach((segment, i) => {
        const start = starts[i] + (i > 0 ? overlap / 2 : 0);
        const end = starts[i] + durations[i] - (i < segments.length - 1 ? overlap / 2 : 0);
        if (segment.type === 'title') titles.push({ start, end, text: segment.text, subtext: segment.subtext });
        else if (captions && segment.caption) lines.push({ start: start + 0.1, end: end - 0.1, text: segment.caption });
    });
    return { titles, captions: lines };
}

// ── Speech captions (pass 3) ───────────────────────────────────────────────

// The house caption layout (lib/clipping/captions.js) is drawn for 9:16, 1:1
// and 4:5; other frames get Assemble's own caption style with the same chunking.
export function speechCaptionsAss({ words, duration, width, height, font = 'Montserrat' }) {
    const ratio = width / height;
    const aspect = Object.keys(OUTPUT_SIZE).find((k) => Math.abs(OUTPUT_SIZE[k][0] / OUTPUT_SIZE[k][1] - ratio) / ratio < 0.02);
    if (aspect) return buildAss({ words, duration, aspect, style: 'bold', font });
    const chunks = chunkWords(words, 'bold');
    const times = chunkTimings(chunks, duration);
    const captions = chunks.map((c, i) => ({ ...times[i], text: c.words.map((w) => w.text).join(' ') }));
    return buildAssembleAss({ width, height, captions, font });
}

/** ffmpeg arguments that burn an ASS file into a finished video, sound untouched. */
export function burnArgs({ input, assPath, fontsDir = '', fps, output, preset = 'veryfast' }) {
    const ass = `ass=filename=${escapeFilterValue(assPath)}${fontsDir ? `:fontsdir=${escapeFilterValue(fontsDir)}` : ''}`;
    return [
        '-y', '-i', input,
        '-vf', `${ass},format=yuv420p`,
        '-r', String(fps), '-fps_mode', 'cfr',
        '-c:v', 'libx264', '-preset', preset, '-crf', '18', '-profile:v', 'high', '-pix_fmt', 'yuv420p',
        '-g', String(fps), '-keyint_min', String(fps), '-sc_threshold', '0',
        '-colorspace', 'bt709', '-color_primaries', 'bt709', '-color_trc', 'bt709', '-color_range', 'tv',
        '-c:a', 'copy', '-map_metadata', '-1', '-movflags', '+faststart',
        output,
    ];
}

// ── Pass 2: join, text, music ──────────────────────────────────────────────

/** A concat-demuxer list for the rendered parts. */
export const concatList = (files) => files.map((f) => `file '${String(f).replace(/'/g, "'\\''")}'`).join('\n') + '\n';

/**
 * ffmpeg arguments that join the rendered parts into the finished video.
 * parts: [file], timeline: assembleTimeline() result, music: { file, volume, duck } | null.
 */
export function joinArgs({ parts, listFile, timeline, transition = 'cut', assPath = '', fontsDir = '', music = null, fps, output, preset = 'veryfast' }) {
    const { starts, total, overlap } = timeline;
    const args = ['-y'];
    const graph = [];
    let v;
    let a;
    if (transition === 'cut' || overlap <= 0 || parts.length < 2) {
        args.push('-f', 'concat', '-safe', '0', '-i', listFile);
        v = '[0:v]';
        a = '[0:a]';
    } else {
        for (const file of parts) args.push('-i', file);
        const kind = transition === 'dip' ? 'fadeblack' : 'fade';
        v = '[0:v]';
        a = '[0:a]';
        for (let i = 1; i < parts.length; i++) {
            graph.push(`${v}[${i}:v]xfade=transition=${kind}:duration=${fmt(overlap)}:offset=${fmt(starts[i])}[vx${i}]`);
            graph.push(`${a}[${i}:a]acrossfade=d=${fmt(overlap)}:c1=tri:c2=tri[ax${i}]`);
            v = `[vx${i}]`;
            a = `[ax${i}]`;
        }
    }
    const musicInput = transition === 'cut' || overlap <= 0 || parts.length < 2 ? 1 : parts.length;

    let text = 'format=yuv420p';
    if (assPath) text = `ass=filename=${escapeFilterValue(assPath)}${fontsDir ? `:fontsdir=${escapeFilterValue(fontsDir)}` : ''},${text}`;
    graph.push(`${v}${text}[vout]`);

    if (music) {
        args.push('-stream_loop', '-1', '-i', music.file);
        const fadeOut = Math.max(0, total - 2);
        graph.push(`[${musicInput}:a]${STEREO},volume=${fmt(music.volume)},atrim=duration=${fmt(total)},afade=t=in:st=0:d=1,afade=t=out:st=${fmt(fadeOut)}:d=${fmt(Math.min(2, total))}[mus]`);
        if (music.duck) {
            // The clips' own sound is the key: whenever someone speaks, the bed drops.
            graph.push(`${a}asplit=2[voice][key]`);
            graph.push('[mus][key]sidechaincompress=threshold=0.02:ratio=10:attack=15:release=600[bed]');
            graph.push('[voice][bed]amix=inputs=2:duration=first:dropout_transition=0:normalize=0[mix]');
        } else {
            graph.push(`${a}[mus]amix=inputs=2:duration=first:dropout_transition=0:normalize=0[mix]`);
        }
    } else {
        graph.push(`${a}anull[mix]`);
    }
    graph.push(`[mix]loudnorm=I=${TARGET_LUFS}:TP=${TARGET_TP}:LRA=${TARGET_LRA},${STEREO}[aout]`);

    args.push(
        '-filter_complex', graph.join(';'),
        '-map', '[vout]', '-map', '[aout]',
        '-t', fmt(total), '-r', String(fps), '-fps_mode', 'cfr',
        '-c:v', 'libx264', '-preset', preset, '-crf', '18', '-profile:v', 'high', '-pix_fmt', 'yuv420p',
        '-g', String(fps), '-keyint_min', String(fps), '-sc_threshold', '0',
        '-colorspace', 'bt709', '-color_primaries', 'bt709', '-color_trc', 'bt709', '-color_range', 'tv',
        '-c:a', 'aac', '-b:a', '160k', '-ar', '48000', '-ac', '2',
        '-map_metadata', '-1', '-movflags', '+faststart',
        output,
    );
    return args;
}

// ── Running it ─────────────────────────────────────────────────────────────

const exists = (file) => access(file).then(() => true, () => false);

// A local file for a segment's media: the Library's own copy when there is one,
// otherwise a checked download of the public URL into its own folder.
async function resolveFile(ref, dir, key, library) {
    if (ref.mediaPath) {
        const local = resolveMediaPath(ref.mediaPath);
        if (local && await exists(local.full)) return local.full;
        if (!ref.itemId && !ref.url) throw new SourceError('That Library file is missing on the server', 404);
    }
    let url = ref.url;
    if (ref.itemId) {
        const item = library?.getItem(ref.itemId);
        if (!item) throw new SourceError('That Library item no longer exists', 404);
        const local = item.localPath ? resolveMediaPath(String(item.localPath).split('/')) : null;
        if (local && item.copyStatus === 'done' && await exists(local.full)) return local.full;
        url = item.remoteUrl;
    }
    if (!url || !/^https:\/\//i.test(url)) throw new SourceError('That media has no public link to fetch', 422);
    const into = path.join(dir, `src-${key}`);
    await mkdir(into, { recursive: true });
    const { file } = await downloadSource(url, into, { maxBytes: MAX_INPUT_BYTES });
    return file;
}

const refKey = (ref) => ref.itemId || (ref.mediaPath ? ref.mediaPath.join('/') : ref.url);

/**
 * Renders the finished video and uploads it to fal storage.
 * Returns { url, duration, width, height, parts, warnings }.
 */
export async function assembleVideo(body, { library, font = process.env.CLIPPING_CAPTION_FONT || 'Montserrat', fontsDir = process.env.CLIPPING_FONTS_DIR || '', upload = uploadToFal, transcribeAudio = transcribe } = {}) {
    const spec = normalizeSpec(body);
    const caps = await ffmpegCapabilities();
    if (!caps.installed) throw new Error('ffmpeg is not installed');
    const warnings = [];
    const dir = await makeTempDir('studio-assemble-');
    try {
        // Fetch and measure each distinct source once.
        const sources = new Map();
        const load = async (ref, label) => {
            const key = refKey(ref);
            if (!sources.has(key)) {
                const file = await resolveFile(ref, dir, sources.size, library);
                let info;
                try {
                    info = await probe(file);
                } catch {
                    throw new SourceError(`${label} could not be read as media`, 422);
                }
                sources.set(key, { file, info });
            }
            return sources.get(key);
        };
        const media = [];
        for (const segment of spec.segments) {
            if (segment.type === 'title') {
                media.push(null);
                continue;
            }
            const source = await load(segment.ref, segment.name);
            if (!source.info.hasVideo) throw new SourceError(`${segment.name} has no picture`);
            media.push(source);
        }
        const music = spec.music ? await load(spec.music.ref, 'The music') : null;
        if (music && !music.info.hasAudio) throw new SourceError('The music file has no sound');

        const durations = spec.segments.map((segment, i) => (segment.type === 'clip' ? segmentSeconds(segment, media[i].info.duration) : segment.seconds));
        durations.forEach((d, i) => {
            if (!(d >= MIN_PART)) throw new SourceError(`${spec.segments[i].name || `Part ${i + 1}`} is shorter than ${MIN_PART} s after trimming`);
        });
        const timeline = assembleTimeline(durations, spec.transition, spec.transitionSeconds);
        if (timeline.total > ASSEMBLE_LIMITS.maxSeconds) throw new SourceError(`The finished video would run ${Math.round(timeline.total)} s; the most is ${ASSEMBLE_LIMITS.maxSeconds} s`);

        const firstVisual = media.find(Boolean);
        const { width, height } = outputSize(spec.size, displaySize(firstVisual.info));
        const firstClip = media.find((m, i) => m && spec.segments[i].type === 'clip');
        const fps = outputFps(firstClip?.info.fps || 30);

        // Pass 1.
        const parts = [];
        for (let i = 0; i < spec.segments.length; i++) {
            const output = path.join(dir, `part-${String(i).padStart(2, '0')}.mp4`);
            await ffmpeg(segmentArgs({
                segment: spec.segments[i], file: media[i]?.file, hasAudio: media[i]?.info.hasAudio,
                seconds: durations[i], width, height, fps, fit: spec.fit, output,
            }), { timeoutMs: 15 * 60_000 });
            parts.push(output);
        }

        // Titles and captions.
        const text = textEvents(spec.segments, durations, timeline, { captions: spec.captions === true });
        let assPath = '';
        if (text.titles.length || text.captions.length || spec.badge) {
            if (caps.ass) {
                assPath = path.join(dir, 'text.ass');
                await writeFile(assPath, buildAssembleAss({ width, height, ...text, badge: spec.badge, total: timeline.total, font }), 'utf8');
            } else {
                warnings.push("This server's ffmpeg has no libass, so title text, captions and the label were left out (title cards are blank).");
            }
        } else if (spec.captions === true) {
            warnings.push('Captions were on, but no part has caption text.');
        }

        // Pass 2.
        const listFile = path.join(dir, 'parts.txt');
        await writeFile(listFile, concatList(parts), 'utf8');
        const output = path.join(dir, 'assembled.mp4');
        await ffmpeg(joinArgs({
            parts, listFile, timeline, transition: spec.transition, assPath, fontsDir,
            music: music ? { file: music.file, volume: spec.music.volume, duck: spec.music.duck } : null,
            fps, output,
        }), { timeoutMs: 30 * 60_000 });

        // Pass 3: speech captions from the finished sound.
        let final = output;
        let transcript = '';
        if (spec.captions === 'speech') {
            if (!caps.ass) {
                warnings.push("This server's ffmpeg has no libass, so the speech captions were left out.");
            } else {
                const audio = path.join(dir, 'speech.mp3');
                await extractAudio(output, audio);
                const audioUrl = await upload(audio, { contentType: 'audio/mpeg', fileName: 'speech.mp3' });
                const data = await transcribeAudio({ audioUrl });
                const words = normalizeWords(data);
                transcript = String(data?.text || '').trim();
                if (!words.length) {
                    warnings.push('No speech was heard, so there are no captions.');
                } else {
                    const speechAss = path.join(dir, 'speech.ass');
                    await writeFile(speechAss, speechCaptionsAss({ words, duration: timeline.total, width, height, font }), 'utf8');
                    final = path.join(dir, 'captioned.mp4');
                    await ffmpeg(burnArgs({ input: output, assPath: speechAss, fontsDir, fps, output: final }), { timeoutMs: 30 * 60_000 });
                }
            }
        }

        const info = await probe(final);
        const url = await upload(final, { contentType: 'video/mp4', fileName: 'assembled.mp4' });
        return { url, duration: info.duration, width: info.width, height: info.height, parts: parts.length, warnings, ...(transcript ? { transcript } : {}) };
    } finally {
        await cleanup(dir);
    }
}

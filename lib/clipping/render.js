// ffmpeg side of the Clipping pipeline: argument builders (pure, tested) and
// the runners that use them (lib/media/ffmpeg.js run/ffmpeg/probe).
//
// Delivery spec (shorts house style, layout-captions-sound.md §Encode/§Sound):
// H.264 High yuv420p, BT.709 tags, TV range, CRF 18, keyframe every second,
// +faststart; AAC 48 kHz stereo; -14 LUFS integrated, true peak <= -1 dBTP
// (two-pass loudnorm, target -1.5 dBTP to leave room for AAC overshoot),
// measured on the stereo mix that is delivered.

import { writeFile } from 'node:fs/promises';
import path from 'node:path';
import { FFMPEG, ffmpeg, probe, run } from '../media/ffmpeg.js';
import { OUTPUT_SIZE } from 'studio/src/clipping/options.js';

export const TARGET_LUFS = -14;
export const TARGET_TP = -1.5;
export const TARGET_LRA = 11;

const even = (v) => Math.max(2, Math.round(v / 2) * 2);
const clamp = (v, lo, hi) => Math.min(hi, Math.max(lo, v));
const fmt = (v) => String(Math.round(v * 1000) / 1000);

// ── Capabilities ────────────────────────────────────────────────────────────

let capsPromise = null;
// Which optional filters this ffmpeg has. Burned captions need libass
// (the `ass` filter); Homebrew's slim ffmpeg ships without it.
export function ffmpegCapabilities() {
    if (!capsPromise) {
        capsPromise = run(FFMPEG, ['-hide_banner', '-filters'], { timeoutMs: 20_000 })
            .then(({ stdout }) => parseFilterList(stdout.toString('utf8')))
            .catch(() => ({ installed: false, ass: false, loudnorm: false }));
    }
    return capsPromise;
}

export function parseFilterList(text) {
    const names = new Set();
    for (const line of text.split('\n')) {
        const m = line.match(/^\s*[A-Z.|]{2,3}\s+(\w+)\s+\S+->\S+/);
        if (m) names.add(m[1]);
    }
    return { installed: true, ass: names.has('ass'), loudnorm: names.has('loudnorm') };
}

// ── Probing ─────────────────────────────────────────────────────────────────

// Display size of the video stream: rotation (phone footage) and sample
// aspect ratio applied, since ffmpeg auto-rotates when decoding.
export function displaySize(info) {
    const v = info?.raw?.streams?.find((s) => s.codec_type === 'video');
    let w = info?.width || v?.width || 0;
    let h = info?.height || v?.height || 0;
    const sar = String(v?.sample_aspect_ratio || '1:1').split(':').map(Number);
    if (sar.length === 2 && sar[0] > 0 && sar[1] > 0 && sar[0] !== sar[1]) w = Math.round((w * sar[0]) / sar[1]);
    let rotation = Number(v?.tags?.rotate) || 0;
    for (const sd of v?.side_data_list || []) if (Number.isFinite(Number(sd?.rotation))) rotation = Number(sd.rotation);
    if (Math.abs(rotation) % 180 === 90) [w, h] = [h, w];
    return { width: w, height: h };
}

// Output frame rate: the source's, rounded, within 24-60 (30 when unknown).
export function outputFps(fps) {
    const f = Number(fps);
    if (!Number.isFinite(f) || f < 1) return 30;
    return clamp(Math.round(f), 24, 60);
}

// ── Audio for transcription ─────────────────────────────────────────────────

// 16 kHz mono speech track, MP3 at 48 kb/s (a 2-hour video is ~43 MB).
export function audioExtractArgs(input, output) {
    return ['-y', '-i', input, '-vn', '-sn', '-dn', '-map', '0:a:0', '-ac', '1', '-ar', '16000', '-c:a', 'libmp3lame', '-b:a', '48k', output];
}

// ── Framing helpers ─────────────────────────────────────────────────────────

// The crop rectangle for a static window centered on subjectX (0-1).
export function cropRect({ srcW, srcH, aspect, subjectX = 0.5, subjectY = 0.4 }) {
    const [outW, outH] = OUTPUT_SIZE[aspect] || OUTPUT_SIZE['9:16'];
    const target = outW / outH;
    if (srcW / srcH > target) {
        const w = Math.min(srcW - (srcW % 2), even(srcH * target));
        const h = srcH - (srcH % 2);
        const x = clamp(Math.round(subjectX * srcW - w / 2), 0, srcW - w);
        return { w, h, x: x - (x % 2), y: 0 };
    }
    const w = srcW - (srcW % 2);
    const h = Math.min(srcH - (srcH % 2), even(srcW / target));
    const y = clamp(Math.round(subjectY * srcH - h / 2), 0, srcH - h);
    return { w, h, x: 0, y: y - (y % 2) };
}

// Share of the source width a crop keeps (1 when no horizontal crop is needed).
export function cropWindowFraction(srcW, srcH, aspect) {
    const [outW, outH] = OUTPUT_SIZE[aspect] || OUTPUT_SIZE['9:16'];
    return Math.min(1, (srcH * (outW / outH)) / srcW);
}

// Escapes a value for an ffmpeg filter option inside a filtergraph (two levels:
// the option value, then the graph).
export function escapeFilterValue(value) {
    const level1 = String(value).replace(/[\\':]/g, (c) => `\\${c}`);
    return level1.replace(/[\\'[\],;]/g, (c) => `\\${c}`);
}

/**
 * The video part of the filtergraph, from [0:v:0] to [v].
 * mode 'crop': static window around subjectX, scaled to 1080 wide.
 * mode 'fit':  whole frame centered over a blurred, darkened cover fill.
 */
export function buildVideoFilter({ srcW, srcH, aspect = '9:16', mode = 'crop', subjectX = 0.5, assPath = '', fontsDir = '' }) {
    const [outW, outH] = OUTPUT_SIZE[aspect] || OUTPUT_SIZE['9:16'];
    let graph;
    if (mode === 'fit') {
        graph = [
            '[0:v:0]split=2[bgsrc][fgsrc]',
            `[bgsrc]scale=${outW}:${outH}:force_original_aspect_ratio=increase,crop=${outW}:${outH},boxblur=24:2,eq=brightness=-0.08[bg]`,
            `[fgsrc]scale=${outW}:${outH}:force_original_aspect_ratio=decrease:force_divisible_by=2[fg]`,
            '[bg][fg]overlay=(W-w)/2:(H-h)/2,setsar=1,format=yuv420p',
        ].join(';');
    } else {
        const r = cropRect({ srcW, srcH, aspect, subjectX });
        graph = `[0:v:0]crop=${r.w}:${r.h}:${r.x}:${r.y},scale=${outW}:${outH}:flags=lanczos,setsar=1,format=yuv420p`;
    }
    if (assPath) {
        graph += `,ass=filename=${escapeFilterValue(assPath)}`;
        if (fontsDir) graph += `:fontsdir=${escapeFilterValue(fontsDir)}`;
    }
    return `${graph}[v]`;
}

// ── Loudness ────────────────────────────────────────────────────────────────

const STEREO = 'aresample=48000,aformat=sample_fmts=fltp:channel_layouts=stereo';

// Pass 1: measure the clip's stereo mix (no output file).
export function loudnessMeasureArgs({ input, start, duration }) {
    return [
        '-ss', fmt(start), '-i', input, '-t', fmt(duration),
        '-map', '0:a:0', '-vn', '-sn',
        '-af', `${STEREO},loudnorm=I=${TARGET_LUFS}:TP=${TARGET_TP}:LRA=${TARGET_LRA}:print_format=json`,
        '-f', 'null', '-',
    ];
}

// The JSON block loudnorm prints at the end of stderr.
export function parseLoudnorm(stderr) {
    const text = String(stderr);
    const at = text.lastIndexOf('{');
    if (at < 0) return null;
    const end = text.indexOf('}', at);
    try {
        const j = JSON.parse(text.slice(at, end + 1));
        const out = {
            input_i: Number(j.input_i),
            input_tp: Number(j.input_tp),
            input_lra: Number(j.input_lra),
            input_thresh: Number(j.input_thresh),
            target_offset: Number(j.target_offset),
        };
        return out;
    } catch {
        return null;
    }
}

// Pass 2 audio chain. Silence (or an unmeasurable track) is passed through.
export function buildAudioFilter(measured, duration) {
    const fadeOut = Math.max(0, duration - 0.08);
    const fades = `afade=t=in:st=0:d=0.02,afade=t=out:st=${fmt(fadeOut)}:d=0.08`;
    const ok = measured && [measured.input_i, measured.input_tp, measured.input_lra, measured.input_thresh, measured.target_offset].every(Number.isFinite) && measured.input_i > -70;
    if (!ok) return `${STEREO},${fades}`;
    const ln = `loudnorm=I=${TARGET_LUFS}:TP=${TARGET_TP}:LRA=${TARGET_LRA}`
        + `:measured_I=${measured.input_i}:measured_TP=${measured.input_tp}:measured_LRA=${measured.input_lra}`
        + `:measured_thresh=${measured.input_thresh}:offset=${measured.target_offset}:linear=true`;
    // loudnorm resamples to 192 kHz internally; bring it back to 48 kHz.
    return `${STEREO},${ln},aresample=48000,${fades}`;
}

// ── Clip render ─────────────────────────────────────────────────────────────

/**
 * Full ffmpeg argument list for one clip. Accurate seek: -ss before -i with
 * a re-encode decodes from the previous keyframe and drops frames up to the
 * exact start, so frame 0 is the first word.
 */
export function buildRenderArgs({ input, output, start, duration, srcW, srcH, fps, aspect = '9:16', mode = 'crop', subjectX = 0.5, assPath = '', fontsDir = '', hasAudio = true, measured = null, preset = 'veryfast' }) {
    const rate = outputFps(fps);
    const video = buildVideoFilter({ srcW, srcH, aspect, mode, subjectX, assPath, fontsDir });
    const args = ['-y', '-ss', fmt(start), '-i', input];
    let audioLabel;
    if (hasAudio) {
        audioLabel = '[0:a:0]';
    } else {
        args.push('-f', 'lavfi', '-i', 'anullsrc=r=48000:cl=stereo');
        audioLabel = '[1:a:0]';
    }
    const audio = `${audioLabel}${hasAudio ? buildAudioFilter(measured, duration) : STEREO}[a]`;
    args.push(
        '-filter_complex', `${video};${audio}`,
        '-map', '[v]', '-map', '[a]',
        '-t', fmt(duration),
        '-r', String(rate), '-fps_mode', 'cfr',
        '-c:v', 'libx264', '-preset', preset, '-crf', '18', '-profile:v', 'high', '-pix_fmt', 'yuv420p',
        '-g', String(rate), '-keyint_min', String(rate), '-sc_threshold', '0',
        '-colorspace', 'bt709', '-color_primaries', 'bt709', '-color_trc', 'bt709', '-color_range', 'tv',
        '-c:a', 'aac', '-b:a', '160k', '-ar', '48000', '-ac', '2',
        '-map_metadata', '-1', '-map_chapters', '-1',
        '-movflags', '+faststart',
        output,
    );
    return args;
}

// Frame grabs for the framing call: small JPEGs at the given times.
export function thumbnailArgs({ input, time, output, width = 640 }) {
    return ['-y', '-ss', fmt(time), '-i', input, '-frames:v', '1', '-vf', `scale=${width}:-2`, '-q:v', '5', output];
}

// ── Runners ─────────────────────────────────────────────────────────────────

export async function extractAudio(input, output) {
    await ffmpeg(audioExtractArgs(input, output), { timeoutMs: 60 * 60 * 1000 });
    return output;
}

export async function measureLoudness({ input, start = 0, duration }) {
    const dur = duration ?? (await probe(input)).duration;
    const { stderr } = await ffmpeg(loudnessMeasureArgs({ input, start, duration: dur }), { timeoutMs: 10 * 60 * 1000 });
    return parseLoudnorm(stderr.toString('utf8'));
}

export async function grabFrames({ input, times, dir, prefix }) {
    const out = [];
    for (let i = 0; i < times.length; i++) {
        const file = path.join(dir, `${prefix}-${i}.jpg`);
        await ffmpeg(thumbnailArgs({ input, time: times[i], output: file }), { timeoutMs: 60_000 });
        out.push({ t: times[i], file });
    }
    return out;
}

/**
 * Renders one clip and checks the result. Returns
 * { file, width, height, duration, lufs, truePeak }.
 */
export async function renderClip({ input, output, start, duration, source, aspect, framing, ass, assPath, fontsDir, preset }) {
    if (ass && assPath) await writeFile(assPath, ass, 'utf8');
    const measured = source.hasAudio ? await measureLoudness({ input, start, duration }) : null;
    const args = buildRenderArgs({
        input, output, start, duration,
        srcW: source.width, srcH: source.height, fps: source.fps,
        aspect, mode: framing?.mode, subjectX: framing?.subject_x,
        assPath: ass ? assPath : '', fontsDir, hasAudio: source.hasAudio, measured, preset,
    });
    await ffmpeg(args, { timeoutMs: 30 * 60 * 1000 });
    const info = await probe(output);
    const loud = await measureLoudness({ input: output, duration: info.duration }).catch(() => null);
    return {
        file: output,
        width: info.width,
        height: info.height,
        duration: info.duration,
        lufs: Number.isFinite(loud?.input_i) ? loud.input_i : null,
        truePeak: Number.isFinite(loud?.input_tp) ? loud.input_tp : null,
    };
}

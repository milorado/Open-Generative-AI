// Small server-side video tools the studios use around generation jobs:
//   frame  — one frame of a video as a PNG (Body Swap's first-frame anchor)
//   trim   — a 1–60 s part of a video, re-encoded to H.264 (trim-to-part)
//   fit    — a video scaled to an exact width × height (match the source shape)
//   probe  — duration and size of a video
//   remux  — a video with another video's audio track (keep the original audio
//            after a swap or an upscale; the picture is copied, not re-encoded)
//   voiceref — a cast voice reference: a voice clip over a black screen as an
//            mp4 (Seedance takes a voice from a reference video, not audio)
// Each fetches the input with Clipping's checked downloader (public URLs only,
// every redirect hop checked), runs ffmpeg in a temp dir, and uploads the
// result to fal storage (free) so models can read it. ffmpeg + storage cost
// nothing, so these are not metered.

import path from 'node:path';
import { cleanup, ffmpeg, makeTempDir, probe } from './ffmpeg.js';
import { downloadSource, probeRemote, SourceError } from '../clipping/source.js';
import { uploadToFal } from '../clipping/fal.js';
import { VOICE_BED, voiceBedPlan } from 'studio/src/cast/voice.js';
export { aspectDiffers } from 'studio/src/videoParts.js';

export const MAX_INPUT_BYTES = 500 * 1024 * 1024;
export const TRIM_MIN_SECONDS = 1;
export const TRIM_MAX_SECONDS = 60;
const MAX_SIDE = 4096;

const finite = (v) => Number.isFinite(Number(v)) ? Number(v) : NaN;
const even = (n) => Math.max(2, Math.round(n / 2) * 2);

/** Validated { start, end } for a trim, or throws a 400 SourceError. */
export function trimRange(start, end) {
    const s = finite(start);
    const e = finite(end);
    if (!Number.isFinite(s) || !Number.isFinite(e) || s < 0 || e <= s) throw new SourceError('Pick a start and an end time, with the end after the start');
    const length = e - s;
    if (length < TRIM_MIN_SECONDS || length > TRIM_MAX_SECONDS) throw new SourceError(`A part must be ${TRIM_MIN_SECONDS}–${TRIM_MAX_SECONDS} seconds long`);
    return { start: Math.round(s * 1000) / 1000, end: Math.round(e * 1000) / 1000 };
}

/** ffmpeg arguments to cut [start, end) from input into an H.264/AAC MP4. */
export function trimArgs(input, output, { start, end }) {
    return [
        '-y', '-ss', String(start), '-to', String(end), '-i', input,
        '-map', '0:v:0', '-map', '0:a:0?',
        '-c:v', 'libx264', '-preset', 'veryfast', '-crf', '18', '-pix_fmt', 'yuv420p',
        '-c:a', 'aac', '-b:a', '192k', '-movflags', '+faststart', output,
    ];
}

/**
 * Video filter that makes a frame exactly width × height (even numbers).
 * cover: scale to fill, then centre-crop the overflow (no bars).
 * contain: scale to fit, then pad with black bars (nothing cropped).
 */
export function fitFilter(width, height, mode = 'cover') {
    const w = even(finite(width));
    const h = even(finite(height));
    if (!(w >= 16 && h >= 16 && w <= MAX_SIDE && h <= MAX_SIDE)) throw new SourceError(`Target size must be 16–${MAX_SIDE} px per side`);
    if (mode === 'contain') return { w, h, vf: `scale=${w}:${h}:force_original_aspect_ratio=decrease:flags=lanczos,pad=${w}:${h}:(ow-iw)/2:(oh-ih)/2,setsar=1` };
    return { w, h, vf: `scale=${w}:${h}:force_original_aspect_ratio=increase:flags=lanczos,crop=${w}:${h},setsar=1` };
}

async function withInput(url, run) {
    const dir = await makeTempDir('studio-tool-');
    try {
        const { file } = await downloadSource(url, dir, { maxBytes: MAX_INPUT_BYTES });
        return await run(file, dir);
    } finally {
        await cleanup(dir);
    }
}

/** ffmpeg arguments: picture from `video`, sound from `audioSource`, cut to the picture's length. */
export function remuxArgs(video, audioSource, output) {
    return [
        '-y', '-i', video, '-i', audioSource,
        '-map', '0:v:0', '-map', '1:a:0',
        '-c:v', 'copy', '-c:a', 'aac', '-b:a', '192k',
        '-shortest', '-movflags', '+faststart', output,
    ];
}

export async function probeVideo(url) {
    const info = await probeRemote(url);
    return { duration: info.duration, width: info.width, height: info.height, hasAudio: info.hasAudio };
}

export async function videoFrame(url, { at = 0 } = {}) {
    const seconds = Math.max(0, finite(at) || 0);
    return withInput(url, async (file, dir) => {
        const out = path.join(dir, 'frame.png');
        await ffmpeg(['-y', '-ss', String(seconds), '-i', file, '-frames:v', '1', out], { timeoutMs: 120_000 });
        const info = await probe(out);
        const frameUrl = await uploadToFal(out, { contentType: 'image/png', fileName: 'frame.png' });
        return { url: frameUrl, width: info.width, height: info.height };
    });
}

export async function trimVideo(url, { start, end }) {
    const range = trimRange(start, end);
    return withInput(url, async (file, dir) => {
        const out = path.join(dir, 'part.mp4');
        await ffmpeg(trimArgs(file, out, range), { timeoutMs: 10 * 60_000 });
        const info = await probe(out);
        const partUrl = await uploadToFal(out, { contentType: 'video/mp4', fileName: 'part.mp4' });
        return { url: partUrl, duration: info.duration, width: info.width, height: info.height };
    });
}

export async function fitVideo(url, { width, height, mode = 'cover' }) {
    const { w, h, vf } = fitFilter(width, height, mode);
    return withInput(url, async (file, dir) => {
        const out = path.join(dir, 'fit.mp4');
        await ffmpeg([
            '-y', '-i', file, '-vf', vf, '-map', '0:v:0', '-map', '0:a:0?',
            '-c:v', 'libx264', '-preset', 'veryfast', '-crf', '17', '-pix_fmt', 'yuv420p',
            '-c:a', 'copy', '-movflags', '+faststart', out,
        ], { timeoutMs: 10 * 60_000 });
        const fitUrl = await uploadToFal(out, { contentType: 'video/mp4', fileName: 'fit.mp4' });
        return { url: fitUrl, width: w, height: h };
    });
}

export async function remuxAudio(url, { audioFrom }) {
    const source = await probeRemote(audioFrom);
    if (!source.hasAudio) throw new SourceError('The original video has no sound to keep');
    return withInput(url, async (file, dir) => {
        const audioDir = await makeTempDir('studio-tool-audio-');
        try {
            const { file: audioFile } = await downloadSource(audioFrom, audioDir, { maxBytes: MAX_INPUT_BYTES });
            const out = path.join(dir, 'with-audio.mp4');
            await ffmpeg(remuxArgs(file, audioFile, out), { timeoutMs: 10 * 60_000 });
            const info = await probe(out);
            const remuxUrl = await uploadToFal(out, { contentType: 'video/mp4', fileName: 'with-audio.mp4' });
            return { url: remuxUrl, duration: info.duration, width: info.width, height: info.height };
        } finally {
            await cleanup(audioDir);
        }
    });
}

/**
 * ffmpeg arguments for a voice reference: the seedance-voice-lock command
 * (black 854x480 at 24 fps under the clip, H.264 + AAC 192k, -shortest), with
 * the sound padded to 3 s (Seedance rejects clips under ~2 s) and cut at
 * `seconds` (15 s, so two voices fit fal's 30.2 s of reference video).
 */
export function voiceRefArgs(input, output, { seconds = VOICE_BED.maxSeconds } = {}) {
    const { width, height, fps, padToSeconds } = VOICE_BED;
    return [
        '-y', '-f', 'lavfi', '-i', `color=c=black:s=${width}x${height}:r=${fps}`, '-i', input,
        '-map', '0:v:0', '-map', '1:a:0',
        '-af', `apad=whole_dur=${padToSeconds}`, '-t', String(seconds), '-shortest',
        '-c:v', 'libx264', '-pix_fmt', 'yuv420p', '-c:a', 'aac', '-b:a', '192k',
        '-movflags', '+faststart', output,
    ];
}

/** A voice clip (audio, or a video's sound) → { url, seconds, padded, trimmed } on fal storage. */
export async function voiceReference(url) {
    return withInput(url, async (file, dir) => {
        const source = await probe(file);
        if (!source.hasAudio) throw new SourceError('That file has no sound to use as a voice');
        const plan = voiceBedPlan(source.duration);
        if (plan.error) throw new SourceError(plan.error);
        const out = path.join(dir, 'voice-ref.mp4');
        await ffmpeg(voiceRefArgs(file, out, { seconds: plan.seconds }), { timeoutMs: 5 * 60_000 });
        const info = await probe(out);
        const refUrl = await uploadToFal(out, { contentType: 'video/mp4', fileName: 'voice-ref.mp4' });
        return { url: refUrl, seconds: Math.round(info.duration * 100) / 100 || plan.seconds, padded: plan.padded, trimmed: plan.trimmed };
    });
}

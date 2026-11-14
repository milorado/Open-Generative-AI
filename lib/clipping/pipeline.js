// The Clipping job: long video in, vertical shorts out.
//   download -> probe -> 16 kHz mono audio -> fal storage -> Scribe v2 (word
//   timestamps) -> Claude picks highlights -> Claude places the crop from a
//   few frames -> per clip: two-pass loudnorm to -14 LUFS, crop/scale to 1080
//   wide, burned ASS captions, faststart MP4 -> fal storage (+ .srt).
// Runs inside the job store (jobs.js); `update` takes pure transitions.

import { recordToolResult } from '../media/record.js';
import { readFile, rm, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { cleanup, makeTempDir, probe } from '../media/ffmpeg.js';
import { estimateCost } from 'studio/src/pricing.js';
import { clippingConfig } from './config.js';
import { STT_ENDPOINT, sttModel, transcribe, uploadToFal } from './fal.js';
import { meteredCall, meteredMessages } from '../spend/metered.js';
import { downloadSource } from './source.js';
import { buildSentences, clipWords, normalizeWords, textOfWords } from './transcript.js';
import {
    buildFramingRequest,
    buildHighlightsRequest,
    defaultFraming,
    parseFramingReply,
    parseHighlightsReply,
    selectHighlights,
} from './highlights.js';
import { buildAss, buildSrt } from './captions.js';
import { cropWindowFraction, displaySize, extractAudio, ffmpegCapabilities, grabFrames, renderClip } from './render.js';
import { FRAMES_PER_CLIP, FRAMING_OUTPUT_TOKENS, highlightOutputTokens, usageCost } from './cost.js';
import { finishStage, stageDetail, startStage } from './jobs.js';

const mb = (bytes) => (bytes / 1024 / 1024).toFixed(bytes > 100 * 1024 * 1024 ? 0 : 1);
export const formatDuration = (sec) => {
    const s = Math.round(sec);
    const h = Math.floor(s / 3600);
    const m = Math.floor((s % 3600) / 60);
    const r = s % 60;
    return h ? `${h}h ${String(m).padStart(2, '0')}m` : `${m}:${String(r).padStart(2, '0')}`;
};
const slug = (text) => String(text).normalize('NFKD').replace(/[^\w\s-]/g, '').trim().toLowerCase().replace(/[\s_]+/g, '-').slice(0, 40) || 'clip';

// Transcription in the spend ledger: priced from the audio length up front;
// fal doesn't bill a request that failed to start, was cancelled or failed,
// but one we stopped waiting for (timeout, 504) may still finish and bill.
export function meteredTranscribe(args, { run = transcribe, library, config } = {}) {
    const estimate = estimateCost(STT_ENDPOINT, {}, { mediaSeconds: args.durationSec });
    return meteredCall({
        backend: 'fal',
        endpoint: STT_ENDPOINT,
        modelName: `${sttModel()?.name || STT_ENDPOINT} · clipping`,
        kind: 'text',
        estimate: { usd: estimate.usd ?? null, basis: estimate.basis },
    }, () => run(args), { library, config, billedOnError: (error) => error?.status === 504 });
}

export function defaultDeps() {
    return {
        config: clippingConfig(),
        recordClip: (clip, job) => recordToolResult({
            endpoint: 'tool-clipping', name: 'Clipping', label: clip.title, url: clip.url,
            requestId: `tool_clipping_${job.id}_${clip.index}`,
            params: { clipping_job_id: job.id, srt: clip.srt, srt_url: clip.srt_url },
        }),
        fal: { uploadToFal, transcribe: (args) => meteredTranscribe(args) },
        // Every Claude call is priced and cap-checked in the spend ledger (lib/spend/metered.js).
        claude: (request, label, timeoutMs, { feature = 'clipping', outputTokens } = {}) => {
            const apiKey = process.env.ANTHROPIC_API_KEY;
            if (!apiKey) throw new Error('ANTHROPIC_API_KEY is not configured on the server');
            return meteredMessages({ feature, outputTokens, apiKey, headers: request.headers, body: request.body, timeoutMs, label });
        },
    };
}

export async function runClippingJob(job, { signal, update, warn }, deps = defaultDeps()) {
    const { video_url: url, options } = job.input;
    const cfg = deps.config;
    const check = () => {
        if (signal.aborted) throw signal.reason;
    };
    const costItems = [];
    const result = { source: null, language: null, planned: 0, clips: [] };
    const dir = await makeTempDir('clipping-');
    try {
        // ── Download + probe ────────────────────────────────────────────────
        update((j) => startStage(j, 'download', 'Connecting'));
        const { file, bytes } = await downloadSource(url, dir, {
            maxBytes: cfg.maxSourceBytes,
            signal,
            onProgress: (b, total) => update((j) => stageDetail(j, 'download', total ? `${mb(b)} of ${mb(total)} MB` : `${mb(b)} MB`)),
        });
        const info = await probe(file);
        if (!info.hasVideo) throw new Error('That file has no video stream.');
        if (!info.hasAudio) throw new Error('That video has no audio track, so there is nothing to transcribe.');
        if (info.duration > cfg.maxSourceSeconds) throw new Error(`The video is ${formatDuration(info.duration)} long; the limit is ${formatDuration(cfg.maxSourceSeconds)}.`);
        const { width, height } = displaySize(info);
        if (!width || !height) throw new Error('Could not read the video size.');
        result.source = { duration: info.duration, width, height, fps: info.fps, bytes };
        const source = { ...result.source, hasAudio: info.hasAudio };
        update((j) => finishStage({ ...j, result: { ...j.result, source: result.source } }, 'download', { detail: `${mb(bytes)} MB · ${formatDuration(info.duration)} · ${width}×${height}` }));
        check();

        // ── Audio ───────────────────────────────────────────────────────────
        update((j) => startStage(j, 'audio', '16 kHz mono'));
        const audioPath = path.join(dir, 'audio.mp3');
        await extractAudio(file, audioPath);
        update((j) => finishStage(j, 'audio'));
        check();

        // ── Transcribe ──────────────────────────────────────────────────────
        update((j) => startStage(j, 'transcribe', 'Uploading audio'));
        const audioUrl = await deps.fal.uploadToFal(audioPath, { contentType: 'audio/mpeg', fileName: 'audio.mp3' });
        await rm(audioPath, { force: true });
        check();
        update((j) => stageDetail(j, 'transcribe', 'Transcribing'));
        const data = await deps.fal.transcribe({
            audioUrl,
            durationSec: info.duration,
            languageCode: options.language,
            signal,
            onStatus: (status, position) => update((j) => stageDetail(j, 'transcribe', status === 'IN_QUEUE' ? `Waiting in fal's queue${Number.isFinite(position) ? ` (#${position + 1})` : ''}` : 'Transcribing')),
        });
        const stt = estimateCost(STT_ENDPOINT, {}, { mediaSeconds: info.duration });
        costItems.push({ id: 'transcribe', label: 'Transcription', usd: stt.usd ?? 0, basis: stt.basis });
        const words = normalizeWords(data);
        if (!words.length) throw new Error('No speech was found in the video.');
        const sentences = buildSentences(words);
        result.language = typeof data?.language_code === 'string' ? data.language_code : options.language || null;
        update((j) => finishStage({ ...j, result: { ...j.result, language: result.language } }, 'transcribe', { detail: `${words.length.toLocaleString('en-US')} words${result.language ? ` · ${result.language}` : ''}` }));
        check();

        // ── Highlights ──────────────────────────────────────────────────────
        update((j) => startStage(j, 'highlights', `Reading ${sentences.length} sentences`));
        const plan = { sentences, duration: info.duration, options };
        let candidates = null;
        for (let attempt = 0; attempt < 2 && !candidates; attempt++) {
            const message = await deps.claude(buildHighlightsRequest(plan), 'highlight picker', 300_000, { feature: 'clipping-highlights', outputTokens: highlightOutputTokens(options.clips) });
            costItems.push({ id: 'highlights', label: 'Highlight picking', ...usageCost(message?.usage) });
            candidates = parseHighlightsReply(message);
            check();
        }
        if (!candidates) throw new Error('Claude did not return a usable list of highlights.');
        const clips = selectHighlights(candidates, { words, sentences, duration: info.duration, options });
        if (!clips.length) throw new Error(`No moment in this video fits the ${options.min_seconds}–${options.max_seconds} s range. Try a wider range.`);
        if (clips.length < options.clips) warn(`Only ${clips.length} of the ${options.clips} requested clips were strong enough and fit the length range without overlapping.`);
        update((j) => finishStage(j, 'highlights', { detail: `${clips.length} clip${clips.length === 1 ? '' : 's'}` }));
        check();

        // ── Framing ─────────────────────────────────────────────────────────
        const fraction = cropWindowFraction(width, height, options.aspect);
        let framings;
        if (fraction >= 0.98) {
            framings = clips.map(() => ({ mode: 'crop', subject_x: 0.5, source: 'none' }));
            update((j) => finishStage(startStage(j, 'framing'), 'framing', { state: 'skipped', detail: `Source already fits ${options.aspect}` }));
        } else if (!cfg.vision) {
            framings = clips.map(defaultFraming);
            update((j) => finishStage(startStage(j, 'framing'), 'framing', { state: 'skipped', detail: 'Vision off: crop from focus hints' }));
        } else {
            update((j) => startStage(j, 'framing', `Looking at ${clips.length * FRAMES_PER_CLIP} frames`));
            try {
                const frames = [];
                for (let i = 0; i < clips.length; i++) {
                    const c = clips[i];
                    const times = [0.2, 0.5, 0.8].slice(0, FRAMES_PER_CLIP).map((f) => c.start + c.duration * f);
                    const grabbed = await grabFrames({ input: file, times, dir, prefix: `frame-${i}` });
                    const images = [];
                    for (const g of grabbed) images.push({ t: g.t, base64: (await readFile(g.file)).toString('base64') });
                    frames.push({ clip: i, images });
                }
                const message = await deps.claude(buildFramingRequest({ clips, frames, windowFraction: fraction, aspect: options.aspect }), 'crop framer', 120_000, { feature: 'clipping-framing', outputTokens: FRAMING_OUTPUT_TOKENS });
                costItems.push({ id: 'framing', label: 'Crop framing', ...usageCost(message?.usage) });
                framings = parseFramingReply(message, clips);
                const fits = framings.filter((f) => f.mode === 'fit').length;
                update((j) => finishStage(j, 'framing', { detail: fits ? `${clips.length - fits} cropped · ${fits} full frame` : 'Cropped on the subject' }));
            } catch (error) {
                if (signal.aborted) throw error;
                framings = clips.map(defaultFraming);
                warn(`Crop framing fell back to the focus hints (${error.message}).`);
                update((j) => finishStage(j, 'framing', { detail: 'Fallback: focus hints' }));
            }
        }
        check();

        // ── Render + upload ─────────────────────────────────────────────────
        const caps = await ffmpegCapabilities();
        const burn = options.captions && caps.ass;
        if (options.captions && !caps.ass) {
            warn("This server's ffmpeg has no libass (the `ass` filter), so captions were not burned in. Every clip still comes with its .srt; install an ffmpeg built with libass to burn them.");
        }
        result.planned = clips.length;
        const failures = [];
        update((j) => ({ ...startStage(j, 'render', `Clip 1 of ${clips.length}`), result: { ...j.result, planned: clips.length } }));
        for (let i = 0; i < clips.length; i++) {
            check();
            const clip = clips[i];
            const label = `Clip ${i + 1} of ${clips.length}`;
            update((j) => stageDetail(j, 'render', `${label}: rendering`));
            const cw = clipWords(words, clip.start, clip.end);
            const ass = burn ? buildAss({ words: cw, duration: clip.duration, aspect: options.aspect, style: options.caption_style, font: cfg.captionFont, language: result.language || '' }) : null;
            const out = path.join(dir, `clip-${i + 1}.mp4`);
            let rendered;
            try {
                rendered = await renderClip({
                    input: file,
                    output: out,
                    start: clip.start,
                    duration: clip.duration,
                    source,
                    aspect: options.aspect,
                    framing: framings[i],
                    ass,
                    assPath: path.join(dir, `clip-${i + 1}.ass`),
                    fontsDir: cfg.fontsDir,
                    preset: cfg.x264Preset,
                });
            } catch (error) {
                // One bad clip should not cost the others: report it and go on.
                if (signal.aborted) throw error;
                failures.push(i + 1);
                warn(`Clip ${i + 1} ("${clip.title}") could not be rendered: ${String(error.message).split('\n')[0].slice(0, 200)}`);
                continue;
            }
            check();
            update((j) => stageDetail(j, 'render', `${label}: uploading`));
            const name = `${String(i + 1).padStart(2, '0')}-${slug(clip.title)}`;
            const videoUrl = await deps.fal.uploadToFal(out, { contentType: 'video/mp4', fileName: `${name}.mp4` });
            await rm(out, { force: true });
            const srt = buildSrt(cw, clip.duration);
            const srtPath = path.join(dir, `${name}.srt`);
            await writeFile(srtPath, srt, 'utf8');
            const srtUrl = await deps.fal.uploadToFal(srtPath, { contentType: 'text/plain', fileName: `${name}.srt` }).catch(() => null);

            const entry = {
                index: i,
                rank: i + 1,
                title: clip.title,
                hook: clip.hook,
                reason: clip.reason,
                score: clip.score,
                start: clip.start,
                end: clip.end,
                duration: Math.round(rendered.duration * 1000) / 1000,
                url: videoUrl,
                srt_url: srtUrl,
                srt,
                file_name: `${name}.mp4`,
                transcript: textOfWords(cw),
                width: rendered.width,
                height: rendered.height,
                captions: options.captions ? (burn ? 'burned' : 'srt-only') : 'off',
                caption_style: options.caption_style,
                framing: framings[i],
                qc: { lufs: rendered.lufs, true_peak: rendered.truePeak },
            };
            deps.recordClip(entry, job);
            result.clips.push(entry);
            update((j) => ({ ...j, result: { ...j.result, clips: [...j.result.clips, entry] } }));
        }
        if (!result.clips.length) throw new Error(`None of the ${clips.length} clips could be rendered; see the warnings.`);
        const ready = result.clips.length;
        update((j) => finishStage(j, 'render', { detail: `${ready} clip${ready === 1 ? '' : 's'} ready${failures.length ? ` · ${failures.length} failed` : ''}` }));

        return { result, cost: { estimate: job.cost?.estimate ?? null, actual: summarize(costItems) } };
    } finally {
        await cleanup(dir).catch(() => {});
    }
}

function summarize(items) {
    const merged = new Map();
    for (const item of items) {
        const prev = merged.get(item.id);
        if (!prev) merged.set(item.id, { ...item });
        else merged.set(item.id, { ...prev, usd: prev.usd + item.usd, input: (prev.input || 0) + (item.input || 0), output: (prev.output || 0) + (item.output || 0) });
    }
    const list = [...merged.values()].map((i) => ({ ...i, usd: Math.ceil(i.usd * 10000 - 1e-9) / 10000 }));
    return { usd: Math.ceil(list.reduce((s, i) => s + i.usd, 0) * 10000 - 1e-9) / 10000, items: list };
}

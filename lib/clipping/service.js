// Entry points for the routes: the plan step (probe + cost estimate, nothing
// billed) and the process-wide job store. The store hangs off globalThis so a
// dev-server hot reload keeps running jobs and their state; a full restart
// reloads finished jobs from DATA_DIR/clipping.

import { clippingConfig, missingKeys } from './config.js';
import { estimateJobCost } from './cost.js';
import { ClippingJobStore } from './jobs.js';
import { runClippingJob, formatDuration } from './pipeline.js';
import { cropWindowFraction, displaySize, ffmpegCapabilities } from './render.js';
import { SourceError, probeRemote } from './source.js';

const KEY = Symbol.for('studio.clipping.store');

export function getClippingStore() {
    if (!globalThis[KEY]) {
        const cfg = clippingConfig();
        globalThis[KEY] = new ClippingJobStore({ dir: cfg.dataDir, concurrency: cfg.concurrency, runner: (job, ctx) => runClippingJob(job, ctx) });
    }
    return globalThis[KEY];
}

export { missingKeys };

/**
 * Probes the source and estimates the cost. Throws SourceError (status 400/422)
 * when the source cannot be used.
 * @returns {{ source, cost, captions: { requested, burn }, needsFraming, warnings }}
 */
export async function planClippingJob({ video_url: url, options }, { probeImpl = probeRemote } = {}) {
    const cfg = clippingConfig();
    const caps = await ffmpegCapabilities();
    if (!caps.installed) throw new SourceError('ffmpeg is not installed on the server', 503);
    const info = await probeImpl(url);
    if (!info.hasVideo) throw new SourceError('That URL is not a video (no video stream).', 400);
    if (!info.hasAudio) throw new SourceError('That video has no audio track, so there is nothing to transcribe.', 400);
    if (!(info.duration > 0)) throw new SourceError('Could not read the video length.', 422);
    if (info.duration > cfg.maxSourceSeconds) {
        throw new SourceError(`The video is ${formatDuration(info.duration)} long; the limit is ${formatDuration(cfg.maxSourceSeconds)}.`, 400);
    }
    if (info.bytes && info.bytes > cfg.maxSourceBytes) {
        throw new SourceError(`The video is larger than ${Math.round(cfg.maxSourceBytes / 1024 / 1024)} MB.`, 400);
    }
    if (info.duration < options.min_seconds) {
        throw new SourceError(`The video is only ${Math.round(info.duration)} s long, shorter than the ${options.min_seconds} s minimum clip length.`, 400);
    }
    const { width, height } = displaySize(info);
    const needsFraming = cfg.vision && width > 0 && height > 0 && cropWindowFraction(width, height, options.aspect) < 0.98;
    const warnings = [];
    if (options.captions && !caps.ass) {
        warnings.push("This server's ffmpeg has no libass, so captions will not be burned in; each clip still gets an .srt file.");
    }
    const maxClipsByLength = Math.floor(info.duration / options.min_seconds);
    if (maxClipsByLength < options.clips) {
        warnings.push(`A ${formatDuration(info.duration)} video holds at most ${maxClipsByLength} non-overlapping clip(s) of ${options.min_seconds} s or more.`);
    }
    return {
        source: { duration: info.duration, width, height, bytes: info.bytes, hasAudio: info.hasAudio },
        cost: estimateJobCost({ durationSec: info.duration, options, needsFraming }),
        captions: { requested: options.captions, burn: options.captions && caps.ass },
        needsFraming,
        warnings,
    };
}

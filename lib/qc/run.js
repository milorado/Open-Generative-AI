// One QC pass over one clip: download -> probe -> (craft lint ‖ vision review)
// -> gate. The temp dir is always removed. Used by app/api/qc/route.js.

import { cleanup, makeTempDir } from '../media/ffmpeg.js';
import { gate } from './gate.js';
import { LIMITS, QcInputError, fetchMedia } from './input.js';
import { T, lintFile, probeMeta } from './lint.js';
import { EFFORTS, DEFAULT_EFFORT, reviewClip } from './review.js';

export function reviewEffort(value = process.env.QC_REVIEW_EFFORT) {
    return EFFORTS.includes(value) ? value : DEFAULT_EFFORT;
}

// input: validateQcInput's output. Returns { id, lint, review, decision, columns }.
export async function runQc(input, { apiKey, effort = reviewEffort(), fetchImpl, send, now } = {}) {
    const dir = await makeTempDir('studio-qc-');
    try {
        const { file, bytes } = await fetchMedia(input.url, dir, { fetchImpl });
        let meta;
        try {
            meta = await probeMeta(file);
        } catch (error) {
            throw new QcInputError(`not a readable video: ${error.message}`, 422);
        }
        if (meta.duration > LIMITS.maxSeconds) {
            throw new QcInputError(`clip is ${meta.duration.toFixed(1)} s; QC is capped at ${LIMITS.maxSeconds} s`, 413);
        }

        const [lint, review] = await Promise.all([
            lintFile(file, { id: input.id, source: input.url, loop: input.loop, allowSilent: input.allowSilent, meta }),
            reviewClip({
                file,
                meta,
                dir,
                prompt: input.prompt,
                brandId: input.brand,
                transcript: input.transcript,
                disclosure: input.disclosure,
                finalCut: input.finalCut,
                remix: input.remix,
                apiKey,
                effort,
                send,
            }),
        ]);
        lint.thresholds = T;
        lint.bytes = bytes;
        const decision = gate({ lint, review, now });
        const { columns, ...rest } = decision;
        return { id: input.id, brand: input.brand || null, lint, review, decision: rest, columns };
    } finally {
        await cleanup(dir);
    }
}

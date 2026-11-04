// The Cast in Batch: a row's cast (its `cast` column, or the cast picked for
// every row) adds each member's face after the preset's own images and its
// voice after the preset's own videos, and tags their lines in the rendered
// prompt (../cast/reference.js). Only reference-to-video presets take it.
// Preset templates name their own media as @Image1/@Image2, so the cast's
// handles start after them.

import { castReference } from '../cast/reference.js';

export const takesCast = (preset) => preset?.kind === 'reference';

/** The names a row runs with: its own cast column, else the default pick. */
export function rowCast(run, fallback = []) {
    return run?.cast?.length ? run.cast : fallback;
}

/**
 * The cast plan for one row's params (buildPresetParams output). Returns null
 * when there is no cast or the preset can't take one; otherwise
 * { prompt, imageRefs, voiceRefs, voices, warnings }.
 */
export function castRunPlan(preset, params, names, members, { now = Date.now() } = {}) {
    if (!takesCast(preset) || !names?.length) return null;
    const plan = castReference(params?.prompt || '', members, {
        picked: names,
        images: (params?.images_list || []).length,
        // Preset videos (a source clip to remix) have unknown length here.
        videos: (params?.video_files || []).map(() => null),
        now,
    });
    return { prompt: plan.prompt, imageRefs: plan.imageRefs, voiceRefs: plan.voiceRefs, voices: plan.voices, warnings: plan.warnings };
}

/** params with the plan's URLs appended (images, voices) and its prompt. */
export function withCast(params, plan, { images = [], voices = [] } = {}) {
    if (!plan) return params;
    const out = { ...params, prompt: plan.prompt };
    if (images.length) out.images_list = [...(params.images_list || []), ...images];
    if (voices.length) out.video_files = [...(params.video_files || []), ...voices];
    return out;
}

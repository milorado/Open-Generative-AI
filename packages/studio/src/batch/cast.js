// The Cast in Batch: a row's cast (its `cast` column, or the cast picked for
// every row) adds each member's face after the preset's own images and its
// voice after the preset's own videos, and tags their lines in the rendered
// prompt (../cast/reference.js). Only reference-to-video presets take it.
// Preset templates name their own media as @Image1/@Image2, so the cast's
// handles start after them. A preset whose media marks the on-screen person
// (`person: true`, UGC Testimonial's avatar, the first-aid presenter) already
// sends that face: the cast's first character is that person and brings only
// a voice and a description, never a second face.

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
export function castRunPlan(preset, params, names, members, { media = {}, register = null, now = Date.now() } = {}) {
    if (!takesCast(preset) || !names?.length) return null;
    const plan = castReference(params?.prompt || '', members, {
        picked: names,
        images: (params?.images_list || []).length,
        faceFrom: presetPerson(preset, media),
        register: register || null,
        // Preset videos (a source clip to remix) have unknown length here.
        videos: (params?.video_files || []).map(() => null),
        now,
    });
    return { prompt: plan.prompt, imageRefs: plan.imageRefs, voiceRefs: plan.voiceRefs, voices: plan.voices, warnings: plan.warnings };
}

/**
 * The handle of the preset's on-screen person image, when one is filled:
 * { handle: '@Image2', label }. images_list follows the preset's media order.
 */
export function presetPerson(preset, media = {}) {
    let n = 0;
    for (const m of preset?.media || []) {
        if (m.maps !== 'images_list') continue;
        const value = media[m.key];
        const count = Array.isArray(value) ? value.length : value ? 1 : 0;
        if (m.person && count) return { handle: `@Image${n + 1}`, label: m.label };
        n += count;
    }
    return null;
}

/** params with the plan's URLs appended (images, voices) and its prompt. */
export function withCast(params, plan, { images = [], voices = [] } = {}) {
    if (!plan) return params;
    const out = { ...params, prompt: plan.prompt };
    if (images.length) out.images_list = [...(params.images_list || []), ...images];
    if (voices.length) out.video_files = [...(params.video_files || []), ...voices];
    return out;
}

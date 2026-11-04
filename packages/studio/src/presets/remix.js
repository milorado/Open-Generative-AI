// The remix two-mode switch. A preset that lists `remix: ['recreate', 'format']`
// (or a subset) can be turned into a remix of a source video:
//
//   recreate  keep the source's structure: same shot order, framing, camera and
//             timing, with our people and our words. The source video goes to
//             Seedance 2.5 Reference as @Video1, so runs are capped at 15 s.
//             Best for 4-15 s.
//   format    keep only the source's idea: the owner writes the idea in a line,
//             and the video is new shots on that idea. No source footage is
//             sent. Best for 10-30 s.
//
// remixPreset() is a pure transform: it returns a new preset in the same shape
// (see presets.js), so validatePreset / buildPresetParams / runPreset work on it
// unchanged. Offer recreate only where the source's motion carries no technique:
// recreate copies the source's movement, and a first-aid technique must come
// from our own verified protocol, never from someone else's video.

export const REMIX_MODES = Object.freeze({
    recreate: Object.freeze({
        label: "Recreate: keep the source's structure",
        note: 'Same shots and timing, our people and words. Best for 4-15 s.',
    }),
    format: Object.freeze({
        label: 'Use the format: keep only the idea',
        note: 'New shots on the same idea; no source footage is sent. Best for 10-30 s.',
    }),
});

export const RECREATE_MODEL = 'seedance-2.5-reference';
// The remix picker's durations (the model takes 4-30 s or 'auto');
// generateMarketingStudioAd forwards prompt, aspect_ratio, duration,
// resolution, images_list, video_files, audio_files and draft.
export const RECREATE_DURATIONS = Object.freeze([5, 8, 10, 15]);
const RECREATE_SETTINGS = new Set(['aspect_ratio', 'resolution']);

export const SOURCE_MEDIA = Object.freeze({
    key: 'source',
    label: 'Source video to recreate (yours, or one you have the rights to remix)',
    accept: 'video',
    required: true,
    maps: 'video_files',
});

export const SOURCE_IDEA_SLOT = Object.freeze({
    key: 'source_idea',
    label: "The source's idea in one or two lines (the idea only: not its shots, words or people)",
    type: 'textarea',
    required: true,
    placeholder: '[placeholder] e.g. one object lectures a bystander who hesitates',
});

export const remixModesOf = (preset) => (Array.isArray(preset?.remix) ? preset.remix.filter((m) => REMIX_MODES[m]) : []);

// Duration param slot limited to what the reference model accepts.
function capDuration(slot) {
    if (slot.param !== 'duration' || !slot.map) return slot;
    const options = slot.options.filter((o) => RECREATE_DURATIONS.includes(slot.map[o]));
    if (!options.length) throw new Error(`slot ${slot.key} has no duration the recreate model accepts`);
    const map = Object.fromEntries(options.map((o) => [o, slot.map[o]]));
    const def = options.includes(slot.default) ? slot.default : options[options.length - 1];
    return { ...slot, options, map, default: def };
}

function recreate(preset) {
    const hasImages = (preset.media || []).some((m) => m.maps === 'images_list');
    const header = [
        'REMIX: RECREATE',
        `@Video1 is the source video. Keep only its structure: the same shot order, framing, camera moves and timing, beat for beat. Replace every person with our cast${hasImages ? ' from the image references' : ''} and every spoken line with ours. No face, voice, logo, watermark, caption or word from the source carries over.`,
    ].join('\n');
    return {
        ...preset,
        kind: 'reference',
        model: RECREATE_MODEL,
        template: `${header}\n\n${preset.template}`,
        slots: (preset.slots || []).map(capDuration),
        media: [...(preset.media || []).filter((m) => m.maps === 'images_list'), SOURCE_MEDIA],
        settings: Object.fromEntries(Object.entries(preset.settings || {}).filter(([k]) => RECREATE_SETTINGS.has(k))),
        remixMode: 'recreate',
    };
}

function useFormat(preset) {
    const header = [
        'REMIX: USE THE FORMAT',
        'Borrow only this idea from a source video: {{source_idea}} Everything else is new: new shots, framing, timing, people and words. No footage, person, logo, watermark or line from the source.',
    ].join('\n');
    return {
        ...preset,
        template: `${header}\n\n${preset.template}`,
        slots: [SOURCE_IDEA_SLOT, ...(preset.slots || [])],
        remixMode: 'format',
    };
}

// Returns the preset unchanged for no mode, or its remix variant. Throws when
// the preset does not offer that mode.
export function remixPreset(preset, mode) {
    if (!mode) return preset;
    if (!remixModesOf(preset).includes(mode)) throw new Error(`${preset.id} does not offer the ${mode} remix`);
    if (preset.kind !== 't2v' && preset.kind !== 'reference') throw new Error(`${preset.id}: only text or reference video presets can be remixed`);
    return mode === 'recreate' ? recreate(preset) : useFormat(preset);
}

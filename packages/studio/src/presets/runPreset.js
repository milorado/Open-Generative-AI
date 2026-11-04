// Runs a preset (see presets.js for the format) through the same client calls
// the studios use, so presets go through the fal gateway like everything else.

import {
    generateImage,
    generateI2I,
    generateVideo,
    generateI2V,
    generateMarketingStudioAd,
    processRecast,
    processLipSync,
    generateAudio,
    translateVideo,
} from '../muapi.js';
import {
    gatewayModels,
    t2iModels,
    i2iModels,
    t2vModels,
    i2vModels,
    referenceModels,
    recastModels,
    lipsyncModels,
    translateModels,
    audioModels,
} from '../models.js';
import { REMIX_MODES } from './remix.js';

// Fills {{slot}} placeholders; unknown or empty slots become ''.
export function renderTemplate(template, slots = {}) {
    return template
        .replace(/\{\{\s*([a-zA-Z0-9_]+)\s*\}\}/g, (_, key) => String(slots[key] ?? '').trim())
        .replace(/[ \t]{2,}/g, ' ')
        .trim();
}

export function defaultSlotValues(preset) {
    return Object.fromEntries((preset.slots || []).map((s) => [s.key, s.default ?? '']));
}

// The catalog list each kind's client call looks its model up in.
const KIND_MODELS = {
    image: t2iModels,
    i2i: i2iModels,
    t2v: t2vModels,
    i2v: i2vModels,
    reference: referenceModels,
    recast: recastModels,
    lipsync: lipsyncModels,
    translate: translateModels,
    audio: audioModels,
};

const SLOT_TYPES = ['text', 'textarea', 'select'];

// Which request fields each kind of media can feed.
const MEDIA_TARGETS_BY_ACCEPT = {
    image: ['images_list', 'image_url', 'last_image'],
    video: ['video_url', 'video_files'],
    audio: ['audio_url', 'audio_files'],
};

// Whether the preset's model reads a prompt at all (lip-sync and some recast
// models don't, and their presets carry an empty template).
export function presetTakesPrompt(preset) {
    const model = gatewayModels[preset.model];
    return Boolean(preset.template) && model?.hasPrompt !== false;
}

// What a run produces: 'image' | 'video' | 'audio'.
export function presetOutputType(preset) {
    if (preset.kind === 'image' || preset.kind === 'i2i') return 'image';
    if (preset.kind === 'audio') return 'audio';
    return 'video';
}

// Returns the first problem with a preset definition, or null.
export function validatePreset(preset) {
    if (!preset.id || !preset.name) return 'missing id or name';
    if (!gatewayModels[preset.model]) return `unknown model ${preset.model}`;
    if (!RUNNERS[preset.kind]) return `unknown kind ${preset.kind}`;
    if (!KIND_MODELS[preset.kind].some((m) => m.endpoint === preset.model)) {
        return `model ${preset.model} cannot run as ${preset.kind}`;
    }

    const slotKeys = new Set();
    for (const s of preset.slots || []) {
        if (!/^[a-zA-Z0-9_]+$/.test(s.key || '')) return `bad slot key ${s.key}`;
        if (slotKeys.has(s.key)) return `duplicate slot ${s.key}`;
        slotKeys.add(s.key);
        if (!SLOT_TYPES.includes(s.type)) return `slot ${s.key} has unknown type ${s.type}`;
        if (s.type === 'select') {
            if (!Array.isArray(s.options) || s.options.length === 0) return `select slot ${s.key} has no options`;
            if (s.default !== undefined && !s.options.includes(s.default)) return `slot ${s.key} default is not an option`;
        }
        if (s.map && (s.type !== 'select' || !s.options.every((o) => Object.hasOwn(s.map, o)))) {
            return `slot ${s.key} map must cover every option of a select`;
        }
        if (s.param && !/^[a-z_]+$/.test(s.param)) return `slot ${s.key} has bad param ${s.param}`;
        if (s.finishing && s.param) return `slot ${s.key} cannot be both a finishing and a param slot`;
    }
    for (const mode of preset.remix || []) {
        if (!REMIX_MODES[mode]) return `unknown remix mode ${mode}`;
    }
    for (const [, key] of (preset.template || '').matchAll(/\{\{\s*([a-zA-Z0-9_]+)\s*\}\}/g)) {
        if (!slotKeys.has(key)) return `template uses undefined slot ${key}`;
    }

    const mediaKeys = new Set();
    for (const m of preset.media || []) {
        if (!m.key || mediaKeys.has(m.key)) return `missing or duplicate media key ${m.key}`;
        mediaKeys.add(m.key);
        if (!MEDIA_TARGETS.includes(m.maps)) return `media ${m.key} maps to unsupported ${m.maps}`;
        if (!MEDIA_TARGETS_BY_ACCEPT[m.accept]?.includes(m.maps)) return `media ${m.key} (${m.accept}) cannot feed ${m.maps}`;
    }
    return null;
}

const MEDIA_TARGETS = ['images_list', 'image_url', 'last_image', 'video_url', 'video_files', 'audio_url', 'audio_files'];

const isMissing = (value) => !value || (Array.isArray(value) && value.length === 0);

// media: { [mediaKey]: url | url[] } for the preset's media inputs.
function collectMedia(preset, media = {}) {
    const out = {};
    for (const m of preset.media || []) {
        const value = media[m.key];
        if (isMissing(value)) continue;
        const list = Array.isArray(value) ? value : [value];
        if (m.maps === 'images_list' || m.maps === 'video_files' || m.maps === 'audio_files') {
            out[m.maps] = [...(out[m.maps] || []), ...list];
        } else {
            out[m.maps] = list[0];
        }
    }
    return out;
}

const RUNNERS = {
    image: (apiKey, p) => generateImage(apiKey, p),
    i2i: (apiKey, p) => generateI2I(apiKey, p),
    t2v: (apiKey, p) => generateVideo(apiKey, p),
    i2v: (apiKey, p) => generateI2V(apiKey, p),
    reference: (apiKey, p) => generateMarketingStudioAd(apiKey, p),
    recast: (apiKey, p) => processRecast(apiKey, p),
    lipsync: (apiKey, p) => processLipSync(apiKey, p),
    translate: (apiKey, p) => translateVideo(apiKey, p),
    // Audio models take their own field names; the rendered template fills the
    // model's main text field.
    audio: (apiKey, p) => {
        const model = gatewayModels[p.model];
        const textField = model.inputs?.text ? 'text' : 'prompt';
        const { model: modelId, prompt, onRequestId, ...rest } = p;
        return generateAudio(apiKey, { ...rest, [textField]: prompt, _modelId: modelId, onRequestId });
    },
};

// Slots with `param` set a request field directly (voice, language, captions)
// instead of filling the template; `map` turns a select label into its value.
function paramSlotValues(preset, values) {
    const out = {};
    for (const s of preset.slots || []) {
        if (!s.param) continue;
        const value = values[s.key];
        if (value === undefined || value === '') continue;
        out[s.param] = s.map ? s.map[value] : value;
    }
    return out;
}

// Required slots the values leave empty (finishing slots included: they are
// not sent, but the run is not complete without them).
export function missingSlots(preset, values = {}) {
    return (preset.slots || []).filter((s) => s.required && !String(values[s.key] ?? '').trim());
}

// Resolves the exact params a preset run sends, without sending them.
export function buildPresetParams(preset, { slots = {}, media = {}, overrides = {} } = {}) {
    const missing = (preset.media || []).filter((m) => m.required && isMissing(media[m.key]));
    if (missing.length) throw new Error(`Missing ${missing.map((m) => m.label).join(', ')}`);
    const values = { ...defaultSlotValues(preset), ...slots };
    const empty = missingSlots(preset, values);
    if (empty.length) throw new Error(`Fill in ${empty.map((s) => s.label).join('; ')}`);
    return {
        model: preset.model,
        prompt: renderTemplate(preset.template || '', values),
        ...preset.settings,
        ...paramSlotValues(preset, values),
        ...overrides,
        ...collectMedia(preset, media),
    };
}

// Runs already-built params (buildPresetParams plus changes, e.g. cast refs).
export function runPresetParams(apiKey, preset, params) {
    return RUNNERS[preset.kind](apiKey, params);
}

// Returns the client call's result ({ url, outputs, ... }).
export async function runPreset(apiKey, preset, { slots, media, overrides, prompt, onRequestId } = {}) {
    const params = buildPresetParams(preset, { slots, media, overrides });
    if (prompt) params.prompt = prompt; // e.g. a director-rewritten prompt
    return RUNNERS[preset.kind](apiKey, { ...params, onRequestId });
}

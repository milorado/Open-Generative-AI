import test from 'node:test';
import assert from 'node:assert/strict';

import { presets } from '../packages/studio/src/presets/presets.js';
import { gatewayModels } from '../packages/studio/src/models.js';
import {
    validatePreset,
    buildPresetParams,
    renderTemplate,
    presetTakesPrompt,
    presetOutputType,
} from '../packages/studio/src/presets/runPreset.js';

const KINDS = ['image', 'i2i', 't2v', 'i2v', 'reference', 'recast', 'lipsync', 'translate', 'audio'];
const SAMPLE_URL = { image: 'https://x/a.png', video: 'https://x/a.mp4', audio: 'https://x/a.mp3' };

// Every media input filled with a placeholder URL of the right type.
function sampleMedia(preset) {
    return Object.fromEntries((preset.media || []).map((m) => [m.key, SAMPLE_URL[m.accept]]));
}

// Required slots have no default (owner-filled); give them a sample value.
function sampleSlots(preset) {
    return Object.fromEntries((preset.slots || []).filter((s) => s.required).map((s) => [s.key, `sample ${s.key}`]));
}

test('every preset is valid and ids are unique', () => {
    const ids = new Set();
    for (const preset of presets) {
        assert.equal(validatePreset(preset), null, preset.id);
        assert.ok(!ids.has(preset.id), `duplicate ${preset.id}`);
        assert.match(preset.id, /^[a-z0-9]+(-[a-z0-9]+)*$/, `${preset.id}: id is not kebab-case`);
        ids.add(preset.id);
    }
});

test('the library is 12-40 presets and covers every kind', () => {
    assert.ok(presets.length >= 12 && presets.length <= 40, `${presets.length} presets`);
    const kinds = new Set(presets.map((p) => p.kind));
    for (const kind of KINDS) assert.ok(kinds.has(kind), `no preset of kind ${kind}`);
});

test('every preset has gallery metadata and a source skill', () => {
    for (const preset of presets) {
        assert.ok(['image', 'video', 'audio'].includes(preset.category), `${preset.id}: category`);
        assert.equal(preset.category, presetOutputType(preset), `${preset.id}: category does not match its output`);
        assert.ok(preset.description?.length > 10, `${preset.id}: description`);
        assert.match(preset.source || '', /^[a-z0-9]+(-[a-z0-9]+)*$/, `${preset.id}: source skill`);
    }
});

test('settings values are allowed by the target model', () => {
    for (const preset of presets) {
        const model = gatewayModels[preset.model];
        for (const [key, value] of Object.entries(preset.settings || {})) {
            const input = model.inputs?.[key];
            const where = `${preset.id}: ${key}=${value} on ${preset.model}`;
            if (!input) {
                // Not a declared input: it must still be a field the fal model accepts.
                assert.ok(model.fal.fields.includes(key), `${where} is not an input of the model`);
                continue;
            }
            if (input.enum) assert.ok(input.enum.includes(value), `${where} is not in ${JSON.stringify(input.enum)}`);
            if (input.type === 'int') assert.ok(Number.isInteger(value), `${where} must be an integer`);
            if (input.type === 'float' || input.type === 'int') assert.equal(typeof value, 'number', where);
            if (input.type === 'boolean') assert.equal(typeof value, 'boolean', where);
            if (input.type === 'string' && !input.enum) assert.equal(typeof value, 'string', where);
            if (input.minValue !== undefined) assert.ok(value >= input.minValue, `${where} below ${input.minValue}`);
            if (input.maxValue !== undefined) assert.ok(value <= input.maxValue, `${where} above ${input.maxValue}`);
        }
    }
});

test('slots are well-formed and all used by the template', () => {
    for (const preset of presets) {
        const used = new Set([...(preset.template || '').matchAll(/\{\{\s*([a-zA-Z0-9_]+)\s*\}\}/g)].map((m) => m[1]));
        for (const slot of preset.slots || []) {
            const where = `${preset.id}.${slot.key}`;
            assert.ok(slot.label, `${where}: label`);
            // Param slots set a request field instead of filling the template;
            // finishing slots go to the edit and never reach the model.
            if (slot.param || slot.finishing) assert.ok(!used.has(slot.key), `${where}: param/finishing slot is also in the template`);
            else assert.ok(used.has(slot.key), `${where}: slot is never used in the template`);
            if (slot.type === 'select') {
                assert.ok(slot.options.every((o) => typeof o === 'string' && o.trim()), `${where}: options`);
                assert.equal(new Set(slot.options).size, slot.options.length, `${where}: duplicate options`);
                assert.ok(slot.default !== undefined, `${where}: select needs a default`);
            }
        }
    }
});

test('media inputs are well-formed for their model', () => {
    for (const preset of presets) {
        const model = gatewayModels[preset.model];
        const single = new Set();
        for (const m of preset.media || []) {
            const where = `${preset.id}.${m.key}`;
            assert.ok(m.label, `${where}: label`);
            assert.ok(['image', 'video', 'audio'].includes(m.accept), `${where}: accept`);
            if (!['images_list', 'video_files'].includes(m.maps)) {
                assert.ok(!single.has(m.maps), `${where}: ${m.maps} is fed twice`);
                single.add(m.maps);
            }
            // Single-image models only read the first entry of images_list.
            if (m.maps === 'images_list' && preset.kind === 'i2i') {
                const max = model.maxImages || 1;
                const count = preset.media.filter((x) => x.maps === 'images_list').length;
                assert.ok(count <= max, `${where}: ${count} images for a ${max}-image model`);
            }
            if (m.maps === 'last_image') assert.ok(model.lastImageField, `${where}: model has no end frame`);
        }
    }
});

test('prompt-less models get an empty template and no slots', () => {
    for (const preset of presets) {
        const model = gatewayModels[preset.model];
        if (model.hasPrompt === false) {
            assert.equal(preset.template, '', `${preset.id}: ${preset.model} takes no prompt`);
            assert.ok((preset.slots || []).every((s) => s.param), `${preset.id}: only param slots allowed`);
            assert.equal(presetTakesPrompt(preset), false, preset.id);
        } else {
            assert.ok(preset.template.trim(), `${preset.id}: needs a template`);
            assert.equal(presetTakesPrompt(preset), true, preset.id);
        }
    }
});

test('every preset renders a complete prompt from its defaults', () => {
    for (const preset of presets) {
        const slots = sampleSlots(preset);
        const params = buildPresetParams(preset, { slots, media: sampleMedia(preset) });
        assert.ok(!/\{\{|\}\}/.test(params.prompt), `${preset.id}: unfilled placeholder`);
        assert.equal(params.model, preset.model);
        if (presetTakesPrompt(preset)) {
            for (const slot of preset.slots) {
                if (slot.required && !slot.finishing) assert.ok(params.prompt.includes(slots[slot.key]), `${preset.id}: ${slot.key} missing`);
                if (slot.default && !slot.param && !slot.finishing) assert.ok(params.prompt.includes(slot.default.trim()), `${preset.id}: default of ${slot.key} missing`);
            }
        }
    }
});

test('the JSON layout preset renders valid JSON', () => {
    const preset = presets.find((p) => p.id === 'gpt-image-explainer');
    const { prompt } = buildPresetParams(preset);
    assert.doesNotThrow(() => JSON.parse(prompt));
});

test('templates fill slots and collapse empty ones', () => {
    assert.equal(renderTemplate('A {{a}}  and {{b}}.', { a: 'cat' }), 'A cat and .');
});

test('Seedance dialogue braces survive rendering', () => {
    assert.equal(renderTemplate('says: { {{line}} }', { line: 'Hi there.' }), 'says: { Hi there. }');
});

test('media inputs merge into images_list in declaration order', () => {
    const preset = presets.find((p) => p.id === 'ugc-testimonial');
    const params = buildPresetParams(preset, { slots: { line: 'Hi' }, media: { product: 'p.png', avatar: 'a.png' } });
    assert.deepEqual(params.images_list, ['p.png', 'a.png']);
    assert.equal(params.aspect_ratio, '9:16');
    assert.match(params.prompt, /"Hi"/);
});

test('single-target media map to their own fields', () => {
    const preset = presets.find((p) => p.id === 'recast-avatar');
    const params = buildPresetParams(preset, { media: { motion: 'm.mp4', avatar: 'a.png' } });
    assert.equal(params.video_url, 'm.mp4');
    assert.equal(params.image_url, 'a.png');
    assert.equal(params.character_orientation, 'video');
});

test('missing required media is reported', () => {
    const preset = presets.find((p) => p.id === 'ugc-testimonial');
    assert.throws(() => buildPresetParams(preset, { media: { product: 'p.png' } }), /Avatar/);
    assert.throws(() => buildPresetParams(preset, { media: { product: 'p.png', avatar: [] } }), /Avatar/);
});

test('validatePreset rejects malformed definitions', () => {
    const base = presets.find((p) => p.id === 'product-hero-shot');
    assert.match(validatePreset({ ...base, model: 'seedance-2.5' }), /cannot run as i2i/);
    assert.match(validatePreset({ ...base, slots: [...base.slots, base.slots[0]] }), /duplicate slot/);
    assert.match(validatePreset({ ...base, slots: [{ key: 'surface', label: 'S', type: 'select', options: ['a'], default: 'b' }, ...base.slots.slice(1)] }), /default is not an option/);
    assert.match(validatePreset({ ...base, media: [{ key: 'p', label: 'P', accept: 'audio', maps: 'images_list' }] }), /cannot feed/);
});

test('param slot options are values the model accepts', () => {
    for (const preset of presets) {
        const model = gatewayModels[preset.model];
        for (const slot of (preset.slots || []).filter((s) => s.param)) {
            const where = `${preset.id}.${slot.key} -> ${slot.param}`;
            assert.ok(model.fal.fields.includes(slot.param) || model.inputs?.[slot.param], `${where}: not a field of ${preset.model}`);
            const input = model.inputs?.[slot.param];
            for (const option of slot.options || []) {
                const value = slot.map ? slot.map[option] : option;
                if (input?.enum) assert.ok(input.enum.includes(value), `${where}: ${value} not allowed`);
                if (input?.type === 'boolean') assert.equal(typeof value, 'boolean', where);
            }
        }
    }
});

test('UGC A-roll sends the script as the prompt and its choices as fields', () => {
    const preset = presets.find((p) => p.id === 'ugc-aroll-avatar');
    const params = buildPresetParams(preset, { slots: { script: 'Okay, real talk.', captions: 'No captions' }, media: { avatar: 'https://x/a.png' } });
    assert.equal(params.prompt, 'Okay, real talk.');
    assert.equal(params.image_url, 'https://x/a.png');
    assert.equal(params.voice, 'Brenda - UGC - 1.mp4');
    assert.equal(params.aspect_ratio, '9:16');
    assert.equal(params.talking_style, 'expressive');
    assert.equal(params.caption, false);
    assert.equal(params.resolution, '1080p');
});

test('Translate sends the chosen language and no prompt', () => {
    const preset = presets.find((p) => p.id === 'translate-video');
    const params = buildPresetParams(preset, { slots: { language: 'English (Canada)' }, media: { video: 'https://x/a.mp4' } });
    assert.equal(params.output_language, 'English (Canada)');
    assert.equal(params.video_url, 'https://x/a.mp4');
    assert.equal(params.prompt, '');
});

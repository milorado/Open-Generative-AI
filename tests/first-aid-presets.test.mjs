import test from 'node:test';
import assert from 'node:assert/strict';

import { presets } from '../packages/studio/src/presets/presets.js';
import { gatewayModels } from '../packages/studio/src/models.js';
import { validatePreset, buildPresetParams, missingSlots } from '../packages/studio/src/presets/runPreset.js';
import {
    firstAidPresets,
    firstAidFormat,
    firstAidChecklist,
    durationSlot,
    wordTarget,
    AI_LABEL,
    CLINICIAN_REVIEW_FLAG,
    DISCLOSURE_PLAN,
    DEFAULT_CTA,
    FIRST_AID_SOURCE,
} from '../packages/studio/src/presets/firstAid.js';
import { remixPreset, remixModesOf, REMIX_MODES, RECREATE_MODEL, RECREATE_DURATIONS } from '../packages/studio/src/presets/remix.js';
import { quotedLines } from '../lib/qc/review.js';
import { getBrand } from '../lib/qc/brands.js';

const IDS = [
    'first-aid-chalkboard',
    'first-aid-whiteboard-presenter',
    'first-aid-anatomy',
    'first-aid-talking-object',
    'first-aid-news-desk',
    'first-aid-three-takes',
    'first-aid-question-selfie',
    'first-aid-notes-list',
    'first-aid-stop-motion',
    'first-aid-podcast-clip',
];
const SHAPE_KEYS = ['id', 'name', 'category', 'kind', 'model', 'description', 'template', 'slots', 'media', 'settings', 'source'];
const SAMPLE_LINES = 'Sample line one. Sample line two.';

// Every required slot filled; the spoken lines set to a known string.
function filled(preset, extra = {}) {
    const slots = Object.fromEntries((preset.slots || []).filter((s) => s.required).map((s) => [s.key, `sample ${s.key}`]));
    return { ...slots, protocol_points: SAMPLE_LINES, ...extra };
}
const mediaFor = (preset) => Object.fromEntries((preset.media || []).map((m) => [m.key, m.accept === 'video' ? 'https://x/src.mp4' : 'https://x/p.png']));
const slot = (preset, key) => preset.slots.find((s) => s.key === key);

test('first aid: the ten formats are in the library with their ids', () => {
    assert.deepEqual(firstAidPresets.map((p) => p.id), IDS);
    for (const id of IDS) assert.ok(presets.some((p) => p.id === id), `${id} is not in presets.js`);
});

test('first aid: each preset has the existing preset shape and runs on Seedance 2.5 at 9:16 / 720p', () => {
    const existing = presets.find((p) => p.id === 'ugc-testimonial');
    for (const preset of firstAidPresets) {
        assert.equal(validatePreset(preset), null, preset.id);
        for (const key of SHAPE_KEYS) assert.ok(key in preset, `${preset.id}: ${key}`);
        for (const key of Object.keys(existing)) assert.ok(key in preset, `${preset.id}: missing ${key}`);
        assert.equal(preset.category, 'video');
        assert.equal(preset.source, FIRST_AID_SOURCE);
        assert.ok(['t2v', 'reference'].includes(preset.kind));
        assert.equal(preset.model, preset.kind === 'reference' ? 'seedance-2.5-reference' : 'seedance-2.5');
        assert.deepEqual(preset.settings, { aspect_ratio: '9:16', resolution: '720p' });
        if (preset.kind === 'reference') {
            assert.deepEqual(preset.media.map((m) => [m.key, m.maps, m.required]), [['presenter', 'images_list', true]]);
            assert.match(preset.media[0].label, /real Life Safe instructor .*or a Life Safe AI avatar/);
            assert.match(preset.template, /@Image1/);
        } else {
            assert.deepEqual(preset.media, []);
        }
    }
});

test('first aid: every preset shares the input form (topic, protocol points, must-get-right, duration, CTA, captions)', () => {
    for (const preset of firstAidPresets) {
        const keys = preset.slots.map((s) => s.key);
        assert.deepEqual(keys.slice(0, 3), ['topic', 'protocol_points', 'must_get_right'], preset.id);
        assert.deepEqual(keys.slice(-3), ['duration', 'cta', 'captions'], preset.id);
        for (const key of ['topic', 'protocol_points', 'must_get_right']) {
            const s = slot(preset, key);
            assert.equal(s.required, true, `${preset.id}.${key} required`);
            assert.equal(s.default, undefined, `${preset.id}.${key}: owner-filled slots have no default`);
            assert.match(s.placeholder, /^\[placeholder\]/, `${preset.id}.${key}: example marked as a placeholder`);
        }
        assert.match(slot(preset, 'protocol_points').label, /owner\/clinician fills/);
        assert.match(slot(preset, 'must_get_right').label, /^Must get right/);
        assert.equal(slot(preset, 'cta').finishing, true);
        assert.equal(slot(preset, 'cta').default, DEFAULT_CTA);
        assert.equal(slot(preset, 'captions').finishing, true);
        assert.equal(slot(preset, 'duration').param, 'duration');
        assert.equal(preset.firstAid.protocolSlot, 'protocol_points');
        assert.equal(preset.firstAid.mustGetRightSlot, 'must_get_right');
    }
});

test('first aid: AI label, disclosure plan, clinician-review flag, never auto-publish', () => {
    for (const preset of firstAidPresets) {
        const fa = preset.firstAid;
        assert.equal(fa.aiLabel, AI_LABEL);
        assert.equal(fa.aiLabel, 'AI-generated');
        assert.equal(fa.disclosure, DISCLOSURE_PLAN);
        assert.deepEqual(fa.clinicianReview, { required: true, flag: 'needs clinician review before publish' });
        assert.equal(fa.autoPublish, false);
        assert.ok(Array.isArray(fa.finishing) && fa.finishing.length > 0, `${preset.id}: finishing notes`);
        assert.match(preset.description, /AI-generated; needs clinician review before publish\.$/);
    }
    assert.equal(CLINICIAN_REVIEW_FLAG, 'needs clinician review before publish');
});

test('first aid: the disclosure plan satisfies QC NO_DISCLOSURE_PLAN and fits the Life Safe standard', () => {
    const ls = getBrand('life-safe');
    assert.equal(ls.disclosure.mode, 'platform_toggle');
    assert.match(DISCLOSURE_PLAN, /platform AI-content label ON at upload/);
    assert.match(DISCLOSURE_PLAN, /no AI wording on screen/);
});

test('first aid: a run refuses to start until the owner fills topic, protocol points and must-get-right', () => {
    for (const preset of firstAidPresets) {
        assert.throws(() => buildPresetParams(preset, { media: mediaFor(preset) }), /Fill in Topic \/ skill; Protocol points/, preset.id);
        const values = filled(preset);
        assert.deepEqual(missingSlots(preset, values), []);
        assert.doesNotThrow(() => buildPresetParams(preset, { slots: values, media: mediaFor(preset) }), preset.id);
        assert.throws(() => buildPresetParams(preset, { slots: { ...values, protocol_points: '   ' }, media: mediaFor(preset) }), /Fill in Protocol points/);
    }
});

test('first aid: the only quoted dialogue is the protocol points, so SCRIPT_DRIFT checks exactly them', () => {
    for (const preset of firstAidPresets) {
        const { prompt } = buildPresetParams(preset, { slots: filled(preset), media: mediaFor(preset) });
        assert.deepEqual(quotedLines(prompt), [SAMPLE_LINES], preset.id);
        assert.ok(!/\{\{|\}\}/.test(prompt), `${preset.id}: unfilled slot`);
    }
});

test('first aid: CTA, captions and other finishing inputs never reach the model; no brand is spoken', () => {
    for (const preset of firstAidPresets) {
        const values = filled(preset, { cta: 'Book now at example-cta-marker', question: 'question-marker', question_source: 'source-marker' });
        const params = buildPresetParams(preset, { slots: values, media: mediaFor(preset) });
        for (const marker of ['example-cta-marker', 'question-marker', 'source-marker', 'Word-by-word']) {
            assert.ok(!params.prompt.includes(marker), `${preset.id}: ${marker} leaked into the prompt`);
        }
        assert.ok(!('cta' in params) && !('captions' in params), `${preset.id}: finishing slot sent as a field`);
        assert.ok(!/lifesafe|life safe/i.test(params.prompt), `${preset.id}: brand in the prompt`);
        assert.match(params.prompt, /no brand name, website or call to action is spoken/);
        assert.match(params.prompt, /all text is added in the edit/);
    }
});

test('first aid: templates carry no medical content of their own', () => {
    // Protocol facts come only from owner slots. These terms would mean a
    // template is stating protocol on its own.
    const MEDICAL = /9-1-1|\b911\b|chest compression|\bcompressions\b|rescue breath|per minute|\bdepth\b|\bdose\b|\bmg\b|tourniquet|recovery position|heimlich|abdominal thrust|back blow|\bASA\b|aspirin|cool water|elevat/i;
    for (const preset of firstAidPresets) {
        assert.ok(!MEDICAL.test(preset.template), `${preset.id}: ${preset.template.match(MEDICAL)?.[0]}`);
        for (const s of preset.slots) {
            for (const text of [s.default, s.placeholder, ...(s.options || [])].filter(Boolean)) {
                assert.ok(!MEDICAL.test(text), `${preset.id}.${s.key}: ${text}`);
            }
        }
    }
});

test('first aid: no brand names, fake news, fake students or real-looking screenshots', () => {
    // What reaches the model: templates, slot defaults and options.
    const BRANDS = /epipen|auvi-q|zoll|philips|cardiac science|red cross|st\.? john|tiktok|instagram|youtube|\bcnn\b|\bcbc\b|\bctv\b/i;
    for (const preset of firstAidPresets) {
        const texts = [preset.template, ...preset.slots.flatMap((s) => [s.default, ...(s.options || [])]).filter(Boolean)];
        for (const text of texts) assert.ok(!BRANDS.test(text), `${preset.id}: ${text.match(BRANDS)?.[0]}`);
    }
    const talking = firstAidPresets.find((p) => p.id === 'first-aid-talking-object');
    assert.ok(slot(talking, 'object').options.every((o) => /unbranded/.test(o)));
    assert.ok(slot(talking, 'tone').options.some((o) => /^tough-love callout/.test(o)));
    const news = firstAidPresets.find((p) => p.id === 'first-aid-news-desk');
    assert.match(news.template, /plainly a classroom parody rather than a real broadcast/);
    assert.match(news.template, /no network or channel branding/);
    const selfie = firstAidPresets.find((p) => p.id === 'first-aid-question-selfie');
    assert.match(selfie.template, /never as a student or customer/);
    for (const key of ['question', 'question_source']) assert.deepEqual([slot(selfie, key).required, slot(selfie, key).finishing], [true, true], key);
    assert.ok(selfie.firstAid.finishing.some((n) => /plain text card/.test(n)));
    const podcast = firstAidPresets.find((p) => p.id === 'first-aid-podcast-clip');
    assert.match(podcast.template, /The host is the only person in frame/);
    const takes = firstAidPresets.find((p) => p.id === 'first-aid-three-takes');
    assert.match(takes.template, /training manikin .*never on a person/);
    for (const key of ['beginner_take', 'intermediate_take']) assert.equal(slot(takes, key).required, true, key);
});

test('first aid: duration options are model durations with a word-count target', () => {
    for (const preset of firstAidPresets) {
        const d = slot(preset, 'duration');
        const allowed = gatewayModels[preset.model].inputs.duration.enum;
        for (const option of d.options) {
            const seconds = d.map[option];
            assert.ok(allowed.includes(seconds), `${preset.id}: ${seconds}s`);
            assert.ok(option.includes(`about ${wordTarget(seconds)} spoken words`), option);
        }
        assert.equal(d.map[d.default], 15);
        if (preset.kind === 'reference') assert.ok(Object.values(d.map).every((s) => s <= 15));
        assert.equal(buildPresetParams(preset, { slots: filled(preset), media: mediaFor(preset) }).duration, 15);
    }
    assert.equal(wordTarget(15), 27); // house budget 25-28 words per 15 s
    assert.equal(durationSlot([10, 15], 99).default, '15 s (about 27 spoken words)');
});

test('first aid: checklist flags missing inputs, placeholder text and an over-long script', () => {
    const preset = firstAidPresets.find((p) => p.id === 'first-aid-chalkboard');
    const empty = firstAidChecklist(preset, {});
    assert.equal(empty.ready, false);
    assert.match(empty.problems[0], /^Fill in: Topic \/ skill/);
    assert.equal(empty.publish.clinicianReview, 'needs clinician review before publish');
    assert.equal(empty.publish.autoPublish, false);
    assert.equal(empty.publish.aiLabel, 'AI-generated');
    assert.equal(empty.publish.disclosure, DISCLOSURE_PLAN);
    assert.equal(empty.publish.cta, DEFAULT_CTA);

    const ok = firstAidChecklist(preset, filled(preset));
    assert.deepEqual(ok.problems, []);
    assert.equal(ok.ready, true);
    assert.equal(ok.wordTarget, 27);

    const long = firstAidChecklist(preset, filled(preset, { protocol_points: Array(40).fill('word').join(' ') }));
    assert.match(long.problems.join(' '), /40 words; the 15 s target is about 27/);
    const longer = firstAidChecklist(preset, filled(preset, { protocol_points: Array(40).fill('word').join(' '), duration: slot(preset, 'duration').options.at(-1) }));
    assert.equal(longer.ready, true); // 30 s allows about 54 words

    const placeholder = firstAidChecklist(preset, filled(preset, { topic: '[placeholder] the skill' }));
    assert.match(placeholder.problems.join(' '), /Replace the placeholder text in: Topic/);

    const notes = firstAidPresets.find((p) => p.id === 'first-aid-notes-list');
    assert.equal(firstAidChecklist(notes, filled(notes, { must_get_right: 'list text' })).publish.onScreenList, 'list text');
    assert.equal(firstAidChecklist(presets.find((p) => p.id === 'ugc-testimonial'), {}), null);
});

test('first aid: the helper refuses a format whose spoken line is not the protocol points', () => {
    const base = { id: 'x', name: 'X', kind: 't2v', description: 'd', mustGetRight: { label: 'Must get right', placeholder: '[placeholder]' } };
    assert.throws(() => firstAidFormat({ ...base, body: 'About {{topic}}: {{must_get_right}}' }), /protocol_points/);
    assert.throws(() => firstAidFormat({ ...base, body: 'About {{topic}} says { {{protocol_points}} } {{must_get_right}}' }), /quoted spoken line/);
    assert.throws(() => firstAidFormat({ ...base, body: 'About {{topic}} says "{{protocol_points}}"' }), /must_get_right/);
    assert.throws(() => firstAidFormat({ ...base, kind: 'i2v', body: 'x' }), /kind/);
});

// ── Remix: recreate (keep the structure) vs use the format (keep the idea) ──

test('remix: modes are offered where they make sense', () => {
    assert.deepEqual(Object.keys(REMIX_MODES), ['recreate', 'format']);
    const modes = Object.fromEntries(firstAidPresets.map((p) => [p.id, remixModesOf(p)]));
    for (const id of IDS) assert.ok(modes[id].includes('format'), id);
    // Recreate copies the source's motion, so not where the motion is the technique.
    for (const id of ['first-aid-chalkboard', 'first-aid-anatomy', 'first-aid-three-takes', 'first-aid-stop-motion']) {
        assert.ok(!modes[id].includes('recreate'), id);
    }
    for (const id of ['first-aid-whiteboard-presenter', 'first-aid-talking-object', 'first-aid-news-desk', 'first-aid-question-selfie', 'first-aid-notes-list', 'first-aid-podcast-clip']) {
        assert.ok(modes[id].includes('recreate'), id);
    }
    const preset = firstAidPresets[0];
    assert.equal(remixPreset(preset, ''), preset);
    assert.throws(() => remixPreset(preset, 'recreate'), /does not offer the recreate remix/);
    assert.throws(() => remixPreset(presets.find((p) => p.id === 'ugc-testimonial'), 'format'), /does not offer/);
    assert.match(validatePreset({ ...preset, remix: ['copy'] }), /unknown remix mode copy/);
});

test('remix: every remix variant is a valid preset that keeps the labels and the review flag', () => {
    for (const preset of firstAidPresets) {
        for (const mode of remixModesOf(preset)) {
            const r = remixPreset(preset, mode);
            const where = `${preset.id} (${mode})`;
            assert.equal(validatePreset(r), null, where);
            assert.equal(r.remixMode, mode);
            assert.equal(r.firstAid, preset.firstAid, `${where}: labels and review flag carried`);
            const model = gatewayModels[r.model];
            for (const [key, value] of Object.entries(r.settings)) {
                if (model.inputs[key]?.enum) assert.ok(model.inputs[key].enum.includes(value), `${where}: ${key}`);
            }
            for (const option of slot(r, 'duration').options) {
                assert.ok(model.inputs.duration.enum.includes(slot(r, 'duration').map[option]), `${where}: ${option}`);
            }
            const { prompt } = buildPresetParams(r, { slots: filled(r, { source_idea: 'idea-marker' }), media: mediaFor(r) });
            assert.deepEqual(quotedLines(prompt), [SAMPLE_LINES], `${where}: only the spoken lines are quoted`);
        }
    }
});

test('remix recreate: the source video goes to Seedance 2.5 Reference, capped at 15 s, people replaced', () => {
    const talking = firstAidPresets.find((p) => p.id === 'first-aid-talking-object'); // t2v, no presenter
    const r = remixPreset(talking, 'recreate');
    assert.equal(r.kind, 'reference');
    assert.equal(r.model, RECREATE_MODEL);
    assert.deepEqual(r.media.map((m) => [m.key, m.accept, m.maps, m.required]), [['source', 'video', 'video_files', true]]);
    assert.match(r.media[0].label, /rights to remix/);
    assert.deepEqual(Object.values(slot(r, 'duration').map), [10, 15]);
    assert.ok(Object.values(slot(r, 'duration').map).every((s) => RECREATE_DURATIONS.includes(s)));
    assert.match(r.template, /^REMIX: RECREATE\n@Video1 is the source video\. Keep only its structure/);
    assert.match(r.template, /Replace every person with our cast and every spoken line with ours/);
    assert.throws(() => buildPresetParams(r, { slots: filled(r) }), /Missing Source video/);
    const params = buildPresetParams(r, { slots: filled(r), media: { source: 'https://x/src.mp4' } });
    assert.deepEqual(params.video_files, ['https://x/src.mp4']);
    assert.equal(params.duration, 15);
    assert.equal(talking.kind, 't2v'); // the original is untouched

    const selfie = remixPreset(firstAidPresets.find((p) => p.id === 'first-aid-question-selfie'), 'recreate');
    assert.deepEqual(selfie.media.map((m) => m.key), ['presenter', 'source']);
    assert.match(selfie.template, /our cast from the image references/);
    const sp = buildPresetParams(selfie, { slots: filled(selfie), media: mediaFor(selfie) });
    assert.deepEqual(sp.images_list, ['https://x/p.png']);
    assert.deepEqual(sp.video_files, ['https://x/src.mp4']);
});

test('remix format: keeps only the idea, sends no source footage, keeps the model and durations', () => {
    const notes = firstAidPresets.find((p) => p.id === 'first-aid-notes-list');
    const r = remixPreset(notes, 'format');
    assert.equal(r.model, notes.model);
    assert.deepEqual(r.media, notes.media);
    assert.equal(slot(r, 'source_idea').required, true);
    assert.deepEqual(slot(r, 'duration'), slot(notes, 'duration'));
    assert.throws(() => buildPresetParams(r, { slots: filled(notes) }), /Fill in The source's idea/);
    const { prompt, video_files: videoFiles } = buildPresetParams(r, { slots: filled(r, { source_idea: 'One object lectures a bystander.' }) });
    assert.equal(videoFiles, undefined);
    assert.match(prompt, /^REMIX: USE THE FORMAT\nBorrow only this idea from a source video: One object lectures a bystander\. Everything else is new/);
});

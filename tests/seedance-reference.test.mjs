// Seedance 2.5 Reference (T2 of intake batch 14): audio references, 480p
// drafts, 4-30 s and 'auto' durations, and the model in Video Studio's picker.
// Request builders only; nothing is sent.
import test from 'node:test';
import assert from 'node:assert/strict';

import { getGatewayModel, toFalInput } from '../lib/falGateway.js';
import { toArkTask } from '../lib/byteplus/seedance.js';
import { SEEDANCE_25_MODEL } from '../lib/byteplus/client.js';
import { estimateCost, estimateBytePlusSeedance } from '../packages/studio/src/pricing.js';
import {
    referenceModels,
    videoStudioT2vModels,
    getDurationsForModel,
    getResolutionsForVideoModel,
    getVideoModelById,
    isReferenceVideoModel,
} from '../packages/studio/src/models.js';
import { presets } from '../packages/studio/src/presets/presets.js';
import { tableToRuns } from '../packages/studio/src/batch/rows.js';
import { snapDuration } from '../packages/studio/src/storyboard/client.js';
import { validatePreset, buildPresetParams } from '../packages/studio/src/presets/runPreset.js';

const ref = () => getGatewayModel('seedance-2.5-reference');

test('reference model: 4-30 s plus auto, 480p, draft, audio_urls', () => {
    const m = ref();
    const durations = m.inputs.duration.enum;
    assert.equal(durations[0], 'auto');
    assert.deepEqual(durations.slice(1), Array.from({ length: 27 }, (_, i) => i + 4));
    assert.equal(m.inputs.duration.default, 5, 'a number stays the default so old presets price the same');
    assert.deepEqual(m.inputs.resolution.enum.sort(), ['1080p', '480p', '720p']);
    assert.equal(m.inputs.draft.type, 'boolean');
    for (const f of ['image_urls', 'video_urls', 'audio_urls', 'draft']) assert.ok(m.fal.fields.includes(f), f);
});

test('reference model is in Video Studio\'s text-to-video picker, not only Marketing Studio', () => {
    assert.ok(videoStudioT2vModels.some((m) => m.id === 'seedance-2.5-reference'));
    assert.equal(getVideoModelById('seedance-2.5-reference'), referenceModels[0]);
    assert.ok(isReferenceVideoModel('seedance-2.5-reference'));
    assert.ok(!isReferenceVideoModel('seedance-2.5'));
    assert.ok(getDurationsForModel('seedance-2.5-reference').includes('auto'));
    assert.ok(getResolutionsForVideoModel('seedance-2.5-reference').includes('480p'));
});

test('fal input: audio refs, draft and auto duration reach fal', () => {
    const input = toFalInput(ref(), {
        prompt: 'p', duration: 'auto', resolution: '720p', draft: true,
        images_list: ['https://v3.fal.media/face.png'], video_files: ['https://v3.fal.media/voice.mp4'], audio_files: ['https://v3.fal.media/room.wav'],
    });
    assert.equal(input.duration, 'auto');
    assert.equal(input.draft, true);
    assert.deepEqual(input.image_urls, ['https://v3.fal.media/face.png']);
    assert.deepEqual(input.video_urls, ['https://v3.fal.media/voice.mp4']);
    assert.deepEqual(input.audio_urls, ['https://v3.fal.media/room.wav']);
    assert.deepEqual(toFalInput(ref(), { prompt: 'p', audios_list: ['https://a/x.mp3'] }).audio_urls, ['https://a/x.mp3']);
    assert.equal(toFalInput(ref(), { prompt: 'p', duration: 12 }).duration, '12');
});

test('BytePlus: auto is -1, a draft renders at 480p, audio is a reference_audio item', () => {
    const task = toArkTask('seedance-2.5-reference', {
        prompt: 'p', duration: 'auto', resolution: '1080p', draft: true, audio_files: ['https://a/room.wav'],
    }, { model: SEEDANCE_25_MODEL });
    assert.equal(task.duration, -1);
    assert.equal(task.resolution, '480p');
    assert.ok(task.content.some((c) => c.role === 'reference_audio' && c.audio_url.url === 'https://a/room.wav'));
    assert.equal(toArkTask('seedance-2.5-reference', { prompt: 'p', resolution: '1080p' }, { model: SEEDANCE_25_MODEL }).resolution, '1080p');
});

test('pricing: auto assumes 30 s on fal, a draft prices at 480p on both backends', () => {
    const auto = estimateCost('seedance-2.5-reference', { duration: 'auto', resolution: '720p' });
    assert.equal(auto.usd, Math.round(30 * 0.473 * 10000) / 10000);
    assert.match(auto.basis, /auto/);
    const five = estimateCost('seedance-2.5-reference', { duration: 5, resolution: '720p' });
    assert.ok(auto.usd > five.usd);
    const draft = estimateCost('seedance-2.5-reference', { duration: 10, resolution: '1080p', draft: true });
    const p480 = estimateCost('seedance-2.5-reference', { duration: 10, resolution: '480p' });
    assert.equal(draft.usd, p480.usd);
    assert.match(draft.basis, /draft/);
    const bpDraft = estimateBytePlusSeedance('seedance-2.5-reference', { duration: 10, resolution: '1080p', draft: true });
    const bp480 = estimateBytePlusSeedance('seedance-2.5-reference', { duration: 10, resolution: '480p' });
    assert.equal(bpDraft.usd, bp480.usd);
});

test('batch: a duration column may say auto; storyboard snapping ignores it', () => {
    const ugc = presets.find((p) => p.id === 'ugc-testimonial');
    const columns = ['id', 'line', 'product', 'avatar', 'duration'];
    const { runs } = tableToRuns(ugc, columns, [
        { id: 'a', line: 'x', product: 'https://x/p.png', avatar: 'https://x/a.png', duration: 'auto' },
        { id: 'b', line: 'x', product: 'https://x/p.png', avatar: 'https://x/a.png', duration: '22' },
    ]);
    assert.deepEqual(runs[0].errors, []);
    assert.equal(runs[0].params.duration, 'auto');
    assert.equal(runs[1].params.duration, 22);
    assert.equal(snapDuration(9, ['auto', 4, 5, 10]), 10);
    assert.equal(snapDuration(undefined, ['auto', 5, 8]), 5);
});

test('presets may feed reference audio (audio_files)', () => {
    const preset = {
        id: 'x', name: 'x', kind: 'reference', model: 'seedance-2.5-reference', template: 'p',
        media: [{ key: 'room', label: 'Room tone', accept: 'audio', maps: 'audio_files' }],
    };
    assert.equal(validatePreset(preset), null);
    assert.deepEqual(buildPresetParams(preset, { media: { room: 'https://a/room.wav' } }).audio_files, ['https://a/room.wav']);
});

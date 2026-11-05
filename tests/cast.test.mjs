// Cast with voices (T1 of intake batch 14): a saved character = trusted face +
// voice reference (black-screen mp4) + name + one-line description. These test
// the request builders only; nothing is generated.
import test from 'node:test';
import assert from 'node:assert/strict';

import { castFromLibrary, refUrls } from '../packages/studio/src/cast/mentions.js';
import { castReference, tagVoiceLines, voiceTag } from '../packages/studio/src/cast/reference.js';
import { TRUST, VOICE_BED, trustState, trustOf, trustNote, voiceBedPlan } from '../packages/studio/src/cast/voice.js';
import { toFalInput, getGatewayModel } from '../lib/falGateway.js';
import { voiceRefArgs } from '../lib/media/tools.js';
import { ffmpeg, probe, makeTempDir, cleanup } from '../lib/media/ffmpeg.js';
import { execFileSync } from 'node:child_process';
import path from 'node:path';

const hasFfmpeg = (() => {
    try {
        execFileSync('ffmpeg', ['-hide_banner', '-version'], { stdio: 'ignore' });
        return true;
    } catch {
        return false;
    }
})();

const NOW = Date.parse('2026-11-04T12:00:00Z');
const H = 60 * 60 * 1000;

const img = (id, title, extra = {}) => ({
    id, kind: 'image', title, tags: ['cast'], backend: 'fal',
    url: `https://v3.fal.media/${id}.png`, remoteUrl: `https://v3.fal.media/${id}.png`, localUrl: `/api/media/${id}.png`,
    createdAt: NOW - H, finishedAt: NOW - H, ...extra,
});
const voice = (id, title, seconds = 12) => ({
    id, kind: 'video', title, tags: ['cast'], backend: 'fal', params: { voice_seconds: seconds },
    url: `https://v3.fal.media/${id}.mp4`, remoteUrl: `https://v3.fal.media/${id}.mp4`, localUrl: `/api/media/${id}.mp4`,
    createdAt: NOW, finishedAt: NOW,
});

const library = [
    img('m1', 'Mara', { notes: 'a paramedic in her forties, short grey hair' }),
    voice('mv', 'Mara', 12),
    img('t1', 'Theo', { notes: 'a teenage cashier' }),
    voice('tv', 'Theo', 10),
    img('p1', 'Kit', { tags: ['cast', 'cast:product'] }),
    { ...voice('pv', 'Kit'), tags: ['cast', 'cast:product'] },
    { ...voice('xv', 'Nobody'), tags: [] },
];

test('castFromLibrary: a cast video with the same title is the character\'s voice', () => {
    const members = castFromLibrary(library, { now: NOW });
    const mara = members.find((m) => m.name === 'Mara');
    assert.equal(mara.voice.url, 'https://v3.fal.media/mv.mp4');
    assert.equal(mara.voice.seconds, 12);
    assert.equal(mara.refs.length, 1);
    assert.equal(members.find((m) => m.name === 'Kit').voice, null, 'products have no voice');
    assert.ok(!members.some((m) => m.name === 'Nobody'), 'untagged videos are not cast');
});

test('trusted faces: BytePlus originals keep their link and age; stale ones are flagged', () => {
    const fresh = img('b1', 'Ana', { backend: 'byteplus', remoteUrl: 'https://ark.volces.com/b1.png', finishedAt: NOW - 3 * H });
    const old = img('b2', 'Ana', { backend: 'byteplus', remoteUrl: 'https://ark.volces.com/b2.png', finishedAt: NOW - 30 * H });
    const ancient = img('b3', 'Ana', { backend: 'byteplus', remoteUrl: 'https://ark.volces.com/b3.png', finishedAt: NOW - 31 * 24 * H });
    assert.equal(trustState(NOW - 3 * H, NOW), 'fresh');
    assert.equal(trustState(NOW - TRUST.linkMs, NOW), 'link-expired');
    assert.equal(trustState(NOW - TRUST.trustMs, NOW), 'trust-ended');
    assert.equal(trustOf(img('f', 'x'), NOW), null, 'fal outputs are not BytePlus-trusted');
    const [ana] = castFromLibrary([fresh, old, ancient], { now: NOW });
    assert.deepEqual(ana.refs.map((r) => r.trust.state), ['fresh', 'link-expired', 'trust-ended']);
    assert.equal(ana.refs[0].trust.original, 'https://ark.volces.com/b1.png');
    assert.equal(ana.refs[0].trust.ageMs, 3 * H);
    assert.match(trustNote(ana.refs[1].trust, NOW), /link has expired/);
    assert.match(trustNote(ana.refs[2].trust, NOW), /trust ended/);
});

test('refUrls sends a fresh BytePlus original only when the request may run on BytePlus', async () => {
    const [ana] = castFromLibrary([img('b1', 'Ana', { backend: 'byteplus', remoteUrl: 'https://ark.volces.com/b1.png', finishedAt: NOW - H })], { now: NOW });
    const upload = async (u) => `https://v3.fal.media/up${u}`;
    assert.deepEqual(await refUrls(ana.refs, upload, new Map(), { preferOriginal: true }), ['https://ark.volces.com/b1.png']);
    assert.deepEqual(await refUrls(ana.refs, upload), ['https://v3.fal.media/up/api/media/b1.png']);
});

test('tagVoiceLines: each line goes to the cast name last before it', () => {
    const speakers = [{ name: 'Mara', handle: '@Video1' }, { name: 'Theo', handle: null }, { name: 'Mara Lee', handle: '@Video2' }];
    const out = tagVoiceLines('@Mara kneels. Mara says: "Stay with me." Theo: "Is he okay?" She nods: {He will be.}', speakers);
    assert.equal(out, `@Mara kneels. Mara says: "Stay with me." ${voiceTag('@Video1')} Theo: "Is he okay?" She nods: {He will be.}`);
    assert.equal(tagVoiceLines(out, speakers), out, 'idempotent');
    assert.match(tagVoiceLines('Mara Lee: "Hi."', speakers), /"Hi\." \(ensure the voice matches @Video2\)/);
    assert.equal(tagVoiceLines('He says "Mara, wait."', speakers), 'He says "Mara, wait."', 'a name inside a line does not count');
    assert.equal(tagVoiceLines('"Hello" says Mara.', speakers), '"Hello" says Mara.', 'no name before the line: no tag');
    assert.equal(tagVoiceLines('They say: "Hello."', [{ name: 'Mara', handle: '@Video1' }]), 'They say: "Hello." (ensure the voice matches @Video1)', 'one cast member in the shot: unnamed lines are theirs');
});

test('castReference: pictures after the user\'s images, voices after the user\'s videos', () => {
    const members = castFromLibrary(library, { now: NOW });
    const plan = castReference('@Mara kneels by the man. Mara says: "Stay with me." @Theo: "Should I call 911?"', members, { images: 1, videos: [5], now: NOW });
    assert.equal(plan.mode, 'refs');
    assert.deepEqual(plan.imageRefs.map((r) => r.itemId), ['m1', 't1']);
    assert.deepEqual(plan.voiceRefs.map((v) => v.itemId), ['mv', 'tv']);
    assert.deepEqual(plan.voices.map((v) => v.handle), ['@Video2', '@Video3']);
    assert.match(plan.prompt, /Mara \(the person in @Image2: a paramedic in her forties, short grey hair\) kneels/);
    assert.match(plan.prompt, /"Stay with me\." \(ensure the voice matches @Video2\)/);
    assert.match(plan.prompt, /"Should I call 911\?" \(ensure the voice matches @Video3\)/);
    assert.match(plan.prompt, /Use the audio from @Video2 as the voice reference for Mara.*Treat @Video2 as a voice reference only/s);
    assert.match(plan.prompt, /Mara's face, hair, build and clothing 100% match the reference\./);
    assert.deepEqual(plan.warnings, []);
});

test('castReference: picked members join without a mention (Storyboard, Batch)', () => {
    const members = castFromLibrary(library, { now: NOW });
    const plan = castReference('Mara says exactly: "Push hard and fast."', members, { picked: ['Mara', 'Ghost'], now: NOW });
    assert.match(plan.prompt, /^Mara \(the person in @Image1: a paramedic.*\) is in the shot\./);
    assert.match(plan.prompt, /"Push hard and fast\." \(ensure the voice matches @Video1\)/);
    assert.deepEqual(plan.warnings, ['"Ghost" is not in the cast.']);
    assert.equal(castReference('no cast here', members).mode, 'none');
});

test('castReference: keeps reference videos within fal\'s 30.2 s', () => {
    const members = castFromLibrary([img('a', 'Ana'), voice('av', 'Ana', 15), img('b', 'Bo'), voice('bv', 'Bo', 15), img('c', 'Cy'), voice('cv', 'Cy', 15)], { now: NOW });
    const plan = castReference('@Ana, @Bo and @Cy talk.', members, { now: NOW });
    assert.equal(plan.voices.length, 2);
    assert.match(plan.warnings.join(' '), /Cy's voice \(15 s\) would take the reference videos over 30\.2 s/);
    const withUnknown = castReference('@Ana talks.', members, { videos: [null], now: NOW });
    assert.match(withUnknown.warnings.join(' '), /unknown length/);
});

test('castReference: a BytePlus face with an expired link and no Library copy warns', () => {
    const lost = img('b4', 'Ana', { backend: 'byteplus', remoteUrl: 'https://ark.volces.com/b4.png', localUrl: null, finishedAt: NOW - 30 * H });
    const members = castFromLibrary([lost], { now: NOW });
    assert.equal(members[0].refs.length, 0);
    assert.match(castReference('@Ana waves.', members, { now: NOW }).warnings.join(' '), /link has expired.*No Library copy either/);
});

test('castReference: stale trusted faces warn in the plan', () => {
    const members = castFromLibrary([img('b2', 'Ana', { backend: 'byteplus', remoteUrl: 'https://ark.volces.com/b2.png', finishedAt: NOW - 30 * H })], { now: NOW });
    assert.match(castReference('@Ana waves.', members, { now: NOW }).warnings.join(' '), /link has expired/);
});

test('the request reaches fal with faces in image_urls and voices in video_urls, never audio_urls', () => {
    const members = castFromLibrary(library, { now: NOW });
    const plan = castReference('@Mara: "Breathe."', members, { now: NOW });
    const input = toFalInput(getGatewayModel('seedance-2.5-reference'), {
        prompt: plan.prompt,
        images_list: plan.imageRefs.map((r) => r.url),
        video_files: plan.voiceRefs.map((v) => v.url),
    });
    assert.deepEqual(input.image_urls, ['https://v3.fal.media/m1.png']);
    assert.deepEqual(input.video_urls, ['https://v3.fal.media/mv.mp4']);
    assert.equal(input.audio_urls, undefined);
});

test('voice bed: black 854x480 at 24 fps over the clip, padded to 3 s and cut at 15 s', () => {
    assert.deepEqual(voiceBedPlan(12.4), { seconds: 12.4, padded: false, trimmed: false });
    assert.deepEqual(voiceBedPlan(2), { seconds: VOICE_BED.padToSeconds, padded: true, trimmed: false });
    assert.deepEqual(voiceBedPlan(40), { seconds: VOICE_BED.maxSeconds, padded: false, trimmed: true });
    assert.ok(voiceBedPlan(0.4).error);
    const args = voiceRefArgs('in.mp3', 'out.mp4', { seconds: 15 });
    const at = (flag, value) => args.findIndex((a, i) => a === flag && args[i + 1] === value) >= 0;
    assert.ok(at('-f', 'lavfi'));
    assert.ok(at('-i', 'color=c=black:s=854x480:r=24'));
    assert.ok(at('-af', 'apad=whole_dur=3'));
    assert.ok(at('-t', '15'));
    assert.ok(args.includes('-shortest'));
    assert.ok(at('-c:v', 'libx264') && at('-pix_fmt', 'yuv420p') && at('-c:a', 'aac') && at('-b:a', '192k'));
    assert.equal(args.at(-1), 'out.mp4');
});

test('voice bed: the command makes a black mp4 with the voice (local ffmpeg)', { skip: !hasFfmpeg && 'ffmpeg is not installed' }, async () => {
    const dir = await makeTempDir('cast-voice-test-');
    try {
        const short = path.join(dir, 'short.wav');
        const long = path.join(dir, 'long.wav');
        await ffmpeg(['-y', '-f', 'lavfi', '-i', 'sine=frequency=220:duration=2', short]);
        await ffmpeg(['-y', '-f', 'lavfi', '-i', 'sine=frequency=220:duration=20', long]);
        const a = path.join(dir, 'a.mp4');
        const b = path.join(dir, 'b.mp4');
        await ffmpeg(voiceRefArgs(short, a, voiceBedPlan(2)));
        await ffmpeg(voiceRefArgs(long, b, voiceBedPlan(20)));
        const pa = await probe(a);
        const pb = await probe(b);
        assert.ok(pa.hasVideo && pa.hasAudio);
        assert.equal(pa.width, 854);
        assert.equal(pa.height, 480);
        assert.ok(pa.duration >= 2.9 && pa.duration <= 3.2, `padded to 3 s, got ${pa.duration}`);
        assert.ok(pb.duration >= 14.9 && pb.duration <= 15.2, `cut at 15 s, got ${pb.duration}`);
    } finally {
        await cleanup(dir);
    }
});

// ── Storyboard and Batch ───────────────────────────────────────────────────

import { buildReferenceAnimateParams, storyboardCastMembers, mergeCast, isAnimateModel } from '../packages/studio/src/storyboard/client.js';
import { castRunPlan, presetPerson, rowCast, withCast } from '../packages/studio/src/batch/cast.js';
const firstAidPresenterIsPerson = () => presets.filter((p) => p.kind === 'reference' && p.id.startsWith('first-aid')).every((p) => p.media.some((m) => m.person));
import { tableToRuns } from '../packages/studio/src/batch/rows.js';
import { buildPresetParams } from '../packages/studio/src/presets/runPreset.js';
import { presets } from '../packages/studio/src/presets/presets.js';

test('storyboard: the frame is @Image1, panel characters bring faces and voices, lines are tagged', () => {
    const cast = mergeCast([], [
        { name: 'Mara', description: 'a paramedic', sheetUrl: 'https://v3.fal.media/mara.png', voiceUrl: 'https://v3.fal.media/mara-voice.mp4', voiceSeconds: 12 },
        { name: 'Theo', description: 'a cashier', sheetUrl: 'https://v3.fal.media/theo.png' },
    ], () => 'u');
    assert.equal(cast[0].voiceUrl, 'https://v3.fal.media/mara-voice.mp4', 'mergeCast keeps the Library voice');
    const panel = {
        id: 'P1', move: 'static', shot: 'medium', angle: 'eye level', action: 'Mara kneels by the man', duration_sec: 7,
        characters: [{ name: 'Mara' }, { name: 'Theo' }],
        dialogue: [{ speaker: 'Mara', line: 'Call 911 now.' }, { speaker: 'Theo', line: 'Okay!' }],
    };
    const { params, plan } = buildReferenceAnimateParams(panel, { aspect_ratio: '9:16' }, { cast, firstFrameUrl: 'https://v3.fal.media/frame.png', now: NOW });
    assert.equal(params.model, 'seedance-2.5-reference');
    assert.deepEqual(params.images_list, ['https://v3.fal.media/frame.png', 'https://v3.fal.media/mara.png', 'https://v3.fal.media/theo.png']);
    assert.deepEqual(params.video_files, ['https://v3.fal.media/mara-voice.mp4']);
    assert.equal(params.duration, 7);
    assert.equal(params.aspect_ratio, '9:16');
    assert.match(params.prompt, /^@Image1 is this shot's storyboard frame/);
    assert.match(params.prompt, /Mara \(the person in @Image2: a paramedic\) is in the shot\./);
    assert.match(params.prompt, /"Call 911 now\." \(ensure the voice matches @Video1\)/);
    assert.doesNotMatch(params.prompt, /"Okay!" \(ensure/, 'Theo has no voice');
    assert.deepEqual(plan.voices.map((v) => v.name), ['Mara']);
    assert.ok(isAnimateModel('seedance-2.5-reference') && isAnimateModel('seedance-2.0-fast-i2v') && !isAnimateModel('nope'));
    assert.equal(buildReferenceAnimateParams(panel, {}, { cast, firstFrameUrl: 'f', draft: true }).params.draft, true);
});

test('storyboard: a fresh BytePlus original is sent instead of the sheet copy; a stale one warns', () => {
    const fresh = storyboardCastMembers([{ uid: 'a', name: 'Ana', sheetUrl: 'https://v3.fal.media/copy.png', faceOriginal: { original: 'https://ark.volces.com/o.png', at: NOW - H } }], NOW);
    assert.equal(fresh[0].refs[0].url, 'https://ark.volces.com/o.png');
    const stale = storyboardCastMembers([{ uid: 'a', name: 'Ana', sheetUrl: 'https://v3.fal.media/copy.png', faceOriginal: { original: 'https://ark.volces.com/o.png', at: NOW - 40 * H } }], NOW);
    assert.equal(stale[0].refs[0].url, 'https://v3.fal.media/copy.png');
    assert.equal(stale[0].refs[0].trust.state, 'link-expired');
});

test('batch: on a preset with a person image the cast brings the voice, not a second face', () => {
    const ugc = presets.find((p) => p.id === 'ugc-testimonial');
    const { runs } = tableToRuns(ugc, ['id', 'line', 'product', 'avatar', 'cast'], [
        { id: 'a', line: 'Honestly? It works.', product: 'https://x/p.png', avatar: 'https://x/a.png', cast: 'Mara | Theo' },
        { id: 'b', line: 'x', product: 'https://x/p.png', avatar: 'https://x/a.png', cast: '' },
    ]);
    assert.deepEqual(runs[0].cast, ['Mara', 'Theo']);
    assert.deepEqual(rowCast(runs[1], ['Mara']), ['Mara'], 'rows without a cast use the default pick');
    assert.deepEqual(presetPerson(ugc, runs[0].media), { handle: '@Image2', label: 'Avatar' });
    const members = castFromLibrary(library, { now: NOW });
    const params = buildPresetParams(ugc, { slots: runs[0].slots, media: runs[0].media });
    const plan = castRunPlan(ugc, params, runs[0].cast, members, { media: runs[0].media, now: NOW });
    assert.deepEqual(plan.imageRefs, [], 'the avatar is the speaker: no cast faces');
    assert.match(plan.prompt, /Mara \(the person in @Image2: a paramedic/);
    assert.doesNotMatch(plan.prompt, /100% match the reference\.\n/, 'no second face lock');
    assert.deepEqual(plan.voices.map((v) => [v.name, v.handle]), [['Mara', '@Video1'], ['Theo', '@Video2']]);
    assert.match(plan.warnings.join(' '), /Mara's face comes from the preset's Avatar \(@Image2\)/);
    assert.match(plan.warnings.join(' '), /Theo: the preset has one person image/);
    assert.doesNotMatch(plan.prompt, /"Honestly\? It works\." \(ensure/, 'two speakers and no name before the line: no guess');
    const solo = castRunPlan(ugc, params, ['Mara'], members, { media: runs[0].media, now: NOW });
    assert.match(solo.prompt, /"Honestly\? It works\." \(ensure the voice matches @Video1\)/, 'one presenter: the template line is theirs');
    const out = withCast(params, solo, { voices: ['https://v3.fal.media/mv.mp4'] });
    assert.deepEqual(out.images_list, ['https://x/p.png', 'https://x/a.png']);
    assert.deepEqual(out.video_files, ['https://v3.fal.media/mv.mp4']);
    const t2v = presets.find((p) => p.kind === 't2v');
    assert.equal(castRunPlan(t2v, { prompt: 'x' }, ['Mara'], members), null, 'only reference presets take a cast');
});

test('batch: a reference preset without a person image gets the cast faces after its own', () => {
    const preset = {
        id: 'p', name: 'p', kind: 'reference', model: 'seedance-2.5-reference', template: 'In the shop, {{line}}',
        slots: [{ key: 'line', label: 'Line', type: 'text' }],
        media: [{ key: 'product', label: 'Product', accept: 'image', required: true, maps: 'images_list' }],
    };
    const members = castFromLibrary(library, { now: NOW });
    const media = { product: 'https://x/p.png' };
    const params = buildPresetParams(preset, { slots: { line: 'Mara says "Hi."' }, media });
    const plan = castRunPlan(preset, params, ['Mara'], members, { media, now: NOW });
    assert.deepEqual(plan.imageRefs.map((r) => r.itemId), ['m1']);
    assert.match(plan.prompt, /Mara \(the person in @Image2: a paramedic/);
    assert.match(plan.prompt, /"Hi\." \(ensure the voice matches @Video1\)/);
    assert.ok(firstAidPresenterIsPerson(), 'the first-aid presenter is marked as the on-screen person');
});

// ── Voice beds by register (one emotional register per bed) ────────────────

import { registerFromTags, withRegisterTag } from '../packages/studio/src/cast/voice.js';
import { voiceRegisters } from '../packages/studio/src/cast/reference.js';

test('registers: a character may have a default, a calm and an urgent bed; the shot picks one', () => {
    assert.equal(registerFromTags(['cast', 'voice:urgent']), 'urgent');
    assert.equal(registerFromTags(['cast']), null);
    assert.deepEqual(withRegisterTag(['cast', 'voice:calm'], 'urgent'), ['cast', 'voice:urgent']);
    assert.deepEqual(withRegisterTag(['cast', 'voice:calm'], null), ['cast']);
    const items = [
        img('m1', 'Mara'),
        voice('mv', 'Mara', 12),
        { ...voice('mu', 'Mara', 13), tags: ['cast', 'voice:urgent'] },
        { ...voice('mu2', 'Mara', 9), tags: ['cast', 'voice:urgent'] },
        img('t1', 'Theo'), voice('tv', 'Theo', 10),
    ];
    const members = castFromLibrary(items, { now: NOW });
    const mara = members.find((m) => m.name === 'Mara');
    assert.deepEqual(mara.voices.map((v) => [v.itemId, v.register]), [['mv', null], ['mu', 'urgent']], 'one bed per register, first wins');
    assert.deepEqual(voiceRegisters(members), ['urgent']);
    const calmShot = castReference('@Mara: "Breathe."', members, { now: NOW });
    assert.equal(calmShot.voiceRefs[0].itemId, 'mv');
    const urgent = castReference('@Mara: "Call 911!" @Theo: "On it."', members, { register: 'urgent', now: NOW });
    assert.deepEqual(urgent.voiceRefs.map((v) => v.itemId), ['mu', 'tv']);
    assert.deepEqual(urgent.voices.map((v) => v.register), ['urgent', null]);
    assert.match(urgent.warnings.join(' '), /Theo has no "urgent" voice bed; sending their default one/);
    assert.equal(urgent.voiceRefs.every((v) => /\.mp4$/.test(v.url)), true, 'beds are videos, never audio');
});

test('registers: Storyboard beds and the Batch voice_register column', () => {
    const cast = mergeCast([], [{ name: 'Mara', sheetUrl: 'https://v3.fal.media/m.png', voiceBeds: [
        { register: null, url: 'https://v3.fal.media/calm.mp4', seconds: 12 },
        { register: 'urgent', url: 'https://v3.fal.media/urgent.mp4', seconds: 13 },
    ] }], () => 'u');
    const panel = { id: 'P1', move: 'static', shot: 'medium', angle: 'eye level', action: 'x', duration_sec: 8, characters: [{ name: 'Mara' }], dialogue: [{ speaker: 'Mara', line: 'Push!' }] };
    const calm = buildReferenceAnimateParams(panel, {}, { cast, firstFrameUrl: 'https://v3.fal.media/f.png' });
    const urgent = buildReferenceAnimateParams(panel, {}, { cast, firstFrameUrl: 'https://v3.fal.media/f.png', register: 'urgent' });
    assert.deepEqual(calm.params.video_files, ['https://v3.fal.media/calm.mp4']);
    assert.deepEqual(urgent.params.video_files, ['https://v3.fal.media/urgent.mp4']);
    const ugc = presets.find((p) => p.id === 'ugc-testimonial');
    const { runs } = tableToRuns(ugc, ['id', 'line', 'product', 'avatar', 'cast', 'voice_register'], [
        { id: 'a', line: 'x', product: 'https://x/p.png', avatar: 'https://x/a.png', cast: 'Mara', voice_register: 'Urgent' },
    ]);
    assert.equal(runs[0].voiceRegister, 'urgent');
    assert.deepEqual(runs[0].errors, []);
});

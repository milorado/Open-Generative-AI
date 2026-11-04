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

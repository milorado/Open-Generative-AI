// UGC Ads: the brief, the honesty check, clip planning and cost, the Assemble
// request, the script writer's request/reply handling, and Assemble's speech
// captions and badge (one real render with the local ffmpeg; no paid calls).
import test from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { copyFile, mkdir, mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';

import {
    normalizeBrief, briefErrors, honestyIssues, normalizeScript, scriptIssues, isBlocked, bodyText,
    plannedClips, clipKey, clipsCost, assembleRequest, aRollParams, adSeconds, targetWords, wordCount,
    DEFAULT_VOICE, CTA_CARD_SECONDS, UGC_LIMITS,
} from '../packages/studio/src/ugc.js';
import { HEYGEN_VOICES } from '../packages/studio/src/models.js';
import {
    SCRIPTS_JSON_SCHEMA, UGC_SYSTEM, UgcError, validateScriptsInput, buildScriptsUserMessage,
    buildScriptsRequest, buildRepairRequest, parseScriptsReply, keepHonest,
} from '../lib/ugc/writer.js';
import { normalizeSpec, buildAssembleAss, speechCaptionsAss, burnArgs, assembleVideo } from '../lib/media/assemble.js';

const brief = normalizeBrief({
    productName: 'PanPal',
    whatItDoes: 'A silicone lid that fits any pan from 20 to 30 cm and stops splatter.',
    claims: 'Fits pans from 20 to 30 cm\nDishwasher safe',
    offer: '15% off this week',
});
const reply = (obj, stop = 'end_turn') => ({ stop_reason: stop, content: [{ type: 'text', text: JSON.stringify(obj) }] });
const goodScript = {
    angle: 'The old way vs this',
    hooks: ['Still scrubbing grease off your stove?', 'Your stove deserves better.', 'Stop wiping splatter every night.'],
    beats: [
        { beat: 'problem', text: 'Frying anything means a greasy stovetop afterwards.' },
        { beat: 'demo', text: 'PanPal sits on any pan from 20 to 30 cm and keeps the splatter in.' },
        { beat: 'proof', text: 'And when you are done, it goes straight in the dishwasher.' },
        { beat: 'cta', text: 'Get 15% off this week. Link below.' },
    ],
    cta_card: { text: 'PanPal', subtext: '15% off this week' },
};

test('brief: trimmed, clamped, lines split; product and description required', () => {
    const b = normalizeBrief({ productName: '  X ', claims: 'a\n\n b \n', scripts: 9, hooks: 0, length: 17, tone: 'nope' });
    assert.equal(b.productName, 'X');
    assert.deepEqual(b.claims, ['a', 'b']);
    assert.equal(b.scripts, UGC_LIMITS.scripts.max);
    assert.equal(b.hooks, UGC_LIMITS.hooks.min);
    assert.equal(b.length, 20, 'unknown lengths fall back to 20 s');
    assert.equal(b.tone, 'friendly');
    assert.equal(briefErrors(b).length, 1, 'the description is too short');
    assert.deepEqual(briefErrors(brief), []);
});

test('honesty: the AI creator never claims to have used the product', () => {
    for (const line of ["I've been using PanPal for weeks", 'I tried it and wow', 'I bought three', 'This changed my life', 'Honestly my results speak']) {
        const issues = honestyIssues(line, brief);
        assert.ok(isBlocked(issues), `blocked: ${line}`);
        assert.ok(issues.some((i) => i.code === 'FAKE_TESTIMONIAL'), line);
    }
    for (const line of ["I'll show you how it works", 'Watch what happens when I pour oil in', 'If you hate splatter, look at this']) {
        assert.deepEqual(honestyIssues(line, brief), [], `fine: ${line}`);
    }
});

test('honesty: social proof needs real reviews; numbers and strong claims are checked against the brief', () => {
    assert.ok(isBlocked(honestyIssues('Customers love it', brief)));
    assert.ok(isBlocked(honestyIssues('Over 10,000 happy customers', brief)));
    const withReviews = { ...brief, reviews: ['No more greasy stove, love it - Sam'] };
    const proof = honestyIssues('Customers say it works', withReviews);
    assert.ok(proof.length && !isBlocked(proof), 'with reviews it is a warning to check');
    assert.deepEqual(honestyIssues('Fits pans from 20 to 30 cm', brief), [], 'numbers from the claims are fine');
    assert.deepEqual(honestyIssues('Get 15% off', brief), [], 'the offer counts');
    assert.ok(honestyIssues('Cuts cleanup by 80%', brief).some((i) => i.code === 'NUMBER'));
    assert.ok(honestyIssues('Clinically proven to work', brief).some((i) => i.code === 'STRONG_CLAIM'));
    assert.ok(isBlocked(honestyIssues('Try [PRODUCT NAME] today', brief)), 'placeholders would be spoken');
});

test('scripts: normalized, body joined, issues located, seconds estimated', () => {
    const s = normalizeScript({ ...goodScript, hooks: [...goodScript.hooks, 'extra', 'more'] }, brief);
    assert.equal(s.hooks.length, brief.hooks, 'hooks capped at the brief');
    assert.match(s.id, /^s/);
    assert.equal(s.cta.text, 'PanPal');
    assert.equal(bodyText(s), goodScript.beats.map((b) => b.text).join(' '));
    assert.equal(bodyText({ beats: [{ text: ' a ' }, { text: '  ' }, { text: 'b' }] }), 'a b', 'trimmed, empty beats skipped');
    assert.deepEqual(scriptIssues(s, brief), []);
    const bad = { ...s, hooks: ['I tried it', ''], beats: [] };
    const issues = scriptIssues(bad, brief);
    assert.ok(issues.some((i) => i.where === 'Hook 1' && i.code === 'FAKE_TESTIMONIAL'));
    assert.ok(issues.some((i) => i.code === 'EMPTY_HOOK' && i.level === 'warn'));
    assert.ok(issues.some((i) => i.code === 'NO_BODY'));
    const seconds = adSeconds(s, 0);
    assert.ok(seconds > CTA_CARD_SECONDS && seconds < 25, `${seconds}`);
    assert.equal(targetWords(20), 45);
});

test('clips: one body per script, one clip per chosen hook, shared and stable keys', () => {
    const creator = { imageUrl: 'https://x/face.png', voice: DEFAULT_VOICE, style: 'expressive' };
    const a = normalizeScript(goodScript, brief);
    const b = normalizeScript({ ...goodScript, angle: 'B', hooks: [goodScript.hooks[0]] }, brief);
    const { clips, variants } = plannedClips([a, b], { [a.id]: [0, 2], [b.id]: [0] }, creator);
    assert.equal(variants.length, 3);
    assert.equal(clips.length, 3, 'same hook text and same body are made once: 2 hooks + 1 body');
    assert.equal(clipKey(' x'.trim(), creator), clipKey('x', creator));
    assert.notEqual(clipKey('x', creator), clipKey('x', { ...creator, voice: 'Ivy' }), 'another voice is another clip');
    assert.equal(plannedClips([a], { [a.id]: [] }, creator).variants.length, 0);
    assert.equal(plannedClips([{ ...a, hooks: ['  '] }], { [a.id]: [0] }, creator).variants.length, 0, 'empty hooks are skipped');
    const usd = clipsCost(clips, creator);
    assert.ok(usd > 1 && usd < 5, `HeyGen at $0.10/s for ~20 s of speech: ${usd}`);
    const params = aRollParams('Hello', creator);
    assert.deepEqual([params.model, params.aspect_ratio, params.voice], ['heygen-avatar-iv', '9:16', DEFAULT_VOICE]);
    assert.ok(HEYGEN_VOICES.includes(DEFAULT_VOICE));
});

test('assemble request: hook, body, end card, speech captions, label, quiet music', () => {
    const req = assembleRequest({ hookUrl: 'https://x/h.mp4', bodyUrl: 'https://x/b.mp4', cta: { text: 'PanPal', subtext: 'Shop now' }, music: { url: '/api/media/2026-10/m.mp3', itemId: 'm1' } });
    assert.deepEqual(req.segments.map((s) => s.type), ['clip', 'clip', 'title']);
    assert.equal(req.captions, 'speech');
    assert.equal(req.badge, 'AI-generated');
    assert.equal(req.size, '9:16');
    assert.equal(req.music.duck, true);
    const spec = normalizeSpec(req);
    assert.equal(spec.captions, 'speech');
    assert.equal(spec.badge, 'AI-generated');
    assert.equal(spec.segments[2].seconds, CTA_CARD_SECONDS);
    assert.equal(assembleRequest({ hookUrl: 'https://x/h.mp4', bodyUrl: 'https://x/b.mp4', aiLabel: false }).badge, undefined);
    assert.equal(normalizeSpec({ segments: [{ type: 'clip', url: 'https://x/a.mp4' }], captions: true }).captions, true, 'typed captions unchanged');
});

test('writer: input checked, message carries the brief and the word budget', () => {
    assert.match(validateScriptsInput({ brief: { productName: 'X' } }).error, /what the product does/i);
    const { brief: b } = validateScriptsInput({ brief: { ...brief, claims: brief.claims.join('\n'), scripts: 2, hooks: 3 } });
    const msg = buildScriptsUserMessage(b);
    assert.match(msg, /Write 2 scripts, each with exactly 3 hooks/);
    assert.match(msg, /about 45 spoken words/);
    assert.match(msg, /- Dishwasher safe/);
    assert.match(msg, /Real customer reviews \(may be quoted\):\n\(none\)/);
    assert.match(UGC_SYSTEM, /never bought, used, tried or tested/);
    const req = buildScriptsRequest(b);
    assert.equal(req.body.output_config.format.schema, SCRIPTS_JSON_SCHEMA);
    assert.equal(req.body.stream, true);
    const strict = (node) => {
        if (node.type === 'object') {
            assert.equal(node.additionalProperties, false);
            assert.deepEqual([...node.required].sort(), Object.keys(node.properties).sort());
            Object.values(node.properties).forEach(strict);
        }
        if (node.type === 'array') strict(node.items);
    };
    strict(SCRIPTS_JSON_SCHEMA);
    const repair = buildRepairRequest(b, '{}', ['script 1, Hook 1: bad']);
    assert.equal(repair.body.messages.length, 3);
    assert.match(repair.body.messages[2].content, /script 1, Hook 1: bad/);
});

test('writer: replies parsed; dishonest scripts sent for repair, then dropped', () => {
    const b = { ...brief, scripts: 2, hooks: 3 };
    const ok = parseScriptsReply(reply({ scripts: [goodScript, { ...goodScript, angle: 'Demo first' }], notes: '' }), b);
    assert.deepEqual(ok.errors, []);
    assert.equal(ok.scripts.length, 2);
    const liar = { ...goodScript, angle: 'Liar', hooks: ["I've been using PanPal for a month", ...goodScript.hooks.slice(1)] };
    const bad = parseScriptsReply(reply({ scripts: [goodScript, liar], notes: 'x' }), b);
    assert.equal(bad.errors.length, 1);
    assert.match(bad.errors[0], /script 2, Hook 1/);
    const kept = keepHonest(bad.scripts, b);
    assert.equal(kept.scripts.length, 1);
    assert.equal(kept.dropped, 1);
    assert.match(parseScriptsReply(reply({ scripts: [goodScript], notes: '' }), b).errors[0], /2 scripts were asked for/);
    assert.deepEqual(parseScriptsReply({ stop_reason: 'end_turn', content: [{ type: 'text', text: 'nope' }] }, b).errors, ['the reply is not valid JSON']);
    assert.throws(() => parseScriptsReply({ stop_reason: 'refusal', content: [] }, b), UgcError);
});

test('assemble text: badge spans the video; speech captions use the house layout on 9:16', () => {
    const ass = buildAssembleAss({ width: 720, height: 1280, badge: 'AI-generated', total: 12.5 });
    assert.match(ass, /Style: Badge,/);
    assert.match(ass, /Dialogue: 0,0:00:00\.00,0:00:12\.50,Badge,,0,0,0,,AI-generated/);
    assert.doesNotMatch(buildAssembleAss({ width: 720, height: 1280, badge: 'AI', total: 0 }), /,Badge,,/);
    const words = [{ text: 'Still', start: 0.1, end: 0.4 }, { text: 'scrubbing', start: 0.45, end: 0.9 }, { text: 'grease?', start: 0.95, end: 1.4 }];
    const tall = speechCaptionsAss({ words, duration: 3, width: 720, height: 1280 });
    assert.match(tall, /PlayResX: 1080\nPlayResY: 1920/, '720×1280 is 9:16: the house layout');
    assert.match(tall, /SCRUBBING/, 'house style is caps');
    const wide = speechCaptionsAss({ words, duration: 3, width: 1280, height: 720 });
    assert.match(wide, /PlayResX: 1280/, '16:9 falls back to the Assemble caption style');
    assert.match(wide, /,Caption,,0,0,0,,\{\\fad\(120,120\)\}Still scrubbing\n/, 'the same 1–3 word chunks');
    const args = burnArgs({ input: 'in.mp4', assPath: '/tmp/a.ass', fps: 30, output: 'out.mp4' });
    assert.equal(args[args.indexOf('-c:a') + 1], 'copy', 'the sound is not re-encoded');
});

const ffmpegInfo = (() => {
    try {
        const filters = execFileSync('ffmpeg', ['-hide_banner', '-filters']).toString();
        return { installed: true, ass: /\bass\b/.test(filters) };
    } catch {
        return { installed: false, ass: false };
    }
})();

test('render: speech captions transcribe the finished cut (stubbed) and burn in, or warn without libass', { skip: !ffmpegInfo.installed && 'ffmpeg is not installed' }, async () => {
    const dir = await mkdtemp(path.join(tmpdir(), 'ugc-test-'));
    const before = process.env.DATA_DIR;
    try {
        const media = path.join(dir, 'data', 'media', '2026-10');
        await mkdir(media, { recursive: true });
        const ff = (...args) => execFileSync('ffmpeg', ['-hide_banner', '-loglevel', 'error', '-y', ...args]);
        ff('-f', 'lavfi', '-i', 'testsrc2=s=180x320:r=24:d=1.5', '-f', 'lavfi', '-i', 'sine=f=440:d=1.5', '-c:v', 'libx264', '-c:a', 'aac', '-shortest', path.join(media, 'h.mp4'));
        ff('-f', 'lavfi', '-i', 'testsrc=s=180x320:r=24:d=2', '-f', 'lavfi', '-i', 'sine=f=330:d=2', '-c:v', 'libx264', '-c:a', 'aac', '-shortest', path.join(media, 'b.mp4'));
        process.env.DATA_DIR = path.join(dir, 'data');
        const out = path.join(dir, 'out.mp4');
        const uploads = [];
        const calls = [];
        const result = await assembleVideo(
            assembleRequest({ hookUrl: '/api/media/2026-10/h.mp4', bodyUrl: '/api/media/2026-10/b.mp4', cta: { text: 'PanPal' } }),
            {
                upload: async (file, { fileName }) => {
                    uploads.push(fileName);
                    if (fileName === 'assembled.mp4') await copyFile(file, out);
                    return `https://example.test/${fileName}`;
                },
                transcribeAudio: async ({ audioUrl }) => {
                    calls.push(audioUrl);
                    return { text: 'Still scrubbing grease', words: [{ text: 'Still', start: 0.1, end: 0.4, type: 'word' }, { text: 'scrubbing', start: 0.5, end: 0.9, type: 'word' }, { text: 'grease', start: 1, end: 1.3, type: 'word' }] };
                },
            },
        );
        assert.ok(Math.abs(result.duration - 5.5) < 0.15, `1.5 + 2 + 2 s end card: ${result.duration}`);
        assert.deepEqual([result.width, result.height], [1080, 1920]);
        if (ffmpegInfo.ass) {
            assert.deepEqual(calls, ['https://example.test/speech.mp3']);
            assert.deepEqual(uploads, ['speech.mp3', 'assembled.mp4']);
            assert.equal(result.transcript, 'Still scrubbing grease');
            assert.deepEqual(result.warnings, []);
        } else {
            assert.deepEqual(calls, [], 'no libass: nothing is transcribed (or paid for)');
            assert.ok(result.warnings.some((w) => /speech captions were left out/.test(w)));
        }
        const streams = execFileSync('ffprobe', ['-v', 'error', '-show_entries', 'stream=codec_type', '-of', 'csv=p=0', out]).toString().trim().split('\n');
        assert.deepEqual(streams.sort(), ['audio', 'video']);
    } finally {
        if (before === undefined) delete process.env.DATA_DIR;
        else process.env.DATA_DIR = before;
        await rm(dir, { recursive: true, force: true });
    }
});

import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, readFile, readdir, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';

import { validateClippingInput, normalizeClippingOptions, DEFAULT_OPTIONS } from '../packages/studio/src/clipping/options.js';
import { jobRequest, pollClippingJob, formatClock, formatUsd } from '../packages/studio/src/clipping/client.js';
import { gatewayModels, utilityModels } from '../packages/studio/src/models.js';
import { PRICES, estimateCost } from '../packages/studio/src/pricing.js';
import { normalizeWords, buildSentences, clipWords } from '../lib/clipping/transcript.js';
import {
    buildAss, buildSrt, chunkWords, chunkTimings, captionLayout, escapeAssText, assTime, srtTime, pickHighlight, splitLines, TAGS, CAPTION_LEAD,
} from '../lib/clipping/captions.js';
import {
    selectHighlights, removeOverlaps, snapToWords, parseHighlightsReply, buildHighlightsRequest, formatTranscript,
    parseFramingReply, buildFramingRequest, defaultFraming, HighlightError, HIGHLIGHTS_JSON_SCHEMA,
} from '../lib/clipping/highlights.js';
import {
    cropRect, cropWindowFraction, buildVideoFilter, buildRenderArgs, buildAudioFilter, parseLoudnorm, audioExtractArgs,
    displaySize, escapeFilterValue, parseFilterList, outputFps, ffmpegCapabilities, renderClip, measureLoudness,
} from '../lib/clipping/render.js';
import {
    createJobRecord, transition, startStage, finishStage, stageDetail, jobProgress, ClippingJobStore, JobStateError, STAGES,
} from '../lib/clipping/jobs.js';
import { estimateJobCost, usageCost } from '../lib/clipping/cost.js';
import { isPrivateAddress, assertPublicUrl, SourceError } from '../lib/clipping/source.js';
import { missingKeys } from '../lib/clipping/config.js';
import { FFPROBE, ffmpeg, probe, run } from '../lib/media/ffmpeg.js';

// ── Fixtures ────────────────────────────────────────────────────────────────

// Words at a steady pace: each `text` sentence starts at `at`, 0.4 s per word, 0.1 s gaps.
function makeWords(sentences) {
    const words = [];
    for (const { at, text } of sentences) {
        let t = at;
        for (const w of text.split(' ')) {
            words.push({ text: w, start: t, end: t + 0.3 });
            t += 0.4;
        }
    }
    return words;
}

// 20 sentences, one every 6 s, each 10 words (4 s of speech).
const SENTS = Array.from({ length: 20 }, (_, i) => ({
    at: i * 6,
    text: `Sentence ${i} has exactly ten words in it right here.`.replace('here.', i % 2 ? 'here!' : 'here.'),
}));
const WORDS = makeWords(SENTS);
const SENTENCES = buildSentences(WORDS);
const OPTS = { ...DEFAULT_OPTIONS, clips: 3, min_seconds: 15, max_seconds: 30 };

// ── Options ─────────────────────────────────────────────────────────────────

test('options: defaults, bounds and URL checks', () => {
    assert.deepEqual(normalizeClippingOptions({}).options, DEFAULT_OPTIONS);
    assert.match(validateClippingInput({}).error, /video_url is required/);
    assert.match(validateClippingInput({ video_url: 'ftp://x/y.mp4' }).error, /http/);
    assert.match(validateClippingInput({ video_url: 'https://u:p@x.com/a.mp4' }).error, /http/);
    assert.match(validateClippingInput({ video_url: 'https://x.com/a.mp4', options: { clips: 11 } }).error, /clips/);
    assert.match(validateClippingInput({ video_url: 'https://x.com/a.mp4', options: { min_seconds: 40, max_seconds: 42 } }).error, /at least 5/);
    assert.match(validateClippingInput({ video_url: 'https://x.com/a.mp4', options: { aspect: '16:9' } }).error, /aspect/);
    assert.match(validateClippingInput({ video_url: 'https://x.com/a.mp4', options: { language: 'English' } }).error, /language/);
    assert.match(validateClippingInput({ video_url: 'https://x.com/a.mp4', options: { caption_style: 'neon' } }).error, /caption_style/);
    const ok = validateClippingInput({ video_url: ' https://x.com/a.mp4 ', options: { clips: 5, aspect: '4:5', language: 'fr', captions: false } });
    assert.equal(ok.input.video_url, 'https://x.com/a.mp4');
    assert.equal(ok.input.options.clips, 5);
    assert.equal(ok.input.options.captions, false);
    assert.throws(() => jobRequest('', {}), /Upload a video/);
    assert.equal(jobRequest('https://x.com/v.mp4', { clips: 2 }).options.clips, 2);
});

// ── Transcript ──────────────────────────────────────────────────────────────

test('transcript: Scribe words are normalized and grouped into sentences', () => {
    const words = normalizeWords({
        words: [
            { text: 'Hello', start: 0, end: 0.4, type: 'word' },
            { text: ' ', start: 0.4, end: 0.5, type: 'spacing' },
            { text: 'world.', start: 0.5, end: 1.2, type: 'word' },
            { text: '(laughs)', start: 1.2, end: 1.5, type: 'audio_event' },
            { text: 'Next', start: 1.0, end: 1.6, type: 'word' }, // overlaps the previous word
            { text: 'one', start: 4, end: 4.3, type: 'word' },
            { text: 'bad', start: null, end: 5, type: 'word' },
        ],
    });
    assert.deepEqual(words.map((w) => w.text), ['Hello', 'world.', 'Next', 'one']);
    assert.equal(words[1].end, 1.0, 'clipped to the next word start');
    const sentences = buildSentences(words);
    assert.equal(sentences.length, 3, 'period ends one, the 2.4 s pause ends the next');
    assert.deepEqual(sentences[0].words, [0, 1]);
    assert.equal(SENTENCES.length, 20);
    const cw = clipWords(WORDS, 6, 10);
    assert.equal(cw[0].start, 0);
    assert.ok(cw.every((w) => w.end <= 4));
});

// ── Captions ────────────────────────────────────────────────────────────────

test('captions: chunks are 1-3 words and break at pauses and punctuation', () => {
    const words = makeWords([{ at: 0, text: 'one two three four five,' }, { at: 2.2, text: 'six seven' }]);
    // Pause between "five," (end 1.9) and "six" (2.2) is 0.3 s.
    const chunks = chunkWords(words, 'bold');
    assert.deepEqual(chunks.map((c) => c.words.map((w) => w.text).join(' ')), ['one two three', 'four five,', 'six seven']);
    assert.ok(chunkWords(words, 'minimal').every((c) => c.words.length <= 5));
    // A 150 ms pause breaks a chunk.
    const paused = [{ text: 'a', start: 0, end: 0.2 }, { text: 'b', start: 0.36, end: 0.5 }];
    assert.equal(chunkWords(paused, 'bold').length, 2);
    // Long words break by characters too (18 chars max for bold).
    const long = makeWords([{ at: 0, text: 'extraordinarily unbelievable' }]);
    assert.equal(chunkWords(long, 'bold').length, 2);
});

test('captions: timing leads the word, hard-swaps short gaps, never overlaps', () => {
    const words = makeWords([{ at: 1, text: 'a b c d e f' }, { at: 10, text: 'g h' }]);
    const chunks = chunkWords(words, 'bold');
    const times = chunkTimings(chunks, 12);
    assert.equal(times[0].start, 1 - CAPTION_LEAD);
    assert.equal(times[0].end, times[1].start, 'short gap: hard swap');
    assert.ok(times[1].end < times[2].start, 'long pause: the chunk is taken down');
    for (let i = 1; i < times.length; i++) assert.ok(times[i].start >= times[i - 1].end - 1e-9);
    assert.ok(times.at(-1).end <= 12);
});

test('captions: ASS file sits inside the 9:16 safe zone with one highlighted word', () => {
    const words = makeWords([{ at: 0.5, text: 'The secret is consistency, not motivation.' }]);
    const ass = buildAss({ words: clipWords(words, 0, 5), duration: 5, aspect: '9:16', style: 'bold', font: 'Montserrat' });
    assert.match(ass, /PlayResX: 1080\nPlayResY: 1920/);
    const style = ass.split('\n').find((l) => l.startsWith('Style: Caption'));
    const f = style.split(',');
    // ... BorderStyle, Outline, Shadow, Alignment, MarginL, MarginR, MarginV, Encoding
    assert.equal(f[15], '3', 'text-sized opaque box (scrim)');
    assert.equal(f[18], '2', 'bottom-center');
    const [marginL, marginR, marginV] = f.slice(19, 22).map(Number);
    assert.equal(marginL, 90);
    assert.equal(1080 - marginR, 930);
    assert.equal(1920 - marginV, 1300, 'caption bottom at y 1300, inside y 200-1330');
    const dialogue = ass.split('\n').filter((l) => l.startsWith('Dialogue:'));
    assert.ok(dialogue.length >= 2);
    for (const d of dialogue) {
        const text = d.split(',').slice(9).join(',');
        assert.equal(text.split(TAGS.highlight).length - 1, 1, `one highlight in ${text}`);
        assert.match(text, /^\{\\fs\d+\}/);
        const size = Number(text.match(/\\fs(\d+)/)[1]);
        assert.ok(size >= 42 && size <= 78, `font size ${size}`);
        assert.equal(text, text.toUpperCase().replace(/\\FS/g, '\\fs').replace(/\\C&H/g, '\\c&H'), 'caps');
    }
    assert.match(dialogue[0], /^Dialogue: 0,0:00:00\.46,/, 'reveals 40 ms before the word');
    // 1:1 uses 5% side margins.
    const square = buildAss({ words: clipWords(words, 0, 5), duration: 5, aspect: '1:1' });
    assert.match(square, /PlayResY: 1080/);
    assert.equal(captionLayout('1:1').marginL, 54);
    assert.equal(captionLayout('4:5').height, 1350);
});

test('captions: karaoke lights each spoken word; minimal has no box and no caps', () => {
    const words = makeWords([{ at: 0, text: 'one two three' }]);
    const kara = buildAss({ words, duration: 3, style: 'karaoke' });
    const lines = kara.split('\n').filter((l) => l.startsWith('Dialogue:'));
    assert.equal(lines.length, 3);
    assert.ok(lines[0].includes(`${TAGS.highlight}}ONE`) && lines[1].includes(`${TAGS.highlight}}TWO`) && lines[2].includes(`${TAGS.highlight}}THREE`));
    const minimal = buildAss({ words, duration: 3, style: 'minimal' });
    assert.ok(minimal.split('\n').find((l) => l.startsWith('Style:')).split(',')[15] === '1');
    assert.ok(minimal.includes('one two three'));
    assert.ok(!minimal.includes(TAGS.highlight));
});

test('captions: text is escaped so it cannot inject override tags', () => {
    assert.equal(escapeAssText('a{\\b1}b\\Nc\n d'), 'a⦃⧵b1⦄b⧵Nc d');
    const words = [{ text: '{\\pos(0,0)}hack', start: 0, end: 0.5 }, { text: 'C:\\path', start: 0.6, end: 0.9 }];
    const ass = buildAss({ words, duration: 2, style: 'minimal' });
    const body = ass.split('[Events]')[1];
    assert.ok(!body.includes('\\pos'), 'override tag neutralized');
    assert.ok(!/\\(?!fs|c&H|N)/.test(body.replace(/^Format:.*$/m, '')), 'only our own tags remain');
    assert.equal(buildAss({ words, duration: 2, font: 'Evil,Font\nX' }).includes('Evil Font X'), true);
});

test('captions: over-wide chunks shrink, then split onto two lines', () => {
    const fit = { base: 78, min: 42, maxWidth: 840, caps: true };
    assert.deepEqual(splitLines('SHORT', fit), ['SHORT']);
    assert.equal(splitLines('ABCDEFGHIJKLMNOPQRSTU VWXYZABCDEFGHIJKLMNOP', fit).length, 2);
    const sizes = (ass) => ass.split('\n').filter((l) => l.startsWith('Dialogue:')).map((l) => Number(l.match(/\\fs(\d+)/)[1]));
    // An 18-character caps chunk is wider than 840 px at 78 px: it shrinks, staying >= 42.
    const wide = sizes(buildAss({ words: [{ text: 'consistently', start: 0, end: 0.5 }, { text: 'wins', start: 0.5, end: 1 }], duration: 2 }));
    assert.ok(wide[0] < 78 && wide[0] >= 42, `size ${wide[0]}`);
    // A single unbreakable word drops below 42 but never below the 28 px floor.
    const huge = sizes(buildAss({ words: [{ text: 'https://example.com/a/very/long/link', start: 0, end: 1 }], duration: 2 }));
    assert.ok(huge[0] >= 28 && huge[0] < 42, `size ${huge[0]}`);
    assert.equal(pickHighlight([{ text: 'the' }, { text: 'consistency,' }, { text: 'wins' }]), 1);
});

test('captions: time formats and SRT', () => {
    assert.equal(assTime(3725.456), '1:02:05.46');
    assert.equal(srtTime(3725.456), '01:02:05,456');
    const words = makeWords([{ at: 0, text: 'First sentence here.' }, { at: 3, text: 'Second one follows.' }]);
    const srt = buildSrt(words, 5);
    assert.match(srt, /^1\n00:00:00,000 --> 00:00:01,100\nFirst sentence here\.\n\n2\n00:00:03,000 --> /);
    const long = makeWords([{ at: 0, text: Array.from({ length: 30 }, (_, i) => `word${i}`).join(' ') }]);
    for (const cue of buildSrt(long, 20).trim().split('\n\n')) {
        for (const line of cue.split('\n').slice(2)) assert.ok(line.length <= 50, line);
    }
});

// ── Highlights ──────────────────────────────────────────────────────────────

const plan = { words: WORDS, sentences: SENTENCES, duration: 120, options: OPTS };

test('highlights: request carries the transcript, schema and house rules', () => {
    const { body } = buildHighlightsRequest({ sentences: SENTENCES, duration: 120, options: { ...OPTS, instructions: 'focus on pricing' } });
    assert.equal(body.output_config.format.type, 'json_schema');
    assert.deepEqual(body.output_config.format.schema, HIGHLIGHTS_JSON_SCHEMA);
    assert.equal(body.stream, true);
    const user = body.messages[0].content;
    assert.match(user, /S0 \[0\.0-3\.9s\] Sentence 0/);
    assert.match(user, /up to 6 candidate clips/);
    assert.match(user, /15-30 s/);
    assert.match(user, /<editor_notes>\nfocus on pricing/);
    assert.match(body.system, /Frame 0 is the hook/);
    assert.match(body.system, /no dead tail/);
    assert.equal(formatTranscript(SENTENCES.slice(1, 2)), 'S1 [6.0-9.9s] Sentence 1 has exactly ten words in it right here!');
    const walk = (s) => {
        assert.ok(!('minimum' in s) && !('maxLength' in s));
        if (s.type === 'object') assert.equal(s.additionalProperties, false);
        for (const v of Object.values(s.properties || {})) walk(v);
        if (s.items) walk(s.items);
    };
    walk(HIGHLIGHTS_JSON_SCHEMA);
});

test('highlights: snapping to word boundaries (lead-in, tail, neighbours)', () => {
    // Sentence 2 starts at 12.0; previous word ends at 9.9; next sentence starts at 18.0.
    const { start, end } = snapToWords(WORDS, SENTENCES, 2, 3, 120);
    assert.equal(start, 12 - 0.12);
    assert.equal(end, Math.round((SENTENCES[3].end + 0.3) * 1000) / 1000);
    // Tight neighbours: the cut never reaches into the next word.
    const tight = makeWords([{ at: 0, text: 'a b.' }, { at: 0.9, text: 'c d.' }]);
    const ts = buildSentences(tight, { gap: 10 });
    const snap = snapToWords(tight, ts, 0, 0, 10);
    assert.equal(snap.start, 0);
    assert.ok(snap.end <= tight[2].start);
});

test('highlights: length limits, clamping, overlaps, count', () => {
    const clips = selectHighlights([
        { start_sentence: 0, end_sentence: 9, title: 'Too long', hook: 'h', reason: 'r', score: 90, focus: 'speaker' }, // 58 s -> trimmed to <= 30
        { start_sentence: 12, end_sentence: 12, title: 'Too short', hook: 'h', reason: 'r', score: 80, focus: 'left' }, // 4 s -> extended
        { start_sentence: 1, end_sentence: 3, title: 'Overlaps #1', hook: 'h', reason: 'r', score: 70, focus: 'speaker' },
        { start_sentence: 99, end_sentence: 15, title: 'Reversed + out of range', hook: 'h', reason: 'r', score: 60, focus: 'nope' },
        { start_sentence: 6, end_sentence: 8, title: 'Fourth', hook: 'h', reason: 'r', score: 50, focus: 'speaker' },
    ], plan);
    assert.equal(clips.length, 3, 'count');
    for (const c of clips) {
        assert.ok(c.duration <= 30 + 1e-9 && c.duration >= 15 * 0.8, `${c.title}: ${c.duration}`);
        assert.ok(c.end > c.start);
    }
    assert.deepEqual(clips.map((c) => c.title), ['Too long', 'Too short', 'Reversed + out of range']);
    assert.equal(clips[0].start_sentence, 0);
    assert.ok(clips[0].end_sentence < 9, 'dropped sentences from the end, kept the hook');
    assert.ok(clips[1].end_sentence > 12, 'extended forward');
    assert.equal(clips[2].start_sentence, 15);
    assert.equal(clips[2].end_sentence, 19);
    assert.equal(clips[2].focus, 'speaker', 'unknown focus -> speaker');
    // Nothing fits: a 2-sentence video with a 60 s minimum.
    const tiny = makeWords([{ at: 0, text: 'Only this.' }]);
    assert.deepEqual(selectHighlights([{ start_sentence: 0, end_sentence: 0, score: 1 }], {
        words: tiny, sentences: buildSentences(tiny), duration: 2, options: { ...OPTS, min_seconds: 60, max_seconds: 90 },
    }), []);
});

test('highlights: overlap removal keeps the better clip', () => {
    const kept = removeOverlaps([
        { start: 0, end: 20, score: 40 },
        { start: 10, end: 30, score: 90 },
        { start: 29.8, end: 50, score: 50 }, // touches by 0.2 s: allowed
    ]);
    assert.deepEqual(kept.map((k) => k.score), [90, 50]);
});

test('highlights: reply parsing', () => {
    const reply = (text, stop = 'end_turn') => ({ stop_reason: stop, content: [{ type: 'text', text }] });
    assert.deepEqual(parseHighlightsReply(reply('{"clips":[{"start_sentence":1}]}')), [{ start_sentence: 1 }]);
    assert.equal(parseHighlightsReply(reply('not json')), null);
    assert.throws(() => parseHighlightsReply(reply('', 'refusal')), HighlightError);
    assert.throws(() => parseHighlightsReply(reply('{"cl', 'max_tokens')), /ran out of room/);
});

test('framing: request has images, reply is clamped, fallbacks follow hints', () => {
    const clips = [{ title: 'A', focus: 'speaker' }, { title: 'B', focus: 'screen' }];
    const req = buildFramingRequest({ clips, frames: [{ clip: 0, images: [{ t: 1, base64: 'AAAA' }] }, { clip: 1, images: [{ t: 2, base64: 'BBBB' }] }], windowFraction: 0.316, aspect: '9:16' });
    const images = req.body.messages[0].content.filter((c) => c.type === 'image');
    assert.equal(images.length, 2);
    assert.equal(images[0].source.media_type, 'image/jpeg');
    assert.match(req.body.messages[0].content[0].text, /32% of the source width/);
    const reply = { stop_reason: 'end_turn', content: [{ type: 'text', text: '{"clips":[{"clip":0,"mode":"crop","subject_x":1.7}]}' }] };
    const f = parseFramingReply(reply, clips);
    assert.deepEqual(f[0], { mode: 'crop', subject_x: 1, source: 'vision' });
    assert.deepEqual(f[1], { mode: 'fit', subject_x: 0.5, source: 'hint' });
    assert.deepEqual(parseFramingReply({ stop_reason: 'refusal', content: [] }, clips)[0], defaultFraming(clips[0]));
    assert.equal(defaultFraming({ focus: 'left' }).subject_x, 0.3);
});

// ── ffmpeg args ─────────────────────────────────────────────────────────────

test('ffmpeg: crop window for 16:9 -> 9:16 / 1:1 and vertical sources', () => {
    assert.deepEqual(cropRect({ srcW: 1920, srcH: 1080, aspect: '9:16', subjectX: 0.5 }), { w: 608, h: 1080, x: 656, y: 0 });
    assert.equal(cropRect({ srcW: 1920, srcH: 1080, aspect: '9:16', subjectX: 0 }).x, 0);
    assert.equal(cropRect({ srcW: 1920, srcH: 1080, aspect: '9:16', subjectX: 1 }).x, 1312);
    assert.deepEqual(cropRect({ srcW: 1920, srcH: 1080, aspect: '1:1' }), { w: 1080, h: 1080, x: 420, y: 0 });
    const vertical = cropRect({ srcW: 1080, srcH: 1920, aspect: '1:1' });
    assert.equal(vertical.w, 1080);
    assert.equal(vertical.h, 1080);
    assert.ok(vertical.y >= 0 && vertical.y + vertical.h <= 1920);
    assert.ok(Math.abs(cropWindowFraction(1920, 1080, '9:16') - 0.3164) < 0.001);
    assert.equal(cropWindowFraction(1080, 1920, '9:16'), 1);
});

test('ffmpeg: video filter graphs (crop, fit, captions)', () => {
    const crop = buildVideoFilter({ srcW: 1920, srcH: 1080, aspect: '9:16', subjectX: 0.5 });
    assert.equal(crop, '[0:v:0]crop=608:1080:656:0,scale=1080:1920:flags=lanczos,setsar=1,format=yuv420p[v]');
    const fit = buildVideoFilter({ srcW: 1920, srcH: 1080, aspect: '4:5', mode: 'fit' });
    assert.match(fit, /split=2/);
    assert.match(fit, /boxblur/);
    assert.match(fit, /overlay=\(W-w\)\/2:\(H-h\)\/2/);
    assert.match(fit, /scale=1080:1350/);
    const withAss = buildVideoFilter({ srcW: 1920, srcH: 1080, assPath: '/tmp/a b/clip:1.ass', fontsDir: '/fonts' });
    assert.ok(withAss.endsWith(',ass=filename=/tmp/a b/clip\\\\:1.ass:fontsdir=/fonts[v]'), withAss);
    assert.equal(escapeFilterValue("it's"), "it\\\\\\'s");
    assert.equal(escapeFilterValue('a,b'), 'a\\,b');
});

test('ffmpeg: render args (accurate seek, delivery spec, loudnorm pass 2)', () => {
    const measured = { input_i: -23.1, input_tp: -6.2, input_lra: 4.1, input_thresh: -33.5, target_offset: 0.3 };
    const args = buildRenderArgs({ input: 'in.mp4', output: 'out.mp4', start: 12.345, duration: 30, srcW: 1920, srcH: 1080, fps: 29.97, measured });
    const at = (flag) => args[args.indexOf(flag) + 1];
    assert.ok(args.indexOf('-ss') < args.indexOf('-i'), '-ss before -i: accurate seek with re-encode');
    assert.equal(at('-ss'), '12.345');
    assert.equal(at('-t'), '30');
    assert.equal(at('-c:v'), 'libx264');
    assert.equal(at('-crf'), '18');
    assert.equal(at('-pix_fmt'), 'yuv420p');
    assert.equal(at('-r'), '30');
    assert.equal(at('-g'), '30');
    assert.equal(at('-movflags'), '+faststart');
    assert.equal(at('-ar'), '48000');
    assert.equal(at('-ac'), '2');
    assert.equal(at('-color_primaries'), 'bt709');
    const graph = at('-filter_complex');
    assert.match(graph, /\[0:a:0\]aresample=48000,aformat=sample_fmts=fltp:channel_layouts=stereo,loudnorm=I=-14:TP=-1\.5:LRA=11:measured_I=-23\.1:measured_TP=-6\.2:measured_LRA=4\.1:measured_thresh=-33\.5:offset=0\.3:linear=true,aresample=48000,afade=t=in/);
    assert.match(graph, /afade=t=out:st=29\.92:d=0\.08\[a\]$/);
    const silent = buildRenderArgs({ input: 'in.mp4', output: 'o.mp4', start: 0, duration: 5, srcW: 1280, srcH: 720, fps: 0, hasAudio: false });
    assert.ok(silent.includes('anullsrc=r=48000:cl=stereo'));
    assert.match(silent[silent.indexOf('-filter_complex') + 1], /\[1:a:0\]/);
    assert.equal(outputFps(120), 60);
    assert.equal(outputFps(undefined), 30);
    assert.equal(buildAudioFilter({ input_i: -Infinity }, 5).includes('loudnorm'), false, 'silence passes through');
    assert.deepEqual(audioExtractArgs('in.mp4', 'a.mp3').slice(-9), ['-ac', '1', '-ar', '16000', '-c:a', 'libmp3lame', '-b:a', '48k', 'a.mp3']);
});

test('ffmpeg: loudnorm JSON, rotation, filter list', () => {
    const stderr = 'blah\n[Parsed_loudnorm_0 @ 0x1]\n{\n\t"input_i" : "-24.52",\n\t"input_tp" : "-8.01",\n\t"input_lra" : "1.90",\n\t"input_thresh" : "-34.6",\n\t"target_offset" : "0.12"\n}\n';
    assert.deepEqual(parseLoudnorm(stderr), { input_i: -24.52, input_tp: -8.01, input_lra: 1.9, input_thresh: -34.6, target_offset: 0.12 });
    assert.equal(parseLoudnorm('no json'), null);
    const rotated = { width: 1920, height: 1080, raw: { streams: [{ codec_type: 'video', width: 1920, height: 1080, side_data_list: [{ rotation: -90 }] }] } };
    assert.deepEqual(displaySize(rotated), { width: 1080, height: 1920 });
    const caps = parseFilterList(' .. ass               V->V       Render ASS subtitles.\n T. boxblur V->V Blur.\n .. loudnorm A->A x');
    assert.deepEqual(caps, { installed: true, ass: true, loudnorm: true });
    assert.equal(parseFilterList(' .. subtitles V->V x').ass, false);
});

// ── Cost ────────────────────────────────────────────────────────────────────

test('cost: transcription per minute + Claude estimate; catalog entry is priced', () => {
    assert.ok(utilityModels.every((m) => gatewayModels[m.endpoint] === m));
    assert.equal(PRICES['elevenlabs-scribe-v2'].source, 'https://fal.ai/models/fal-ai/elevenlabs/speech-to-text/scribe-v2');
    assert.equal(estimateCost('elevenlabs-scribe-v2', {}, { mediaSeconds: 3600 }).usd, 0.48);
    const est = estimateJobCost({ durationSec: 1800, options: OPTS, needsFraming: true });
    assert.deepEqual(est.items.map((i) => i.id), ['transcribe', 'highlights', 'framing']);
    assert.equal(est.items[0].usd, 0.24);
    assert.ok(est.items[1].usd > 0.05 && est.items[1].usd < 1, `highlights ${est.items[1].usd}`);
    assert.ok(Math.abs(est.usd - est.items.reduce((s, i) => s + i.usd, 0)) < 0.001);
    assert.equal(estimateJobCost({ durationSec: 60, options: OPTS, needsFraming: false }).items.length, 2);
    assert.deepEqual(usageCost({ input_tokens: 1_000_000, output_tokens: 100_000 }), { input: 1_000_000, output: 100_000, cacheRead: 0, cacheWrite: 0, usd: 6 });
    assert.equal(formatUsd(0.004), '< $0.01');
    assert.equal(formatClock(3725), '1:02:05');
});

// ── Source safety ───────────────────────────────────────────────────────────

test('source: private addresses are refused', async () => {
    for (const ip of ['127.0.0.1', '10.1.2.3', '172.20.0.1', '192.168.1.1', '169.254.169.254', '::1', 'fd00::1', '::ffff:127.0.0.1', '0.0.0.0']) {
        assert.ok(isPrivateAddress(ip), ip);
    }
    for (const ip of ['8.8.8.8', '129.121.77.181', '2606:4700::1111']) assert.ok(!isPrivateAddress(ip), ip);
    await assert.rejects(assertPublicUrl('http://localhost:3100/x.mp4'), SourceError);
    await assert.rejects(assertPublicUrl('http://169.254.169.254/latest'), /private/);
    await assert.rejects(assertPublicUrl('https://evil.example/v.mp4', { resolve: async () => [{ address: '10.0.0.5' }] }), /private/);
    await assertPublicUrl('https://v3.fal.media/files/x.mp4', { resolve: async () => [{ address: '104.18.1.1' }] });
    assert.deepEqual(missingKeys({ FAL_KEY: 'x' }), ['ANTHROPIC_API_KEY']);
});

// ── Job state ───────────────────────────────────────────────────────────────

test('jobs: pure transitions and stages', () => {
    let job = createJobRecord({ input: { video_url: 'https://x/v.mp4', options: OPTS } }, { now: () => 0, id: '00000000-0000-4000-8000-000000000000' });
    assert.equal(job.status, 'queued');
    assert.equal(job.stages.length, STAGES.length);
    assert.throws(() => startStage(job, 'download'), JobStateError, 'no stages while queued');
    assert.throws(() => transition(job, 'done'), /cannot go from queued to done/);
    job = transition(job, 'running', {}, { now: () => 1000 });
    assert.equal(job.startedAt, '1970-01-01T00:00:01.000Z');
    job = startStage(job, 'download', 'Connecting');
    assert.equal(job.stage, 'download');
    job = stageDetail(job, 'download', '5 MB');
    job = finishStage(job, 'download', { detail: 'done' });
    assert.equal(job.stage, null);
    job = finishStage(startStage(job, 'audio'), 'audio', { state: 'skipped' });
    assert.ok(jobProgress(job) > 0.3 && jobProgress(job) < 1);
    job = startStage(job, 'transcribe');
    const failed = transition(job, 'failed', { error: 'boom' });
    assert.equal(failed.stages.find((s) => s.id === 'transcribe').state, 'failed');
    assert.ok(failed.finishedAt);
    assert.throws(() => transition(failed, 'running'), JobStateError);
    assert.throws(() => startStage(job, 'nope'), /unknown stage/);
});

test('jobs: store queues one at a time, persists, cancels and recovers', async () => {
    const dir = await mkdtemp(path.join(tmpdir(), 'clipping-test-'));
    try {
        const gates = [];
        const runner = (job, { signal, update, warn }) => new Promise((resolve, reject) => {
            update((j) => startStage(j, 'download', 'go'));
            warn('heads up');
            gates.push({ id: job.id, resolve: () => {
                update((j) => finishStage(j, 'download'));
                resolve({ result: { clips: [{ url: 'u' }] }, cost: { estimate: null, actual: { usd: 0.1, items: [] } } });
            } });
            signal.addEventListener('abort', () => reject(signal.reason));
        });
        const store = new ClippingJobStore({ dir, concurrency: 1, runner });
        const input = { video_url: 'https://x/v.mp4', options: OPTS };
        const a = await store.create(input, { cost: { usd: 0.5 } });
        const b = await store.create(input);
        const c = await store.create(input);
        assert.equal(store.get(a.id).status, 'running');
        assert.equal(store.get(a.id).cost.estimate.usd, 0.5);
        assert.equal(store.get(b.id).status, 'queued');
        assert.equal(store.get(b.id).queuePosition, 1);
        assert.equal(store.get(c.id).queuePosition, 2);
        assert.deepEqual(store.get(a.id).warnings, ['heads up']);

        // Cancel a queued job: it never runs.
        assert.equal(store.cancel(c.id).status, 'canceled');
        gates[0].resolve();
        await new Promise((r) => setTimeout(r, 10));
        assert.equal(store.get(a.id).status, 'done');
        assert.equal(store.get(a.id).result.clips.length, 1);
        assert.equal(store.get(a.id).progress, 1);
        assert.equal(store.get(b.id).status, 'running', 'next job starts when the first finishes');

        // Cancel a running job: the runner sees the abort.
        store.cancel(b.id);
        await new Promise((r) => setTimeout(r, 10));
        assert.equal(store.get(b.id).status, 'canceled');
        assert.equal(gates.length, 2, 'the canceled queued job never ran');
        assert.equal(store.list().length, 3);

        // Persistence: files on disk; a job left "running" by a dead process is failed on load.
        await store.flush();
        const files = (await readdir(dir)).filter((f) => f.endsWith('.json'));
        assert.equal(files.length, 3);
        const stuck = { ...JSON.parse(await readFile(path.join(dir, `${a.id}.json`), 'utf8')), id: '11111111-1111-4111-8111-111111111111', status: 'running' };
        await writeFile(path.join(dir, `${stuck.id}.json`), JSON.stringify(stuck));
        await writeFile(path.join(dir, 'garbage.json'), '{');
        const reloaded = new ClippingJobStore({ dir, runner });
        await reloaded.init();
        assert.equal(reloaded.get(a.id).status, 'done');
        assert.equal(reloaded.get(a.id).result.clips[0].url, 'u');
        assert.equal(reloaded.get(stuck.id).status, 'failed');
        assert.match(reloaded.get(stuck.id).error, /server restart/);
        await reloaded.flush();

        // A failing runner marks the job failed with its message.
        const failing = new ClippingJobStore({ dir, runner: async () => { throw new Error('ffmpeg exploded'); } });
        const f = await failing.create(input);
        await new Promise((r) => setTimeout(r, 10));
        assert.equal(failing.get(f.id).status, 'failed');
        assert.equal(failing.get(f.id).error, 'ffmpeg exploded');
        await failing.flush();
    } finally {
        await rm(dir, { recursive: true, force: true });
    }
});

test('client: polling stops on a finished job and retries hiccups', async () => {
    const replies = [
        () => { throw new TypeError('network'); },
        () => ({ ok: true, status: 200, json: async () => ({ job: { id: 'j', status: 'running' } }) }),
        () => ({ ok: true, status: 200, json: async () => ({ job: { id: 'j', status: 'done' } }) }),
    ];
    const seen = [];
    const job = await pollClippingJob('j', { fetchImpl: async () => replies.shift()(), onUpdate: (j) => seen.push(j.status), sleep: async () => {} });
    assert.equal(job.status, 'done');
    assert.deepEqual(seen, ['running', 'done']);
    await assert.rejects(pollClippingJob('x', { fetchImpl: async () => ({ ok: false, status: 404, json: async () => ({ error: 'No such job' }) }), sleep: async () => {} }), /No such job/);
});

// ── Integration: the real ffmpeg render path ────────────────────────────────

const caps = await ffmpegCapabilities();
const haveFfmpeg = caps.installed && caps.loudnorm && (await run(FFPROBE, ['-version']).then(() => true, () => false));

test('integration: renders a synthetic clip to 9:16 at -14 LUFS', { skip: !haveFfmpeg && 'ffmpeg/ffprobe not installed' }, async () => {
    const dir = await mkdtemp(path.join(tmpdir(), 'clipping-render-'));
    try {
        const src = path.join(dir, 'src.mp4');
        // 12 s of 1280x720 test pattern + a quiet 440 Hz tone (well below -14 LUFS).
        await ffmpeg(['-y', '-f', 'lavfi', '-i', 'testsrc2=size=1280x720:rate=30', '-f', 'lavfi', '-i', 'sine=frequency=440:sample_rate=44100,volume=0.05', '-t', '12', '-c:v', 'libx264', '-preset', 'ultrafast', '-pix_fmt', 'yuv420p', '-c:a', 'aac', '-shortest', src]);
        const info = await probe(src);
        const source = { duration: info.duration, ...displaySize(info), fps: info.fps, hasAudio: true };
        const words = makeWords([{ at: 2.1, text: 'This is the one thing nobody tells you.' }, { at: 5.2, text: 'Start before you are ready.' }]);
        const start = 2;
        const duration = 6.5;
        const ass = caps.ass ? buildAss({ words: clipWords(words, start, start + duration), duration, aspect: '9:16', style: 'bold' }) : null;
        const out = await renderClip({
            input: src, output: path.join(dir, 'clip.mp4'), start, duration, source, aspect: '9:16',
            framing: { mode: 'crop', subject_x: 0.6 }, ass, assPath: path.join(dir, 'clip.ass'), preset: 'ultrafast',
        });
        assert.equal(out.width, 1080);
        assert.equal(out.height, 1920);
        assert.ok(Math.abs(out.duration - duration) < 0.15, `duration ${out.duration}`);
        assert.ok(out.lufs !== null && Math.abs(out.lufs - -14) <= 1, `loudness ${out.lufs} LUFS`);
        assert.ok(out.truePeak <= -1, `true peak ${out.truePeak} dBTP`);
        const p = await probe(out.file);
        const v = p.raw.streams.find((s) => s.codec_type === 'video');
        const a = p.raw.streams.find((s) => s.codec_type === 'audio');
        assert.equal(v.codec_name, 'h264');
        assert.equal(v.pix_fmt, 'yuv420p');
        assert.equal(a.channels, 2);
        assert.equal(Number(a.sample_rate), 48000);
        // faststart: the moov atom comes before mdat.
        const head = (await readFile(out.file)).subarray(0, 4096).toString('latin1');
        assert.ok(head.indexOf('moov') > 0 && (head.indexOf('mdat') < 0 || head.indexOf('moov') < head.indexOf('mdat')), 'moov first');

        // Fit mode to 4:5, and a source without audio (silent stereo track added).
        const silentSrc = path.join(dir, 'silent.mp4');
        await ffmpeg(['-y', '-f', 'lavfi', '-i', 'testsrc2=size=640x360:rate=25', '-t', '3', '-c:v', 'libx264', '-preset', 'ultrafast', '-pix_fmt', 'yuv420p', silentSrc]);
        const sInfo = await probe(silentSrc);
        const fit = await renderClip({
            input: silentSrc, output: path.join(dir, 'fit.mp4'), start: 0.5, duration: 2, aspect: '4:5',
            source: { duration: sInfo.duration, ...displaySize(sInfo), fps: sInfo.fps, hasAudio: false }, framing: { mode: 'fit' }, preset: 'ultrafast',
        });
        assert.equal(fit.width, 1080);
        assert.equal(fit.height, 1350);
        assert.ok(Math.abs(fit.duration - 2) < 0.15, `fit duration ${fit.duration}`);
        assert.ok((await probe(fit.file)).hasAudio, 'silent track added');
        const loud = await measureLoudness({ input: out.file });
        assert.ok(Math.abs(loud.input_i - out.lufs) < 0.01);
    } finally {
        await rm(dir, { recursive: true, force: true });
    }
});

test('integration: burned captions (needs ffmpeg with libass)', { skip: !(haveFfmpeg && caps.ass) && 'this ffmpeg has no libass (`ass` filter)' }, async () => {
    const dir = await mkdtemp(path.join(tmpdir(), 'clipping-ass-'));
    try {
        const src = path.join(dir, 'src.mp4');
        await ffmpeg(['-y', '-f', 'lavfi', '-i', 'color=c=black:size=1280x720:rate=30', '-f', 'lavfi', '-i', 'sine=frequency=300', '-t', '4', '-c:v', 'libx264', '-preset', 'ultrafast', '-pix_fmt', 'yuv420p', '-c:a', 'aac', '-shortest', src]);
        const info = await probe(src);
        const words = makeWords([{ at: 0.5, text: 'Captions burned in here.' }]);
        const ass = buildAss({ words, duration: 3, aspect: '9:16', style: 'bold' });
        const out = await renderClip({ input: src, output: path.join(dir, 'c.mp4'), start: 0, duration: 3, aspect: '9:16', source: { duration: info.duration, ...displaySize(info), fps: info.fps, hasAudio: true }, framing: { mode: 'crop', subject_x: 0.5 }, ass, assPath: path.join(dir, 'c.ass'), preset: 'ultrafast' });
        // A frame mid-caption is no longer pure black inside the caption band.
        const { stdout } = await ffmpeg(['-ss', '1', '-i', out.file, '-frames:v', '1', '-vf', 'crop=840:200:90:1100,signalstats,metadata=print:file=-', '-f', 'null', '-']);
        const yavg = Number(String(stdout).match(/YAVG=([\d.]+)/)?.[1]);
        assert.ok(yavg > 20, `caption band brightness ${yavg}`);
    } finally {
        await rm(dir, { recursive: true, force: true });
    }
});

test('integration: the whole job pipeline with fake fal + Claude', { skip: !haveFfmpeg && 'ffmpeg/ffprobe not installed' }, async () => {
    const { createServer } = await import('node:http');
    const { createReadStream } = await import('node:fs');
    const { copyFile } = await import('node:fs/promises');
    const { runClippingJob } = await import('../lib/clipping/pipeline.js');
    const { clippingConfig } = await import('../lib/clipping/config.js');
    const dir = await mkdtemp(path.join(tmpdir(), 'clipping-pipe-'));
    const prevAllow = process.env.CLIPPING_ALLOW_PRIVATE_URLS;
    process.env.CLIPPING_ALLOW_PRIVATE_URLS = '1';
    const src = path.join(dir, 'talk.mp4');
    await ffmpeg(['-y', '-f', 'lavfi', '-i', 'testsrc2=size=1280x720:rate=30', '-f', 'lavfi', '-i', 'sine=frequency=220:sample_rate=48000,volume=0.3', '-t', '40', '-c:v', 'libx264', '-preset', 'ultrafast', '-pix_fmt', 'yuv420p', '-c:a', 'aac', '-shortest', src]);
    const server = createServer((req, res) => {
        res.writeHead(200, { 'content-type': 'video/mp4' });
        createReadStream(src).pipe(res);
    });
    await new Promise((r) => server.listen(0, '127.0.0.1', r));
    try {
        // 8 sentences of ~4 s, one every 5 s.
        const spoken = makeWords(Array.from({ length: 8 }, (_, i) => ({ at: i * 5 + 0.5, text: `Point number ${i} is that you should start today.` })));
        const uploads = [];
        const recorded = [];
        const claudeCalls = [];
        const deps = {
            recordClip: (clip) => recorded.push(clip),
            config: { ...clippingConfig(), x264Preset: 'ultrafast' },
            fal: {
                uploadToFal: async (file, { fileName }) => {
                    const dest = path.join(dir, `up-${uploads.length}-${fileName}`);
                    await copyFile(file, dest);
                    uploads.push(dest);
                    return `https://fal.example/${path.basename(dest)}`;
                },
                transcribe: async ({ audioUrl }) => {
                    assert.match(audioUrl, /audio\.mp3$/);
                    return { language_code: 'en', words: spoken.map((w) => ({ ...w, type: 'word' })) };
                },
            },
            claude: async (request) => {
                claudeCalls.push(request.body);
                const isFraming = Array.isArray(request.body.messages[0].content);
                const json = isFraming
                    ? { clips: [{ clip: 0, mode: 'crop', subject_x: 0.7 }, { clip: 1, mode: 'fit', subject_x: 0.5 }] }
                    : { clips: [
                        { start_sentence: 0, end_sentence: 2, title: 'Start today', hook: 'Point number 0', reason: 'Clear claim', score: 88, focus: 'speaker' },
                        { start_sentence: 4, end_sentence: 6, title: 'Second take', hook: 'Point number 4', reason: 'Payoff', score: 70, focus: 'wide' },
                        { start_sentence: 1, end_sentence: 3, title: 'Overlapping', hook: 'x', reason: 'y', score: 60, focus: 'speaker' },
                    ] };
                return { stop_reason: 'end_turn', usage: { input_tokens: 1000, output_tokens: 500 }, content: [{ type: 'text', text: JSON.stringify(json) }] };
            },
        };
        let job = transition(createJobRecord({ input: { video_url: `http://127.0.0.1:${server.address().port}/talk.mp4`, options: { ...DEFAULT_OPTIONS, clips: 2, min_seconds: 10, max_seconds: 20 } } }), 'running');
        const warnings = [];
        const out = await runClippingJob(job, {
            signal: new AbortController().signal,
            update: (fn) => (job = fn(job)),
            warn: (w) => warnings.push(w),
        }, deps);
        assert.equal(out.result.clips.length, 2);
        assert.deepEqual(out.result.clips.map((c) => c.title), ['Start today', 'Second take']);
        for (const c of out.result.clips) {
            assert.equal(c.width, 1080);
            assert.equal(c.height, 1920);
            assert.ok(c.duration >= 10 && c.duration <= 20.01, `duration ${c.duration}`);
            assert.ok(Math.abs(c.qc.lufs - -14) <= 1, `lufs ${c.qc.lufs}`);
            assert.match(c.srt, /^1\n00:00:00,/);
            assert.match(c.url, /^https:\/\/fal\.example\/.*\.mp4$/);
            assert.equal(c.captions, caps.ass ? 'burned' : 'srt-only');
        }
        assert.equal(out.result.clips[1].framing.mode, 'fit');
        assert.equal(out.result.source.width, 1280);
        assert.equal(claudeCalls.length, 2, 'highlights + framing');
        assert.equal(claudeCalls[1].messages[0].content.filter((c) => c.type === 'image').length, 6);
        assert.deepEqual(recorded, out.result.clips, 'each final clip is archived');
        assert.equal(uploads.length, 1 + 2 * 2, 'audio + (mp4 + srt) per clip');
        assert.ok(job.stages.every((s) => s.state === 'done'), JSON.stringify(job.stages));
        assert.equal(out.cost.actual.items.length, 3);
        assert.ok(out.cost.actual.usd > 0);
        if (!caps.ass) assert.ok(warnings.some((w) => /libass/.test(w)));
    } finally {
        server.close();
        if (prevAllow === undefined) delete process.env.CLIPPING_ALLOW_PRIVATE_URLS;
        else process.env.CLIPPING_ALLOW_PRIVATE_URLS = prevAllow;
        await rm(dir, { recursive: true, force: true });
    }
});

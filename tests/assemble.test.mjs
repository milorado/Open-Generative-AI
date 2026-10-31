// Assemble: timeline arithmetic, request validation, the ffmpeg argument
// builders, titles/captions, and one real (tiny) render with the local ffmpeg.
import test from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { copyFile, mkdir, mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';

import {
    ASSEMBLE_LIMITS, segmentSeconds, effectiveTransition, assembleTimeline, outputSize, formatSeconds, segmentsFromStoryboard,
} from '../packages/studio/src/assemble.js';
import {
    sourceRef, normalizeSpec, segmentArgs, joinArgs, buildAssembleAss, textEvents, concatList, assText, assTime, assembleVideo,
} from '../lib/media/assemble.js';

test('segment lengths: clip trims inside the source, stills and titles clamped', () => {
    assert.equal(segmentSeconds({ type: 'clip' }, 8), 8);
    assert.equal(segmentSeconds({ type: 'clip', start: 2, end: 5 }, 8), 3);
    assert.equal(segmentSeconds({ type: 'clip', start: 2, end: 50 }, 8), 6, 'end past the source is cut to the source');
    assert.equal(segmentSeconds({ type: 'clip', start: 3, end: 1 }, 8), 5, 'an end before the start means "to the end"');
    assert.ok(Number.isNaN(segmentSeconds({ type: 'clip' })), 'unknown until the source is measured');
    assert.equal(segmentSeconds({ type: 'still' }), ASSEMBLE_LIMITS.still.default);
    assert.equal(segmentSeconds({ type: 'still', seconds: 99 }), ASSEMBLE_LIMITS.still.max);
    assert.equal(segmentSeconds({ type: 'title', seconds: 0.1 }), ASSEMBLE_LIMITS.title.min);
});

test('timeline: cuts add up, dissolves overlap and never exceed half the shortest part', () => {
    assert.deepEqual(assembleTimeline([2, 3, 4], 'cut'), { starts: [0, 2, 5], total: 9, overlap: 0 });
    assert.deepEqual(assembleTimeline([2, 3, 4], 'crossfade', 0.5), { starts: [0, 1.5, 4], total: 8, overlap: 0.5 });
    assert.equal(effectiveTransition([1, 4], 'dip', 2), 0.5, 'half of the 1 s part');
    assert.equal(effectiveTransition([4], 'crossfade', 1), 0, 'one part has nothing to dissolve into');
    assert.equal(effectiveTransition([4, 4], 'crossfade', 99), ASSEMBLE_LIMITS.transition.max);
});

test('output size: presets, or the first clip scaled to 1920 on the long side', () => {
    assert.deepEqual(outputSize('9:16'), { width: 1080, height: 1920 });
    assert.deepEqual(outputSize('first', { width: 1280, height: 720 }), { width: 1280, height: 720 });
    assert.deepEqual(outputSize('first', { width: 3840, height: 2160 }), { width: 1920, height: 1080 });
    assert.deepEqual(outputSize('first', { width: 721, height: 1281 }), { width: 722, height: 1282 }, 'even sides');
    assert.equal(formatSeconds(65.2), '1:05');
    assert.equal(formatSeconds(3), '3 s');
});

test('storyboard hand-off: videos in order, frames as stills, dialogue as captions', () => {
    const segments = segmentsFromStoryboard({
        title: 'Cardiac crash',
        panels: [
            { id: 'a', duration_sec: 5, dialogue: [{ speaker: 'Ana', line: 'Call 911!' }, { line: 'Now.' }] },
            { id: 'b', duration_sec: 4, dialogue: [] },
            { id: 'c', duration_sec: 3, dialogue: [] },
        ],
        media: { a: { video: { url: 'https://x/a.mp4' } }, b: { frame: { url: 'https://x/b.png' } } },
    });
    assert.deepEqual(segments.map((s) => s.type), ['title', 'clip', 'still']);
    assert.equal(segments[0].text, 'Cardiac crash');
    assert.equal(segments[1].caption, 'Call 911! Now.');
    assert.equal(segments[2].seconds, 4);
});

test('request: sources, limits and defaults', () => {
    assert.deepEqual(sourceRef({ url: '/api/media/2026-10/abc_1.mp4' }), { mediaPath: ['2026-10', 'abc_1.mp4'] });
    assert.deepEqual(sourceRef({ url: 'https://v3.fal.media/x.mp4', itemId: 'it_1' }), { itemId: 'it_1', url: 'https://v3.fal.media/x.mp4' });
    assert.equal(sourceRef({ url: 'http://example.com/x.mp4' }), null, 'plain http is refused');
    assert.equal(sourceRef({ url: '/api/media/../library.sqlite' }), null, 'nothing outside the media folders');
    assert.equal(sourceRef({ url: 'file:///etc/passwd' }), null);

    const spec = normalizeSpec({
        segments: [
            { type: 'title', text: '  Hello\nworld ', seconds: 3 },
            { type: 'clip', url: 'https://v3.fal.media/a.mp4', start: 1, end: 4, caption: 'Hi', muted: true },
        ],
        transition: 'wipe',
        music: { url: 'https://v3.fal.media/m.mp3', volume: 5 },
    });
    assert.equal(spec.segments[0].text, 'Hello world');
    assert.equal(spec.segments[1].muted, true);
    assert.equal(spec.transition, 'cut', 'unknown transitions fall back to cuts');
    assert.equal(spec.music.volume, 1, 'volume is clamped');
    assert.equal(spec.music.duck, true, 'ducking is on unless turned off');

    assert.throws(() => normalizeSpec({ segments: [] }), /at least one clip/);
    assert.throws(() => normalizeSpec({ segments: [{ type: 'title', text: 'Only a title' }] }), /not only title cards/);
    assert.throws(() => normalizeSpec({ segments: [{ type: 'title', text: '' }, { type: 'still', url: 'https://x/a.png' }] }), /no text/);
    assert.throws(() => normalizeSpec({ segments: [{ type: 'clip', url: 'ftp://x' }] }), /Library item or a public https link/);
    const many = Array.from({ length: ASSEMBLE_LIMITS.maxSegments + 1 }, () => ({ type: 'still', url: 'https://x/a.png' }));
    assert.throws(() => normalizeSpec({ segments: many }), /At most/);
});

test('pass 1: each part is rendered to the same size, rate and stereo sound', () => {
    const common = { seconds: 3, width: 1280, height: 720, fps: 24, output: 'o.mp4' };
    const clip = segmentArgs({ ...common, segment: { type: 'clip', start: 1.5 }, file: 'a.mp4', hasAudio: true });
    assert.deepEqual(clip.slice(0, 7), ['-y', '-ss', '1.5', '-t', '3', '-i', 'a.mp4']);
    assert.ok(clip.includes('0:a:0'), 'its own sound');
    const vf = clip[clip.indexOf('-vf') + 1];
    assert.match(vf, /scale=1280:720:force_original_aspect_ratio=increase.*crop=1280:720/);
    assert.match(vf, /tpad=stop_mode=clone:stop_duration=3,trim=duration=3/);

    const muted = segmentArgs({ ...common, segment: { type: 'clip', muted: true }, file: 'a.mp4', hasAudio: true });
    assert.ok(muted.includes('anullsrc=r=48000:cl=stereo') && muted.includes('1:a:0'), 'muted clips get silence');

    const still = segmentArgs({ ...common, segment: { type: 'still' }, file: 's.png', fit: 'contain' });
    assert.deepEqual(still.slice(0, 7), ['-y', '-loop', '1', '-framerate', '24', '-t', '3']);
    assert.match(still[still.indexOf('-vf') + 1], /pad=1280:720/);

    const title = segmentArgs({ ...common, segment: { type: 'title', text: 'Hi' } });
    assert.ok(title.includes('color=c=0x0b0b0f:s=1280x720:r=24:d=3'));
});

test('pass 2: cuts concat, dissolves chain xfade at each start, music ducks under the sound', () => {
    const timeline = assembleTimeline([2, 3, 4], 'crossfade', 0.5);
    const cut = joinArgs({ parts: ['p0', 'p1', 'p2'], listFile: 'list.txt', timeline: assembleTimeline([2, 3, 4], 'cut'), fps: 24, output: 'o.mp4' });
    assert.deepEqual(cut.slice(0, 6), ['-y', '-f', 'concat', '-safe', '0', '-i']);
    assert.ok(!cut.join(' ').includes('xfade'));

    const fade = joinArgs({ parts: ['p0', 'p1', 'p2'], timeline, transition: 'crossfade', fps: 24, output: 'o.mp4', music: { file: 'm.mp3', volume: 0.3, duck: true }, assPath: '/tmp/a b/text.ass' });
    const graph = fade[fade.indexOf('-filter_complex') + 1];
    assert.match(graph, /\[0:v\]\[1:v\]xfade=transition=fade:duration=0\.5:offset=1\.5\[vx1\]/);
    assert.match(graph, /\[vx1\]\[2:v\]xfade=transition=fade:duration=0\.5:offset=4\[vx2\]/);
    assert.match(graph, /\[ax2\]asplit=2\[voice\]\[key\]/);
    assert.match(graph, /\[3:a\].*volume=0\.3,atrim=duration=8/, 'music is input 3, trimmed to the total');
    assert.match(graph, /\[mus\]\[key\]sidechaincompress/);
    assert.match(graph, /ass=filename=/);
    assert.equal(fade[fade.indexOf('-t') + 1], '8');
    assert.ok(fade.includes('-stream_loop'), 'short music loops');

    const dip = joinArgs({ parts: ['p0', 'p1'], timeline: assembleTimeline([2, 2], 'dip', 0.5), transition: 'dip', fps: 30, output: 'o.mp4', music: { file: 'm.mp3', volume: 0.3, duck: false } });
    const dipGraph = dip[dip.indexOf('-filter_complex') + 1];
    assert.match(dipGraph, /xfade=transition=fadeblack/);
    assert.match(dipGraph, /\[ax1\]\[mus\]amix/, 'no ducking when it is off');
    assert.equal(concatList(["/t/it's.mp4"]), "file '/t/it'\\''s.mp4'\n");
});

test('titles and captions: one ASS file, captions kept inside their own shot', () => {
    const segments = [
        { type: 'title', text: 'Opening', subtext: 'Part one' },
        { type: 'clip', caption: 'Call {911} \\now' },
        { type: 'still', caption: '' },
    ];
    const durations = [2, 3, 3];
    const timeline = assembleTimeline(durations, 'crossfade', 0.5);
    const events = textEvents(segments, durations, timeline, { captions: true });
    assert.deepEqual(events.titles, [{ start: 0, end: 1.75, text: 'Opening', subtext: 'Part one' }]);
    assert.equal(events.captions.length, 1, 'parts without a caption get none');
    assert.equal(events.captions[0].start, 1.5 + 0.25 + 0.1);
    assert.equal(textEvents(segments, durations, timeline).captions.length, 0, 'captions off');

    const ass = buildAssembleAss({ width: 1080, height: 1920, ...events });
    assert.match(ass, /PlayResX: 1080\nPlayResY: 1920/);
    assert.match(ass, /Dialogue: 0,0:00:00\.00,0:00:01\.75,Title,,0,0,0,,\{\\fad\(300,300\)\}Opening\\N\{\\fs\d+\\b0\}Part one/);
    assert.match(ass, /,Caption,,0,0,0,,\{\\fad\(120,120\)\}Call 911 \/now/, 'no override blocks or escapes from user text');
    assert.match(ass, /Style: Caption,Montserrat,\d+,.*,2,65,65,614,1/, 'tall frames lift the captions clear of phone UI');
    assert.equal(assText('a{b}\\c'), 'ab/c');
    assert.equal(assTime(61.234), '0:01:01.23');
});

const hasFfmpeg = (() => {
    try {
        execFileSync('ffmpeg', ['-hide_banner', '-version'], { stdio: 'ignore' });
        return true;
    } catch {
        return false;
    }
})();

test('render: two clips, a still and a title with a dissolve and ducked music (local ffmpeg)', { skip: !hasFfmpeg && 'ffmpeg is not installed' }, async () => {
    const dir = await mkdtemp(path.join(tmpdir(), 'assemble-test-'));
    const before = process.env.DATA_DIR;
    try {
        const media = path.join(dir, 'data', 'media', '2026-10');
        await mkdir(media, { recursive: true });
        const ff = (...args) => execFileSync('ffmpeg', ['-hide_banner', '-loglevel', 'error', '-y', ...args]);
        ff('-f', 'lavfi', '-i', 'testsrc2=s=320x180:r=24:d=2', '-f', 'lavfi', '-i', 'sine=f=440:d=2', '-c:v', 'libx264', '-c:a', 'aac', '-shortest', path.join(media, 'a.mp4'));
        ff('-f', 'lavfi', '-i', 'testsrc=s=180x320:r=30:d=2', '-c:v', 'libx264', path.join(media, 'b.mp4'));
        ff('-f', 'lavfi', '-i', 'color=c=red:s=200x200', '-frames:v', '1', path.join(media, 's.png'));
        ff('-f', 'lavfi', '-i', 'sine=f=220:d=1', '-c:a', 'libmp3lame', path.join(media, 'm.mp3'));
        process.env.DATA_DIR = path.join(dir, 'data');
        const out = path.join(dir, 'out.mp4');

        const result = await assembleVideo({
            segments: [
                { type: 'title', text: 'Test', seconds: 1 },
                { type: 'clip', url: '/api/media/2026-10/a.mp4', caption: 'Hello' },
                { type: 'still', url: '/api/media/2026-10/s.png', seconds: 1 },
                { type: 'clip', url: '/api/media/2026-10/b.mp4', start: 0.5 },
            ],
            transition: 'crossfade',
            transitionSeconds: 0.3,
            captions: true,
            music: { url: '/api/media/2026-10/m.mp3', volume: 0.3 },
        }, { upload: async (file) => { await copyFile(file, out); return 'https://example.test/out.mp4'; } });

        // 1 + 2 + 1 + 1.5 = 5.5 s, minus three 0.3 s dissolves.
        assert.equal(result.url, 'https://example.test/out.mp4');
        assert.ok(Math.abs(result.duration - 4.6) < 0.1, `duration ${result.duration}`);
        assert.deepEqual([result.width, result.height], [320, 180], 'the first clip sets the frame');
        assert.equal(result.parts, 4);
        const streams = execFileSync('ffprobe', ['-v', 'error', '-show_entries', 'stream=codec_type', '-of', 'csv=p=0', out]).toString().trim().split(/\r?\n/);
        assert.deepEqual(streams.sort(), ['audio', 'video']);
    } finally {
        if (before === undefined) delete process.env.DATA_DIR;
        else process.env.DATA_DIR = before;
        await rm(dir, { recursive: true, force: true });
    }
});

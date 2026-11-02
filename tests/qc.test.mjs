import test from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { createReadStream } from 'node:fs';
import { mkdtemp, readdir, rm, stat, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { Readable } from 'node:stream';

import {
    T,
    pyRound,
    thumbSize,
    aspectName,
    evaluateOpening,
    parseFreezeLog,
    evaluateFreeze,
    parseEbur128,
    evaluateAudio,
    evaluateSeam,
    parseSceneCuts,
    summarize,
    notRunChecks,
    lintFile,
} from '../lib/qc/lint.js';
import { BRANDS, BRAND_IDS, REVIEW_RULES, getBrand, brandList } from '../lib/qc/brands.js';
import {
    REVIEW_MODEL,
    visionRules,
    deterministicChecks,
    quotedLines,
    frameTimes,
    buildReviewRequest,
    parseReviewReply,
    mergeRules,
    reviewClip,
    ReviewError,
} from '../lib/qc/review.js';
import { QC_COLUMNS, NEXT_VARIABLE, VIRALITY_NOTE, gate } from '../lib/qc/gate.js';
import { validateQcInput, mediaUrlProblem, fetchMedia, createSlot } from '../lib/qc/input.js';
import { runQc } from '../lib/qc/run.js';
import { CLAUDE_MODEL } from '../lib/anthropic.js';
import {
    QC_COLUMNS as STUDIO_QC_COLUMNS,
    qcRequestBody,
    qcFromRecord,
    stripQcCells,
    qcColumnsFor,
    isStaleQc,
    retryNote,
    pairConflicts,
    qcEntryFromResponse,
    createQcRunner,
    exportRows,
    exportCSV,
    parseTable,
    tableToRuns,
    checkPairIntegrity,
} from '../packages/studio/src/batch/index.js';

// ── Fixtures ────────────────────────────────────────────────────────────────

const W = 72;
const H = 128;
const flat = (v) => Buffer.alloc(W * H, v);
// A frame with detail: a gradient shifted by `phase` (big diffs between phases).
const textured = (phase = 0) => {
    const b = Buffer.alloc(W * H);
    for (let i = 0; i < b.length; i++) b[i] = ((i % W) * 3 + Math.floor(i / W) * 2 + phase * 37) % 256;
    return b;
};
const movingFrames = (n = 13) => Array.from({ length: n }, (_, i) => textured(i));
const lintCheck = (code, result, evidence = `${code} ${result}`) => ({ code, result, value: null, threshold: null, evidence });

function lintFixture(overrides = {}, extra = {}) {
    const results = {
        FRAME0_EMPTY: 'pass', STATIC_OPEN: 'pass', FROZEN_SCREEN: 'pass', DEAD_TAIL: 'pass',
        NO_AUDIO: 'pass', LOUDNESS: 'pass', TRUE_PEAK: 'pass', LOOP_SEAM: 'info', ...overrides,
    };
    const checks = [...Object.entries(results).map(([code, r]) => lintCheck(code, r)), ...notRunChecks()];
    return summarize({ id: 'X', source: 'x.mp4', meta: { duration: 12, aspect: '9:16', fps: 24, width: 1080, height: 1920, has_audio: true }, pacing: { cuts: 2, cut_times: [], avg_shot_s: 4 }, checks, ...extra });
}

const vision = (code, result, confidence = 'high') => ({ code, tier: REVIEW_RULES[code].tier, result, confidence, evidence: `${code} evidence`, source: 'vision' });
function reviewFixture(overrides = {}, brandId = '') {
    const brand = getBrand(brandId);
    const rules = brand.rules.map((code) => (overrides[code] ? overrides[code] : vision(code, REVIEW_RULES[code].source === 'transcript' ? 'n/a' : 'pass')));
    return { skipped: false, brand: brand.id, rules, next_variable: 'reviewer idea', summary: 'ok' };
}

// ── Lint: threshold logic ───────────────────────────────────────────────────

test('lint: thresholds match shorts_lint.py exactly', () => {
    assert.deepEqual({ ...T, lufs_pass: [...T.lufs_pass], lufs_warn: [...T.lufs_warn] }, {
        frame0_black_mean: 22, frame0_flat_std: 7, frame0_low_std: 14, open_motion_mad: 0.8, change_mad: 4.0,
        first3s_min_changes: 3, freeze_noise: 0.003, freeze_min: 0.5, freeze_ratio_warn: 0.10, freeze_ratio_fail: 0.20,
        freeze_longest_warn: 1.5, freeze_longest_fail: 3.0, tail_fail: 1.5, tail_warn: 0.75, lufs_target: -14.0,
        lufs_pass: [-17.5, -13.0], lufs_warn: [-20.0, -11.0], lufs_silent: -50.0, tp_warn: -1.0, tp_fail: 0.0,
        seam_pass: 4.0, seam_warn: 10.0, ocr_conf: 0.5, text_floor_px: 28, scene_threshold: 0.3,
    });
});

test('lint: python rounding, thumbnail size and aspect names', () => {
    assert.equal(pyRound(40.5), 40); // banker's rounding, like Python's round()
    assert.equal(pyRound(41.5), 42);
    assert.equal(pyRound(-2.5), -2);
    assert.equal(pyRound(1.234, 2), 1.23);
    assert.deepEqual(thumbSize({ width: 640, height: 360 }), [72, 40]);
    assert.deepEqual(thumbSize({ width: 1080, height: 1920 }), [72, 128]);
    assert.deepEqual(thumbSize({ width: 1000, height: 1010 }), [72, 74]); // odd heights round up to even
    assert.equal(aspectName(1080, 1920), '9:16');
    assert.equal(aspectName(1920, 1080), '16:9');
    assert.equal(aspectName(1080, 1350), '4:5');
    assert.equal(aspectName(1000, 300), '1000x300');
});

test('lint: frame 0 black fails, flat and low-detail warn, detailed passes', () => {
    const black = evaluateOpening([flat(3), ...movingFrames(12)]).checks[0];
    assert.equal(black.code, 'FRAME0_EMPTY');
    assert.equal(black.result, 'fail');
    assert.equal(black.threshold, 22);

    assert.equal(evaluateOpening([flat(128), ...movingFrames(12)]).checks[0].result, 'warn'); // flat grey field

    const low = Buffer.alloc(W * H);
    for (let i = 0; i < low.length; i++) low[i] = 100 + (i % 2) * 20; // std 10: between 7 and 14
    const lowRes = evaluateOpening([low, ...movingFrames(12)]).checks[0];
    assert.equal(lowRes.result, 'warn');
    assert.equal(lowRes.threshold, 14);

    assert.equal(evaluateOpening(movingFrames()).checks[0].result, 'pass');
    assert.equal(evaluateOpening([]).checks[0].result, 'flag');
});

test('lint: STATIC_OPEN warns on no motion by 0.5 s or fewer than 3 changes in 3 s', () => {
    const still = Array.from({ length: 13 }, () => textured(0));
    const s1 = evaluateOpening(still).checks[1];
    assert.equal(s1.code, 'STATIC_OPEN');
    assert.equal(s1.result, 'warn');
    assert.match(s1.evidence, /nothing moves between 0 s and 0.5 s/);

    // Moves early, then holds: 2 changes only.
    const early = [textured(0), textured(1), textured(2), ...Array.from({ length: 10 }, () => textured(2))];
    const s2 = evaluateOpening(early).checks[1];
    assert.equal(s2.result, 'warn');
    assert.equal(s2.value, 2);

    assert.equal(evaluateOpening(movingFrames()).checks[1].result, 'pass');
});

test('lint: freeze spans split into mid-video freezes and the dead tail', () => {
    const log = [
        '[freezedetect @ 0x1] lavfi.freezedetect.freeze_start: 2.5',
        '[freezedetect @ 0x1] lavfi.freezedetect.freeze_duration: 1',
        '[freezedetect @ 0x1] lavfi.freezedetect.freeze_end: 3.5',
        '[freezedetect @ 0x1] lavfi.freezedetect.freeze_start: 10.2',
    ].join('\n');
    const spans = parseFreezeLog(log, 12);
    assert.deepEqual(spans, [[2.5, 3.5], [10.2, 12]]); // an open freeze runs to the end

    const [frozen, tail] = evaluateFreeze(spans, 12);
    assert.equal(frozen.code, 'FROZEN_SCREEN');
    assert.equal(frozen.result, 'pass'); // 1 s of 12 = 8%, longest 1 s
    assert.deepEqual(frozen.value, { mid_total_s: 1, ratio: 0.083, longest_mid_s: 1 });
    assert.equal(tail.code, 'DEAD_TAIL');
    assert.equal(tail.result, 'fail'); // 1.8 s >= 1.5
    assert.equal(tail.value, 1.8);

    assert.equal(evaluateFreeze([[11.0, 12]], 12)[1].result, 'warn'); // 1.0 s >= 0.75
    assert.equal(evaluateFreeze([[11.5, 12]], 12)[1].result, 'pass');
    assert.equal(evaluateFreeze([[2, 5.5]], 12)[0].result, 'fail'); // longest 3.5 > 3
    assert.equal(evaluateFreeze([[2, 3.6]], 12)[0].result, 'warn'); // longest 1.6 > 1.5, 13% frozen
    assert.equal(evaluateFreeze([[2, 3.6], [5, 6]], 12)[0].result, 'fail'); // 2.6 s of 12 = 22% > 20%
    assert.equal(evaluateFreeze([[1, 2], [3, 4], [5, 6]], 12)[0].result, 'fail'); // 25% > 20%
    assert.equal(evaluateFreeze([], 12)[1].evidence, 'last frame is moving');
});

test('lint: loudness band, true peak, silent and missing audio', () => {
    const summary = `[Parsed_ebur128_0 @ 0x1] Summary:\n\n  Integrated loudness:\n    I:         -15.8 LUFS\n    Threshold: -26.0 LUFS\n\n  True peak:\n    Peak:       -0.4 dBFS\n`;
    assert.deepEqual(parseEbur128(`t: 1 M: -20 S: -20 I: -30.0 LUFS\n${summary}`), { lufs: -15.8, truePeak: -0.4 });
    assert.deepEqual(parseEbur128('nothing'), { lufs: null, truePeak: null });

    const ok = evaluateAudio({ hasAudio: true, lufs: -15.8, truePeak: -0.4 });
    assert.deepEqual(ok.map((c) => [c.code, c.result]), [['NO_AUDIO', 'pass'], ['LOUDNESS', 'pass'], ['TRUE_PEAK', 'warn']]);
    assert.equal(evaluateAudio({ hasAudio: true, lufs: -19, truePeak: -3 })[1].result, 'warn');
    assert.match(evaluateAudio({ hasAudio: true, lufs: -27, truePeak: -3 })[1].evidence, /too quiet; normalize to -14/);
    assert.equal(evaluateAudio({ hasAudio: true, lufs: -27, truePeak: -3 })[1].result, 'fail');
    assert.equal(evaluateAudio({ hasAudio: true, lufs: -8, truePeak: 0.5 })[2].result, 'fail');
    assert.equal(evaluateAudio({ hasAudio: true, lufs: -70, truePeak: null })[0].result, 'fail'); // silent
    assert.equal(evaluateAudio({ hasAudio: true, lufs: -70, truePeak: null }, true)[0].result, 'warn');
    assert.equal(evaluateAudio({ hasAudio: false })[0].result, 'fail');
    assert.equal(evaluateAudio({ hasAudio: false }, true)[0].result, 'warn');
    assert.equal(evaluateAudio({ hasAudio: true, lufs: null })[0].result, 'flag');
});

test('lint: loop seam is info unless the clip is meant to loop', () => {
    const a = textured(0);
    assert.equal(evaluateSeam(a, textured(5), false)[0].result, 'info');
    assert.match(evaluateSeam(a, a, false)[0].evidence, /already loops cleanly/);
    assert.equal(evaluateSeam(a, a, true)[0].result, 'pass');
    assert.equal(evaluateSeam(a, textured(5), true)[0].result, 'fail');
    assert.equal(evaluateSeam(flat(0), flat(0), true)[0].result, 'fail'); // fade in/out, not a loop
    assert.equal(evaluateSeam(flat(0), flat(0), false)[0].result, 'info');
    assert.equal(evaluateSeam(a, null, true)[0].result, 'flag');
    assert.equal(evaluateSeam(a, null, false)[0].result, 'n/a');
});

test('lint: pacing info and the per-clip summary shape', () => {
    assert.deepEqual(parseSceneCuts('pts_time:1.5 x\npts_time:3.25 y', 9), { cuts: 2, cut_times: [1.5, 3.25], avg_shot_s: 3 });
    const r = lintFixture({ DEAD_TAIL: 'fail', LOUDNESS: 'warn' });
    assert.equal(r.result, 'fail');
    assert.deepEqual(r.fail_codes, ['DEAD_TAIL']);
    assert.deepEqual(r.flag_codes, ['LOUDNESS']);
    assert.deepEqual(r.not_run, ['TEXT_OUTSIDE_SAFE', 'TEXT_BELOW_FLOOR']);
    for (const c of r.checks) assert.deepEqual(Object.keys(c), ['code', 'result', 'value', 'threshold', 'evidence']);
    assert.equal(lintFixture().result, 'pass'); // info / skip do not count
});

// ── Gate: decision rules ────────────────────────────────────────────────────

test('gate: clean lint + clean review promotes; virality columns stay empty with a note', () => {
    const g = gate({ lint: lintFixture(), review: reviewFixture(), now: '2026-10-22T08:00:00Z' });
    assert.equal(g.decision, 'promote');
    assert.equal(g.qc_status, 'pass');
    assert.equal(g.next_variable, '');
    assert.deepEqual(Object.keys(g.columns), QC_COLUMNS);
    assert.equal(g.columns.virality, '');
    assert.equal(g.columns.vp_hook, '');
    assert.equal(g.columns.retention, '');
    assert.equal(g.columns.qc_run, '2026-10-22');
    assert.equal(g.columns.lint_result, 'pass');
    assert.ok(g.columns.qc_notes.includes(VIRALITY_NOTE));
});

test('gate: lint veto fails regen with the mapped next variable', () => {
    for (const [code, lever] of [['DEAD_TAIL', NEXT_VARIABLE.DEAD_TAIL], ['FRAME0_EMPTY', NEXT_VARIABLE.FRAME0_EMPTY], ['FROZEN_SCREEN', NEXT_VARIABLE.FROZEN_SCREEN], ['NO_AUDIO', NEXT_VARIABLE.NO_AUDIO], ['LOOP_SEAM', NEXT_VARIABLE.LOOP_SEAM]]) {
        const g = gate({ lint: lintFixture({ [code]: 'fail' }), review: reviewFixture() });
        assert.equal(g.decision, 'regen', code);
        assert.equal(g.qc_status, 'fail');
        assert.equal(g.columns.qc_fail_reason, code);
        assert.equal(g.next_variable, lever);
    }
    assert.equal(NEXT_VARIABLE.DEAD_TAIL, 'add stated closing action + final frame'); // scorecard-spec wording
});

test('gate: loudness / true peak never veto; they fill finish_fix', () => {
    const g = gate({ lint: lintFixture({ LOUDNESS: 'fail', TRUE_PEAK: 'warn' }), review: reviewFixture() });
    assert.equal(g.decision, 'promote');
    assert.equal(g.columns.finish_fix, 'loudnorm,limiter');
    assert.equal(g.columns.lint_codes, 'LOUDNESS,TRUE_PEAK');
    assert.equal(g.columns.lint_result, 'fail');
});

test('gate: warns, flags and advisories hold', () => {
    const tail = gate({ lint: lintFixture({ DEAD_TAIL: 'warn' }), review: reviewFixture() });
    assert.equal(tail.decision, 'hold');
    assert.equal(tail.qc_status, 'flag');
    assert.equal(tail.columns.qc_fail_reason, 'DEAD_TAIL');

    const open = gate({ lint: lintFixture({ STATIC_OPEN: 'warn' }), review: reviewFixture() });
    assert.equal(open.decision, 'hold');
    assert.equal(open.qc_status, 'pass'); // an advisory is not a Tier-A flag
    assert.equal(open.next_variable, NEXT_VARIABLE.STATIC_OPEN);

    const silentOk = gate({ lint: lintFixture({ NO_AUDIO: 'warn' }), review: reviewFixture() }); // allow_silent
    assert.equal(silentOk.decision, 'promote');

    const unmeasured = gate({ lint: lintFixture({ LOOP_SEAM: 'flag' }), review: reviewFixture() });
    assert.equal(unmeasured.decision, 'hold');
});

test('gate: review results — confident fail regens, low-confidence or unsure holds, Tier B advises', () => {
    const hand = gate({ lint: lintFixture(), review: reviewFixture({ HAND_ARTIFACT: vision('HAND_ARTIFACT', 'fail', 'medium') }) });
    assert.equal(hand.decision, 'regen');
    assert.equal(hand.next_variable, 'name + hold the prop hand');

    const lowHand = gate({ lint: lintFixture(), review: reviewFixture({ HAND_ARTIFACT: vision('HAND_ARTIFACT', 'fail', 'low') }) });
    assert.equal(lowHand.decision, 'hold');
    assert.equal(lowHand.qc_status, 'flag');

    const unsure = gate({ lint: lintFixture(), review: reviewFixture({ SAME_SEX_COUPLE: vision('SAME_SEX_COUPLE', 'unsure', 'low') }) });
    assert.equal(unsure.decision, 'hold');
    assert.equal(unsure.columns.qc_fail_reason, 'SAME_SEX_COUPLE');

    const info = gate({ lint: lintFixture(), review: reviewFixture({ UNCOMMITTED_MIDDLE: vision('UNCOMMITTED_MIDDLE', 'fail', 'medium') }) });
    assert.equal(info.decision, 'hold');
    assert.equal(info.next_variable, 'commit to REAL or SPECTACLE (pick one pole)');

    const adherence = gate({ lint: lintFixture(), review: reviewFixture({ PROMPT_ADHERENCE: vision('PROMPT_ADHERENCE', 'fail') }) });
    assert.equal(adherence.next_variable, 'reviewer idea'); // the reviewer's own suggestion

    const tierBUnsure = gate({ lint: lintFixture(), review: reviewFixture({ NO_THUMBSTOP: vision('NO_THUMBSTOP', 'unsure') }) });
    assert.equal(tierBUnsure.decision, 'promote');
});

test('gate: the veto is absolute and the dominant problem names one change', () => {
    const g = gate({
        lint: lintFixture({ DEAD_TAIL: 'fail', STATIC_OPEN: 'warn' }),
        review: reviewFixture({ SPOKEN_PLACEHOLDER: { ...vision('SPOKEN_PLACEHOLDER', 'fail'), source: 'transcript' }, NO_THUMBSTOP: vision('NO_THUMBSTOP', 'fail') }),
    });
    assert.equal(g.decision, 'regen');
    assert.equal(g.next_variable, 'tighten dialogue lock (same script, re-generate)');
    assert.deepEqual(g.columns.qc_fail_reason.split(','), ['DEAD_TAIL', 'SPOKEN_PLACEHOLDER']);
    assert.ok(g.failing.some((p) => p.code === 'NO_THUMBSTOP' && p.kind === 'advisory'));
});

test('gate: disclosure gaps hold (a human call), never regen', () => {
    const g = gate({ lint: lintFixture(), review: reviewFixture({ AI_LABEL_MISSING: vision('AI_LABEL_MISSING', 'fail') }, 'learnprompt') });
    assert.equal(g.decision, 'hold');
    assert.equal(g.next_variable, NEXT_VARIABLE.AI_LABEL_MISSING);
});

test('gate: a skipped review never promotes (compliance unverified); lint still decides regen', () => {
    const skipped = { skipped: true, reason: 'ANTHROPIC_API_KEY is not configured', rules: [] };
    const g = gate({ lint: lintFixture(), review: skipped });
    assert.equal(g.decision, 'hold');
    assert.equal(g.provisional, true);
    assert.equal(g.columns.qc_fail_reason, 'REVIEW_NOT_RUN');
    assert.match(g.columns.qc_notes, /compliance unverified: ANTHROPIC_API_KEY/);
    assert.equal(g.next_variable, '');

    assert.equal(gate({ lint: lintFixture({ FRAME0_EMPTY: 'fail' }), review: skipped }).decision, 'regen');
    // Deterministic transcript rules still count when the vision review is off.
    const tx = { ...skipped, rules: [{ code: 'SPOKEN_PLACEHOLDER', tier: 'A', result: 'fail', confidence: 'high', evidence: 'x', source: 'transcript' }] };
    assert.equal(gate({ lint: lintFixture(), review: tx }).decision, 'regen');
});

test('gate: a lint error holds with lint_result error', () => {
    const g = gate({ lint: { id: 'X', result: 'error', error: 'no video stream' }, review: reviewFixture() });
    assert.equal(g.decision, 'hold');
    assert.equal(g.columns.lint_result, 'error');
    assert.equal(g.columns.qc_fail_reason, 'LINT_ERROR');
});

// ── Brands ──────────────────────────────────────────────────────────────────

test('brands: profiles ported with their brand-specific rules', () => {
    assert.deepEqual(BRAND_IDS, ['life-safe', 'sleep-ready', 'learnprompt']);
    for (const b of Object.values(BRANDS)) {
        for (const code of b.rules) assert.ok(REVIEW_RULES[code], `${b.id}: ${code}`);
        assert.ok(b.profile.length > 200);
    }
    assert.ok(BRANDS['life-safe'].rules.includes('BLS_UNSPELLED'));
    assert.ok(!BRANDS.learnprompt.rules.includes('BLS_UNSPELLED')); // Life Safe-only
    assert.ok(BRANDS['sleep-ready'].rules.includes('BABY_FOCUS') && BRANDS['sleep-ready'].rules.includes('UNSAFE_SLEEP'));
    assert.equal(BRANDS.learnprompt.disclosure.mode, 'burned_in');
    assert.equal(BRANDS['life-safe'].disclosure.mode, 'platform_toggle');
    assert.equal(getBrand('').id, '');
    assert.equal(getBrand('nope'), null);
    assert.deepEqual(brandList().map((b) => b.id), BRAND_IDS);
});

// ── Review: request building and parsing ────────────────────────────────────

const fakeFrames = [
    { index: 0, t: 0, label: 'frame 0 (thumbnail)', media_type: 'image/jpeg', data: 'AAAA' },
    { index: 1, t: 4, label: 't=4.00s', media_type: 'image/jpeg', data: 'BBBB' },
    { index: 2, t: 12, label: 'last frame', media_type: 'image/jpeg', data: 'CCCC' },
];

test('review: frame times include frame 0 and the last frame, 6-10 frames', () => {
    const t = frameTimes(12, 8);
    assert.equal(t.length, 8);
    assert.equal(t[0], 0);
    assert.equal(t[7], 'last');
    assert.ok(t.slice(1, 7).every((x, i, a) => x > 0 && x < 12 && (i === 0 || x > a[i - 1])));
    assert.equal(frameTimes(12, 3).length, 6);
    assert.equal(frameTimes(12, 40).length, 10);
});

test('review: which rules go to the vision model', () => {
    const ls = getBrand('life-safe');
    const without = visionRules(ls, {});
    assert.ok(without.includes('HAND_ARTIFACT') && without.includes('AI_WORDING_ON_SCREEN'));
    assert.ok(!without.includes('SPOKEN_PLACEHOLDER') && !without.includes('SCRIPT_DRIFT'));
    assert.ok(!without.includes('BLS_UNSPELLED') && !without.includes('NO_DISCLOSURE_PLAN'));
    const withTx = visionRules(ls, { transcript: 'hi' });
    assert.ok(withTx.includes('SPOKEN_PLACEHOLDER') && withTx.includes('SCRIPT_DRIFT'));
    assert.ok(!withTx.includes('RUSHED_DELIVERY'));
});

test('review: request is a cheap structured-output vision call', () => {
    const brand = getBrand('sleep-ready');
    const codes = visionRules(brand, {});
    const prompt = 'A tired dad on the couch at 8pm says "She slept eleven hours." Calm room.';
    const { headers, body } = buildReviewRequest({ frames: fakeFrames, prompt, brand, transcript: '', codes, meta: { duration: 12, aspect: '9:16' } });
    assert.equal(REVIEW_MODEL, CLAUDE_MODEL);
    assert.equal(body.model, CLAUDE_MODEL);
    assert.equal(headers['anthropic-beta'], 'server-side-fallback-2026-07-01');
    assert.equal(body.fallbacks, 'default');
    assert.equal(body.output_config.effort, 'low');
    assert.equal(body.output_config.format.type, 'json_schema');
    assert.equal(body.thinking, undefined); // Opus 5.5: effort is the control
    assert.equal(body.stream, undefined);
    const schema = body.output_config.format.schema;
    assert.deepEqual(schema.properties.rules.items.properties.code.enum, codes);
    assert.equal(schema.additionalProperties, false);
    const content = body.messages[0].content;
    const images = content.filter((b) => b.type === 'image');
    assert.equal(images.length, 3);
    assert.deepEqual(images[0].source, { type: 'base64', media_type: 'image/jpeg', data: 'AAAA' });
    const last = content[content.length - 1].text;
    assert.match(last, /BABY-DEPICTION RULE/);
    assert.match(last, /Quoted dialogue in the prompt: "She slept eleven hours\."/);
    assert.match(last, /No transcript is available/);
    assert.match(last, new RegExp(`Judge exactly these rules: ${codes.join(', ')}`));
    assert.equal(buildReviewRequest({ frames: fakeFrames, prompt, brand, codes, meta: {}, effort: 'max' }).body.output_config.effort, 'low');
    assert.equal(buildReviewRequest({ frames: fakeFrames, prompt, brand, codes, meta: {}, effort: 'medium' }).body.output_config.effort, 'medium');
});

const reply = (obj, extra = {}) => ({ stop_reason: 'end_turn', content: [{ type: 'text', text: JSON.stringify(obj) }], ...extra });

test('review: parses replies, fills missing rules as unsure, drops unknown codes', () => {
    const codes = ['HAND_ARTIFACT', 'GARBLED_TEXT', 'NO_THUMBSTOP'];
    const parsed = parseReviewReply(reply({
        rules: [
            { code: 'HAND_ARTIFACT', result: 'fail', confidence: 'medium', evidence: 'frame 3: six fingers on the left hand' },
            { code: 'NO_THUMBSTOP', result: 'pass', confidence: 'high', evidence: 'frame 1 is a strong close-up' },
            { code: 'MADE_UP', result: 'fail', confidence: 'high', evidence: 'x' },
            { code: 'HAND_ARTIFACT', result: 'pass', confidence: 'high', evidence: 'duplicate ignored' },
        ],
        next_variable: 'name + hold the prop hand',
        summary: 'Extra finger in frame 3.',
    }), codes);
    assert.deepEqual(parsed.rules.map((r) => [r.code, r.result, r.source]), [
        ['HAND_ARTIFACT', 'fail', 'vision'], ['GARBLED_TEXT', 'unsure', 'vision'], ['NO_THUMBSTOP', 'pass', 'vision'],
    ]);
    assert.equal(parsed.rules[0].tier, 'A');
    assert.equal(parsed.rules[2].tier, 'B');
    assert.equal(parsed.next_variable, 'name + hold the prop hand');

    assert.throws(() => parseReviewReply({ stop_reason: 'refusal', content: [] }, codes), ReviewError);
    assert.throws(() => parseReviewReply({ stop_reason: 'max_tokens', content: [{ type: 'text', text: '{' }] }, codes), /ran out of room/);
    assert.throws(() => parseReviewReply(reply('nope'), codes), /no rules/);
    assert.throws(() => parseReviewReply({ stop_reason: 'end_turn', content: [{ type: 'text', text: 'not json' }] }, codes), /not valid JSON/);
});

test('review: deterministic transcript and plan checks', () => {
    const ls = getBrand('life-safe');
    const by = (list) => Object.fromEntries(list.map((r) => [r.code, r]));

    const none = by(deterministicChecks({ brand: ls, transcript: '', duration: 12, disclosure: '' }));
    assert.equal(none.SPOKEN_PLACEHOLDER.result, 'n/a'); // skipped without a transcript
    assert.equal(none.BLS_UNSPELLED.result, 'n/a');
    assert.equal(none.RUSHED_DELIVERY.result, 'n/a');
    assert.equal(none.NO_DISCLOSURE_PLAN.result, 'unsure');

    const bad = by(deterministicChecks({ brand: ls, transcript: 'I took the bliss course. Check out [PRODUCT NAME] today!', duration: 12, disclosure: 'Meta AI toggle ON' }));
    assert.equal(bad.SPOKEN_PLACEHOLDER.result, 'fail');
    assert.match(bad.SPOKEN_PLACEHOLDER.evidence, /PRODUCT NAME/);
    assert.equal(bad.BLS_UNSPELLED.result, 'fail');
    assert.equal(bad.NO_DISCLOSURE_PLAN.result, 'pass');

    const good = by(deterministicChecks({ brand: ls, transcript: '[music] I took B-L-S last week and I felt ready.', duration: 12 }));
    assert.equal(good.SPOKEN_PLACEHOLDER.result, 'pass'); // stage directions are not placeholders
    assert.equal(good.BLS_UNSPELLED.result, 'pass');
    assert.equal(by(deterministicChecks({ brand: ls, transcript: 'I took BLS', duration: 12 })).BLS_UNSPELLED.result, 'unsure');

    const rushed = by(deterministicChecks({ brand: ls, transcript: Array(40).fill('word').join(' '), duration: 12 }));
    assert.equal(rushed.RUSHED_DELIVERY.result, 'fail'); // 3.33 w/s is a lower bound
    const borderline = by(deterministicChecks({ brand: ls, transcript: Array(34).fill('word').join(' '), duration: 12 }));
    assert.equal(borderline.RUSHED_DELIVERY.result, 'unsure');

    const lp = by(deterministicChecks({ brand: getBrand('learnprompt'), transcript: 'B L S', duration: 12 }));
    assert.equal(lp.BLS_UNSPELLED, undefined); // not a learnprompt rule
    assert.deepEqual(quotedLines('says "one two three" then “four five”'), ['one two three', 'four five']);
});

test('review: merge keeps the worst verdict per rule', () => {
    const det = [{ code: 'SPOKEN_PLACEHOLDER', tier: 'A', result: 'fail', confidence: 'high', evidence: 'said [PRODUCT NAME]', source: 'transcript' }];
    const vis = [{ code: 'SPOKEN_PLACEHOLDER', tier: 'A', result: 'pass', confidence: 'medium', evidence: 'looks fine', source: 'vision' }];
    const merged = mergeRules(vis, det);
    assert.equal(merged.length, 1);
    assert.equal(merged[0].result, 'fail');
    assert.equal(merged[0].source, 'transcript');
});

test('review: reviewClip without a key is skipped with a reason; with a mocked send it merges', async () => {
    const meta = { duration: 12, aspect: '9:16', has_audio: true };
    const off = await reviewClip({ file: '/nope.mp4', meta, dir: tmpdir(), brandId: 'life-safe', transcript: 'say [PRODUCT NAME]' });
    assert.equal(off.skipped, true);
    assert.match(off.reason, /ANTHROPIC_API_KEY/);
    assert.equal(off.rules.find((r) => r.code === 'SPOKEN_PLACEHOLDER').result, 'fail');

    const unknown = await reviewClip({ file: '/nope.mp4', meta, dir: tmpdir(), brandId: 'acme' });
    assert.equal(unknown.skipped, true);
});

// ── B1 flags: other brand, source person kept, brand missing, CTA late ──────

const B1_CODES = ['OTHER_BRAND_ON_SCREEN', 'SOURCE_PERSON_KEPT', 'BRAND_MISSING', 'CTA_LATE'];

test('b1 flags: codes, tiers, brand wiring and next variables', () => {
    assert.equal(REVIEW_RULES.OTHER_BRAND_ON_SCREEN.tier, 'A');
    assert.equal(REVIEW_RULES.SOURCE_PERSON_KEPT.tier, 'A');
    assert.equal(REVIEW_RULES.BRAND_MISSING.tier, 'B'); // warnings: hold, never regen
    assert.equal(REVIEW_RULES.CTA_LATE.tier, 'B');
    for (const code of B1_CODES) {
        assert.equal(REVIEW_RULES[code].source, 'frames', code);
        assert.ok(NEXT_VARIABLE[code], `${code}: next variable`);
    }
    for (const b of Object.values(BRANDS)) {
        for (const code of B1_CODES) assert.ok(b.rules.includes(code), `${b.id}: ${code}`);
    }
    const generic = getBrand('');
    assert.ok(generic.rules.includes('OTHER_BRAND_ON_SCREEN') && generic.rules.includes('SOURCE_PERSON_KEPT'));
    assert.ok(!generic.rules.includes('BRAND_MISSING') && !generic.rules.includes('CTA_LATE')); // no brand to miss
});

test('b1 flags: final-cut rules only on a finished cut, source-person only on a recreate remix', () => {
    const ls = getBrand('life-safe');
    const raw = visionRules(ls, {});
    assert.ok(raw.includes('OTHER_BRAND_ON_SCREEN'));
    for (const code of ['SOURCE_PERSON_KEPT', 'BRAND_MISSING', 'CTA_LATE']) assert.ok(!raw.includes(code), code);
    const final = visionRules(ls, { finalCut: true });
    assert.ok(final.includes('BRAND_MISSING') && final.includes('CTA_LATE'));
    assert.ok(!final.includes('SOURCE_PERSON_KEPT'));
    assert.ok(visionRules(ls, { remix: 'recreate' }).includes('SOURCE_PERSON_KEPT'));
    assert.ok(!visionRules(ls, { remix: 'format' }).includes('SOURCE_PERSON_KEPT')); // no source footage used
});

test('b1 flags: the request tells the reviewer about the cut, the remix and the brand site', () => {
    const brand = getBrand('life-safe');
    const codes = visionRules(brand, { finalCut: true, remix: 'recreate' });
    const { body } = buildReviewRequest({ frames: fakeFrames, prompt: 'p', brand, codes, meta: { duration: 12 }, finalCut: true, remix: 'recreate' });
    const last = body.messages[0].content.at(-1).text;
    assert.match(last, /Brand site \(the booking call to action points here\): lifesafe\.ca/);
    assert.match(last, /This is a finished cut/);
    assert.match(last, /recreates the shots and timing of a source video/);
    for (const code of B1_CODES) assert.match(body.system, new RegExp(`- ${code}:`));
    // The product a prompt features (e.g. a UGC product reference) is never "another brand".
    assert.match(body.system, /The product or brand the prompt itself features .* is the clip's own brand and passes/);
    assert.deepEqual(body.output_config.format.schema.properties.rules.items.properties.code.enum, codes);
    const plain = buildReviewRequest({ frames: fakeFrames, prompt: 'p', brand, codes: visionRules(brand, {}), meta: {} }).body.messages[0].content.at(-1).text;
    assert.ok(!/finished cut|remix/.test(plain));
});

test('b1 flags: gate — another brand regens, an unsure source person holds, a missing or late CTA advises', () => {
    const other = gate({ lint: lintFixture(), review: reviewFixture({ OTHER_BRAND_ON_SCREEN: vision('OTHER_BRAND_ON_SCREEN', 'fail', 'medium') }, 'life-safe') });
    assert.equal(other.decision, 'regen');
    assert.equal(other.next_variable, NEXT_VARIABLE.OTHER_BRAND_ON_SCREEN);

    const person = gate({ lint: lintFixture(), review: reviewFixture({ SOURCE_PERSON_KEPT: vision('SOURCE_PERSON_KEPT', 'unsure', 'low') }, 'life-safe') });
    assert.equal(person.decision, 'hold');
    assert.equal(person.qc_status, 'flag');
    assert.equal(person.columns.qc_fail_reason, 'SOURCE_PERSON_KEPT');

    const kept = gate({ lint: lintFixture(), review: reviewFixture({ SOURCE_PERSON_KEPT: vision('SOURCE_PERSON_KEPT', 'fail', 'high') }, 'life-safe') });
    assert.equal(kept.decision, 'regen');
    assert.equal(kept.next_variable, NEXT_VARIABLE.SOURCE_PERSON_KEPT);

    for (const code of ['BRAND_MISSING', 'CTA_LATE']) {
        const g = gate({ lint: lintFixture(), review: reviewFixture({ [code]: vision(code, 'fail', 'high') }, 'life-safe') });
        assert.equal(g.decision, 'hold', code);
        assert.equal(g.qc_status, 'pass', code); // an advisory, not a Tier-A flag
        assert.equal(g.next_variable, NEXT_VARIABLE[code]);
    }
});

test('b1 flags: QC input and batch rows carry final_cut and remix', () => {
    const input = validateQcInput({ url: 'https://x.com/a.mp4', final_cut: true, remix: 'recreate' });
    assert.equal(input.finalCut, true);
    assert.equal(input.remix, 'recreate');
    assert.equal(validateQcInput({ url: 'https://x.com/a.mp4', remix: 'none' }).remix, '');
    assert.match(validateQcInput({ url: 'https://x.com/a.mp4', remix: 'copy' }).error, /remix must be/);
    assert.match(validateQcInput({ url: 'https://x.com/a.mp4', final_cut: 'yes' }).error, /final_cut must be true or false/);

    const body = qcRequestBody({ columns: ['id', 'final_cut', 'Remix'], record: { id: 'a', final_cut: 'yes', Remix: 'Recreate' }, run: { id: 'a', params: { prompt: 'P' } }, url: 'https://a/b.mp4', brand: 'life-safe' });
    assert.equal(body.final_cut, true);
    assert.equal(body.remix, 'recreate');
    const none = qcRequestBody({ columns: ['id', 'remix'], record: { id: 'a', remix: 'whatever' }, run: { id: 'a', params: {} }, url: 'https://a/b.mp4', brand: '' });
    assert.equal(none.final_cut, undefined);
    assert.equal(none.remix, undefined);
});

// ── Input, slot ─────────────────────────────────────────────────────────────

test('input: https only; http://localhost only outside production; private hosts refused', () => {
    assert.equal(mediaUrlProblem('https://v3.fal.media/files/x.mp4', { nodeEnv: 'production' }), null);
    assert.match(mediaUrlProblem('http://v3.fal.media/x.mp4', { nodeEnv: 'production' }), /https/);
    assert.equal(mediaUrlProblem('http://localhost:3199/a.mp4', { nodeEnv: 'development' }), null);
    assert.equal(mediaUrlProblem('http://127.0.0.1:3199/a.mp4', { nodeEnv: 'test' }), null);
    assert.match(mediaUrlProblem('http://localhost:3199/a.mp4', { nodeEnv: 'production' }), /https/);
    assert.match(mediaUrlProblem('https://localhost/a.mp4', { nodeEnv: 'production' }), /private or local/);
    assert.match(mediaUrlProblem('https://169.254.169.254/latest', { nodeEnv: 'production' }), /private/);
    assert.match(mediaUrlProblem('https://10.0.0.4/a.mp4', { nodeEnv: 'production' }), /private/);
    assert.match(mediaUrlProblem('https://[::1]/a.mp4', { nodeEnv: 'production' }), /private/);
    assert.match(mediaUrlProblem('file:///etc/passwd', { nodeEnv: 'development' }), /https/);
    assert.match(mediaUrlProblem('https://u:p@x.com/a.mp4', {}), /credentials/);
    assert.match(mediaUrlProblem('', {}), /required/);
});

test('input: body validation', () => {
    const ok = validateQcInput({ url: 'https://x.com/a.mp4', prompt: ' p ', brand: 'life-safe', loop: true, transcript: 't' }, { nodeEnv: 'production' });
    assert.deepEqual(ok, { url: 'https://x.com/a.mp4', prompt: 'p', transcript: 't', disclosure: '', id: 'clip', brand: 'life-safe', loop: true, allowSilent: false, finalCut: false, remix: '' });
    assert.equal(validateQcInput({ url: 'https://x.com/a.mp4', brand: 'none' }).brand, '');
    assert.match(validateQcInput({ url: 'https://x.com/a.mp4', brand: 'acme' }).error, /brand must be one of/);
    assert.match(validateQcInput({ url: 'https://x.com/a.mp4', loop: 'yes' }).error, /loop must be true or false/);
    assert.match(validateQcInput({ url: 'https://x.com/a.mp4', prompt: 5 }).error, /prompt must be a string/);
    assert.match(validateQcInput({ url: 'https://x.com/a.mp4', transcript: 'x'.repeat(20001) }).error, /longer than/);
    assert.match(validateQcInput([]).error, /JSON object/);
    assert.match(validateQcInput({}).error, /url is required/);
});

test('input: download follows safe redirects, refuses unsafe ones and caps size', async () => {
    const dir = await mkdtemp(path.join(tmpdir(), 'qc-test-'));
    try {
        const calls = [];
        const fake = async (url) => {
            calls.push(url);
            if (url.endsWith('/start')) return new Response(null, { status: 302, headers: { location: '/clip.mp4' } });
            if (url.endsWith('/evil')) return new Response(null, { status: 302, headers: { location: 'http://169.254.169.254/x' } });
            if (url.endsWith('/big.mp4')) return new Response(new Uint8Array(2048), { headers: { 'content-type': 'video/mp4' } });
            if (url.endsWith('/page')) return new Response('<html>', { headers: { 'content-type': 'text/html' } });
            return new Response(new Uint8Array(100), { headers: { 'content-type': 'video/mp4' } });
        };
        const got = await fetchMedia('https://cdn.example.com/start', dir, { fetchImpl: fake, nodeEnv: 'production' });
        assert.equal(got.bytes, 100);
        assert.deepEqual(calls, ['https://cdn.example.com/start', 'https://cdn.example.com/clip.mp4']);
        await assert.rejects(fetchMedia('https://cdn.example.com/evil', dir, { fetchImpl: fake, nodeEnv: 'production' }), /redirect refused/);
        await assert.rejects(fetchMedia('https://cdn.example.com/big.mp4', dir, { fetchImpl: fake, maxBytes: 1000 }), (e) => e.status === 413);
        await assert.rejects(fetchMedia('https://cdn.example.com/page', dir, { fetchImpl: fake }), /not a video/);
    } finally {
        await rm(dir, { recursive: true, force: true });
    }
});

test('slot: one at a time, a short queue, then refusals', async () => {
    const slot = createSlot({ concurrency: 1, maxWaiting: 1 });
    const r1 = await slot.acquire();
    const p2 = slot.acquire();
    assert.equal(slot.waiting, 1);
    assert.equal(slot.acquire(), null); // queue full -> caller answers 429
    let got2 = false;
    p2.then(() => {
        got2 = true;
    });
    await Promise.resolve();
    assert.equal(got2, false);
    r1();
    r1(); // releasing twice is harmless
    const r2 = await p2;
    assert.equal(slot.active, 1);
    r2();
    assert.equal(slot.active, 0);
});

// ── Batch: tracker columns, round trip, runner ──────────────────────────────

test('batch qc: studio column list matches the gate and the skill', () => {
    assert.deepEqual([...STUDIO_QC_COLUMNS], [...QC_COLUMNS]);
    for (const name of ['qc_status', 'qc_fail_reason', 'virality', 'vp_hook', 'retention', 'decision', 'lint_result', 'lint_codes', 'finish_fix', 'next_variable', 'qc_run']) {
        assert.ok(QC_COLUMNS.includes(name), name);
    }
    assert.ok(!QC_COLUMNS.includes('hook')); // vp_hook never clobbers the creative hook column
});

test('batch qc: request body from a finished row', () => {
    const columns = ['id', 'subject', 'Loop', 'transcript', 'disclosure'];
    const record = { id: 'LS-P01-A', subject: 'nurse', Loop: 'yes', transcript: 'hello', disclosure: 'Meta toggle' };
    const body = qcRequestBody({ columns, record, run: { id: 'LS-P01-A', params: { prompt: 'P' } }, url: 'https://v3.fal.media/a.mp4', brand: 'life-safe' });
    assert.deepEqual(body, { url: 'https://v3.fal.media/a.mp4', id: 'LS-P01-A', prompt: 'P', brand: 'life-safe', loop: true, transcript: 'hello', disclosure: 'Meta toggle' });
    const plain = qcRequestBody({ columns: ['id'], record: { id: 'x' }, run: { id: 'x', params: {} }, url: 'https://a/b.mp4', brand: '' });
    assert.equal(plain.brand, undefined);
    assert.equal(plain.loop, undefined);
});

test('batch qc: tracker round trip keeps every column, writes QC columns, restores on import', () => {
    const columns = ['id', 'pair_id', 'arm', 'hook', 'notes', 'status', 'result_url'];
    const records = [
        { id: 'P01-A', pair_id: 'P01', arm: 'A', hook: 'question', notes: 'keep me', status: 'done', result_url: 'https://v3.fal.media/a.mp4' },
        { id: 'P01-B', pair_id: 'P01', arm: 'B', hook: 'stat', notes: '', status: 'done', result_url: 'https://v3.fal.media/b.mp4' },
    ];
    const results = [
        { status: 'done', url: 'https://v3.fal.media/a.mp4' },
        { status: 'done', url: 'https://v3.fal.media/b.mp4' },
    ];
    const g = gate({ lint: lintFixture({ DEAD_TAIL: 'fail' }), review: reviewFixture(), now: '2026-10-22' });
    const entry = qcEntryFromResponse({ lint: { ...lintFixture(), thresholds: T }, review: reviewFixture(), decision: g, columns: g.columns }, results[0].url);
    assert.equal(entry.decision, 'regen');
    assert.equal(entry.detail.lint.thresholds, undefined); // not persisted per row

    const qc = [qcColumnsFor(entry, results[0].url), null];
    const rows = exportRows({ columns, records, results, qc });
    const header = rows[0];
    assert.deepEqual(header.slice(0, columns.length), columns); // original columns, original order
    assert.deepEqual(header.slice(-QC_COLUMNS.length), QC_COLUMNS); // QC columns appended
    const a = Object.fromEntries(header.map((h, i) => [h, rows[1][i]]));
    assert.equal(a.hook, 'question'); // creative hook untouched
    assert.equal(a.notes, 'keep me');
    assert.equal(a.status, 'done'); // slate-runner status not clobbered
    assert.equal(a.decision, 'regen');
    assert.equal(a.qc_fail_reason, 'DEAD_TAIL');
    assert.equal(a.next_variable, 'add stated closing action + final frame');
    assert.equal(a.virality, '');
    const b = Object.fromEntries(header.map((h, i) => [h, rows[2][i]]));
    assert.equal(b.decision, ''); // not QC'd

    // Import the CSV back: QC columns are metadata for the run, restored as QC state.
    const table = parseTable(exportCSV({ columns, records, results, qc }));
    const { runs } = tableToRuns({ id: 'p', name: 'p', category: 'video', kind: 't2v', model: 'none', template: 'x', slots: [] }, table.columns, table.records);
    const restored = qcFromRecord(table.columns, table.records[0], runs[0].state?.url);
    assert.equal(restored.decision, 'regen');
    assert.equal(restored.restored, true);
    assert.equal(restored.url, 'https://v3.fal.media/a.mp4');
    assert.equal(restored.columns.qc_run, '2026-10-22');
    assert.equal(qcFromRecord(table.columns, table.records[1], null), null);
    const stripped = stripQcCells(table.columns, table.records[0]);
    assert.equal(stripped.decision, '');
    assert.equal(stripped.hook, 'question');

    // Re-export after import: same QC values, same header.
    const again = exportRows({ columns: table.columns, records: table.records.map((r) => stripQcCells(table.columns, r)), results, qc: [qcColumnsFor(restored, results[0].url), null] });
    assert.deepEqual(again[0], header);
    assert.deepEqual(again[1], rows[1]);

    // The arms differ in hook (the tested variable) and in their QC verdicts;
    // QC columns never count as a second differing variable.
    assert.deepEqual(checkPairIntegrity(table.columns, table.records), []);
});

test('batch qc: stale verdicts, retry note and pair conflicts', () => {
    const entry = { status: 'done', url: 'https://a/1.mp4', decision: 'hold', columns: { decision: 'hold', qc_fail_reason: 'HAND_ARTIFACT', next_variable: 'name + hold the prop hand' } };
    assert.equal(qcColumnsFor(entry, 'https://a/1.mp4'), entry.columns);
    assert.equal(qcColumnsFor(entry, 'https://a/2.mp4'), null); // re-generated: stale
    assert.equal(isStaleQc(entry, 'https://a/2.mp4'), true);
    assert.equal(qcColumnsFor({ ...entry, status: 'running' }, 'https://a/1.mp4'), null);
    assert.equal(retryNote(entry.columns, '2026-10-22T09:00:00Z'), '2026-10-22 hold (HAND_ARTIFACT): change name + hold the prop hand');
    const cols = ['id', 'pair_id'];
    const recs = [{ id: 'a', pair_id: 'P1' }, { id: 'b', pair_id: 'P1' }, { id: 'c', pair_id: 'P2' }, { id: 'd', pair_id: 'P2' }];
    assert.deepEqual(pairConflicts(cols, recs, ['promote', 'promote', 'promote', 'regen']), [{ pairId: 'P1', count: 2 }]);
});

test('batch qc: runner respects concurrency, records failures, cancels queued', async () => {
    let active = 0;
    let peak = 0;
    const resolvers = [];
    const updates = [];
    const runner = createQcRunner({
        concurrency: 5, // clamped to 2
        run: (payload) => new Promise((resolve, reject) => {
            active++;
            peak = Math.max(peak, active);
            resolvers.push(() => {
                active--;
                if (payload.fail) reject(new Error('QC failed (502)'));
                else resolve({ ok: payload.n });
            });
        }),
        onUpdate: (u) => updates.push(`${u.id}:${u.status}`),
    });
    runner.add([{ id: 'a', payload: { n: 1 } }, { id: 'b', payload: { fail: true } }, { id: 'c', payload: { n: 3 } }, { id: 'd', payload: { n: 4 } }]);
    await new Promise((r) => setTimeout(r, 0));
    assert.equal(peak, 2);
    assert.deepEqual(runner.counts(), { queued: 2, running: 2, done: 0, failed: 0, cancelled: 0 });
    resolvers.shift()();
    resolvers.shift()();
    await new Promise((r) => setTimeout(r, 0));
    runner.cancel(); // d is still queued? c and d start once a and b finish
    resolvers.forEach((f) => f());
    await new Promise((r) => setTimeout(r, 0));
    const c = runner.counts();
    assert.equal(c.failed, 1);
    assert.equal(c.done + c.cancelled, 3);
    assert.ok(updates.includes('b:failed'));
    assert.equal(peak, 2);
    assert.equal(runner.busy, false);
});

// ── Integration: synthetic clips through ffmpeg ─────────────────────────────

const hasFfmpeg = spawnSync('ffmpeg', ['-version']).status === 0 && spawnSync('ffprobe', ['-version']).status === 0;

function render(dir, name, args) {
    const out = path.join(dir, name);
    const r = spawnSync('ffmpeg', ['-v', 'error', '-y', ...args, '-c:v', 'libx264', '-pix_fmt', 'yuv420p', ...(args.includes('anullsrc=r=48000:cl=stereo') || args.some((a) => a.startsWith('sine')) ? ['-c:a', 'aac'] : []), out]);
    if (r.status !== 0) throw new Error(r.stderr.toString());
    return out;
}

const V = 'testsrc2=s=360x640:r=24:d=5,scroll=v=0.01:h=0.007';
const A = 'sine=frequency=440:duration=5,volume=7dB';
const codesWith = (r, result) => r.checks.filter((c) => c.result === result).map((c) => c.code);

test('integration: lint codes fire on synthetic clips', { skip: !hasFfmpeg && 'ffmpeg not installed', timeout: 120_000 }, async () => {
    const dir = await mkdtemp(path.join(tmpdir(), 'qc-clips-'));
    try {
        const clips = {
            normal: render(dir, 'normal.mp4', ['-f', 'lavfi', '-i', V, '-f', 'lavfi', '-i', A, '-shortest']),
            black0: render(dir, 'black0.mp4', ['-f', 'lavfi', '-i', `${V},drawbox=c=black:t=fill:enable='lt(t,0.3)'`, '-f', 'lavfi', '-i', A, '-shortest']),
            frozentail: render(dir, 'frozentail.mp4', ['-f', 'lavfi', '-i', 'testsrc2=s=360x640:r=24:d=3,scroll=v=0.01:h=0.007,tpad=stop_mode=clone:stop_duration=2', '-f', 'lavfi', '-i', A, '-shortest']),
            frozenmid: render(dir, 'frozenmid.mp4', ['-f', 'lavfi', '-i', 'testsrc2=s=360x640:r=24:d=8,scroll=v=0.01:h=0.007', '-f', 'lavfi', '-i', 'sine=frequency=440:duration=8,volume=7dB',
                '-filter_complex', '[0:v]trim=0:1.5,setpts=PTS-STARTPTS,tpad=stop_mode=clone:stop_duration=4[a];[0:v]trim=4:6,setpts=PTS-STARTPTS[b];[a][b]concat=n=2:v=1[v]', '-map', '[v]', '-map', '1:a', '-shortest']),
            silent: render(dir, 'silent.mp4', ['-f', 'lavfi', '-i', V, '-f', 'lavfi', '-i', 'anullsrc=r=48000:cl=stereo', '-t', '5']),
            noaudio: render(dir, 'noaudio.mp4', ['-f', 'lavfi', '-i', V]),
        };
        const r = {};
        for (const [name, file] of Object.entries(clips)) r[name] = await lintFile(file, { id: name });

        assert.equal(r.normal.result, 'pass', JSON.stringify(r.normal.checks));
        assert.equal(r.normal.probe.aspect, '9:16');
        assert.equal(r.normal.probe.duration, 5);
        assert.equal(r.normal.pacing.cuts, 0);
        assert.deepEqual(r.normal.not_run, ['TEXT_OUTSIDE_SAFE', 'TEXT_BELOW_FLOOR']);

        assert.deepEqual(r.black0.fail_codes, ['FRAME0_EMPTY']);
        assert.match(r.black0.checks[0].evidence, /frame 0 is black/);
        assert.deepEqual(r.frozentail.fail_codes, ['DEAD_TAIL']);
        assert.ok(r.frozentail.checks.find((c) => c.code === 'DEAD_TAIL').value >= 1.5);
        assert.deepEqual(r.frozenmid.fail_codes, ['FROZEN_SCREEN']);
        assert.deepEqual(codesWith(r.silent, 'fail'), ['NO_AUDIO']);
        assert.match(r.silent.checks.find((c) => c.code === 'NO_AUDIO').evidence, /silent/);
        assert.deepEqual(codesWith(r.noaudio, 'fail'), ['NO_AUDIO']);
        assert.equal((await lintFile(clips.noaudio, { allowSilent: true })).result, 'warn');

        const looped = await lintFile(clips.normal, { loop: true });
        assert.deepEqual(looped.fail_codes, ['LOOP_SEAM']);

        assert.equal(gate({ lint: r.frozentail, review: reviewFixture() }).decision, 'regen');
        assert.equal(gate({ lint: r.normal, review: reviewFixture() }).decision, 'promote');

        const broken = path.join(dir, 'broken.mp4');
        // Not `sh -c 'echo > path'`: on Windows the shell ate the backslashes
        // and wrote a mangled C:Users…broken.mp4 into the repo root.
        await writeFile(broken, 'nope\n');
        assert.equal((await lintFile(broken)).result, 'error');

        // Vision review over real frames with a mocked Claude reply.
        let sent;
        const review = await reviewClip({
            file: clips.normal,
            meta: r.normal.probe,
            dir,
            brandId: 'learnprompt',
            prompt: 'A creator at a desk says "I built it myself."',
            send: async (req) => {
                sent = req;
                const codes = req.body.output_config.format.schema.properties.rules.items.properties.code.enum;
                return reply({ rules: codes.map((code) => ({ code, result: code === 'AI_LABEL_MISSING' ? 'fail' : 'pass', confidence: 'high', evidence: 'frame 2' })), next_variable: '', summary: 'fine' });
            },
        });
        const images = sent.body.messages[0].content.filter((b) => b.type === 'image');
        assert.equal(images.length, 8);
        assert.ok(images.every((b) => b.source.media_type === 'image/jpeg' && b.source.data.length > 100));
        assert.deepEqual(review.frames.map((f) => f.label).slice(0, 1), ['frame 0 (thumbnail)']);
        assert.equal(review.frames.at(-1).label, 'last frame');
        assert.equal(review.skipped, false);
        assert.equal(gate({ lint: r.normal, review }).decision, 'hold'); // learnprompt: label missing + no disclosure plan
    } finally {
        await rm(dir, { recursive: true, force: true });
    }
});

test('integration: runQc downloads, lints, skips review without a key and cleans up', { skip: !hasFfmpeg && 'ffmpeg not installed', timeout: 120_000 }, async () => {
    const dir = await mkdtemp(path.join(tmpdir(), 'qc-run-'));
    try {
        const file = render(dir, 'tail.mp4', ['-f', 'lavfi', '-i', 'testsrc2=s=360x640:r=24:d=3,scroll=v=0.01:h=0.007,tpad=stop_mode=clone:stop_duration=2', '-f', 'lavfi', '-i', A, '-shortest']);
        const size = (await stat(file)).size;
        const fetchImpl = async () => new Response(Readable.toWeb(createReadStream(file)), { headers: { 'content-type': 'video/mp4', 'content-length': String(size) } });
        const before = new Set((await readdir(tmpdir())).filter((n) => n.startsWith('studio-qc-')));
        const input = validateQcInput({ url: 'https://cdn.example.com/tail.mp4', brand: 'life-safe', id: 'LS-1' }, { nodeEnv: 'production' });
        const out = await runQc(input, { apiKey: '', fetchImpl, now: '2026-10-22T00:00:00Z' });
        const after = (await readdir(tmpdir())).filter((n) => n.startsWith('studio-qc-') && !before.has(n));
        assert.deepEqual(after, []); // temp dir removed
        assert.equal(out.id, 'LS-1');
        assert.equal(out.review.skipped, true);
        assert.equal(out.lint.fail_codes[0], 'DEAD_TAIL');
        assert.equal(out.lint.thresholds.tail_fail, 1.5);
        assert.equal(out.decision.decision, 'regen');
        assert.equal(out.columns.decision, 'regen');
        assert.equal(out.columns.next_variable, 'add stated closing action + final frame');

        // final_cut / remix reach the reviewer through runQc -> reviewClip -> visionRules.
        let codes;
        const send = async (req) => {
            codes = req.body.output_config.format.schema.properties.rules.items.properties.code.enum;
            return reply({ rules: codes.map((code) => ({ code, result: 'pass', confidence: 'high', evidence: 'ok' })), next_variable: '', summary: 'ok' });
        };
        const remixInput = validateQcInput({ url: 'https://cdn.example.com/tail.mp4', brand: 'life-safe', final_cut: true, remix: 'recreate' }, { nodeEnv: 'production' });
        await runQc(remixInput, { fetchImpl, send });
        for (const code of ['SOURCE_PERSON_KEPT', 'BRAND_MISSING', 'CTA_LATE', 'OTHER_BRAND_ON_SCREEN']) assert.ok(codes.includes(code), code);
        await runQc(input, { fetchImpl, send });
        for (const code of ['SOURCE_PERSON_KEPT', 'BRAND_MISSING', 'CTA_LATE']) assert.ok(!codes.includes(code), code);

        const notVideo = async () => new Response(new Uint8Array([1, 2, 3]), { headers: { 'content-type': 'video/mp4' } });
        await assert.rejects(runQc(input, { fetchImpl: notVideo }), (e) => e.status === 422 && /not a readable video/.test(e.message));
    } finally {
        await rm(dir, { recursive: true, force: true });
    }
});

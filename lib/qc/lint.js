// Craft lint: a Node port of qc-gate's scripts/shorts_lint.py (the ffmpeg-
// measurable checks), with the SAME thresholds, codes and per-check JSON shape
// ({ code, result, value, threshold, evidence }).
//
//   FRAME0_EMPTY   frame 0 is black / blank (it is the autoplay thumbnail)
//   STATIC_OPEN    nothing moves by 0.5 s / too few state changes in the first 3 s
//   FROZEN_SCREEN  total frozen time and longest mid-video freeze (freezedetect)
//   DEAD_TAIL      a freeze running into the last frame
//   NO_AUDIO       no audio stream, or a silent one
//   LOUDNESS       integrated loudness vs the -14 LUFS target (EBU R128)
//   TRUE_PEAK      true peak vs -1 dBTP
//   LOOP_SEAM      last frame vs frame 0 (enforced only with loop)
// Plus info only: duration, aspect, fps, cut count and average shot length.
//
// Not ported: TEXT_OUTSIDE_SAFE / TEXT_BELOW_FLOOR need the script's macOS
// Vision OCR helper; they are reported with result "skip" ("not run").
//
// Result values are the script's own: pass | warn | flag | fail | info | n/a,
// plus "skip" for checks this port does not run. The measurement code is split
// from the pure threshold logic (evaluate*) so the thresholds are testable.
// Keep T in step with shorts_lint.py's T table (and shorts-house-style).

import { ffmpeg, probe as ffprobeJson } from '../media/ffmpeg.js';

export const T = Object.freeze({
    frame0_black_mean: 22, // mean luma (0-255) below this + low detail = black opener
    frame0_flat_std: 7, // luma std-dev below this = blank/flat frame (warn; black = fail)
    frame0_low_std: 14, // below this = low-detail frame 0 (warn)
    open_motion_mad: 0.8, // mean abs luma diff 0 s -> 0.5 s below this = nothing moved
    change_mad: 4.0, // a 0.25 s step with diff above this counts as a visual change
    first3s_min_changes: 3, // fewer changes than this in the first 3 s = slow hook
    freeze_noise: 0.003, // freezedetect noise tolerance
    freeze_min: 0.5, // freezes shorter than this (s) are ignored
    freeze_ratio_warn: 0.10, // mid-video frozen share (tail excluded)
    freeze_ratio_fail: 0.20,
    freeze_longest_warn: 1.5,
    freeze_longest_fail: 3.0,
    tail_fail: 1.5, // frozen final 1.5 s = dead tail (qc-gate rule)
    tail_warn: 0.75,
    lufs_target: -14.0,
    lufs_pass: Object.freeze([-17.5, -13.0]),
    lufs_warn: Object.freeze([-20.0, -11.0]),
    lufs_silent: -50.0,
    tp_warn: -1.0,
    tp_fail: 0.0,
    seam_pass: 4.0, // mean abs luma diff, last frame vs frame 0
    seam_warn: 10.0,
    ocr_conf: 0.5,
    text_floor_px: 28,
    scene_threshold: 0.3,
});

export const RANK = Object.freeze({ pass: 0, 'n/a': 0, info: 0, skip: 0, warn: 1, flag: 2, fail: 3 });
export const NOT_RUN_CODES = Object.freeze(['TEXT_OUTSIDE_SAFE', 'TEXT_BELOW_FLOOR']);
export const SAMPLE_W = 72; // analysis frames are tiny greyscale thumbnails

const STEP_TIMEOUT_MS = 120_000;

// ── Small numeric helpers (match Python's behaviour) ──────────────────────

// Python 3 round(): half to even, with an optional number of digits.
export function pyRound(x, digits = 0) {
    if (!Number.isFinite(x)) return x;
    const m = 10 ** digits;
    const v = x * m;
    const r = Math.round(v);
    const isHalf = Math.abs(Math.abs(v - Math.trunc(v)) - 0.5) < 1e-9;
    const out = isHalf ? 2 * Math.round(v / 2) : r;
    return out / m;
}

const fmt = (x, d) => Number(x).toFixed(d);
const pct = (x) => `${Math.round(x * 100)}%`;

export function check(code, result, value = null, threshold = null, evidence = '') {
    return { code, result, value, threshold, evidence };
}

export function stats(buf) {
    const n = buf.length;
    let sum = 0;
    for (let i = 0; i < n; i++) sum += buf[i];
    const mean = sum / n;
    let v = 0;
    for (let i = 0; i < n; i++) v += (buf[i] - mean) ** 2;
    return [mean, Math.sqrt(v / n)];
}

export function mad(a, b) {
    const n = Math.min(a.length, b.length);
    let s = 0;
    for (let i = 0; i < n; i++) s += Math.abs(a[i] - b[i]);
    return s / a.length;
}

export function aspectName(w, h) {
    const r = w / h;
    for (const [name, val] of [['9:16', 9 / 16], ['2:3', 2 / 3], ['4:5', 4 / 5], ['1:1', 1], ['16:9', 16 / 9], ['2.39:1', 2.39]]) {
        if (Math.abs(r - val) / val < 0.04) return name;
    }
    return `${w}x${h}`;
}

export function thumbSize(meta) {
    const h = pyRound((SAMPLE_W * meta.height) / meta.width);
    return [SAMPLE_W, h + (h % 2)];
}

// ── Pure threshold logic ──────────────────────────────────────────────────

// frames: greyscale buffers at 4 fps over the first ~3 s. Returns { checks, f0 }.
export function evaluateOpening(frames) {
    if (!frames.length) {
        return { checks: [check('FRAME0_EMPTY', 'flag', null, null, 'could not decode opening frames')], f0: null };
    }
    const f0 = frames[0];
    const [mean, std] = stats(f0);
    const out = [];
    if (mean < T.frame0_black_mean && std < T.frame0_flat_std) {
        out.push(check('FRAME0_EMPTY', 'fail', pyRound(mean, 1), T.frame0_black_mean,
            `frame 0 is black (mean luma ${fmt(mean, 0)}, detail ${fmt(std, 1)})`));
    } else if (std < T.frame0_flat_std) {
        out.push(check('FRAME0_EMPTY', 'warn', pyRound(std, 1), T.frame0_flat_std,
            `frame 0 is a flat/blank field (detail ${fmt(std, 1)}); the subject must arrive by 0.5 s`));
    } else if (std < T.frame0_low_std) {
        out.push(check('FRAME0_EMPTY', 'warn', pyRound(std, 1), T.frame0_low_std,
            `frame 0 has little detail (std ${fmt(std, 1)}); is it a finished composition?`));
    } else {
        out.push(check('FRAME0_EMPTY', 'pass', pyRound(std, 1), T.frame0_low_std,
            `frame 0 has detail (std ${fmt(std, 1)}, mean luma ${fmt(mean, 0)})`));
    }

    const diffs = [];
    for (let i = 0; i < frames.length - 1; i++) diffs.push(mad(frames[i], frames[i + 1]));
    const m05 = frames.length > 2 ? mad(f0, frames[2]) : 0;
    const changes = diffs.filter((d) => d > T.change_mad).length;
    if (m05 < T.open_motion_mad) {
        out.push(check('STATIC_OPEN', 'warn', pyRound(m05, 2), T.open_motion_mad,
            `nothing moves between 0 s and 0.5 s (diff ${fmt(m05, 2)})`));
    } else if (changes < T.first3s_min_changes) {
        out.push(check('STATIC_OPEN', 'warn', changes, T.first3s_min_changes,
            `only ${changes} visual change(s) in the first 3 s`));
    } else {
        out.push(check('STATIC_OPEN', 'pass', changes, T.first3s_min_changes,
            `${changes} visual changes in first 3 s; 0->0.5 s diff ${fmt(m05, 2)}`));
    }
    return { checks: out, f0 };
}

// freezedetect log -> [[start, end]] (an open freeze runs to the end).
export function parseFreezeLog(stderr, duration) {
    const spans = [];
    let start = null;
    for (const line of String(stderr).split(/\r?\n/)) {
        let m = line.match(/freeze_start: ([\d.]+)/);
        if (m) start = Number(m[1]);
        m = line.match(/freeze_end: ([\d.]+)/);
        if (m && start !== null) {
            spans.push([start, Number(m[1])]);
            start = null;
        }
    }
    if (start !== null) spans.push([start, duration]);
    return spans;
}

export function evaluateFreeze(spans, duration) {
    let tail = 0;
    const mid = [];
    for (const [s, e] of spans) {
        if (duration - e <= 0.15) tail = e - s;
        else mid.push([s, e]);
    }
    const total = mid.reduce((a, [s, e]) => a + (e - s), 0); // the tail is DEAD_TAIL's job
    const longest = mid.reduce((a, [s, e]) => Math.max(a, e - s), 0);
    const ratio = duration ? total / duration : 0;
    const spansTxt = spans.map(([s, e]) => `${fmt(s, 1)}-${fmt(e, 1)}s`).join(', ') || 'none';

    let res = 'pass';
    if (ratio > T.freeze_ratio_fail || longest > T.freeze_longest_fail) res = 'fail';
    else if (ratio > T.freeze_ratio_warn || longest > T.freeze_longest_warn) res = 'warn';
    const out = [check('FROZEN_SCREEN', res,
        { mid_total_s: pyRound(total, 2), ratio: pyRound(ratio, 3), longest_mid_s: pyRound(longest, 2) },
        { ratio_warn: T.freeze_ratio_warn, longest_fail: T.freeze_longest_fail },
        `${pct(ratio)} frozen mid-video, longest ${fmt(longest, 1)}s; spans: ${spansTxt}`)];

    const tres = tail >= T.tail_fail ? 'fail' : tail >= T.tail_warn ? 'warn' : 'pass';
    out.push(check('DEAD_TAIL', tres, pyRound(tail, 2), T.tail_fail,
        tail ? `final ${fmt(tail, 2)}s is a frozen frame` : 'last frame is moving'));
    return out;
}

// ebur128=peak=true summary -> { lufs, truePeak } (null when unmeasurable).
export function parseEbur128(stderr) {
    const err = String(stderr);
    const at = err.lastIndexOf('Summary:');
    const summary = at >= 0 ? err.slice(at) : err;
    const mi = summary.match(/I:\s+(-?[\d.]+|-inf)\s+LUFS/);
    const mp = summary.match(/True peak:\s+Peak:\s+(-?[\d.]+|-inf)\s+dBFS/);
    if (!mi) return { lufs: null, truePeak: null };
    return {
        lufs: mi[1] === '-inf' ? -99 : Number(mi[1]),
        truePeak: mp && mp[1] !== '-inf' ? Number(mp[1]) : null,
    };
}

// audio: { hasAudio, lufs, truePeak } (lufs null = could not measure).
export function evaluateAudio({ hasAudio, lufs, truePeak }, allowSilent = false) {
    if (!hasAudio) {
        return [check('NO_AUDIO', allowSilent ? 'warn' : 'fail', null, null,
            `no audio stream${allowSilent ? ' (allowed: picture must carry it muted)' : ''}`)];
    }
    if (lufs === null || lufs === undefined) return [check('LOUDNESS', 'flag', null, null, 'could not measure loudness')];
    if (lufs <= T.lufs_silent) return [check('NO_AUDIO', allowSilent ? 'warn' : 'fail', lufs, T.lufs_silent, 'audio stream is silent')];

    const [lo, hi] = T.lufs_pass;
    const [wlo, whi] = T.lufs_warn;
    const res = lo <= lufs && lufs <= hi ? 'pass' : wlo <= lufs && lufs <= whi ? 'warn' : 'fail';
    const hint = res === 'pass' ? '' : lufs < lo ? ' — too quiet; normalize to -14' : ' — too loud';
    const out = [
        check('NO_AUDIO', 'pass', null, null, 'audio present'),
        check('LOUDNESS', res, lufs, { target: T.lufs_target, pass_band: [...T.lufs_pass] }, `integrated ${fmt(lufs, 1)} LUFS${hint}`),
    ];
    if (truePeak !== null && truePeak !== undefined) {
        const tres = truePeak > T.tp_fail ? 'fail' : truePeak > T.tp_warn ? 'warn' : 'pass';
        out.push(check('TRUE_PEAK', tres, truePeak, T.tp_warn, `true peak ${fmt(truePeak, 1)} dBTP`));
    }
    return out;
}

export function evaluateSeam(f0, last, loop = false) {
    if (!last || !f0) return [check('LOOP_SEAM', loop ? 'flag' : 'n/a', null, null, 'could not read last frame')];
    const d = mad(f0, last);
    if (stats(f0)[1] < T.frame0_flat_std && stats(last)[1] < T.frame0_flat_std) {
        return [check('LOOP_SEAM', loop ? 'fail' : 'info', pyRound(d, 2), T.seam_pass,
            "both ends are blank/black: that's a fade in and out, not a loop")];
    }
    if (!loop) {
        return [check('LOOP_SEAM', 'info', pyRound(d, 2), T.seam_pass,
            `last-vs-first diff ${fmt(d, 2)} (not a loop; pass --loop to enforce)${d <= T.seam_pass ? ' — already loops cleanly' : ''}`)];
    }
    const res = d <= T.seam_pass ? 'pass' : d <= T.seam_warn ? 'warn' : 'fail';
    return [check('LOOP_SEAM', res, pyRound(d, 2), T.seam_pass, `last frame vs frame 0 diff ${fmt(d, 2)}`)];
}

export function parseSceneCuts(stderr, duration) {
    const cuts = [...String(stderr).matchAll(/pts_time:([\d.]+)/g)].map((m) => pyRound(Number(m[1]), 2));
    return { cuts: cuts.length, cut_times: cuts.slice(0, 60), avg_shot_s: pyRound(duration / (cuts.length + 1), 2) };
}

export function notRunChecks() {
    return NOT_RUN_CODES.map((code) => check(code, 'skip', null, null,
        'not run: on-screen text OCR needs the macOS Vision helper in qc-gate; garbled text is judged by the vision review'));
}

// Combines checks into the script's per-clip result.
export function summarize({ id, source, meta, pacing, checks }) {
    const worst = checks.reduce((w, c) => (RANK[c.result] > RANK[w] ? c.result : w), 'pass');
    return {
        id,
        source,
        probe: meta,
        pacing,
        result: RANK[worst] === 0 ? 'pass' : worst,
        fail_codes: checks.filter((c) => c.result === 'fail').map((c) => c.code),
        flag_codes: checks.filter((c) => c.result === 'flag' || c.result === 'warn').map((c) => c.code),
        not_run: checks.filter((c) => c.result === 'skip').map((c) => c.code),
        checks,
    };
}

// ── Measurement (ffmpeg) ──────────────────────────────────────────────────

// Like shorts_lint's run(): the output is used even when ffmpeg exits non-zero.
async function loose(args) {
    try {
        return await ffmpeg(args, { timeoutMs: STEP_TIMEOUT_MS });
    } catch (error) {
        if (/is not installed/.test(error.message)) throw error;
        return { stdout: Buffer.alloc(0), stderr: Buffer.from(error.message) };
    }
}

export async function probeMeta(path) {
    const { raw } = await ffprobeJson(path);
    const streams = raw.streams || [];
    const v = streams.find((s) => s.codec_type === 'video');
    if (!v) throw new Error('no video stream');
    let w = Number(v.width);
    let h = Number(v.height);
    let rot = 0;
    for (const sd of v.side_data_list || []) if ('rotation' in sd) rot = Number(sd.rotation);
    if (Math.abs(rot) % 180 === 90) [w, h] = [h, w];
    const [num, den] = String(v.avg_frame_rate || v.r_frame_rate || '0/1').split('/').map(Number);
    const fps = den ? num / den : 0;
    const duration = Number(raw.format?.duration || v.duration || 0);
    return {
        width: w,
        height: h,
        fps: pyRound(fps, 3),
        duration: pyRound(duration, 3),
        aspect: aspectName(w, h),
        has_audio: streams.some((s) => s.codec_type === 'audio'),
    };
}

export async function grayFrames(path, meta, { pre = [], vfPrefix = '', t = null } = {}) {
    const [w, h] = thumbSize(meta);
    const args = ['-v', 'error', ...pre, '-i', path];
    if (t !== null) args.push('-t', String(t));
    args.push('-vf', `${vfPrefix}scale=${w}:${h}:flags=area,format=gray`, '-f', 'rawvideo', '-');
    const { stdout } = await loose(args);
    const n = w * h;
    const frames = [];
    for (let i = 0; i + n <= stdout.length; i += n) frames.push(stdout.subarray(i, i + n));
    return frames;
}

async function measureOpening(path, meta) {
    return evaluateOpening(await grayFrames(path, meta, { vfPrefix: 'fps=4,', t: 3.05 }));
}

async function measureFreeze(path, meta) {
    const vf = `scale=480:-2,freezedetect=n=${T.freeze_noise}:d=${T.freeze_min}`;
    const { stderr } = await loose(['-v', 'info', '-nostats', '-i', path, '-map', '0:v:0', '-vf', vf, '-f', 'null', '-']);
    return evaluateFreeze(parseFreezeLog(stderr.toString('utf8'), meta.duration), meta.duration);
}

async function measureAudio(path, meta, allowSilent) {
    if (!meta.has_audio) return evaluateAudio({ hasAudio: false }, allowSilent);
    const { stderr } = await loose(['-v', 'info', '-nostats', '-i', path, '-map', '0:a:0', '-af', 'ebur128=peak=true', '-f', 'null', '-']);
    return evaluateAudio({ hasAudio: true, ...parseEbur128(stderr.toString('utf8')) }, allowSilent);
}

async function measureSeam(path, meta, f0, loop) {
    const tail = await grayFrames(path, meta, { pre: ['-sseof', '-0.6'] });
    return evaluateSeam(f0, tail[tail.length - 1] || null, loop);
}

async function measurePacing(path, meta) {
    const vf = `scale=270:-2,select='gt(scene,${T.scene_threshold})',showinfo`;
    const { stderr } = await loose(['-v', 'info', '-nostats', '-i', path, '-map', '0:v:0', '-vf', vf, '-f', 'null', '-']);
    return parseSceneCuts(stderr.toString('utf8'), meta.duration);
}

// Lints one local file. Never throws for a bad clip: like the script, an
// exception becomes { result: 'error', error }. meta may be passed in when the
// caller already probed the file.
export async function lintFile(path, { id = 'clip', source = path, loop = false, allowSilent = false, meta = null } = {}) {
    try {
        const m = meta || (await probeMeta(path));
        const opening = await measureOpening(path, m);
        const checks = [...opening.checks];
        checks.push(...(await measureFreeze(path, m)));
        checks.push(...(await measureAudio(path, m, allowSilent)));
        checks.push(...(await measureSeam(path, m, opening.f0, loop)));
        checks.push(...notRunChecks());
        const pacing = await measurePacing(path, m);
        return summarize({ id, source, meta: m, pacing, checks });
    } catch (error) {
        return { id, source, result: 'error', error: String(error?.message || error) };
    }
}

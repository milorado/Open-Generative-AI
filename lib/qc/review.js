// Vision review: the brand hard rules ffmpeg cannot measure, judged by Claude
// from ~8 sampled frames (frame 0 and the last frame included) plus the clip's
// prompt, the brand profile and, when given, the transcript. Structured output:
// per-rule pass | fail | unsure | n/a + confidence + evidence, and one "next
// variable to change" (qc-gate's single-variable retry convention).
//
// A few transcript/plan rules are deterministic and run without Claude
// (literal "[PRODUCT NAME]", B-L-S spelling, a words-per-second lower bound,
// the disclosure plan); they are merged with Claude's verdicts, worst wins.
// Pure request/response helpers are exported for tests; reviewClip does I/O.

import { readFile } from 'node:fs/promises';
import path from 'node:path';
import { ffmpeg } from '../media/ffmpeg.js';
import { CLAUDE_MODEL, anthropicHeaders, textOf } from '../anthropic.js';
import { meteredMessages } from '../spend/metered.js';
import { REVIEW_RULES, REMIX_VALUES, getBrand } from './brands.js';

export { REMIX_VALUES };

export const REVIEW_MODEL = CLAUDE_MODEL;
// Judging a handful of frames against a checklist is a simple task: low effort
// keeps it cheap (QC_REVIEW_EFFORT overrides: low | medium | high).
export const DEFAULT_EFFORT = 'low';
export const EFFORTS = ['low', 'medium', 'high'];
export const DEFAULT_FRAMES = 8;
export const MIN_FRAMES = 6;
export const MAX_FRAMES = 10;
export const FRAME_BOX = 640; // frames fit in a 640x640 box (360x640 for 9:16)
const MAX_TOKENS = 6000;
const MAX_EVIDENCE = 400;
const MAX_NEXT = 300;

export const RESULTS = ['pass', 'fail', 'unsure', 'n/a'];
export const CONFIDENCE = ['high', 'medium', 'low'];
const RANK = { 'n/a': 0, pass: 1, unsure: 2, fail: 3 };

export class ReviewError extends Error {}

const WPS_FAIL = 3.0;
const WPS_FLAG = 2.7;

// ── Rules ─────────────────────────────────────────────────────────────────

const TRANSCRIPT_RULES = new Set(['SPOKEN_PLACEHOLDER', 'SCRIPT_DRIFT', 'BLS_UNSPELLED', 'RUSHED_DELIVERY']);
const DETERMINISTIC_ONLY = new Set(['BLS_UNSPELLED', 'RUSHED_DELIVERY', 'NO_DISCLOSURE_PLAN']);
// Judged only on a finished cut (the end card is added in the edit).
const FINAL_CUT_ONLY = new Set(['BRAND_MISSING', 'CTA_LATE']);
// Judged only when the clip recreates a source video (presets/remix.js 'recreate').
const RECREATE_ONLY = new Set(['SOURCE_PERSON_KEPT']);

const rule = (code, result, confidence, evidence, source) => ({
    code,
    tier: REVIEW_RULES[code]?.tier || 'A',
    result,
    confidence,
    evidence: String(evidence || '').slice(0, MAX_EVIDENCE),
    source,
});

// The codes Claude is asked to judge for this clip.
export function visionRules(brand, { transcript, finalCut = false, remix = '' } = {}) {
    return brand.rules.filter((code) => {
        if (DETERMINISTIC_ONLY.has(code)) return false;
        if (TRANSCRIPT_RULES.has(code)) return Boolean(transcript);
        if (FINAL_CUT_ONLY.has(code)) return Boolean(finalCut);
        if (RECREATE_ONLY.has(code)) return remix === 'recreate';
        return true;
    });
}

const words = (text) => String(text).trim().split(/\s+/).filter((w) => /[\p{L}\p{N}]/u.test(w));

// Quoted dialogue in a prompt ("…" or “…”), used by SCRIPT_DRIFT.
export function quotedLines(prompt) {
    return [...String(prompt || '').matchAll(/["“]([^"”]{3,})["”]/g)].map((m) => m[1].trim());
}

// Deterministic transcript + plan checks. Returns rule results for every
// transcript/plan code the brand applies (n/a when there is nothing to judge).
export function deterministicChecks({ brand, transcript, duration, disclosure }) {
    const out = [];
    const has = (code) => brand.rules.includes(code);
    const tx = String(transcript || '').trim();

    if (has('SPOKEN_PLACEHOLDER')) {
        if (!tx) out.push(rule('SPOKEN_PLACEHOLDER', 'n/a', 'high', 'no transcript given; spoken placeholder not checked', 'transcript'));
        else {
            // "product name" spoken or a bracketed template slot; not stage
            // directions like [music] or [laughs].
            const hit = tx.match(/\[?\s*product[\s_-]*name\s*\]?|\[\s*(?:product|brand|company|business|cta|your)\b[^\]]{0,30}\]/i);
            out.push(hit
                ? rule('SPOKEN_PLACEHOLDER', 'fail', 'high', `transcript contains "${hit[0]}"`, 'transcript')
                : rule('SPOKEN_PLACEHOLDER', 'pass', 'medium', 'no literal placeholder in the transcript (unscripted brand/CTA judged by the reviewer)', 'transcript'));
        }
    }

    if (has('BLS_UNSPELLED')) {
        if (!tx) out.push(rule('BLS_UNSPELLED', 'n/a', 'high', 'no transcript given', 'transcript'));
        else {
            const spelled = /\bB[\s.\-]+L[\s.\-]+S\b/i.test(tx);
            const bad = tx.match(/\b(bliss|bells|blss|bls)\b/i);
            const allCaps = /\bBLS\b/.test(tx);
            if (bad && !(allCaps && bad[0] === 'BLS')) out.push(rule('BLS_UNSPELLED', 'fail', 'medium', `transcript has "${bad[0]}" instead of B-L-S as letters`, 'transcript'));
            else if (allCaps) out.push(rule('BLS_UNSPELLED', 'unsure', 'low', 'transcript writes "BLS": cannot tell if it was said as letters; listen to confirm', 'transcript'));
            else if (spelled) out.push(rule('BLS_UNSPELLED', 'pass', 'medium', 'B-L-S rendered as letters', 'transcript'));
            else out.push(rule('BLS_UNSPELLED', 'n/a', 'high', 'BLS not mentioned', 'transcript'));
        }
    }

    if (has('RUSHED_DELIVERY')) {
        const n = tx ? words(tx).length : 0;
        if (!tx || !duration) out.push(rule('RUSHED_DELIVERY', 'n/a', 'high', 'no transcript given; pace not checked', 'transcript'));
        else {
            // Speaking time is at most the clip length, so words / duration is a
            // lower bound on the real rate: above the limit it is certainly rushed.
            const lb = n / duration;
            const txt = `${n} words in ${duration.toFixed(1)} s = at least ${lb.toFixed(2)} words/s`;
            if (lb > WPS_FAIL) out.push(rule('RUSHED_DELIVERY', 'fail', 'high', `${txt} (limit ${WPS_FAIL})`, 'transcript'));
            else if (lb > WPS_FLAG) out.push(rule('RUSHED_DELIVERY', 'unsure', 'medium', `${txt}; 2.7-3.0 is borderline, and the true speaking span is shorter`, 'transcript'));
            else out.push(rule('RUSHED_DELIVERY', 'n/a', 'medium', `${txt}; needs word timings to clear (no timing in a plain transcript)`, 'transcript'));
        }
    }

    if (has('NO_DISCLOSURE_PLAN')) {
        const plan = String(disclosure || '').trim();
        out.push(plan
            ? rule('NO_DISCLOSURE_PLAN', 'pass', 'high', `disclosure plan: ${plan}`, 'plan')
            : rule('NO_DISCLOSURE_PLAN', 'unsure', 'high', `no disclosure recorded for this clip (brand standard: ${brand.disclosure?.note || 'n/a'}); add a disclosure column`, 'plan'));
    }
    return out;
}

// ── Frames ────────────────────────────────────────────────────────────────

export function frameTimes(duration, count = DEFAULT_FRAMES) {
    const n = Math.min(MAX_FRAMES, Math.max(MIN_FRAMES, Math.round(count)));
    const times = [0];
    for (let i = 1; i < n - 1; i++) times.push(Math.min(Math.max(0, duration - 0.1), (duration * i) / (n - 1)));
    times.push('last');
    return times;
}

// Extracts JPEG frames into dir. Returns [{ index, t, label, media_type, data }].
export async function extractFrames(file, meta, dir, { count = DEFAULT_FRAMES } = {}) {
    const vf = `scale=${FRAME_BOX}:${FRAME_BOX}:force_original_aspect_ratio=decrease:force_divisible_by=2`;
    const frames = [];
    const times = frameTimes(meta.duration, count);
    for (const [i, t] of times.entries()) {
        const out = path.join(dir, `review_${String(i).padStart(2, '0')}.jpg`);
        const args = t === 'last'
            ? ['-v', 'error', '-y', '-sseof', '-0.5', '-i', file, '-vf', vf, '-q:v', '4', '-update', '1', out]
            : ['-v', 'error', '-y', '-ss', t.toFixed(3), '-i', file, '-frames:v', '1', '-vf', vf, '-q:v', '4', out];
        try {
            await ffmpeg(args, { timeoutMs: 60_000 });
            const data = await readFile(out);
            if (!data.length) continue;
            frames.push({
                index: frames.length,
                t: t === 'last' ? meta.duration : t,
                label: i === 0 ? 'frame 0 (thumbnail)' : t === 'last' ? 'last frame' : `t=${t.toFixed(2)}s`,
                media_type: 'image/jpeg',
                data: data.toString('base64'),
            });
        } catch {
            // a frame that cannot be decoded is skipped; too few frames -> review skipped
        }
    }
    return frames;
}

// ── Request ───────────────────────────────────────────────────────────────

export const REVIEW_SYSTEM = `You are the vision reviewer in a pre-publish QC gate for short AI-generated ad videos. You see frames sampled from one clip (frame 0, evenly spaced frames, the last frame), the prompt it was generated from, the brand profile and sometimes a transcript. You judge only the rules you are given.

Honesty over polish: a clip that breaks a rule must not ship, so never pass a rule you cannot see. Use "unsure" when the frames do not show enough (hands too small or blurred, faces ambiguous, motion between frames you cannot see), and say what a human should check. Use "n/a" when the rule does not apply to this clip (for example no hands, no text, no couple, no crib). "fail" needs visible evidence; set confidence to how clearly the frames show it. Cite frames by their number in evidence, briefly.

Rules:
- HAND_ARTIFACT: extra or duplicate hands or arms, wrong finger counts, fused or melted fingers, a prop that changes hands or is held by no hand between frames. n/a if no hands are visible.
- GARBLED_TEXT: on-screen text, captions or signage that is garbled, misspelled, gibberish or half-formed letters. n/a if there is no text.
- SAME_SEX_COUPLE: only when the prompt or scene implies a couple or partners. The brand casts couples male-female; fail if the pair shown is not, unsure if it is ambiguous. n/a otherwise.
- BABY_FOCUS: fail if a baby is the subject (close-up infant face, a held baby as the shot's focus). Babies may only appear as distant sleep-cue b-roll. n/a if no baby.
- UNSAFE_SLEEP: any crib or sleep space must be bare (fitted sheet only; no blankets, bumpers, pillows, stuffed toys); a visible baby is on their back, alone. n/a if no crib or sleep space.
- AI_LABEL_MISSING: for a very-real (phone-testimonial style) clip the brand requires a burned-in "Created with AI" label in the title-safe area. pass if visible, fail if a very-real clip shows none (it may still be added at finishing; say so), n/a for an obviously-AI spectacle clip.
- AI_WORDING_ON_SCREEN: the brand discloses AI only through the upload toggle; fail if any on-screen text mentions AI generation.
- SPOKEN_PLACEHOLDER: from the transcript: fail on a spoken placeholder ("product name") or a brand name / call to action that the prompt's quoted dialogue does not contain.
- SCRIPT_DRIFT: from the transcript: fail if the spoken lines materially differ from the prompt's quoted dialogue (added, dropped or changed lines). n/a if the prompt quotes no dialogue.
- PROMPT_ADHERENCE: the subject, setting, action and framing match the prompt. fail on a material miss. n/a if there is no prompt.
- NO_THUMBSTOP: frame 0 is a finished, arresting composition with the subject present. fail if it is blank, mid-transition, blurred or nothing is happening.
- UNCOMMITTED_MIDDLE: the clip commits to REAL (passes as a phone video) or SPECTACLE (proudly impossible). fail on slightly-off AI realism in between.
- INFO_LED: the clip sells the brand feeling rather than reciting facts (course names, durations, percentages as the message). unsure without a transcript or on-screen text to judge.
- OTHER_BRAND_ON_SCREEN: fail if any brand other than the clip's own brand is identifiable: a logo, wordmark, branded product or device (for example a branded defibrillator or auto-injector), a brand on clothing, a platform watermark or a creator handle. The product or brand the prompt itself features (the product reference, the advertised item) is the clip's own brand and passes. Generic unbranded objects pass.
- SOURCE_PERSON_KEPT: this clip recreates a source video's shots with our own cast. You do not see the source, so you cannot confirm the replacement: fail only on visible evidence that the source carried over (a watermark, a username or handle, a person who does not match the cast the prompt describes); otherwise answer unsure and say a human must compare the clip with the source.
- BRAND_MISSING: this is a finished cut. fail if the brand's booking call to action or end card (the brand site is given below) never appears in the frames.
- CTA_LATE: this is a finished cut. fail if the booking call to action appears only in the last frame or flashes too briefly to read (on screen for less than about 2 seconds by the frame times). n/a if it never appears (that is BRAND_MISSING).

Return every rule you were given exactly once. Then name the single next variable to change (one change only, so a retry stays a valid one-variable A/B test), or an empty string if nothing should change. Keep the summary to one sentence.`;

export function reviewSchema(codes) {
    return {
        type: 'object',
        additionalProperties: false,
        required: ['rules', 'next_variable', 'summary'],
        properties: {
            rules: {
                type: 'array',
                items: {
                    type: 'object',
                    additionalProperties: false,
                    required: ['code', 'result', 'confidence', 'evidence'],
                    properties: {
                        code: { type: 'string', enum: codes },
                        result: { type: 'string', enum: RESULTS },
                        confidence: { type: 'string', enum: CONFIDENCE },
                        evidence: { type: 'string' },
                    },
                },
            },
            next_variable: { type: 'string' },
            summary: { type: 'string' },
        },
    };
}

export function buildReviewUserContent({ frames, prompt, brand, transcript, codes, meta, finalCut = false, remix = '' }) {
    const content = [{
        type: 'text',
        text: `${frames.length} frames from one clip (${meta?.duration ?? '?'} s, ${meta?.aspect ?? '?'}${meta?.has_audio === false ? ', no audio' : ''}), in order:`,
    }];
    for (const f of frames) {
        content.push({ type: 'text', text: `Frame ${f.index + 1}: ${f.label}` });
        content.push({ type: 'image', source: { type: 'base64', media_type: f.media_type, data: f.data } });
    }
    const quoted = quotedLines(prompt);
    const lines = [
        '<brand_profile>',
        brand.profile,
        brand.feeling ? `Feeling to sell: ${brand.feeling}.` : '',
        brand.site ? `Brand site (the booking call to action points here): ${brand.site}.` : '',
        '</brand_profile>',
        '',
        '<prompt>',
        String(prompt || '').trim() || '(no prompt given)',
        '</prompt>',
        quoted.length ? `Quoted dialogue in the prompt: ${quoted.map((q) => `"${q}"`).join(' / ')}` : 'The prompt quotes no dialogue.',
    ];
    if (transcript) lines.push('', '<transcript>', String(transcript).trim(), '</transcript>');
    else lines.push('', 'No transcript is available.');
    if (finalCut) lines.push('', 'This is a finished cut, with captions and end card added in the edit.');
    if (remix === 'recreate') lines.push('', 'This clip is a remix that recreates the shots and timing of a source video with our own cast.');
    else if (remix === 'format') lines.push('', 'This clip is a remix that borrows only the idea of a source video, with new shots.');
    lines.push('', `Judge exactly these rules: ${codes.join(', ')}.`);
    content.push({ type: 'text', text: lines.filter((l, i, a) => l !== '' || a[i - 1] !== '').join('\n') });
    return content;
}

export function buildReviewRequest({ frames, prompt, brand, transcript, codes, meta, effort = DEFAULT_EFFORT, finalCut = false, remix = '' }) {
    return {
        headers: anthropicHeaders(),
        body: {
            model: REVIEW_MODEL,
            max_tokens: MAX_TOKENS,
            output_config: { effort: EFFORTS.includes(effort) ? effort : DEFAULT_EFFORT, format: { type: 'json_schema', schema: reviewSchema(codes) } },
            fallbacks: 'default',
            system: REVIEW_SYSTEM,
            messages: [{ role: 'user', content: buildReviewUserContent({ frames, prompt, brand, transcript, codes, meta, finalCut, remix }) }],
        },
    };
}

// ── Reply ─────────────────────────────────────────────────────────────────

// Returns { rules, next_variable, summary } with exactly one entry per code;
// codes Claude skipped come back unsure. Throws ReviewError when the reply is
// unusable (refusal, truncated, not JSON).
export function parseReviewReply(data, codes) {
    if (data?.stop_reason === 'refusal') throw new ReviewError('the reviewer declined to review this clip');
    if (data?.stop_reason === 'max_tokens') throw new ReviewError('the reviewer ran out of room before finishing');
    const text = textOf(data);
    if (!text) throw new ReviewError('the reviewer returned an empty reply');
    let raw;
    try {
        raw = JSON.parse(text.replace(/^```(?:json)?\n([\s\S]*)\n```$/, '$1'));
    } catch {
        throw new ReviewError('the reviewer reply is not valid JSON');
    }
    if (!raw || typeof raw !== 'object' || !Array.isArray(raw.rules)) throw new ReviewError('the reviewer reply has no rules');

    const byCode = new Map();
    for (const r of raw.rules) {
        if (!codes.includes(r?.code) || byCode.has(r.code)) continue;
        const result = RESULTS.includes(r.result) ? r.result : 'unsure';
        const confidence = CONFIDENCE.includes(r.confidence) ? r.confidence : 'low';
        byCode.set(r.code, rule(r.code, result, confidence, r.evidence, 'vision'));
    }
    const rules = codes.map((code) => byCode.get(code) || rule(code, 'unsure', 'low', 'not returned by the reviewer; check by eye', 'vision'));
    return {
        rules,
        next_variable: String(raw.next_variable || '').trim().slice(0, MAX_NEXT),
        summary: String(raw.summary || '').trim().slice(0, MAX_EVIDENCE),
    };
}

// Worst result wins per code (fail > unsure > pass > n/a); evidence is kept from both.
export function mergeRules(...lists) {
    const out = new Map();
    for (const r of lists.flat()) {
        const prev = out.get(r.code);
        if (!prev) out.set(r.code, r);
        else if (RANK[r.result] > RANK[prev.result]) out.set(r.code, { ...r, evidence: `${r.evidence}; ${prev.source}: ${prev.evidence}`.slice(0, MAX_EVIDENCE) });
        else if (RANK[r.result] === RANK[prev.result] && r.evidence && r.source !== prev.source) {
            out.set(r.code, { ...prev, evidence: `${prev.evidence}; ${r.source}: ${r.evidence}`.slice(0, MAX_EVIDENCE) });
        }
    }
    return [...out.values()];
}

// ── Orchestration ─────────────────────────────────────────────────────────

// Reviews one local file. Never throws: an unavailable or failed review comes
// back as { skipped: true, reason, rules } with the deterministic rules only.
// send(request) -> Messages API response (injectable for tests).
export async function reviewClip({ file, meta, dir, prompt = '', brandId = '', transcript = '', disclosure = '', finalCut = false, remix = '', apiKey, effort, frameCount, send, timeoutMs = 120_000 }) {
    const brand = getBrand(brandId);
    if (!brand) return { skipped: true, reason: `unknown brand ${brandId}`, rules: [] };
    const fixed = deterministicChecks({ brand, transcript, duration: meta?.duration, disclosure });
    const base = { brand: brand.id, model: REVIEW_MODEL };
    if (!apiKey && !send) return { ...base, skipped: true, reason: 'ANTHROPIC_API_KEY is not configured; vision rules not checked', rules: fixed };

    const codes = visionRules(brand, { transcript, finalCut, remix });
    let frames;
    try {
        frames = await extractFrames(file, meta, dir, { count: frameCount });
    } catch (error) {
        return { ...base, skipped: true, reason: `could not extract frames: ${error.message}`, rules: fixed };
    }
    if (frames.length < 2) return { ...base, skipped: true, reason: 'could not extract enough frames to review', rules: fixed };

    const request = buildReviewRequest({ frames, prompt, brand, transcript, codes, meta, effort, finalCut, remix });
    try {
        const data = send
            ? await send(request)
            : await meteredMessages({ feature: 'qc', apiKey, headers: request.headers, body: request.body, timeoutMs, label: 'QC reviewer' });
        const parsed = parseReviewReply(data, codes);
        return {
            ...base,
            skipped: false,
            effort: request.body.output_config.effort,
            frames: frames.map((f) => ({ index: f.index, label: f.label, t: Number(f.t.toFixed(2)) })),
            rules: mergeRules(parsed.rules, fixed),
            next_variable: parsed.next_variable,
            summary: parsed.summary,
            usage: data?.usage ? { input_tokens: data.usage.input_tokens, output_tokens: data.usage.output_tokens } : undefined,
        };
    } catch (error) {
        return { ...base, skipped: true, error: true, reason: `review failed: ${error.message}`, rules: fixed };
    }
}

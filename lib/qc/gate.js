// The qc-gate decision: combines the craft lint (lint.js) and the vision /
// transcript review (review.js) into promote | hold | regen, the failing
// rule(s), the single next variable to change, and the tracker columns qc-gate
// writes (references/scorecard-spec.md). Pure: no I/O.
//
// Decision (first match wins):
//   regen    a hard fail with a known prompt fix: a lint veto fail
//            (FRAME0_EMPTY, FROZEN_SCREEN, DEAD_TAIL, NO_AUDIO, LOOP_SEAM when
//            looping) or a Tier-A review fail at medium/high confidence.
//   hold     a Tier-A flag that needs a human (unsure, a low-confidence fail,
//            DEAD_TAIL warn, an unmeasurable check, disclosure gaps), a Tier-B
//            or lint advisory, or the review not having run at all
//            (compliance unverified, so nothing is promoted on lint alone).
//   promote  none of the above. LOUDNESS / TRUE_PEAK never change the decision;
//            they only fill finish_fix (loudnorm / limiter).
// Veto: a hard fail can never yield promote.
//
// Virality (virality / vp_hook / retention) comes from Higgsfield's Virality
// Predictor, which the app cannot call: those columns are written empty and
// qc_notes says so. Promote here means "passes compliance + craft", not "wins".

import { REVIEW_RULES } from './brands.js';

// scorecard-spec.md's write-back columns, plus qc_notes (an in-app extension
// that carries evidence and the virality note).
export const QC_COLUMNS = Object.freeze([
    'qc_status',
    'qc_fail_reason',
    'virality',
    'vp_hook',
    'retention',
    'decision',
    'lint_result',
    'lint_codes',
    'finish_fix',
    'next_variable',
    'qc_run',
    'qc_notes',
]);

export const DECISIONS = Object.freeze(['promote', 'hold', 'regen']);
export const VIRALITY_NOTE = 'virality/vp_hook/retention not scored: Higgsfield Virality Predictor is not available in-app; score with qc-gate before spend';

const LINT_VETO = new Set(['FRAME0_EMPTY', 'FROZEN_SCREEN', 'DEAD_TAIL', 'NO_AUDIO', 'LOOP_SEAM', 'TEXT_OUTSIDE_SAFE']);
const LINT_FINISH = { LOUDNESS: 'loudnorm', TRUE_PEAK: 'limiter' };
// A lint warn on these is a Tier-A flag (human spot-check); on the rest an advisory.
const LINT_WARN_FLAG = new Set(['DEAD_TAIL']);
const LINT_WARN_ADVISORY = new Set(['FRAME0_EMPTY', 'FROZEN_SCREEN', 'STATIC_OPEN', 'LOOP_SEAM', 'TEXT_BELOW_FLOOR', 'TEXT_OUTSIDE_SAFE']);
// Disclosure gaps need a human call (often fixed at finishing), never a re-roll.
const HOLD_ONLY = new Set(['AI_LABEL_MISSING', 'AI_WORDING_ON_SCREEN', 'NO_DISCLOSURE_PLAN']);

// scorecard-spec.md's next-variable table, extended to the lint codes and the
// in-app review rules. One lever per problem (A/B discipline).
export const NEXT_VARIABLE = Object.freeze({
    SPOKEN_PLACEHOLDER: 'tighten dialogue lock (same script, re-generate)',
    SCRIPT_DRIFT: 'tighten dialogue lock (same script, re-generate)',
    BLS_UNSPELLED: 'respell "B-L-S" in the line',
    DEAD_TAIL: 'add stated closing action + final frame',
    SAME_SEX_COUPLE: 'specify opposite-sex partner',
    HAND_ARTIFACT: 'name + hold the prop hand',
    RUSHED_DELIVERY: 'cut the line to budget (25-28 words per 15 s) or extend the generation by 4-5 s',
    BABY_FOCUS: 'make the baby distant sleep-cue b-roll; the parent carries the shot',
    UNSAFE_SLEEP: 'state a bare crib, fitted sheet only, baby on back and alone',
    GARBLED_TEXT: 'no text in frame (add text at finishing)',
    FRAME0_EMPTY: 'new first frame: open on the finished hook composition',
    FROZEN_SCREEN: 'keep continuous action through the middle (no held frame)',
    NO_AUDIO: 'generate with audio (VO or music bed)',
    LOOP_SEAM: 'end on the frame-0 composition',
    NO_THUMBSTOP: 'new first frame / front-loaded hook (one change)',
    STATIC_OPEN: 'new first frame / front-loaded hook (one change)',
    LATE_HOOK: 'new first frame / front-loaded hook (one change)',
    INFO_LED: 'reframe the fact as an emotional-beat punchline',
    UNCOMMITTED_MIDDLE: 'commit to REAL or SPECTACLE (pick one pole)',
    PROMPT_ADHERENCE: 'restate the missed element of the prompt (one change)',
    AI_LABEL_MISSING: 'add the "Created with AI" lower-third (finishing)',
    AI_WORDING_ON_SCREEN: 'remove the AI wording from the frame (disclose via the upload toggle)',
    NO_DISCLOSURE_PLAN: 'record the disclosure plan (disclosure column)',
    OTHER_BRAND_ON_SCREEN: 'state generic unbranded props, devices and clothing; no logos (one change)',
    SOURCE_PERSON_KEPT: 'restate the cast reference as the only people (recreate keeps the shots, never the people)',
    BRAND_MISSING: 'add the booking end card in the edit (finishing)',
    CTA_LATE: 'start the booking end card earlier, at least 2 s before the end (finishing)',
});

// Which problem names next_variable when several hit (most fundamental first).
const PRIORITY = [
    'NO_AUDIO', 'SPOKEN_PLACEHOLDER', 'SCRIPT_DRIFT', 'BLS_UNSPELLED', 'BABY_FOCUS', 'UNSAFE_SLEEP', 'SOURCE_PERSON_KEPT', 'SAME_SEX_COUPLE',
    'OTHER_BRAND_ON_SCREEN', 'HAND_ARTIFACT', 'RUSHED_DELIVERY', 'GARBLED_TEXT', 'FRAME0_EMPTY', 'DEAD_TAIL', 'FROZEN_SCREEN', 'LOOP_SEAM',
    'PROMPT_ADHERENCE', 'NO_THUMBSTOP', 'STATIC_OPEN', 'UNCOMMITTED_MIDDLE', 'INFO_LED', 'BRAND_MISSING', 'CTA_LATE',
    'AI_LABEL_MISSING', 'AI_WORDING_ON_SCREEN', 'NO_DISCLOSURE_PLAN',
];
const priorityOf = (code) => {
    const i = PRIORITY.indexOf(code);
    return i < 0 ? PRIORITY.length : i;
};

const uniq = (list) => [...new Set(list)];
const clip = (s, n) => (s.length > n ? `${s.slice(0, n - 1)}…` : s);

// Classifies every lint check and review rule into hard fails, flags,
// advisories and finish fixes. Each problem: { code, kind, source, evidence }.
export function classify({ lint, review }) {
    const problems = [];
    const finish = [];
    const notes = [];
    const add = (code, kind, source, evidence) => problems.push({ code, kind, source, evidence: evidence || '' });

    if (!lint || lint.result === 'error') {
        add('LINT_ERROR', 'flag', 'lint', lint?.error || 'lint did not run');
    } else {
        for (const c of lint.checks || []) {
            if (c.code in LINT_FINISH) {
                if (c.result === 'warn' || c.result === 'fail') finish.push(LINT_FINISH[c.code]);
                if (c.result === 'flag') notes.push(`${c.code}: ${c.evidence}`);
                continue;
            }
            if (c.result === 'fail' && LINT_VETO.has(c.code)) add(c.code, 'veto', 'lint', c.evidence);
            else if (c.result === 'flag') add(c.code, 'flag', 'lint', c.evidence);
            else if (c.result === 'warn' && LINT_WARN_FLAG.has(c.code)) add(c.code, 'flag', 'lint', c.evidence);
            else if (c.result === 'warn' && LINT_WARN_ADVISORY.has(c.code)) add(c.code, 'advisory', 'lint', c.evidence);
            else if (c.result === 'warn' && c.code === 'NO_AUDIO') notes.push(`NO_AUDIO: ${c.evidence}`);
        }
    }

    const reviewRan = review && !review.skipped;
    if (!reviewRan) add('REVIEW_NOT_RUN', 'flag', 'review', review?.reason || 'vision review not run');

    for (const r of review?.rules || []) {
        const tier = r.tier || REVIEW_RULES[r.code]?.tier || 'A';
        if (r.result === 'pass' || r.result === 'n/a') continue;
        if (tier === 'B') {
            if (r.result === 'fail') add(r.code, 'advisory', r.source, r.evidence);
            continue;
        }
        if (r.result === 'unsure') add(r.code, 'flag', r.source, `unsure: ${r.evidence}`);
        else if (HOLD_ONLY.has(r.code)) add(r.code, 'flag', r.source, r.evidence);
        else if (r.source === 'vision' && r.confidence === 'low') add(r.code, 'flag', r.source, `low-confidence fail, spot-check: ${r.evidence}`);
        else add(r.code, 'veto', r.source, r.evidence);
    }
    return { problems, finish: uniq(finish), notes };
}

// Returns { decision, qc_status, hard_fail, failing, next_variable, finish_fix,
// provisional, notes, columns }. now: ISO date for qc_run.
export function gate({ lint, review, now = new Date().toISOString() } = {}) {
    const { problems, finish, notes } = classify({ lint, review });
    const vetoes = problems.filter((p) => p.kind === 'veto');
    const flags = problems.filter((p) => p.kind === 'flag');
    const advisories = problems.filter((p) => p.kind === 'advisory');
    const hardFail = vetoes.length > 0;

    const decision = hardFail ? 'regen' : flags.length || advisories.length ? 'hold' : 'promote';
    const qcStatus = hardFail ? 'fail' : flags.length ? 'flag' : 'pass';

    // The dominant problem names the one variable to change.
    const pool = hardFail ? vetoes : [...flags, ...advisories];
    const dominant = [...pool].filter((p) => NEXT_VARIABLE[p.code]).sort((a, b) => priorityOf(a.code) - priorityOf(b.code))[0];
    const suggestion = review?.next_variable || '';
    let nextVariable = '';
    if (decision !== 'promote') {
        if (dominant?.code === 'PROMPT_ADHERENCE' && suggestion) nextVariable = suggestion;
        else if (dominant) nextVariable = NEXT_VARIABLE[dominant.code];
        else if (suggestion && advisories.length + vetoes.length) nextVariable = suggestion;
    }

    const lintCodes = lint && lint.result !== 'error'
        ? uniq((lint.checks || []).filter((c) => ['fail', 'warn', 'flag'].includes(c.result)).map((c) => c.code))
        : [];
    const failReason = uniq([...vetoes, ...flags].map((p) => p.code));

    const noteParts = [];
    if (!review || review.skipped) noteParts.push(`compliance unverified: ${review?.reason || 'vision review not run'}`);
    for (const p of [...vetoes, ...flags].filter((x) => x.code !== 'REVIEW_NOT_RUN').slice(0, 6)) noteParts.push(`${p.code}: ${clip(p.evidence, 160)}`);
    if (advisories.length) noteParts.push(`advisory: ${advisories.map((p) => p.code).join(', ')}`);
    if (finish.length) noteParts.push(`finishing fixes (no regen): ${finish.join(', ')}`);
    noteParts.push(...notes);
    if (review?.summary) noteParts.push(`reviewer: ${clip(review.summary, 200)}`);
    if (suggestion && suggestion !== nextVariable && decision !== 'promote') noteParts.push(`reviewer suggests: ${clip(suggestion, 160)}`);
    const notRun = lint?.not_run?.length ? lint.not_run : [];
    if (notRun.length) noteParts.push(`not run: ${notRun.join(', ')} (macOS OCR)`);
    noteParts.push(VIRALITY_NOTE);
    const qcNotes = clip(noteParts.join(' | '), 1500);

    const columns = {
        qc_status: qcStatus,
        qc_fail_reason: failReason.join(','),
        virality: '',
        vp_hook: '',
        retention: '',
        decision,
        lint_result: lint?.result || 'error',
        lint_codes: lintCodes.join(','),
        finish_fix: finish.join(','),
        next_variable: nextVariable,
        qc_run: String(now).slice(0, 10),
        qc_notes: qcNotes,
    };

    return {
        decision,
        qc_status: qcStatus,
        hard_fail: hardFail,
        failing: [...vetoes, ...flags, ...advisories],
        next_variable: nextVariable,
        finish_fix: finish,
        provisional: !review || Boolean(review.skipped),
        virality: { available: false, note: VIRALITY_NOTE },
        notes: qcNotes,
        columns,
    };
}

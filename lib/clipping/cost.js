// Up-front cost estimate for a Clipping job (the "plan" step) and the actual
// cost once it ran. Two things are billed: fal transcription (per minute of
// audio, packages/studio/src/pricing.js) and two Claude calls (per token).
// ffmpeg work and fal storage uploads are free.

import { estimateCost } from 'studio/src/pricing.js';
import { CLAUDE_MODEL } from '../anthropic.js';
import { claudeUsd, roundUsd } from '../spend/claude.js';
import { STT_ENDPOINT } from './fal.js';
import { EXTRA_CANDIDATES } from './highlights.js';

// Claude prices and usage costs live in lib/spend/claude.js (shared with the spend ledger).
export { CLAUDE_PRICES, claudeUsd, usageCost } from '../spend/claude.js';

// Estimation constants. Speech runs ~150 words/min; we assume a talkative
// 170 (2.85 words/s) at ~1.35 tokens/word, plus the "S12 [301.2-305.9s] "
// prefix (~9 tokens) on a sentence every ~14 words.
const WORDS_PER_SEC = 2.85;
const TOKENS_PER_WORD = 1.35;
const PREFIX_TOKENS = 9;
const WORDS_PER_SENTENCE = 14;
const SYSTEM_TOKENS = 1_400;
// Output: adaptive thinking at high effort plus ~150 tokens of JSON per candidate.
const HIGHLIGHT_THINKING_TOKENS = 6_000;
const TOKENS_PER_CANDIDATE = 150;
// Framing: 3 frames of 640x360 per clip (~w*h/750 tokens each), low effort.
export const FRAMES_PER_CLIP = 3;
const IMAGE_TOKENS = Math.ceil((640 * 360) / 750);
const FRAMING_FIXED_TOKENS = 700;
export const FRAMING_OUTPUT_TOKENS = 1_500;

const round = roundUsd;

/** Expected output of the highlight call (thinking + the candidates' JSON). */
export const highlightOutputTokens = (clips) => HIGHLIGHT_THINKING_TOKENS + (clips + EXTRA_CANDIDATES) * TOKENS_PER_CANDIDATE;

export function transcriptTokens(durationSec) {
    const words = durationSec * WORDS_PER_SEC;
    return Math.ceil(words * TOKENS_PER_WORD + (words / WORDS_PER_SENTENCE) * PREFIX_TOKENS);
}

/**
 * @param {{ durationSec: number, options: object, needsFraming: boolean }} p
 * @returns {{ usd: number, items: Array<{ id, label, usd, basis }>, note: string }}
 */
export function estimateJobCost({ durationSec, options, needsFraming = true }) {
    const items = [];
    const stt = estimateCost(STT_ENDPOINT, {}, { mediaSeconds: durationSec });
    items.push({ id: 'transcribe', label: 'Transcription (ElevenLabs Scribe v2 on fal)', usd: stt.usd ?? 0, basis: stt.basis });

    const candidates = options.clips + EXTRA_CANDIDATES;
    const hIn = SYSTEM_TOKENS + 300 + transcriptTokens(durationSec);
    const hOut = highlightOutputTokens(options.clips);
    items.push({
        id: 'highlights',
        label: `Highlight picking (${CLAUDE_MODEL})`,
        usd: round(claudeUsd({ input: hIn, output: hOut })),
        basis: `~${hIn.toLocaleString('en-US')} input tokens (transcript of ${Math.round(durationSec / 60)} min) + ~${hOut.toLocaleString('en-US')} output incl. thinking`,
    });

    if (needsFraming) {
        const fIn = FRAMING_FIXED_TOKENS + options.clips * (FRAMES_PER_CLIP * IMAGE_TOKENS + 60);
        items.push({
            id: 'framing',
            label: `Crop framing from ${options.clips * FRAMES_PER_CLIP} frames (${CLAUDE_MODEL})`,
            usd: round(claudeUsd({ input: fIn, output: FRAMING_OUTPUT_TOKENS })),
            basis: `~${fIn.toLocaleString('en-US')} input tokens + ~${FRAMING_OUTPUT_TOKENS.toLocaleString('en-US')} output`,
        });
    }

    const usd = round(items.reduce((sum, i) => sum + i.usd, 0));
    return {
        usd,
        items,
        note: 'Transcription is priced from the video length. Claude is estimated from typical speech density; thinking length varies, so the real Claude cost can differ by about ±50%. Rendering and uploads are free.',
    };
}

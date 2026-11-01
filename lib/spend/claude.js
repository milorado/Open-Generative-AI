// What a Claude call costs: list prices, the cost of a reply's usage, and an
// up-front estimate of a Messages API request (for the spend cap and the
// price shown before a Storyboard plan). Pure: no network, no database.

import { CLAUDE_MODEL } from '../anthropic.js';

// Anthropic first-party list prices, USD per million tokens (claude-api skill, cached 2026-10-06).
export const CLAUDE_PRICES = {
    'claude-opus-5-5': { input: 4, output: 20, cacheRead: 0.2, cacheWrite: 5 },
};

// A model we have no price for (e.g. a server-side fallback) is priced as Opus 5.5.
const price = (model = CLAUDE_MODEL) => CLAUDE_PRICES[model] || CLAUDE_PRICES[CLAUDE_MODEL];
export const roundUsd = (usd) => Math.ceil(usd * 10000 - 1e-9) / 10000;

export function claudeUsd({ input = 0, output = 0, cacheRead = 0, cacheWrite = 0 }, model = CLAUDE_MODEL) {
    const p = price(model);
    return (input * p.input + output * p.output + cacheRead * p.cacheRead + cacheWrite * p.cacheWrite) / 1e6;
}

// Usage object from a Messages API response -> tokens + USD.
export function usageCost(usage, model = CLAUDE_MODEL) {
    const tokens = {
        input: usage?.input_tokens || 0,
        output: usage?.output_tokens || 0,
        cacheRead: usage?.cache_read_input_tokens || 0,
        cacheWrite: usage?.cache_creation_input_tokens || 0,
    };
    return { ...tokens, usd: roundUsd(claudeUsd(tokens, model)) };
}

// Input estimate: ~3.5 characters per token for text (prompts, schemas), and
// an image at its largest size (~1,600 tokens) since the request doesn't say
// how big it is. Both err high, which is the safe side for a cap.
const CHARS_PER_TOKEN = 3.5;
const IMAGE_TOKENS = 1_600;
// Output when the caller gives no better guess: thinking plus the answer,
// never more than the request allows.
export const DEFAULT_OUTPUT_TOKENS = 8_000;

/** Estimated input tokens of a Messages API request body. */
export function requestInputTokens(body = {}) {
    let chars = 0;
    let images = 0;
    const walk = (value) => {
        if (typeof value === 'string') chars += value.length;
        else if (Array.isArray(value)) value.forEach(walk);
        else if (value && typeof value === 'object') {
            if (value.type === 'image') images += 1;
            else Object.values(value).forEach(walk);
        }
    };
    walk(body.system);
    walk(body.messages);
    walk(body.tools);
    walk(body.output_config?.format);
    return Math.ceil(chars / CHARS_PER_TOKEN) + images * IMAGE_TOKENS;
}

/**
 * Up-front price of a Messages API request.
 * @param {object} body  the request body
 * @param {{ outputTokens?: number }} [opts]  expected output incl. thinking (capped at max_tokens)
 * @returns {{ usd: number, basis: string, inputTokens: number, outputTokens: number }}
 */
export function estimateClaudeRequest(body = {}, { outputTokens } = {}) {
    const inputTokens = requestInputTokens(body);
    const limit = Number.isFinite(body.max_tokens) ? body.max_tokens : Infinity;
    const out = Math.min(limit, Number.isFinite(outputTokens) ? outputTokens : DEFAULT_OUTPUT_TOKENS);
    const model = body.model || CLAUDE_MODEL;
    return {
        usd: roundUsd(claudeUsd({ input: inputTokens, output: out }, model)),
        basis: `${model}: ~${inputTokens.toLocaleString('en-US')} input + ~${out.toLocaleString('en-US')} output tokens (estimate; settled from the reply's usage)`,
        inputTokens,
        outputTokens: out,
    };
}

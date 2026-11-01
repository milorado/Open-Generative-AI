// Spend for paid calls outside the generation gateway: every server-side
// Claude call (Storyboard, Clipping, Director, QC, the clip describer) and
// Clipping's fal transcription. Each call is a row in the same jobs ledger as
// a gateway submit: priced up front and reserved against the daily cap
// (refused, like a gateway submit, when it would cross it), then settled at
// what it actually cost (a Claude reply's usage) or left at its estimate.
// A call that failed before anything was billed is refunded; one that may
// have been billed (billedOnError) keeps its estimate.

import { AnthropicError, sendMessages } from '../anthropic.js';
import { beginJob, getLibrary } from '../library/index.js';
import { estimateClaudeRequest, usageCost } from './claude.js';

/** The cap (or the ledger) refused the call before it was made. status: 402 cap, 503 ledger down. */
export class SpendRefusedError extends Error {
    constructor(message, status = 402, body = null) {
        super(message);
        this.name = 'SpendRefusedError';
        this.status = status;
        this.body = body;
    }
}

function safely(label, fn) {
    try {
        return fn();
    } catch (error) {
        console.error(`[spend] ${label} failed`, error);
        return null;
    }
}

/**
 * Reserve, run, settle.
 * @param {{ backend: string, endpoint: string, modelName?: string, kind?: string, estimate: { usd, basis } }} job
 * @param {() => Promise<any>} run  the paid call
 * @param {{ library?, config?, now?, settle?: (result) => ({ usd, tokens } | null), billedOnError?: (error) => boolean }} [opts]
 * @returns {Promise<any>} run()'s result; throws SpendRefusedError when refused, else run()'s error
 */
export async function meteredCall(job, run, { library, config, now, settle = () => null, billedOnError = () => false } = {}) {
    const begun = beginJob({ ...job, payload: {} }, { library, config, ...(now ? { now } : {}) });
    if (!begun.ok) throw new SpendRefusedError(begun.body?.error || 'Spend check failed', begun.status, begun.body);
    const lib = () => library || getLibrary();
    let result;
    try {
        result = await run();
    } catch (error) {
        safely('record failed call', () => lib().markFailed(begun.jobId, error?.message || 'failed', Date.now(), { refund: !billedOnError(error) }));
        throw error;
    }
    const usage = safely('price the result', () => settle(result));
    safely('record call', () => lib().markCompleted(begun.jobId, [], { usage: Number.isFinite(usage?.usd) ? usage : null }));
    return result;
}

const MODEL_NAMES = { 'claude-opus-5-5': 'Claude Opus 5.5' };

/**
 * sendMessages() through the ledger. Same arguments, plus:
 *   feature        'storyboard', 'director', 'qc', 'describe', 'clipping-highlights', …
 *   outputTokens   expected output incl. thinking, for the up-front estimate
 *   send           replaces sendMessages (tests)
 * A cap refusal throws an AnthropicError with status 402 (routes answer it as
 * they answer any Claude error) carrying the cap details in .body.
 */
export async function meteredMessages({ feature, outputTokens, library, config, send = sendMessages, ...request }) {
    const estimate = estimateClaudeRequest(request.body, { outputTokens });
    const model = request.body?.model;
    try {
        return await meteredCall({
            backend: 'anthropic',
            endpoint: `claude:${feature}`,
            modelName: `${MODEL_NAMES[model] || model || 'Claude'} · ${feature}`,
            kind: 'text',
            estimate: { usd: estimate.usd, basis: estimate.basis },
        }, () => send(request), {
            library,
            config,
            settle: (message) => {
                if (!message?.usage) return null;
                const cost = usageCost(message.usage, message.model || model);
                return { usd: cost.usd, tokens: cost.input + cost.output + cost.cacheRead + cost.cacheWrite };
            },
            // Anthropic bills a reply that started; an error answered before it did is free.
            billedOnError: (error) => error?.billed === true,
        });
    } catch (error) {
        if (error instanceof SpendRefusedError) throw Object.assign(new AnthropicError(error.message, error.status), { body: error.body });
        throw error;
    }
}

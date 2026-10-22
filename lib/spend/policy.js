// Spend caps, as pure functions so they can be tested without a database.
//
// Rules (enforced in the gateway before anything is submitted to a backend):
//   - every submit is priced with estimateCost() (lib/spend/estimate.js);
//   - a request whose estimate is above MAX_REQUEST_USD is refused;
//   - a request that would push today's committed spend (UTC day) above
//     DAILY_SPEND_CAP_USD is refused;
//   - a model we can't price is allowed (and recorded as $0, flagged
//     "unpriced") unless SPEND_UNKNOWN_PRICE=block;
//   - committed spend = the estimate of every job submitted today that has
//     not failed. A failed job (rejected at submit, or failed on the backend)
//     is refunded: its committed amount is set to 0.
// Refusals are answered with HTTP 402 { error, code, estimate, spentToday, cap, maxRequest }.

export const DEFAULT_DAILY_CAP_USD = 25;
export const DEFAULT_MAX_REQUEST_USD = 10;
export const UNKNOWN_PRICE_MODES = ['allow', 'block'];

const EPSILON = 1e-9;

function parseUsd(raw, fallback) {
    if (raw === undefined || raw === null || String(raw).trim() === '') return fallback;
    const text = String(raw).trim().toLowerCase();
    if (text === 'off' || text === 'none' || text === 'unlimited') return Infinity;
    const n = Number(text.replace(/^\$/, ''));
    return Number.isFinite(n) && n >= 0 ? n : fallback;
}

/** Caps from the environment. Invalid values fall back to the defaults; 'off' disables a cap. */
export function readSpendConfig(env = process.env) {
    const mode = String(env.SPEND_UNKNOWN_PRICE || 'allow').trim().toLowerCase();
    return {
        dailyCapUsd: parseUsd(env.DAILY_SPEND_CAP_USD, DEFAULT_DAILY_CAP_USD),
        maxRequestUsd: parseUsd(env.MAX_REQUEST_USD, DEFAULT_MAX_REQUEST_USD),
        unknownPrice: UNKNOWN_PRICE_MODES.includes(mode) ? mode : 'allow',
    };
}

/** '2026-10-22': the UTC day a timestamp falls on (the ledger's day boundary). */
export const utcDay = (ms = Date.now()) => new Date(ms).toISOString().slice(0, 10);

/** Money for messages: $25, $24.80, $0.0035. */
export function formatUsd(usd) {
    if (usd === Infinity) return 'no limit';
    if (!Number.isFinite(usd)) return '$?';
    const n = Math.max(0, usd);
    if (Number.isInteger(n)) return `$${n}`;
    if (n >= 1) return `$${n.toFixed(2)}`;
    const fixed = n.toFixed(4).replace(/0+$/, '');
    return `$${fixed.split('.')[1]?.length < 2 ? n.toFixed(2) : fixed}`;
}

const json = (n) => (Number.isFinite(n) ? Math.round(n * 10000) / 10000 : null); // Infinity -> null in JSON

/**
 * Decide whether a request may be submitted.
 * @param {{ usd: number|null, basis?: string, reason?: string }} estimate  estimateCost() result
 * @param {number} spentToday  committed USD so far today
 * @param {{ dailyCapUsd: number, maxRequestUsd: number, unknownPrice: 'allow'|'block' }} config
 * @param {string} [label]  model name for messages
 * @returns {{ ok: true, committedUsd: number, priced: boolean } | { ok: false, code: string, error: string, body: object }}
 */
export function decideSpend(estimate, spentToday, config, label = 'this model') {
    const spent = Number.isFinite(spentToday) ? spentToday : 0;
    const usd = estimate && Number.isFinite(estimate.usd) ? estimate.usd : null;
    const refuse = (code, error) => ({
        ok: false,
        code,
        error,
        body: {
            error,
            code,
            estimate: estimate ? { usd, basis: estimate.basis || 'unknown', ...(estimate.reason ? { reason: estimate.reason } : {}) } : null,
            spentToday: json(spent),
            cap: json(config.dailyCapUsd),
            maxRequest: json(config.maxRequestUsd),
        },
    });

    if (usd === null) {
        if (config.unknownPrice === 'block') {
            return refuse('unknown_price', `Can't estimate the cost of ${label}${estimate?.reason ? ` (${estimate.reason})` : ''}, and SPEND_UNKNOWN_PRICE=block refuses unpriced requests`);
        }
        return { ok: true, committedUsd: 0, priced: false };
    }
    if (usd > config.maxRequestUsd + EPSILON) {
        return refuse('request_max', `This request is estimated at ${formatUsd(usd)}, above the per-request maximum of ${formatUsd(config.maxRequestUsd)}`);
    }
    if (spent + usd > config.dailyCapUsd + EPSILON) {
        return refuse('daily_cap', `Daily spend cap reached: ${formatUsd(spent)} of ${formatUsd(config.dailyCapUsd)} used today (UTC); this request needs about ${formatUsd(usd)}`);
    }
    return { ok: true, committedUsd: usd, priced: true };
}

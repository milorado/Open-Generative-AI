// Submit de-duplication for the gateway. The studio sends an Idempotency-Key
// header with each submit (one per Generate click, reused by its retries). A
// repeat of a key whose submit succeeded gets the same answer (same
// request_id) instead of a second paid job; a repeat that arrives while the
// first is still in flight waits for it. Definitively refused submits are forgotten, so a
// retry after a refusal really retries. In memory: survives page reloads,
// not server restarts. The gateway also replays durable submission keys from
// the SQLite ledger; uncertain responses remain cached rather than retried.

export const IDEMPOTENCY_TTL_MS = 30 * 60 * 1000;
const MAX_ENTRIES = 1000;
const KEY_PATTERN = /^[A-Za-z0-9_-]{8,128}$/;

/** The header value if it is a usable key, else null. */
export function idempotencyKey(value) {
    const key = typeof value === 'string' ? value.trim() : '';
    return KEY_PATTERN.test(key) ? key : null;
}

/**
 * @param {{ ttlMs?: number, max?: number, now?: () => number }} [options]
 * run(key, fn): fn() -> Promise<{ status, body }>; resolves with
 * { status, body, replayed } where replayed is true for a repeat.
 */
export function createIdempotencyCache({ ttlMs = IDEMPOTENCY_TTL_MS, max = MAX_ENTRIES, now = Date.now } = {}) {
    const entries = new Map(); // key -> { at, promise }

    const prune = () => {
        const cutoff = now() - ttlMs;
        for (const [key, entry] of entries) {
            if (entry.at < cutoff || entries.size > max) entries.delete(key);
            else break; // Map keeps insertion order: the rest are newer
        }
    };

    return {
        get size() { return entries.size; },
        async run(key, fn) {
            prune();
            const hit = key ? entries.get(key) : null;
            if (hit) return { ...(await hit.promise), replayed: true };
            const promise = Promise.resolve().then(fn);
            if (key) {
                entries.set(key, { at: now(), promise });
                promise.then(
                    (result) => { if (!(result?.status >= 200 && result.status < 300) && result?.body?.code !== 'submission_uncertain') entries.delete(key); },
                    () => entries.delete(key),
                );
            }
            return { ...(await promise), replayed: false };
        },
    };
}

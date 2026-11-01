// Moving a job its backend accepted, then refused to run.
//
// A submit that a backend with unbilledFailure() accepted keeps its payload
// here for a while (remember). If that backend then fails it in a way it says
// was never billed (the model refused to run, e.g. retired upstream), the first
// poll that sees the failure resubmits it to the next backend (afterFailure):
// priced and cap-checked like any submit, while the failed job is already
// refunded. Every later poll of the old id follows the new one (movedTo).
// Other failures, and jobs whose payload is gone (after a restart), stay
// failures: a job that may already have been billed is never run twice.
// Two polls racing on the same failure share one attempt.

import { candidatesAfterFailure, submitWithFallback } from './backendFallback.js';

export const MOVABLE_KEEP_MS = 3 * 60 * 60 * 1000;

/**
 * @param {object} deps
 *   submit(backend, endpoint, payload, media) -> { ok, response, error?, accepted?: { request_id, backend } }
 *   library() -> Library (markMoved / movedTo), may throw when unavailable
 * @returns {{ remember, movedTo, afterFailure }}
 */
export function createJobMover({ submit, library = () => null, keepMs = MOVABLE_KEEP_MS, log = console.warn } = {}) {
    const movable = new Map(); // request id -> { endpoint, payload, media, candidates }
    const moving = new Map(); // request id -> Promise<move | { backend, error } | null>
    const moves = new Map(); // request id -> move (also in the Library's moved_to)
    const forget = (map, id) => setTimeout(() => map.delete(id), keepMs).unref?.();
    const lib = () => {
        try {
            return library();
        } catch {
            return null;
        }
    };

    return {
        /** A backend that may fail unbilled accepted this request; keep what's needed to move it. */
        remember(requestId, { endpoint, payload, media = {}, candidates }) {
            movable.set(requestId, { endpoint, payload, media, candidates });
            forget(movable, requestId);
        },

        /** { request_id, backend?, from?, reason? } of the job that took this one over, or null. */
        movedTo(id) {
            if (moves.has(id)) return moves.get(id);
            let requestId = null;
            try {
                requestId = lib()?.movedTo(id) || null;
            } catch { /* library unavailable */ }
            return requestId ? { request_id: requestId } : null;
        },

        /**
         * `backend` answered a poll of `id` with a failed `result`.
         * @returns {Promise<null | { request_id, backend, from, reason } | { backend, error }>}
         *   null: answer the failure as it is; a move: the job runs again there;
         *   { backend, error }: it could have moved but the next backend refused it (cap, error).
         */
        afterFailure(backend, id, result) {
            if (!moving.has(id)) {
                moving.set(id, (async () => {
                    const entry = movable.get(id);
                    if (!entry) return null;
                    const rest = candidatesAfterFailure(entry.candidates, backend, result?.error, { payload: entry.payload });
                    if (!rest.length) return null;
                    movable.delete(id);
                    let accepted = null;
                    const response = await submitWithFallback(rest, async (next) => {
                        const outcome = await submit(next, entry.endpoint, entry.payload, entry.media);
                        if (outcome?.accepted) accepted = outcome.accepted;
                        return outcome;
                    }, { payload: entry.payload });
                    if (!accepted) {
                        const body = response?.json ? await response.json().catch(() => ({})) : {};
                        return { backend: rest[0].name, error: body?.error || 'no backend accepted it' };
                    }
                    const move = { ...accepted, from: backend.name, reason: result?.error || null };
                    moves.set(id, move);
                    try {
                        lib()?.markMoved(id, accepted.request_id);
                    } catch { /* the in-memory move still holds */ }
                    log(`[gateway] ${backend.name} failed ${id} without billing (${result?.error}); moved to ${accepted.backend} as ${accepted.request_id}`);
                    return move;
                })());
                forget(moving, id);
            }
            return moving.get(id);
        },
    };
}

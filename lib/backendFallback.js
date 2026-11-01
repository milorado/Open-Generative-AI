// Picks the backend that runs a submit, in preference order (the last candidate
// is the fallback): a preferred backend at its concurrency limit is skipped, and
// one that refuses the submit (attempt.ok === false) hands the request to the
// next — if it allows fallback for that error and the next one is configured.
// A backend that pins the request (pins(payload), e.g. BytePlus-only assets) is
// never skipped or fallen back from; when it's busy, busyResponse(backend) is sent.
//   candidates: backends ({ name, busy?(), pins?(payload), fallbackOnError?: boolean | (error) => boolean, configured() })
//   attempt(backend) -> Promise<{ ok, response, error? }>
//   returns the response to send, or null when no candidate could run it.
export async function submitWithFallback(candidates, attempt, { payload, onFallback = () => {}, busyResponse = () => null } = {}) {
    for (let i = 0; i < candidates.length; i++) {
        const backend = candidates[i];
        const pinned = Boolean(backend.pins?.(payload));
        const next = pinned ? null : candidates[i + 1];
        if (backend.busy?.()) {
            if (pinned) return busyResponse(backend);
            if (next) continue;
        }
        const result = await attempt(backend);
        const allowed = typeof backend.fallbackOnError === 'function' ? backend.fallbackOnError(result.error) : Boolean(backend.fallbackOnError);
        if (result.ok || !next || !allowed || !next.configured()) return result.response;
        onFallback(backend, next, result.error);
    }
    return null;
}

// A job a backend accepted and then failed on its side may move on only when
// that backend says the failure cost nothing (unbilledFailure(error): the model
// refused to run, e.g. retired upstream). Any other failure, one we can't
// classify, or a pinned request stays a failure: never re-run a job that may
// already have been billed.
//   returns the candidates after `failed` that may take it (configured ones),
//   in order, for submitWithFallback; [] when the failure must be surfaced.
export function candidatesAfterFailure(candidates, failed, error, { payload } = {}) {
    const i = candidates.indexOf(failed);
    if (i < 0 || failed.pins?.(payload)) return [];
    if (typeof failed.unbilledFailure !== 'function' || !failed.unbilledFailure(error)) return [];
    return candidates.slice(i + 1).filter((b) => b.configured());
}

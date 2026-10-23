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

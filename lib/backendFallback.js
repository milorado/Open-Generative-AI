// Picks the backend that runs a submit, in preference order (the last candidate
// is the fallback): a preferred backend at its concurrency limit is skipped, and
// one that refuses the submit (attempt.ok === false) hands the request to the
// next — if it opts into fallback and the next one is configured.
//   candidates: backends ({ name, busy?(), fallbackOnError?, configured() })
//   attempt(backend) -> Promise<{ ok, response, error? }>
//   returns the response to send, or null when no candidate could run it.
export async function submitWithFallback(candidates, attempt, { onFallback = () => {} } = {}) {
    for (let i = 0; i < candidates.length; i++) {
        const backend = candidates[i];
        const next = candidates[i + 1];
        if (next && backend.busy?.()) continue;
        const result = await attempt(backend);
        if (result.ok || !next || !backend.fallbackOnError || !next.configured()) return result.response;
        onFallback(backend, next, result.error);
    }
    return null;
}

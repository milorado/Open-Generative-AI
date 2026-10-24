// Replicate deletes outputs an hour after a prediction, so the gateway copies
// finished outputs to fal storage once and hands out the copies. The first
// finished poll records those copies in the Library, so later polls (another
// tab, the server-side watcher, a poll after a restart) reuse them instead of
// uploading the same file again.

import { allowedMediaUrl } from '../library/copy.js';
import { REPLICATE_MEDIA_HOSTS } from './models.js';

/**
 * The re-hosted URLs already recorded for a request, or null when there is no
 * complete set (nothing recorded yet, a different number of outputs, or a
 * recorded URL that is still on Replicate because re-hosting failed).
 * rows: library.outputsForRequest(requestId); count: outputs Replicate returned.
 */
export function recordedRehost(rows, count) {
    if (!Array.isArray(rows) || !rows.length || rows.length !== count) return null;
    const urls = rows.map((r) => r?.url);
    if (urls.some((u) => !u || allowedMediaUrl(u, REPLICATE_MEDIA_HOSTS))) return null;
    return urls;
}

/**
 * A finished job's answer from the Library alone ({ status: 'completed', outputs })
 * once its re-hosted outputs are recorded, else null. Replicate deletes outputs
 * after an hour, so polling it again later reports "no output"; the Library copy
 * is the real answer.
 */
export function recordedResult(library, requestId) {
    const job = library?.jobByRequestId?.(requestId);
    if (job?.status !== 'completed') return null;
    const rows = library.outputsForRequest(requestId);
    const outputs = recordedRehost(rows, rows.length);
    return outputs ? { status: 'completed', outputs } : null;
}

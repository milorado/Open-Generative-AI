// Records a free server-side tool result (fit, keep audio, assemble) in the
// Library as a finished $0 job, so it is copied there and shows up with the
// rest of the outputs. Returns the job's request id.

import crypto from 'node:crypto';
import { getLibrary, jobPolled } from '../library/index.js';

export function recordToolResult({ endpoint, name, label = '', url, kind = 'video', params = {} }) {
    const requestId = `tool_${crypto.randomUUID()}`;
    try {
        const library = getLibrary();
        library.insertJob({
            backend: 'fal',
            endpoint,
            modelName: label ? `${name} · ${String(label).slice(0, 80)}` : name,
            kind,
            params,
            estimate: { usd: 0, basis: 'ffmpeg on the studio server (free)' },
            priced: true,
            status: 'running',
            requestId,
        });
        jobPolled({ backend: 'fal', endpoint, kind }, requestId, { status: 'completed', outputs: [url] });
    } catch (error) {
        console.warn(`[tools] could not record ${name} in the library: ${error.message}`);
    }
    return requestId;
}

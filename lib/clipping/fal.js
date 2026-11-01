// Every fal.ai call the Clipping pipeline makes, one function per call. Uses
// the server's FAL_KEY. The pipeline puts transcribe() in the spend ledger
// (meteredTranscribe in pipeline.js); storage uploads are free.
//   uploadToFal(file, ...)  fal storage upload (free)       -> URL
//   transcribe(...)         speech-to-text (billed per minute of audio)

import { openAsBlob } from 'node:fs';
import path from 'node:path';
import { createFalClient } from '@fal-ai/client';
import { gatewayModels } from 'studio/src/models.js';

// Catalog entry (packages/studio/src/models.js utilityModels) and its fal id.
export const STT_ENDPOINT = 'elevenlabs-scribe-v2';
export const sttModel = () => gatewayModels[STT_ENDPOINT];

export class FalCallError extends Error {
    constructor(message, status = 502) {
        super(message);
        this.name = 'FalCallError';
        this.status = status;
    }
}

let cached = null;
function client() {
    const key = process.env.FAL_KEY;
    if (!key) throw new FalCallError('FAL_KEY is not configured on the server', 503);
    if (!cached || cached.key !== key) cached = { key, fal: createFalClient({ credentials: key }) };
    return cached.fal;
}

const detail = (error) => {
    const d = error?.body?.detail;
    if (typeof d === 'string') return d;
    if (d) return JSON.stringify(d).slice(0, 300);
    return error?.message || 'fal request failed';
};

/** Uploads a local file to fal storage; returns its public URL. */
export async function uploadToFal(filePath, { contentType, fileName } = {}) {
    const blob = await openAsBlob(filePath, { type: contentType || 'application/octet-stream' });
    const file = new File([blob], fileName || path.basename(filePath), { type: contentType || blob.type });
    try {
        return await client().storage.upload(file);
    } catch (error) {
        throw new FalCallError(`fal storage upload failed: ${detail(error)}`);
    }
}

const sleep = (ms, signal) => new Promise((resolve, reject) => {
    if (signal?.aborted) return reject(signal.reason);
    const t = setTimeout(resolve, ms);
    signal?.addEventListener('abort', () => {
        clearTimeout(t);
        reject(signal.reason);
    }, { once: true });
});

/**
 * Word-timestamped transcription with ElevenLabs Scribe v2 on fal's queue.
 * Polls until done; on abort it cancels the fal request and rethrows.
 * Returns fal's output: { text, language_code, language_probability, words: [{ text, start, end, type }] }.
 */
export async function transcribe({ audioUrl, languageCode = '', signal, onStatus, timeoutMs = 45 * 60 * 1000 }) {
    const fal = client();
    const model = sttModel();
    const input = { ...model.fal.defaults, audio_url: audioUrl };
    if (languageCode) input.language_code = languageCode;
    let requestId;
    try {
        ({ request_id: requestId } = await fal.queue.submit(model.fal.id, { input }));
    } catch (error) {
        throw new FalCallError(`Transcription could not start: ${detail(error)}`);
    }
    const deadline = Date.now() + timeoutMs;
    try {
        for (;;) {
            const status = await fal.queue.status(model.fal.id, { requestId });
            onStatus?.(status.status, status.queue_position);
            if (status.status === 'COMPLETED') break;
            if (Date.now() > deadline) throw new FalCallError('Transcription timed out', 504);
            await sleep(3000, signal);
        }
        const { data } = await fal.queue.result(model.fal.id, { requestId });
        return data;
    } catch (error) {
        if (signal?.aborted) {
            await fal.queue.cancel(model.fal.id, { requestId }).catch(() => {});
            throw error;
        }
        if (error instanceof FalCallError) throw error;
        throw new FalCallError(`Transcription failed: ${detail(error)}`);
    }
}

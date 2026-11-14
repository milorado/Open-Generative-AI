// Entry point for server code: the shared Library instance, and the two hooks
// the generation gateway calls for every job, whatever the backend:
//
//   beginJob()   before submitting: price it, check the caps, record it
//   jobAccepted() / jobRejected()   after the backend answered the submit
//   jobPolled()  on every poll answer: record completion/failure, start copies

import { Library } from './db.js';
import { dataDir } from './paths.js';
import { sanitizeParams, promptOf } from './sanitize.js';
import { kindForOutput } from './kinds.js';
import { scheduleCopies } from './copy.js';
import { reserveSpend } from '../spend/ledger.js';
import { readSpendConfig, decideSpend, utcDay } from '../spend/policy.js';

export { Library } from './db.js';

const instances = globalThis.__libraryInstances || (globalThis.__libraryInstances = new Map());

/** The Library for DATA_DIR (one per process). Throws if the database can't be opened. */
export function getLibrary(dir = dataDir()) {
    let lib = instances.get(dir);
    if (!lib) {
        lib = new Library(dir);
        instances.set(dir, lib);
        // Copies left pending by a restart resume in the background.
        setTimeout(() => scheduleCopies(lib), 0);
    }
    return lib;
}

/**
 * Price and record a job before it is submitted.
 * @param {{ backend: string, endpoint: string, modelName?: string, kind?: string, payload: object, estimate: {usd, basis, reason?} }} job
 * @returns {{ ok: true, jobId, committedUsd, priced, estimate } | { ok: false, status: number, body: object }}
 */
export function beginJob(job, { library, config = readSpendConfig(), now = Date.now() } = {}) {
    let lib = library;
    try {
        lib = lib || getLibrary();
    } catch (error) {
        // Fail closed: without the ledger the caps can't be enforced.
        console.error('[library] unavailable', error);
        return { ok: false, status: 503, body: { error: `Spend ledger unavailable (${error.message}). Check that DATA_DIR is writable.` } };
    }
    let result;
    try {
        result = reserveSpend(lib, {
            backend: job.backend,
            endpoint: job.endpoint,
            modelName: job.modelName || null,
            kind: job.kind || null,
            prompt: promptOf(job.payload),
            params: sanitizeParams(job.payload),
            estimate: job.estimate,
            submissionKey: job.submissionKey,
        }, { config, now });
    } catch (error) {
        console.error('[library] spend check failed', error);
        return { ok: false, status: 503, body: { error: `Spend ledger error (${error.message})` } };
    }
    if (!result.ok) return { ok: false, status: 402, body: result.body };
    return { ...result, estimate: job.estimate };
}

/**
 * The spend decision for a job without recording it (used when the backend
 * can't run it anyway, so a cap refusal still answers 402 first).
 * @returns {{ ok: true } | { ok: false, status: number, body: object }}
 */
export function checkJob(job, { library, config = readSpendConfig(), now = Date.now() } = {}) {
    try {
        const lib = library || getLibrary();
        const decision = decideSpend(job.estimate, lib.committedOn(utcDay(now)), config, job.modelName || job.endpoint);
        return decision.ok ? { ok: true } : { ok: false, status: 402, body: decision.body };
    } catch (error) {
        console.error('[library] spend check failed', error);
        return { ok: false, status: 503, body: { error: `Spend ledger unavailable (${error.message}). Check that DATA_DIR is writable.` } };
    }
}

function safely(label, fn) {
    try {
        return fn();
    } catch (error) {
        console.error(`[library] ${label} failed`, error);
        return null;
    }
}

/** The backend accepted the submit. */
export function jobAccepted(jobId, requestId, { library } = {}) {
    return safely('record submit', () => (library || getLibrary()).markSubmitted(jobId, requestId));
}

/** The backend refused the submit (or we never reached it): refund. */
export function jobRejected(jobId, error, { library } = {}) {
    return safely('record rejected submit', () => (library || getLibrary()).markFailed(jobId, error));
}

/**
 * A poll answered. Records the job's end state once and queues output copies.
 * Never throws: the poll response must not depend on the library.
 * @param {{ backend: string, endpoint?: string, modelName?: string, kind?: string }} source  for ids submitted before the library existed
 * @param {string} requestId
 * @param {{ status: string, outputs?: string[], error?: string, usage?: { tokens?: number, usd?: number } }} result
 */
export function jobPolled(source, requestId, result, { library, copy = true } = {}) {
    const status = String(result?.status || '').toLowerCase();
    if (status !== 'completed' && status !== 'failed') return null;
    return safely('record poll', () => {
        const lib = library || getLibrary();
        let job = lib.jobByRequestId(requestId);
        if (!job) {
            if (!source?.endpoint) return null;
            // Submitted before the library existed (or the database was reset):
            // record it unpriced so its outputs still reach the library.
            const jobId = lib.insertJob({
                backend: source.backend,
                endpoint: source.endpoint,
                modelName: source.modelName || null,
                kind: source.kind || null,
                estimate: { usd: null, basis: 'not recorded at submit' },
                status: 'running',
                requestId,
            });
            job = lib.getJob(jobId);
        }
        if (status === 'failed') {
            lib.markFailed(job.id, result.error || 'Generation failed');
            return { jobId: job.id, status };
        }
        const ids = lib.markCompleted(job.id, result.outputs || [], { kindOf: (url) => kindForOutput({ url }, job.kind), usage: result.usage });
        if (ids?.length && copy) setTimeout(() => scheduleCopies(lib), 0);
        return { jobId: job.id, status, outputIds: ids || [] };
    });
}

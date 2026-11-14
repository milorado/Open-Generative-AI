import fs from 'node:fs/promises';
import { NextResponse } from 'next/server';
import { createFalClient, ApiError } from '@fal-ai/client';
import { getGatewayModel, toFalInput, extractOutputs, encodeRequestId, decodeRequestId, initiateFalUpload } from '@/lib/falGateway';
import { parseUploadRequest, FAL_UPLOAD_HOSTS } from '@/lib/upload';
import { beginJob, checkJob, jobAccepted, jobPolled } from '@/lib/library';
import { kindForEndpoint } from '@/lib/library/kinds';
import { registerMediaHosts, allowedMediaUrl } from '@/lib/library/copy';
import { estimateFalRequest } from '@/lib/spend/estimate';
import { measureMedia } from '@/lib/spend/mediaLength';
import { createHiggsfieldClient, isHiggsfieldConfigured, higgsfieldErrorResponse, HiggsfieldNotFoundError } from '@/lib/higgsfield/client';
import {
    getHiggsfieldModel,
    toHiggsfieldInput,
    isHiggsfieldRequestId,
    decodeRequestId as decodeHiggsfieldRequestId,
    submitHiggsfield,
    pollHiggsfield,
} from '@/lib/higgsfield/gateway';
import { higgsfieldT2iModels, higgsfieldI2iModels, higgsfieldCharacterModels } from 'studio/src/higgsfieldModels.js';
import { createArkClient, isBytePlusConfigured, bytePlusModelId, safetyIdentifier, BytePlusError, isFaceBlock } from '@/lib/byteplus/client';
import { getBytePlusImageModel, toArkImageRequest, estimateBytePlusImage, imageUrlFrom, isBytePlusImageRequestId, encodeImageRequestId, decodeImageRequestId } from '@/lib/byteplus/seedream';
import {
    BYTEPLUS_ENDPOINTS,
    BYTEPLUS_MEDIA_HOSTS,
    toArkTask,
    toGatewayStatus,
    isBytePlusRequestId,
    encodeRequestId as encodeBytePlusRequestId,
    decodeRequestId as decodeBytePlusRequestId,
    createSlots,
    concurrencyLimit,
    queuesWhenBusy,
    requiresBytePlus,
    hasVideoInput,
    TASK_EXPIRES_AFTER_S,
} from '@/lib/byteplus/seedance';
import { estimateBytePlusSeedance } from 'studio/src/pricing.js';
import { createReplicateClient, isReplicateConfigured, ReplicateError } from '@/lib/replicate/client';
import {
    REPLICATE_ENDPOINTS,
    REPLICATE_MEDIA_HOSTS,
    REPLICATE_COPY_HOSTS,
    toReplicateRequest,
    toGatewayStatus as toReplicateStatus,
    isReplicateRequestId,
    encodeRequestId as encodeReplicateRequestId,
    decodeRequestId as decodeReplicateRequestId,
    isUnbilledFailure as isUnbilledReplicateFailure,
} from '@/lib/replicate/models';
import { estimateReplicateRequest, estimateTripoRequest } from '@/lib/spend/estimate';
import { createTripoClient, isTripoConfigured, TripoError, isContentPolicy } from '@/lib/tripo/client';
import {
    TRIPO_ENDPOINTS,
    TRIPO_MEDIA_HOSTS,
    toTripoRequest,
    toGatewayStatus as toTripoStatus,
    isTripoRequestId,
    encodeRequestId as encodeTripoRequestId,
    decodeRequestId as decodeTripoRequestId,
} from '@/lib/tripo/models';
import { getLibrary } from '@/lib/library';
import { resolveMediaPath, contentTypeFor } from '@/lib/library/paths';
import { TRIPO_TOOLS, TRIPO_ONLY_TOOLS, isTripoEndpoint } from '@/lib/tripo/models';
import { resolveModelSource } from '@/lib/tripo/source';
import { submitWithFallback } from '@/lib/backendFallback';
import { createJobMover } from '@/lib/jobMoves';
import { recordedRehost, recordedResult } from '@/lib/replicate/rehost';
import { createIdempotencyCache, idempotencyKey } from '@/lib/idempotency';
import { settleSubmissionError, uncertainSubmission } from '@/lib/submission';

// Our generation gateway. The studio client (packages/studio/src/muapi.js)
// calls /api/api/v1/* with MuAPI-shaped requests; we run them on a backend
// (fal today) with the server's key so no key ever reaches the browser.
//   POST {endpoint}                 submit a job       -> { request_id }
//                                   402 { error, estimate, spentToday, cap } when a spend cap refuses it
//   GET  predictions/{id}/result    poll a job         -> { status, outputs? }
//   POST predictions/{id}/cancel    cancel a job that hasn't started -> { cancelled, reason? }
//   A submit may carry an Idempotency-Key header: a repeat of a key that was
//   accepted gets the same request_id back instead of a second job (lib/idempotency).
//   POST upload_url                 signed upload URL  -> { upload_url, file_url }
//        { content_type, file_name, multipart? }; the browser then PUTs the
//        file straight to fal's CDN (protocol in lib/upload.js).
//
// Every submit, whatever the backend, goes through the same steps:
//   1. the backend prices it (estimate), 2. beginJob() checks the spend caps
//   (lib/spend) and records the job in the library (lib/library) — a refusal
//   is a 402 and nothing is sent, 3. the backend submits, 4. every poll answer
//   is recorded by jobPolled(), which also copies finished outputs to
//   DATA_DIR/media in the background.

// ─── Backends ────────────────────────────────────────────────────────────────
// A backend owns a set of endpoints and the request ids it hands out.
//   name                  stored on library jobs ('fal', 'higgsfield', ...)
//   mediaHosts            hosts its output URLs live on (copied to DATA_DIR/media)
//   model(endpoint)       { name, kind } or null if the endpoint isn't this backend's
//   ownsRequestId(id)     true for ids this backend issued (ids must not collide)
//   endpointOf(id)        endpoint encoded in one of its ids (for jobs the library missed)
//   configured()          credentials present?
//   unavailable()         the 503 response when they aren't
//   estimate(endpoint, payload, opts)  -> { usd|null, basis, reason? } (may be async);
//                                opts = measured input media ({ mediaSeconds, inputVideoSeconds })
//   submit(endpoint, payload)    -> { request_id }
//   poll(id)                     -> { status: 'processing'|'completed'|'failed', outputs?, error? } or null (unknown id)
//   errorResponse(error)         -> NextResponse for a thrown backend error
// Optional:
//   accepts(endpoint, payload)   false = can't run this exact request; skip to the next backend
//   busy() / pins(payload) / fallbackOnError(error)   see lib/backendFallback.js
//   unbilledFailure(error)       true = a job it accepted then failed was never billed
//                                (the model refused to run), so it may move to the next backend
//   cancel(id)                   -> { cancelled, reason? }; only jobs still queued can be cancelled
//
// To add Higgsfield: build a backend object from lib/higgsfield (endpoints
// prefixed `hf-`, ids prefixed `hf_`) and put it before `fal` in BACKENDS.
// fal's decodeRequestId() rejects hf_ ids, so the order only matters for speed.

function getFal() {
    const key = process.env.FAL_KEY;
    if (!key) return null;
    return createFalClient({ credentials: key });
}

function falError(error) {
    if (error instanceof ApiError) {
        const detail = error.body?.detail;
        const message = typeof detail === 'string' ? detail : JSON.stringify(detail ?? error.message);
        // 401/403 from fal means our server key is wrong, not the user's: report it as a server error.
        const status = error.status === 401 || error.status === 403 ? 502 : error.status;
        return NextResponse.json({ error: message }, { status });
    }
    return NextResponse.json({ error: error.message }, { status: 500 });
}

const falBackend = {
    name: 'fal',
    mediaHosts: FAL_UPLOAD_HOSTS,
    model(endpoint) {
        const model = getGatewayModel(endpoint);
        return model ? { name: model.name, kind: kindForEndpoint(endpoint) } : null;
    },
    ownsRequestId: (id) => decodeRequestId(id) !== null,
    endpointOf: (id) => decodeRequestId(id)?.model.endpoint ?? null,
    // Meshy rigging (the auto-rig backup) needs a public URL of the model.
    accepts: (endpoint, payload) => endpoint !== 'tripo-rig' || Boolean(payload?.model_url),
    configured: () => Boolean(process.env.FAL_KEY),
    unavailable: () => NextResponse.json({ error: 'FAL_KEY is not configured on the server' }, { status: 503 }),
    estimate: (endpoint, payload, opts) => estimateFalRequest(endpoint, payload, opts),
    async submit(endpoint, payload) {
        const model = getGatewayModel(endpoint);
        const input = toFalInput(model, payload);
        const { request_id } = await getFal().queue.submit(model.fal.id, { input });
        return { request_id: encodeRequestId(model.endpoint, request_id) };
    },
    async poll(id) {
        const decoded = decodeRequestId(id);
        if (!decoded) return null;
        const { model, falRequestId } = decoded;
        const fal = getFal();
        const status = await fal.queue.status(model.fal.id, { requestId: falRequestId });
        if (status.status !== 'COMPLETED') return { status: 'processing', queue_position: status.queue_position };
        try {
            const { data } = await fal.queue.result(model.fal.id, { requestId: falRequestId });
            return { status: 'completed', outputs: extractOutputs(data) };
        } catch (error) {
            // A finished job whose result can't be fetched failed on fal's side (validation, NSFW, ...).
            if (error instanceof ApiError && error.status < 500) {
                const detail = error.body?.detail;
                return { status: 'failed', error: typeof detail === 'string' ? detail : JSON.stringify(detail ?? error.message) };
            }
            throw error;
        }
    },
    async cancel(id) {
        const decoded = decodeRequestId(id);
        if (!decoded) return null;
        try {
            await getFal().queue.cancel(decoded.model.fal.id, { requestId: decoded.falRequestId });
            return { cancelled: true };
        } catch (error) {
            // fal answers 400 once a job has started or finished.
            if (error instanceof ApiError && error.status < 500) return { cancelled: false, reason: 'It has already started on fal, so it can no longer be cancelled.' };
            throw error;
        }
    },
    errorResponse: falError,
};

// Higgsfield's official API (optional: HIGGSFIELD_API_KEY + HIGGSFIELD_SECRET).
// Prices come from its /estimate endpoint; outputs are listed in the library but
// not copied until we know which hosts its CDN serves from (mediaHosts empty).
const HF_IMAGE_ENDPOINTS = new Set([...higgsfieldT2iModels, ...higgsfieldI2iModels, ...higgsfieldCharacterModels].map((m) => m.endpoint));

const higgsfieldBackend = {
    name: 'higgsfield',
    mediaHosts: [],
    model(endpoint) {
        const model = getHiggsfieldModel(endpoint);
        return model ? { name: model.name, kind: HF_IMAGE_ENDPOINTS.has(endpoint) ? 'image' : 'video' } : null;
    },
    ownsRequestId: isHiggsfieldRequestId,
    endpointOf: (id) => decodeHiggsfieldRequestId(id)?.model.endpoint ?? null,
    configured: () => isHiggsfieldConfigured(),
    unavailable: () => NextResponse.json({ error: 'HIGGSFIELD_API_KEY and HIGGSFIELD_SECRET are not configured on the server' }, { status: 503 }),
    async estimate(endpoint, payload) {
        const model = getHiggsfieldModel(endpoint);
        if (!isHiggsfieldConfigured() || model.hf.lifecycle === 'custom-reference') {
            return { usd: null, basis: 'unknown', reason: 'no Higgsfield estimate available' };
        }
        const quote = await createHiggsfieldClient().estimate(model.hf.path, toHiggsfieldInput(model, payload));
        const usd = Number(quote?.usd);
        return Number.isFinite(usd) ? { usd, basis: `Higgsfield estimate (${quote.credits ?? '?'} credits)` } : { usd: null, basis: 'unknown', reason: 'estimate had no usd' };
    },
    submit: (endpoint, payload) => submitHiggsfield(createHiggsfieldClient(), endpoint, payload),
    async poll(id) {
        try {
            return await pollHiggsfield(createHiggsfieldClient(), id);
        } catch (error) {
            if (error instanceof HiggsfieldNotFoundError) return null;
            throw error;
        }
    },
    errorResponse(error) {
        const { status, body } = higgsfieldErrorResponse(error);
        return NextResponse.json(body, { status });
    },
};

// BytePlus ModelArk (optional: BYTEPLUS_API_KEY) runs the Seedance 2.5 endpoints
// (text, image and reference to video) at roughly half fal's price. It only
// claims them while configured; otherwise, or when BytePlus refuses a submit
// (busy, account problem), the same request goes to fal. When
// BYTEPLUS_MAX_CONCURRENCY tasks (default 3) are already running, new ones
// join Ark's own queue, or go to fal with BYTEPLUS_WHEN_BUSY=fal. Every task
// expires on Ark after TASK_EXPIRES_AFTER_S and is watched server-side a little
// longer, which records it (with Ark's billed tokens) and copies the video to
// the library even if no browser is polling any more (Ark deletes it after 24 h).
const bytePlusSlots = createSlots({ limit: concurrencyLimit() });
const BYTEPLUS_WATCH_INTERVAL_MS = 20_000;
const BYTEPLUS_WATCH_FOR_MS = (TASK_EXPIRES_AFTER_S + 30 * 60) * 1000;

const bytePlusBackend = {
    name: 'byteplus',
    mediaHosts: BYTEPLUS_MEDIA_HOSTS,
    model(endpoint) {
        if (!BYTEPLUS_ENDPOINTS.has(endpoint) || !isBytePlusConfigured()) return null;
        const model = getGatewayModel(endpoint);
        return model ? { name: `${model.name} (BytePlus)`, kind: 'video' } : null;
    },
    ownsRequestId: isBytePlusRequestId,
    endpointOf: (id) => decodeBytePlusRequestId(id)?.endpoint ?? null,
    configured: () => isBytePlusConfigured(),
    unavailable: () => NextResponse.json({ error: 'BYTEPLUS_API_KEY is not configured on the server' }, { status: 503 }),
    estimate: (endpoint, payload, opts) => estimateBytePlusSeedance(endpoint, payload, opts),
    busy: () => !queuesWhenBusy() && !bytePlusSlots.available(),
    // Requests using BytePlus-only inputs (asset://…, BytePlus originals) stay here.
    pins: (payload) => requiresBytePlus(payload),
    // A face block would very likely repeat on fal (same model and moderation),
    // and the fix is a trusted face on BytePlus — so answer with that instead.
    fallbackOnError: (error) => !(error instanceof BytePlusError && isFaceBlock(error.code)),
    async submit(endpoint, payload) {
        const task = toArkTask(endpoint, payload, { model: bytePlusModelId(), safetyIdentifier: safetyIdentifier() });
        const taskId = await createArkClient().createTask(task);
        const requestId = encodeBytePlusRequestId(endpoint, taskId, { videoInput: hasVideoInput(task) });
        bytePlusSlots.take(requestId);
        watchBytePlus(requestId);
        return { request_id: requestId };
    },
    async poll(id) {
        const decoded = decodeBytePlusRequestId(id);
        if (!decoded) return null;
        let result;
        try {
            result = toGatewayStatus(await createArkClient().getTask(decoded.taskId), { videoInput: decoded.videoInput });
        } catch (error) {
            if (error instanceof BytePlusError && error.httpStatus === 404) {
                bytePlusSlots.release(id);
                return null;
            }
            throw error;
        }
        if (result.status !== 'processing') bytePlusSlots.release(id);
        return result;
    },
    // Ark deletes queued tasks; a running one can't be cancelled.
    async cancel(id) {
        const decoded = decodeBytePlusRequestId(id);
        if (!decoded) return null;
        try {
            await createArkClient().cancelTask(decoded.taskId);
        } catch (error) {
            if (error instanceof BytePlusError && error.httpStatus < 500) return { cancelled: false, reason: 'It is already running on BytePlus, so it can no longer be cancelled.' };
            throw error;
        }
        bytePlusSlots.release(id);
        return { cancelled: true };
    },
    errorResponse(error) {
        const status = error instanceof BytePlusError ? error.httpStatus : 500;
        return NextResponse.json({ error: error?.message || 'BytePlus request failed' }, { status });
    },
};

// Polls one job server-side until it ends (or forMs passes), recording the end
// state and copying outputs to the library even if no browser is polling any
// more. For backends whose outputs expire (BytePlus 24 h, Replicate 1 h).
const watchedJobs = new Set();

function watchJob(backend, requestId, { startedAt = Date.now(), intervalMs, forMs, kind = null, onEnd = () => {}, onGiveUp = () => {} }) {
    if (watchedJobs.has(requestId)) return;
    watchedJobs.add(requestId);
    const endpoint = backend.endpointOf(requestId);
    const tick = async () => {
        let done = false;
        try {
            if (!backend.configured()) return;
            const result = await backend.poll(requestId);
            if (!result) done = true;
            else if (result.status !== 'processing') {
                const info = endpoint ? backend.model(endpoint) : null;
                jobPolled({ backend: backend.name, endpoint, modelName: info?.name ?? null, kind: info?.kind ?? kind }, requestId, result);
                done = true;
            }
        } catch (error) {
            console.warn(`[${backend.name}] watching ${requestId}: ${error.message}`);
        } finally {
            const givingUp = !done && Date.now() - startedAt > forMs;
            if (givingUp) onGiveUp(requestId);
            if (done || givingUp) {
                watchedJobs.delete(requestId);
                onEnd(requestId);
            } else {
                setTimeout(tick, intervalMs).unref?.();
            }
        }
    };
    setTimeout(tick, intervalMs).unref?.();
}

function watchBytePlus(requestId, startedAt = Date.now()) {
    watchJob(bytePlusBackend, requestId, {
        startedAt,
        intervalMs: BYTEPLUS_WATCH_INTERVAL_MS,
        forMs: BYTEPLUS_WATCH_FOR_MS,
        kind: 'video',
        onEnd: (id) => bytePlusSlots.release(id),
        onGiveUp: cancelBytePlus,
    });
}

// Past its expiry a task should be gone; if Ark still lists it as queued, cancel
// it so it can't start (and bill) with nobody watching. A running task can't be
// cancelled. Best effort.
function cancelBytePlus(requestId) {
    const decoded = decodeBytePlusRequestId(requestId);
    if (!decoded) return;
    createArkClient().cancelTask(decoded.taskId).catch((error) => {
        if (!(error instanceof BytePlusError && error.httpStatus === 404)) console.warn(`[byteplus] could not cancel ${requestId}: ${error.message}`);
    });
}

// After a restart, pick up BytePlus tasks still running (Ark keeps results 24 h).
if (isBytePlusConfigured()) {
    try {
        const since = Date.now() - 24 * 60 * 60 * 1000;
        for (const job of getLibrary().runningJobs('byteplus', since)) {
            bytePlusSlots.take(job.request_id);
            watchBytePlus(job.request_id, job.created_at);
        }
    } catch (error) {
        console.warn(`[byteplus] could not resume running tasks: ${error.message}`);
    }
}

// Seedream 5.0 text-to-image on BytePlus: the trusted-face source for Seedance
// on BytePlus (packages/studio/src/bytePlusModels.js). Synchronous; the request
// id carries the image URL, so the poll returns it at once.
const bytePlusImageBackend = {
    name: 'byteplus',
    mediaHosts: BYTEPLUS_MEDIA_HOSTS,
    model(endpoint) {
        const model = getBytePlusImageModel(endpoint);
        return model ? { name: model.name, kind: 'image' } : null;
    },
    ownsRequestId: isBytePlusImageRequestId,
    endpointOf: (id) => decodeImageRequestId(id)?.endpoint ?? null,
    configured: () => isBytePlusConfigured(),
    unavailable: () => NextResponse.json({ error: 'BYTEPLUS_API_KEY is not configured on the server' }, { status: 503 }),
    estimate: (endpoint) => estimateBytePlusImage(endpoint),
    async submit(endpoint, payload) {
        const response = await createArkClient().generateImage(toArkImageRequest(endpoint, payload));
        return { request_id: encodeImageRequestId(endpoint, imageUrlFrom(response)) };
    },
    async poll(id) {
        const decoded = decodeImageRequestId(id);
        return decoded ? { status: 'completed', outputs: [decoded.url] } : null;
    },
    errorResponse(error) {
        const status = error?.httpStatus || 500;
        return NextResponse.json({ error: error?.message || 'BytePlus request failed' }, { status });
    },
};

// Replicate (optional: REPLICATE_API_TOKEN) runs the catalog models whose
// official Replicate listing is cheaper than fal (lib/replicate/models.js,
// docs/backend-pricing.md). Requests Replicate can't run exactly as asked, and
// any submit it refuses, go to fal. Replicate deletes outputs an hour after a
// prediction, so each one is watched server-side and copied to the library.
const REPLICATE_WATCH_INTERVAL_MS = 10_000;
const REPLICATE_WATCH_FOR_MS = 2 * 60 * 60 * 1000;

// Replicate deletes outputs an hour after a prediction, but studios keep the
// link they get back (history, "use as reference", hand-offs to other models).
// So finished outputs are re-hosted on fal storage (free, long-lived, public)
// once per request, and every poll and the library see the fal copies.
const REHOST_KEEP_MS = 3 * 60 * 60 * 1000;
const rehosted = new Map(); // request id -> Promise<string[]>

async function rehostOnFal(urls) {
    const fal = getFal();
    if (!fal) return urls;
    return Promise.all(urls.map(async (url, i) => {
        if (!allowedMediaUrl(url, REPLICATE_MEDIA_HOSTS)) return url;
        const res = await fetch(url, { signal: AbortSignal.timeout(120_000) });
        if (!res.ok) throw new Error(`HTTP ${res.status} fetching ${url}`);
        const blob = await res.blob();
        const name = new URL(url).pathname.split('/').pop() || `output-${i}`;
        return fal.storage.upload(new File([blob], name, { type: blob.type || 'application/octet-stream' }));
    }));
}

function rehostedOutputs(requestId, urls) {
    if (!rehosted.has(requestId)) {
        // Already re-hosted and recorded (earlier poll, before a restart): reuse it.
        let recorded = null;
        try { recorded = recordedRehost(getLibrary().outputsForRequest(requestId), urls.length); } catch { /* library unavailable */ }
        if (recorded) return Promise.resolve(recorded);
        const job = rehostOnFal(urls).catch((error) => {
            console.warn(`[replicate] could not re-host ${requestId} on fal: ${error.message}`);
            rehosted.delete(requestId);
            return urls;
        });
        rehosted.set(requestId, job);
        setTimeout(() => rehosted.delete(requestId), REHOST_KEEP_MS).unref?.();
    }
    return rehosted.get(requestId);
}

const replicateBackend = {
    name: 'replicate',
    mediaHosts: REPLICATE_COPY_HOSTS,
    model(endpoint) {
        if (!REPLICATE_ENDPOINTS.has(endpoint) || !isReplicateConfigured()) return null;
        const model = getGatewayModel(endpoint);
        return model ? { name: `${model.name} (Replicate)`, kind: kindForEndpoint(endpoint) } : null;
    },
    accepts: (endpoint, payload) => toReplicateRequest(endpoint, payload) !== null,
    ownsRequestId: isReplicateRequestId,
    endpointOf: (id) => decodeReplicateRequestId(id)?.endpoint ?? null,
    configured: () => isReplicateConfigured(),
    unavailable: () => NextResponse.json({ error: 'REPLICATE_API_TOKEN is not configured on the server' }, { status: 503 }),
    estimate: (endpoint, payload, opts) => estimateReplicateRequest(endpoint, payload, opts),
    fallbackOnError: true,
    unbilledFailure: (error) => isUnbilledReplicateFailure(error),
    async submit(endpoint, payload) {
        const { model, input } = toReplicateRequest(endpoint, payload);
        const prediction = await createReplicateClient().createPrediction(model, input);
        const requestId = encodeReplicateRequestId(endpoint, prediction.id);
        watchReplicate(requestId);
        return { request_id: requestId };
    },
    async poll(id) {
        const decoded = decodeReplicateRequestId(id);
        if (!decoded) return null;
        // Finished and recorded: answer from the Library (Replicate's copy expires).
        let recorded = null;
        try { recorded = recordedResult(getLibrary(), id); } catch { /* library unavailable */ }
        if (recorded) return recorded;
        let result;
        try {
            result = toReplicateStatus(await createReplicateClient().getPrediction(decoded.predictionId));
        } catch (error) {
            if (error instanceof ReplicateError && error.httpStatus === 404) return null;
            throw error;
        }
        if (result.status === 'completed') result = { ...result, outputs: await rehostedOutputs(id, result.outputs) };
        return result;
    },
    // Replicate cancels at any stage, but a prediction that already started may
    // still be billed for the time it ran, so only queued ones are cancelled.
    async cancel(id) {
        const decoded = decodeReplicateRequestId(id);
        if (!decoded) return null;
        const client = createReplicateClient();
        const prediction = await client.getPrediction(decoded.predictionId);
        if (prediction?.status !== 'starting') return { cancelled: false, reason: 'It has already started on Replicate, so it can no longer be cancelled.' };
        const after = await client.cancelPrediction(decoded.predictionId);
        return after?.status === 'canceled' ? { cancelled: true } : { cancelled: false, reason: 'Replicate did not cancel it.' };
    },
    errorResponse(error) {
        const status = error instanceof ReplicateError ? error.httpStatus : 500;
        return NextResponse.json({ error: error?.message || 'Replicate request failed' }, { status });
    },
};

function watchReplicate(requestId, startedAt = Date.now()) {
    watchJob(replicateBackend, requestId, {
        startedAt,
        intervalMs: REPLICATE_WATCH_INTERVAL_MS,
        forMs: REPLICATE_WATCH_FOR_MS,
        onGiveUp: (id) => {
            const decoded = decodeReplicateRequestId(id);
            if (decoded) createReplicateClient().cancelPrediction(decoded.predictionId).catch(() => {});
        },
    });
}

// After a restart, pick up Replicate predictions from the last hour (older
// outputs are already deleted).
if (isReplicateConfigured()) {
    try {
        for (const job of getLibrary().runningJobs('replicate', Date.now() - 60 * 60 * 1000)) watchReplicate(job.request_id, job.created_at);
    } catch (error) {
        console.warn(`[replicate] could not resume running predictions: ${error.message}`);
    }
}

// Tripo's own API (optional: TRIPO_API_KEY) runs the 3D models
// (lib/tripo/models.js) at the same credit price as fal's Tripo listings; fal
// is the fallback when Tripo is busy, refuses a submit, or the request can't
// run there as asked (an image that isn't a public https URL). A content-policy
// refusal is not retried on fal (same model, same policy). Each task is watched
// server-side; its model and preview are copied to the library and the credits
// it actually used are recorded as the billed amount.
const TRIPO_WATCH_INTERVAL_MS = 5_000;
const TRIPO_WATCH_FOR_MS = 60 * 60 * 1000;

const tripoBackend = {
    name: 'tripo',
    mediaHosts: TRIPO_MEDIA_HOSTS,
    model(endpoint) {
        if (!isTripoEndpoint(endpoint) || !isTripoConfigured()) return null;
        const model = getGatewayModel(endpoint);
        if (TRIPO_TOOLS[endpoint]) return { name: TRIPO_TOOLS[endpoint].name, kind: 'model' };
        return model ? { name: model.name.replace(/\)$/, ', Tripo API)'), kind: 'model' } : null;
    },
    accepts: (endpoint, payload) => toTripoRequest(endpoint, payload) !== null,
    ownsRequestId: isTripoRequestId,
    endpointOf: (id) => decodeTripoRequestId(id)?.endpoint ?? null,
    configured: () => isTripoConfigured(),
    unavailable: () => NextResponse.json({ error: 'TRIPO_API_KEY is not configured on the server' }, { status: 503 }),
    estimate: (endpoint, payload, opts) => estimateTripoRequest(endpoint, payload, opts),
    fallbackOnError: (error) => !(error instanceof TripoError && isContentPolicy(error.code)),
    async submit(endpoint, payload) {
        const { path, body } = toTripoRequest(endpoint, payload);
        const taskId = await createTripoClient().createTask(path, body);
        const requestId = encodeTripoRequestId(endpoint, taskId);
        watchJob(tripoBackend, requestId, { intervalMs: TRIPO_WATCH_INTERVAL_MS, forMs: TRIPO_WATCH_FOR_MS, kind: 'model' });
        return { request_id: requestId };
    },
    async poll(id) {
        const decoded = decodeTripoRequestId(id);
        if (!decoded) return null;
        try {
            return toTripoStatus(await createTripoClient().getTask(decoded.taskId));
        } catch (error) {
            if (error instanceof TripoError && error.httpStatus === 404) return null;
            throw error;
        }
    },
    errorResponse(error) {
        const status = error instanceof TripoError ? error.httpStatus : 500;
        return NextResponse.json({ error: error?.message || 'Tripo request failed' }, { status });
    },
};

// After a restart, pick up Tripo tasks from the last hour.
if (isTripoConfigured()) {
    try {
        for (const job of getLibrary().runningJobs('tripo', Date.now() - TRIPO_WATCH_FOR_MS)) {
            watchJob(tripoBackend, job.request_id, { startedAt: job.created_at, intervalMs: TRIPO_WATCH_INTERVAL_MS, forMs: TRIPO_WATCH_FOR_MS, kind: 'model' });
        }
    } catch (error) {
        console.warn(`[tripo] could not resume running tasks: ${error.message}`);
    }
}

const BACKENDS = [higgsfieldBackend, bytePlusImageBackend, bytePlusBackend, tripoBackend, replicateBackend, falBackend];
for (const backend of BACKENDS) registerMediaHosts(backend.name, backend.mediaHosts);

// Every backend that can run an endpoint, in preference order (the last is the fallback).
const backendsForEndpoint = (endpoint) => BACKENDS.filter((b) => b.model(endpoint));
const backendForRequestId = (id) => BACKENDS.find((b) => b.ownsRequestId(id));

// ─── Handlers ────────────────────────────────────────────────────────────────

const isPollPath = (path) => path[0] === 'predictions' && path[2] === 'result' && path.length === 3;
const isCancelPath = (path) => path[0] === 'predictions' && path[2] === 'cancel' && path.length === 3;

async function pollResult(id, depth = 0) {
    // A job that moved to another backend: answer with the new job, saying so.
    const moved = depth < 3 ? mover.movedTo(id) : null;
    if (moved) {
        const response = await pollResult(moved.request_id, depth + 1);
        if (!response.ok) return response;
        return NextResponse.json({ ...(await response.json()), moved });
    }
    const backend = backendForRequestId(id);
    if (!backend) return NextResponse.json({ error: 'Unknown request id' }, { status: 404 });
    if (!backend.configured()) return backend.unavailable();
    let result;
    try {
        result = await backend.poll(id);
    } catch (error) {
        return backend.errorResponse(error);
    }
    if (!result) return NextResponse.json({ error: 'Unknown request id' }, { status: 404 });
    const endpoint = backend.endpointOf(id);
    const info = endpoint ? backend.model(endpoint) : null;
    jobPolled({ backend: backend.name, endpoint, modelName: info?.name, kind: info?.kind }, id, result);
    if (result.status === 'failed') {
        const move = await mover.afterFailure(backend, id, result);
        if (move?.request_id) return NextResponse.json({ status: 'processing', moved: move });
        if (move?.error) return NextResponse.json({ ...result, error: `${result.error} (could not move it to ${move.backend}: ${move.error})` });
    }
    return NextResponse.json(result);
}

// Jobs a backend accepted, then refused to run without billing, move to the
// next backend (lib/jobMoves.js).
const mover = createJobMover({ submit: (...args) => submitTo(...args), library: getLibrary });

// Cancel a job that hasn't started. A cancelled job is recorded as failed, so
// it counts $0 toward the spend caps; one that already started keeps running.
async function cancelJob(id) {
    const backend = backendForRequestId(id);
    if (!backend) return NextResponse.json({ error: 'Unknown request id' }, { status: 404 });
    if (!backend.configured()) return backend.unavailable();
    if (!backend.cancel) return NextResponse.json({ cancelled: false, reason: `${backend.name} jobs can't be cancelled once sent.` });
    let result;
    try {
        result = await backend.cancel(id);
    } catch (error) {
        return backend.errorResponse(error);
    }
    if (!result) return NextResponse.json({ error: 'Unknown request id' }, { status: 404 });
    if (result.cancelled) {
        const endpoint = backend.endpointOf(id);
        const info = endpoint ? backend.model(endpoint) : null;
        jobPolled({ backend: backend.name, endpoint, modelName: info?.name, kind: info?.kind }, id, { status: 'failed', error: 'Cancelled before it started' });
    }
    return NextResponse.json(result);
}

// Rig / animate / export / rig check work on an earlier model: resolve its
// source_request_id into Tripo's input (and a public URL for the Meshy rigging
// backup). Clients can't set tripo_input or model_url themselves.
async function prepareTripoTool(endpoint, payload) {
    const prepared = { ...payload };
    delete prepared.tripo_input;
    delete prepared.model_url;
    const library = getLibrary();
    const uploadLocal = isTripoConfigured()
        ? async (output) => {
            const file = resolveMediaPath(String(output.local_path).split('/'));
            if (!file) throw Object.assign(new Error('The library copy of that model is missing'), { httpStatus: 400 });
            return createTripoClient().uploadFile(await fs.readFile(file), file.split('/').pop(), contentTypeFor(output.local_path, output.content_type));
        }
        : null;
    let source;
    try {
        source = await resolveModelSource(payload.source_request_id, { outputsFor: (id) => library.outputsForRequest(id), uploadLocal });
    } catch (error) {
        const status = error instanceof TripoError ? error.httpStatus : error.httpStatus || 400;
        return { error: NextResponse.json({ error: error.message }, { status }) };
    }
    if (endpoint === 'tripo-animate') {
        if (source.tripoTask?.endpoint !== 'tripo-rig') {
            return { error: NextResponse.json({ error: 'Animations need a model rigged by Tripo: rig it first (Tripo rig, not the Meshy backup).' }, { status: 400 }) };
        }
        prepared.tripo_input = source.tripoTask.taskId;
    } else {
        prepared.tripo_input = source.tripoInput;
    }
    if (endpoint === 'tripo-rig' && source.publicUrl) prepared.model_url = source.publicUrl;
    return { payload: prepared };
}

async function submit(endpoint, request) {
    if (TRIPO_ONLY_TOOLS.has(endpoint) && !isTripoConfigured()) return tripoBackend.unavailable();
    if (!backendsForEndpoint(endpoint).length) return NextResponse.json({ error: `Unknown model endpoint: ${endpoint}` }, { status: 404 });

    let payload;
    try {
        payload = await request.json();
    } catch {
        return NextResponse.json({ error: 'Expected a JSON body' }, { status: 400 });
    }
    if (!payload || typeof payload !== 'object' || Array.isArray(payload)) {
        return NextResponse.json({ error: 'Expected a JSON object body' }, { status: 400 });
    }

    // Preferred backends that are at their concurrency limit are skipped; one that
    // refuses the submit hands the request to the next (each attempt is priced
    // and cap-checked on its own, and a refused attempt is recorded as failed, $0).
    // BytePlus-only inputs can't run anywhere else; say so instead of sending them to fal.
    if (BYTEPLUS_ENDPOINTS.has(endpoint) && requiresBytePlus(payload) && !isBytePlusConfigured()) {
        return NextResponse.json({ error: 'This request uses BytePlus-only inputs (asset://… or BytePlus originals); set BYTEPLUS_API_KEY to run it' }, { status: 503 });
    }
    if (TRIPO_TOOLS[endpoint]) {
        const prepared = await prepareTripoTool(endpoint, payload);
        if (prepared.error) return prepared.error;
        payload = prepared.payload;
    }
    const candidates = backendsForEndpoint(endpoint).filter((b) => !b.accepts || b.accepts(endpoint, payload));
    if (!candidates.length) return NextResponse.json({ error: 'No backend can run this request as given (for auto-rig without Tripo, the model needs a public link).' }, { status: 400 });
    // Models billed by input length are priced on the measured length, not the max.
    const media = await measureMedia(endpoint, payload);
    const key = idempotencyKey(request.headers.get('idempotency-key'));
    const response = await submitWithFallback(candidates, async (backend) => {
        const outcome = await submitTo(backend, endpoint, payload, media, key ? `${endpoint}:${key}` : null);
        if (outcome.accepted && backend.unbilledFailure && candidates.indexOf(backend) < candidates.length - 1) {
            mover.remember(outcome.accepted.request_id, { endpoint, payload, media, candidates });
        }
        return outcome;
    }, {
        payload,
        busyResponse: (backend) => NextResponse.json({ error: `${backend.name} is already running its maximum number of jobs; this request uses inputs only ${backend.name} can read, so it can't move to another backend. Try again in a minute.` }, { status: 429 }),
        onFallback: (backend, next, error) => console.warn(`[gateway] ${backend.name} refused ${endpoint} (${error?.message}); falling back to ${next.name}`),
    });
    return response || NextResponse.json({ error: 'No backend accepted the request' }, { status: 503 });
}

// One submit attempt on one backend -> { ok, response, error?, accepted? }. Only a backend
// that definitively refused submit returns ok: false (fallback-eligible); uncertain outcomes, spend-cap refusals
// and missing configuration are final answers.
async function submitTo(backend, endpoint, payload, media = {}, submissionKey = null) {
    const info = backend.model(endpoint);
    const final = (response) => ({ ok: true, response });
    // Spend check first: a refused request never reaches the backend (402),
    // even when the backend isn't configured.
    let estimate;
    try {
        estimate = await backend.estimate(endpoint, payload, media);
    } catch (error) {
        estimate = { usd: null, basis: 'unknown', reason: `estimate failed: ${error.message}` };
    }
    const jobInfo = { backend: backend.name, endpoint, modelName: info.name, kind: info.kind, payload, estimate, submissionKey };
    if (!backend.configured()) {
        // Nothing will run: answer a cap refusal first, else 503, and record nothing.
        const check = checkJob(jobInfo);
        return final(check.ok ? backend.unavailable() : NextResponse.json(check.body, { status: check.status }));
    }
    const job = beginJob(jobInfo);
    if (!job.ok) return final(NextResponse.json(job.body, { status: job.status }));
    try {
        const { request_id } = await backend.submit(endpoint, payload);
        jobAccepted(job.jobId, request_id);
        return {
            ...final(NextResponse.json({
                request_id,
                backend: backend.name,
                cost_estimate: { usd: estimate?.usd ?? null, basis: estimate?.basis || 'unknown', counted: job.priced },
            })),
            accepted: { request_id, backend: backend.name },
        };
    } catch (error) {
        const rejected = error?.submissionRejected === true || (error instanceof ApiError && error.status >= 400 && error.status < 500 && error.status !== 408);
        settleSubmissionError(getLibrary(), job.jobId, error, { rejected });
        if (!rejected) return final(NextResponse.json(uncertainSubmission(job.jobId), { status: 409 }));
        return { ok: false, response: backend.errorResponse(error), error };
    }
}

export async function GET(request, { params }) {
    const { path = [] } = await params;
    if (isPollPath(path)) return pollResult(path[1]);
    return NextResponse.json({ error: 'Not found' }, { status: 404 });
}

// Accepted submits by Idempotency-Key (the studio's retries and resumed runs).
const submits = createIdempotencyCache();

async function idempotentSubmit(endpoint, request) {
    const key = idempotencyKey(request.headers.get('idempotency-key'));
    if (!key) return submit(endpoint, request);
    const { status, body, replayed } = await submits.run(`${endpoint}:${key}`, async () => {
        const previous = getLibrary().jobBySubmissionKey(`${endpoint}:${key}`);
        if (previous) {
            if (!previous.request_id) return { status: 409, body: uncertainSubmission(previous.id) };
            return { status: 200, body: { request_id: previous.request_id, backend: previous.backend } };
        }
        const response = await submit(endpoint, request);
        return { status: response.status, body: await response.json().catch(() => ({})) };
    });
    return NextResponse.json(body, { status, headers: replayed ? { 'Idempotent-Replayed': 'true' } : undefined });
}

export async function POST(request, { params }) {
    const { path = [] } = await params;
    if (isPollPath(path)) return pollResult(path[1]);
    if (isCancelPath(path)) return cancelJob(path[1]);

    if (path.length === 1 && path[0] === 'upload_url') {
        if (!falBackend.configured()) return falBackend.unavailable();
        try {
            const parsed = parseUploadRequest(await request.json().catch(() => null));
            if (parsed.error) return NextResponse.json({ error: parsed.error }, { status: 400 });
            return NextResponse.json(await initiateFalUpload(process.env.FAL_KEY, parsed));
        } catch (error) {
            return falError(error);
        }
    }

    if (path.length !== 1) return NextResponse.json({ error: `Unknown model endpoint: ${path.join('/')}` }, { status: 404 });
    return idempotentSubmit(path[0], request);
}

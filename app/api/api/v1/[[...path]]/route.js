import { NextResponse } from 'next/server';
import { createFalClient, ApiError } from '@fal-ai/client';
import { getGatewayModel, toFalInput, extractOutputs, encodeRequestId, decodeRequestId, initiateFalUpload } from '@/lib/falGateway';
import { parseUploadRequest, FAL_UPLOAD_HOSTS } from '@/lib/upload';
import { beginJob, checkJob, jobAccepted, jobRejected, jobPolled } from '@/lib/library';
import { kindForEndpoint } from '@/lib/library/kinds';
import { registerMediaHosts } from '@/lib/library/copy';
import { estimateFalRequest } from '@/lib/spend/estimate';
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
import { createArkClient, isBytePlusConfigured, bytePlusModelId, BytePlusError, isFaceBlock } from '@/lib/byteplus/client';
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
    requiresBytePlus,
} from '@/lib/byteplus/seedance';
import { estimateBytePlusSeedance } from 'studio/src/pricing.js';
import { getLibrary } from '@/lib/library';
import { submitWithFallback } from '@/lib/backendFallback';

// Our generation gateway. The studio client (packages/studio/src/muapi.js)
// calls /api/api/v1/* with MuAPI-shaped requests; we run them on a backend
// (fal today) with the server's key so no key ever reaches the browser.
//   POST {endpoint}                 submit a job       -> { request_id }
//                                   402 { error, estimate, spentToday, cap } when a spend cap refuses it
//   GET  predictions/{id}/result    poll a job         -> { status, outputs? }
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
//   estimate(endpoint, payload)  -> { usd|null, basis, reason? } (may be async)
//   submit(endpoint, payload)    -> { request_id }
//   poll(id)                     -> { status: 'processing'|'completed'|'failed', outputs?, error? } or null (unknown id)
//   errorResponse(error)         -> NextResponse for a thrown backend error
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
    configured: () => Boolean(process.env.FAL_KEY),
    unavailable: () => NextResponse.json({ error: 'FAL_KEY is not configured on the server' }, { status: 503 }),
    estimate: (endpoint, payload) => estimateFalRequest(endpoint, payload),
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
// claims them while configured; otherwise, when BYTEPLUS_MAX_CONCURRENCY tasks
// (default 3) are already running, or when BytePlus refuses a submit, the same
// request goes to fal. Ark deletes outputs after 24 h, so every task is also
// watched server-side until it finishes, which records it and copies the video
// to the library even if no browser is polling any more.
const bytePlusSlots = createSlots({ limit: concurrencyLimit() });
const bytePlusWatched = new Set();
const BYTEPLUS_WATCH_INTERVAL_MS = 20_000;
const BYTEPLUS_WATCH_FOR_MS = 3 * 60 * 60 * 1000;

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
    estimate: (endpoint, payload) => estimateBytePlusSeedance(endpoint, payload),
    busy: () => !bytePlusSlots.available(),
    // Requests using BytePlus-only inputs (asset://…, BytePlus originals) stay here.
    pins: (payload) => requiresBytePlus(payload),
    // A face block would very likely repeat on fal (same model and moderation),
    // and the fix is a trusted face on BytePlus — so answer with that instead.
    fallbackOnError: (error) => !(error instanceof BytePlusError && isFaceBlock(error.code)),
    async submit(endpoint, payload) {
        const task = toArkTask(endpoint, payload, { model: bytePlusModelId() });
        const taskId = await createArkClient().createTask(task);
        const requestId = encodeBytePlusRequestId(endpoint, taskId);
        bytePlusSlots.take(requestId);
        watchBytePlus(requestId);
        return { request_id: requestId };
    },
    async poll(id) {
        const decoded = decodeBytePlusRequestId(id);
        if (!decoded) return null;
        let result;
        try {
            result = toGatewayStatus(await createArkClient().getTask(decoded.taskId));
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
    errorResponse(error) {
        const status = error instanceof BytePlusError ? error.httpStatus : 500;
        return NextResponse.json({ error: error?.message || 'BytePlus request failed' }, { status });
    },
};

function watchBytePlus(requestId, startedAt = Date.now()) {
    if (bytePlusWatched.has(requestId)) return;
    bytePlusWatched.add(requestId);
    const endpoint = bytePlusBackend.endpointOf(requestId);
    const tick = async () => {
        let done = false;
        try {
            if (!bytePlusBackend.configured()) return;
            const result = await bytePlusBackend.poll(requestId);
            if (!result) done = true;
            else if (result.status !== 'processing') {
                const info = endpoint ? getGatewayModel(endpoint) : null;
                jobPolled({ backend: 'byteplus', endpoint, modelName: info ? `${info.name} (BytePlus)` : null, kind: 'video' }, requestId, result);
                done = true;
            }
        } catch (error) {
            console.warn(`[byteplus] watching ${requestId}: ${error.message}`);
        } finally {
            if (done || Date.now() - startedAt > BYTEPLUS_WATCH_FOR_MS) {
                bytePlusWatched.delete(requestId);
                bytePlusSlots.release(requestId);
            } else {
                setTimeout(tick, BYTEPLUS_WATCH_INTERVAL_MS).unref?.();
            }
        }
    };
    setTimeout(tick, BYTEPLUS_WATCH_INTERVAL_MS).unref?.();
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

const BACKENDS = [higgsfieldBackend, bytePlusImageBackend, bytePlusBackend, falBackend];
for (const backend of BACKENDS) registerMediaHosts(backend.name, backend.mediaHosts);

// Every backend that can run an endpoint, in preference order (the last is the fallback).
const backendsForEndpoint = (endpoint) => BACKENDS.filter((b) => b.model(endpoint));
const backendForRequestId = (id) => BACKENDS.find((b) => b.ownsRequestId(id));

// ─── Handlers ────────────────────────────────────────────────────────────────

const isPollPath = (path) => path[0] === 'predictions' && path[2] === 'result' && path.length === 3;

async function pollResult(id) {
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
    return NextResponse.json(result);
}

async function submit(endpoint, request) {
    const candidates = backendsForEndpoint(endpoint);
    if (!candidates.length) return NextResponse.json({ error: `Unknown model endpoint: ${endpoint}` }, { status: 404 });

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
    const response = await submitWithFallback(candidates, (backend) => submitTo(backend, endpoint, payload), {
        payload,
        busyResponse: (backend) => NextResponse.json({ error: `${backend.name} is already running its maximum number of jobs; this request uses inputs only ${backend.name} can read, so it can't move to another backend. Try again in a minute.` }, { status: 429 }),
        onFallback: (backend, next, error) => console.warn(`[gateway] ${backend.name} refused ${endpoint} (${error?.message}); falling back to ${next.name}`),
    });
    return response || NextResponse.json({ error: 'No backend accepted the request' }, { status: 503 });
}

// One submit attempt on one backend -> { ok, response, error? }. Only a backend
// that threw on submit returns ok: false (fallback-eligible); spend-cap refusals
// and missing configuration are final answers.
async function submitTo(backend, endpoint, payload) {
    const info = backend.model(endpoint);
    const final = (response) => ({ ok: true, response });
    // Spend check first: a refused request never reaches the backend (402),
    // even when the backend isn't configured.
    let estimate;
    try {
        estimate = await backend.estimate(endpoint, payload);
    } catch (error) {
        estimate = { usd: null, basis: 'unknown', reason: `estimate failed: ${error.message}` };
    }
    const jobInfo = { backend: backend.name, endpoint, modelName: info.name, kind: info.kind, payload, estimate };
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
        return final(NextResponse.json({
            request_id,
            backend: backend.name,
            cost_estimate: { usd: estimate?.usd ?? null, basis: estimate?.basis || 'unknown', counted: job.priced },
        }));
    } catch (error) {
        jobRejected(job.jobId, error?.message || 'submit failed');
        return { ok: false, response: backend.errorResponse(error), error };
    }
}

export async function GET(request, { params }) {
    const { path = [] } = await params;
    if (isPollPath(path)) return pollResult(path[1]);
    return NextResponse.json({ error: 'Not found' }, { status: 404 });
}

export async function POST(request, { params }) {
    const { path = [] } = await params;
    if (isPollPath(path)) return pollResult(path[1]);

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
    return submit(path[0], request);
}

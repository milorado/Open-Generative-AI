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

const BACKENDS = [higgsfieldBackend, falBackend];
for (const backend of BACKENDS) registerMediaHosts(backend.name, backend.mediaHosts);

const backendForEndpoint = (endpoint) => BACKENDS.find((b) => b.model(endpoint));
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
    const backend = backendForEndpoint(endpoint);
    if (!backend) return NextResponse.json({ error: `Unknown model endpoint: ${endpoint}` }, { status: 404 });
    const info = backend.model(endpoint);

    let payload;
    try {
        payload = await request.json();
    } catch {
        return NextResponse.json({ error: 'Expected a JSON body' }, { status: 400 });
    }
    if (!payload || typeof payload !== 'object' || Array.isArray(payload)) {
        return NextResponse.json({ error: 'Expected a JSON object body' }, { status: 400 });
    }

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
        return check.ok ? backend.unavailable() : NextResponse.json(check.body, { status: check.status });
    }
    const job = beginJob(jobInfo);
    if (!job.ok) return NextResponse.json(job.body, { status: job.status });
    try {
        const { request_id } = await backend.submit(endpoint, payload);
        jobAccepted(job.jobId, request_id);
        return NextResponse.json({
            request_id,
            cost_estimate: { usd: estimate?.usd ?? null, basis: estimate?.basis || 'unknown', counted: job.priced },
        });
    } catch (error) {
        jobRejected(job.jobId, error?.message || 'submit failed');
        return backend.errorResponse(error);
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

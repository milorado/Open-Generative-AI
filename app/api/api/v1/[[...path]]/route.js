import { NextResponse } from 'next/server';
import { createFalClient, ApiError } from '@fal-ai/client';
import { getGatewayModel, toFalInput, extractOutputs, encodeRequestId, decodeRequestId, initiateFalUpload } from '@/lib/falGateway';
import { parseUploadRequest } from '@/lib/upload';

// Our generation gateway. The studio client (packages/studio/src/muapi.js)
// calls /api/api/v1/* with MuAPI-shaped requests; we run them on fal with the
// server's FAL_KEY so no key ever reaches the browser.
//   POST {endpoint}                 submit a job       -> { request_id }
//   GET  predictions/{id}/result    poll a job         -> { status, outputs? }
//   POST upload_url                 signed upload URL  -> { upload_url, file_url }
//        { content_type, file_name, multipart? }; the browser then PUTs the
//        file straight to fal's CDN (protocol in lib/upload.js).

function getFal() {
    const key = process.env.FAL_KEY;
    if (!key) return null;
    return createFalClient({ credentials: key });
}

function missingKey() {
    return NextResponse.json({ error: 'FAL_KEY is not configured on the server' }, { status: 503 });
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

async function pollResult(fal, id) {
    const decoded = decodeRequestId(id);
    if (!decoded) return NextResponse.json({ error: 'Unknown request id' }, { status: 404 });
    const { model, falRequestId } = decoded;

    const status = await fal.queue.status(model.fal.id, { requestId: falRequestId });
    if (status.status !== 'COMPLETED') {
        return NextResponse.json({ status: 'processing', queue_position: status.queue_position });
    }
    try {
        const { data } = await fal.queue.result(model.fal.id, { requestId: falRequestId });
        return NextResponse.json({ status: 'completed', outputs: extractOutputs(data) });
    } catch (error) {
        // A finished job whose result can't be fetched failed on fal's side (validation, NSFW, ...).
        if (error instanceof ApiError && error.status < 500) {
            const detail = error.body?.detail;
            return NextResponse.json({ status: 'failed', error: typeof detail === 'string' ? detail : JSON.stringify(detail ?? error.message) });
        }
        throw error;
    }
}

export async function GET(request, { params }) {
    const { path = [] } = await params;
    const fal = getFal();
    if (!fal) return missingKey();

    try {
        if (path[0] === 'predictions' && path[2] === 'result' && path.length === 3) {
            return await pollResult(fal, path[1]);
        }
        return NextResponse.json({ error: 'Not found' }, { status: 404 });
    } catch (error) {
        return falError(error);
    }
}

export async function POST(request, { params }) {
    const { path = [] } = await params;
    const fal = getFal();
    if (!fal) return missingKey();

    try {
        if (path[0] === 'predictions' && path[2] === 'result' && path.length === 3) {
            return await pollResult(fal, path[1]);
        }

        if (path.length === 1 && path[0] === 'upload_url') {
            const parsed = parseUploadRequest(await request.json().catch(() => null));
            if (parsed.error) return NextResponse.json({ error: parsed.error }, { status: 400 });
            return NextResponse.json(await initiateFalUpload(process.env.FAL_KEY, parsed));
        }

        const model = path.length === 1 ? getGatewayModel(path[0]) : null;
        if (!model) return NextResponse.json({ error: `Unknown model endpoint: ${path.join('/')}` }, { status: 404 });

        const payload = await request.json();
        const input = toFalInput(model, payload);
        const { request_id } = await fal.queue.submit(model.fal.id, { input });
        return NextResponse.json({ request_id: encodeRequestId(model.endpoint, request_id) });
    } catch (error) {
        return falError(error);
    }
}

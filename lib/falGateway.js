// Translates the studio's MuAPI-shaped requests into fal queue calls.
// The studio posts { prompt, aspect_ratio, images_list, ... } to /api/v1/{endpoint};
// the catalog entry's `fal` block (packages/studio/src/models.js) says how that
// maps onto the fal model's own inputs.

import { ApiError } from '@fal-ai/client';
import { gatewayModels } from 'studio/src/models.js';
import { falInitiateUrl, isAllowedUploadUrl } from './upload.js';

const IMAGE_SIZES = {
    '1:1': 'square_hd',
    '4:3': 'landscape_4_3',
    '3:4': 'portrait_4_3',
    '16:9': 'landscape_16_9',
    '9:16': 'portrait_16_9',
};

export function getGatewayModel(endpoint) {
    return Object.hasOwn(gatewayModels, endpoint) ? gatewayModels[endpoint] : null;
}

const isEmpty = (v) => v === undefined || v === null || v === '' || (Array.isArray(v) && v.length === 0);

export function toFalInput(model, payload) {
    const spec = model.fal;
    const input = { ...spec.defaults };

    for (const [key, value] of Object.entries(payload)) {
        if (!isEmpty(value)) input[key] = value;
    }

    // Reference images: the studio sends images_list (or a single image_url).
    const images = !isEmpty(payload.images_list) ? payload.images_list : (!isEmpty(payload.image_url) ? [payload.image_url] : null);
    if (spec.images && images) {
        input[spec.images] = images;
    }
    if (!isEmpty(payload.videos_list)) input.video_urls = payload.videos_list;
    // Reference videos as a list field (MiniMax H3): videos_list or a single video_url.
    const videos = !isEmpty(payload.videos_list) ? payload.videos_list : (!isEmpty(payload.video_url) ? [payload.video_url] : null);
    if (spec.videos && videos) input[spec.videos] = [].concat(videos);
    if (!isEmpty(payload.video_files)) input.video_urls = payload.video_files;
    // Reference audio (Seedance 2.5 reference-to-video): audios_list or audio_files.
    const audios = !isEmpty(payload.audios_list) ? payload.audios_list : (!isEmpty(payload.audio_files) ? payload.audio_files : null);
    if (audios) input.audio_urls = [].concat(audios);

    if (spec.size === 'image_size' && payload.aspect_ratio) {
        input.image_size = IMAGE_SIZES[payload.aspect_ratio] || 'square_hd';
    }
    if (input.duration !== undefined) {
        input.duration = spec.duration === 'string' ? String(input.duration) : Number(input.duration);
    }
    if (spec.upper && typeof input.resolution === 'string') {
        input.resolution = input.resolution.toUpperCase();
    }
    for (const [from, to] of Object.entries(spec.rename || {})) {
        if (input[from] === undefined) continue;
        input[to] = input[from];
        delete input[from];
    }

    return Object.fromEntries(Object.entries(input).filter(([key]) => spec.fields.includes(key)));
}

// fal results carry media as images[] / video / audio / image, each with a url.
// 3D models carry the mesh as model_mesh (Tripo) or model_glb (Hunyuan,
// Trellis, Meshy rigging: rigged_character_glb) and a preview as rendered_image
// / thumbnail: mesh first, preview second. model_urls and Meshy's FBX and basic
// animations repeat the mesh in other forms and are not copied.
export function extractOutputs(data) {
    if (!data) return [];
    const urls = [];
    for (const key of ['model_mesh', 'model_glb', 'rigged_character_glb']) {
        if (data[key]?.url) urls.push(data[key].url);
    }
    if (Array.isArray(data.images)) urls.push(...data.images.map((i) => i?.url));
    for (const key of ['video', 'audio', 'image', 'rendered_image', 'thumbnail']) {
        if (data[key]?.url) urls.push(data[key].url);
    }
    return urls.filter(Boolean);
}

// The studio polls /predictions/{id}/result, so the id has to carry which
// model the request belongs to. Decoded ids are only trusted after the
// endpoint is looked up in the catalog again.
export function encodeRequestId(endpoint, falRequestId) {
    return Buffer.from(JSON.stringify({ m: endpoint, r: falRequestId })).toString('base64url');
}

export function decodeRequestId(id) {
    try {
        const { m, r } = JSON.parse(Buffer.from(id, 'base64url').toString('utf8'));
        if (typeof m !== 'string' || typeof r !== 'string') return null;
        const model = getGatewayModel(m);
        return model ? { model, falRequestId: r } : null;
    } catch {
        return null;
    }
}

// Asks fal's storage API for a signed upload URL, exactly as @fal-ai/client's
// storage.upload() does before its PUT (see lib/upload.js for the protocol).
// Errors are thrown as fal ApiErrors so the route's falError() maps them.
export async function initiateFalUpload(key, { contentType, fileName, multipart }, fetchImpl = fetch) {
    const response = await fetchImpl(falInitiateUrl(multipart), {
        method: 'POST',
        headers: {
            Authorization: `Key ${key}`,
            Accept: 'application/json',
            'Content-Type': 'application/json',
        },
        body: JSON.stringify({ content_type: contentType, file_name: fileName }),
    });
    const isJson = (response.headers.get('Content-Type') || '').includes('application/json');
    const body = isJson ? await response.json() : null;
    if (!response.ok) {
        throw new ApiError({ message: body?.message || `HTTP ${response.status}: ${response.statusText}`, status: response.status, body });
    }
    const { upload_url: uploadUrl, file_url: fileUrl } = body || {};
    if (typeof uploadUrl !== 'string' || typeof fileUrl !== 'string') {
        throw new ApiError({ message: 'fal storage returned no upload URL', status: 502, body: { detail: 'fal storage returned no upload URL' } });
    }
    if (!isAllowedUploadUrl(uploadUrl)) {
        // The browser could not reach it anyway: connect-src in proxy.js only allows FAL_UPLOAD_HOSTS.
        const detail = `fal storage returned an upload URL outside FAL_UPLOAD_HOSTS (lib/upload.js): ${uploadUrl.split('?')[0]}`;
        throw new ApiError({ message: detail, status: 502, body: { detail } });
    }
    return { upload_url: uploadUrl, file_url: fileUrl };
}

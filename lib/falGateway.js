// Translates the studio's MuAPI-shaped requests into fal queue calls.
// The studio posts { prompt, aspect_ratio, images_list, ... } to /api/v1/{endpoint};
// the catalog entry's `fal` block (packages/studio/src/models.js) says how that
// maps onto the fal model's own inputs.

import { gatewayModels } from 'studio/src/models.js';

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
    if (!isEmpty(payload.video_files)) input.video_urls = payload.video_files;

    if (spec.size === 'image_size' && payload.aspect_ratio) {
        input.image_size = IMAGE_SIZES[payload.aspect_ratio] || 'square_hd';
    }
    if (input.duration !== undefined) {
        input.duration = spec.duration === 'string' ? String(input.duration) : Number(input.duration);
    }
    if (spec.upper && typeof input.resolution === 'string') {
        input.resolution = input.resolution.toUpperCase();
    }

    return Object.fromEntries(Object.entries(input).filter(([key]) => spec.fields.includes(key)));
}

// fal results carry media as images[] / video / audio / image, each with a url.
export function extractOutputs(data) {
    if (!data) return [];
    const urls = [];
    if (Array.isArray(data.images)) urls.push(...data.images.map((i) => i?.url));
    for (const key of ['video', 'audio', 'image']) {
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

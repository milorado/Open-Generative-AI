// Seedream 5.0 text-to-image on BytePlus ModelArk — the "trusted face" source
// for Seedance on BytePlus (see packages/studio/src/bytePlusModels.js).
// The Ark image API answers synchronously, so the request id we hand the
// browser simply carries the finished image URL; polling it returns at once.

import { bytePlusGatewayModels } from 'studio/src/bytePlusModels.js';

export const getBytePlusImageModel = (endpoint) => (Object.hasOwn(bytePlusGatewayModels, endpoint) ? bytePlusGatewayModels[endpoint] : null);

// Text only: Seedream edits of an uploaded photo are not on BytePlus's trusted
// list, so reference images are deliberately not sent.
export function toArkImageRequest(endpoint, payload = {}) {
    const model = getBytePlusImageModel(endpoint);
    if (!model) throw new Error(`Not a BytePlus image endpoint: ${endpoint}`);
    const prompt = String(payload.prompt || '').trim();
    if (!prompt) throw Object.assign(new Error('A prompt is required'), { httpStatus: 400 });
    const ratio = model.bp.sizes[payload.aspect_ratio] ? payload.aspect_ratio : model.inputs.aspect_ratio.default;
    return {
        model: model.bp.model,
        prompt,
        size: model.bp.sizes[ratio],
        // No sequential_image_generation: only Seedream 5.0 lite accepts it (Pro and
        // Flash reject the parameter), and one image is the default anyway.
        response_format: 'url',
        watermark: false,
    };
}

export function estimateBytePlusImage(endpoint) {
    const model = getBytePlusImageModel(endpoint);
    return model ? { usd: model.bp.usd, basis: `BytePlus ${model.name.split(' ·')[0]} 1 image @ 1.5K × $${model.bp.usd}` } : { usd: null, basis: 'unknown' };
}

const ARK_HOST = /(^|\.)volces\.com$/i;

export const BPI_ID_PREFIX = 'bpi_';
export const isBytePlusImageRequestId = (id) => typeof id === 'string' && id.startsWith(BPI_ID_PREFIX);

export function encodeImageRequestId(endpoint, url) {
    return BPI_ID_PREFIX + Buffer.from(JSON.stringify({ m: endpoint, u: url })).toString('base64url');
}

// Only ids for our own image endpoints with an https URL on BytePlus's storage are accepted.
export function decodeImageRequestId(id) {
    if (!isBytePlusImageRequestId(id)) return null;
    try {
        const { m, u } = JSON.parse(Buffer.from(id.slice(BPI_ID_PREFIX.length), 'base64url').toString('utf8'));
        if (!getBytePlusImageModel(m) || typeof u !== 'string') return null;
        const url = new URL(u);
        if (url.protocol !== 'https:' || !ARK_HOST.test(url.hostname)) return null;
        return { endpoint: m, url: u };
    } catch {
        return null;
    }
}

export function imageUrlFrom(response) {
    const url = response?.data?.find((d) => d?.url)?.url;
    if (!url) throw Object.assign(new Error(response?.data?.find((d) => d?.error)?.error?.message || 'BytePlus returned no image'), { httpStatus: 502 });
    return url;
}

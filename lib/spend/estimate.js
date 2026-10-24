// Prices a gateway request with the shared estimator (packages/studio/src/pricing.js).
//
// The params are the studio payload exactly as posted to the gateway, which is
// what estimateCost() expects. Media-length hints (media_seconds,
// audio_duration, video_duration) are client-supplied and not inputs of any
// catalog model, so they are dropped before pricing: models billed by the
// length of an uploaded file are then priced at the estimator's conservative
// default (its documented max length) instead of whatever the browser claims.
// Server-side knowledge goes in `opts` (e.g. { mediaSeconds } once the gateway
// can probe uploads).

import { estimateCost, estimateReplicate, estimateTripo } from 'studio/src/pricing.js';
import { getGatewayModel } from '../falGateway.js';

const CLIENT_LENGTH_HINTS = ['media_seconds', 'audio_duration', 'video_duration'];

function serverParams(endpoint, payload) {
    const model = getGatewayModel(endpoint);
    const params = { ...(payload && typeof payload === 'object' ? payload : {}) };
    for (const key of CLIENT_LENGTH_HINTS) {
        if (!model?.fal?.fields?.includes(key)) delete params[key];
    }
    return params;
}

function safely(estimate) {
    try {
        return estimate();
    } catch (error) {
        return { usd: null, basis: 'unknown', reason: `estimator error: ${error.message}` };
    }
}

export function estimateFalRequest(endpoint, payload, opts = {}) {
    return safely(() => estimateCost(endpoint, serverParams(endpoint, payload), opts));
}

/** The same request priced on Replicate (lib/replicate). */
export function estimateReplicateRequest(endpoint, payload, opts = {}) {
    return safely(() => estimateReplicate(endpoint, serverParams(endpoint, payload), opts));
}

/** The same request priced on Tripo's own API (lib/tripo). */
export function estimateTripoRequest(endpoint, payload, opts = {}) {
    return safely(() => estimateTripo(endpoint, serverParams(endpoint, payload), opts));
}

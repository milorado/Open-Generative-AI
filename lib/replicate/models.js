// Catalog endpoints we also run on Replicate, where its official listing is
// cheaper than fal (docs/backend-pricing.md). Each request is first normalised
// exactly as the fal gateway would send it (toFalInput), then mapped onto the
// Replicate model's own inputs (schemas read from the model pages 2026-10-23).
// toInput returns null when Replicate can't run that exact request (an option
// it lacks); the gateway then sends it to fal unchanged.
// Pure; the route does the HTTP calls.

import { FAL_UPLOAD_HOSTS } from '../upload.js';
import { getGatewayModel, toFalInput } from '../falGateway.js';

// Hosts Replicate serves outputs from (deleted an hour after the prediction).
export const REPLICATE_MEDIA_HOSTS = ['replicate.delivery', '*.replicate.delivery'];
export const REPLICATE_COPY_HOSTS = [...REPLICATE_MEDIA_HOSTS, ...FAL_UPLOAD_HOSTS];

const isEmpty = (v) => v === undefined || v === null || v === '' || (Array.isArray(v) && v.length === 0);
const asList = (v) => (isEmpty(v) ? [] : Array.isArray(v) ? v : [v]);
const compact = (input) => Object.fromEntries(Object.entries(input).filter(([, v]) => !isEmpty(v)));

// FLUX.3 image: same ratios (incl. 'auto' for edits) and 1k/2k/4k tiers; up to 10
// reference images. Web grounding off (fal doesn't do it), PNG out.
function flux3Input(input) {
    if (asList(input.image_urls).length > 10) return null;
    return compact({
        prompt: input.prompt,
        images: input.image_urls,
        aspect_ratio: input.aspect_ratio,
        resolution: input.resolution,
        grounding: false,
        output_format: 'png',
    });
}

// Nano Banana 2.1: 'auto' is Replicate's 'match_input_image'; up to 14 inputs;
// resolution already upper-case (1K/2K/4K). No seed on Replicate: dropped.
function nanoInput(input) {
    if (asList(input.image_urls).length > 14) return null;
    return compact({
        prompt: input.prompt,
        image_input: input.image_urls,
        aspect_ratio: input.aspect_ratio === 'auto' ? 'match_input_image' : input.aspect_ratio,
        resolution: input.resolution,
        output_format: 'png',
    });
}

const klingMotion = (mode) => (input) => (isEmpty(input.image_url) || isEmpty(input.video_url) ? null : compact({
    prompt: input.prompt,
    image: input.image_url,
    video: input.video_url,
    character_orientation: input.character_orientation,
    mode,
}));

// Every language in our HEYGEN_LANGUAGES list exists on Replicate under the same name.
const heygenTranslate = (input) => (isEmpty(input.video_url) ? null : compact({
    video: input.video_url,
    output_language: input.output_language,
    mode: 'precision',
}));

// LTX-2.5 fast is not here any more: since 2026-10-26 every lightricks/ltx-2.5-fast
// prediction fails ("V1 video generation was retired ... Use V2 instead"), so LTX
// runs on fal. Before adding it back, confirm one cheap Replicate run succeeds.
export const REPLICATE_MODELS = {
    'flux-3': { model: 'black-forest-labs/flux-3-image', toInput: flux3Input },
    'flux-3-edit': { model: 'black-forest-labs/flux-3-image', toInput: (input) => (asList(input.image_urls).length ? flux3Input(input) : null) },
    'nano-banana-2.1': { model: 'google/nano-banana-2.1', toInput: nanoInput },
    'nano-banana-2.1-edit': { model: 'google/nano-banana-2.1', toInput: (input) => (asList(input.image_urls).length ? nanoInput(input) : null) },
    'kling-v3-pro-motion-control': { model: 'kwaivgi/kling-v3-motion-control', toInput: klingMotion('pro') },
    'kling-v3-standard-motion-control': { model: 'kwaivgi/kling-v3-motion-control', toInput: klingMotion('std') },
    'heygen-translate': { model: 'heygen/video-translate', toInput: heygenTranslate },
};

export const REPLICATE_ENDPOINTS = new Set(Object.keys(REPLICATE_MODELS));

/** The Replicate request for a studio payload, or null if Replicate can't run it as asked. */
export function toReplicateRequest(endpoint, payload) {
    const spec = REPLICATE_MODELS[endpoint];
    const catalogModel = getGatewayModel(endpoint);
    if (!spec || !catalogModel) return null;
    const input = spec.toInput(toFalInput(catalogModel, payload || {}));
    return input ? { model: spec.model, input } : null;
}

// Replicate prediction → { status: 'processing' | 'completed' | 'failed', outputs?, error? }
export function toGatewayStatus(prediction) {
    const status = String(prediction?.status || '').toLowerCase();
    if (status === 'succeeded') {
        const outputs = asList(prediction.output).filter((u) => typeof u === 'string' && u);
        return outputs.length ? { status: 'completed', outputs } : { status: 'failed', error: 'Replicate finished without an output' };
    }
    if (status === 'failed') return { status: 'failed', error: `Replicate: ${prediction?.error || 'generation failed'}` };
    if (status === 'canceled' || status === 'aborted') return { status: 'failed', error: `Replicate: prediction ${status}` };
    return { status: 'processing' };
}

// A failed prediction whose error says the model itself refused to run (retired
// or removed upstream, like LTX-2.5 fast on 2026-10-26) may move to fal without
// paying twice: Replicate doesn't charge failed runs ("For all models, if a run
// fails, we don't charge you", replicate.com/docs/topics/billing, checked
// 2026-11-01). A cancelled run may still be charged, so "prediction canceled"
// never matches. Only a model refusal is classified as unbilled.
const MODEL_REFUSED = /\bgone_error\b|\bretired\b|no longer (available|supported)|has been (removed|deprecated)|model (is )?(not found|unavailable)/i;
export const isUnbilledFailure = (error) => MODEL_REFUSED.test(String(error?.message ?? error ?? ''));

// Our request ids for Replicate predictions: 'rp_' + base64url({ m: endpoint, r: prediction id }).
export const RP_ID_PREFIX = 'rp_';
export const isReplicateRequestId = (id) => typeof id === 'string' && id.startsWith(RP_ID_PREFIX);

export function encodeRequestId(endpoint, predictionId) {
    return RP_ID_PREFIX + Buffer.from(JSON.stringify({ m: endpoint, r: predictionId })).toString('base64url');
}

export function decodeRequestId(id) {
    if (!isReplicateRequestId(id)) return null;
    try {
        const { m, r } = JSON.parse(Buffer.from(id.slice(RP_ID_PREFIX.length), 'base64url').toString('utf8'));
        if (typeof m !== 'string' || typeof r !== 'string' || !/^[A-Za-z0-9_-]{1,128}$/.test(r)) return null;
        if (!REPLICATE_ENDPOINTS.has(m)) return null;
        return { endpoint: m, predictionId: r };
    } catch {
        return null;
    }
}

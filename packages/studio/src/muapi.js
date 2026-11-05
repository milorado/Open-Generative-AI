import { retryDelay, newIdempotencyKey } from './runGuard.js';
import { referenceSwapPrompt, referenceSwapDuration } from './videoParts.js';
import { getModelById, getVideoModelById, getI2IModelById, getI2VModelById, getV2VModelById, getRecastModelById, getLipSyncModelById, getAudioModelById, translateModels, threeDModels } from './models.js';

// Copies the model's own catalog inputs (voice, captions, language, ...) from
// params into payload when they are set; the gateway drops anything else.
function withDeclaredInputs(payload, modelInfo, params) {
    for (const key of Object.keys(modelInfo?.inputs || {})) {
        if (params[key] !== undefined && params[key] !== null && params[key] !== '') payload[key] = params[key];
    }
    return payload;
}

// In an http(s) browser, generation and uploads go to our fal gateway
// (app/api/api/v1), which holds the provider key server-side; the `key`/`apiKey`
// arguments below are ignored for those calls. The workflow/agent helpers further
// down still target MuAPI and back studios that are hidden for now.
// SSR (no window) and Electron's file:// renderer call the upstream directly.
const BASE_URL = (typeof window !== 'undefined' && window.location?.protocol?.startsWith('http'))
    ? '/api'
    : 'https://api.muapi.ai';
const PROXY_WF_BASE = '/api/workflow';

// A 401 from our own API means the studio password session (proxy.js) is
// missing or expired: send the browser to the login page, which returns here.
// 403 is a real refusal and is left to the caller's error handling.
function notifyAuthRequired(status, detail) {
    if (typeof window === 'undefined' || BASE_URL !== '/api') return;
    if (status !== 401) return;
    const { pathname, search } = window.location;
    if (pathname === '/login') return;
    window.location.assign(`/login?next=${encodeURIComponent(pathname + search)}`);
}

// A 402 from our gateway means a spend cap refused the request before anything
// was sent to the provider (lib/spend). Its JSON `error` is already a readable
// sentence ("Daily spend cap reached: $24.80 of $25 used today ..."), so it
// becomes the Error message as-is; the details ride along on error.spend.
function spendCapError(errText) {
    let body = null;
    try { body = JSON.parse(errText); } catch { /* not JSON */ }
    const error = new Error(body?.error || 'Spend cap reached: this request was not sent');
    error.status = 402;
    error.spend = body;
    return error;
}

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

// Polls every 2 s; after network blips, 429s or 5xx answers it backs off
// (doubling up to 20 s, with jitter, or the server's Retry-After) and returns
// to 2 s after the next good answer.
async function pollForResult(requestId, key, maxAttempts = 900) {
    const pollUrl = `${BASE_URL}/api/v1/predictions/${requestId}/result`;
    let failures = 0;
    let retryAfterSeconds;
    for (let attempt = 1; attempt <= maxAttempts; attempt++) {
        await sleep(retryDelay(failures, { retryAfterSeconds }));
        retryAfterSeconds = undefined;
        let response;
        try {
            response = await fetch(pollUrl, {
                headers: { 'Content-Type': 'application/json' }
            });
        } catch (error) {
            // Network blip: keep polling.
            if (attempt === maxAttempts) throw error;
            failures += 1;
            continue;
        }
        if (!response.ok) {
            const errText = await response.text();
            if (response.status >= 500 || response.status === 429) {
                failures += 1;
                retryAfterSeconds = response.headers.get('retry-after');
                continue;
            }
            if (response.status === 402) throw spendCapError(errText);
            notifyAuthRequired(response.status, errText);
            throw new Error(`Poll Failed: ${response.status} - ${errText.slice(0, 100)}`);
        }
        failures = 0;
        const data = await response.json();
        const status = data.status?.toLowerCase();
        if (status === 'completed' || status === 'succeeded' || status === 'success') return data;
        if (status === 'failed' || status === 'error') throw new Error(`Generation failed: ${data.error || 'Unknown error'}`);
    }
    throw new Error('Generation timed out after polling.');
}

const withOutputUrl = (result) => ({ ...result, url: result.outputs?.[0] || result.url || result.output?.url });

// Picks up a request submitted earlier (e.g. before a page reload) and waits
// for its result, without submitting anything new.
export async function resumeRequest(requestId, maxAttempts = 900) {
    return withOutputUrl(await pollForResult(requestId, null, maxAttempts));
}

// Cancels a job that hasn't started yet -> { cancelled, reason? }. A job that
// is already running keeps going (and is billed); the gateway says so in reason.
export async function cancelRequest(requestId) {
    const response = await fetch(`${BASE_URL}/api/v1/predictions/${encodeURIComponent(requestId)}/cancel`, { method: 'POST' });
    const text = await response.text();
    let data = null;
    try { data = text ? JSON.parse(text) : null; } catch { /* not JSON */ }
    if (!response.ok) {
        notifyAuthRequired(response.status, text);
        throw new Error(data?.error || `Cancel failed (${response.status})`);
    }
    return data;
}

const SUBMIT_TRIES = 4;

// Each submit carries an Idempotency-Key, so retrying it (after a network
// blip or a 429 "busy") or re-sending it after a reload can't start a second
// paid job: the gateway answers a repeat with the first request_id.
async function submitAndPoll(endpoint, payload, key, onRequestId, maxAttempts = 60, idempotencyKey = newIdempotencyKey()) {
    const url = `${BASE_URL}/api/v1/${endpoint}`;
    let response;
    for (let attempt = 1; ; attempt++) {
        try {
            response = await fetch(url, {
                method: 'POST',
                headers: { 'Content-Type': 'application/json', 'Idempotency-Key': idempotencyKey },
                body: JSON.stringify(payload)
            });
        } catch (error) {
            if (attempt >= SUBMIT_TRIES) throw error;
            await sleep(retryDelay(attempt));
            continue;
        }
        if (response.status !== 429 || attempt >= SUBMIT_TRIES) break;
        await sleep(retryDelay(attempt, { retryAfterSeconds: response.headers.get('retry-after') }));
    }
    if (!response.ok) {
        const errText = await response.text();
        if (response.status === 402) throw spendCapError(errText);
        notifyAuthRequired(response.status, errText);
        throw new Error(`API Request Failed: ${response.status} ${response.statusText} - ${errText.slice(0, 100)}`);
    }
    const submitData = await response.json();
    const requestId = submitData.request_id || submitData.id;
    if (!requestId) return submitData;
    if (onRequestId) onRequestId(requestId);
    return withOutputUrl(await pollForResult(requestId, key, maxAttempts));
}

export async function generateImage(apiKey, params) {
    const modelInfo = getModelById(params.model);
    const endpoint = modelInfo?.endpoint || params.model;
    const payload = { prompt: params.prompt };
    if (params.aspect_ratio) payload.aspect_ratio = params.aspect_ratio;
    if (params.resolution) payload.resolution = params.resolution;
    if (params.quality) payload.quality = params.quality;
    if (params.image_url) { 
        payload.image_url = params.image_url; 
        payload.strength = params.strength || 0.6; 
    } else if (params.images_list) {
        payload.images_list = params.images_list;
    } else {
        payload.image_url = null;
    }
    if (params.seed && params.seed !== -1) payload.seed = params.seed;
    return submitAndPoll(endpoint, payload, apiKey, params.onRequestId, 150, params.idempotencyKey);
}

// Text or image to a 3D model (threeDModels). Resolves with outputs
// [model file (GLB), preview render]; 3D jobs can take several minutes.
export async function generate3D(apiKey, params) {
    const modelInfo = threeDModels.find((m) => m.id === params.model);
    if (!modelInfo) throw new Error(`Unknown 3D model: ${params.model}`);
    const payload = withDeclaredInputs({}, modelInfo, params);
    if (modelInfo.mode === 'image') payload.image_url = params.image_url;
    else {
        payload.prompt = params.prompt;
        if (params.negative_prompt) payload.negative_prompt = params.negative_prompt;
    }
    return submitAndPoll(modelInfo.endpoint, payload, apiKey, params.onRequestId, 600, params.idempotencyKey);
}

// Rig check / auto-rig / animate / export on a model made earlier
// (source_request_id = that job's request id). Resolves with outputs (the new
// model file) and, for the rig check, data: { riggable, rig_type }.
export async function run3DTool(apiKey, endpoint, payload, onRequestId) {
    return submitAndPoll(endpoint, payload, apiKey, onRequestId, 450);
}

// Free server-side video tools (app/api/tools/video): probe, frame, trim, fit.
export async function videoTool(op, body = {}) {
    const response = await fetch(`${BASE_URL}/tools/video`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ op, ...body }),
    });
    const text = await response.text();
    let data = null;
    try { data = text ? JSON.parse(text) : null; } catch { /* not JSON */ }
    if (!response.ok) {
        notifyAuthRequired(response.status, text);
        throw new Error(data?.error || `Video tool failed (${response.status})`);
    }
    return data;
}

/** Camera Stage depth frame: a depth map and a prompt -> a photoreal still (stageModels). */
export async function generateStageFrame(apiKey, params) {
    const payload = { prompt: params.prompt, image_url: params.image_url, aspect_ratio: params.aspect_ratio };
    if (Number.isFinite(params.control_scale)) payload.control_scale = params.control_scale;
    return submitAndPoll(params.model || 'z-image-depth', payload, apiKey, params.onRequestId, 150, params.idempotencyKey);
}

/** Stitches parts into one MP4 on the server (app/api/tools/assemble; free, takes a minute or two). */
export async function assembleVideo(body) {
    const response = await fetch(`${BASE_URL}/tools/assemble`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(body),
    });
    const text = await response.text();
    let data = null;
    try { data = text ? JSON.parse(text) : null; } catch { /* not JSON */ }
    if (!response.ok) {
        notifyAuthRequired(response.status, text);
        throw new Error(data?.error || `Assemble failed (${response.status})`);
    }
    return data;
}

export async function generateI2I(apiKey, params) {
    const modelInfo = getI2IModelById(params.model);
    const endpoint = modelInfo?.endpoint || params.model;
    const payload = {};
    if (params.prompt) payload.prompt = params.prompt;
    const imageField = modelInfo?.imageField || 'image_url';
    const imagesList = params.images_list?.length > 0 ? params.images_list : (params.image_url ? [params.image_url] : null);
    if (imagesList) {
        if (imageField === 'images_list') payload.images_list = imagesList;
        else payload[imageField] = imagesList[0];
    }
    if (modelInfo?.swapField && params.swap_url) {
        payload[modelInfo.swapField] = params.swap_url;
    }
    if (params.aspect_ratio) payload.aspect_ratio = params.aspect_ratio;
    if (params.resolution) payload.resolution = params.resolution;
    if (params.quality) payload.quality = params.quality;
    if (modelInfo?.inputs?.name) {
        payload.name = params.name || modelInfo.inputs.name.default;
    }
    return submitAndPoll(endpoint, payload, apiKey, params.onRequestId, 150, params.idempotencyKey);
}

export async function generateVideo(apiKey, params) {
    const modelInfo = getVideoModelById(params.model);
    const endpoint = modelInfo?.endpoint || params.model;
    const payload = {};
    if (params.prompt) payload.prompt = params.prompt;
    if (params.request_id) payload.request_id = params.request_id;
    if (params.aspect_ratio) payload.aspect_ratio = params.aspect_ratio;
    if (params.duration) payload.duration = params.duration;
    if (params.resolution) payload.resolution = params.resolution;
    if (params.quality) payload.quality = params.quality;
    if (params.mode) payload.mode = params.mode;
    if (params.image_url) payload.image_url = params.image_url;
    if (params.images_list?.length > 0) payload.images_list = params.images_list;
    if (params.videos_list?.length > 0) payload.videos_list = params.videos_list;
    // Reference-to-video (Seedance 2.5 Reference in Video Studio): reference
    // videos (cast voices) and audio, and the 480p draft flag.
    if (params.video_files?.length > 0) payload.video_files = params.video_files;
    if (params.audio_files?.length > 0) payload.audio_files = params.audio_files;
    if (params.draft === true) payload.draft = true;
    return submitAndPoll(endpoint, payload, apiKey, params.onRequestId, 900, params.idempotencyKey);
}

export async function generateI2V(apiKey, params) {
    const modelInfo = getI2VModelById(params.model);
    const endpoint = modelInfo?.endpoint || params.model;
    const payload = {};
    if (params.prompt) payload.prompt = params.prompt;
    const imageField = modelInfo?.imageField || 'image_url';
    if (params.images_list && params.images_list.length > 0) {
        if (imageField === 'images_list') payload.images_list = params.images_list;
        else payload[imageField] = params.images_list[0];
    } else if (params.image_url) {
        if (imageField === 'images_list') payload.images_list = [params.image_url];
        else payload[imageField] = params.image_url;
    }
    const lastImageField = modelInfo?.lastImageField;
    if (lastImageField && params.last_image) {
        if (lastImageField === 'images_list') {
            if (!payload.images_list) payload.images_list = [];
            if (payload.images_list.indexOf(params.last_image) === -1) {
                payload.images_list.push(params.last_image);
            }
        } else {
            payload[lastImageField] = params.last_image;
        }
    }
    if (params.aspect_ratio) payload.aspect_ratio = params.aspect_ratio;
    if (params.duration) payload.duration = params.duration;
    if (params.resolution) payload.resolution = params.resolution;
    if (params.quality) payload.quality = params.quality;
    if (params.mode) payload.mode = params.mode;
    if (modelInfo?.inputs?.name) {
        payload.name = params.name || modelInfo.inputs.name.default;
    }
    return submitAndPoll(endpoint, payload, apiKey, params.onRequestId, 900, params.idempotencyKey);
}

export async function generateMarketingStudioAd(apiKey, params) {
    const endpoint = 'seedance-2.5-reference';
    const payload = {
        prompt: params.prompt,
        aspect_ratio: params.aspect_ratio || '16:9',
        duration: params.duration || 5,
        resolution: params.resolution || '720p',
        images_list: params.images_list || [],
        video_files: params.video_files || []
    };
    if (params.audio_files?.length > 0) payload.audio_files = params.audio_files;
    if (params.draft === true) payload.draft = true;
    return submitAndPoll(endpoint, payload, apiKey, params.onRequestId, 900, params.idempotencyKey);
}

export async function processV2V(apiKey, params) {
    const modelInfo = getV2VModelById(params.model);
    const endpoint = modelInfo?.endpoint || params.model;
    const videoField = modelInfo?.videoField || 'video_url';
    const payload = { [videoField]: params.video_url };
    if (modelInfo?.imageField && params.image_url) {
        payload[modelInfo.imageField] = params.image_url;
    }
    if (modelInfo?.hasPrompt && params.prompt) {
        payload.prompt = params.prompt;
    }
    return submitAndPoll(endpoint, withDeclaredInputs(payload, modelInfo, params), apiKey, params.onRequestId, 900, params.idempotencyKey);
}

// Translates a video's speech (HeyGen Translate): { model, video_url, output_language, enable_caption }.
export async function translateVideo(apiKey, params) {
    const modelInfo = translateModels.find((m) => m.id === params.model);
    const endpoint = modelInfo?.endpoint || params.model;
    const payload = withDeclaredInputs({ video_url: params.video_url }, modelInfo, params);
    return submitAndPoll(endpoint, payload, apiKey, params.onRequestId, 1800, params.idempotencyKey);
}

export async function processRecast(apiKey, params) {
    const modelInfo = getRecastModelById(params.model);
    const endpoint = modelInfo?.endpoint || params.model;
    const videoField = modelInfo?.videoField || 'video_url';
    const payload = { [videoField]: params.video_url };
    if (modelInfo?.imageField && params.image_url) {
        payload[modelInfo.imageField] = params.image_url;
    }
    if (modelInfo?.referenceSwap) {
        // Reference-to-video models get the swap instruction (plus any direction)
        // and an output as long as the source.
        payload.prompt = referenceSwapPrompt(params.prompt);
        payload.duration = referenceSwapDuration(params.source_seconds);
    } else if (modelInfo?.hasPrompt && params.prompt) {
        payload.prompt = params.prompt;
    }
    if (params.aspect_ratio) {
        payload.aspect_ratio = params.aspect_ratio;
    }
    if (params.character_orientation) {
        payload.character_orientation = params.character_orientation;
    }
    return submitAndPoll(endpoint, payload, apiKey, params.onRequestId, 900, params.idempotencyKey);
}

// Re-shoot (reshoot.js). Match motion (minimax-h3-reshoot): Video 1 = the
// source, Image 1 = the re-angled first frame (optional). From frame
// (minimax-h3-reshoot-i2v): the re-angled frame only. The caller builds the
// prompt; the duration follows the source.
export async function reshootVideo(apiKey, params) {
    const model = params.model || 'minimax-h3-reshoot';
    const payload = { prompt: params.prompt, duration: referenceSwapDuration(params.source_seconds) };
    if (model !== 'minimax-h3-reshoot-i2v') payload.video_url = params.video_url;
    if (params.image_url) payload.image_url = params.image_url;
    if (params.resolution) payload.resolution = params.resolution;
    return submitAndPoll(model, payload, apiKey, params.onRequestId, 900, params.idempotencyKey);
}

export async function processLipSync(apiKey, params) {
    const modelInfo = getLipSyncModelById(params.model);
    const endpoint = modelInfo?.endpoint || params.model;
    const payload = {};
    if (params.audio_url) payload.audio_url = params.audio_url;
    if (params.image_url) payload.image_url = params.image_url;
    if (params.video_url) payload.video_url = params.video_url;
    if (modelInfo?.hasPrompt) payload.prompt = params.prompt || '';
    if (params.resolution) payload.resolution = params.resolution;
    if (params.seed !== undefined && params.seed !== -1) payload.seed = params.seed;
    return submitAndPoll(endpoint, withDeclaredInputs(payload, modelInfo, params), apiKey, params.onRequestId, 900, params.idempotencyKey);
}

export async function generateAudio(apiKey, params) {
    const modelId = params._modelId || params.model;
    const modelInfo = getAudioModelById(modelId);
    const endpoint = modelInfo?.endpoint || modelId;
    const payload = {};
    const skipKeys = ['_modelId', 'onRequestId'];
    for (const key in params) {
        if (!skipKeys.includes(key) && params[key] !== undefined && params[key] !== null) {
            payload[key] = params[key];
        }
    }
    return submitAndPoll(endpoint, payload, apiKey, params.onRequestId, 900, params.idempotencyKey);
}

// Uploads go straight from the browser to fal's CDN: our gateway only hands out
// a signed URL (POST upload_url), so file size isn't bound by our host's
// request-body limit. Mirrors @fal-ai/client's storage.upload(): one PUT up to
// 90 MB, above that a multipart upload in 10 MB parts (see lib/upload.js).
const MULTIPART_THRESHOLD = 90 * 1024 * 1024;
const PART_SIZE = 10 * 1024 * 1024;
const PART_TRIES = 3;

// PUT/POST with XHR so upload progress can be reported; resolves with the XHR.
function sendWithProgress(method, url, body, headers, onLoaded) {
    return new Promise((resolve, reject) => {
        const xhr = new XMLHttpRequest();
        xhr.open(method, url);
        for (const [name, value] of Object.entries(headers)) xhr.setRequestHeader(name, value);
        if (onLoaded) {
            xhr.upload.onprogress = (event) => {
                if (event.lengthComputable) onLoaded(event.loaded);
            };
        }
        xhr.onload = () => {
            if (xhr.status >= 200 && xhr.status < 300) resolve(xhr);
            else reject(new Error(`File upload failed: ${xhr.status} - ${xhr.responseText.slice(0, 100) || xhr.statusText}`));
        };
        xhr.onerror = () => reject(new Error('Network error during file upload'));
        xhr.send(body);
    });
}

async function requestUploadUrl(file, contentType, multipart) {
    let response;
    try {
        response = await fetch(`${BASE_URL}/api/v1/upload_url`, {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({ content_type: contentType, file_name: file.name || '', multipart }),
        });
    } catch {
        throw new Error('Network error during file upload');
    }
    if (!response.ok) {
        let detail = response.statusText;
        try {
            const errObj = await response.json();
            detail = errObj.error || errObj.detail || detail;
        } catch (e) {
            // fallback to statusText
        }
        notifyAuthRequired(response.status, detail);
        throw new Error(`File upload failed: ${response.status} - ${detail}`);
    }
    const data = await response.json();
    if (!data.upload_url || !data.file_url) throw new Error('No URL returned from file upload');
    return data;
}

export async function uploadFile(apiKey, file, onProgress) {
    const contentType = file.type || '';
    const multipart = file.size > MULTIPART_THRESHOLD;
    const { upload_url: uploadUrl, file_url: fileUrl } = await requestUploadUrl(file, contentType, multipart);
    const report = onProgress && file.size > 0
        ? (loaded) => onProgress(Math.min(100, Math.round((loaded / file.size) * 100)))
        : null;

    if (!multipart) {
        await sendWithProgress('PUT', uploadUrl, file, { 'Content-Type': contentType }, report);
        return fileUrl;
    }

    // Parts go to {upload_url path}/{n} and the commit to {path}/complete, each
    // keeping upload_url's signed query string.
    const signed = new URL(uploadUrl);
    const base = `${signed.origin}${signed.pathname}`;
    const parts = [];
    for (let start = 0, partNumber = 1; start < file.size; start += PART_SIZE, partNumber++) {
        const chunk = file.slice(start, Math.min(start + PART_SIZE, file.size));
        const onLoaded = report ? (loaded) => report(start + loaded) : null;
        let xhr;
        for (let attempt = 1; !xhr; attempt++) {
            try {
                xhr = await sendWithProgress('PUT', `${base}/${partNumber}${signed.search}`, chunk, {}, onLoaded);
            } catch (error) {
                if (attempt >= PART_TRIES) throw error;
            }
        }
        let part;
        try {
            part = JSON.parse(xhr.responseText);
        } catch (e) {
            throw new Error('Failed to parse upload response');
        }
        if (!part?.etag) throw new Error(`File upload failed: no etag for part ${partNumber}`);
        parts.push({ partNumber: part.partNumber ?? partNumber, etag: part.etag });
    }

    let complete;
    try {
        complete = await fetch(`${base}/complete${signed.search}`, {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({ parts }),
        });
    } catch {
        throw new Error('Network error during file upload');
    }
    if (!complete.ok) {
        const detail = (await complete.text().catch(() => '')).slice(0, 100) || complete.statusText;
        throw new Error(`File upload failed: ${complete.status} - ${detail}`);
    }
    return fileUrl;
}

export async function getUserBalance(apiKey) {
    const response = await fetch(`${BASE_URL}/api/v1/account/balance`, {
        headers: {
            'Content-Type': 'application/json',
            'x-api-key': apiKey
        }
    });
    if (!response.ok) {
        const errText = await response.text();
        notifyAuthRequired(response.status, errText);
        throw new Error(`Failed to fetch balance: ${response.status} - ${errText.slice(0, 100)}`);
    }
    return await response.json();
}

export async function getTemplateWorkflows(apiKey) {
    const response = await fetch(`${BASE_URL}/workflow/get-template-workflows`, {
        headers: {
            'Content-Type': 'application/json',
            'x-api-key': apiKey
        }
    });
    if (!response.ok) {
        const errText = await response.text();
        throw new Error(`Failed to fetch template workflows: ${response.status} - ${errText.slice(0, 100)}`);
    }
    return await response.json();
};

export async function getUserWorkflows(apiKey) {
    const response = await fetch(`${BASE_URL}/workflow/get-workflow-defs`, {
        headers: {
            'Content-Type': 'application/json',
            'x-api-key': apiKey
        }
    });
    if (!response.ok) {
        const errText = await response.text();
        throw new Error(`Failed to fetch user workflows: ${response.status} - ${errText.slice(0, 100)}`);
    }
    return await response.json();
};

export async function getPublishedWorkflows(apiKey) {
    const response = await fetch(`${BASE_URL}/workflow/get-published-workflows`, {
        headers: {
            'Content-Type': 'application/json',
            'x-api-key': apiKey
        }
    });
    if (!response.ok) {
        const errText = await response.text();
        throw new Error(`Failed to fetch published workflows: ${response.status} - ${errText.slice(0, 100)}`);
    }
    return await response.json();
};

// Agents — uses direct URL → https://api.muapi.ai/agents/...
export async function getTemplateAgents(apiKey) {
    const response = await fetch(`${BASE_URL}/agents/templates/agents`, {
        headers: {
            'Content-Type': 'application/json',
            'x-api-key': apiKey
        }
    });
    if (!response.ok) {
        const errText = await response.text();
        throw new Error(`Failed to fetch template agents: ${response.status} - ${errText.slice(0, 100)}`);
    }
    const data = await response.json();
    return Array.isArray(data) ? data : (data.agents || data.items || []);
};

export async function getUserAgents(apiKey) {
    const response = await fetch(`${BASE_URL}/agents/user/agents`, {
        headers: {
            'Content-Type': 'application/json',
            'x-api-key': apiKey
        }
    });
    if (!response.ok) {
        const errText = await response.text();
        throw new Error(`Failed to fetch user agents: ${response.status} - ${errText.slice(0, 100)}`);
    }
    const data = await response.json();
    return Array.isArray(data) ? data : (data.agents || data.items || []);
};

export async function getPublishedAgents(apiKey) {
    // MuAPI: GET /agents/featured/agents
    const response = await fetch(`${BASE_URL}/agents/featured/agents`, {
        headers: {
            'Content-Type': 'application/json',
            'x-api-key': apiKey
        }
    });
    if (!response.ok) {
        const errText = await response.text();
        throw new Error(`Failed to fetch featured agents: ${response.status} - ${errText.slice(0, 100)}`);
    }
    const data = await response.json();
    return Array.isArray(data) ? data : (data.agents || data.items || []);
};

// GET /agents/user/conversations — returns the user's chat history across all agents
export async function getUserConversations(apiKey) {
    const response = await fetch(`${BASE_URL}/agents/user/conversations`, {
        headers: {
            'Content-Type': 'application/json',
            'x-api-key': apiKey
        }
    });
    if (!response.ok) {
        const errText = await response.text();
        throw new Error(`Failed to fetch conversations: ${response.status} - ${errText.slice(0, 100)}`);
    }
    const data = await response.json();
    return Array.isArray(data) ? data : [];
};

export async function createWorkflow(apiKey, payload) {
    const response = await fetch(`${BASE_URL}/workflow/create`, {
        method: 'POST',
        headers: {
            'Content-Type': 'application/json',
            'x-api-key': apiKey
        },
        body: JSON.stringify(payload)
    });
    if (!response.ok) {
        const errText = await response.text();
        throw new Error(`Failed to create workflow: ${response.status} - ${errText.slice(0, 100)}`);
    }
    return await response.json();
};

export async function updateWorkflowName(apiKey, workflowId, name) {
    const response = await fetch(`${BASE_URL}/workflow/update-name/${workflowId}`, {
        method: 'POST',
        headers: {
            'Content-Type': 'application/json',
            'x-api-key': apiKey
        },
        body: JSON.stringify({ name })
    });
    if (!response.ok) {
        const errText = await response.text();
        throw new Error(`Failed to rename workflow: ${response.status} - ${errText.slice(0, 100)}`);
    }
    return await response.json();
};

export async function deleteWorkflow(apiKey, workflowId) {
    const response = await fetch(`${BASE_URL}/workflow/delete-workflow-def/${workflowId}`, {
        method: 'DELETE',
        headers: {
            'Content-Type': 'application/json',
            'x-api-key': apiKey
        }
    });
    if (!response.ok) {
        const errText = await response.text();
        throw new Error(`Failed to delete workflow: ${response.status} - ${errText.slice(0, 100)}`);
    }
    return await response.json();
};

export async function getWorkflowInputs(apiKey, workflowId) {
    const response = await fetch(`${BASE_URL}/workflow/${workflowId}/api-inputs`, {
        headers: {
            'Content-Type': 'application/json',
            'x-api-key': apiKey
        }
    });
    if (!response.ok) {
        const errText = await response.text();
        throw new Error(`Failed to fetch workflow inputs: ${response.status} - ${errText.slice(0, 100)}`);
    }
    return await response.json();
};

export async function executeWorkflow(apiKey, workflowId, inputs) {
    const response = await fetch(`${BASE_URL}/workflow/${workflowId}/api-execute`, {
        method: 'POST',
        headers: {
            'Content-Type': 'application/json',
            'x-api-key': apiKey
        },
        body: JSON.stringify({ inputs })
    });
    if (!response.ok) {
        const errText = await response.text();
        throw new Error(`Failed to execute workflow: ${response.status} - ${errText.slice(0, 100)}`);
    }
    const submitData = await response.json();
    const runId = submitData.run_id || submitData.id;
    if (!runId) return submitData;
    
    // Poll for results
    return await pollWorkflowResult(runId, apiKey);
};

async function pollWorkflowResult(runId, apiKey, maxAttempts = 900, interval = 2000) {
    const pollUrl = `${BASE_URL}/workflow/run/${runId}/api-outputs`;
    for (let attempt = 1; attempt <= maxAttempts; attempt++) {
        await new Promise(resolve => setTimeout(resolve, interval));
        try {
            const response = await fetch(pollUrl, {
                headers: { 'Content-Type': 'application/json', 'x-api-key': apiKey }
            });
            if (!response.ok) {
                if (response.status >= 500) continue;
                throw new Error(`Poll Failed: ${response.status}`);
            }
            const data = await response.json();
            const status = data.status?.toLowerCase();
            if (status === 'completed' || status === 'succeeded' || status === 'success') return data;
            if (status === 'failed' || status === 'error') throw new Error(`Workflow failed: ${data.error || 'Unknown error'}`);
        } catch (error) {
            if (attempt === maxAttempts) throw error;
        }
    }
    throw new Error('Workflow timed out after polling.');
};

export async function getAllNodeSchemas(apiKey, workflowId) {
    const response = await fetch(`${BASE_URL}/workflow/${workflowId}/node-schemas`, {
        headers: {
            'Content-Type': 'application/json',
            'x-api-key': apiKey
        }
    });
    if (!response.ok) {
        const errText = await response.text();
        throw new Error(`Failed to fetch node schemas: ${response.status} - ${errText.slice(0, 100)}`);
    }
    return await response.json();
};

export async function getWorkflowData(apiKey, workflowId) {
    const response = await fetch(`${BASE_URL}/workflow/get-workflow-def/${workflowId}`, {
        headers: {
            'Content-Type': 'application/json',
            'x-api-key': apiKey
        }
    });
    if (!response.ok) {
        const errText = await response.text();
        throw new Error(`Failed to fetch workflow data: ${response.status} - ${errText.slice(0, 100)}`);
    }
    return await response.json();
};

export async function getNodeSchemas(apiKey, workflowId) {
    const response = await fetch(`${BASE_URL}/workflow/${workflowId}/api-node-schemas`, {
        headers: {
            'Content-Type': 'application/json',
            'x-api-key': apiKey
        }
    });
    if (!response.ok) {
        const errText = await response.text();
        throw new Error(`Failed to fetch node schemas: ${response.status} - ${errText.slice(0, 100)}`);
    }
    return await response.json();
}

export async function runSingleNode(apiKey, workflowId, nodeId, payload) {
    const response = await fetch(`${BASE_URL}/workflow/${workflowId}/node/${nodeId}/run`, {
        method: 'POST',
        headers: {
            'Content-Type': 'application/json',
            'x-api-key': apiKey
        },
        body: JSON.stringify(payload)
    });
    if (!response.ok) {
        const errText = await response.text();
        throw new Error(`Failed to run single node: ${response.status} - ${errText.slice(0, 100)}`);
    }
    return await response.json();
}

export async function deleteNodeRun(apiKey, nodeRunId) {
    const response = await fetch(`${BASE_URL}/workflow/node-run/${nodeRunId}`, {
        method: 'DELETE',
        headers: {
            'Content-Type': 'application/json',
            'x-api-key': apiKey
        }
    });
    if (!response.ok) {
        const errText = await response.text();
        throw new Error(`Failed to delete node run: ${response.status} - ${errText.slice(0, 100)}`);
    }
    return await response.json();
}

export async function getNodeStatus(apiKey, runId) {
    const response = await fetch(`${BASE_URL}/workflow/run/${runId}/status`, {
        headers: {
            'Content-Type': 'application/json',
            'x-api-key': apiKey
        }
    });
    if (!response.ok) {
        const errText = await response.text();
        throw new Error(`Failed to get node status: ${response.status} - ${errText.slice(0, 100)}`);
    }
    return await response.json();
}

/**
 * Handle proxy requests centralizing communication logic with MuAPI.
 * This is used by the server-side entry points.
 */
export async function handleProxyRequest(prefix, path, method, headers, body, apiKey) {
    const url = `${BASE_URL}/${prefix}/${path}`;
    
    const finalHeaders = new Headers(headers);
    finalHeaders.delete('host');
    finalHeaders.delete('connection');
    finalHeaders.delete('content-length'); // Let fetch recalculate this for safety

    if (apiKey) {
        finalHeaders.set('x-api-key', apiKey);
    }

    try {
        const response = await fetch(url, {
            method,
            headers: finalHeaders,
            body: (method !== 'GET' && method !== 'HEAD') ? body : undefined,
            redirect: 'follow',
        });

        const contentType = response.headers.get('Content-Type') || 'application/json';
        const buffer = await response.arrayBuffer();
        
        return {
            status: response.status,
            contentType,
            data: buffer
        };
    } catch (error) {
        console.error(`MuAPI Proxy error for ${url}:`, error);
        throw error;
    }
}

/**
 * A centralized handler for Next.js API routes or middleware.
 */
export async function handleServerSideProxy(prefix, request, params, apiKey) {
    try {
        const slug = await params;
        const pathSegments = slug.path || [];
        const path = pathSegments.join('/');
        
        const method = request.method;
        let body = null;
        if (method !== 'GET' && method !== 'HEAD') {
            body = await request.arrayBuffer();
        }

        const { search } = new URL(request.url);
        const pathWithSearch = search ? `${path}${search}` : path;

        return await handleProxyRequest(
            prefix, 
            pathWithSearch, 
            method, 
            request.headers, 
            body, 
            apiKey
        );
    } catch (error) {
        console.error(`Server proxy failed:`, error);
        throw error;
    }
}

export async function calculateDynamicCost(apiKey, taskName, payload) {
    const response = await fetch(`${BASE_URL}/api/v1/app/calculate_dynamic_cost`, {
        method: 'POST',
        headers: {
            'Content-Type': 'application/json',
            'x-api-key': apiKey
        },
        body: JSON.stringify({ task_name: taskName, payload })
    });
    if (!response.ok) {
        const errText = await response.text();
        throw new Error(`Failed to calculate dynamic cost: ${response.status} - ${errText.slice(0, 100)}`);
    }
    return await response.json();
}

export async function registerAppInterest(apiKey, appName) {
    const response = await fetch(`${BASE_URL}/app/interest`, {
        method: 'POST',
        headers: {
            'Content-Type': 'application/json',
            'x-api-key': apiKey
        },
        body: JSON.stringify({ app_name: appName })
    });
    if (!response.ok) {
        const errText = await response.text();
        throw new Error(`Failed to register interest: ${response.status} - ${errText.slice(0, 100)}`);
    }
    return await response.json();
}

export async function getAppInterests(apiKey) {
    const response = await fetch(`${BASE_URL}/app/interests`, {
        headers: {
            'Content-Type': 'application/json',
            'x-api-key': apiKey
        }
    });
    if (!response.ok) {
        const errText = await response.text();
        throw new Error(`Failed to fetch interests: ${response.status} - ${errText.slice(0, 100)}`);
    }
    return await response.json();
}

export async function runClipping(apiKey, params) {
    const payload = {
        video_url: params.video_url,
        num_highlights: params.num_highlights || 3,
        aspect_ratio: params.aspect_ratio || "9:16",
        return_coordinates_only: !!params.return_coordinates_only
    };
    return submitAndPoll("ai-clipping", payload, apiKey, params.onRequestId, 900, params.idempotencyKey);
}

export async function runMotionGraphics(apiKey, params) {
    const payload = {
        prompt: params.prompt,
        aspect_ratio: params.aspect_ratio || "16:9",
        duration_seconds: params.duration_seconds || 6,
    };
    return submitAndPoll("motion-graphics", payload, apiKey, params.onRequestId, 900, params.idempotencyKey);
}

export async function runMotionGraphicsEdit(apiKey, params) {
    const payload = {
        request_id: params.request_id,
        edit_prompt: params.edit_prompt,
        aspect_ratio: params.aspect_ratio || "16:9",
        duration_seconds: params.duration_seconds || 6,
    };
    return submitAndPoll("motion-graphics-edit", payload, apiKey, params.onRequestId, 900, params.idempotencyKey);
}

// Direct-to-storage uploads. The browser asks our gateway for a signed fal CDN
// upload URL (POST /api/api/v1/upload_url) and PUTs the file there itself, so
// file bytes never pass through our server or its request-body limit.
//
// Protocol, as implemented by @fal-ai/client 1.10.1 (src/storage.js):
//   POST https://rest.fal.ai/storage/upload/initiate?storage_type=fal-cdn-v3
//        Authorization: Key <FAL_KEY>, JSON { content_type, file_name }
//        -> { upload_url, file_url }
//   then PUT <upload_url> with the raw bytes and Content-Type: <content_type>.
// Above 90 MB the client switches to .../initiate-multipart (same body and
// response), PUTs 10 MB parts to {upload_url origin+path}/{n}{upload_url query}
// (each answers JSON { partNumber, etag }), then POSTs
// {origin+path}/complete{query} with { parts: [{ partNumber, etag }] }.
// No overall size cap is documented by fal; individual models enforce their own.

// Hosts the signed upload URLs (and the resulting file URLs) live on. fal's CDN
// docs list v3.fal.media as the upload host with fal.media as fallback; file
// URLs come back on v3.fal.media / v3b.fal.media. middleware.js allows these in
// the CSP connect-src, and the gateway refuses to hand out a URL elsewhere so a
// change on fal's side fails loudly instead of as a silent CSP block.
export const FAL_UPLOAD_HOSTS = ['fal.media', '*.fal.media'];

const FAL_REST_URL = 'https://rest.fal.ai';

const CONTENT_TYPE = /^(image|video|audio)\/[a-z0-9][a-z0-9.+-]{0,126}$/i;

export function isAllowedContentType(contentType) {
    return typeof contentType === 'string' && CONTENT_TYPE.test(contentType);
}

// Keep the user's file name (fal uses it as the stored object's name) but strip
// anything path-like or unprintable.
export function sanitizeFileName(name, contentType) {
    const cleaned = typeof name === 'string'
        // eslint-disable-next-line no-control-regex
        ? name.replace(/[\u0000-\u001f\u007f/\\]/g, '_').trim().slice(-200)
        : '';
    if (cleaned && cleaned !== '.' && cleaned !== '..') return cleaned;
    const ext = (contentType.split('/')[1] || 'bin').split(/[-;+.]/)[0] || 'bin';
    return `${Date.now()}.${ext}`;
}

// Validates the studio's `upload_url` request body.
export function parseUploadRequest(body) {
    if (!body || typeof body !== 'object') return { error: 'Expected a JSON body' };
    // Passed through unchanged: the browser PUTs with this exact Content-Type.
    const contentType = typeof body.content_type === 'string' ? body.content_type : '';
    if (!isAllowedContentType(contentType)) {
        return { error: `Unsupported file type "${contentType.slice(0, 100) || 'unknown'}": only image, video and audio files can be uploaded` };
    }
    return {
        contentType,
        fileName: sanitizeFileName(body.file_name, contentType),
        multipart: body.multipart === true,
    };
}

export function isAllowedUploadUrl(value) {
    let url;
    try {
        url = new URL(value);
    } catch {
        return false;
    }
    if (url.protocol !== 'https:') return false;
    return FAL_UPLOAD_HOSTS.some((host) => (host.startsWith('*.')
        ? url.hostname.endsWith(host.slice(1))
        : url.hostname === host));
}

export function falInitiateUrl(multipart) {
    return `${FAL_REST_URL}/storage/upload/${multipart ? 'initiate-multipart' : 'initiate'}?storage_type=fal-cdn-v3`;
}

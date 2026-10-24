// Where the library keeps its files, and the path rules for local media.
//
//   DATA_DIR/library.sqlite          jobs, outputs, spend ledger (lib/library/db.js)
//   DATA_DIR/media/<yyyy-mm>/<id>.<ext>   copies of generated outputs (lib/library/copy.js)
//
// Media is served by app/api/media/[...path]/route.js. Only paths of exactly
// that two-segment shape are ever opened, so a request can't name anything
// else under DATA_DIR (the database) or outside it.

import path from 'node:path';

export function dataDir(env = process.env) {
    const configured = typeof env.DATA_DIR === 'string' ? env.DATA_DIR.trim() : '';
    // turbopackIgnore: runtime data, not a build input (keeps output tracing off the whole project).
    return path.resolve(/* turbopackIgnore: true */ configured || path.join(/* turbopackIgnore: true */ process.cwd(), 'data'));
}

export const mediaRoot = (dir = dataDir()) => path.join(dir, 'media');

const MONTH = /^\d{4}-(0[1-9]|1[0-2])$/;
const FILE = /^[A-Za-z0-9_-]{1,64}\.[a-z0-9]{1,5}$/;

// '2026-10' for a timestamp, in UTC like the spend ledger.
export const monthOf = (ms) => new Date(ms).toISOString().slice(0, 7);

/** True for a stored relative media path: '<yyyy-mm>/<id>.<ext>' and nothing else. */
export function isMediaRelPath(rel) {
    if (typeof rel !== 'string') return false;
    const parts = rel.split('/');
    return parts.length === 2 && MONTH.test(parts[0]) && FILE.test(parts[1]);
}

/**
 * Resolve URL path segments (from /api/media/<seg>/<seg>) to an absolute file
 * path under the media root, or null when they are not a valid media path.
 * Segments arrive URL-decoded from Next, so "..", "%2e%2e", backslashes, NUL
 * and nested folders are all rejected by the shape check before path.join runs.
 */
export function resolveMediaPath(segments, root = mediaRoot()) {
    if (!Array.isArray(segments) || segments.length !== 2) return null;
    const rel = segments.join('/');
    if (!isMediaRelPath(rel)) return null;
    const base = path.resolve(/* turbopackIgnore: true */ root);
    const full = path.resolve(/* turbopackIgnore: true */ base, segments[0], segments[1]);
    // Belt and braces: the shape check already excludes traversal.
    if (!full.startsWith(base + path.sep)) return null;
    return { rel, full };
}

/** Browser URL of a stored media path (served by the authenticated media route). */
export const mediaUrl = (rel) => (isMediaRelPath(rel) ? `/api/media/${rel}` : null);

const EXT_BY_TYPE = {
    'image/png': 'png',
    'image/jpeg': 'jpg',
    'image/jpg': 'jpg',
    'image/webp': 'webp',
    'image/gif': 'gif',
    'image/avif': 'avif',
    'video/mp4': 'mp4',
    'video/webm': 'webm',
    'video/quicktime': 'mov',
    'audio/mpeg': 'mp3',
    'audio/mp3': 'mp3',
    'audio/wav': 'wav',
    'audio/x-wav': 'wav',
    'audio/wave': 'wav',
    'audio/ogg': 'ogg',
    'audio/flac': 'flac',
    'audio/x-flac': 'flac',
    'audio/aac': 'aac',
    'audio/mp4': 'm4a',
    'audio/x-m4a': 'm4a',
    'model/gltf-binary': 'glb',
    'model/gltf+json': 'gltf',
    'model/vnd.usdz+zip': 'usdz',
};

export const TYPE_BY_EXT = {
    png: 'image/png',
    jpg: 'image/jpeg',
    jpeg: 'image/jpeg',
    webp: 'image/webp',
    gif: 'image/gif',
    avif: 'image/avif',
    mp4: 'video/mp4',
    webm: 'video/webm',
    mov: 'video/quicktime',
    mp3: 'audio/mpeg',
    wav: 'audio/wav',
    ogg: 'audio/ogg',
    flac: 'audio/flac',
    aac: 'audio/aac',
    m4a: 'audio/mp4',
    glb: 'model/gltf-binary',
    // Download-only: never rendered inline.
    fbx: 'application/octet-stream',
    obj: 'application/octet-stream',
    usdz: 'model/vnd.usdz+zip',
};

const baseType = (contentType) => String(contentType || '').split(';')[0].trim().toLowerCase();

/** File extension for a downloaded output: from its Content-Type, else its URL, else 'bin'. */
export function extensionFor(contentType, url) {
    const fromType = EXT_BY_TYPE[baseType(contentType)];
    if (fromType) return fromType;
    try {
        const ext = new URL(url).pathname.split('.').pop().toLowerCase();
        if (TYPE_BY_EXT[ext]) return ext === 'jpeg' ? 'jpg' : ext;
    } catch { /* not a URL */ }
    return 'bin';
}

/** Content-Type to serve a stored file with. Unknown types are served as a download-only octet stream. */
export function contentTypeFor(rel, stored) {
    const type = baseType(stored);
    if (/^(image|video|audio)\/[a-z0-9.+-]+$/.test(type) && type !== 'image/svg+xml') return type;
    if (type === 'model/gltf-binary') return type;
    const ext = String(rel).split('.').pop().toLowerCase();
    return TYPE_BY_EXT[ext] || 'application/octet-stream';
}

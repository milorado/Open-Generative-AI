// image / video / audio / model (3D) for a catalog endpoint, and for a downloaded file.

import { t2iModels, i2iModels, audioModels, threeDModels, threeDToolModels } from 'studio/src/models.js';

const IMAGE = new Set([...t2iModels, ...i2iModels].map((m) => m.endpoint));
const AUDIO = new Set(audioModels.map((m) => m.endpoint));
const MODEL = new Set([...threeDModels, ...threeDToolModels].map((m) => m.endpoint));

export const KINDS = ['image', 'video', 'audio', 'model'];

/** Kind of what a catalog endpoint produces. Everything that is not an image, audio or 3D model makes video. */
export function kindForEndpoint(endpoint) {
    if (IMAGE.has(endpoint)) return 'image';
    if (AUDIO.has(endpoint)) return 'audio';
    if (MODEL.has(endpoint)) return 'model';
    return 'video';
}

const EXT_KIND = {
    png: 'image', jpg: 'image', jpeg: 'image', webp: 'image', gif: 'image', avif: 'image',
    mp4: 'video', webm: 'video', mov: 'video',
    mp3: 'audio', wav: 'audio', ogg: 'audio', flac: 'audio', aac: 'audio', m4a: 'audio',
    glb: 'model', gltf: 'model', fbx: 'model', obj: 'model', usdz: 'model',
};

/** Kind of one output from its Content-Type or URL, falling back to the job's kind. */
export function kindForOutput({ contentType, url } = {}, fallback = null) {
    const main = String(contentType || '').split('/')[0].toLowerCase();
    if (KINDS.includes(main)) return main;
    try {
        const ext = new URL(url).pathname.split('.').pop().toLowerCase();
        if (EXT_KIND[ext]) return EXT_KIND[ext];
    } catch { /* not a URL */ }
    return fallback;
}

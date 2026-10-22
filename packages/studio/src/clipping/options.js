// Clipping job options, shared by the studio (ClippingStudio.jsx, client.js)
// and the server (lib/clipping, app/api/clipping). Pure functions only.

export const ASPECTS = ['9:16', '1:1', '4:5'];
// Output frame per aspect: always 1080 wide.
export const OUTPUT_SIZE = { '9:16': [1080, 1920], '1:1': [1080, 1080], '4:5': [1080, 1350] };

export const CAPTION_STYLES = [
    { id: 'bold', label: 'Bold', description: '1–3 words, heavy caps on a text-sized scrim, one highlighted word' },
    { id: 'karaoke', label: 'Karaoke', description: '1–3 words, caps, the spoken word lights up' },
    { id: 'minimal', label: 'Minimal', description: '3–5 words, sentence case, outlined, no box (calm explainers)' },
];
export const CAPTION_STYLE_IDS = CAPTION_STYLES.map((s) => s.id);

// '' = let the transcriber detect the language.
export const LANGUAGES = [
    { code: '', label: 'Auto-detect' },
    { code: 'en', label: 'English' },
    { code: 'fr', label: 'French' },
    { code: 'es', label: 'Spanish' },
    { code: 'de', label: 'German' },
    { code: 'it', label: 'Italian' },
    { code: 'pt', label: 'Portuguese' },
    { code: 'nl', label: 'Dutch' },
    { code: 'ja', label: 'Japanese' },
    { code: 'ko', label: 'Korean' },
    { code: 'zh', label: 'Chinese' },
    { code: 'hi', label: 'Hindi' },
    { code: 'ar', label: 'Arabic' },
];

export const LIMITS = {
    minClips: 1,
    maxClips: 10,
    minSeconds: 5, // shortest allowed lower bound of the length range
    maxSeconds: 180, // longest allowed upper bound
    minSpread: 5, // max - min must be at least this
    maxInstructions: 500,
    maxUrl: 2048,
};

export const DEFAULT_OPTIONS = {
    clips: 3,
    min_seconds: 15,
    max_seconds: 60,
    aspect: '9:16',
    captions: true,
    caption_style: 'bold',
    language: '',
    instructions: '',
};

const given = (v) => v !== undefined && v !== null && v !== '';
const isInt = (v) => Number.isInteger(v);

// Accepts only http(s) URLs; returns the normalized string or null.
export function normalizeVideoUrl(value) {
    if (typeof value !== 'string') return null;
    const text = value.trim();
    if (!text || text.length > LIMITS.maxUrl) return null;
    try {
        const url = new URL(text);
        if (url.protocol !== 'https:' && url.protocol !== 'http:') return null;
        if (url.username || url.password) return null;
        return url.toString();
    } catch {
        return null;
    }
}

// Validates and fills defaults. Returns { options } or { error }.
export function normalizeClippingOptions(raw = {}) {
    if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return { error: 'options must be an object' };
    const o = { ...DEFAULT_OPTIONS };

    if (given(raw.clips)) {
        if (!isInt(raw.clips) || raw.clips < LIMITS.minClips || raw.clips > LIMITS.maxClips) {
            return { error: `clips must be an integer from ${LIMITS.minClips} to ${LIMITS.maxClips}` };
        }
        o.clips = raw.clips;
    }
    for (const key of ['min_seconds', 'max_seconds']) {
        if (!given(raw[key])) continue;
        const v = raw[key];
        if (typeof v !== 'number' || !Number.isFinite(v) || v < LIMITS.minSeconds || v > LIMITS.maxSeconds) {
            return { error: `${key} must be a number from ${LIMITS.minSeconds} to ${LIMITS.maxSeconds}` };
        }
        o[key] = Math.round(v);
    }
    if (o.max_seconds - o.min_seconds < LIMITS.minSpread) {
        return { error: `max_seconds must be at least ${LIMITS.minSpread} s more than min_seconds` };
    }
    if (given(raw.aspect)) {
        if (!ASPECTS.includes(raw.aspect)) return { error: `aspect must be one of ${ASPECTS.join(', ')}` };
        o.aspect = raw.aspect;
    }
    if (given(raw.captions)) {
        if (typeof raw.captions !== 'boolean') return { error: 'captions must be true or false' };
        o.captions = raw.captions;
    }
    if (given(raw.caption_style)) {
        if (!CAPTION_STYLE_IDS.includes(raw.caption_style)) return { error: `caption_style must be one of ${CAPTION_STYLE_IDS.join(', ')}` };
        o.caption_style = raw.caption_style;
    }
    if (given(raw.language)) {
        if (typeof raw.language !== 'string' || !/^[a-z]{2,3}$/.test(raw.language)) {
            return { error: 'language must be an ISO 639 code such as "en" or "fr" (or empty for auto-detect)' };
        }
        o.language = raw.language;
    }
    if (given(raw.instructions)) {
        if (typeof raw.instructions !== 'string') return { error: 'instructions must be a string' };
        const text = raw.instructions.trim();
        if (text.length > LIMITS.maxInstructions) return { error: `instructions must be at most ${LIMITS.maxInstructions} characters` };
        o.instructions = text;
    }
    return { options: o };
}

// The POST /api/clipping body. Returns { input: { video_url, options } } or { error }.
export function validateClippingInput(body) {
    if (!body || typeof body !== 'object' || Array.isArray(body)) return { error: 'Expected a JSON object' };
    if (!given(body.video_url)) return { error: 'video_url is required' };
    const videoUrl = normalizeVideoUrl(body.video_url);
    if (!videoUrl) return { error: 'video_url must be an http(s) URL' };
    const { options, error } = normalizeClippingOptions(body.options ?? {});
    if (error) return { error };
    return { input: { video_url: videoUrl, options } };
}

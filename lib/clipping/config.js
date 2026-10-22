// Server-side limits and paths for the Clipping pipeline. Every value can be
// overridden with an env var (see .env.example).

import path from 'node:path';

const num = (name, fallback) => {
    const v = Number(process.env[name]);
    return Number.isFinite(v) && v > 0 ? v : fallback;
};

export function clippingConfig() {
    return {
        // Longest source we accept (seconds) and biggest download (bytes).
        maxSourceSeconds: num('CLIPPING_MAX_SECONDS', 2 * 60 * 60),
        maxSourceBytes: num('CLIPPING_MAX_BYTES', 4 * 1024 * 1024 * 1024),
        // Jobs that run at the same time; the rest wait in a FIFO queue.
        concurrency: Math.max(1, Math.floor(num('CLIPPING_CONCURRENCY', 1))),
        // Job JSON lives in DATA_DIR/clipping (DATA_DIR defaults to ./data, gitignored).
        dataDir: path.join(/* turbopackIgnore: true */ path.resolve(/* turbopackIgnore: true */ process.env.DATA_DIR || './data'), 'clipping'),
        // Caption font (family name, resolved by fontconfig/libass) and an
        // optional directory of font files handed to the ass filter.
        captionFont: process.env.CLIPPING_CAPTION_FONT || 'Montserrat',
        fontsDir: process.env.CLIPPING_FONTS_DIR || '',
        x264Preset: process.env.CLIPPING_X264_PRESET || 'veryfast',
        // 'off' skips the Claude vision framing call (center crop instead).
        vision: (process.env.CLIPPING_VISION || 'on').toLowerCase() !== 'off',
    };
}

// Which server keys are missing (the routes answer 503 naming them).
export function missingKeys(env = process.env) {
    return ['FAL_KEY', 'ANTHROPIC_API_KEY'].filter((k) => !env[k]);
}

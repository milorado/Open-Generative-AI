// Password gate for the whole studio (see middleware.js). Everything here uses
// Web Crypto and no Node built-ins so it runs in the Edge middleware runtime,
// the Node route handlers and node:test alike.
//
// A session is the cookie `studio_session` = `v1.<expiry>.<sig>`, where expiry
// is a unix time in seconds and sig = base64url(HMAC-SHA256(STUDIO_PASSWORD,
// "v1.<expiry>")). Nothing is stored server-side: sessions end at expiry, and
// changing STUDIO_PASSWORD invalidates every outstanding cookie.

export const SESSION_COOKIE = 'studio_session';
export const SESSION_MAX_AGE = 30 * 24 * 60 * 60; // seconds

const encoder = new TextEncoder();

function base64url(buffer) {
    let binary = '';
    for (const byte of new Uint8Array(buffer)) binary += String.fromCharCode(byte);
    return btoa(binary).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
}

async function sign(secret, message) {
    const key = await crypto.subtle.importKey('raw', encoder.encode(secret), { name: 'HMAC', hash: 'SHA-256' }, false, ['sign']);
    return base64url(await crypto.subtle.sign('HMAC', key, encoder.encode(message)));
}

// Constant-time string comparison: both sides are hashed to a fixed length
// first, so neither the content nor the length of `a` leaks through timing.
export async function safeEqual(a, b) {
    if (typeof a !== 'string' || typeof b !== 'string') return false;
    const [ha, hb] = await Promise.all([
        crypto.subtle.digest('SHA-256', encoder.encode(a)),
        crypto.subtle.digest('SHA-256', encoder.encode(b)),
    ]);
    const va = new Uint8Array(ha);
    const vb = new Uint8Array(hb);
    let diff = 0;
    for (let i = 0; i < va.length; i++) diff |= va[i] ^ vb[i];
    return diff === 0;
}

export async function createSessionToken(password, now = Date.now()) {
    const expiry = Math.floor(now / 1000) + SESSION_MAX_AGE;
    const payload = `v1.${expiry}`;
    return `${payload}.${await sign(password, payload)}`;
}

export async function verifySessionToken(token, password, now = Date.now()) {
    if (!password || typeof token !== 'string') return false;
    const parts = token.split('.');
    if (parts.length !== 3 || parts[0] !== 'v1' || !/^\d{1,12}$/.test(parts[1])) return false;
    if (Number(parts[1]) * 1000 <= now) return false;
    return safeEqual(parts[2], await sign(password, `v1.${parts[1]}`));
}

// 'on'           STUDIO_PASSWORD is set: every non-public request needs a session.
// 'off'          development without a password: no gate.
// 'unconfigured' production without a password: fail closed until one is set.
export function gateMode(password, nodeEnv) {
    if (password) return 'on';
    return nodeEnv === 'production' ? 'unconfigured' : 'off';
}

const PUBLIC_FILE = /\.(?:png|jpe?g|gif|svg|ico|webp|avif|woff2?|ttf|otf|css|js|map|txt|xml|webmanifest)$/i;

// Paths reachable without a session: the login page and its API, Next
// internals, and static files from public/ (never anything under /api).
export function isPublicPath(pathname) {
    if (pathname === '/login' || pathname.startsWith('/login/')) return true;
    if (pathname === '/api/login' || pathname === '/api/logout') return true;
    if (pathname.startsWith('/_next/') || pathname.startsWith('/__nextjs')) return true;
    if (pathname.startsWith('/api/')) return false;
    return PUBLIC_FILE.test(pathname);
}

// Where to send the browser after login. Only same-site relative paths are
// allowed ("/studio?x=1"); anything that could leave the site ("//evil.com",
// "/\\evil.com", "https://...", "javascript:...") falls back to "/".
export function sanitizeNextPath(next, fallback = '/') {
    if (typeof next !== 'string' || next.length === 0 || next.length > 2048) return fallback;
    if (!next.startsWith('/') || next.startsWith('//') || next.includes('\\')) return fallback;
    // eslint-disable-next-line no-control-regex
    if (/[\u0000-\u001f\u007f]/.test(next)) return fallback;
    let url;
    try {
        url = new URL(next, 'http://studio.invalid');
    } catch {
        return fallback;
    }
    if (url.origin !== 'http://studio.invalid') return fallback;
    // Only pages: never bounce back into the login flow or onto a JSON API.
    if (url.pathname === '/login' || url.pathname.startsWith('/login/') || url.pathname === '/api' || url.pathname.startsWith('/api/')) return fallback;
    return `${url.pathname}${url.search}${url.hash}`;
}

export function sessionCookieOptions(maxAge = SESSION_MAX_AGE) {
    return {
        httpOnly: true,
        sameSite: 'lax',
        secure: process.env.NODE_ENV === 'production',
        path: '/',
        maxAge,
    };
}

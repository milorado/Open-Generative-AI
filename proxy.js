import { NextResponse } from 'next/server';
import { SESSION_COOKIE, gateMode, isPublicPath, verifySessionToken } from '@/lib/session';
import { FAL_UPLOAD_HOSTS } from '@/lib/upload';

// connect-src: our own /api routes, plus fal's CDN, which the studios fetch
// finished files from for download and which uploads are PUT to directly from
// the browser (signed URLs from /api/api/v1/upload_url, see lib/upload.js).
// blob: is for the 3D viewer: three's GLTFLoader fetches a GLB's embedded
// textures from blob: URLs it made itself; without it models render untextured.
const CONNECT_SRC = ["'self'", 'blob:', ...FAL_UPLOAD_HOSTS.map((host) => `https://${host}`)].join(' ');

function addSecurityHeaders(response) {
    // Prevent MIME type sniffing (CWE-693)
    response.headers.set('X-Content-Type-Options', 'nosniff');
    // Prevent clickjacking (CWE-1021)
    response.headers.set('X-Frame-Options', 'DENY');
    // Enable XSS filter in legacy browsers
    response.headers.set('X-XSS-Protection', '1; mode=block');
    // Referrer policy
    response.headers.set('Referrer-Policy', 'strict-origin-when-cross-origin');
    // Content Security Policy - restricts script sources to prevent XSS (CWE-79).
    response.headers.set(
        'Content-Security-Policy',
        `default-src 'self'; script-src 'self' 'unsafe-eval' 'unsafe-inline'; style-src 'self' 'unsafe-inline'; img-src 'self' data: blob: https:; media-src 'self' data: blob: https:; connect-src ${CONNECT_SRC}; font-src 'self' data:;`
    );
    return response;
}

// Routes that proxied MuAPI's hosted services (workflows, agents, design agent,
// apps, its upload endpoints) and the pages built on them. They have been
// removed; these paths keep answering with a JSON 404 until they run on our own
// backend.
const MUAPI_ONLY_PREFIXES = [
    '/api/workflow',
    '/api/app',
    '/api/agents',
    '/api/v1',
    '/api/upload-binary',
    '/agents',
    '/workflow',
    '/assistant',
];

// API routes that answer without a session: the liveness probe used by the
// Docker HEALTHCHECK and deploy/deploy.sh. It returns only { ok, version } and
// never touches fal, so it spends nothing.
const PUBLIC_API_PATHS = new Set(['/api/health']);

// Password gate (lib/session.js): with STUDIO_PASSWORD set, everything but the
// login flow and static files needs a valid session cookie; in production
// without a password every API call is refused so nobody can spend our fal
// credits. Returns a response to send instead, or null to let the request on.
async function checkGate(request) {
    const { pathname, search } = request.nextUrl;
    const password = process.env.STUDIO_PASSWORD;
    const mode = gateMode(password, process.env.NODE_ENV);
    if (mode === 'off' || isPublicPath(pathname) || PUBLIC_API_PATHS.has(pathname)) return null;

    const isApi = pathname === '/api' || pathname.startsWith('/api/');
    if (mode === 'unconfigured') {
        if (isApi) return NextResponse.json({ error: 'Set STUDIO_PASSWORD before deploying' }, { status: 503 });
    } else if (await verifySessionToken(request.cookies.get(SESSION_COOKIE)?.value, password)) {
        return null;
    } else if (isApi) {
        return NextResponse.json({ error: 'Not signed in' }, { status: 401 });
    }

    const login = request.nextUrl.clone();
    login.pathname = '/login';
    login.search = '';
    login.searchParams.set('next', `${pathname}${search}`);
    return NextResponse.redirect(login);
}

export async function proxy(request) {
    const { pathname } = request.nextUrl;

    const isMuApiOnly = MUAPI_ONLY_PREFIXES.some((prefix) => pathname === prefix || pathname.startsWith(`${prefix}/`));
    if (isMuApiOnly) {
        return addSecurityHeaders(NextResponse.json({ error: 'Not found' }, { status: 404 }));
    }

    const gate = await checkGate(request);
    if (gate) return addSecurityHeaders(gate);

    // Add security headers to all responses
    return addSecurityHeaders(NextResponse.next());
}

// Match all paths for security headers. Exclude Next.js internal paths.
export const config = {
    matcher: [
        '/api/:path*',
        '/((?!_next/static|_next/image|favicon.ico|__nextjs_original-stack-frame).*)',
    ],
};

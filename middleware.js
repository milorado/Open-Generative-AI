import { NextResponse } from 'next/server';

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
    // Generation goes through our own /api routes; connect-src also allows fal's
    // media CDN because the studios fetch finished files from there for download.
    response.headers.set(
        'Content-Security-Policy',
        "default-src 'self'; script-src 'self' 'unsafe-eval' 'unsafe-inline'; style-src 'self' 'unsafe-inline'; img-src 'self' data: blob: https:; media-src 'self' data: blob: https:; connect-src 'self' https://fal.media https://*.fal.media; font-src 'self' data:;"
    );
    return response;
}

// Routes that proxied MuAPI's hosted services (workflows, agents, design agent,
// apps, its upload endpoints) and the pages built on them. They stay in the tree
// for reference but are switched off until they run on our own backend.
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

export function middleware(request) {
    const { pathname } = request.nextUrl;

    const isMuApiOnly = MUAPI_ONLY_PREFIXES.some((prefix) => pathname === prefix || pathname.startsWith(`${prefix}/`));
    if (isMuApiOnly) {
        return addSecurityHeaders(NextResponse.json({ error: 'Not found' }, { status: 404 }));
    }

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

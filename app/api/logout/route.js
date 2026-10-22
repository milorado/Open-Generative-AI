import { NextResponse } from 'next/server';
import { SESSION_COOKIE, sessionCookieOptions } from '@/lib/session';

// POST /api/logout clears the studio_session cookie. POST only, so link
// prefetching can't sign anyone out. Form posts land back on the login page.
export async function POST(request) {
    const wantsJson = (request.headers.get('accept') || '').includes('application/json')
        || (request.headers.get('content-type') || '').includes('application/json');
    const response = wantsJson
        ? NextResponse.json({ ok: true })
        : new NextResponse(null, { status: 303, headers: { Location: '/login' } });
    response.cookies.set(SESSION_COOKIE, '', sessionCookieOptions(0));
    return response;
}

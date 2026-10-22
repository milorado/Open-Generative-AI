import { NextResponse } from 'next/server';
import { SESSION_COOKIE, createSessionToken, gateMode, safeEqual, sanitizeNextPath, sessionCookieOptions } from '@/lib/session';

// POST /api/login with the password (form post from app/login, or JSON
// { password, next }). On success sets the studio_session cookie and sends the
// browser on to `next`, which is limited to same-site paths.

// Relative Location so the redirect is right behind any proxy; 303 turns the
// form POST into a GET.
function redirectTo(location) {
    return new NextResponse(null, { status: 303, headers: { Location: location } });
}

export async function POST(request) {
    const wantsJson = (request.headers.get('content-type') || '').includes('application/json');
    let password;
    let nextRaw;
    try {
        if (wantsJson) {
            ({ password, next: nextRaw } = await request.json());
        } else {
            const form = await request.formData();
            password = form.get('password');
            nextRaw = form.get('next');
        }
    } catch {
        return NextResponse.json({ error: 'Invalid login request' }, { status: 400 });
    }
    const next = sanitizeNextPath(nextRaw);
    const expected = process.env.STUDIO_PASSWORD;

    const mode = gateMode(expected, process.env.NODE_ENV);
    if (mode === 'unconfigured') {
        return wantsJson
            ? NextResponse.json({ error: 'Set STUDIO_PASSWORD before deploying' }, { status: 503 })
            : redirectTo('/login');
    }
    if (mode === 'off') {
        return wantsJson ? NextResponse.json({ ok: true, next }) : redirectTo(next);
    }

    if (!(await safeEqual(typeof password === 'string' ? password : '', expected))) {
        // Slow down guessing; there is no per-IP rate limit.
        await new Promise((resolve) => setTimeout(resolve, 750));
        return wantsJson
            ? NextResponse.json({ error: 'Wrong password' }, { status: 401 })
            : redirectTo(`/login?error=1&next=${encodeURIComponent(next)}`);
    }

    const response = wantsJson ? NextResponse.json({ ok: true, next }) : redirectTo(next);
    response.cookies.set(SESSION_COOKIE, await createSessionToken(expected), sessionCookieOptions());
    return response;
}

import { NextResponse } from 'next/server';
import {
    ANTHROPIC_URL,
    DirectorError,
    buildDirectorRequest,
    parseDirectorResponse,
    validateDirectorInput,
} from '@/lib/director/prompts';

// Prompt director: rewrites a prompt for its target model with Claude, using
// guidance distilled from our production skills (lib/director/guidance.js).
//   GET                              -> { available }  (is a key configured?)
//   POST { prompt, model, preset_id? } -> { prompt }   (the rewritten prompt only)
// The Anthropic key stays on the server (ANTHROPIC_API_KEY).

export const runtime = 'nodejs';
export const maxDuration = 120;

const TIMEOUT_MS = 110_000;

export async function GET() {
    return NextResponse.json({ available: Boolean(process.env.ANTHROPIC_API_KEY) });
}

export async function POST(request) {
    let body;
    try {
        body = await request.json();
    } catch {
        return NextResponse.json({ error: 'Expected a JSON body' }, { status: 400 });
    }

    const input = validateDirectorInput(body);
    if (input.error) return NextResponse.json({ error: input.error }, { status: 400 });

    const apiKey = process.env.ANTHROPIC_API_KEY;
    if (!apiKey) {
        return NextResponse.json({ error: 'ANTHROPIC_API_KEY is not configured on the server' }, { status: 503 });
    }

    const { headers, body: payload } = buildDirectorRequest(input);
    let response;
    try {
        response = await fetch(ANTHROPIC_URL, {
            method: 'POST',
            headers: { ...headers, 'x-api-key': apiKey },
            body: JSON.stringify(payload),
            signal: AbortSignal.timeout(TIMEOUT_MS),
        });
    } catch (error) {
        const timedOut = error?.name === 'TimeoutError';
        return NextResponse.json({ error: timedOut ? 'The director timed out' : 'Could not reach the director' }, { status: timedOut ? 504 : 502 });
    }

    const data = await response.json().catch(() => null);
    if (!response.ok) {
        const message = data?.error?.message || `Director request failed (${response.status})`;
        // Busy/rate-limited is worth retrying; anything else (including a
        // rejected key) is the server's problem, not the caller's. 503 is kept
        // for "no key configured", which the studio uses to hide the button.
        const status = response.status === 429 || response.status === 529 ? 429 : 502;
        return NextResponse.json({ error: message }, { status });
    }

    try {
        return NextResponse.json({ prompt: parseDirectorResponse(data) });
    } catch (error) {
        if (error instanceof DirectorError) return NextResponse.json({ error: error.message }, { status: error.status });
        throw error;
    }
}

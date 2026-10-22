import { NextResponse } from 'next/server';
import { AnthropicError, sendMessages } from '@/lib/anthropic';
import {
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
    try {
        const data = await sendMessages({ apiKey, headers, body: payload, timeoutMs: TIMEOUT_MS, label: 'director' });
        return NextResponse.json({ prompt: parseDirectorResponse(data) });
    } catch (error) {
        if (error instanceof AnthropicError || error instanceof DirectorError) {
            return NextResponse.json({ error: error.message }, { status: error.status });
        }
        throw error;
    }
}

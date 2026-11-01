import { NextResponse } from 'next/server';
import { AnthropicError } from '@/lib/anthropic';
import { meteredMessages } from '@/lib/spend/metered';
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
// The Anthropic key stays on the server (ANTHROPIC_API_KEY). Each call is priced
// and cap-checked in the spend ledger (402 when it would cross the daily cap).

export const runtime = 'nodejs';
export const maxDuration = 120;

const TIMEOUT_MS = 110_000;
// Medium effort: some thinking plus the rewritten prompt.
const OUTPUT_TOKENS = 3_000;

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
        const data = await meteredMessages({ feature: 'director', outputTokens: OUTPUT_TOKENS, apiKey, headers, body: payload, timeoutMs: TIMEOUT_MS, label: 'director' });
        return NextResponse.json({ prompt: parseDirectorResponse(data) });
    } catch (error) {
        if (error instanceof AnthropicError || error instanceof DirectorError) {
            return NextResponse.json({ ...error.body, error: error.message }, { status: error.status });
        }
        throw error;
    }
}

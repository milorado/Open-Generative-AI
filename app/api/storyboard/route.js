import { NextResponse } from 'next/server';
import { AnthropicError, sendMessages } from '@/lib/anthropic';
import {
    StoryboardError,
    buildRepairRequest,
    buildStoryboardRequest,
    parseStoryboardReply,
    validateStoryboardInput,
} from '@/lib/storyboard/planner';

// Storyboard planner: Claude breaks a plot or a scenario-writer branch map into
// storyboard panels (shot, camera, pose notes) for the Storyboard studio.
//   GET  -> { available }  (is a key configured?)
//   POST { source, characters?, aspect_ratio?, panels_per_node?, max_panels? }
//        -> { storyboard }  (see packages/studio/src/storyboard/schema.js)
// An invalid plan gets one repair round with the errors; still invalid -> 422.
// The Anthropic key stays on the server (ANTHROPIC_API_KEY).

export const runtime = 'nodejs';
// A full board can take minutes at high effort, and a repair round doubles it.
export const maxDuration = 600;

const CALL_TIMEOUT_MS = 285_000;
const DEADLINE_MS = 590_000;

export async function GET() {
    return NextResponse.json({ available: Boolean(process.env.ANTHROPIC_API_KEY) });
}

export async function POST(request) {
    const started = Date.now();
    let body;
    try {
        body = await request.json();
    } catch {
        return NextResponse.json({ error: 'Expected a JSON body' }, { status: 400 });
    }

    const plan = validateStoryboardInput(body);
    if (plan.error) return NextResponse.json({ error: plan.error }, { status: 400 });

    const apiKey = process.env.ANTHROPIC_API_KEY;
    if (!apiKey) {
        return NextResponse.json({ error: 'ANTHROPIC_API_KEY is not configured on the server' }, { status: 503 });
    }

    const call = async ({ headers, body: payload }) => {
        const timeoutMs = Math.min(CALL_TIMEOUT_MS, DEADLINE_MS - (Date.now() - started));
        if (timeoutMs < 10_000) throw new AnthropicError('The storyboard planner timed out', 504);
        const data = await sendMessages({ apiKey, headers, body: payload, timeoutMs, label: 'storyboard planner' });
        return parseStoryboardReply(data, plan);
    };

    try {
        let reply = await call(buildStoryboardRequest(plan));
        if (reply.errors.length) reply = await call(buildRepairRequest(plan, reply.text, reply.errors));
        if (reply.errors.length) {
            return NextResponse.json({ error: 'The storyboard did not pass validation', errors: reply.errors }, { status: 422 });
        }
        return NextResponse.json({ storyboard: reply.storyboard });
    } catch (error) {
        if (error instanceof AnthropicError || error instanceof StoryboardError) {
            return NextResponse.json({ error: error.message }, { status: error.status });
        }
        throw error;
    }
}

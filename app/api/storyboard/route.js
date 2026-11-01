import { NextResponse } from 'next/server';
import { AnthropicError } from '@/lib/anthropic';
import {
    StoryboardError,
    buildRepairRequest,
    buildStoryboardRequest,
    estimateStoryboardPlan,
    parseStoryboardReply,
    storyboardOutputTokens,
    validateStoryboardInput,
} from '@/lib/storyboard/planner';
import { getLibrary } from '@/lib/library';
import { previewSpend } from '@/lib/spend/ledger';
import { meteredMessages } from '@/lib/spend/metered';
import { usageCost } from '@/lib/spend/claude';

// Storyboard planner: Claude breaks a plot or a scenario-writer branch map into
// storyboard panels (shot, camera, pose notes) for the Storyboard studio.
//   GET  -> { available }  (is a key configured?)
//   POST { source, characters?, aspect_ratio?, panels_per_node?, max_panels? }
//        -> { storyboard, cost: { usd } }  (see packages/studio/src/storyboard/schema.js)
//   POST { ...the same, estimate: true }
//        -> { estimate: { usd, max_usd, basis }, spend: { allowed, error?, spentToday, cap, maxRequest } }
//        nothing is sent to Claude: the price shown before planning.
// An invalid plan gets one repair round with the errors; still invalid -> 422.
// Each Claude call is priced and cap-checked in the spend ledger (402 when it
// would cross the daily cap) and settled at what the reply's usage cost.
// The Anthropic key stays on the server (ANTHROPIC_API_KEY).

export const runtime = 'nodejs';
// A full board can take minutes at high effort, and a repair round doubles it.
export const maxDuration = 600;

const CALL_TIMEOUT_MS = 285_000;
const DEADLINE_MS = 590_000;

export async function GET() {
    return NextResponse.json({ available: Boolean(process.env.ANTHROPIC_API_KEY) });
}

function estimateResponse(plan) {
    const estimate = estimateStoryboardPlan(plan);
    let spend;
    try {
        spend = previewSpend(getLibrary(), { usd: estimate.usd, basis: estimate.basis }, 'Storyboard planning');
    } catch (error) {
        spend = { allowed: false, error: `Spend ledger unavailable (${error.message})` };
    }
    const { allowed, code, error, spentToday, cap, maxRequest } = spend;
    return NextResponse.json({ estimate, spend: { allowed, code, error, spentToday, cap, maxRequest } });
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
    if (body.estimate === true) return estimateResponse(plan);

    const apiKey = process.env.ANTHROPIC_API_KEY;
    if (!apiKey) {
        return NextResponse.json({ error: 'ANTHROPIC_API_KEY is not configured on the server' }, { status: 503 });
    }

    let spentUsd = 0;
    const call = async ({ headers, body: payload }) => {
        const timeoutMs = Math.min(CALL_TIMEOUT_MS, DEADLINE_MS - (Date.now() - started));
        if (timeoutMs < 10_000) throw new AnthropicError('The storyboard planner timed out', 504);
        const data = await meteredMessages({
            feature: 'storyboard',
            outputTokens: storyboardOutputTokens(plan.max_panels),
            apiKey,
            headers,
            body: payload,
            timeoutMs,
            label: 'storyboard planner',
        });
        if (data?.usage) spentUsd += usageCost(data.usage, data.model).usd;
        return parseStoryboardReply(data, plan);
    };
    const cost = () => ({ usd: Math.round(spentUsd * 10000) / 10000 });

    try {
        let reply = await call(buildStoryboardRequest(plan));
        if (reply.errors.length) reply = await call(buildRepairRequest(plan, reply.text, reply.errors));
        if (reply.errors.length) {
            return NextResponse.json({ error: 'The storyboard did not pass validation', errors: reply.errors, cost: cost() }, { status: 422 });
        }
        return NextResponse.json({ storyboard: reply.storyboard, cost: cost() });
    } catch (error) {
        if (error instanceof AnthropicError || error instanceof StoryboardError) {
            return NextResponse.json({ ...error.body, error: error.message, cost: cost() }, { status: error.status });
        }
        throw error;
    }
}

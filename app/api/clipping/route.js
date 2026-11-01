import { NextResponse } from 'next/server';
import { validateClippingInput } from 'studio/src/clipping/options.js';
import { getClippingStore, missingKeys, planClippingJob } from '@/lib/clipping/service';
import { SourceError } from '@/lib/clipping/source';
import { checkJob } from '@/lib/library';

// Clipping studio: long video -> vertical shorts (lib/clipping/pipeline.js).
//   GET               -> { available, missing, jobs }        (recent jobs, newest first)
//   POST { video_url, options, plan: true }
//                     -> { plan }   probe + cost estimate; nothing is billed
//   POST { video_url, options, max_usd? }
//                     -> 202 { job, plan }  queued; poll GET /api/clipping/{id}
//        409 { error, plan } when the estimate is above max_usd (the price the user confirmed)
//        402 { error, plan, ... } when the estimate would cross today's spend cap
//        (each paid call is also reserved on its own as the job runs)
// options: { clips 1-10, min_seconds, max_seconds, aspect 9:16|1:1|4:5,
//            captions, caption_style bold|karaoke|minimal, language, instructions }
// 400 on bad input, 503 when FAL_KEY / ANTHROPIC_API_KEY is missing.

export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';

function missingResponse(missing) {
    return NextResponse.json(
        { error: `${missing.join(' and ')} ${missing.length > 1 ? 'are' : 'is'} not configured on the server`, missing },
        { status: 503 },
    );
}

export async function GET() {
    const missing = missingKeys();
    const store = getClippingStore();
    await store.init();
    return NextResponse.json({ available: missing.length === 0, missing, jobs: store.list({ limit: 30 }) });
}

export async function POST(request) {
    let body;
    try {
        body = await request.json();
    } catch {
        return NextResponse.json({ error: 'Expected a JSON body' }, { status: 400 });
    }
    const { input, error } = validateClippingInput(body);
    if (error) return NextResponse.json({ error }, { status: 400 });
    if (body.plan !== undefined && typeof body.plan !== 'boolean') return NextResponse.json({ error: 'plan must be true or false' }, { status: 400 });
    if (body.max_usd !== undefined && (typeof body.max_usd !== 'number' || !(body.max_usd >= 0))) {
        return NextResponse.json({ error: 'max_usd must be a non-negative number' }, { status: 400 });
    }

    const missing = missingKeys();
    if (missing.length) return missingResponse(missing);

    let plan;
    try {
        plan = await planClippingJob(input);
    } catch (err) {
        if (err instanceof SourceError) return NextResponse.json({ error: err.message }, { status: err.status });
        throw err;
    }
    if (body.plan) return NextResponse.json({ plan });

    if (body.max_usd !== undefined && plan.cost.usd > body.max_usd + 1e-6) {
        return NextResponse.json({ error: `The estimate is now $${plan.cost.usd}, above the confirmed $${body.max_usd}`, plan }, { status: 409 });
    }
    const spend = checkJob({ endpoint: 'clipping', modelName: 'Clipping job', estimate: { usd: plan.cost.usd, basis: 'clipping plan' } });
    if (!spend.ok) return NextResponse.json({ ...spend.body, plan }, { status: spend.status });
    const job = await getClippingStore().create(input, plan);
    return NextResponse.json({ job, plan }, { status: 202 });
}

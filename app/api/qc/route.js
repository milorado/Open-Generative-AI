import { NextResponse } from 'next/server';
import { brandList } from '@/lib/qc/brands';
import { QC_COLUMNS } from '@/lib/qc/gate';
import { LIMITS, QcInputError, createSlot, validateQcInput } from '@/lib/qc/input';
import { reviewEffort, runQc } from '@/lib/qc/run';

// QC gate for one clip (the in-app port of the qc-gate skill).
//   GET  -> { review, effort, brands, columns, limits }
//   POST { url, prompt?, brand?, loop?, transcript?, disclosure?, allow_silent?, id? }
//        -> { id, brand, lint, review, decision, columns }
// lint always runs (ffmpeg, no keys). review needs ANTHROPIC_API_KEY; without
// it review is { skipped: true, reason } and the decision is never promote.
// URLs must be https; outside production http://localhost is also accepted
// for testing with a locally served clip (lib/qc/input.js).
// One QC runs at a time per server; a few more wait, the rest get 429.

export const runtime = 'nodejs';
export const maxDuration = 300;

const slot = createSlot({ concurrency: 1, maxWaiting: 4 });

export async function GET() {
    return NextResponse.json({
        review: Boolean(process.env.ANTHROPIC_API_KEY),
        effort: reviewEffort(),
        brands: brandList(),
        columns: QC_COLUMNS,
        limits: { max_mb: Math.round(LIMITS.maxBytes / 1048576), max_seconds: LIMITS.maxSeconds },
    });
}

export async function POST(request) {
    let body;
    try {
        body = await request.json();
    } catch {
        return NextResponse.json({ error: 'Expected a JSON body' }, { status: 400 });
    }
    const input = validateQcInput(body);
    if (input.error) return NextResponse.json({ error: input.error }, { status: 400 });

    const acquiring = slot.acquire();
    if (!acquiring) {
        return NextResponse.json({ error: 'QC is busy; try again shortly' }, { status: 429, headers: { 'retry-after': '20' } });
    }
    const release = await acquiring;
    try {
        const result = await runQc(input, { apiKey: process.env.ANTHROPIC_API_KEY });
        return NextResponse.json(result);
    } catch (error) {
        if (error instanceof QcInputError) return NextResponse.json({ error: error.message }, { status: error.status });
        if (/ffmpeg is not installed|ffprobe is not installed/.test(error?.message || '')) {
            return NextResponse.json({ error: 'ffmpeg is not installed on the server' }, { status: 503 });
        }
        console.error('QC failed', error);
        return NextResponse.json({ error: 'QC failed' }, { status: 500 });
    } finally {
        release();
    }
}

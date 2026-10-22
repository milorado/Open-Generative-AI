import { NextResponse } from 'next/server';
import { openLibraryOr503 } from '@/lib/library/http';
import { readSpendConfig } from '@/lib/spend/policy';
import { capsForApi, previewSpend } from '@/lib/spend/ledger';
import { estimateFalRequest } from '@/lib/spend/estimate';
import { getGatewayModel } from '@/lib/falGateway';

// GET  /api/spend   committed spend (gateway estimates; failed jobs count 0)
//   -> { caps: { dailyUsd, maxRequestUsd, unknownPrice, dayBoundary },
//        today: { day, usd, jobs, unpriced, failed, remainingUsd, byModel[] },
//        window: { days: 30, since, usd, jobs, unpriced, failed, byModel[], byDay[] } }
// POST /api/spend   { endpoint, params } -> what the gateway would decide for
//   that request right now: { allowed, code?, error?, estimate, spentToday, cap, maxRequest }
//   Nothing is recorded. fal endpoints only, for now.

export const dynamic = 'force-dynamic';

export async function GET() {
    const { library, response } = openLibraryOr503();
    if (response) return response;
    const config = readSpendConfig();
    const summary = library.spendSummary({ days: 30 });
    const remaining = Number.isFinite(config.dailyCapUsd) ? Math.max(0, Math.round((config.dailyCapUsd - summary.today.usd) * 10000) / 10000) : null;
    return NextResponse.json({
        caps: capsForApi(config),
        today: { ...summary.today, remainingUsd: remaining },
        window: summary.window,
    });
}

export async function POST(request) {
    const body = await request.json().catch(() => null);
    const endpoint = typeof body?.endpoint === 'string' ? body.endpoint : '';
    const model = getGatewayModel(endpoint);
    if (!model) return NextResponse.json({ error: `Unknown model endpoint: ${endpoint.slice(0, 100)}` }, { status: 404 });
    const { library, response } = openLibraryOr503();
    if (response) return response;
    const params = body.params && typeof body.params === 'object' && !Array.isArray(body.params) ? body.params : {};
    const estimate = estimateFalRequest(endpoint, params);
    return NextResponse.json(previewSpend(library, estimate, model.name));
}

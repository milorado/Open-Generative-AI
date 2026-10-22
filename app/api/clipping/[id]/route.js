import { NextResponse } from 'next/server';
import { getClippingStore } from '@/lib/clipping/service';
import { JOB_ID, TERMINAL } from '@/lib/clipping/jobs';

// One Clipping job.
//   GET    -> { job }   status, stages, warnings, result.clips (as they finish), cost
//   DELETE -> { job }   cancels a queued or running job; 409 when it already finished

export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';

async function find(params) {
    const { id } = await params;
    if (!JOB_ID.test(id || '')) return { response: NextResponse.json({ error: 'Not a job id' }, { status: 400 }) };
    const store = getClippingStore();
    await store.init();
    const job = store.get(id);
    if (!job) return { response: NextResponse.json({ error: 'No such job' }, { status: 404 }) };
    return { store, job };
}

export async function GET(_request, { params }) {
    const { response, job } = await find(params);
    return response || NextResponse.json({ job });
}

export async function DELETE(_request, { params }) {
    const { response, store, job } = await find(params);
    if (response) return response;
    if (TERMINAL.has(job.status)) return NextResponse.json({ error: `The job is already ${job.status}`, job }, { status: 409 });
    return NextResponse.json({ job: store.cancel(job.id) });
}

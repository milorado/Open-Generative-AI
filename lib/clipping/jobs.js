// Clipping job state: pure transitions (tested) and a small store that keeps
// jobs in memory, persists each as JSON under DATA_DIR/clipping/<id>.json and
// runs them through a FIFO queue, `concurrency` at a time (default 1).

import { randomUUID } from 'node:crypto';
import { mkdir, readdir, readFile, rename, writeFile } from 'node:fs/promises';
import path from 'node:path';

export const STATUSES = ['queued', 'running', 'done', 'failed', 'canceled'];
export const TERMINAL = new Set(['done', 'failed', 'canceled']);
const ALLOWED = {
    queued: ['running', 'canceled', 'failed'],
    running: ['done', 'failed', 'canceled'],
    done: [],
    failed: [],
    canceled: [],
};

export const STAGES = [
    { id: 'download', label: 'Download' },
    { id: 'audio', label: 'Extract audio' },
    { id: 'transcribe', label: 'Transcribe' },
    { id: 'highlights', label: 'Pick highlights' },
    { id: 'framing', label: 'Frame the crop' },
    { id: 'render', label: 'Render & upload' },
];
const STAGE_IDS = STAGES.map((s) => s.id);

export const JOB_ID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;

export class JobStateError extends Error {}

const stamp = (now) => new Date(now()).toISOString();

export function createJobRecord({ input, plan = null }, { now = Date.now, id = randomUUID() } = {}) {
    const t = stamp(now);
    return {
        id,
        status: 'queued',
        stage: null,
        stages: STAGES.map((s) => ({ ...s, state: 'pending', detail: '' })),
        createdAt: t,
        updatedAt: t,
        startedAt: null,
        finishedAt: null,
        input,
        plan,
        warnings: [],
        error: null,
        result: { source: null, language: null, clips: [] },
        cost: { estimate: plan?.cost ?? null, actual: null },
    };
}

export function transition(job, to, patch = {}, { now = Date.now } = {}) {
    if (!STATUSES.includes(to)) throw new JobStateError(`unknown status ${to}`);
    if (!ALLOWED[job.status].includes(to)) throw new JobStateError(`cannot go from ${job.status} to ${to}`);
    const t = stamp(now);
    const next = { ...job, ...patch, status: to, updatedAt: t };
    if (to === 'running') next.startedAt = t;
    if (TERMINAL.has(to)) {
        next.finishedAt = t;
        next.stage = null;
        // A stage that was in progress ends with the job.
        next.stages = job.stages.map((s) => (s.state === 'active' ? { ...s, state: to === 'done' ? 'done' : to } : s));
    }
    return next;
}

function withStage(job, id, fn, now) {
    if (!STAGE_IDS.includes(id)) throw new JobStateError(`unknown stage ${id}`);
    if (job.status !== 'running') throw new JobStateError(`stage ${id} changed while job is ${job.status}`);
    return { ...job, updatedAt: stamp(now), stages: job.stages.map((s) => (s.id === id ? fn(s) : s)) };
}

export function startStage(job, id, detail = '', { now = Date.now } = {}) {
    const next = withStage(job, id, (s) => ({ ...s, state: 'active', detail }), now);
    return { ...next, stage: id };
}

export function stageDetail(job, id, detail, { now = Date.now } = {}) {
    return withStage(job, id, (s) => ({ ...s, detail }), now);
}

export function finishStage(job, id, { state = 'done', detail } = {}, { now = Date.now } = {}) {
    if (!['done', 'skipped'].includes(state)) throw new JobStateError(`bad stage state ${state}`);
    const next = withStage(job, id, (s) => ({ ...s, state, detail: detail ?? s.detail }), now);
    return { ...next, stage: next.stage === id ? null : next.stage };
}

// Share of the work done, 0-1 (each stage counts equally; render counts by clip).
export function jobProgress(job) {
    if (job.status === 'done') return 1;
    let done = 0;
    for (const s of job.stages) {
        if (s.state === 'done' || s.state === 'skipped') done += 1;
        else if (s.state === 'active' && s.id === 'render') {
            const total = job.result?.planned || 0;
            done += total ? (job.result.clips.length / total) * 0.95 : 0;
        } else if (s.state === 'active') done += 0.3;
    }
    return Math.min(0.99, done / job.stages.length);
}

// What the API returns for a job.
export function publicJob(job, { queuePosition = null } = {}) {
    return { ...job, progress: jobProgress(job), queuePosition };
}

// ── Store ───────────────────────────────────────────────────────────────────

export class ClippingJobStore {
    /**
     * @param {{ dir: string, concurrency?: number, runner: (job, ctx) => Promise<object>, now?: () => number }} opts
     * runner(job, { signal, update, warn }) returns the final result; it calls
     * update(fn) with pure transitions (startStage, ...) to report progress.
     */
    constructor({ dir, concurrency = 1, runner, now = Date.now }) {
        this.dir = dir;
        this.concurrency = concurrency;
        this.runner = runner;
        this.now = now;
        this.jobs = new Map();
        this.queue = [];
        this.running = new Map(); // id -> AbortController
        this.writes = new Map(); // id -> promise chain
        this.ready = null;
    }

    init() {
        if (!this.ready) this.ready = this.load();
        return this.ready;
    }

    async load() {
        await mkdir(this.dir, { recursive: true });
        let names = [];
        try {
            names = await readdir(this.dir);
        } catch {
            names = [];
        }
        for (const name of names) {
            if (!name.endsWith('.json') || !JOB_ID.test(name.slice(0, -5))) continue;
            try {
                let job = JSON.parse(await readFile(path.join(this.dir, name), 'utf8'));
                if (!job?.id || this.jobs.has(job.id)) continue;
                if (!TERMINAL.has(job.status)) {
                    // The process that ran it is gone; fail it rather than re-run (and re-bill) it.
                    job = transition(job, 'failed', { error: 'Interrupted by a server restart. Retry the job.' }, { now: this.now });
                    this.persist(job);
                }
                this.jobs.set(job.id, job);
            } catch {
                // A half-written or foreign file: skip it.
            }
        }
    }

    persist(job) {
        const file = path.join(this.dir, `${job.id}.json`);
        const prev = this.writes.get(job.id) || Promise.resolve();
        const next = prev.then(async () => {
            const tmp = `${file}.${process.pid}.tmp`;
            await writeFile(tmp, JSON.stringify(job, null, 1));
            await rename(tmp, file);
        }).catch((error) => console.error('[clipping] could not save job', job.id, error.message));
        this.writes.set(job.id, next);
        return next;
    }

    // Waits for every pending write (tests, shutdown).
    async flush() {
        await Promise.all([...this.writes.values()]);
    }

    set(job) {
        this.jobs.set(job.id, job);
        this.persist(job);
        return job;
    }

    async create(input, plan = null) {
        await this.init();
        const job = this.set(createJobRecord({ input, plan }, { now: this.now }));
        this.queue.push(job.id);
        this.pump();
        return this.get(job.id);
    }

    get(id) {
        const job = this.jobs.get(id);
        if (!job) return null;
        const pos = this.queue.indexOf(id);
        return publicJob(job, { queuePosition: pos >= 0 ? pos + 1 : null });
    }

    list({ limit = 50 } = {}) {
        return [...this.jobs.values()]
            .sort((a, b) => (a.createdAt < b.createdAt ? 1 : -1))
            .slice(0, limit)
            .map((j) => this.get(j.id));
    }

    // Returns the job, or null when unknown. Terminal jobs are left as they are.
    cancel(id) {
        const job = this.jobs.get(id);
        if (!job) return null;
        if (job.status === 'queued') {
            this.queue = this.queue.filter((q) => q !== id);
            this.set(transition(job, 'canceled', { error: 'Canceled' }, { now: this.now }));
        } else if (job.status === 'running') {
            this.running.get(id)?.abort(new Error('Canceled'));
        }
        return this.get(id);
    }

    pump() {
        while (this.running.size < this.concurrency && this.queue.length) {
            const id = this.queue.shift();
            const job = this.jobs.get(id);
            if (!job || job.status !== 'queued') continue;
            const controller = new AbortController();
            this.running.set(id, controller);
            this.set(transition(job, 'running', {}, { now: this.now }));
            this.execute(id, controller).finally(() => {
                this.running.delete(id);
                this.pump();
            });
        }
    }

    async execute(id, controller) {
        const signal = controller.signal;
        const update = (fn) => {
            const cur = this.jobs.get(id);
            if (!cur || cur.status !== 'running') return cur;
            return this.set(fn(cur));
        };
        const warn = (message) => update((j) => (j.warnings.includes(message) ? j : { ...j, warnings: [...j.warnings, message] }));
        try {
            const result = await this.runner(this.jobs.get(id), { signal, update, warn });
            if (signal.aborted) throw signal.reason;
            const cur = this.jobs.get(id);
            this.set(transition(cur, 'done', { result: result?.result ?? cur.result, cost: result?.cost ?? cur.cost }, { now: this.now }));
        } catch (error) {
            const cur = this.jobs.get(id);
            if (!cur || TERMINAL.has(cur.status)) return;
            if (signal.aborted) this.set(transition(cur, 'canceled', { error: 'Canceled' }, { now: this.now }));
            else {
                console.error('[clipping] job failed', id, error);
                this.set(transition(cur, 'failed', { error: error?.message || String(error) }, { now: this.now }));
            }
        }
    }
}

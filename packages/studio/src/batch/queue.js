// Batch run queue with an injectable runner, so it works the same with
// runPreset in the studio and with fake promises in tests.
//
//   const q = createBatchQueue({ run, concurrency: 2, onEvent });
//   q.add([{ id, payload }]); q.start();
//
// run(payload, { id, onRequestId }) → Promise<{ url, ... }>
// Item status: queued → running → done | failed; queued → cancelled.
// pause() and cancel() never touch in-flight runs: they finish and record
// their result, but no new run starts until resume() / start() / retry().

export const STATUSES = ['queued', 'running', 'done', 'failed', 'cancelled'];

const errorText = (err) => String(err?.message || err || 'Run failed').slice(0, 500);

export function createBatchQueue({ run, concurrency = 2, onEvent, now = () => new Date().toISOString() } = {}) {
    if (typeof run !== 'function') throw new Error('createBatchQueue needs a run function');
    const items = new Map(); // id → item, in insertion order
    let limit = clampConcurrency(concurrency);
    let started = false;
    let paused = false;
    let cancelled = false;
    let active = 0;
    let idleWaiters = [];

    const snapshot = (item) => {
        const { payload, ...rest } = item;
        return { ...rest };
    };
    const emit = (type, item) => {
        if (!onEvent) return;
        try {
            onEvent({ type, item: item ? snapshot(item) : undefined, state: getState() });
        } catch (err) {
            // A UI listener error must not wedge the queue.
            console.warn('batch queue listener failed', err);
        }
    };

    function getState() {
        let queued = 0;
        let running = 0;
        const counts = Object.fromEntries(STATUSES.map((s) => [s, 0]));
        for (const item of items.values()) {
            counts[item.status] = (counts[item.status] || 0) + 1;
            if (item.status === 'queued') queued++;
            if (item.status === 'running') running++;
        }
        return {
            started,
            paused,
            cancelled,
            concurrency: limit,
            counts,
            busy: running > 0 || (started && !paused && !cancelled && queued > 0),
            items: [...items.values()].map(snapshot),
        };
    }

    const isIdle = () => active === 0 && (paused || cancelled || !started || ![...items.values()].some((i) => i.status === 'queued'));

    function settleIdle() {
        if (!isIdle()) return;
        const waiters = idleWaiters;
        idleWaiters = [];
        waiters.forEach((resolve) => resolve(getState()));
        emit('idle');
    }

    function pump() {
        if (!started || paused || cancelled) return settleIdle();
        for (const item of items.values()) {
            if (active >= limit) break;
            if (item.status === 'queued') launch(item);
        }
        settleIdle();
    }

    function launch(item) {
        active++;
        item.status = 'running';
        item.attempts += 1;
        item.startedAt = now();
        item.finishedAt = null;
        item.error = null;
        item.url = null;
        item.requestId = null;
        item.result = null;
        const attempt = item.attempts;
        emit('item', item);

        const onRequestId = (requestId) => {
            if (item.attempts !== attempt || item.status !== 'running') return;
            item.requestId = requestId;
            emit('item', item);
        };

        let promise;
        try {
            promise = Promise.resolve(run(item.payload, { id: item.id, onRequestId }));
        } catch (err) {
            promise = Promise.reject(err);
        }
        promise.then(
            (result) => {
                if (!result?.url) throw new Error('No output URL returned');
                item.status = 'done';
                item.url = result.url;
                item.result = result;
                if (!item.requestId && (result.request_id || result.id)) item.requestId = result.request_id || result.id;
            },
        ).catch((err) => {
            item.status = 'failed';
            item.error = errorText(err);
        }).finally(() => {
            item.finishedAt = now();
            active--;
            emit('item', item);
            pump();
        });
    }

    // items: [{ id, payload, status?, ... }]. A new id is appended; an existing
    // id that isn't running is replaced (fresh payload, back to queued unless a
    // status is given, e.g. restored 'done' rows).
    function add(list) {
        for (const entry of list) {
            if (!entry?.id) throw new Error('Queue items need an id');
            const existing = items.get(entry.id);
            if (existing?.status === 'running') continue;
            const status = STATUSES.includes(entry.status) && entry.status !== 'running' ? entry.status : 'queued';
            const item = {
                id: entry.id,
                payload: entry.payload,
                status,
                attempts: entry.attempts ?? existing?.attempts ?? 0,
                error: status === 'queued' ? null : entry.error ?? null,
                url: entry.url ?? null,
                requestId: entry.requestId ?? null,
                startedAt: status === 'queued' ? null : entry.startedAt ?? null,
                finishedAt: status === 'queued' ? null : entry.finishedAt ?? null,
                result: entry.result ?? null,
            };
            items.set(entry.id, item);
            emit('item', item);
        }
        pump();
    }

    function start() {
        started = true;
        paused = false;
        cancelled = false;
        emit('state');
        pump();
    }

    function pause() {
        if (paused) return;
        paused = true;
        emit('state');
        settleIdle();
    }

    function resume() {
        if (!paused) return;
        paused = false;
        emit('state');
        pump();
    }

    // Cancels everything still queued; in-flight runs finish normally.
    function cancel() {
        cancelled = true;
        for (const item of items.values()) {
            if (item.status !== 'queued') continue;
            item.status = 'cancelled';
            item.finishedAt = now();
            emit('item', item);
        }
        emit('state');
        settleIdle();
    }

    // Re-queues failed rows (optionally cancelled ones too, or only `ids`) and
    // runs them — unless paused, in which case they wait for resume().
    function retry({ ids, includeCancelled = false } = {}) {
        const wanted = ids ? new Set(ids) : null;
        let count = 0;
        for (const item of items.values()) {
            if (wanted && !wanted.has(item.id)) continue;
            const eligible = item.status === 'failed' || (includeCancelled && item.status === 'cancelled');
            if (!eligible) continue;
            item.status = 'queued';
            item.error = null;
            item.startedAt = null;
            item.finishedAt = null;
            item.url = null;
            item.requestId = null;
            count++;
            emit('item', item);
        }
        if (count) {
            started = true;
            cancelled = false;
            emit('state');
        }
        pump();
        return count;
    }

    function setConcurrency(n) {
        limit = clampConcurrency(n);
        emit('state');
        pump();
    }

    // Drops items that aren't running.
    function remove(ids) {
        for (const id of ids) if (items.get(id)?.status !== 'running') items.delete(id);
        emit('state');
        settleIdle();
    }

    // Resolves once nothing is running and nothing more will start on its own.
    function whenIdle() {
        if (isIdle()) return Promise.resolve(getState());
        return new Promise((resolve) => idleWaiters.push(resolve));
    }

    return {
        add,
        start,
        pause,
        resume,
        cancel,
        retry,
        retryFailed: (opts) => retry(opts),
        setConcurrency,
        remove,
        getState,
        whenIdle,
        get: (id) => (items.has(id) ? snapshot(items.get(id)) : null),
        payloadOf: (id) => items.get(id)?.payload,
    };
}

export function clampConcurrency(n, max = Infinity) {
    const v = Math.floor(Number(n));
    return Math.min(max, Math.max(1, Number.isFinite(v) ? v : 1));
}

// After a reload nothing is in flight any more: rows that were running become
// failed ("interrupted") so they are neither lost nor silently resubmitted;
// rows still waiting in the queue go back to not-started (nothing was spent).
export function reviveStatuses(statuses = {}, now = () => new Date().toISOString()) {
    const out = {};
    for (const [id, s] of Object.entries(statuses)) {
        if (!s || s.status === 'queued') continue;
        if (s.status === 'running') {
            out[id] = {
                ...s,
                status: 'failed',
                error: `interrupted${s.requestId ? ` (request ${s.requestId} may still finish on the gateway)` : ''}`,
                finishedAt: s.finishedAt || now(),
            };
        } else {
            out[id] = s;
        }
    }
    return out;
}

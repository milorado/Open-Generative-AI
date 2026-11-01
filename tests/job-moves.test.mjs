// Jobs a backend accepted and then failed: which failures may move to the next
// backend (never one that may have been billed) and how polls follow the move.
// No network: backends and submits are fakes, the Library lives in a temp dir.

import { test, after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import { candidatesAfterFailure } from '../lib/backendFallback.js';
import { createJobMover } from '../lib/jobMoves.js';
import { isUnbilledFailure } from '../lib/replicate/models.js';
import { Library } from '../lib/library/db.js';

const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'job-moves-test-'));
after(() => fs.rmSync(tmpRoot, { recursive: true, force: true }));
let dirCount = 0;
const freshLibrary = () => new Library(path.join(tmpRoot, `d${++dirCount}`));

// The error Replicate returned for every LTX-2.5 fast prediction from 2026-10-26.
const LTX_RETIRED = 'Replicate: Prediction failed: Async prediction failed: ValueError: Failed to generate video: {"type":"error","error":{"type":"gone_error","message":"V1 video generation was retired on October 26, 2026. Use V2 instead: https://docs.ltx.io/migrate-v1-to-v2"}}';

const backend = (name, extra = {}) => ({ name, configured: () => true, ...extra });
const replicate = backend('replicate', { unbilledFailure: isUnbilledFailure });
const fal = backend('fal');

test('Replicate failures count as unbilled only when the model refused to run', () => {
    assert.equal(isUnbilledFailure(LTX_RETIRED), true);
    assert.equal(isUnbilledFailure(new Error('Replicate: this model has been removed')), true);
    assert.equal(isUnbilledFailure('Replicate: model not found'), true);
    // Ran (or may have run) and failed: billed or unknown, so never re-run.
    assert.equal(isUnbilledFailure('Replicate: CUDA out of memory'), false);
    assert.equal(isUnbilledFailure('Replicate: prediction canceled'), false);
    assert.equal(isUnbilledFailure('Replicate: The input or output was flagged as sensitive'), false);
    assert.equal(isUnbilledFailure('Replicate finished without an output'), false);
    assert.equal(isUnbilledFailure(undefined), false);
});

test('candidatesAfterFailure: only an unbilled failure, never from a pinned request, to configured backends', () => {
    const offline = backend('tripo', { configured: () => false });
    assert.deepEqual(candidatesAfterFailure([replicate, offline, fal], replicate, LTX_RETIRED).map((b) => b.name), ['fal']);
    assert.deepEqual(candidatesAfterFailure([replicate, fal], replicate, 'CUDA out of memory'), [], 'may have been billed');
    assert.deepEqual(candidatesAfterFailure([fal], fal, LTX_RETIRED), [], 'no unbilledFailure() → surfaced');
    assert.deepEqual(candidatesAfterFailure([replicate], replicate, LTX_RETIRED), [], 'nothing after it');
    const pinned = backend('byteplus', { unbilledFailure: () => true, pins: () => true });
    assert.deepEqual(candidatesAfterFailure([pinned, fal], pinned, 'gone', { payload: {} }), [], 'pinned inputs only run there');
    assert.deepEqual(candidatesAfterFailure([replicate, fal], backend('other'), LTX_RETIRED), [], 'not a candidate');
});

// A fake submitTo: records calls, answers like the gateway's submitTo.
function fakeSubmit(answers = {}) {
    const calls = [];
    const submit = async (b, endpoint, payload, media) => {
        calls.push({ backend: b.name, endpoint, payload, media });
        await new Promise((resolve) => setTimeout(resolve, 5)); // let racing polls overlap
        const answer = answers[b.name];
        if (answer) return answer;
        const request_id = `${b.name}-req-${calls.length}`;
        return { ok: true, response: { json: async () => ({ request_id }) }, accepted: { request_id, backend: b.name } };
    };
    return { submit, calls };
}

const entry = { endpoint: 'ltx-2.5-fast', payload: { prompt: 'a red kit' }, media: {}, candidates: [replicate, fal] };

test('a retired-model failure moves once to fal, even when two polls race, and polls follow it', async () => {
    const lib = freshLibrary();
    lib.insertJob({ backend: 'replicate', endpoint: 'ltx-2.5-fast', status: 'running', requestId: 'rp_1', estimate: { usd: 0.18, basis: 't' }, committedUsd: 0.18, priced: true });
    const { submit, calls } = fakeSubmit();
    const logs = [];
    const mover = createJobMover({ submit, library: () => lib, log: (m) => logs.push(m), keepMs: 60_000 });
    mover.remember('rp_1', entry);

    const failed = { status: 'failed', error: LTX_RETIRED };
    const [a, b] = await Promise.all([mover.afterFailure(replicate, 'rp_1', failed), mover.afterFailure(replicate, 'rp_1', failed)]);
    assert.equal(calls.length, 1, 'resubmitted exactly once');
    assert.deepEqual(calls[0], { backend: 'fal', endpoint: 'ltx-2.5-fast', payload: { prompt: 'a red kit' }, media: {} });
    assert.equal(a, b);
    assert.equal(a.request_id, 'fal-req-1');
    assert.equal(a.backend, 'fal');
    assert.equal(a.from, 'replicate');
    assert.match(a.reason, /retired/);
    assert.equal(mover.movedTo('rp_1').request_id, 'fal-req-1');
    assert.equal(logs.length, 1, 'the move is logged, not silent');

    // Persisted: a restarted server (new mover, empty memory) still follows it.
    assert.equal(lib.movedTo('rp_1'), 'fal-req-1');
    const restarted = createJobMover({ submit, library: () => lib });
    assert.deepEqual(restarted.movedTo('rp_1'), { request_id: 'fal-req-1' });
    assert.equal(restarted.movedTo('rp_other'), null);
    lib.close();
});

test('a failure that may have been billed is never re-run', async () => {
    const { submit, calls } = fakeSubmit();
    const mover = createJobMover({ submit, keepMs: 60_000 });
    mover.remember('rp_2', entry);
    assert.equal(await mover.afterFailure(replicate, 'rp_2', { status: 'failed', error: 'Replicate: CUDA out of memory' }), null);
    assert.equal(calls.length, 0);
    assert.equal(mover.movedTo('rp_2'), null);
});

test('without the payload (restart, or never remembered) the failure is answered as it is', async () => {
    const { submit, calls } = fakeSubmit();
    const mover = createJobMover({ submit, keepMs: 60_000 });
    assert.equal(await mover.afterFailure(replicate, 'rp_unknown', { status: 'failed', error: LTX_RETIRED }), null);
    assert.equal(calls.length, 0);
});

test('when the next backend refuses the move (spend cap), the failure says why and nothing is recorded', async () => {
    const capped = { ok: true, response: { json: async () => ({ error: 'Daily spend cap reached: $10 of $10 used today (UTC)' }) } };
    const { submit, calls } = fakeSubmit({ fal: capped });
    const mover = createJobMover({ submit, keepMs: 60_000 });
    mover.remember('rp_3', entry);
    const move = await mover.afterFailure(replicate, 'rp_3', { status: 'failed', error: LTX_RETIRED });
    assert.equal(calls.length, 1);
    assert.deepEqual(move, { backend: 'fal', error: 'Daily spend cap reached: $10 of $10 used today (UTC)' });
    assert.equal(mover.movedTo('rp_3'), null);
});

test('Library: markFailed refunds by default and can keep a possibly billed amount', () => {
    const lib = freshLibrary();
    const day = '2026-11-01';
    const now = Date.UTC(2026, 10, 1, 12);
    const a = lib.insertJob({ backend: 'anthropic', endpoint: 'claude:director', estimate: { usd: 0.05, basis: 't' }, committedUsd: 0.05, priced: true, now });
    const b = lib.insertJob({ backend: 'anthropic', endpoint: 'claude:director', estimate: { usd: 0.07, basis: 't' }, committedUsd: 0.07, priced: true, now });
    assert.equal(Math.round(lib.committedOn(day) * 100) / 100, 0.12);
    assert.equal(lib.markFailed(a, 'HTTP 500 before any reply', now), true);
    assert.equal(lib.markFailed(b, 'the stream broke off', now, { refund: false }), true);
    assert.equal(lib.getJob(b).status, 'failed');
    assert.equal(lib.committedOn(day), 0.07, 'only the possibly billed call still counts');
    lib.close();
});

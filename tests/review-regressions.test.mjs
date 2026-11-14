// Inputs: mocked providers, synthetic URLs/bytes and temporary SQLite databases.
// Invariants: uncertain acceptance never refunds/falls back; archives drain fully;
// private addresses never reach the downloader. No keys, paid calls or real media.
// Outputs: assertions; temp files removed. Timeout/fixture failures fail the test.
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { Library } from '../lib/library/db.js';
import { beginJob } from '../lib/library/index.js';
import { settleSubmissionError, uncertainSubmission } from '../lib/submission.js';
import { submitWithFallback } from '../lib/backendFallback.js';
import { createReplicateClient } from '../lib/replicate/client.js';
import { createIdempotencyCache } from '../lib/idempotency.js';
import { assertPublicUrl, isPrivateAddress, downloadSource } from '../lib/clipping/source.js';
import { copyOutput, registerMediaHosts, scheduleCopies } from '../lib/library/copy.js';
import { REPLICATE_COPY_HOSTS } from '../lib/replicate/models.js';
import { recordToolResult } from '../lib/media/record.js';

const config = { dailyCapUsd: 10, maxRequestUsd: 10, unknownPrice: 'block' };
function fixture(t) {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'studio-regression-'));
    const library = new Library(dir);
    t.after(() => { library.close(); fs.rmSync(dir, { recursive: true, force: true }); });
    return library;
}

test('response lost after acceptance keeps spend/key and never invokes fallback', async (t) => {
    const library = fixture(t);
    let accepted = 0;
    let fallback = 0;
    const client = createReplicateClient({ token: 'fixture', fetchImpl: async () => {
        accepted++;
        throw new TypeError('response lost after acceptance');
    } });
    const primary = { name: 'replicate', fallbackOnError: true, configured: () => true };
    const other = { name: 'fal', configured: () => true };
    const job = beginJob({ backend: 'replicate', endpoint: 'fixture', estimate: { usd: 2 }, submissionKey: 'fixture:lost-response' }, { library, config });
    const response = await submitWithFallback([primary, other], async (backend) => {
        if (backend === other) { fallback++; return { ok: true, response: 'duplicate' }; }
        try { await client.createPrediction('fixture/model', {}); }
        catch (error) {
            const rejected = settleSubmissionError(library, job.jobId, error);
            return { ok: !rejected, error, response: uncertainSubmission(job.jobId) };
        }
    });
    assert.equal(accepted, 1);
    assert.equal(fallback, 0);
    assert.equal(response.code, 'submission_uncertain');
    assert.equal(library.getJob(job.jobId).committed_usd, 2);
    // Reopening the actual database models restart independently of the cache.
    const reopened = new Library(library.dir);
    try { assert.equal(reopened.jobBySubmissionKey('fixture:lost-response').id, job.jobId); }
    finally { reopened.close(); }
    const duplicate = beginJob({ backend: 'replicate', endpoint: 'fixture', estimate: { usd: 2 }, submissionKey: 'fixture:lost-response' }, { library, config });
    assert.equal(duplicate.ok, false, 'unique key blocks a racing second reservation');
});

test('explicit 429 refusal releases spend and key; 5xx remains uncertain', async (t) => {
    const library = fixture(t);
    for (const [status, rejected] of [[429, true], [503, false], [408, false]]) {
        const client = createReplicateClient({ token: 'fixture', fetchImpl: async () => new Response(JSON.stringify({ detail: 'fixture' }), { status }) });
        const job = beginJob({ backend: 'replicate', endpoint: 'fixture', estimate: { usd: 1 }, submissionKey: `fixture:${status}` }, { library, config });
        await assert.rejects(client.createPrediction('fixture/model', {}), (error) => {
            assert.equal(settleSubmissionError(library, job.jobId, error), rejected);
            return true;
        });
        assert.equal(library.getJob(job.jobId).committed_usd, rejected ? 0 : 1);
        assert.equal(Boolean(library.jobBySubmissionKey(`fixture:${status}`)), !rejected);
    }
});

test('uncertain response is replayed by cache instead of retried', async () => {
    const cache = createIdempotencyCache();
    let calls = 0;
    const run = () => { calls++; return { status: 409, body: uncertainSubmission('fixture') }; };
    await cache.run('fixture-key', run);
    assert.equal((await cache.run('fixture-key', run)).replayed, true);
    assert.equal(calls, 1);
});

test('version 4 ledger migrates and retains existing spend', (t) => {
    const library = fixture(t);
    const job = library.insertJob({ backend: 'fal', endpoint: 'fixture', committedUsd: 2 });
    library.db.exec('DROP INDEX jobs_submission_key; ALTER TABLE jobs DROP COLUMN submission_key; PRAGMA user_version = 4;');
    const migrated = new Library(library.dir);
    try {
        assert.equal(migrated.getJob(job).committed_usd, 2);
        assert.equal(migrated.db.prepare('PRAGMA user_version').get().user_version, 5);
        assert.equal(migrated.jobBySubmissionKey('missing'), null);
    } finally { migrated.close(); }
});

test('canonical mapped private IPv6 is blocked before fetching, public mapped IPv4 allowed', async (t) => {
    const library = fixture(t);
    for (const address of ['::ffff:127.0.0.1', '::ffff:7f00:1', '0:0:0:0:0:ffff:7f00:1', '::ffff:a00:1', '::ffff:a9fe:a9fe']) {
        assert.equal(isPrivateAddress(address), true, address);
        await assert.rejects(assertPublicUrl(`https://[${address}]/fixture`), /private/);
    }
    let fetched = false;
    await assert.rejects(downloadSource('https://[::ffff:7f00:1]/fixture', library.dir, {
        maxBytes: 100, fetchImpl: () => { fetched = true; throw new Error('must not fetch'); },
    }), /private/);
    assert.equal(fetched, false);
    assert.equal(isPrivateAddress('::ffff:808:808'), false);
});

test('Replicate fal rehost gets a durable file and skipped copies can be retried', async (t) => {
    const library = fixture(t);
    registerMediaHosts('replicate', REPLICATE_COPY_HOSTS);
    const job = library.insertJob({ backend: 'replicate', endpoint: 'fixture', status: 'running' });
    const [id] = library.markCompleted(job, ['https://fal.media/fixture.png']);
    library.claimCopy(id); library.failCopy(id, 'old allowlist', 'skipped');
    assert.equal(library.retryCopy(id), true);
    const output = library.pendingCopies(1)[0];
    const result = await copyOutput(library, output, { fetchImpl: async () => new Response('fixture', { headers: { 'content-type': 'image/png' } }) });
    assert.equal(result.status, 'done');
    assert.equal(fs.readFileSync(path.join(library.mediaDir, result.localPath), 'utf8'), 'fixture');
});

test('single scheduling event drains multiple pages without more HTTP traffic', async (t) => {
    const library = fixture(t);
    for (let i = 0; i < 103; i++) {
        const job = library.insertJob({ backend: 'fal', endpoint: 'fixture', status: 'running' });
        library.markCompleted(job, [`https://fal.media/fixture-${i}.png`]);
    }
    let downloads = 0;
    scheduleCopies(library, { fetchImpl: async () => { downloads++; return new Response('fixture', { headers: { 'content-type': 'image/png' } }); } });
    const deadline = Date.now() + 5000;
    while (library.db.prepare("SELECT count(*) AS n FROM outputs WHERE copy_status != 'done'").get().n && Date.now() < deadline) {
        await new Promise((resolve) => setTimeout(resolve, 10));
    }
    assert.equal(downloads, 103);
    assert.equal(library.pendingCopies(200).length, 0);
});

test('stable Clipping output registration preserves captions and avoids duplicate items', async (t) => {
    const library = fixture(t);
    const args = { endpoint: 'tool-clipping', name: 'Clipping', requestId: 'tool_clipping_fixture_0', url: 'https://fal.media/fixture.mp4', params: { srt: '1\n00:00:00,000 --> 00:00:01,000\nHello' } };
    // Disable network copying: this test exercises registration; downloader tested above.
    library.pendingCopies = () => [];
    recordToolResult(args, { library });
    recordToolResult(args, { library });
    const items = library.listItems({}).items;
    assert.equal(items.length, 1);
    assert.equal(items[0].params.srt, args.params.srt);
    assert.equal(items[0].remoteUrl, args.url);
    await new Promise((resolve) => setTimeout(resolve, 10));
});

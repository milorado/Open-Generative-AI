// Asset library, spend caps, media path safety and the HyperFrames export.
// No network: downloads use a fake fetch, the database lives in a temp DATA_DIR.

import { test, after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';

import { Library, parseListQuery, normalizeTags } from '../lib/library/db.js';
import { beginJob, checkJob, jobAccepted, jobRejected, jobPolled } from '../lib/library/index.js';
import { resolveMediaPath, isMediaRelPath, mediaUrl, extensionFor, contentTypeFor, dataDir } from '../lib/library/paths.js';
import { parseRange } from '../lib/library/range.js';
import { sanitizeParams, promptOf } from '../lib/library/sanitize.js';
import { kindForEndpoint, kindForOutput } from '../lib/library/kinds.js';
import { copyOutput, hostMatches, allowedMediaUrl } from '../lib/library/copy.js';
import { decideSpend, readSpendConfig, formatUsd, utcDay } from '../lib/spend/policy.js';
import { reserveSpend, previewSpend } from '../lib/spend/ledger.js';
import { estimateFalRequest } from '../lib/spend/estimate.js';
import { buildCaptionGroups, parseTimedCaptions, plainTextCues, looksTimed, toSrt } from '../lib/hyperframes/captions.js';
import { buildProject, buildComposition, canvasFor, layoutFor, planComposition } from '../lib/hyperframes/composition.js';
import { crc32, crc32Js, zipToBuffer, prepareZip } from '../lib/hyperframes/zip.js';
import { exportOptions, buildBundle, slugify } from '../lib/hyperframes/bundle.js';

const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'library-test-'));
after(() => fs.rmSync(tmpRoot, { recursive: true, force: true }));
let dirCount = 0;
const freshLibrary = () => new Library(path.join(tmpRoot, `d${++dirCount}`));

const CONFIG = { dailyCapUsd: 1, maxRequestUsd: 0.6, unknownPrice: 'allow' };
const NOW = Date.UTC(2026, 9, 22, 12, 0, 0);

function submitted(lib, { endpoint = 'flux-schnell', usd = 0.1, prompt = 'a red fox', payload, requestId, kind = 'image', now = NOW } = {}) {
    const job = beginJob({ backend: 'fal', endpoint, modelName: endpoint.toUpperCase(), kind, payload: payload || { prompt, aspect_ratio: '1:1' }, estimate: { usd, basis: 'test' } }, { library: lib, config: CONFIG, now });
    assert.equal(job.ok, true, JSON.stringify(job));
    jobAccepted(job.jobId, requestId || `req-${job.jobId}`, { library: lib });
    return { ...job, requestId: requestId || `req-${job.jobId}` };
}

// ── Spend policy ─────────────────────────────────────────────────────────────

test('decideSpend allows within caps and commits the estimate', () => {
    const d = decideSpend({ usd: 0.5, basis: 'x' }, 0.4, CONFIG);
    assert.deepEqual(d, { ok: true, committedUsd: 0.5, priced: true });
});

test('decideSpend refuses past the daily cap with a readable message', () => {
    const d = decideSpend({ usd: 0.5, basis: 'x' }, 24.8, { dailyCapUsd: 25, maxRequestUsd: 10, unknownPrice: 'allow' });
    assert.equal(d.ok, false);
    assert.equal(d.code, 'daily_cap');
    assert.match(d.error, /^Daily spend cap reached: \$24\.80 of \$25 used/);
    assert.equal(d.body.spentToday, 24.8);
    assert.equal(d.body.cap, 25);
    assert.deepEqual(d.body.estimate, { usd: 0.5, basis: 'x' });
    assert.equal(d.body.error, d.error);
});

test('decideSpend: exactly reaching the cap is allowed, a cent over is not', () => {
    assert.equal(decideSpend({ usd: 0.6 }, 0.4, CONFIG).ok, true);
    assert.equal(decideSpend({ usd: 0.6 }, 0.41, CONFIG).ok, false);
});

test('decideSpend refuses a request above MAX_REQUEST_USD', () => {
    const d = decideSpend({ usd: 0.61 }, 0, CONFIG);
    assert.equal(d.code, 'request_max');
    assert.match(d.error, /\$0\.61.*per-request maximum of \$0\.60/);
});

test('unknown price: allowed (unpriced, $0) by default, refused when SPEND_UNKNOWN_PRICE=block', () => {
    assert.deepEqual(decideSpend({ usd: null, basis: 'unknown' }, 0.99, CONFIG), { ok: true, committedUsd: 0, priced: false });
    const blocked = decideSpend({ usd: null, basis: 'unknown', reason: 'needs opts.mediaSeconds' }, 0, { ...CONFIG, unknownPrice: 'block' }, 'Sync Lipsync');
    assert.equal(blocked.ok, false);
    assert.equal(blocked.code, 'unknown_price');
    assert.match(blocked.error, /Sync Lipsync.*needs opts\.mediaSeconds/);
    assert.equal(blocked.body.estimate.usd, null);
});

test('readSpendConfig: defaults, overrides, off, and junk', () => {
    assert.deepEqual(readSpendConfig({}), { dailyCapUsd: 25, maxRequestUsd: 10, unknownPrice: 'allow' });
    assert.deepEqual(readSpendConfig({ DAILY_SPEND_CAP_USD: '0.01', MAX_REQUEST_USD: '$2.5', SPEND_UNKNOWN_PRICE: 'BLOCK' }), { dailyCapUsd: 0.01, maxRequestUsd: 2.5, unknownPrice: 'block' });
    assert.equal(readSpendConfig({ DAILY_SPEND_CAP_USD: 'off' }).dailyCapUsd, Infinity);
    assert.deepEqual(readSpendConfig({ DAILY_SPEND_CAP_USD: '-3', MAX_REQUEST_USD: 'lots', SPEND_UNKNOWN_PRICE: 'maybe' }), { dailyCapUsd: 25, maxRequestUsd: 10, unknownPrice: 'allow' });
    assert.equal(decideSpend({ usd: 1e6 }, 1e9, { dailyCapUsd: Infinity, maxRequestUsd: Infinity, unknownPrice: 'allow' }).ok, true);
});

test('formatUsd', () => {
    assert.equal(formatUsd(25), '$25');
    assert.equal(formatUsd(24.8), '$24.80');
    assert.equal(formatUsd(0.5), '$0.50');
    assert.equal(formatUsd(0.0035), '$0.0035');
    assert.equal(formatUsd(0), '$0');
    assert.equal(formatUsd(Infinity), 'no limit');
});

test('estimateFalRequest prices the payload and ignores client media-length hints', () => {
    assert.equal(estimateFalRequest('flux-schnell', { prompt: 'x', aspect_ratio: '16:9' }).usd, 0.003);
    const honest = estimateFalRequest('sync-lipsync-v3', { video_url: 'https://v3.fal.media/a.mp4', audio_url: 'https://v3.fal.media/a.mp3' });
    const claimed = estimateFalRequest('sync-lipsync-v3', { video_url: 'https://v3.fal.media/a.mp4', audio_url: 'https://v3.fal.media/a.mp3', media_seconds: 1 });
    assert.deepEqual(claimed, honest, 'a client claiming 1 s must not lower the estimate');
    assert.equal(estimateFalRequest('no-such-model', {}).usd, null);
});

// ── Ledger (spend + library DB) ──────────────────────────────────────────────

test('reserveSpend counts committed spend per UTC day and refuses at the cap', () => {
    const lib = freshLibrary();
    const job = (usd, now = NOW) => reserveSpend(lib, { backend: 'fal', endpoint: 'flux-schnell', estimate: { usd, basis: 't' } }, { config: CONFIG, now });
    assert.equal(job(0.5).ok, true);
    assert.equal(job(0.4).ok, true);
    const refused = job(0.2);
    assert.equal(refused.ok, false);
    assert.equal(refused.code, 'daily_cap');
    assert.equal(refused.body.spentToday, 0.9);
    // A refusal records nothing.
    assert.equal(lib.committedOn(utcDay(NOW)), 0.9);
    // The next UTC day starts from zero.
    assert.equal(job(0.5, NOW + 86400000).ok, true);
    assert.equal(lib.committedOn(utcDay(NOW + 86400000)), 0.5);
    lib.close();
});

test('failed jobs refund their estimate (submit rejected, or failed on the backend)', () => {
    const lib = freshLibrary();
    const a = beginJob({ backend: 'fal', endpoint: 'flux-schnell', payload: { prompt: 'a' }, estimate: { usd: 0.5 } }, { library: lib, config: CONFIG, now: NOW });
    const b = submitted(lib, { usd: 0.4 });
    assert.equal(lib.committedOn(utcDay(NOW)), 0.9);
    jobRejected(a.jobId, 'fal said 422', { library: lib });
    assert.equal(lib.committedOn(utcDay(NOW)), 0.4);
    jobPolled({ backend: 'fal' }, b.requestId, { status: 'failed', error: 'NSFW' }, { library: lib, copy: false });
    assert.equal(lib.committedOn(utcDay(NOW)), 0);
    const failed = lib.jobByRequestId(b.requestId);
    assert.equal(failed.status, 'failed');
    assert.equal(failed.error, 'NSFW');
    assert.equal(failed.committed_usd, 0);
    assert.equal(failed.estimate_usd, 0.4, 'the estimate itself is kept for the record');
    // Refunds are idempotent and never touch completed jobs.
    assert.equal(lib.markFailed(failed.id, 'again'), false);
    lib.close();
});

test('unpriced jobs are allowed, recorded at $0 and flagged in the summary', () => {
    const lib = freshLibrary();
    const job = beginJob({ backend: 'fal', endpoint: 'sync-lipsync-v3', modelName: 'Sync', payload: {}, estimate: { usd: null, basis: 'unknown', reason: 'needs media' } }, { library: lib, config: CONFIG, now: NOW });
    assert.equal(job.ok, true);
    assert.equal(job.priced, false);
    const summary = lib.spendSummary({ now: NOW });
    assert.equal(summary.today.usd, 0);
    assert.equal(summary.today.unpriced, 1);
    assert.equal(summary.today.byModel[0].endpoint, 'sync-lipsync-v3');
    const blocked = beginJob({ backend: 'fal', endpoint: 'sync-lipsync-v3', payload: {}, estimate: { usd: null } }, { library: lib, config: { ...CONFIG, unknownPrice: 'block' }, now: NOW });
    assert.equal(blocked.ok, false);
    assert.equal(blocked.status, 402);
    lib.close();
});

test('checkJob gives the same 402 as beginJob but records nothing', () => {
    const lib = freshLibrary();
    submitted(lib, { usd: 0.9 - 0.45 });
    submitted(lib, { usd: 0.45 });
    const job = { backend: 'fal', endpoint: 'kling-v4', modelName: 'Kling 4', payload: {}, estimate: { usd: 0.5, basis: 'x' } };
    const checked = checkJob(job, { library: lib, config: CONFIG, now: NOW });
    const begun = beginJob(job, { library: lib, config: CONFIG, now: NOW });
    assert.equal(checked.status, 402);
    assert.deepEqual(checked, begun);
    assert.deepEqual(checkJob({ ...job, estimate: { usd: 0.05 } }, { library: lib, config: CONFIG, now: NOW }), { ok: true });
    assert.equal(lib.spendSummary({ now: NOW }).today.jobs, 2);
    lib.close();
});

test('previewSpend reports the decision without recording', () => {
    const lib = freshLibrary();
    submitted(lib, { usd: 0.45 });
    submitted(lib, { usd: 0.45 });
    const p = previewSpend(lib, { usd: 0.2, basis: 'x' }, 'FLUX', { config: CONFIG, now: NOW });
    assert.equal(p.allowed, false);
    assert.equal(p.code, 'daily_cap');
    assert.equal(lib.spendSummary({ now: NOW }).today.jobs, 2);
    lib.close();
});

test('beginJob stores the prompt and sanitized params', () => {
    const lib = freshLibrary();
    const { jobId } = submitted(lib, { payload: { prompt: 'neon city', api_key: 'sk-secret', images_list: ['https://v3.fal.media/x.png?token=abc'] } });
    const job = lib.getJob(jobId);
    assert.equal(job.prompt, 'neon city');
    assert.equal(job.status, 'running');
    const params = JSON.parse(job.params);
    assert.equal(params.api_key, undefined);
    assert.equal(params.images_list[0], 'https://v3.fal.media/x.png?token=REDACTED');
    lib.close();
});

// ── Library items ────────────────────────────────────────────────────────────

test('completion records outputs once, with kinds, and lists them newest first', () => {
    const lib = freshLibrary();
    const img = submitted(lib, { prompt: 'a red fox in snow', now: NOW });
    const vid = submitted(lib, { endpoint: 'kling-v4', kind: 'video', prompt: 'drone over 50% cliffs', usd: 0.3, now: NOW + 1000 });
    const r1 = jobPolled({ backend: 'fal' }, img.requestId, { status: 'completed', outputs: ['https://v3.fal.media/files/a.png', 'https://v3.fal.media/files/b.png'] }, { library: lib, copy: false });
    assert.equal(r1.outputIds.length, 2);
    // A second poll of the same finished job does not duplicate outputs.
    assert.deepEqual(jobPolled({ backend: 'fal' }, img.requestId, { status: 'completed', outputs: ['https://v3.fal.media/files/a.png'] }, { library: lib, copy: false }).outputIds, []);
    jobPolled({ backend: 'fal' }, vid.requestId, { status: 'completed', outputs: ['https://v3b.fal.media/files/c.mp4'] }, { library: lib, copy: false });
    // Still running / processing answers record nothing.
    assert.equal(jobPolled({ backend: 'fal' }, vid.requestId, { status: 'processing' }, { library: lib }), null);

    const all = lib.listItems(parseListQuery(new URLSearchParams()));
    assert.equal(all.total, 3);
    assert.equal(all.items[0].kind, 'video');
    assert.equal(all.items[0].url, 'https://v3b.fal.media/files/c.mp4', 'CDN URL until a local copy exists');
    assert.equal(all.items[0].localUrl, null);
    assert.equal(all.items[0].copyStatus, 'pending');
    assert.equal(all.items[1].prompt, 'a red fox in snow');
    assert.equal(all.items[1].estimateUsd, 0.1);

    assert.equal(lib.listItems(parseListQuery({ kind: 'image' })).total, 2);
    assert.equal(lib.listItems(parseListQuery({ model: 'kling-v4' })).total, 1);
    const byRequest = lib.listItems(parseListQuery({ requestId: img.requestId }));
    assert.equal(byRequest.total, 2, 'a job\'s own outputs, however old');
    assert.ok(byRequest.items.every((it) => it.requestId === img.requestId));
    assert.equal(lib.listItems(parseListQuery({ requestId: 'no-such-id' })).total, 0);
    assert.equal(lib.listItems(parseListQuery({ q: 'FOX' })).total, 2);
    assert.equal(lib.listItems(parseListQuery({ q: '50%' })).total, 1, 'LIKE wildcards are escaped');
    assert.equal(lib.listItems(parseListQuery({ q: '%' })).total, 1);
    const page = lib.listItems(parseListQuery({ limit: '2' }));
    assert.equal(page.items.length, 2);
    assert.equal(page.nextOffset, 2);
    assert.equal(lib.listItems(parseListQuery({ limit: '2', offset: '2' })).nextOffset, null);
    const day = utcDay(NOW);
    assert.equal(lib.listItems(parseListQuery({ from: day, to: day })).total, 3);
    assert.equal(lib.listItems(parseListQuery({ from: utcDay(NOW + 86400000) })).total, 0);
    lib.close();
});

test('favorites, tags and titles; facets', () => {
    const lib = freshLibrary();
    const job = submitted(lib);
    const { outputIds: [id] } = jobPolled({ backend: 'fal' }, job.requestId, { status: 'completed', outputs: ['https://v3.fal.media/f.png'] }, { library: lib, copy: false });
    const item = lib.updateItem(id, { favorite: true, tags: [' hero ', 'Hero', 'ad', '', 7], title: 'Cover\nshot' });
    assert.equal(item.favorite, true);
    assert.deepEqual(item.tags, ['hero', 'ad']);
    assert.equal(item.title, 'Cover shot');
    assert.equal(lib.listItems(parseListQuery({ favorite: '1' })).total, 1);
    assert.equal(lib.listItems(parseListQuery({ tag: 'HERO' })).total, 1);
    assert.equal(lib.listItems(parseListQuery({ tag: 'other' })).total, 0);
    assert.equal(lib.updateItem(id, { title: '' }).title, null);
    assert.equal(lib.updateItem(id, { notes: '  a woman in her forties,\nred wool coat\u0007  ' }).notes, 'a woman in her forties,\nred wool coat');
    assert.equal(lib.updateItem(id, { notes: '' }).notes, null);
    assert.equal(lib.updateItem('0123456789abcdef0123', { favorite: true }), null);
    assert.equal(lib.getItem('../etc/passwd'), null);
    const facets = lib.facets();
    assert.equal(facets.models[0].endpoint, 'flux-schnell');
    assert.deepEqual(facets.tags.map((t) => t.tag).sort(), ['ad', 'hero']);
    assert.deepEqual(normalizeTags(Array.from({ length: 30 }, (_, i) => `t${i}`)).length, 20);
    lib.close();
});

test('delete removes the row and the local file, keeps the ledger, never calls the CDN', async () => {
    const lib = freshLibrary();
    const job = submitted(lib, { usd: 0.25 });
    const { outputIds: [id] } = jobPolled({ backend: 'fal' }, job.requestId, { status: 'completed', outputs: ['https://v3.fal.media/files/z.png'] }, { library: lib, copy: false });
    const fetches = [];
    const fakeFetch = async (url) => {
        fetches.push(url);
        return new Response(Buffer.from('PNGDATA'), { headers: { 'content-type': 'image/png', 'content-length': '7' } });
    };
    const out = lib.pendingCopies()[0];
    assert.equal((await copyOutput(lib, out, { fetchImpl: fakeFetch })).status, 'done');
    const item = lib.getItem(id);
    const file = path.join(lib.mediaDir, item.localPath);
    assert.equal(fs.readFileSync(file, 'utf8'), 'PNGDATA');
    assert.match(item.localPath, /^\d{4}-\d{2}\/[a-f0-9]{20}\.png$/);
    assert.equal(item.url, `/api/media/${item.localPath}`);

    const result = lib.deleteItem(id);
    assert.deepEqual(result, { id, removedFiles: 1 });
    assert.equal(fs.existsSync(file), false);
    assert.equal(lib.getItem(id), null);
    assert.equal(lib.deleteItem(id), null);
    assert.equal(lib.committedOn(utcDay(NOW)), 0.25, 'deleting assets must not reset the cap');
    assert.equal(lib.getJob(job.jobId).hidden, 1);
    assert.equal(fetches.length, 1, 'only the copy download, nothing on delete');
    lib.close();
});

test('a billed amount from the backend replaces the estimate in the ledger', () => {
    const lib = freshLibrary();
    const job = submitted(lib, { usd: 0.5, kind: 'video', endpoint: 'seedance-2.5' });
    jobPolled({ backend: 'fal' }, job.requestId, { status: 'completed', outputs: ['https://v3.fal.media/v.mp4'], usage: { tokens: 21600, usd: 0.2311 } }, { library: lib, copy: false });
    const row = lib.getJob(job.jobId);
    assert.equal(row.actual_usd, 0.2311);
    assert.equal(row.usage_tokens, 21600);
    assert.equal(row.committed_usd, 0.2311);
    assert.equal(row.estimate_usd, 0.5);
    assert.equal(lib.listItems({ kind: 'video' }).items[0].actualUsd, 0.2311);
    // Without usage the estimate stays committed.
    const other = submitted(lib, { usd: 0.1 });
    jobPolled({ backend: 'fal' }, other.requestId, { status: 'completed', outputs: ['https://v3.fal.media/i.png'] }, { library: lib, copy: false });
    assert.equal(lib.getJob(other.jobId).committed_usd, 0.1);
    assert.equal(lib.getJob(other.jobId).actual_usd, null);
});

test('a version-1 library gains the usage columns when it reopens', () => {
    const dir = path.join(tmpRoot, `d${++dirCount}`);
    const lib = new Library(dir);
    lib.db.exec('ALTER TABLE jobs DROP COLUMN actual_usd; ALTER TABLE jobs DROP COLUMN usage_tokens; PRAGMA user_version = 1');
    lib.close();
    const reopened = new Library(dir);
    const columns = reopened.db.prepare('PRAGMA table_info(jobs)').all().map((c) => c.name);
    assert.ok(columns.includes('actual_usd') && columns.includes('usage_tokens'));
    assert.equal(reopened.db.prepare('PRAGMA user_version').get().user_version, 4);
    reopened.close();
});

test('a version-2 library gains output notes when it reopens', () => {
    const dir = path.join(tmpRoot, `d${++dirCount}`);
    const lib = new Library(dir);
    lib.db.exec('ALTER TABLE outputs DROP COLUMN notes; PRAGMA user_version = 2');
    lib.close();
    const reopened = new Library(dir);
    const columns = reopened.db.prepare('PRAGMA table_info(outputs)').all().map((c) => c.name);
    assert.ok(columns.includes('notes'));
    assert.equal(reopened.db.prepare('PRAGMA user_version').get().user_version, 4);
    reopened.close();
});

test('a version-3 library gains jobs.moved_to when it reopens', () => {
    const dir = path.join(tmpRoot, `d${++dirCount}`);
    const lib = new Library(dir);
    lib.db.exec('ALTER TABLE jobs DROP COLUMN moved_to; PRAGMA user_version = 3');
    lib.close();
    const reopened = new Library(dir);
    const columns = reopened.db.prepare('PRAGMA table_info(jobs)').all().map((c) => c.name);
    assert.ok(columns.includes('moved_to'));
    assert.equal(reopened.db.prepare('PRAGMA user_version').get().user_version, 4);
    reopened.close();
});

test('a poll for an id the library never saw is recorded unpriced', () => {
    const lib = freshLibrary();
    const r = jobPolled({ backend: 'fal', endpoint: 'flux-schnell', modelName: 'FLUX Schnell', kind: 'image' }, 'eyJold', { status: 'completed', outputs: ['https://v3.fal.media/o.png'] }, { library: lib, copy: false });
    assert.equal(r.outputIds.length, 1);
    const job = lib.jobByRequestId('eyJold');
    assert.equal(job.priced, 0);
    assert.equal(job.committed_usd, 0);
    assert.equal(lib.getItem(r.outputIds[0]).model, 'FLUX Schnell');
    lib.close();
});

test('interrupted copies go back to pending when the library reopens', () => {
    const dir = path.join(tmpRoot, 'reopen');
    let lib = new Library(dir);
    const job = submitted(lib);
    const { outputIds: [id] } = jobPolled({ backend: 'fal' }, job.requestId, { status: 'completed', outputs: ['https://v3.fal.media/r.png'] }, { library: lib, copy: false });
    assert.equal(lib.claimCopy(id), true);
    assert.equal(lib.claimCopy(id), false, 'a claimed copy cannot be claimed twice');
    lib.close();
    lib = new Library(dir);
    assert.equal(lib.getItem(id).copyStatus, 'pending');
    lib.close();
});

// ── Copying outputs ──────────────────────────────────────────────────────────

test('media host allowlist', () => {
    const fal = ['fal.media', '*.fal.media'];
    assert.equal(hostMatches('fal.media', fal), true);
    assert.equal(hostMatches('v3b.fal.media', fal), true);
    assert.equal(hostMatches('evilfal.media', fal), false);
    assert.equal(hostMatches('fal.media.evil.com', fal), false);
    assert.ok(allowedMediaUrl('https://v3.fal.media/files/x.mp4', fal));
    assert.equal(allowedMediaUrl('http://v3.fal.media/files/x.mp4', fal), null);
    assert.equal(allowedMediaUrl('https://user:pw@v3.fal.media/x', fal), null);
    assert.equal(allowedMediaUrl('https://v3.fal.media:8443/x', fal), null);
    assert.equal(allowedMediaUrl('https://storage.googleapis.com/x', fal), null);
});

async function copyWith(fakeFetch, url = 'https://v3.fal.media/files/v.mp4', env = {}) {
    const lib = freshLibrary();
    const job = submitted(lib, { endpoint: 'kling-v4', kind: 'video' });
    const { outputIds: [id] } = jobPolled({ backend: 'fal' }, job.requestId, { status: 'completed', outputs: [url] }, { library: lib, copy: false });
    const result = await copyOutput(lib, lib.pendingCopies()[0], { fetchImpl: fakeFetch, env });
    const item = lib.getItem(id);
    const leftovers = fs.readdirSync(lib.mediaDir, { recursive: true }).filter((f) => f.endsWith('.part'));
    lib.close();
    return { result, item, leftovers };
}

test('copy: streams the file, takes the extension from the content type, refines the kind', async () => {
    const body = Buffer.alloc(300_000, 7);
    const { result, item, leftovers } = await copyWith(async () => new Response(body, { headers: { 'content-type': 'video/mp4' } }), 'https://v3.fal.media/files/noext');
    assert.equal(result.status, 'done');
    assert.equal(item.bytes, 300_000);
    assert.equal(item.contentType, 'video/mp4');
    assert.match(item.localPath, /\.mp4$/);
    assert.deepEqual(leftovers, []);
});

test('copy: off-host URLs and redirects are skipped, never fetched off-host', async () => {
    const calls = [];
    const off = await copyWith(async (u) => { calls.push(u); return new Response('x'); }, 'https://example.com/v.mp4');
    assert.equal(off.result.status, 'skipped');
    assert.equal(off.item.copyStatus, 'skipped');
    assert.equal(calls.length, 0);

    const redirect = await copyWith(async (u) => {
        calls.push(u);
        return new Response(null, { status: 302, headers: { location: 'https://attacker.example/steal' } });
    });
    assert.equal(redirect.result.status, 'skipped');
    assert.match(redirect.item.copyError, /redirected off/);
    assert.deepEqual(calls, ['https://v3.fal.media/files/v.mp4']);

    // A redirect that stays on fal's hosts is followed.
    const hops = [];
    const ok = await copyWith(async (u) => {
        hops.push(u);
        return hops.length === 1
            ? new Response(null, { status: 307, headers: { location: 'https://v3b.fal.media/files/v.mp4' } })
            : new Response('data', { headers: { 'content-type': 'video/mp4' } });
    });
    assert.equal(ok.result.status, 'done');
    assert.equal(hops[1], 'https://v3b.fal.media/files/v.mp4');
});

test('copy: size cap (declared and streamed) and HTTP errors mark the copy failed, not the job', async () => {
    const declared = await copyWith(async () => new Response('x', { headers: { 'content-length': '5000' } }), undefined, { MEDIA_COPY_MAX_BYTES: '1000' });
    assert.equal(declared.result.status, 'error');
    assert.match(declared.item.copyError, /larger than/);
    assert.equal(declared.item.status, 'completed');

    const streamed = await copyWith(async () => new Response(Buffer.alloc(5000)), undefined, { MEDIA_COPY_MAX_BYTES: '1000' });
    assert.equal(streamed.result.status, 'error');
    assert.deepEqual(streamed.leftovers, [], 'partial file removed');

    const missing = await copyWith(async () => new Response('gone', { status: 404 }));
    assert.equal(missing.result.status, 'error');
    assert.match(missing.item.copyError, /HTTP 404/);
    assert.equal(missing.item.url, 'https://v3.fal.media/files/v.mp4', 'falls back to the CDN URL');
});

// ── Media path safety ────────────────────────────────────────────────────────

test('resolveMediaPath accepts only <yyyy-mm>/<id>.<ext> under the media root', () => {
    const root = path.join(tmpRoot, 'media-root');
    const ok = resolveMediaPath(['2026-10', 'abc123.mp4'], root);
    assert.equal(ok.full, path.join(root, '2026-10', 'abc123.mp4'));
    assert.equal(ok.rel, '2026-10/abc123.mp4');
    const bad = [
        ['..', 'library.sqlite'],
        ['2026-10', '..'],
        ['2026-10', '../../library.sqlite'],
        ['..%2f..', 'x.mp4'],
        ['2026-10', '%2e%2e.mp4'],
        ['2026-10', 'a\\b.mp4'],
        ['2026-10', 'a\0.mp4'],
        ['2026-13', 'a.mp4'],
        ['2026-10', '.hidden'],
        ['2026-10', 'a.mp4', 'extra'],
        ['library.sqlite'],
        ['/etc', 'passwd.txt'],
        [],
        'not-an-array',
    ];
    for (const segs of bad) assert.equal(resolveMediaPath(segs, root), null, JSON.stringify(segs));
    assert.equal(isMediaRelPath('2026-10/x.png'), true);
    assert.equal(isMediaRelPath('../2026-10/x.png'), false);
    assert.equal(mediaUrl('2026-10/x.png'), '/api/media/2026-10/x.png');
    assert.equal(mediaUrl('../x'), null);
});

test('content types: never serve SVG/HTML inline', () => {
    assert.equal(contentTypeFor('2026-10/a.mp4', 'video/mp4'), 'video/mp4');
    assert.equal(contentTypeFor('2026-10/a.png', 'image/svg+xml'), 'image/png');
    assert.equal(contentTypeFor('2026-10/a.bin', 'text/html'), 'application/octet-stream');
    assert.equal(extensionFor('image/jpeg; charset=binary', 'https://x/y'), 'jpg');
    assert.equal(extensionFor(null, 'https://v3.fal.media/a/b.WAV'), 'wav');
    assert.equal(extensionFor('application/x-weird', 'https://v3.fal.media/a/b.exe'), 'bin');
});

test('DATA_DIR defaults to ./data', () => {
    assert.equal(dataDir({}), path.resolve(process.cwd(), 'data'));
    assert.equal(dataDir({ DATA_DIR: '/srv/studio' }), path.resolve('/srv/studio'));
});

test('Range parsing', () => {
    assert.equal(parseRange(null, 100), null);
    assert.deepEqual(parseRange('bytes=0-9', 100), { start: 0, end: 9 });
    assert.deepEqual(parseRange('bytes=90-', 100), { start: 90, end: 99 });
    assert.deepEqual(parseRange('bytes=-10', 100), { start: 90, end: 99 });
    assert.deepEqual(parseRange('bytes=50-500', 100), { start: 50, end: 99 });
    assert.equal(parseRange('bytes=100-', 100), 'unsatisfiable');
    assert.equal(parseRange('bytes=-0', 100), 'unsatisfiable');
    assert.equal(parseRange('bytes=0-1,5-6', 100), null);
    assert.equal(parseRange('items=0-1', 100), null);
    assert.equal(parseRange('bytes=9-1', 100), null);
});

// ── Route-independent helpers ────────────────────────────────────────────────

test('sanitizeParams drops secrets, redacts signed URLs, trims blobs', () => {
    const out = sanitizeParams({
        prompt: 'p',
        apiKey: 'x',
        FAL_KEY: 'x',
        auth_token: 'x',
        nested: { password: 'x', ok: 1 },
        image_url: 'https://s3.amazonaws.com/b/k?X-Amz-Signature=abc&X-Amz-Credential=c&w=1',
        mask: `data:image/png;base64,${'A'.repeat(5000)}`,
        fn: () => 1,
        n: Infinity,
    });
    assert.deepEqual(Object.keys(out).sort(), ['image_url', 'mask', 'n', 'nested', 'prompt']);
    assert.deepEqual(out.nested, { ok: 1 });
    assert.equal(out.n, null);
    assert.match(out.image_url, /X-Amz-Signature=REDACTED&X-Amz-Credential=REDACTED&w=1/);
    assert.equal(out.mask, '[data URI, 5022 chars]');
    assert.ok(JSON.stringify(sanitizeParams({ big: Array.from({ length: 50 }, () => 'x'.repeat(3000)) })).length <= 32 * 1024);
    assert.equal(promptOf({ text: 'say hi' }), 'say hi');
    assert.equal(promptOf({}), null);
});

test('kinds from the catalog and from downloaded files', () => {
    assert.equal(kindForEndpoint('flux-schnell'), 'image');
    assert.equal(kindForEndpoint('nano-banana-pro-edit'), 'image');
    assert.equal(kindForEndpoint('elevenlabs-music'), 'audio');
    assert.equal(kindForEndpoint('kling-v4-i2v'), 'video');
    assert.equal(kindForEndpoint('hunyuan-foley'), 'video');
    assert.equal(kindForOutput({ contentType: 'audio/mpeg' }), 'audio');
    assert.equal(kindForOutput({ url: 'https://v3.fal.media/a.webm' }), 'video');
    assert.equal(kindForOutput({ url: 'https://v3.fal.media/a' }, 'image'), 'image');
});

// ── HyperFrames: captions ────────────────────────────────────────────────────

const SRT = `1
00:00:00,000 --> 00:00:02,000
<i>Hello</i> there, this is a longer caption line that goes on

2
00:00:02,500 --> 00:00:04,000
{\\an8}Second cue

3
00:00:09,000 --> 00:00:12,000
After the end
`;

test('captions: SRT and VTT parse, markup stripped', () => {
    assert.equal(looksTimed(SRT), true);
    assert.equal(looksTimed('just words'), false);
    const cues = parseTimedCaptions(SRT);
    assert.equal(cues.length, 3);
    assert.deepEqual(cues[1], { start: 2.5, end: 4, text: 'Second cue' });
    const vtt = parseTimedCaptions('WEBVTT\n\n00:01.250 --> 00:02.5\n<v Ann>Hi</v>\n00:03.000 --> 00:04.000\nNo blank line\n');
    assert.deepEqual(vtt, [{ start: 1.25, end: 2.5, text: 'Hi' }, { start: 3, end: 4, text: 'No blank line' }]);
});

test('captions: groups are short, ordered, non-overlapping, inside the clip, not at 0 s', () => {
    const groups = buildCaptionGroups(SRT, 5);
    assert.ok(groups.length >= 3);
    assert.ok(groups[0].start >= 0.15);
    for (let i = 0; i < groups.length; i++) {
        const g = groups[i];
        assert.ok(g.text.split(' ').length <= 5, g.text);
        assert.ok(g.end > g.start && g.end <= 5);
        if (i) assert.ok(g.start >= groups[i - 1].end, 'one group at a time');
    }
    assert.ok(!groups.some((g) => g.text === 'After the end'));
    assert.match(toSrt(groups), /^1\n00:00:00,150 --> /);
});

test('captions: long cues split into balanced groups, no orphan words', () => {
    const groups = buildCaptionGroups('1\n00:00:00,300 --> 00:00:02,200\nThis is a burned-in caption test\n', 5);
    assert.deepEqual(groups.map((g) => g.text), ['This is a', 'burned-in caption test']);
});

test('captions: plain text spreads over the clip', () => {
    const cues = plainTextCues('One two three four five six. Seven eight', 6);
    assert.equal(cues[0].start, 0.2);
    assert.ok(Math.abs(cues.at(-1).end - 5.8) < 1e-9);
    assert.ok(cues.every((c) => c.text.split(' ').length <= 4));
    assert.deepEqual(buildCaptionGroups('   ', 5), []);
    assert.deepEqual(buildCaptionGroups('words', 0), []);
});

// ── HyperFrames: composition ─────────────────────────────────────────────────

test('canvas sizes follow the clip aspect', () => {
    assert.deepEqual(canvasFor({ aspect: '9:16' }), { width: 1080, height: 1920 });
    assert.deepEqual(canvasFor({ width: 1280, height: 720 }), { width: 1920, height: 1080 });
    assert.deepEqual(canvasFor({ width: 720, height: 720 }), { width: 1080, height: 1080 });
    assert.deepEqual(canvasFor({ width: 2000, height: 1000 }), { width: 2160, height: 1080 });
    assert.deepEqual(canvasFor({}), { width: 1920, height: 1080 });
    const portrait = layoutFor({ width: 1080, height: 1920 });
    // Caption bottom edge sits at the 1330 px line of the 9:16 safe band.
    assert.equal(Math.round(1920 - portrait.captionBottom), 1330);
    assert.ok(portrait.captionSide >= 1080 * 0.1);
});

const OPTS = {
    videoSrc: 'assets/clip.mp4',
    clipDuration: 5,
    canvas: canvasFor({ aspect: '9:16' }),
    title: { text: 'Launch <day>', subtitle: "It's here" },
    endCard: 'Follow & share',
    captions: buildCaptionGroups(SRT, 5),
};

function assertDeterministic(html) {
    for (const banned of ['Date.now', 'Math.random', 'setTimeout', 'setInterval', 'requestAnimationFrame', 'fetch(', 'repeat: -1', '.play(', '.pause(', 'currentTime', 'crossorigin']) {
        assert.ok(!html.includes(banned), `contains ${banned}`);
    }
}

test('buildProject: root composition, scene files, contract attributes', () => {
    const { files, duration, timeline } = buildProject(OPTS);
    assert.deepEqual(files.map((f) => f.name), ['index.html', 'compositions/title-card.html', 'compositions/captions.html', 'compositions/end-card.html']);
    assert.equal(duration, 9.5);
    assert.deepEqual(timeline.filter((t) => t.kind !== 'caption').map((t) => [t.id, t.start, t.end]), [['title-card', 0, 2], ['clip', 2, 7], ['end-card', 7, 9.5]]);

    const index = files[0].data;
    assert.match(index, /<div id="root" data-composition-id="main" data-start="0" data-duration="9.5" data-width="1080" data-height="1920">/);
    assert.match(index, /<video id="clip" class="clip" src="assets\/clip.mp4" data-start="2" data-duration="5" data-track-index="0" playsinline data-has-audio="true"><\/video>/);
    assert.match(index, /data-composition-id="captions" data-composition-src="compositions\/captions.html" data-start="2" data-duration="5" data-track-index="2" data-track-kind="captions"/);
    assert.match(index, /data-composition-id="end-card" data-composition-src="compositions\/end-card.html" data-start="7" data-duration="2.5"/);
    assert.match(index, /window.__timelines\["main"\] = gsap.timeline\(\{ paused: true \}\)/);
    assert.match(index, /gsap@3\.14\.2/);

    for (const f of files.slice(1)) {
        const id = f.name.match(/compositions\/(.+)\.html/)[1];
        assert.ok(f.data.startsWith('<template>') && f.data.trim().endsWith('</template>'), 'scene in a template');
        assert.match(f.data, new RegExp(`<div id="root" data-composition-id="${id}"`));
        assert.match(f.data, /#root \{ position: absolute; inset: 0; \}/);
        // Registered last, after the tweens.
        const reg = f.data.indexOf(`window.__timelines["${id}"] = tl;`);
        assert.ok(reg > f.data.lastIndexOf('tl.'), 'timeline registered after its tweens');
        assertDeterministic(f.data);
        assert.ok(!/tl\.(fromTo|to)\("#(title-card|end-card|cap-\d+)"/.test(f.data), 'GSAP never animates a .clip itself');
    }
    assertDeterministic(index);

    const captions = files[2].data;
    const groups = OPTS.captions.length;
    assert.equal((captions.match(/class="clip caption"/g) || []).length, groups);
    assert.equal((captions.match(/tl\.set\("#cap-\d+-text", \{ opacity: 0, visibility: "hidden" \}/g) || []).length, groups, 'hard kill per group');
    assert.match(captions, /data-start="0.15"/, 'caption times are local to the captions scene');

    const title = files[1].data;
    assert.match(title, /Launch &lt;day&gt;/, 'text is escaped');
    assert.match(title, /data-var-text="title_text"/);
    assert.match(title, /data-composition-variables='\[\{&quot;id&quot;:&quot;title_text&quot;/);
    assert.match(files[0].data, /data-variable-values='\{&quot;title_text&quot;:&quot;Launch &lt;day&gt;&quot;,&quot;title_subtitle&quot;:&quot;It&#39;s here&quot;\}'/);
    assert.match(files[3].data, /Follow &amp; share/);
});

test('buildProject without cards or captions is just the clip', () => {
    const { files, duration } = buildProject({ videoSrc: 'https://v3.fal.media/x.mp4', clipDuration: 4.25, keepAudio: false, canvas: canvasFor({ aspect: '16:9' }) });
    assert.deepEqual(files.map((f) => f.name), ['index.html']);
    assert.equal(duration, 4.25);
    assert.match(files[0].data, /src="https:\/\/v3.fal.media\/x.mp4" data-start="0" data-duration="4.25" data-track-index="0" playsinline muted>/);
});

test('composition input validation', () => {
    assert.throws(() => planComposition({ ...OPTS, clipDuration: 0 }), /clipDuration/);
    assert.throws(() => planComposition({ ...OPTS, videoSrc: 'javascript:alert(1)' }), /videoSrc/);
    assert.throws(() => planComposition({ ...OPTS, videoSrc: 'http://insecure/x.mp4' }), /videoSrc/);
    assert.equal(planComposition({ ...OPTS, title: '   ' }).title, null);
    assert.equal(planComposition({ ...OPTS, title: { text: 'x', duration: 99 } }).title.duration, 2);
});

test('buildComposition: one self-contained file', () => {
    const { html, duration } = buildComposition(OPTS);
    assert.equal(duration, 9.5);
    assert.match(html, /^<!doctype html>/);
    assert.match(html, /data-track-index="2" data-track-kind="captions"/);
    const firstEnd = Math.round((2 + OPTS.captions[0].end) * 1000) / 1000;
    assert.ok(html.includes(`tl.set("#cap-1-text", { opacity: 0, visibility: "hidden" }, ${firstEnd});`), 'caption times on the root timeline');
    assert.ok(html.indexOf('window.__timelines["main"] = tl;') > html.lastIndexOf('tl.set('));
    assertDeterministic(html);
});

// ── HyperFrames: zip writer ──────────────────────────────────────────────────

test('CRC-32 matches the standard check value and zlib', () => {
    assert.equal(crc32Js(Buffer.from('123456789')), 0xcbf43926);
    assert.equal(crc32Js(Buffer.alloc(0)), 0);
    const data = Buffer.from('The quick brown fox jumps over the lazy dog');
    assert.equal(crc32Js(data), 0x414fa339);
    assert.equal(crc32(data), crc32Js(data));
    // Chunked == whole.
    assert.equal(crc32Js(data.subarray(10), crc32Js(data.subarray(0, 10))), crc32Js(data));
});

// Minimal reader: walks the central directory and checks every local header + CRC.
function readZip(buf) {
    const eocd = buf.lastIndexOf(Buffer.from([0x50, 0x4b, 0x05, 0x06]));
    assert.ok(eocd >= 0, 'end of central directory');
    const count = buf.readUInt16LE(eocd + 10);
    const cdSize = buf.readUInt32LE(eocd + 12);
    let p = buf.readUInt32LE(eocd + 16);
    assert.equal(p + cdSize, eocd, 'central directory ends at the EOCD');
    const files = {};
    for (let i = 0; i < count; i++) {
        assert.equal(buf.readUInt32LE(p), 0x02014b50);
        const method = buf.readUInt16LE(p + 10);
        const crc = buf.readUInt32LE(p + 16);
        const size = buf.readUInt32LE(p + 24);
        const nameLen = buf.readUInt16LE(p + 28);
        const offset = buf.readUInt32LE(p + 42);
        const name = buf.toString('utf8', p + 46, p + 46 + nameLen);
        assert.equal(method, 0, 'STORE');
        assert.equal(buf.readUInt32LE(offset), 0x04034b50);
        assert.equal(buf.readUInt32LE(offset + 14), crc);
        const lNameLen = buf.readUInt16LE(offset + 26);
        const data = buf.subarray(offset + 30 + lNameLen, offset + 30 + lNameLen + size);
        assert.equal(crc32Js(data), crc, `CRC of ${name}`);
        files[name] = data;
        p += 46 + nameLen;
    }
    return files;
}

test('zip writer: STORE entries from buffers and files round-trip', async () => {
    const file = path.join(tmpRoot, 'clip.bin');
    fs.writeFileSync(file, Buffer.alloc(200_000, 3));
    const entries = [
        { name: 'proj/index.html', data: '<p>héllo</p>' },
        { name: 'proj/assets/clip.mp4', file },
        { name: 'proj/empty.txt', data: '' },
    ];
    const prepared = await prepareZip(entries, { date: new Date(Date.UTC(2026, 9, 22, 10, 30, 14)) });
    const buf = await zipToBuffer(entries, { date: new Date(Date.UTC(2026, 9, 22, 10, 30, 14)) });
    assert.equal(buf.length, prepared.size, 'Content-Length is exact');
    const files = readZip(buf);
    assert.deepEqual(Object.keys(files), ['proj/index.html', 'proj/assets/clip.mp4', 'proj/empty.txt']);
    assert.equal(files['proj/index.html'].toString('utf8'), '<p>héllo</p>');
    assert.equal(files['proj/assets/clip.mp4'].length, 200_000);
    // DOS date: 2026-10-22
    assert.equal(buf.readUInt16LE(12), ((2026 - 1980) << 9) | (10 << 5) | 22);
    await assert.rejects(prepareZip([{ name: '../evil', data: 'x' }]), /Invalid zip entry name/);
    await assert.rejects(prepareZip([{ name: 'a', data: '1' }, { name: 'a', data: '2' }]), /Duplicate/);

    // If the system has unzip, it must agree too.
    const zipPath = path.join(tmpRoot, 't.zip');
    fs.writeFileSync(zipPath, buf);
    const unzip = spawnSync('unzip', ['-t', zipPath], { encoding: 'utf8' });
    if (!unzip.error) assert.match(unzip.stdout, /No errors detected/);
});

// ── HyperFrames: bundle ──────────────────────────────────────────────────────

const videoItem = (over = {}) => ({
    id: 'a1b2c3d4e5f6a7b8c9d0',
    kind: 'video',
    model: 'Kling 4',
    prompt: 'a drone shot over cliffs',
    params: { aspect_ratio: '9:16', duration: 5 },
    createdAt: NOW,
    title: null,
    remoteUrl: 'https://v3.fal.media/files/v.mp4',
    copyStatus: 'done',
    ...over,
});

test('exportOptions validates the item and fills defaults from its params', () => {
    assert.match(exportOptions(videoItem({ kind: 'image' }), {}).error, /Only video/);
    assert.match(exportOptions(videoItem({ params: {} }), {}).error, /duration is unknown/);
    const { options } = exportOptions(videoItem(), { title: ' Hi ', captions: 'one two three', titleSeconds: 100 });
    assert.equal(options.clipDuration, 5);
    assert.deepEqual(options.canvas, { width: 1080, height: 1920 });
    assert.equal(options.title.text, 'Hi');
    assert.equal(options.title.duration, 15);
    assert.equal(options.endCard, null);
    assert.equal(options.captions.length, 1);
    assert.equal(options.format, 'zip');
    // Measured values from the browser win over params.
    const measured = exportOptions(videoItem(), { clipDuration: 5.04, width: 1280, height: 720 }).options;
    assert.equal(measured.clipDuration, 5.04);
    assert.deepEqual(measured.canvas, { width: 1920, height: 1080 });
});

test('buildBundle: zip with embedded clip, README with the render command', () => {
    const item = videoItem({ title: 'Cliff Run!' });
    const { options } = exportOptions(item, { title: 'Cliffs', captions: '1\n00:00:01,000 --> 00:00:02,000\nHi\n' });
    const bundle = buildBundle(item, options, { localFile: '/data/media/2026-10/x.mp4', ext: 'mp4' });
    assert.equal(bundle.folder, 'hyperframes-cliff-run-a1b2c3d4');
    assert.equal(bundle.filename, 'hyperframes-cliff-run-a1b2c3d4.zip');
    assert.deepEqual(bundle.entries.map((e) => e.name.replace(`${bundle.folder}/`, '')), [
        'index.html', 'compositions/title-card.html', 'compositions/captions.html', 'README.txt', 'captions.srt', 'assets/clip.mp4',
    ]);
    assert.equal(bundle.entries.at(-1).file, '/data/media/2026-10/x.mp4');
    assert.match(bundle.entries[0].data, /src="assets\/clip.mp4"/);
    assert.match(bundle.readme, /npx hyperframes render --output final\.mp4/);
    assert.match(bundle.readme, /cd hyperframes-cliff-run-a1b2c3d4/);
    assert.equal(bundle.renderCommand, 'cd hyperframes-cliff-run-a1b2c3d4 && npx hyperframes render --output final.mp4');
    assert.ok(!bundle.readme.includes('NOT inside'));
});

test('buildBundle: without a local copy the composition references the CDN URL', () => {
    const item = videoItem({ copyStatus: 'error' });
    const { options } = exportOptions(item, {});
    const bundle = buildBundle(item, options, {});
    assert.equal(bundle.embedded, false);
    assert.match(bundle.entries[0].data, /src="https:\/\/v3.fal.media\/files\/v.mp4"/);
    assert.match(bundle.readme, /NOT inside this bundle/);
    assert.match(bundle.readme, /curl -L -o assets\/clip.mp4 'https:\/\/v3.fal.media\/files\/v.mp4'/);
    assert.ok(!bundle.entries.some((e) => e.file));
    const html = buildBundle(item, exportOptions(item, { format: 'html' }).options, {});
    assert.equal(html.kind, 'html');
    assert.match(html.html, /src="https:\/\/v3.fal.media\/files\/v.mp4"/);
    assert.match(buildBundle(videoItem({ remoteUrl: 'http://x/y.mp4' }), options, {}).error, /neither a local copy nor an https URL/);
    assert.equal(slugify('Ünïcode — Title!!'), 'unicode-title');
});

// ── Browser client: 402 from the gateway ─────────────────────────────────────

test('muapi submitAndPoll surfaces a 402 spend refusal as a readable Error', async () => {
    const { generateImage } = await import('../packages/studio/src/muapi.js');
    const realFetch = globalThis.fetch;
    const body = { error: 'Daily spend cap reached: $24.80 of $25 used today (UTC); this request needs about $0.50', code: 'daily_cap', spentToday: 24.8, cap: 25 };
    globalThis.fetch = async () => new Response(JSON.stringify(body), { status: 402, headers: { 'Content-Type': 'application/json' } });
    try {
        await assert.rejects(generateImage('server', { model: 'flux-schnell', prompt: 'x' }), (error) => {
            assert.equal(error.message, body.error);
            assert.equal(error.status, 402);
            assert.deepEqual(error.spend, body);
            return true;
        });
    } finally {
        globalThis.fetch = realFetch;
    }
});

// Run reliability: submit de-duplication, retry backoff, saved runs, price
// ranges on Generate buttons, and the free "keep the original audio" remux.
import test from 'node:test';
import assert from 'node:assert/strict';

import { createIdempotencyCache, idempotencyKey } from '../lib/idempotency.js';
import { retryDelay, newIdempotencyKey, savePendingRun, loadPendingRun, clearPendingRun } from '../packages/studio/src/runGuard.js';
import { costRange, addRanges, formatCostRange } from '../packages/studio/src/pricing.js';
import { remuxArgs } from '../lib/media/tools.js';

test('idempotency keys: only sane header values are used', () => {
  assert.equal(idempotencyKey(' 0b8f7c2e-1a2b-4c3d-9e8f-001122334455 '), '0b8f7c2e-1a2b-4c3d-9e8f-001122334455');
  assert.equal(idempotencyKey('short'), null);
  assert.equal(idempotencyKey('has spaces in it'), null);
  assert.equal(idempotencyKey(undefined), null);
  assert.ok(idempotencyKey(newIdempotencyKey()));
});

test('idempotency cache: a repeat gets the first answer, failures are forgotten', async () => {
  let clock = 0;
  const cache = createIdempotencyCache({ ttlMs: 1000, now: () => clock });
  let calls = 0;
  const ok = async () => { calls += 1; return { status: 200, body: { request_id: `r${calls}` } }; };

  const [a, b] = await Promise.all([cache.run('k1', ok), cache.run('k1', ok)]);
  assert.equal(calls, 1, 'concurrent duplicates share one submit');
  assert.equal(a.body.request_id, 'r1');
  assert.equal(b.body.request_id, 'r1');
  assert.equal(a.replayed, false);
  assert.equal(b.replayed, true);

  const refused = await cache.run('k2', async () => ({ status: 503, body: { error: 'busy' } }));
  assert.equal(refused.status, 503);
  const retried = await cache.run('k2', ok);
  assert.equal(retried.replayed, false, 'a refused submit really retries');

  await assert.rejects(cache.run('k3', async () => { throw new Error('boom'); }), /boom/);
  assert.equal((await cache.run('k3', ok)).replayed, false);

  clock = 5000;
  assert.equal((await cache.run('k1', ok)).replayed, false, 'expired keys run again');
  assert.equal((await cache.run(null, ok)).replayed, false, 'no key, no de-duplication');
});

test('retry delay: 2 s normally, doubling backoff with jitter after failures, Retry-After wins', () => {
  assert.equal(retryDelay(0), 2000);
  assert.equal(retryDelay(1, { random: () => 0 }), 4000);
  assert.equal(retryDelay(2, { random: () => 0 }), 8000);
  assert.equal(retryDelay(10, { random: () => 0 }), 20000, 'capped');
  assert.equal(retryDelay(1, { random: () => 1 }), 5000, 'up to 25% jitter');
  assert.equal(retryDelay(1, { retryAfterSeconds: '30', random: () => 0 }), 30000);
  assert.equal(retryDelay(1, { retryAfterSeconds: '600', random: () => 0 }), 60000, 'Retry-After capped at a minute');
  assert.equal(retryDelay(3, { retryAfterSeconds: '1', random: () => 0 }), 16000, 'a shorter Retry-After does not shorten backoff');
});

test('saved runs merge step by step and expire', () => {
  const data = new Map();
  const store = { getItem: (k) => data.get(k) ?? null, setItem: (k, v) => data.set(k, v), removeItem: (k) => data.delete(k) };
  savePendingRun('run', { inputs: { videoUrl: 'https://v' }, swapKey: 'abc' }, store, 1000);
  savePendingRun('run', { anchorUrl: 'https://a' }, store, 2000);
  const run = loadPendingRun('run', store, 3000);
  assert.equal(run.inputs.videoUrl, 'https://v');
  assert.equal(run.anchorUrl, 'https://a');
  assert.equal(run.swapKey, 'abc');
  assert.equal(run.startedAt, 1000);
  assert.equal(loadPendingRun('run', store, 1000 + 4 * 60 * 60 * 1000), null, 'too old to resume');
  assert.equal(data.has('run'), false, 'and removed');
  savePendingRun('run', { x: 1 }, store);
  clearPendingRun('run', store);
  assert.equal(loadPendingRun('run', store), null);
  data.set('run', '{not json');
  assert.equal(loadPendingRun('run', store), null);
  assert.equal(savePendingRun('run', { y: 1 }, null), null, 'no storage, no crash');
});

test('cost ranges span the backends and flag assumed lengths', () => {
  const swap = costRange('kling-v3-standard-motion-control', { character_orientation: 'image' }, { mediaSeconds: 5 });
  assert.deepEqual(swap, { low: 0.35, high: 0.63, capped: false }, 'Replicate $0.07/s to fal $0.126/s');
  assert.equal(formatCostRange(swap), '$0.35–$0.63');

  const unknownLength = costRange('kling-v3-standard-motion-control', { character_orientation: 'image' });
  assert.equal(unknownLength.capped, true);
  assert.equal(formatCostRange(unknownLength), '≤ $1.26');

  const seedance = costRange('seedance-2.5', { resolution: '720p', duration: 5 });
  assert.ok(seedance.low < seedance.high, 'BytePlus is cheaper than fal');

  const anchor = costRange('nano-banana-2.1-edit', { resolution: '1k', images_list: ['a', 'b'] });
  assert.equal(formatCostRange(addRanges(anchor, swap)), '$0.38–$0.67');
  assert.equal(addRanges(null, null), null);
  assert.equal(costRange('no-such-model'), null);
  assert.equal(formatCostRange(null), '');
  assert.equal(formatCostRange({ low: 0.0002, high: 0.0002, capped: false }), '<$0.01');
});

test('remux keeps the picture and takes the sound from the source', () => {
  const args = remuxArgs('/result.mp4', '/source.mp4', '/out.mp4');
  assert.deepEqual(args.slice(0, 5), ['-y', '-i', '/result.mp4', '-i', '/source.mp4']);
  assert.deepEqual(args.slice(5, 9), ['-map', '0:v:0', '-map', '1:a:0']);
  assert.ok(args.includes('-shortest'));
  assert.equal(args[args.indexOf('-c:v') + 1], 'copy');
});

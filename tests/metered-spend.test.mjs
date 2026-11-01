// Spend for paid calls outside the generation gateway: every Claude call and
// Clipping's transcription are priced, cap-checked and settled in the same
// ledger. No network: Claude and fal are fakes, the Library lives in a temp dir.

import { test, after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import { Library } from '../lib/library/db.js';
import { AnthropicError, sendMessages } from '../lib/anthropic.js';
import { estimateClaudeRequest, requestInputTokens, usageCost } from '../lib/spend/claude.js';
import { meteredCall, meteredMessages, SpendRefusedError } from '../lib/spend/metered.js';
import { meteredTranscribe } from '../lib/clipping/pipeline.js';
import { estimateStoryboardPlan, storyboardOutputTokens, validateStoryboardInput } from '../lib/storyboard/planner.js';
import { estimatePlan, formatPlanEstimate, planStoryboard } from '../packages/studio/src/storyboard/client.js';
import { usageCost as clippingUsageCost } from '../lib/clipping/cost.js';
import { utcDay } from '../lib/spend/policy.js';

const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'metered-spend-test-'));
const libraries = [];
after(() => {
    for (const lib of libraries) lib.close();
    fs.rmSync(tmpRoot, { recursive: true, force: true });
});
let dirCount = 0;
const freshLibrary = () => {
    const lib = new Library(path.join(tmpRoot, `d${++dirCount}`));
    libraries.push(lib);
    return lib;
};
const CONFIG = { dailyCapUsd: 1, maxRequestUsd: 0.6, unknownPrice: 'allow' };
const today = () => utcDay(Date.now());
const rows = (lib) => lib.db.prepare('SELECT * FROM jobs ORDER BY created_at').all().map((r) => ({ ...r }));

const body = (text = 'x'.repeat(3500), extra = {}) => ({ model: 'claude-opus-5-5', max_tokens: 16000, system: 'sys', messages: [{ role: 'user', content: text }], ...extra });

test('a Claude request is priced from its text, images and the expected output', () => {
    // 'sys' + 'user' + 3,493 chars = 3,500 chars ≈ 1,000 tokens.
    assert.equal(requestInputTokens(body('x'.repeat(3493))), 1000);
    const text = { type: 'text', text: 'x'.repeat(347) };
    const image = { type: 'image', source: { type: 'base64', data: 'A'.repeat(500_000) } };
    const withImage = body('', { messages: [{ role: 'user', content: [image, text] }] });
    const without = body('', { messages: [{ role: 'user', content: [text] }] });
    assert.equal(requestInputTokens(withImage) - requestInputTokens(without), 1600, 'an image counts ~1,600 tokens however long its base64 is');

    const e = estimateClaudeRequest(body('x'.repeat(3493)), { outputTokens: 2000 });
    assert.equal(e.usd, 0.044, '1,000 in × $4/M + 2,000 out × $20/M');
    assert.match(e.basis, /1,000 input \+ ~2,000 output/);
    assert.equal(estimateClaudeRequest(body('x', { max_tokens: 600 })).outputTokens, 600, 'never more than max_tokens');
    assert.equal(estimateClaudeRequest(body('x')).outputTokens, 8000, 'default guess');
    assert.deepEqual(clippingUsageCost({ input_tokens: 1_000_000, output_tokens: 100_000 }), usageCost({ input_tokens: 1_000_000, output_tokens: 100_000 }), 'Clipping uses the same prices');
});

test('meteredMessages records the call, then settles it at what the reply cost', async () => {
    const lib = freshLibrary();
    let sent = null;
    const send = async (request) => {
        sent = request;
        return { model: 'claude-opus-5-5', content: [{ type: 'text', text: 'ok' }], usage: { input_tokens: 2000, output_tokens: 1000 } };
    };
    const reply = await meteredMessages({ feature: 'director', outputTokens: 3000, apiKey: 'k', headers: {}, body: body(), timeoutMs: 1000, label: 'director', library: lib, config: CONFIG, send });
    assert.equal(reply.content[0].text, 'ok');
    assert.deepEqual(Object.keys(sent).sort(), ['apiKey', 'body', 'headers', 'label', 'timeoutMs'], 'only the request reaches sendMessages');
    const [job] = rows(lib);
    assert.equal(job.backend, 'anthropic');
    assert.equal(job.endpoint, 'claude:director');
    assert.equal(job.model_name, 'Claude Opus 5.5 · director');
    assert.equal(job.status, 'completed');
    assert.equal(job.estimate_usd, 0.0641, 'estimate: ~1,002 in + 3,000 out, rounded up');
    assert.equal(job.actual_usd, 0.028, 'actual: 2,000 × $4/M + 1,000 × $20/M');
    assert.equal(job.committed_usd, 0.028, 'the cap counts the actual cost');
    assert.equal(job.usage_tokens, 3000);
    const summary = lib.spendSummary();
    assert.equal(summary.today.usd, 0.028);
    assert.equal(summary.today.byModel[0].endpoint, 'claude:director');
});

test('a Claude call that would cross the daily cap is refused (402) and never sent', async () => {
    const lib = freshLibrary();
    lib.insertJob({ backend: 'fal', endpoint: 'wan-3.0', estimate: { usd: 0.98, basis: 't' }, committedUsd: 0.98, priced: true, status: 'completed' });
    let calls = 0;
    const send = async () => { calls += 1; return {}; };
    await assert.rejects(
        meteredMessages({ feature: 'storyboard', outputTokens: 4000, body: body(), library: lib, config: CONFIG, send }),
        (error) => {
            assert.ok(error instanceof AnthropicError, 'routes answer it like any Claude error');
            assert.equal(error.status, 402);
            assert.match(error.message, /Daily spend cap reached/);
            assert.equal(error.body.code, 'daily_cap');
            return true;
        },
    );
    assert.equal(calls, 0);
    assert.equal(rows(lib).length, 1, 'nothing recorded for the refused call');
    assert.equal(lib.committedOn(today()), 0.98);
});

test('a failed Claude call is refunded unless the reply had started (it may be billed)', async () => {
    const lib = freshLibrary();
    const refused = async () => { throw new AnthropicError('Claude request failed (500)', 502); };
    const brokeOff = async () => { throw Object.assign(new AnthropicError('The Claude stream ended early', 502), { billed: true }); };
    await assert.rejects(meteredMessages({ feature: 'qc', body: body('x', { max_tokens: 6000 }), library: lib, config: CONFIG, send: refused }), /500/);
    await assert.rejects(meteredMessages({ feature: 'qc', body: body('x', { max_tokens: 6000 }), library: lib, config: CONFIG, send: brokeOff }), /ended early/);
    const [a, b] = rows(lib);
    assert.equal(a.status, 'failed');
    assert.equal(a.committed_usd, 0, 'answered with an error: nothing billed');
    assert.equal(b.status, 'failed');
    assert.equal(b.committed_usd, b.estimate_usd, 'broke off mid-reply: the estimate stays');
});

test('a reply without usage keeps its estimate', async () => {
    const lib = freshLibrary();
    await meteredMessages({ feature: 'describe', body: body('x', { max_tokens: 600 }), library: lib, config: CONFIG, send: async () => ({ content: [] }) });
    const [job] = rows(lib);
    assert.equal(job.status, 'completed');
    assert.equal(job.actual_usd, null);
    assert.equal(job.committed_usd, job.estimate_usd);
});

test('sendMessages marks errors after the reply started as billed, not those before', async (t) => {
    const original = globalThis.fetch;
    t.after(() => { globalThis.fetch = original; });
    globalThis.fetch = async () => new Response(JSON.stringify({ error: { message: 'overloaded' } }), { status: 529 });
    await assert.rejects(sendMessages({ apiKey: 'k', body: body(), timeoutMs: 5000 }), (e) => e.status === 429 && e.billed === undefined);
    globalThis.fetch = async () => new Response('not json', { status: 200 });
    await assert.rejects(sendMessages({ apiKey: 'k', body: body(), timeoutMs: 5000 }), (e) => e.billed === true);
});

test('Clipping transcription is priced from the audio length and kept when it may still bill', async () => {
    const lib = freshLibrary();
    const out = await meteredTranscribe({ audioUrl: 'https://fal/a.mp3', durationSec: 61 }, { run: async (args) => ({ text: 'hi', args }), library: lib, config: CONFIG });
    assert.equal(out.args.durationSec, 61, 'the arguments reach transcribe()');
    const timeout = Object.assign(new Error('Transcription timed out'), { status: 504 });
    await assert.rejects(meteredTranscribe({ durationSec: 61 }, { run: async () => { throw timeout; }, library: lib, config: CONFIG }));
    await assert.rejects(meteredTranscribe({ durationSec: 61 }, { run: async () => { throw Object.assign(new Error('could not start'), { status: 502 }); }, library: lib, config: CONFIG }));
    const [done, timedOut, failed] = rows(lib);
    assert.equal(done.backend, 'fal');
    assert.equal(done.endpoint, 'elevenlabs-scribe-v2');
    assert.ok(done.estimate_usd > 0, 'priced');
    assert.equal(done.committed_usd, done.estimate_usd);
    assert.equal(timedOut.committed_usd, timedOut.estimate_usd, 'a timed-out request may still finish and bill');
    assert.equal(failed.committed_usd, 0);
});

test('meteredCall refuses over the cap before running anything', async () => {
    const lib = freshLibrary();
    let ran = false;
    await assert.rejects(
        meteredCall({ backend: 'fal', endpoint: 'elevenlabs-scribe-v2', estimate: { usd: 5, basis: 't' } }, async () => { ran = true; }, { library: lib, config: CONFIG }),
        (e) => e instanceof SpendRefusedError && e.status === 402 && e.body.code === 'request_max',
    );
    assert.equal(ran, false);
});

test('the Storyboard estimate grows with the board and covers a repair round', () => {
    const small = validateStoryboardInput({ source: 'Sam burns a hand; Priya runs it under cool water.', max_panels: 2 });
    const big = validateStoryboardInput({ source: 'Sam burns a hand; Priya runs it under cool water.', max_panels: 24 });
    assert.equal(storyboardOutputTokens(2), 4800);
    assert.equal(storyboardOutputTokens(60), 57_000);
    const a = estimateStoryboardPlan(small);
    const b = estimateStoryboardPlan(big);
    assert.ok(a.usd > 0 && a.usd < 0.25, `2 panels: $${a.usd}`);
    assert.ok(b.usd > a.usd);
    assert.ok(a.max_usd > a.usd * 1.9, 'a repair round about doubles it');
    assert.match(a.basis, /repair round/);
});

const jsonResponse = (status, data) => ({ ok: status < 400, status, json: async () => data });

test('the studio asks for the plan estimate and shows it; a cap refusal disables planning', async () => {
    let sent = null;
    const fetchImpl = async (url, init) => {
        sent = JSON.parse(init.body);
        return jsonResponse(200, { estimate: { usd: 0.096, max_usd: 0.21, basis: 'b' }, spend: { allowed: false, error: 'Daily spend cap reached: $10 of $10 used today (UTC)' } });
    };
    const est = await estimatePlan({ source: 'a plot', max_panels: 2 }, { fetchImpl });
    assert.equal(sent.estimate, true);
    assert.equal(sent.max_panels, 2);
    assert.deepEqual(est, { usd: 0.096, max_usd: 0.21, allowed: false, error: 'Daily spend cap reached: $10 of $10 used today (UTC)' });
    assert.equal(formatPlanEstimate(est), '≈ $0.10–$0.21');
    assert.equal(formatPlanEstimate({ usd: 0.004, max_usd: 0.004 }), '≈ <$0.01');
    assert.equal(await estimatePlan({ source: '' }, { fetchImpl }), null, 'nothing to price yet');
    assert.equal(await estimatePlan({ source: 'p' }, { fetchImpl: async () => jsonResponse(404, null) }), null, 'an older server');
});

test('planStoryboard reports the actual cost and explains a 402', async () => {
    let cost = null;
    const ok = async () => jsonResponse(200, { storyboard: { title: 'Cool Water', panels: [] }, cost: { usd: 0.0512 } });
    const sb = await planStoryboard({ source: 'a plot' }, { fetchImpl: ok, onCost: (c) => { cost = c; } });
    assert.equal(sb.title, 'Cool Water');
    assert.deepEqual(cost, { usd: 0.0512 });
    const capped = async () => jsonResponse(402, { error: 'Daily spend cap reached: $10 of $10 used today (UTC); this request needs about $0.10', code: 'daily_cap' });
    await assert.rejects(planStoryboard({ source: 'a plot' }, { fetchImpl: capped }), (e) => e.status === 402 && /spend cap/.test(e.message));
});

import test from 'node:test';
import assert from 'node:assert/strict';

import { presets } from '../packages/studio/src/presets/presets.js';
import {
    parseCSV,
    serializeCSV,
    parseTable,
    detectDelimiter,
    planColumns,
    tableToRuns,
    templateRows,
    expectedColumns,
    stateFromRecord,
    makeVariants,
    checkPairIntegrity,
    nextPairId,
    createBatchQueue,
    reviveStatuses,
    exportRows,
} from '../packages/studio/src/batch/index.js';

const ugc = presets.find((p) => p.id === 'ugc-testimonial');

// Shape-specific cases use a fixture so edits to the real presets don't break them.
const fixture = {
    id: 'fixture',
    name: 'Fixture',
    category: 'image',
    kind: 'i2i',
    model: 'nano-banana-pro-edit',
    template: '{{subject}} {{surface}}',
    slots: [
        { key: 'subject', label: 'Subject', type: 'text' },
        { key: 'surface', label: 'Surface', type: 'select', options: ['on white', 'on stone'], default: 'on white' },
    ],
    media: [
        { key: 'product', label: 'Product', accept: 'image', required: true, maps: 'images_list' },
        { key: 'ref', label: 'Reference', accept: 'image', maps: 'image_url' },
    ],
    settings: { resolution: '2k' },
};

// ── CSV ──────────────────────────────────────────────────────────────────────

test('csv: quotes, escaped quotes, embedded commas and newlines', () => {
    const text = 'a,b,c\r\n"x, y","say ""hi""","line1\r\nline2"\r\n';
    assert.deepEqual(parseCSV(text), [['a', 'b', 'c'], ['x, y', 'say "hi"', 'line1\r\nline2']]);
});

test('csv: BOM, LF/CR endings, blank lines, empty and quoted-empty fields', () => {
    assert.deepEqual(parseCSV('﻿id,v\n1,\n\n2,""\r3,x'), [['id', 'v'], ['1', ''], ['2', ''], ['3', 'x']]);
    assert.deepEqual(parseCSV('""\n'), [['']]); // a quoted empty field is a record, not a blank line
    assert.deepEqual(parseCSV(''), []);
    assert.deepEqual(parseCSV('a,b'), [['a', 'b']]); // no trailing newline
});

test('csv: TSV detection and tabs inside quotes', () => {
    assert.equal(detectDelimiter('a\tb\tc\n1,2\t3'), '\t');
    assert.equal(detectDelimiter('"a\tb",c\n'), ',');
    assert.deepEqual(parseCSV('a\tb\n"x\ty"\t2\n'), [['a', 'b'], ['x\ty', '2']]);
});

test('csv: unterminated quote is an error with its line', () => {
    assert.throws(() => parseCSV('a,b\n1,"oops\n2,3'), /line 2/);
});

test('csv: serialize round-trips tricky values', () => {
    const rows = [['id', 'line'], ['1', 'He said "wow", then\nleft'], ['2', ''], ['3', null]];
    const text = serializeCSV(rows);
    assert.ok(text.endsWith('\r\n'));
    assert.deepEqual(parseCSV(text), [['id', 'line'], ['1', 'He said "wow", then\nleft'], ['2', ''], ['3', '']]);
    assert.equal(serializeCSV([['a\tb', 'c']], { delimiter: '\t', eol: '\n' }), '"a\tb"\tc\n');
    assert.ok(serializeCSV([['x']], { bom: true }).startsWith('﻿'));
});

test('csv: parseTable de-duplicates headers and keeps over-long rows', () => {
    const { columns, records, warnings } = parseTable('id,id,\n1,2,3,4\n');
    assert.deepEqual(columns, ['id', 'id_2', 'col_3', 'col_4']);
    assert.deepEqual(records, [{ id: '1', id_2: '2', col_3: '3', col_4: '4' }]);
    assert.equal(warnings.length, 2);
});

// ── Row mapping ──────────────────────────────────────────────────────────────

test('rows: template header is id + slots + media', () => {
    assert.deepEqual(expectedColumns(ugc), ['id', ...ugc.slots.map((s) => s.key), ...ugc.media.map((m) => m.key)]);
    const [header, example] = templateRows(ugc);
    assert.equal(header.length, example.length);
    assert.equal(example[1], ugc.slots[0].default ?? ugc.slots[0].placeholder ?? '');
});

test('rows: columns map to slots, media, overrides, prompt, state and metadata', () => {
    const cols = ['ID', 'Setting', 'line', 'product_url', 'avatar', 'Aspect', 'duration_sec', 'resolution', 'gen_prompt', 'status', 'request_id', 'pair_id', 'hypothesis'];
    const roles = planColumns(ugc, cols).map((c) => `${c.role}:${c.key}`);
    assert.deepEqual(roles, [
        'id:id', 'slot:setting', 'slot:line', 'media:product', 'media:avatar', 'override:aspect_ratio',
        'override:duration', 'override:resolution', 'prompt:prompt', 'state:status', 'state:requestId',
        'meta:pair_id', 'meta:hypothesis',
    ]);
});

test('rows: valid row builds the exact preset params', () => {
    const columns = ['id', 'line', 'product', 'avatar', 'duration', 'pair_id'];
    const { runs } = tableToRuns(ugc, columns, [
        { id: 'LS-P01-A', line: 'It works.', product: 'https://x/p.png', avatar: 'https://x/a.png | https://x/a2.png', duration: '15', pair_id: 'P01' },
    ]);
    const [run] = runs;
    assert.deepEqual(run.errors, []);
    assert.equal(run.id, 'LS-P01-A');
    assert.equal(run.params.duration, 15); // coerced to the catalog's int
    assert.equal(run.params.aspect_ratio, ugc.settings.aspect_ratio); // preset setting kept
    assert.deepEqual(run.params.images_list, ['https://x/p.png', 'https://x/a.png', 'https://x/a2.png']);
    assert.ok(run.params.prompt.includes(ugc.slots.find((s) => s.key === 'setting').default)); // slot default
    assert.match(run.params.prompt, /"It works\."/);
    assert.deepEqual(run.meta, { pair_id: 'P01' });
});

test('rows: per-row validation errors', () => {
    const columns = ['id', 'line', 'product', 'avatar', 'duration', 'aspect_ratio', 'resolution'];
    const { runs } = tableToRuns(ugc, columns, [
        { id: 'a', line: 'x', product: 'https://x/p.png', avatar: '', duration: '', aspect_ratio: '', resolution: '' },
        { id: 'b', line: 'x', product: 'not-a-url', avatar: 'https://x/a.png', duration: '31', aspect_ratio: '2:1', resolution: '' },
        { id: 'b', line: 'x', product: 'https://x/p.png', avatar: 'https://x/a.png', duration: 'ten', aspect_ratio: '', resolution: '4k' },
    ]);
    assert.match(runs[0].errors.join('|'), /Missing Avatar/);
    assert.match(runs[1].errors.join('|'), /not a URL/);
    assert.match(runs[1].errors.join('|'), /duration "31" is not supported/);
    assert.match(runs[1].errors.join('|'), /aspect_ratio "2:1"/);
    assert.match(runs[2].errors.join('|'), /duration must be a number/);
    assert.match(runs[2].errors.join('|'), /resolution "4k"/);
    assert.match(runs[2].errors.join('|'), /Duplicate id b/);
});

test('rows: empty slot without a default warns; gen_prompt replaces the template', () => {
    const columns = ['subject', 'product', 'gen_prompt'];
    const { runs } = tableToRuns(fixture, columns, [
        { subject: '', product: 'https://x/p.png', gen_prompt: '' },
        { subject: '', product: 'https://x/p.png', gen_prompt: 'Exact prompt.' },
    ]);
    assert.match(runs[0].warnings.join('|'), /Subject is empty/);
    assert.deepEqual(runs[1].warnings, []);
    assert.equal(runs[1].params.prompt, 'Exact prompt.');
});

test('rows: a media key that clashes with a slot key gets a <key>_url column', () => {
    const clash = { ...fixture, slots: [...fixture.slots, { key: 'product', label: 'Product name', type: 'text' }] };
    assert.deepEqual(expectedColumns(clash), ['id', 'subject', 'surface', 'product', 'product_url', 'ref']);
    const { runs } = tableToRuns(clash, expectedColumns(clash), [{ subject: 'jar', product: 'Glow', product_url: 'https://x/p.png' }]);
    assert.deepEqual(runs[0].errors, []);
    assert.equal(runs[0].slots.product, 'Glow');
    assert.deepEqual(runs[0].params.images_list, ['https://x/p.png']);
});

test('rows: select slots warn on values outside the options; single-url media', () => {
    const { runs } = tableToRuns(fixture, ['subject', 'surface', 'product', 'ref_url'], [
        { subject: 'jar', surface: 'on the moon', product: 'https://x/p.png', ref_url: 'https://x/r.png|https://x/r2.png' },
        { subject: 'jar', surface: 'on stone', product: 'https://x/p.png', ref_url: 'https://x/r.png' },
    ]);
    assert.match(runs[0].warnings.join('|'), /not a preset option/);
    assert.match(runs[0].errors.join('|'), /Reference takes one URL, got 2/);
    assert.deepEqual(runs[1].errors, []);
    assert.deepEqual(runs[1].warnings, []);
    assert.equal(runs[1].params.image_url, 'https://x/r.png');
    assert.equal(runs[1].params.prompt, 'jar on stone');
});

test('rows: tracker status import (in-flight rows never resubmit)', () => {
    assert.equal(stateFromRecord({}), null);
    assert.equal(stateFromRecord({ status: 'ready' }), null);
    assert.equal(stateFromRecord({ status: 'done', url: 'https://x/v.mp4' }).status, 'done');
    const inflight = stateFromRecord({ status: 'queued', requestId: 'r1' });
    assert.equal(inflight.status, 'failed');
    assert.match(inflight.error, /interrupted.*r1/);
    assert.equal(stateFromRecord({ status: 'pending' }).status, 'pending');
});

// ── Variants ─────────────────────────────────────────────────────────────────

test('variants: arms differ only in the chosen slot and are tagged', () => {
    const columns = ['id', 'setting', 'line', 'product', 'avatar', 'status'];
    const base = { id: 'x', setting: 'kitchen', line: 'Hook A', product: 'https://x/p.png', avatar: 'https://x/a.png', status: 'done' };
    const out = makeVariants({ columns, base, column: 'line', values: ['Hook A', 'Hook B', ''], pairId: 'P01' });
    assert.deepEqual(out.columns, ['id', 'setting', 'line', 'product', 'avatar', 'pair_id', 'arm', 'variable_tested']);
    assert.equal(out.records.length, 2);
    assert.deepEqual(out.records.map((r) => [r.id, r.arm, r.line]), [['P01-A', 'A', 'Hook A'], ['P01-B', 'B', 'Hook B']]);
    for (const r of out.records) {
        assert.equal(r.setting, 'kitchen');
        assert.equal(r.variable_tested, 'line');
        assert.equal(r.status, undefined); // state isn't cloned
    }
    assert.deepEqual(checkPairIntegrity(out.columns, out.records), []);
    assert.equal(nextPairId(out.columns, out.records), 'P02');
    assert.throws(() => makeVariants({ columns, base, column: 'line', values: ['a', 'a'], pairId: 'P01' }), /differ/);
});

test('variants: integrity check catches a second differing field', () => {
    const columns = ['id', 'pair_id', 'arm', 'variable_tested', 'line', 'setting'];
    const records = [
        { id: 'P01-A', pair_id: 'P01', arm: 'A', variable_tested: 'line', line: 'a', setting: 'kitchen' },
        { id: 'P01-B', pair_id: 'P01', arm: 'B', variable_tested: 'line', line: 'b', setting: 'garage' },
    ];
    const [problem] = checkPairIntegrity(columns, records);
    assert.equal(problem.pairId, 'P01');
    assert.deepEqual(problem.fields, ['setting']);
});

// ── Queue ────────────────────────────────────────────────────────────────────

// A run function whose calls resolve/reject on demand.
function controllable() {
    const calls = [];
    let live = 0;
    let peak = 0;
    const run = (payload, { onRequestId }) => {
        live++;
        peak = Math.max(peak, live);
        onRequestId?.(`req-${payload.n}-${calls.filter((c) => c.payload.n === payload.n).length + 1}`);
        return new Promise((resolve, reject) => {
            calls.push({
                payload,
                resolve: (v) => { live--; resolve(v); },
                reject: (e) => { live--; reject(e); },
            });
        });
    };
    return { run, calls, peak: () => peak };
}
const tick = () => new Promise((r) => setImmediate(r));
const items = (n) => Array.from({ length: n }, (_, i) => ({ id: `r${i + 1}`, payload: { n: i + 1 } }));

test('queue: concurrency limit is respected and the pipe stays full', async () => {
    const fake = controllable();
    const q = createBatchQueue({ run: fake.run, concurrency: 2 });
    q.add(items(5));
    q.start();
    assert.equal(fake.calls.length, 2);
    fake.calls[0].done = true;
    fake.calls[0].resolve({ url: 'https://x/1.mp4' });
    await tick();
    assert.equal(fake.calls.length, 3);
    assert.equal(q.getState().counts.running, 2);
    while (fake.calls.some((c) => !c.done)) {
        for (const c of fake.calls) if (!c.done) { c.done = true; c.resolve({ url: 'https://x/v.mp4' }); }
        await tick();
    }
    const state = await q.whenIdle();
    assert.equal(fake.peak(), 2);
    assert.equal(state.counts.done, 5);
    const first = q.get('r1');
    assert.equal(first.requestId, 'req-1-1');
    assert.ok(first.startedAt && first.finishedAt);
});

test('queue: pause stops new runs, in-flight finish, resume continues', async () => {
    const fake = controllable();
    const events = [];
    const q = createBatchQueue({ run: fake.run, concurrency: 2, onEvent: (e) => events.push(e) });
    q.add(items(4));
    q.start();
    q.pause();
    fake.calls[0].resolve({ url: 'https://x/1.png' });
    fake.calls[1].reject(new Error('boom'));
    await tick();
    assert.equal(fake.calls.length, 2); // nothing new while paused
    assert.equal(q.get('r1').status, 'done');
    assert.equal(q.get('r2').status, 'failed');
    assert.equal(q.get('r2').error, 'boom');
    assert.equal(q.get('r3').status, 'queued');
    const idle = await q.whenIdle();
    assert.equal(idle.paused, true);
    q.resume();
    assert.equal(fake.calls.length, 4);
    assert.ok(events.some((e) => e.type === 'item' && e.item.id === 'r2' && e.item.status === 'failed'));
});

test('queue: cancel marks queued rows cancelled, lets in-flight finish, starts nothing new', async () => {
    const fake = controllable();
    const q = createBatchQueue({ run: fake.run, concurrency: 1 });
    q.add(items(3));
    q.start();
    q.cancel();
    assert.equal(q.get('r2').status, 'cancelled');
    assert.equal(q.get('r3').status, 'cancelled');
    assert.equal(q.get('r1').status, 'running');
    fake.calls[0].resolve({ url: 'https://x/1.png' });
    await tick();
    assert.equal(q.get('r1').status, 'done');
    assert.equal(fake.calls.length, 1);
    q.add([{ id: 'r9', payload: { n: 9 } }]); // adding after cancel doesn't auto-start
    assert.equal(fake.calls.length, 1);
    assert.equal(q.getState().cancelled, true);
});

test('queue: retry re-runs only failed rows (cancelled on request), never done ones', async () => {
    const fake = controllable();
    const q = createBatchQueue({ run: fake.run, concurrency: 4 });
    q.add(items(3));
    q.start();
    fake.calls[0].resolve({ url: 'https://x/1.png' });
    fake.calls[1].reject(new Error('rate limited'));
    fake.calls[2].resolve({}); // no url counts as a failure
    await q.whenIdle();
    assert.equal(q.get('r3').error, 'No output URL returned');
    assert.equal(q.retryFailed(), 2);
    assert.equal(fake.calls.length, 5);
    assert.deepEqual(fake.calls.slice(3).map((c) => c.payload.n), [2, 3]);
    assert.equal(q.get('r2').status, 'running');
    assert.equal(q.get('r2').attempts, 2);
    assert.equal(q.get('r2').requestId, 'req-2-2');
    assert.equal(q.get('r1').status, 'done');
    fake.calls[3].resolve({ url: 'https://x/2.png' });
    fake.calls[4].resolve({ url: 'https://x/3.png' });
    assert.equal((await q.whenIdle()).counts.done, 3);

    const q2 = createBatchQueue({ run: fake.run, concurrency: 1 });
    q2.add(items(2));
    q2.start();
    q2.cancel();
    assert.equal(q2.retry(), 0); // cancelled rows only with includeCancelled
    fake.calls.at(-1).resolve({ url: 'https://x/a.png' });
    await q2.whenIdle();
    assert.equal(q2.retry({ includeCancelled: true }), 1);
    assert.equal(q2.get('r2').status, 'running');
});

test('queue: retry while paused waits for resume; restored done rows are not re-run', async () => {
    const fake = controllable();
    const q = createBatchQueue({ run: fake.run, concurrency: 2 });
    q.add([{ id: 'old', payload: { n: 0 }, status: 'done', url: 'https://x/old.png' }, ...items(1)]);
    q.start();
    assert.equal(fake.calls.length, 1);
    fake.calls[0].reject(new Error('x'));
    await tick();
    q.pause();
    q.retry();
    assert.equal(fake.calls.length, 1);
    q.resume();
    assert.equal(fake.calls.length, 2);
    assert.equal(q.get('old').status, 'done');
});

test('queue: a throwing run function fails the row instead of the queue', async () => {
    const q = createBatchQueue({ run: () => { throw new Error('sync'); } });
    q.add(items(1));
    q.start();
    const state = await q.whenIdle();
    assert.equal(state.counts.failed, 1);
    assert.equal(q.get('r1').error, 'sync');
});

test('queue: reload turns running rows into interrupted failures', () => {
    const out = reviveStatuses({
        a: { status: 'running', requestId: 'r1', startedAt: 't0' },
        b: { status: 'queued' },
        c: { status: 'done', url: 'https://x/c.png' },
    }, () => 't1');
    assert.equal(out.a.status, 'failed');
    assert.match(out.a.error, /^interrupted/);
    assert.equal(out.a.finishedAt, 't1');
    assert.equal(out.b, undefined);
    assert.equal(out.c.status, 'done');
});

// ── Export ───────────────────────────────────────────────────────────────────

test('export: original columns + tracker state columns, aliases kept', () => {
    const columns = ['pair_id', 'line', 'request_id', 'qc_status'];
    const records = [
        { pair_id: 'P01', line: 'Hi, "you"', request_id: 'stale', qc_status: 'pass' },
        { pair_id: 'P01', line: 'Yo', request_id: '', qc_status: '' },
        { pair_id: 'P02', line: 'Hey', request_id: '', qc_status: '' },
    ];
    const results = [
        { status: 'done', url: 'https://x/1.mp4', requestId: 'req1', startedAt: 's', finishedAt: 'f', runId: 'run1' },
        { status: 'failed', error: 'boom', requestId: 'req2' },
        { status: 'queued' },
    ];
    const rows = exportRows({ columns, records, results, preset: ugc });
    assert.deepEqual(rows[0], ['id', 'model', 'pair_id', 'line', 'request_id', 'qc_status', 'status', 'result_url', 'error', 'started_at', 'finished_at', 'gen_run']);
    assert.deepEqual(rows[1], ['ugc-testimonial-001', 'seedance-2.5-reference', 'P01', 'Hi, "you"', 'req1', 'pass', 'done', 'https://x/1.mp4', '', 's', 'f', 'run1']);
    assert.equal(rows[2][rows[0].indexOf('error')], 'boom');
    assert.equal(rows[3][rows[0].indexOf('status')], ''); // not yet run → blank, eligible
    const reparsed = parseTable(serializeCSV(rows));
    assert.equal(reparsed.records[0].line, 'Hi, "you"');
    // Re-importing the export restores the run state.
    const { runs } = tableToRuns(ugc, reparsed.columns, reparsed.records);
    assert.equal(runs[0].state.status, 'done');
    assert.equal(runs[0].state.url, 'https://x/1.mp4');
    assert.equal(runs[1].state.status, 'failed');
    assert.equal(runs[2].state, null);
});

test('export + variants: QC verdicts are per clip (written by qc[], never cloned into arms)', () => {
    const columns = ['id', 'line', 'decision', 'qc_status', 'qc_retry_note'];
    const base = { id: 'x', line: 'Hook A', decision: 'regen', qc_status: 'fail', qc_retry_note: 'change the hand' };
    const out = makeVariants({ columns, base, column: 'line', values: ['Hook A', 'Hook B'], pairId: 'P01' });
    for (const r of out.records) {
        assert.equal(r.decision, undefined);
        assert.equal(r.qc_status, undefined);
        assert.equal(r.qc_retry_note, undefined);
    }
    // A QC result overrides the record's cell; without one the cell is kept.
    const rows = exportRows({ columns, records: [base, base], qc: [{ decision: 'promote', qc_status: 'pass' }, null], preset: ugc });
    const at = (r, name) => rows[r][rows[0].indexOf(name)];
    assert.equal(at(1, 'decision'), 'promote');
    assert.equal(at(1, 'qc_status'), 'pass');
    assert.equal(at(2, 'decision'), 'regen');
    assert.equal(at(1, 'qc_retry_note'), 'change the hand');
    assert.ok(rows[0].includes('next_variable')); // missing QC columns appended once QC ran
    assert.equal(exportRows({ columns, records: [base], preset: ugc })[0].includes('next_variable'), false);
});

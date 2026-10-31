// QC gate glue for the Batch studio (no React): the tracker columns qc-gate
// writes, the /api/qc request for a finished row, restoring QC results from an
// imported tracker, a small concurrency-limited QC runner, and A/B pair checks.
//
// QC results live beside run results, keyed by row and tied to the result URL
// they checked: a row that is re-generated shows no stale verdict. On export
// they fill the QC columns (lib/qc/gate.js QC_COLUMNS; keep the two in step).

import { normalizeHeader } from './rows.js';

// qc-gate's references/scorecard-spec.md write-back columns + qc_notes.
export const QC_COLUMNS = Object.freeze([
    'qc_status',
    'qc_fail_reason',
    'virality',
    'vp_hook',
    'retention',
    'decision',
    'lint_result',
    'lint_codes',
    'finish_fix',
    'next_variable',
    'qc_run',
    'qc_notes',
]);
// A note the studio writes when a row is sent back for a retry.
export const QC_RETRY_COLUMN = 'qc_retry_note';
export const QC_DECISIONS = Object.freeze(['promote', 'hold', 'regen']);
export const QC_CONCURRENCY_MAX = 2;

const QC_SET = new Set(QC_COLUMNS);
export const isQcColumn = (name) => QC_SET.has(normalizeHeader(name));
// Columns that are per-clip QC output (never part of a pair's tested variable).
export const isQcOutputColumn = (name) => isQcColumn(name) || normalizeHeader(name).startsWith('qc_');

const findColumn = (columns, name) => columns.find((c) => normalizeHeader(c) === name);
const cell = (columns, record, name) => {
    const col = findColumn(columns, name);
    return col ? String(record?.[col] ?? '').trim() : '';
};
const truthy = (v) => /^(true|1|yes|y|loop)$/i.test(String(v).trim());

// The POST /api/qc body for a finished row. Optional row columns feed it:
// loop, allow_silent, transcript, disclosure, final_cut, remix.
export function qcRequestBody({ columns, record, run, url, brand }) {
    const body = { url, id: run?.id || cell(columns, record, 'id') || undefined, prompt: run?.params?.prompt || run?.prompt || '' };
    if (brand) body.brand = brand;
    if (truthy(cell(columns, record, 'loop'))) body.loop = true;
    if (truthy(cell(columns, record, 'allow_silent'))) body.allow_silent = true;
    const transcript = cell(columns, record, 'transcript');
    if (transcript) body.transcript = transcript;
    const disclosure = cell(columns, record, 'disclosure');
    if (disclosure) body.disclosure = disclosure;
    if (truthy(cell(columns, record, 'final_cut'))) body.final_cut = true;
    const remix = cell(columns, record, 'remix').toLowerCase();
    if (remix === 'recreate' || remix === 'format') body.remix = remix;
    return body;
}

// QC state for a row from its imported tracker cells (null if none were set).
export function qcFromRecord(columns, record, resultUrl) {
    const values = {};
    let any = false;
    for (const name of QC_COLUMNS) {
        const v = cell(columns, record, name);
        values[name] = v;
        if (v) any = true;
    }
    if (!any) return null;
    return {
        status: 'done',
        restored: true,
        url: resultUrl || null,
        columns: values,
        decision: QC_DECISIONS.includes(values.decision) ? values.decision : null,
    };
}

// A copy of record with its QC output cells blanked (they move into QC state
// on import, so an edited or re-generated row never exports a stale verdict).
export function stripQcCells(columns, record) {
    const out = { ...record };
    for (const c of columns) if (isQcColumn(c)) out[c] = '';
    return out;
}

// The QC columns to export for a row: only when the QC finished and checked
// the row's current result URL.
export function qcColumnsFor(entry, resultUrl) {
    if (!entry || entry.status !== 'done' || !entry.columns) return null;
    if (entry.url && resultUrl && entry.url !== resultUrl) return null;
    if (!resultUrl && !entry.restored) return null;
    return entry.columns;
}

export function isStaleQc(entry, resultUrl) {
    return Boolean(entry && entry.status === 'done' && entry.url && resultUrl && entry.url !== resultUrl);
}

// The note written to qc_retry_note when a failed row is sent back.
export function retryNote(columns, date = new Date().toISOString()) {
    if (!columns) return '';
    const reason = columns.qc_fail_reason ? ` (${columns.qc_fail_reason})` : '';
    const change = columns.next_variable || 'see qc_notes';
    return `${date.slice(0, 10)} ${columns.decision || 'qc'}${reason}: change ${change}`;
}

// Pairs where more than one arm is promote: without virality scores the gate
// cannot pick the winner, and promoting both arms is not a test.
export function pairConflicts(columns, records, decisions) {
    const pairCol = findColumn(columns, 'pair_id');
    if (!pairCol) return [];
    const promoted = new Map();
    records.forEach((rec, i) => {
        const pid = String(rec[pairCol] ?? '').trim();
        if (!pid || decisions[i] !== 'promote') return;
        promoted.set(pid, (promoted.get(pid) || 0) + 1);
    });
    return [...promoted].filter(([, n]) => n > 1).map(([pairId, count]) => ({ pairId, count }));
}

// Summary of the API response kept per row (the full lint/review stays for details).
export function qcEntryFromResponse(response, url, now = new Date().toISOString()) {
    // The thresholds table is the same for every clip; don't persist it per row.
    const { thresholds, ...lint } = response?.lint || {}; // eslint-disable-line no-unused-vars
    return {
        status: 'done',
        url,
        checkedAt: now,
        decision: response?.decision?.decision || response?.columns?.decision || null,
        columns: response?.columns || null,
        detail: response ? { lint, review: response.review, decision: response.decision } : null,
    };
}

// A tiny QC queue: run(payload, { id }) -> Promise<response>. Items go
// queued -> running -> done | failed; cancel() drops what has not started.
export function createQcRunner({ run, concurrency = 1, onUpdate } = {}) {
    if (typeof run !== 'function') throw new Error('createQcRunner needs a run function');
    let limit = clamp(concurrency);
    let active = 0;
    const items = new Map();
    const order = [];
    const emit = (item) => {
        try {
            onUpdate?.({ id: item.id, status: item.status, error: item.error, result: item.result });
        } catch (err) {
            console.warn('qc runner listener failed', err);
        }
    };
    const pump = () => {
        for (const id of order) {
            if (active >= limit) break;
            const item = items.get(id);
            if (item?.status === 'queued') launch(item);
        }
    };
    const launch = (item) => {
        active++;
        item.status = 'running';
        emit(item);
        Promise.resolve()
            .then(() => run(item.payload, { id: item.id }))
            .then((result) => {
                item.status = 'done';
                item.result = result;
            })
            .catch((err) => {
                item.status = 'failed';
                item.error = String(err?.message || err || 'QC failed').slice(0, 300);
            })
            .finally(() => {
                active--;
                emit(item);
                pump();
            });
    };
    return {
        add(list) {
            for (const { id, payload } of list) {
                if (items.get(id)?.status === 'running' || items.get(id)?.status === 'queued') continue;
                items.set(id, { id, payload, status: 'queued', error: null, result: null });
                if (!order.includes(id)) order.push(id);
                emit(items.get(id));
            }
            pump();
        },
        cancel() {
            for (const item of items.values()) {
                if (item.status !== 'queued') continue;
                item.status = 'cancelled';
                emit(item);
            }
        },
        setConcurrency(n) {
            limit = clamp(n);
            pump();
        },
        get busy() {
            return active > 0 || [...items.values()].some((i) => i.status === 'queued');
        },
        counts() {
            const c = { queued: 0, running: 0, done: 0, failed: 0, cancelled: 0 };
            for (const i of items.values()) c[i.status]++;
            return c;
        },
    };
}

function clamp(n) {
    const v = Math.floor(Number(n));
    return Math.min(QC_CONCURRENCY_MAX, Math.max(1, Number.isFinite(v) ? v : 1));
}

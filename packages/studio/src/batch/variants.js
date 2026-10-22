// One-variable A/B discipline (ab-pair-planner): clone a base row and change
// exactly one column per arm, tagged with the tracker's pair_id / arm /
// variable_tested columns so qc-gate can compare arms within a pair.

import { normalizeHeader, STATE_FIELDS } from './rows.js';
import { isQcOutputColumn } from './qc.js';

const STATE_NAMES = new Set(Object.values(STATE_FIELDS).flat());
const TAG_COLUMNS = ['id', 'pair_id', 'arm', 'variable_tested'];

export const armLabel = (i) => (i < 26 ? String.fromCharCode(65 + i) : `A${i + 1}`);

const findColumn = (columns, name) => columns.find((c) => normalizeHeader(c) === normalizeHeader(name));

// Builds the arms. base: { [column]: value }; column: the one column that
// varies (usually a slot key); values: one per arm.
// Returns { columns, records } — columns gains any missing tag columns.
export function makeVariants({ columns, base, column, values, pairId }) {
    const list = (values || []).map((v) => String(v)).filter((v) => v.trim() !== '');
    if (!column) throw new Error('Pick the column to vary');
    if (list.length < 2) throw new Error('Give at least two values');
    if (new Set(list).size !== list.length) throw new Error('Values must differ');
    if (!pairId) throw new Error('Pair id is required');

    const outColumns = [...columns];
    const ensure = (name) => findColumn(outColumns, name) || (outColumns.push(name), name);
    const varied = ensure(column);
    const [idCol, pairCol, armCol, varCol] = TAG_COLUMNS.map(ensure);

    const records = list.map((value, i) => {
        const rec = {};
        for (const c of outColumns) {
            if (STATE_NAMES.has(normalizeHeader(c)) || isQcOutputColumn(c)) continue;
            rec[c] = base?.[c] ?? '';
        }
        rec[varied] = value;
        rec[pairCol] = pairId;
        rec[armCol] = armLabel(i);
        rec[varCol] = varied;
        rec[idCol] = `${pairId}-${armLabel(i)}`;
        return rec;
    });
    return { columns: outColumns.filter((c) => !STATE_NAMES.has(normalizeHeader(c))), records };
}

// Next free pair id like P01, P02 … given existing records.
export function nextPairId(columns, records, prefix = 'P') {
    const col = findColumn(columns, 'pair_id');
    const used = new Set(col ? records.map((r) => r[col]) : []);
    for (let n = 1; ; n++) {
        const id = `${prefix}${String(n).padStart(2, '0')}`;
        if (!used.has(id)) return id;
    }
}

// Asserts every pair differs in exactly its variable_tested column.
// Returns [{ pairId, fields }] for pairs where other columns diverge.
// ignore: extra columns that may legitimately differ (e.g. notes).
export function checkPairIntegrity(columns, records, { ignore = ['notes'] } = {}) {
    const pairCol = findColumn(columns, 'pair_id');
    if (!pairCol) return [];
    const varCol = findColumn(columns, 'variable_tested');
    const skip = new Set([...TAG_COLUMNS, ...ignore, ...STATE_NAMES].map(normalizeHeader));
    const groups = new Map();
    for (const rec of records) {
        const pid = String(rec[pairCol] ?? '').trim();
        if (!pid) continue;
        if (!groups.has(pid)) groups.set(pid, []);
        groups.get(pid).push(rec);
    }
    const problems = [];
    for (const [pairId, arms] of groups) {
        if (arms.length < 2) continue;
        const tested = new Set(arms.map((r) => normalizeHeader(varCol ? r[varCol] : '')).filter(Boolean));
        const differing = columns.filter((c) => {
            if (skip.has(normalizeHeader(c)) || isQcOutputColumn(c)) return false;
            return new Set(arms.map((r) => String(r[c] ?? '').trim())).size > 1;
        });
        const extra = differing.filter((c) => !tested.has(normalizeHeader(c)));
        if (tested.size > 1) problems.push({ pairId, fields: differing, reason: 'arms name different variable_tested values' });
        else if (!differing.length) problems.push({ pairId, fields: [], reason: 'arms are identical' });
        else if (tested.size && extra.length) problems.push({ pairId, fields: extra, reason: `differs in more than ${[...tested][0]}` });
        else if (!tested.size && differing.length > 1) problems.push({ pairId, fields: differing, reason: 'differs in more than one column' });
    }
    return problems;
}

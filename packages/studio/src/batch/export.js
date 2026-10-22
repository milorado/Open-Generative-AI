// Batch → tracker CSV. Keeps every original column in its original order
// (metadata like pair_id / arm / qc_* included) and writes run state into the
// slate-runner tracker columns: status, job_id, result_url, error, plus
// started_at / finished_at / gen_run. A source that used our aliases
// (request_id, output_url) keeps its own column names.

import { normalizeHeader, STATE_FIELDS, STATE_LOOKUP } from './rows.js';
import { serializeCSV } from './csv.js';

const STATE_ORDER = ['status', 'requestId', 'url', 'error', 'startedAt', 'finishedAt', 'runId'];

// Our statuses → tracker statuses. Not-yet-run rows are blank (eligible to run);
// slate-runner skips everything else except 'failed' under a retry scope.
export function trackerStatus(status) {
    if (!status || status === 'queued') return '';
    return status;
}

function stateValue(field, result) {
    if (!result) return '';
    switch (field) {
        case 'status': return trackerStatus(result.status);
        case 'requestId': return result.requestId || '';
        case 'url': return result.url || '';
        case 'error': return result.status === 'failed' ? result.error || '' : '';
        case 'startedAt': return result.startedAt || '';
        case 'finishedAt': return result.finishedAt || '';
        case 'runId': return result.runId || '';
        default: return '';
    }
}

// columns: string[]; records: [{ [column]: value }]; results[i]: run state for
// records[i] (or null). Returns string[][] (header first).
export function exportRows({ columns, records, results = [], preset }) {
    const header = [...columns];
    const norm = header.map(normalizeHeader);
    const hasId = norm.includes('id');
    const hasModel = norm.includes('model');
    const present = new Set(norm.map((n) => STATE_LOOKUP[n]).filter(Boolean));
    const lead = [...(hasId ? [] : ['id']), ...(hasModel || !preset ? [] : ['model'])];
    const tail = STATE_ORDER.filter((f) => !present.has(f)).map((f) => STATE_FIELDS[f][0]);

    const pad = String(records.length).length < 3 ? 3 : String(records.length).length;
    const out = [[...lead, ...header, ...tail]];
    records.forEach((record, i) => {
        const result = results[i] || null;
        const row = [];
        const fallbackId = `${preset?.id || 'row'}-${String(i + 1).padStart(pad, '0')}`;
        if (!hasId) row.push(fallbackId);
        if (!hasModel && preset) row.push(preset.model);
        header.forEach((col, c) => {
            const field = STATE_LOOKUP[norm[c]];
            if (field) row.push(stateValue(field, result));
            else if (norm[c] === 'id') row.push(String(record[col] ?? '').trim() || fallbackId);
            else row.push(record[col] ?? '');
        });
        for (const name of tail) row.push(stateValue(STATE_LOOKUP[name], result));
        out.push(row);
    });
    return out;
}

export const exportCSV = (opts, csvOptions) => serializeCSV(exportRows(opts), csvOptions);

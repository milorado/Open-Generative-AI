// Maps a batch table (columns + records) onto a preset: which column feeds a
// slot, a media input, an override or the prompt, and which columns are
// tracker state or passthrough metadata (pair_id, arm, hypothesis, qc_* ...).
//
// Column contract (header names are matched case-insensitively; spaces and
// dashes count as underscores):
//   id                       row id / tracker join key (generated on export if absent)
//   <slot key>               a preset slot value
//   <media key>, <key>_url   media URL(s); several separated by '|' (<key>_url
//                            when a slot shares the key)
//   aspect_ratio | aspect, duration | duration_sec, resolution,
//   any other key in the model's catalog inputs   → run override
//   gen_prompt | prompt      prompt sent verbatim instead of the template
//   cast                     cast member names ('|' or ',' between them) whose
//                            faces and voices join the row (reference presets;
//                            ../batch/cast.js)
//   voice_register | voice   which voice bed the row's cast sends (calm, urgent …)
//   status, job_id | request_id, result_url | output_url, error,
//   started_at, finished_at, gen_run              → tracker state (read on import, rewritten on export)
//   anything else            passthrough metadata, preserved in export
// A slot or media key wins over the same-named override/reserved column.

import { gatewayModels } from '../models.js';
import { buildPresetParams } from '../presets/runPreset.js';

export const normalizeHeader = (name) => String(name ?? '').trim().toLowerCase().replace(/[\s-]+/g, '_');

const OVERRIDE_ALIASES = { aspect: 'aspect_ratio', duration_sec: 'duration' };
const STANDARD_OVERRIDES = ['aspect_ratio', 'duration', 'resolution'];
// Inputs the preset itself fills (prompt / reference images), not overridable per row.
const NON_OVERRIDE_INPUTS = new Set(['prompt', 'text', 'images_list']);
const PROMPT_COLUMNS = new Set(['gen_prompt', 'prompt']);
const CAST_COLUMN = 'cast';
const REGISTER_COLUMNS = new Set(['voice_register', 'voice']);

// Tracker state columns (slate-runner names first, our aliases after).
export const STATE_FIELDS = {
    status: ['status'],
    requestId: ['job_id', 'request_id'],
    url: ['result_url', 'output_url'],
    error: ['error'],
    startedAt: ['started_at'],
    finishedAt: ['finished_at'],
    runId: ['gen_run'],
};
export const STATE_LOOKUP = Object.fromEntries(
    Object.entries(STATE_FIELDS).flatMap(([field, names]) => names.map((n) => [n, field])),
);

export function overrideKeys(preset) {
    const model = gatewayModels[preset.model];
    const keys = new Set(STANDARD_OVERRIDES);
    for (const key of Object.keys(model?.inputs || {})) if (!NON_OVERRIDE_INPUTS.has(key)) keys.add(key);
    return [...keys];
}

// A media input's column: its key, or <key>_url when a slot has the same key
// (slots and media are separate namespaces in a preset, columns are not).
export function mediaColumn(preset, key) {
    const clash = (preset.slots || []).some((s) => s.key.toLowerCase() === key.toLowerCase());
    return clash ? `${key}_url` : key;
}

// The header a CSV for this preset should start with.
export function expectedColumns(preset) {
    return [
        'id',
        ...(preset.slots || []).map((s) => s.key),
        ...(preset.media || []).map((m) => mediaColumn(preset, m.key)),
    ];
}

// A one-row template CSV body (header + defaults), as string[][].
export function templateRows(preset) {
    const header = expectedColumns(preset);
    const example = header.map((col) => {
        if (col === 'id') return `${preset.id}-001`;
        const slot = (preset.slots || []).find((s) => s.key === col);
        if (slot) return slot.default ?? slot.placeholder ?? '';
        return 'https://…';
    });
    return [header, example];
}

// Classifies each column: { column, role, key }.
// role: 'id' | 'slot' | 'media' | 'override' | 'prompt' | 'state' | 'meta'
export function planColumns(preset, columns) {
    const slotKeys = new Map((preset.slots || []).map((s) => [s.key.toLowerCase(), s.key]));
    const mediaKeys = new Map((preset.media || []).map((m) => [m.key.toLowerCase(), m.key]));
    const overrides = new Set(overrideKeys(preset));
    const claimed = new Set();
    return columns.map((column) => {
        const norm = normalizeHeader(column);
        const claim = (role, key) => {
            const tag = `${role}:${key}`;
            if (claimed.has(tag)) return { column, role: 'meta', key: norm, duplicateOf: key };
            claimed.add(tag);
            return { column, role, key };
        };
        if (slotKeys.has(norm)) return claim('slot', slotKeys.get(norm));
        if (mediaKeys.has(norm)) return claim('media', mediaKeys.get(norm));
        if (norm.endsWith('_url') && mediaKeys.has(norm.slice(0, -4))) return claim('media', mediaKeys.get(norm.slice(0, -4)));
        if (norm === 'id') return claim('id', 'id');
        if (PROMPT_COLUMNS.has(norm)) return claim('prompt', 'prompt');
        if (norm === CAST_COLUMN && !slotKeys.has(norm) && !mediaKeys.has(norm)) return claim('cast', 'cast');
        if (REGISTER_COLUMNS.has(norm) && !slotKeys.has(norm) && !mediaKeys.has(norm)) return claim('register', 'register');
        if (STATE_LOOKUP[norm]) return claim('state', STATE_LOOKUP[norm]);
        const override = OVERRIDE_ALIASES[norm] || norm;
        if (overrides.has(override)) return claim('override', override);
        return { column, role: 'meta', key: norm };
    });
}

export const splitUrls = (value) => String(value ?? '').split('|').map((s) => s.trim()).filter(Boolean);
const isUrl = (s) => /^https?:\/\/\S+$/i.test(s);

const SINGLE_MEDIA_TARGETS = new Set(['image_url', 'last_image', 'video_url', 'audio_url']);

function coerceOverride(key, raw, modelInput) {
    const value = String(raw).trim();
    // A word the enum lists as-is ('auto' among numeric durations) is taken verbatim.
    if (modelInput?.enum?.some((v) => typeof v === 'string' && v.toLowerCase() === value.toLowerCase() && !Number.isFinite(Number(v)))) {
        return { value: modelInput.enum.find((v) => typeof v === 'string' && v.toLowerCase() === value.toLowerCase()) };
    }
    const type = modelInput?.type || (key === 'duration' ? 'int' : 'string');
    let out = value;
    if (type === 'int' || type === 'float') {
        const n = Number(value.replace(/s$/i, ''));
        if (!Number.isFinite(n) || (type === 'int' && !Number.isInteger(n))) return { error: `${key} must be a number, got "${value}"` };
        if (modelInput?.minValue !== undefined && n < modelInput.minValue) return { error: `${key} must be ≥ ${modelInput.minValue}` };
        if (modelInput?.maxValue !== undefined && n > modelInput.maxValue) return { error: `${key} must be ≤ ${modelInput.maxValue}` };
        out = n;
    } else if (type === 'boolean') {
        if (/^(true|1|yes|y)$/i.test(value)) out = true;
        else if (/^(false|0|no|n)$/i.test(value)) out = false;
        else return { error: `${key} must be true or false, got "${value}"` };
    }
    if (modelInput?.enum && !modelInput.enum.map(String).includes(String(out))) {
        return { error: `${key} "${value}" is not supported (${modelInput.enum.join(', ')})` };
    }
    return { value: out };
}

// Restores a row's run state from tracker columns. In-flight rows can't be
// re-polled from here, so they come back as failed rather than resubmitted.
export function stateFromRecord(state) {
    const status = String(state.status || '').trim().toLowerCase();
    const base = {
        requestId: state.requestId || null,
        url: state.url || null,
        error: state.error || null,
        startedAt: state.startedAt || null,
        finishedAt: state.finishedAt || null,
        runId: state.runId || null,
    };
    if (!status || status === 'ready') return null;
    if (status === 'done') return { ...base, status: 'done', error: null };
    if (status === 'failed') return { ...base, status: 'failed', error: base.error || 'failed' };
    if (status === 'cancelled') return { ...base, status: 'cancelled' };
    if (status === 'pending') return { ...base, status: 'pending' };
    if (status === 'queued' || status === 'running') {
        return {
            ...base,
            status: 'failed',
            error: `interrupted while ${status}${base.requestId ? ` (request ${base.requestId})` : ''}; check it before retrying`,
        };
    }
    return { ...base, status: 'failed', error: `unknown status "${status}"` };
}

// Turns one record into a run spec and validates it with buildPresetParams.
// Returns { slots, media, overrides, prompt, id, meta, state, params, errors, warnings }.
export function recordToRun(preset, plan, record) {
    const model = gatewayModels[preset.model];
    const slots = {};
    const media = {};
    const overrides = {};
    const meta = {};
    const state = {};
    const errors = [];
    const warnings = [];
    let prompt = '';
    let id = '';
    let cast = [];
    let voiceRegister = '';

    for (const col of plan) {
        const raw = record[col.column] ?? '';
        const value = String(raw);
        switch (col.role) {
            case 'id':
                id = value.trim();
                break;
            case 'slot': {
                if (value.trim() === '') break;
                slots[col.key] = value;
                const def = preset.slots.find((s) => s.key === col.key);
                if (def.options && !def.options.includes(value)) warnings.push(`${def.label} "${value}" is not a preset option`);
                break;
            }
            case 'media': {
                const urls = splitUrls(value);
                if (!urls.length) break;
                const def = preset.media.find((m) => m.key === col.key);
                const bad = urls.filter((u) => !isUrl(u));
                if (bad.length) errors.push(`${def.label}: not a URL (${bad[0]})`);
                if (urls.length > 1 && SINGLE_MEDIA_TARGETS.has(def.maps)) errors.push(`${def.label} takes one URL, got ${urls.length}`);
                media[col.key] = urls.length === 1 ? urls[0] : urls;
                break;
            }
            case 'override': {
                if (value.trim() === '') break;
                const input = model?.inputs?.[col.key];
                const res = coerceOverride(col.key, value, input);
                if (res.error) errors.push(res.error);
                else overrides[col.key] = res.value;
                if (!input && !res.error) warnings.push(`${preset.model} may ignore ${col.key}`);
                break;
            }
            case 'prompt':
                prompt = value.trim();
                break;
            case 'cast':
                cast = value.split(/[|,]/).map((s) => s.trim()).filter(Boolean);
                if (cast.length && preset.kind !== 'reference') warnings.push('cast needs a reference-to-video preset; this one sends no faces or voices');
                break;
            case 'register':
                voiceRegister = value.trim().toLowerCase();
                break;
            case 'state':
                if (value.trim() !== '') state[col.key] = value.trim();
                break;
            default:
                meta[col.column] = value;
                if (col.key === 'model' && value.trim() && value.trim() !== preset.model) {
                    warnings.push(`model column says ${value.trim()}; this preset runs ${preset.model}`);
                }
        }
    }

    for (const slot of preset.slots || []) {
        if (prompt) break;
        if (slots[slot.key] === undefined && !slot.default) warnings.push(`${slot.label} is empty`);
    }

    let params = null;
    try {
        params = buildPresetParams(preset, { slots, media, overrides });
        if (prompt) params.prompt = prompt;
        if (!params.prompt && preset.template) errors.push('Prompt is empty');
    } catch (err) {
        errors.push(err.message);
    }
    return { id, slots, media, overrides, prompt, cast, voiceRegister, meta, state: stateFromRecord(state), params, errors, warnings };
}

// Whole-table mapping. records: [{ [column]: value }].
export function tableToRuns(preset, columns, records) {
    const plan = planColumns(preset, columns);
    const runs = records.map((record, index) => ({ index, ...recordToRun(preset, plan, record) }));
    const warnings = [];
    for (const col of plan) {
        if (col.duplicateOf) warnings.push(`Column "${col.column}" duplicates ${col.duplicateOf}; kept as metadata`);
    }
    const ids = new Map();
    for (const run of runs) {
        if (!run.id) continue;
        if (ids.has(run.id)) run.errors.push(`Duplicate id ${run.id} (also row ${ids.get(run.id) + 1})`);
        else ids.set(run.id, run.index);
    }
    return { plan, runs, warnings };
}

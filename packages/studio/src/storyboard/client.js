// Storyboard studio logic (no React): the planner call (/api/storyboard),
// which model and params each panel's sketch / key frame / animation uses,
// rough cost estimates, board grouping, reload recovery and the JSON /
// shotlist CSV exports. Prompts and the format itself live in schema.js.

import { ASPECTS, SHOTS, ANGLES, MOVES, isBranchMap, filmableNodes, sketchPrompt, renderPrompt, animatePrompt } from './schema.js';
import {
    getModelById,
    getI2IModelById,
    getI2VModelById,
    getAspectRatiosForI2VModel,
    getDurationsForI2VModel,
    getResolutionsForI2VModel,
    referenceModels,
} from '../models.js';
import { serializeCSV } from '../batch/csv.js';
import { castReference } from '../cast/reference.js';
import { trustState } from '../cast/voice.js';

export const PLANNER_URL = '/api/storyboard';
export const SKETCH_MODEL_REFS = 'flux-2-klein-edit'; // i2i, up to 4 reference images
export const SKETCH_MODEL_TEXT = 'flux-2-klein'; // t2i, panels with no character sheets
export const MAX_SKETCH_REFS = 4;
export const RENDER_MODELS = ['nano-banana-2.1-edit', 'nano-banana-pro-edit'];
export const DEFAULT_RENDER_MODEL = 'nano-banana-2.1-edit';
export const DEFAULT_ANIMATE_MODEL = 'seedance-2.0-fast-i2v';
// Animate with the cast's faces and voices (Seedance 2.5 Reference): the panel
// frame goes in as @Image1, a reference, not a locked start frame.
export const REFERENCE_ANIMATE_MODEL = 'seedance-2.5-reference';
export const isAnimateModel = (id) => id === REFERENCE_ANIMATE_MODEL || Boolean(getI2VModelById(id));
export const MAX_PANELS_LIMIT = 60;

// ── Planner ──────────────────────────────────────────────────────────────────

export class PlannerError extends Error {
    constructor(message, status) {
        super(message);
        this.name = 'PlannerError';
        this.status = status;
    }
}

const clampInt = (value, min, max, fallback) => {
    const n = Math.round(Number(value));
    return Number.isFinite(n) ? Math.min(max, Math.max(min, n)) : fallback;
};

// GET /api/storyboard → { available, reason? }. Never throws: a missing route
// (404) or a network error just means "no planner here".
export async function checkPlanner({ fetchImpl = globalThis.fetch } = {}) {
    try {
        const res = await fetchImpl(PLANNER_URL);
        if (res.status === 404) return { available: false, reason: 'The storyboard planner is not installed on this server.' };
        const data = await res.json().catch(() => null);
        if (!res.ok || !data) return { available: false, reason: `Planner check failed (${res.status}).` };
        if (data.available) return { available: true };
        return { available: false, reason: 'The storyboard planner needs ANTHROPIC_API_KEY on the server.' };
    } catch {
        return { available: false, reason: 'Could not reach the storyboard planner.' };
    }
}

// The POST body. source may be plot text, a branch-map JSON string or a
// parsed branch map (sent as compact JSON).
export function plannerRequest({ source, characters = [], aspect_ratio, panels_per_node, max_panels } = {}) {
    const text = typeof source === 'string' ? source.trim() : source && typeof source === 'object' ? JSON.stringify(source) : '';
    if (!text) throw new PlannerError('Write a plot or load a branch map first.', 400);
    return {
        source: text,
        characters: characters
            .filter((c) => String(c?.name ?? '').trim())
            .map((c) => ({ name: String(c.name).trim(), description: String(c.description ?? '').trim() })),
        aspect_ratio: ASPECTS.includes(aspect_ratio) ? aspect_ratio : ASPECTS[0],
        panels_per_node: clampInt(panels_per_node, 1, 4, 2),
        max_panels: clampInt(max_panels, 1, MAX_PANELS_LIMIT, 24),
    };
}

const PLANNER_STATUS_TEXT = {
    400: 'The planner rejected the request',
    402: 'Not planned: the spend cap',
    404: 'The storyboard planner is not installed on this server',
    422: 'The planner could not turn this into a valid storyboard',
    429: 'The planner is busy',
    502: 'The planner failed upstream',
    503: 'The storyboard planner is not configured on the server',
    504: 'The storyboard planner timed out',
};

// POST /api/storyboard { ..., estimate: true } → what planning would cost and
// whether today's spend cap allows it, before anything is sent to Claude:
// { usd, max_usd, allowed, error? }. Never throws (AbortError aside): null when
// there is nothing to price yet or the server can't say.
export async function estimatePlan(input, { fetchImpl = globalThis.fetch, signal } = {}) {
    let body;
    try {
        body = plannerRequest(input);
    } catch {
        return null;
    }
    try {
        const res = await fetchImpl(PLANNER_URL, {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({ ...body, estimate: true }),
            signal,
        });
        const data = await res.json().catch(() => null);
        if (!res.ok || !Number.isFinite(data?.estimate?.usd)) return null;
        return {
            usd: data.estimate.usd,
            max_usd: Number.isFinite(data.estimate.max_usd) ? data.estimate.max_usd : data.estimate.usd,
            allowed: data.spend?.allowed !== false,
            ...(data.spend?.error ? { error: data.spend.error } : {}),
        };
    } catch (err) {
        if (err?.name === 'AbortError') throw err;
        return null;
    }
}

// "≈ $0.08" or "≈ $0.08–$0.17" (the second figure: with a repair round).
export function formatPlanEstimate(estimate) {
    if (!estimate) return '';
    const usd = (v) => (v > 0 && v < 0.01 ? '<$0.01' : `$${v.toFixed(2)}`);
    const low = usd(estimate.usd);
    const high = usd(estimate.max_usd ?? estimate.usd);
    return low === high ? `≈ ${low}` : `≈ ${low}–${high}`;
}

// POST /api/storyboard → normalized Storyboard. Throws PlannerError (with
// .status) on any failure; an AbortError from `signal` is rethrown as-is.
// onCost({ usd }) gets what the Claude calls actually cost, when the server says.
export async function planStoryboard(input, { fetchImpl = globalThis.fetch, signal, onCost } = {}) {
    const body = plannerRequest(input);
    let res;
    try {
        res = await fetchImpl(PLANNER_URL, {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify(body),
            signal,
        });
    } catch (err) {
        if (err?.name === 'AbortError') throw err;
        throw new PlannerError('Could not reach the storyboard planner.', 0);
    }
    const data = await res.json().catch(() => null);
    if (Number.isFinite(data?.cost?.usd)) onCost?.(data.cost);
    if (!res.ok) {
        const base = PLANNER_STATUS_TEXT[res.status] || `Planner request failed (${res.status})`;
        // 422 also lists what failed validation (after the server's repair round).
        const detail = [data?.error, ...(Array.isArray(data?.errors) ? data.errors.slice(0, 5) : [])].filter(Boolean).join('; ');
        throw new PlannerError(detail ? `${base}: ${detail}` : `${base}.`, res.status);
    }
    if (!data?.storyboard) throw new PlannerError(data?.error || 'The planner returned no storyboard.', res.status);
    return normalizeStoryboard(data.storyboard);
}

// ── Storyboard shape ─────────────────────────────────────────────────────────

const text = (v) => (v === null || v === undefined ? '' : String(v));

// Fills gaps so the editor always has every field. Values that are present but
// wrong (an unknown shot, a 30s duration) are kept for validateStoryboard to report.
export function normalizeStoryboard(sb) {
    if (!sb || typeof sb !== 'object' || Array.isArray(sb)) throw new Error('Not a storyboard object');
    const panels = [];
    for (const raw of Array.isArray(sb.panels) ? sb.panels : []) {
        if (!raw || typeof raw !== 'object') continue;
        const panel = normalizePanel(raw);
        if (!panel.id) panel.id = nextPanelId(panels);
        panels.push(panel);
    }
    return {
        title: text(sb.title).trim() || 'Untitled storyboard',
        aspect_ratio: ASPECTS.includes(sb.aspect_ratio) ? sb.aspect_ratio : ASPECTS[0],
        characters: (Array.isArray(sb.characters) ? sb.characters : [])
            .filter((c) => c && text(c.name).trim())
            .map((c) => ({ name: text(c.name).trim(), description: text(c.description) })),
        panels,
    };
}

export function normalizePanel(p = {}) {
    const lens = Number(p.lens);
    const duration = Number(p.duration_sec);
    return {
        id: text(p.id).trim(),
        node_id: text(p.node_id).trim() || null,
        scene: text(p.scene),
        shot: text(p.shot) || 'medium',
        angle: text(p.angle) || 'eye level',
        move: text(p.move) || 'static',
        lens: Number.isFinite(lens) && p.lens !== '' && p.lens !== null ? lens : 47,
        characters: (Array.isArray(p.characters) ? p.characters : [])
            .filter((c) => c && text(c.name).trim())
            .map((c) => ({ name: text(c.name).trim(), pose: text(c.pose), expression: text(c.expression) })),
        setting: text(p.setting),
        action: text(p.action),
        dialogue: (Array.isArray(p.dialogue) ? p.dialogue : [])
            .filter((d) => d && (text(d.speaker) || text(d.line)))
            .map((d) => ({ speaker: text(d.speaker), line: text(d.line) })),
        sfx: text(p.sfx),
        duration_sec: Number.isFinite(duration) && p.duration_sec !== '' && p.duration_sec !== null ? duration : 5,
    };
}

export function nextPanelId(panels = []) {
    const ids = new Set(panels.map((p) => p.id));
    let n = panels.reduce((max, p) => {
        const m = /^P(\d+)$/.exec(p.id || '');
        return m ? Math.max(max, Number(m[1])) : max;
    }, 0) + 1;
    while (ids.has(`P${n}`)) n++;
    return `P${n}`;
}

export function newPanel(panels = [], partial = {}) {
    return normalizePanel({
        shot: SHOTS[3],
        angle: ANGLES[0],
        move: MOVES[0],
        lens: 47,
        duration_sec: 5,
        ...partial,
        id: partial.id || nextPanelId(panels),
    });
}

// Copy inserted right after the original, with a fresh id.
export function duplicatePanel(panels, id) {
    const i = panels.findIndex((p) => p.id === id);
    if (i < 0) return panels;
    const copy = { ...deepCopy(panels[i]), id: nextPanelId(panels) };
    return [...panels.slice(0, i + 1), copy, ...panels.slice(i + 1)];
}

export function movePanel(panels, id, delta) {
    const i = panels.findIndex((p) => p.id === id);
    const j = i + delta;
    if (i < 0 || j < 0 || j >= panels.length) return panels;
    const out = [...panels];
    [out[i], out[j]] = [out[j], out[i]];
    return out;
}

function deepCopy(value) {
    return JSON.parse(JSON.stringify(value));
}

// Splits validateStoryboard's list into board-level and per-panel problems.
export function groupProblems(errors = []) {
    const board = [];
    const panels = {};
    for (const e of errors) {
        const m = /^panel (.*?): (.*)$/.exec(e);
        if (m) (panels[m[1]] ||= []).push(m[2]);
        else board.push(e);
    }
    return { board, panels };
}

// Panels in reading order, grouped by consecutive node_id (branch maps) or
// scene (plain plots). [{ key, label, scene, panels }]
export function boardGroups(panels = []) {
    const byNode = panels.some((p) => p.node_id);
    const groups = [];
    for (const p of panels) {
        const key = byNode ? p.node_id || '—' : p.scene.trim() || '—';
        const last = groups[groups.length - 1];
        if (last && last.key === key) last.panels.push(p);
        else groups.push({ key, label: byNode ? p.node_id || 'No node' : p.scene.trim() || 'Untitled scene', scene: byNode ? p.scene : '', panels: [p] });
    }
    return groups;
}

// ── Sources ──────────────────────────────────────────────────────────────────

export function parseJSONText(raw) {
    const s = text(raw).trim();
    if (!s) return { value: null, error: null };
    try {
        return { value: JSON.parse(s), error: null };
    } catch (err) {
        return { value: null, error: `Not valid JSON: ${err.message}` };
    }
}

export function branchMapSummary(map) {
    if (!isBranchMap(map)) return null;
    return {
        title: text(map.title || map.scenario).trim() || 'Untitled scenario',
        total: map.nodes.length,
        filmable: filmableNodes(map).length,
        characters: (Array.isArray(map.characters) ? map.characters : []).map((c) => text(c?.name).trim()).filter(Boolean),
    };
}

// ── Cast and character sheets ────────────────────────────────────────────────

const nameKey = (name) => text(name).trim().toLowerCase();

// sheets: { name: url } | Map | [{ name, url | sheetUrl | sheet_url }] → Map(key → { name, url })
export function sheetMap(sheets) {
    const out = new Map();
    const add = (name, url) => {
        if (nameKey(name) && url) out.set(nameKey(name), { name: text(name).trim(), url });
    };
    if (!sheets) return out;
    if (sheets instanceof Map) for (const [name, url] of sheets) add(name, typeof url === 'string' ? url : url?.url);
    else if (Array.isArray(sheets)) for (const s of sheets) add(s?.name, s?.url || s?.sheetUrl || s?.sheet_url);
    else for (const [name, url] of Object.entries(sheets)) add(name, url);
    return out;
}

// Character sheets of the characters in this panel, in panel order, one per
// person, at most `max`.
export function panelSheets(panel, sheets, max = MAX_SKETCH_REFS) {
    const map = sheetMap(sheets);
    const out = [];
    const seen = new Set();
    for (const c of panel?.characters || []) {
        const k = nameKey(c.name);
        if (seen.has(k) || !map.has(k)) continue;
        seen.add(k);
        out.push(map.get(k));
        if (out.length >= max) break;
    }
    return out;
}

// "Image 2 is Maya's character sheet; image 3 is Dev's character sheet."
function refLegend(refs, firstIndex) {
    if (!refs.length) return '';
    const parts = refs.map((r, i) => `image ${firstIndex + i} is ${r.name}'s character sheet`);
    const sentence = parts.join('; ');
    return `${sentence.charAt(0).toUpperCase()}${sentence.slice(1)}.`;
}

// The studio cast → Storyboard.characters.
export function castToCharacters(cast = []) {
    return cast
        .filter((c) => text(c?.name).trim())
        .map((c) => ({ name: text(c.name).trim(), description: text(c.description).trim() }));
}

// Merges storyboard/branch-map characters into the cast: existing names keep
// their sheet (and description unless empty), new names are appended.
export function mergeCast(cast = [], characters = [], makeUid = () => Math.random().toString(36).slice(2, 10)) {
    const out = cast.map((c) => ({ ...c }));
    for (const ch of characters) {
        const name = text(ch?.name).trim();
        if (!name) continue;
        const existing = out.find((c) => nameKey(c.name) === nameKey(name));
        // From the Library cast: its voice and the face's trusted original.
        const fromLibrary = {};
        for (const key of ['voiceUrl', 'voiceSeconds', 'voiceBeds', 'faceOriginal']) if (ch[key]) fromLibrary[key] = ch[key];
        if (existing) {
            if (!text(existing.description).trim() && ch.description) existing.description = text(ch.description);
            if (!existing.sheetUrl && (ch.sheetUrl || ch.sheet_url)) existing.sheetUrl = ch.sheetUrl || ch.sheet_url;
            for (const [key, value] of Object.entries(fromLibrary)) if (!existing[key]) existing[key] = value;
        } else {
            out.push({ uid: makeUid(), name, description: text(ch.description), sheetUrl: ch.sheetUrl || ch.sheet_url || '', ...fromLibrary });
        }
    }
    return out;
}

// ── Generation params ────────────────────────────────────────────────────────

// The aspect a model takes for `wanted`: itself if listed, else the model's
// follow-the-input value ('auto' / 'adaptive'), else undefined (don't send).
function supportedAspect(values, wanted) {
    if (!values?.length) return undefined;
    if (wanted && values.includes(wanted)) return wanted;
    return values.find((v) => v === 'auto' || v === 'adaptive');
}

// Which model draws this panel and with what. With character sheets for anyone
// in the panel → flux-2-klein-edit + images_list (max 4); otherwise flux-2-klein.
// → { kind: 'i2i' | 't2i', model, refs: [names], params } — params go straight
// to generateI2I / generateImage.
export function pickSketchCall(panel, storyboard = {}, sheets) {
    const refs = panelSheets(panel, sheets, MAX_SKETCH_REFS);
    const prompt = sketchPrompt(panel, storyboard);
    if (refs.length) {
        const model = SKETCH_MODEL_REFS;
        const params = { model, prompt: `${refLegend(refs, 1)} ${prompt}`, images_list: refs.map((r) => r.url) };
        const aspect = supportedAspect(getI2IModelById(model)?.inputs?.aspect_ratio?.enum, storyboard.aspect_ratio);
        if (aspect) params.aspect_ratio = aspect;
        return { kind: 'i2i', model, refs: refs.map((r) => r.name), params };
    }
    const model = SKETCH_MODEL_TEXT;
    const params = { model, prompt };
    const aspect = supportedAspect(getModelById(model)?.inputs?.aspect_ratio?.enum, storyboard.aspect_ratio);
    if (aspect) params.aspect_ratio = aspect;
    return { kind: 't2i', model, refs: [], params };
}

// Sketch + the panel's character sheets → a finished key frame (generateI2I).
// options: { model, aspect_ratio, resolution } — each sent only if the model takes it.
export function buildRenderParams(panel, sketchUrl, sheets, { model = DEFAULT_RENDER_MODEL, aspect_ratio, resolution } = {}) {
    const info = getI2IModelById(model);
    if (!info) throw new Error(`Unknown render model ${model}`);
    if (!sketchUrl) throw new Error('Draw the panel before rendering a frame');
    const refs = panelSheets(panel, sheets, Math.max(0, (info.maxImages || 1) - 1));
    const legend = refLegend(refs, 2);
    const params = {
        model,
        prompt: legend ? `${renderPrompt(panel)} ${legend}` : renderPrompt(panel),
        images_list: [sketchUrl, ...refs.map((r) => r.url)],
    };
    const aspect = supportedAspect(info.inputs?.aspect_ratio?.enum, aspect_ratio);
    if (aspect_ratio && aspect) params.aspect_ratio = aspect;
    if (resolution && info.inputs?.resolution?.enum?.includes(resolution)) params.resolution = resolution;
    return params;
}

// Nearest allowed duration; a tie goes to the longer one so the action fits.
export function snapDuration(value, allowed = []) {
    // Words such as 'auto' are not distances; snap among the numbers only.
    allowed = allowed.filter((a) => typeof a === 'number' && Number.isFinite(a));
    if (!allowed.length) return undefined;
    const v = Number(value);
    if (!Number.isFinite(v)) return allowed[0];
    let best = allowed[0];
    for (const a of allowed) {
        const d = Math.abs(a - v);
        const bd = Math.abs(best - v);
        if (d < bd || (d === bd && a > best)) best = a;
    }
    return best;
}

// First frame for animation: the rendered key frame if there is one, else the
// sketch (which makes the video sketch-style too). entry = the panel's media.
export function pickFirstFrame(entry = {}) {
    if (entry.frame?.url) return { url: entry.frame.url, source: 'frame', note: null };
    if (entry.sketch?.url) {
        return { url: entry.sketch.url, source: 'sketch', note: 'No rendered frame yet: the sketch is the first frame, so the video will look like an animated sketch. Render a frame first for a finished look.' };
    }
    return { url: null, source: null, note: 'Draw the panel (or render a frame) before animating it.' };
}

// Image-to-video params (generateI2V). Duration snaps to what the model
// allows; aspect_ratio / resolution are sent only when the model takes them.
// options: { model, firstFrameUrl, prompt (edited; default animatePrompt), resolution }
export function buildAnimateParams(panel, storyboard = {}, { model = DEFAULT_ANIMATE_MODEL, firstFrameUrl, prompt, resolution } = {}) {
    const info = getI2VModelById(model);
    if (!info) throw new Error(`Unknown image-to-video model ${model}`);
    if (!firstFrameUrl) throw new Error('No first frame: draw the panel first');
    const params = { model, prompt: text(prompt).trim() || animatePrompt(panel), image_url: firstFrameUrl };

    const durations = getDurationsForI2VModel(model);
    if (durations.length) params.duration = snapDuration(panel.duration_sec, durations);

    // getAspectRatiosForI2VModel falls back to a default list for models with
    // no aspect input (Kling): only ask it when the model declares one.
    if (info.inputs?.aspect_ratio) {
        const aspect = supportedAspect(getAspectRatiosForI2VModel(model), storyboard.aspect_ratio);
        if (aspect) params.aspect_ratio = aspect;
    }

    const resolutions = getResolutionsForI2VModel(model);
    if (resolutions.length) {
        params.resolution = resolutions.includes(resolution) ? resolution : info.inputs.resolution.default ?? resolutions[0];
    }
    return params;
}

// The storyboard cast in castReference()'s member shape. A face whose BytePlus
// original is under 24 h old is sent as that original (the trusted form).
export function storyboardCastMembers(cast = [], now = Date.now()) {
    return cast
        .filter((c) => text(c?.name).trim())
        .map((c) => {
            const name = text(c.name).trim();
            const trust = c.faceOriginal?.original
                ? { ...c.faceOriginal, ageMs: Math.max(0, now - c.faceOriginal.at), state: trustState(c.faceOriginal.at, now) }
                : null;
            const refs = [];
            if (trust?.state === 'fresh') refs.push({ itemId: c.uid, url: trust.original, trust });
            else if (c.sheetUrl) refs.push({ itemId: c.uid, url: c.sheetUrl, ...(trust ? { trust } : {}) });
            const seconds = Number(c.voiceSeconds);
            const asSeconds = (s) => (Number.isFinite(Number(s)) && Number(s) > 0 ? Number(s) : null);
            // Library beds by register ([{ register, url, seconds }]); voiceUrl is the default one.
            const beds = Array.isArray(c.voiceBeds) && c.voiceBeds.length
                ? c.voiceBeds.filter((b) => b?.url).map((b, i) => ({ itemId: `${c.uid}-voice-${i}`, url: b.url, seconds: asSeconds(b.seconds), register: b.register || null }))
                : [];
            return {
                id: name.toLowerCase(),
                name,
                kind: 'character',
                notes: text(c.description).trim(),
                refs,
                voice: c.voiceUrl ? { itemId: `${c.uid}-voice`, url: c.voiceUrl, seconds: Number.isFinite(seconds) && seconds > 0 ? seconds : null, register: null } : (beds[0] || null),
                voices: beds,
            };
        });
}

/**
 * Reference-to-video params for a panel (generateMarketingStudioAd): the
 * panel frame as @Image1, then each panel character's face as @Image2… and
 * voice as @Video1…, with every one of their lines tagged
 * "(ensure the voice matches @VideoN)". Returns { params, plan }.
 * Untested on the real model: whether a frame plus a voice reference in one
 * request holds the frame's composition (docs/cast.md).
 */
export function buildReferenceAnimateParams(panel, storyboard = {}, { cast = [], firstFrameUrl, prompt, resolution, draft = false, register = null, now = Date.now() } = {}) {
    const info = referenceModels.find((m) => m.id === REFERENCE_ANIMATE_MODEL);
    if (!firstFrameUrl) throw new Error('No first frame: draw the panel first');
    const base = text(prompt).trim() || animatePrompt(panel);
    const picked = (panel.characters || []).map((c) => c.name).filter(Boolean);
    const plan = castReference(base, storyboardCastMembers(cast, now), { picked, images: 1, register, now });
    const lead = "@Image1 is this shot's storyboard frame: match its framing, composition, setting and light.";
    const params = {
        model: REFERENCE_ANIMATE_MODEL,
        prompt: `${lead}

${plan.prompt}`,
        images_list: [firstFrameUrl, ...plan.imageRefs.map((r) => r.url)],
    };
    if (plan.voiceRefs.length) params.video_files = plan.voiceRefs.map((v) => v.url);
    params.duration = snapDuration(panel.duration_sec, info.inputs.duration.enum);
    const aspect = supportedAspect(info.inputs.aspect_ratio.enum, storyboard.aspect_ratio);
    if (aspect) params.aspect_ratio = aspect;
    const resolutions = info.inputs.resolution.enum;
    params.resolution = resolutions.includes(resolution) ? resolution : info.inputs.resolution.default;
    if (draft) params.draft = true;
    return { params, plan };
}

// ── Cost (rough estimates, not billing) ─────────────────────────────────────

export const COST_ESTIMATES = {
    sketch: 0.02, // flux-2-klein(-edit) at ~$0.011/MP of input + output
    render: { 'nano-banana-2.1-edit': 0.044, 'nano-banana-pro-edit': 0.15 },
};

export function formatUsd(n) {
    const v = Number(n) || 0;
    return `$${v > 0 && v < 0.1 ? String(Number(v.toFixed(3))) : v.toFixed(2)}`;
}

// → { usd, sketches, renders, label: '≈ $0.24 (rough estimate)' }
export function estimateCost({ sketches = 0, renders = 0, renderModel = DEFAULT_RENDER_MODEL } = {}) {
    const each = COST_ESTIMATES.render[renderModel] ?? COST_ESTIMATES.render[DEFAULT_RENDER_MODEL];
    const usd = Math.round((sketches * COST_ESTIMATES.sketch + renders * each) * 1000) / 1000;
    return { usd, sketches, renders, label: `≈ ${formatUsd(usd)} (rough estimate)` };
}

// ── Jobs: concurrency and reload recovery ────────────────────────────────────

// Runs worker(item) over items, `concurrency` at a time, in order. Never
// rejects: → [{ ok, value } | { ok: false, error }]. shouldStop() is checked
// before each start (in-flight work always finishes).
export async function runPool(items, concurrency, worker, { shouldStop = () => false } = {}) {
    const results = new Array(items.length);
    let next = 0;
    const lane = async () => {
        while (next < items.length && !shouldStop()) {
            const i = next++;
            try {
                results[i] = { ok: true, value: await worker(items[i], i) };
            } catch (error) {
                results[i] = { ok: false, error };
            }
        }
    };
    const lanes = Math.max(1, Math.min(items.length, Math.floor(concurrency) || 1));
    await Promise.all(Array.from({ length: lanes }, lane));
    return results;
}

export const JOB_KINDS = ['sketch', 'frame', 'video'];

// After a reload: running jobs with a request id are listed for resumeRequest
// (nothing is resubmitted); ones that never got a request id can't be found
// again and become failed. media: { [panelId]: { sketch, frame, video } }
export function reviveMedia(media = {}) {
    const out = {};
    const resumes = [];
    for (const [panelId, entry] of Object.entries(media || {})) {
        if (!entry || typeof entry !== 'object') continue;
        const next = {};
        for (const kind of JOB_KINDS) {
            const job = entry[kind];
            if (!job) continue;
            if (job.status === 'running' && job.requestId) {
                next[kind] = job;
                resumes.push({ panelId, kind, requestId: job.requestId });
            } else if (job.status === 'running') {
                next[kind] = { ...job, status: 'failed', error: 'Interrupted before the request was submitted. Try again.' };
            } else {
                next[kind] = job;
            }
        }
        out[panelId] = next;
    }
    return { media: out, resumes };
}

export function panelsMissing(panels = [], media = {}, kind = 'sketch') {
    return panels.filter((p) => {
        const job = media[p.id]?.[kind];
        return !job?.url && job?.status !== 'running';
    });
}

// ── Export / import ──────────────────────────────────────────────────────────

export const EXPORT_FORMAT = 'storyboard-studio/1';

export function mediaUrls(entry = {}) {
    return {
        sketch_url: entry.sketch?.url || '',
        frame_url: entry.frame?.url || '',
        video_url: entry.video?.url || '',
        video_model: entry.video?.url ? entry.video.model || '' : '',
    };
}

// A plain Storyboard plus a `studio` block (character sheets and generated
// media) that parseStoryboardImport reads back. Tools that only know the
// Storyboard format can ignore it.
export function exportStoryboard(storyboard, { media = {}, cast = [], now = () => new Date().toISOString() } = {}) {
    const sb = normalizeStoryboard(storyboard);
    const panelMedia = {};
    for (const p of sb.panels) {
        const urls = mediaUrls(media[p.id]);
        if (Object.values(urls).some(Boolean)) panelMedia[p.id] = urls;
    }
    return {
        ...sb,
        studio: {
            format: EXPORT_FORMAT,
            exported_at: now(),
            cast: cast.filter((c) => text(c?.name).trim()).map((c) => ({ name: text(c.name).trim(), description: text(c.description), sheet_url: c.sheetUrl || '' })),
            media: panelMedia,
        },
    };
}

export const exportStoryboardJSON = (storyboard, opts) => JSON.stringify(exportStoryboard(storyboard, opts), null, 2);

// Accepts an exported storyboard, a bare Storyboard or a planner response
// ({ storyboard }). → { storyboard, media, cast: [{ name, description, sheetUrl }] }
export function parseStoryboardImport(raw) {
    const { value, error } = parseJSONText(raw);
    if (error) throw new Error(error);
    if (!value) throw new Error('Paste or upload a storyboard JSON file.');
    if (isBranchMap(value)) throw new Error('This is a branch map, not a storyboard: load it on the Branch map tab.');
    const root = value.storyboard && typeof value.storyboard === 'object' && !Array.isArray(value.panels) ? value.storyboard : value;
    if (!Array.isArray(root.panels)) throw new Error('No "panels" array found.');
    const storyboard = normalizeStoryboard(root);
    const media = {};
    for (const [id, urls] of Object.entries(value.studio?.media || root.studio?.media || {})) {
        const entry = {};
        if (urls?.sketch_url) entry.sketch = { status: 'done', url: urls.sketch_url };
        if (urls?.frame_url) entry.frame = { status: 'done', url: urls.frame_url };
        if (urls?.video_url) entry.video = { status: 'done', url: urls.video_url, model: urls.video_model || '' };
        if (Object.keys(entry).length) media[id] = entry;
    }
    const studioCast = value.studio?.cast || root.studio?.cast || [];
    const cast = [...storyboard.characters, ...studioCast]
        .reduce((acc, c) => {
            const name = text(c?.name).trim();
            if (!name) return acc;
            const existing = acc.find((x) => nameKey(x.name) === nameKey(name));
            const sheetUrl = c.sheet_url || c.sheetUrl || '';
            if (existing) {
                if (!existing.description && c.description) existing.description = text(c.description);
                if (!existing.sheetUrl && sheetUrl) existing.sheetUrl = sheetUrl;
            } else acc.push({ name, description: text(c.description), sheetUrl });
            return acc;
        }, []);
    return { storyboard, media, cast };
}

export const SHOTLIST_COLUMNS = ['panel_id', 'node_id', 'scene', 'shot', 'angle', 'move', 'lens', 'characters', 'action', 'dialogue', 'sketch_url', 'frame_url', 'video_url', 'video_model'];

// Header + one row per panel (string[][]).
export function shotlistRows(storyboard, media = {}) {
    const rows = [SHOTLIST_COLUMNS];
    for (const p of storyboard?.panels || []) {
        const urls = mediaUrls(media[p.id]);
        rows.push([
            p.id,
            p.node_id || '',
            p.scene,
            p.shot,
            p.angle,
            p.move,
            p.lens,
            (p.characters || []).map((c) => [c.name, [c.pose, c.expression].filter(Boolean).join(', ')].filter(Boolean).join(': ')).join('; '),
            p.action,
            (p.dialogue || []).map((d) => `${d.speaker}: ${d.line}`).join('\n'),
            urls.sketch_url,
            urls.frame_url,
            urls.video_url,
            urls.video_model,
        ]);
    }
    return rows;
}

export const exportShotlistCSV = (storyboard, media, csvOptions) => serializeCSV(shotlistRows(storyboard, media), csvOptions);

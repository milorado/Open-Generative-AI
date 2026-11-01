// Storyboard planner (/api/storyboard): turns a plot or a scenario-writer
// branch map into a Storyboard (packages/studio/src/storyboard/schema.js) with
// Claude structured output. Pure functions only — the route does the fetch,
// tests run without network.

import {
    ASPECTS,
    STORYBOARD_JSON_SCHEMA,
    filmableNodes,
    isBranchMap,
    validateStoryboard,
} from 'studio/src/storyboard/schema.js';
import { CLAUDE_MODEL, anthropicHeaders, textOf } from '../anthropic.js';
import { STORYBOARD_SYSTEM } from './guidance.js';
import { claudeUsd, estimateClaudeRequest, roundUsd } from '../spend/claude.js';

export const STORYBOARD_MODEL = CLAUDE_MODEL;
export const MAX_SOURCE_CHARS = 40_000;
export const MAX_CHARACTERS = 12;
export const MAX_NAME_CHARS = 60;
export const MAX_DESCRIPTION_CHARS = 400;
export const DEFAULT_PANELS_PER_NODE = 2;
export const DEFAULT_MAX_PANELS = 24;
export const HARD_MAX_PANELS = 60;
// Streamed, so a long plan cannot hit an HTTP timeout; 60 panels fit easily.
const MAX_TOKENS = 64_000;
const MAX_REPAIR_ERRORS = 40;
// Expected output for the spend estimate: high-effort thinking plus ~900
// tokens of JSON per panel. Errs high (a 2-panel plan measured ~1k tokens of JSON).
const THINKING_TOKENS = 3_000;
const TOKENS_PER_PANEL = 900;
export const storyboardOutputTokens = (maxPanels) => Math.min(MAX_TOKENS, THINKING_TOKENS + TOKENS_PER_PANEL * maxPanels);

export class StoryboardError extends Error {
    constructor(message, status) {
        super(message);
        this.status = status;
    }
}

const isInt = (v, min, max) => Number.isInteger(v) && v >= min && v <= max;
const given = (v) => v !== undefined && v !== null && v !== '';

// A branch map arrives as an object or as JSON text; anything else is a plot.
// Returns { kind: 'plot', text } | { kind: 'branch', map, filmable } | { error }.
function readSource(source) {
    if (source && typeof source === 'object') {
        if (!isBranchMap(source)) return { error: 'source object is not a branch map (needs nodes[] with id and type)' };
        return readBranchMap(source);
    }
    if (typeof source !== 'string' || !source.trim()) return { error: 'source is required' };
    const text = source.trim();
    if (text.length > MAX_SOURCE_CHARS) return { error: `source is longer than ${MAX_SOURCE_CHARS} characters` };
    if (text.startsWith('{')) {
        let parsed;
        try {
            parsed = JSON.parse(text);
        } catch {
            return { error: 'source looks like JSON but does not parse' };
        }
        if (!isBranchMap(parsed)) return { error: 'source JSON is not a branch map (needs nodes[] with id and type)' };
        return readBranchMap(parsed);
    }
    return { kind: 'plot', text };
}

function readBranchMap(map) {
    if (JSON.stringify(map).length > MAX_SOURCE_CHARS) return { error: `branch map is larger than ${MAX_SOURCE_CHARS} characters` };
    const ids = new Set();
    for (const node of map.nodes) {
        if (typeof node.id !== 'string') return { error: 'branch map node ids must be strings' };
        if (ids.has(node.id)) return { error: `branch map has duplicate node id ${node.id}` };
        ids.add(node.id);
    }
    const filmable = filmableNodes(map);
    if (!filmable.length) return { error: 'branch map has no filmable nodes' };
    return { kind: 'branch', map, filmable };
}

function readCharacters(characters) {
    if (!given(characters)) return { cast: [] };
    if (!Array.isArray(characters)) return { error: 'characters must be an array of { name, description }' };
    if (characters.length > MAX_CHARACTERS) return { error: `at most ${MAX_CHARACTERS} characters` };
    const cast = [];
    const names = new Set();
    for (const c of characters) {
        const name = typeof c?.name === 'string' ? c.name.trim() : '';
        if (!name) return { error: 'every character needs a name' };
        if (name.length > MAX_NAME_CHARS) return { error: `character name ${name.slice(0, 20)}… is longer than ${MAX_NAME_CHARS} characters` };
        if (names.has(name.toLowerCase())) return { error: `character ${name} is listed twice` };
        names.add(name.toLowerCase());
        if (given(c.description) && typeof c.description !== 'string') return { error: `description of ${name} must be a string` };
        const description = (c.description || '').trim();
        if (description.length > MAX_DESCRIPTION_CHARS) return { error: `description of ${name} is longer than ${MAX_DESCRIPTION_CHARS} characters` };
        cast.push({ name, description });
    }
    return { cast };
}

// Validates the route's JSON body. Returns { error } or the plan:
//   { source, cast, aspect_ratio, panels_per_node, max_panels }
export function validateStoryboardInput(body) {
    if (!body || typeof body !== 'object' || Array.isArray(body)) return { error: 'Expected a JSON object' };

    const source = readSource(body.source);
    if (source.error) return { error: source.error };

    const characters = readCharacters(body.characters);
    if (characters.error) return { error: characters.error };

    const aspect = given(body.aspect_ratio) ? body.aspect_ratio : '16:9';
    if (!ASPECTS.includes(aspect)) return { error: `aspect_ratio must be one of ${ASPECTS.join(', ')}` };

    const perNode = given(body.panels_per_node) ? body.panels_per_node : DEFAULT_PANELS_PER_NODE;
    if (!isInt(perNode, 1, 4)) return { error: 'panels_per_node must be an integer from 1 to 4' };

    const maxPanels = given(body.max_panels) ? body.max_panels : DEFAULT_MAX_PANELS;
    if (!isInt(maxPanels, 1, HARD_MAX_PANELS)) return { error: `max_panels must be an integer from 1 to ${HARD_MAX_PANELS}` };

    if (source.kind === 'branch' && source.filmable.length > maxPanels) {
        return { error: `the branch map has ${source.filmable.length} filmable nodes but max_panels is ${maxPanels}` };
    }

    return { source, cast: characters.cast, aspect_ratio: aspect, panels_per_node: perNode, max_panels: maxPanels };
}

// ── User message ─────────────────────────────────────────────────────────

// Extra per-node text a scenario may carry (per-node scripts and notes).
const NODE_TEXT_FIELDS = ['script', 'action', 'dialogue', 'beats', 'notes'];

const asText = (v) => (typeof v === 'string' ? v.trim() : JSON.stringify(v));

// Which decision each node opens from (choice and timeout targets).
function decisionParents(map) {
    const parents = new Map();
    for (const node of map.nodes) {
        if (node.type !== 'decision' || !node.decision) continue;
        const targets = [...(node.decision.choices || []).map((c) => c.goto), node.decision.on_timeout];
        for (const t of targets) if (t && !parents.has(t)) parents.set(t, node.id);
    }
    return parents;
}

// A compact digest of the branch map: summaries, decisions and the
// continuity-relevant fields, in the map's order — not the raw JSON.
export function describeBranchMap(map) {
    const filmable = new Set(filmableNodes(map).map((n) => n.id));
    const parents = decisionParents(map);
    const all = new Set(map.nodes.map((n) => n.id));
    const label = (id) => (all.has(id) && !filmable.has(id) ? `${id} (card, not filmed)` : id);

    const lines = map.nodes.map((n) => {
        const head = `${n.id} · ${n.type} · "${n.title || ''}"${n.duration_sec ? ` · ${n.duration_sec}s` : ''}`;
        const out = [`${head}${filmable.has(n.id) ? '' : ' · Try Again card, NOT FILMED, no panels'}`];
        if (n.summary) out.push(`  Summary: ${asText(n.summary)}`);
        for (const field of NODE_TEXT_FIELDS) {
            if (given(n[field])) out.push(`  ${field[0].toUpperCase()}${field.slice(1)}: ${asText(n[field])}`);
        }
        const parent = parents.get(n.id);
        if (parent && filmable.has(n.id)) {
            out.push(`  Opens from the final frame of decision ${parent}: restate ${parent}'s continuity anchors in its first panel.`);
        }
        if (n.type === 'decision' && n.decision) {
            out.push(`  Decision: "${n.decision.prompt || ''}"`);
            for (const c of n.decision.choices || []) {
                out.push(`    ${c.correct ? '[correct]' : '[wrong]'} "${c.label}" -> ${label(c.goto)}`);
            }
            if (n.decision.on_timeout) out.push(`    timeout -> ${label(n.decision.on_timeout)}`);
            out.push('  Its last panel is the stable freeze-frame the choice overlay sits on.');
        }
        if (n.lesson) out.push(`  Lesson: ${asText(n.lesson)}`);
        if (n.retry_to) out.push(`  Try Again returns to ${n.retry_to}.`);
        if (n.on_end) out.push(`  Then -> ${label(n.on_end)}`);
        if (n.outcome) out.push(`  Outcome: ${n.outcome}`);
        return out.join('\n');
    });

    const header = [
        map.title ? `Title: ${map.title}` : null,
        map.scenario ? `Scenario id: ${map.scenario}` : null,
        map.protocol_basis ? `Protocol basis: ${map.protocol_basis}` : null,
        Array.isArray(map.characters) && map.characters.length
            ? `Characters in the map: ${map.characters.map((c) => `${c.name}${c.role ? ` (${c.role})` : ''}`).join(', ')}`
            : null,
    ].filter(Boolean);

    return [...header, '', ...lines].join('\n').trim();
}

function describeCast(cast, source) {
    if (cast.length) {
        return [
            'Cast (use exactly these names; keep the descriptions, write one only where it is empty):',
            ...cast.map((c) => `- ${c.name}: ${c.description || '(no description given)'}`),
        ].join('\n');
    }
    const fromMap = source.kind === 'branch' && Array.isArray(source.map.characters) && source.map.characters.length;
    return fromMap
        ? 'Cast: none given. Define it from the source, using the branch map character names, and return it in characters.'
        : 'Cast: none given. Define it from the source and return it in characters.';
}

export function buildStoryboardUserMessage(plan) {
    const { source, cast, aspect_ratio: aspect, panels_per_node: perNode, max_panels: maxPanels } = plan;
    const lines = [`Aspect ratio: ${aspect}. Compose every panel for it.`];

    if (source.kind === 'branch') {
        const ids = source.filmable.map((n) => n.id);
        lines.push(
            `Source: a branch map. Filmable nodes, in panel order (${ids.length}): ${ids.join(', ')}.`,
            `Panels per node: ${perNode === 1 ? 'exactly 1' : `1 to ${perNode}, ${perNode} for most nodes`}. At most ${maxPanels} panels in total${ids.length * perNode > maxPanels ? ', so give some nodes fewer panels (never fewer than one)' : ''}.`,
            describeCast(cast, source),
            '',
            '<branch_map>',
            describeBranchMap(source.map),
            '</branch_map>',
        );
    } else {
        lines.push(
            `Source: a plain plot. node_id is null on every panel. At most ${maxPanels} panels; use as many as the story needs.`,
            describeCast(cast, source),
            '',
            '<plot>',
            source.text,
            '</plot>',
        );
    }
    return lines.join('\n');
}

// ── Requests ─────────────────────────────────────────────────────────────

function requestBody(messages) {
    return {
        model: STORYBOARD_MODEL,
        max_tokens: MAX_TOKENS,
        stream: true,
        // Planning a whole board is real work; thinking stays adaptive (the default).
        output_config: { effort: 'high', format: { type: 'json_schema', schema: STORYBOARD_JSON_SCHEMA } },
        fallbacks: 'default',
        // Auto-caches the prefix, so the repair call re-reads system + source.
        cache_control: { type: 'ephemeral' },
        system: STORYBOARD_SYSTEM,
        messages,
    };
}

/**
 * What planning this board should cost, before it runs: one pass, and at most
 * (a repair round re-sends the plan and Claude's first reply, then answers again).
 * @returns {{ usd: number, max_usd: number, basis: string }}
 */
export function estimateStoryboardPlan(plan) {
    const outputTokens = storyboardOutputTokens(plan.max_panels);
    const first = estimateClaudeRequest(buildStoryboardRequest(plan).body, { outputTokens });
    const repairInput = first.inputTokens + outputTokens;
    const maxUsd = roundUsd(first.usd + claudeUsd({ input: repairInput, output: outputTokens }, STORYBOARD_MODEL));
    return {
        usd: first.usd,
        max_usd: maxUsd,
        basis: `${first.basis}; up to $${maxUsd} if a repair round is needed`,
    };
}

export function buildStoryboardRequest(plan) {
    return {
        headers: anthropicHeaders(),
        body: requestBody([{ role: 'user', content: buildStoryboardUserMessage(plan) }]),
    };
}

export function buildRepairMessage(errors) {
    const shown = errors.slice(0, MAX_REPAIR_ERRORS);
    const more = errors.length > shown.length ? `\n- …and ${errors.length - shown.length} more of the same kind` : '';
    return `That storyboard does not pass validation:\n${shown.map((e) => `- ${e}`).join('\n')}${more}\n\nFix every problem and return the complete corrected storyboard. Keep everything that was already right.`;
}

// The one repair round: the original request, Claude's reply, and the errors.
export function buildRepairRequest(plan, previousText, errors) {
    return {
        headers: anthropicHeaders(),
        body: requestBody([
            { role: 'user', content: buildStoryboardUserMessage(plan) },
            { role: 'assistant', content: previousText || '(no output)' },
            { role: 'user', content: buildRepairMessage(errors) },
        ]),
    };
}

// ── Reply ────────────────────────────────────────────────────────────────

// Branch-map rules validateStoryboard does not know about: node ids, node
// order, panels per node.
export function checkBranchPanels(storyboard, plan) {
    const errors = [];
    const order = plan.source.filmable.map((n) => n.id);
    const known = new Set(order);
    const runs = [];
    const counts = new Map();
    for (const p of storyboard.panels || []) {
        if (!known.has(p.node_id)) {
            errors.push(`panel ${p.id}: node_id ${p.node_id} is not one of the filmable nodes`);
            continue;
        }
        counts.set(p.node_id, (counts.get(p.node_id) || 0) + 1);
        if (runs[runs.length - 1] !== p.node_id) runs.push(p.node_id);
    }
    for (const id of order) {
        if (!counts.has(id)) errors.push(`node ${id} has no panel`);
        else if (counts.get(id) > plan.panels_per_node) errors.push(`node ${id} has ${counts.get(id)} panels, more than ${plan.panels_per_node}`);
    }
    const split = runs.filter((id, i) => runs.indexOf(id) !== i);
    for (const id of new Set(split)) errors.push(`the panels of node ${id} are not consecutive`);
    if (!split.length) {
        const expected = order.filter((id) => counts.has(id));
        if (runs.join() !== expected.join()) errors.push(`nodes are out of order: expected ${expected.join(', ')}, got ${runs.join(', ')}`);
    }
    return errors;
}

// Fixes what can be fixed without asking: panel ids P1..Pn, the requested
// aspect ratio, the given cast (Claude only fills empty descriptions), and
// node_id null for plain plots.
export function normalizeStoryboard(storyboard, plan) {
    const sb = { ...storyboard };
    sb.aspect_ratio = plan.aspect_ratio;
    sb.panels = (Array.isArray(sb.panels) ? sb.panels : []).map((p, i) => ({
        ...p,
        id: `P${i + 1}`,
        node_id: plan.source.kind === 'plot' ? null : p?.node_id,
    }));
    if (plan.cast.length) {
        const written = new Map((Array.isArray(sb.characters) ? sb.characters : []).map((c) => [c?.name, c?.description]));
        sb.characters = plan.cast.map((c) => ({ name: c.name, description: c.description || written.get(c.name) || '' }));
    } else if (!Array.isArray(sb.characters)) {
        sb.characters = [];
    }
    return sb;
}

// Every problem with a normalized storyboard (empty when it is usable).
export function storyboardErrors(sb, plan) {
    const castNames = plan.cast.length ? plan.cast.map((c) => c.name) : undefined;
    const errors = validateStoryboard(sb, { castNames });
    if (sb.panels.length > plan.max_panels) errors.push(`${sb.panels.length} panels, more than max_panels ${plan.max_panels}`);
    for (const c of sb.characters) {
        if (!c.description) errors.push(`character ${c.name} has no visual description`);
    }
    if (plan.source.kind === 'branch') errors.push(...checkBranchPanels(sb, plan));
    return errors;
}

// Reads a Messages API response. Returns { storyboard, errors, text };
// storyboard is null when the reply is not JSON. Throws StoryboardError for
// refusals and truncated replies (nothing a repair round can fix).
export function parseStoryboardReply(data, plan) {
    if (data?.stop_reason === 'refusal') {
        throw new StoryboardError('The planner declined to storyboard this source.', 422);
    }
    if (data?.stop_reason === 'max_tokens') {
        throw new StoryboardError('The planner ran out of room before finishing; lower max_panels.', 502);
    }
    const text = textOf(data);
    if (!text) throw new StoryboardError('The planner returned an empty reply.', 502);
    let raw;
    try {
        raw = JSON.parse(text.replace(/^```(?:json)?\n([\s\S]*)\n```$/, '$1'));
    } catch {
        return { storyboard: null, errors: ['the reply is not valid JSON'], text };
    }
    if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
        return { storyboard: null, errors: ['the reply is not a Storyboard object'], text };
    }
    const storyboard = normalizeStoryboard(raw, plan);
    return { storyboard, errors: storyboardErrors(storyboard, plan), text };
}

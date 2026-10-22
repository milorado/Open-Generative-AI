import test from 'node:test';
import assert from 'node:assert/strict';

import {
    SHOTS,
    ANGLES,
    MOVES,
    LENSES,
    STORYBOARD_JSON_SCHEMA,
    SKETCH_STYLE,
    validateStoryboard,
    isBranchMap,
    filmableNodes,
    sketchPrompt,
    animatePrompt,
} from '../packages/studio/src/storyboard/schema.js';
import {
    STORYBOARD_MODEL,
    MAX_SOURCE_CHARS,
    validateStoryboardInput,
    buildStoryboardUserMessage,
    buildStoryboardRequest,
    buildRepairMessage,
    buildRepairRequest,
    parseStoryboardReply,
    describeBranchMap,
} from '../lib/storyboard/planner.js';
import { STORYBOARD_SYSTEM } from '../lib/storyboard/guidance.js';
import { createStreamAccumulator, parseSSE, textOf } from '../lib/anthropic.js';

// Shaped like scenario-writer's branch-map-spec.md: a spine, a decision with
// one text-only consequence (skipped) and one filmed consequence (kept).
const MAP = {
    scenario: 'warehouse-cardiac-arrest',
    title: 'Cardiac Arrest on the Warehouse Floor',
    version: 1,
    protocol_basis: 'Canadian Red Cross First Aid & CPR guidelines (verified 2026-07)',
    characters: [{ name: 'Dave', role: 'casualty' }, { name: 'Priya', role: 'responder' }],
    nodes: [
        { id: 'N1', type: 'scene', title: 'Collapse', duration_sec: 15, video: 'N1.mp4', summary: 'Dave collapses mid-shift.', on_end: 'N2' },
        {
            id: 'N2', type: 'decision', title: 'First response', duration_sec: 10, video: 'N2.mp4', summary: 'He is face-down, not moving.',
            decision: {
                prompt: 'What do you do first?', timeout_sec: 20, on_timeout: 'N2-wrong-A',
                choices: [
                    { label: 'Check the scene is safe, then check response', correct: true, goto: 'N3' },
                    { label: 'Shake him hard and pull him upright', correct: false, goto: 'N2-wrong-A' },
                    { label: 'Run to find a manager first', correct: false, goto: 'N2-wrong-B' },
                ],
            },
        },
        { id: 'N2-wrong-A', type: 'consequence', title: 'Rough handling', duration_sec: 0, video: null, summary: 'Moving him roughly wastes seconds.', lesson: 'Shout and tap first.', retry_to: 'N2' },
        { id: 'N2-wrong-B', type: 'consequence', title: 'Gone for help', duration_sec: 12, video: 'N2-wrong-B.mp4', summary: 'She runs off; Dave lies alone.', lesson: 'Stay and call out.', retry_to: 'N2' },
        { id: 'N3', type: 'scene', title: 'Checks', duration_sec: 15, video: 'N3.mp4', summary: 'She checks the scene and his response.', on_end: 'N4-end' },
        { id: 'N4-end', type: 'ending', title: 'Handoff', duration_sec: 15, video: 'N4-end.mp4', summary: 'Paramedics take over.', outcome: 'success' },
    ],
};
const FILMABLE = ['N1', 'N2', 'N2-wrong-B', 'N3', 'N4-end'];

const CAST = [
    { name: 'Priya', description: 'early-30s warehouse worker, hi-vis vest over a navy work shirt, hair tied back' },
    { name: 'Dave', description: '50s, heavyset, grey stubble, hi-vis vest' },
];

function panel(overrides = {}) {
    return {
        id: 'P1', node_id: null, scene: 'INT. WAREHOUSE - DAY', shot: 'wide', angle: 'eye level', move: 'static', lens: 63,
        characters: [{ name: 'Priya', pose: 'kneeling on both knees at his right shoulder, hands hovering above his back', expression: 'brows drawn together' }],
        setting: 'aisle 3, overhead LED high-bays at 5600K', action: 'She drops to her knees beside him.',
        dialogue: [{ speaker: 'Priya', line: 'Dave! Can you hear me?' }], sfx: '', duration_sec: 8,
        ...overrides,
    };
}

const reply = (storyboard, stop_reason = 'end_turn') => ({
    stop_reason,
    content: [{ type: 'thinking', thinking: '' }, { type: 'text', text: JSON.stringify(storyboard) }],
});

const plotPlan = () => validateStoryboardInput({ source: 'Priya finds Dave collapsed in aisle 3 and checks on him.', characters: CAST });
const branchPlan = (extra = {}) => validateStoryboardInput({ source: MAP, characters: CAST, ...extra });
const branchPanels = (ids) => ids.map((node_id) => panel({ node_id }));

// ── schema.js ────────────────────────────────────────────────────────────

test('the JSON schema only uses features structured outputs supports', () => {
    const walk = (node, path) => {
        if (!node || typeof node !== 'object') return;
        assert.ok(!Array.isArray(node.type), `${path}: type arrays are not documented — use anyOf`);
        for (const key of ['minimum', 'maximum', 'minLength', 'maxLength', 'minItems', 'maxItems', 'pattern']) {
            assert.ok(!(key in node), `${path}: ${key} is not supported`);
        }
        if (node.type === 'object') {
            assert.equal(node.additionalProperties, false, `${path}: additionalProperties must be false`);
            assert.deepEqual([...node.required].sort(), Object.keys(node.properties).sort(), `${path}: every property required`);
        }
        for (const [k, v] of Object.entries(node)) {
            if (Array.isArray(v)) v.forEach((x, i) => walk(x, `${path}.${k}[${i}]`));
            else walk(v, `${path}.${k}`);
        }
    };
    walk(STORYBOARD_JSON_SCHEMA, '$');
    const p = STORYBOARD_JSON_SCHEMA.properties.panels.items.properties;
    assert.deepEqual(p.lens, { type: 'integer', enum: LENSES });
    assert.deepEqual(p.shot.enum, SHOTS);
    assert.deepEqual(p.node_id.anyOf.map((s) => s.type), ['string', 'null']);
});

test('validateStoryboard accepts a good board and names each problem', () => {
    const good = { title: 't', aspect_ratio: '16:9', characters: CAST, panels: [panel()] };
    assert.deepEqual(validateStoryboard(good), []);

    const bad = { ...good, aspect_ratio: '2:1', panels: [panel({ shot: 'drone', lens: 50, duration_sec: 20, action: '', characters: [{ name: 'Zed', pose: 'x', expression: 'y' }] })] };
    const errors = validateStoryboard(bad).join('\n');
    for (const bit of ['aspect_ratio 2:1', 'shot drone', 'lens 50', 'duration_sec 20', 'no action', 'Zed is not in the cast']) {
        assert.match(errors, new RegExp(bit), bit);
    }
    assert.match(validateStoryboard(good, { castNames: ['Dave'] }).join(), /Priya is not in the cast/);
    assert.deepEqual(validateStoryboard(null), ['not an object']);
});

test('branch-map detection and filmable nodes (text-only consequences skipped)', () => {
    assert.equal(isBranchMap(MAP), true);
    assert.equal(isBranchMap({ nodes: [{ id: 'N1' }] }), false);
    assert.equal(isBranchMap('N1 then N2'), false);
    assert.equal(isBranchMap(null), false);
    assert.deepEqual(filmableNodes(MAP).map((n) => n.id), FILMABLE);
});

test('sketchPrompt carries the cast descriptions and the line-art style', () => {
    const prompt = sketchPrompt(panel({ shot: 'medium close-up', lens: 29 }), { characters: CAST });
    assert.ok(prompt.includes(SKETCH_STYLE));
    assert.match(prompt, /Medium close-up shot, eye level, telephoto 29° field of view/);
    assert.ok(prompt.includes(`Priya (${CAST[0].description})`));
    assert.match(prompt, /kneeling on both knees/);
    assert.match(sketchPrompt(panel({ characters: [] })), /No people in frame/);
});

test('animatePrompt pins the dialogue exactly', () => {
    const prompt = animatePrompt(panel({ move: 'push-in', sfx: 'HVAC hum' }));
    assert.match(prompt, /^Push-in camera/);
    assert.ok(prompt.includes('Priya says exactly: "Dave! Can you hear me?" — no other words are spoken.'));
    assert.match(prompt, /Sound: HVAC hum\./);
    assert.doesNotMatch(animatePrompt(panel({ dialogue: [] })), /says exactly|no other words/);
});

// ── input validation ─────────────────────────────────────────────────────

test('input defaults and source detection', () => {
    const plot = plotPlan();
    assert.equal(plot.source.kind, 'plot');
    assert.equal(plot.aspect_ratio, '16:9');
    assert.equal(plot.panels_per_node, 2);
    assert.equal(plot.max_panels, 24);
    assert.deepEqual(plot.cast.map((c) => c.name), ['Priya', 'Dave']);

    const fromString = validateStoryboardInput({ source: JSON.stringify(MAP) });
    assert.equal(fromString.source.kind, 'branch');
    assert.deepEqual(fromString.source.filmable.map((n) => n.id), FILMABLE);
    assert.deepEqual(fromString.cast, []);
    assert.equal(branchPlan().source.kind, 'branch');
    assert.equal(validateStoryboardInput({ source: 'x', aspect_ratio: '9:16', panels_per_node: 4, max_panels: 60 }).max_panels, 60);
});

test('input validation rejects bad requests', () => {
    const err = (body) => validateStoryboardInput(body).error;
    const many = Array.from({ length: 13 }, (_, i) => ({ name: `C${i}`, description: '' }));
    const cases = [
        [null, /JSON object/],
        [{}, /source is required/],
        [{ source: '   ' }, /source is required/],
        [{ source: 'x'.repeat(MAX_SOURCE_CHARS + 1) }, /longer than 40000/],
        [{ source: { title: 'not a map' } }, /not a branch map/],
        [{ source: '{"nodes": [' }, /does not parse/],
        [{ source: '{"title": "x"}' }, /not a branch map/],
        [{ source: { nodes: [{ id: 'N1', type: 'consequence', video: null }] } }, /no filmable nodes/],
        [{ source: { nodes: [{ id: 'N1', type: 'scene' }, { id: 'N1', type: 'scene' }] } }, /duplicate node id N1/],
        [{ source: { nodes: MAP.nodes, pad: 'x'.repeat(MAX_SOURCE_CHARS) } }, /larger than 40000/],
        [{ source: 'x', characters: many }, /at most 12/],
        [{ source: 'x', characters: 'Priya' }, /must be an array/],
        [{ source: 'x', characters: [{ name: '' }] }, /needs a name/],
        [{ source: 'x', characters: [{ name: 'A', description: 'd'.repeat(401) }] }, /longer than 400/],
        [{ source: 'x', characters: [{ name: 'A' }, { name: 'a' }] }, /listed twice/],
        [{ source: 'x', aspect_ratio: '21:9' }, /aspect_ratio/],
        [{ source: 'x', panels_per_node: 5 }, /panels_per_node/],
        [{ source: 'x', panels_per_node: 1.5 }, /panels_per_node/],
        [{ source: 'x', max_panels: 61 }, /max_panels/],
        [{ source: 'x', max_panels: 0 }, /max_panels/],
        [{ source: MAP, max_panels: 4 }, /5 filmable nodes but max_panels is 4/],
    ];
    for (const [body, pattern] of cases) assert.match(err(body) || '', pattern, JSON.stringify(body)?.slice(0, 80));
    assert.equal(err({ source: 'x', characters: [{ name: 'A', description: 'd'.repeat(400) }] }), undefined);
});

// ── request building ─────────────────────────────────────────────────────

test('request uses Opus 5.5, streaming, the storyboard schema and fallbacks', () => {
    const { headers, body } = buildStoryboardRequest(plotPlan());
    assert.equal(headers['anthropic-version'], '2023-06-01');
    assert.equal(headers['anthropic-beta'], 'server-side-fallback-2026-07-01');
    assert.ok(!('x-api-key' in headers), 'the key is added by the route');
    assert.equal(body.model, STORYBOARD_MODEL);
    assert.equal(body.model, 'claude-opus-5-5');
    assert.equal(body.stream, true);
    assert.ok(body.max_tokens >= 32000);
    assert.equal(body.fallbacks, 'default');
    assert.deepEqual(body.output_config.format, { type: 'json_schema', schema: STORYBOARD_JSON_SCHEMA });
    assert.equal(body.output_config.effort, 'high');
    assert.ok(!('thinking' in body) && !('temperature' in body), 'Opus 5.5 rejects disabled thinking and sampling params');
    assert.equal(body.system, STORYBOARD_SYSTEM);
    assert.deepEqual(body.messages.map((m) => m.role), ['user']);
});

test('plot message carries the cast, aspect and cap', () => {
    const msg = buildStoryboardUserMessage(validateStoryboardInput({ source: 'A plot.', characters: CAST, aspect_ratio: '9:16', max_panels: 12 }));
    assert.match(msg, /Aspect ratio: 9:16/);
    assert.match(msg, /At most 12 panels/);
    assert.match(msg, /node_id is null on every panel/);
    assert.ok(msg.includes(`- Priya: ${CAST[0].description}`));
    assert.ok(msg.includes(`- Dave: ${CAST[1].description}`));
    assert.match(msg, /<plot>\nA plot\.\n<\/plot>$/);
    assert.match(buildStoryboardUserMessage(validateStoryboardInput({ source: 'A plot.' })), /Cast: none given\. Define it from the source/);
});

test('branch-map message lists filmable node ids in order with decisions and continuity', () => {
    const msg = buildStoryboardUserMessage(branchPlan({ max_panels: 6 }));
    assert.ok(msg.includes(`Filmable nodes, in panel order (5): ${FILMABLE.join(', ')}.`));
    assert.match(msg, /1 to 2, 2 for most nodes\. At most 6 panels in total, so give some nodes fewer panels/);
    assert.match(msg, /N2-wrong-A · consequence · "Rough handling" · Try Again card, NOT FILMED, no panels/);
    assert.match(msg, /Decision: "What do you do first\?"/);
    assert.match(msg, /\[correct\] "Check the scene is safe, then check response" -> N3/);
    assert.match(msg, /-> N2-wrong-A \(card, not filmed\)/);
    assert.match(msg, /last panel is the stable freeze-frame/);
    assert.equal((msg.match(/Opens from the final frame of decision N2/g) || []).length, 2, 'N3 and N2-wrong-B');
    assert.match(msg, /Protocol basis: Canadian Red Cross/);
    assert.ok(msg.includes('- Priya: '));
    assert.doesNotMatch(msg, /"nodes"/, 'a digest, not the raw JSON');
    assert.doesNotMatch(buildStoryboardUserMessage(branchPlan()), /fewer panels/, '5 × 2 fits in 24');
    assert.match(buildStoryboardUserMessage(validateStoryboardInput({ source: MAP })), /using the branch map character names/);
    assert.match(buildStoryboardUserMessage(branchPlan({ panels_per_node: 1 })), /Panels per node: exactly 1/);
    assert.ok(describeBranchMap(MAP).indexOf('N1 ·') < describeBranchMap(MAP).indexOf('N4-end ·'));
});

test('system prompt carries the storyboarding rules and vocab', () => {
    for (const v of [...SHOTS, ...ANGLES, ...MOVES]) assert.ok(STORYBOARD_SYSTEM.includes(`"${v}"`), v);
    for (const rule of [
        /84 \(wide.*63 \(moderately wide.*47 \(neutral.*29 \(telephoto/s,
        /Never a zoom/,
        /Never millimetres/,
        /Node ids are law/,
        /stable freeze-frame panel/,
        /restates the same continuity anchors/,
        /Text-only consequences are Try Again cards: no panels/,
        /physical, drawable body position.*where the weight is.*each hand.*gaze/s,
        /Hand accounting/,
        /only from sources that exist in the scene/,
    ]) assert.match(STORYBOARD_SYSTEM, rule);
});

// ── reply parsing ────────────────────────────────────────────────────────

test('reply parsing renumbers ids and enforces plan settings', () => {
    const plan = plotPlan();
    const sb = {
        title: 'Aisle 3', aspect_ratio: '1:1',
        characters: [{ name: 'Priya', description: 'ignored — the given cast wins' }],
        panels: [panel({ id: 'P7', node_id: 'N1' }), panel({ id: 'P7' }), panel({ id: 'x' })],
    };
    const { storyboard, errors } = parseStoryboardReply(reply(sb), plan);
    assert.deepEqual(errors, []);
    assert.deepEqual(storyboard.panels.map((p) => p.id), ['P1', 'P2', 'P3']);
    assert.ok(storyboard.panels.every((p) => p.node_id === null));
    assert.equal(storyboard.aspect_ratio, '16:9');
    assert.deepEqual(storyboard.characters, CAST);

    // Claude fills only empty descriptions of the given cast.
    const partial = validateStoryboardInput({ source: 'x', characters: [{ name: 'Priya' }] });
    const filled = parseStoryboardReply(reply({ ...sb, characters: [{ name: 'Priya', description: 'tall, 30s' }] }), partial);
    assert.deepEqual(filled.storyboard.characters, [{ name: 'Priya', description: 'tall, 30s' }]);
    assert.match(parseStoryboardReply(reply({ ...sb, characters: [] }), partial).errors.join(), /Priya has no visual description/);
});

test('reply parsing reports problems instead of throwing', () => {
    const plan = validateStoryboardInput({ source: 'x', characters: CAST, max_panels: 2 });
    const sb = { title: 't', aspect_ratio: '16:9', characters: CAST, panels: [panel(), panel({ lens: 35 }), panel()] };
    const errors = parseStoryboardReply(reply(sb), plan).errors.join('\n');
    assert.match(errors, /panel P2: lens 35/);
    assert.match(errors, /3 panels, more than max_panels 2/);

    const notJson = parseStoryboardReply({ stop_reason: 'end_turn', content: [{ type: 'text', text: 'Sure! Here is' }] }, plan);
    assert.equal(notJson.storyboard, null);
    assert.deepEqual(notJson.errors, ['the reply is not valid JSON']);
    assert.equal(notJson.text, 'Sure! Here is');

    assert.throws(() => parseStoryboardReply({ stop_reason: 'refusal', content: [] }, plan), (e) => e.status === 422);
    assert.throws(() => parseStoryboardReply({ stop_reason: 'max_tokens', content: [{ type: 'text', text: '{"ti' }] }, plan), (e) => e.status === 502);
    assert.throws(() => parseStoryboardReply({ stop_reason: 'end_turn', content: [] }, plan), (e) => e.status === 502);
});

test('branch-map replies must cover every filmable node, in order', () => {
    const plan = branchPlan();
    const board = (ids) => reply({ title: 't', aspect_ratio: '16:9', characters: CAST, panels: branchPanels(ids) });
    const errs = (ids) => parseStoryboardReply(board(ids), plan).errors.join('\n');

    assert.equal(errs(['N1', 'N1', 'N2', 'N2', 'N2-wrong-B', 'N3', 'N4-end']), '');
    assert.match(errs(['N1', 'N2', 'N3', 'N4-end']), /node N2-wrong-B has no panel/);
    assert.match(errs(['N1', 'N2', 'N2-wrong-A', 'N2-wrong-B', 'N3', 'N4-end']), /node_id N2-wrong-A is not one of the filmable nodes/);
    assert.match(errs(['N1', 'N2', 'N2-wrong-B', 'N3', 'N4-end', null]), /node_id null is not one of the filmable nodes/);
    assert.match(errs(['N2', 'N1', 'N2-wrong-B', 'N3', 'N4-end']), /out of order: expected N1, N2, N2-wrong-B, N3, N4-end/);
    assert.match(errs(['N1', 'N2', 'N2-wrong-B', 'N2', 'N3', 'N4-end']), /panels of node N2 are not consecutive/);
    assert.match(errs(['N1', 'N1', 'N1', 'N2', 'N2-wrong-B', 'N3', 'N4-end']), /node N1 has 3 panels, more than 2/);
});

test('repair message and request send the errors back once', () => {
    const errors = Array.from({ length: 45 }, (_, i) => `panel P${i + 1}: lens 35`);
    const msg = buildRepairMessage(errors);
    assert.match(msg, /- panel P1: lens 35/);
    assert.match(msg, /- panel P40: lens 35/);
    assert.doesNotMatch(msg, /P41:/);
    assert.match(msg, /…and 5 more/);
    assert.match(msg, /return the complete corrected storyboard/);

    const plan = plotPlan();
    const { body } = buildRepairRequest(plan, '{"title":"t"}', ['no panels']);
    assert.deepEqual(body.messages.map((m) => m.role), ['user', 'assistant', 'user']);
    assert.equal(body.messages[0].content, buildStoryboardUserMessage(plan));
    assert.equal(body.messages[1].content, '{"title":"t"}');
    assert.equal(body.messages[2].content, buildRepairMessage(['no panels']));
    assert.deepEqual(body.output_config, buildStoryboardRequest(plan).body.output_config);
});

// ── lib/anthropic.js streaming ───────────────────────────────────────────

test('stream events rebuild the message, including a server-side fallback', () => {
    const sse = [
        { type: 'message_start', message: { id: 'm', model: 'claude-opus-5-5', content: [], usage: { input_tokens: 10 } } },
        { type: 'content_block_start', index: 0, content_block: { type: 'thinking', thinking: '' } },
        { type: 'content_block_delta', index: 0, delta: { type: 'thinking_delta', thinking: '' } },
        { type: 'content_block_stop', index: 0 },
        { type: 'ping' },
        { type: 'content_block_start', index: 1, content_block: { type: 'text', text: '' } },
        { type: 'content_block_delta', index: 1, delta: { type: 'text_delta', text: '{"title":' } },
        { type: 'content_block_stop', index: 1 },
        { type: 'content_block_start', index: 2, content_block: { type: 'fallback', from: { model: 'claude-opus-5-5' }, to: { model: 'claude-opus-5' } } },
        { type: 'content_block_stop', index: 2 },
        { type: 'content_block_start', index: 3, content_block: { type: 'text', text: '' } },
        { type: 'content_block_delta', index: 3, delta: { type: 'text_delta', text: '"t"}' } },
        { type: 'content_block_stop', index: 3 },
        { type: 'message_delta', delta: { stop_reason: 'end_turn' }, usage: { output_tokens: 5 } },
        { type: 'message_stop' },
    ].map((e) => `event: ${e.type}\ndata: ${JSON.stringify(e)}\n\n`).join('');

    // Feed the SSE text in awkward chunks, as the network would.
    const acc = createStreamAccumulator();
    let buffer = '';
    for (let i = 0; i < sse.length; i += 37) {
        const parsed = parseSSE(buffer + sse.slice(i, i + 37));
        buffer = parsed.rest;
        parsed.events.forEach((e) => acc.push(e));
    }
    assert.equal(buffer, '');
    assert.equal(acc.done, true);
    const message = acc.message();
    assert.equal(message.stop_reason, 'end_turn');
    assert.deepEqual(message.usage, { input_tokens: 10, output_tokens: 5 });
    assert.equal(textOf(message), '{"title":"t"}');

    const failing = createStreamAccumulator();
    assert.throws(() => failing.push({ type: 'error', error: { type: 'overloaded_error', message: 'Overloaded' } }), (e) => e.status === 429);
    assert.throws(() => failing.push({ type: 'error', error: { type: 'api_error', message: 'boom' } }), (e) => e.status === 502);
});

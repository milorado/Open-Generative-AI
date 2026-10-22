import test from 'node:test';
import assert from 'node:assert/strict';

import { parseCSV } from '../packages/studio/src/batch/csv.js';
import { validateStoryboard, animatePrompt, sketchPrompt } from '../packages/studio/src/storyboard/schema.js';
import {
    plannerRequest,
    planStoryboard,
    checkPlanner,
    PlannerError,
    pickSketchCall,
    buildRenderParams,
    buildAnimateParams,
    pickFirstFrame,
    snapDuration,
    estimateCost,
    formatUsd,
    shotlistRows,
    exportShotlistCSV,
    exportStoryboardJSON,
    parseStoryboardImport,
    normalizeStoryboard,
    nextPanelId,
    newPanel,
    duplicatePanel,
    movePanel,
    groupProblems,
    boardGroups,
    branchMapSummary,
    mergeCast,
    reviveMedia,
    runPool,
    panelsMissing,
} from '../packages/studio/src/storyboard/client.js';

const panel = (over = {}) => ({
    id: 'P1',
    node_id: null,
    scene: 'Loading dock',
    shot: 'medium',
    angle: 'eye level',
    move: 'push-in',
    lens: 47,
    characters: [{ name: 'Maya', pose: 'kneeling by the pallet', expression: 'focused' }],
    setting: 'warehouse loading dock, overhead sodium lights',
    action: 'Maya checks if Dev is breathing',
    dialogue: [{ speaker: 'Maya', line: 'Dev, can you hear me?' }],
    sfx: '',
    duration_sec: 7,
    ...over,
});

const board = (panels = [panel()], over = {}) => ({
    title: 'Dock collapse',
    aspect_ratio: '16:9',
    characters: [
        { name: 'Maya', description: 'mid-30s, hi-vis vest' },
        { name: 'Dev', description: 'forklift operator, grey hoodie' },
    ],
    panels,
    ...over,
});

const SHEETS = { Maya: 'https://x/maya.png', Dev: 'https://x/dev.png', Ana: 'https://x/ana.png', Li: 'https://x/li.png', Sam: 'https://x/sam.png' };

// ── Sketch call selection ────────────────────────────────────────────────────

test('sketch: panel with a sheeted character uses flux-2-klein-edit with images_list', () => {
    const call = pickSketchCall(panel(), board(), SHEETS);
    assert.equal(call.kind, 'i2i');
    assert.equal(call.model, 'flux-2-klein-edit');
    assert.equal(call.params.model, 'flux-2-klein-edit');
    assert.deepEqual(call.params.images_list, ['https://x/maya.png']);
    assert.deepEqual(call.refs, ['Maya']);
    assert.equal(call.params.aspect_ratio, '16:9');
    assert.ok(call.params.prompt.includes(sketchPrompt(panel(), board())), 'keeps the schema sketch prompt');
    assert.match(call.params.prompt, /^Image 1 is Maya's character sheet\./);
});

test('sketch: only characters in the panel are referenced, in panel order', () => {
    const p = panel({ characters: [{ name: 'Dev', pose: 'lying', expression: 'eyes closed' }, { name: 'Maya', pose: 'kneeling', expression: 'calm' }] });
    const call = pickSketchCall(p, board(), SHEETS);
    assert.deepEqual(call.params.images_list, ['https://x/dev.png', 'https://x/maya.png']);
    assert.ok(!call.params.images_list.includes('https://x/ana.png'));
});

test('sketch: at most 4 references, one per person', () => {
    const names = ['Maya', 'Dev', 'Maya', 'Ana', 'Li', 'Sam'];
    const p = panel({ characters: names.map((name) => ({ name, pose: 'standing', expression: 'neutral' })) });
    const call = pickSketchCall(p, board(), SHEETS);
    assert.equal(call.params.images_list.length, 4);
    assert.deepEqual(call.refs, ['Maya', 'Dev', 'Ana', 'Li']);
});

test('sketch: no sheets (or nobody in frame) falls back to flux-2-klein t2i', () => {
    for (const [p, sheets] of [[panel(), {}], [panel({ characters: [] }), SHEETS], [panel({ characters: [{ name: 'Zed', pose: 'x', expression: 'y' }] }), SHEETS]]) {
        const call = pickSketchCall(p, board(), sheets);
        assert.equal(call.kind, 't2i');
        assert.equal(call.params.model, 'flux-2-klein');
        assert.equal(call.params.images_list, undefined);
        assert.equal(call.params.prompt, sketchPrompt(p, board()));
        assert.equal(call.params.aspect_ratio, '16:9');
    }
});

test('sketch: sheets may be a Map or a cast array; names match case-insensitively', () => {
    const fromArray = pickSketchCall(panel(), board(), [{ name: ' maya ', sheetUrl: 'https://x/m2.png' }, { name: 'Dev', sheetUrl: '' }]);
    assert.deepEqual(fromArray.params.images_list, ['https://x/m2.png']);
    const fromMap = pickSketchCall(panel(), board(), new Map([['Maya', 'https://x/m3.png']]));
    assert.deepEqual(fromMap.params.images_list, ['https://x/m3.png']);
});

// ── Render params ────────────────────────────────────────────────────────────

test('render: sketch first, then the panel sheets, with the schema render prompt', () => {
    const p = panel({ characters: [{ name: 'Maya', pose: 'a', expression: 'b' }, { name: 'Dev', pose: 'c', expression: 'd' }] });
    const params = buildRenderParams(p, 'https://x/sketch.png', SHEETS, { aspect_ratio: '16:9' });
    assert.equal(params.model, 'nano-banana-2.1-edit');
    assert.deepEqual(params.images_list, ['https://x/sketch.png', 'https://x/maya.png', 'https://x/dev.png']);
    assert.ok(params.prompt.startsWith('Turn the first image, a storyboard sketch'));
    assert.match(params.prompt, /Image 2 is Maya's character sheet; image 3 is Dev's character sheet\.$/);
    assert.equal(params.aspect_ratio, '16:9');
    assert.equal(params.resolution, undefined);
});

test('render: pro model, supported resolution kept, unsupported dropped, needs a sketch', () => {
    const pro = buildRenderParams(panel(), 'https://x/s.png', {}, { model: 'nano-banana-pro-edit', resolution: '2k' });
    assert.equal(pro.model, 'nano-banana-pro-edit');
    assert.equal(pro.resolution, '2k');
    assert.deepEqual(pro.images_list, ['https://x/s.png']);
    assert.equal(pro.aspect_ratio, undefined);
    assert.equal(buildRenderParams(panel(), 'https://x/s.png', {}, { resolution: '8k' }).resolution, undefined);
    assert.throws(() => buildRenderParams(panel(), '', SHEETS), /Draw the panel/);
    assert.throws(() => buildRenderParams(panel(), 'https://x/s.png', SHEETS, { model: 'nope' }), /Unknown render model/);
});

// ── Animate params ───────────────────────────────────────────────────────────

test('snapDuration picks the nearest allowed value, ties go longer', () => {
    assert.equal(snapDuration(7, [5, 8, 10, 15]), 8);
    assert.equal(snapDuration(6, [5, 8, 10, 15]), 5);
    assert.equal(snapDuration(6.5, [5, 8, 10, 15]), 8);
    assert.equal(snapDuration(4, [6, 8, 10]), 6);
    assert.equal(snapDuration(14, [5, 10]), 10);
    assert.equal(snapDuration('x', [5, 10]), 5);
    assert.equal(snapDuration(7, []), undefined);
});

test('animate: seedance default snaps duration and passes aspect + resolution it supports', () => {
    const p = panel({ duration_sec: 7 });
    const params = buildAnimateParams(p, board(), { firstFrameUrl: 'https://x/f.png' });
    assert.deepEqual(params, {
        model: 'seedance-2.0-fast-i2v',
        prompt: animatePrompt(p),
        image_url: 'https://x/f.png',
        duration: 8,
        aspect_ratio: '16:9',
        resolution: '720p',
    });
    assert.equal(buildAnimateParams(p, board(), { firstFrameUrl: 'u', resolution: '480p' }).resolution, '480p');
    assert.equal(buildAnimateParams(p, board(), { firstFrameUrl: 'u', resolution: '4k' }).resolution, '720p', 'unsupported → model default');
    assert.equal(buildAnimateParams(p, board(), { firstFrameUrl: 'u', prompt: '  custom  ' }).prompt, 'custom');
});

test('animate: fields the model does not take are dropped', () => {
    const kling = buildAnimateParams(panel({ duration_sec: 12 }), board(), { model: 'kling-v3-pro-i2v', firstFrameUrl: 'u', resolution: '1080p' });
    assert.equal(kling.duration, 10);
    assert.ok(!('aspect_ratio' in kling), 'Kling 3 Pro has no aspect input');
    assert.ok(!('resolution' in kling), 'Kling 3 Pro has no resolution input');

    const hunyuan = buildAnimateParams(panel(), board({}, { aspect_ratio: '1:1' }), { model: 'hunyuan-video-1.5-i2v', firstFrameUrl: 'u' });
    assert.ok(!('duration' in hunyuan));
    assert.ok(!('aspect_ratio' in hunyuan), '1:1 not offered and no auto');

    const ltx = buildAnimateParams(panel(), board([], { aspect_ratio: '4:3' }), { model: 'ltx-2.5-fast-i2v', firstFrameUrl: 'u' });
    assert.equal(ltx.aspect_ratio, 'auto', '4:3 not offered → follow the first frame');
    assert.equal(ltx.duration, 8, '7s ties between 6 and 8 → longer');

    const wan = buildAnimateParams(panel(), board([], { aspect_ratio: '3:4' }), { model: 'wan-3.0-i2v', firstFrameUrl: 'u' });
    assert.equal(wan.aspect_ratio, '3:4');

    assert.throws(() => buildAnimateParams(panel(), board(), { model: 'nope', firstFrameUrl: 'u' }), /Unknown image-to-video/);
    assert.throws(() => buildAnimateParams(panel(), board(), {}), /No first frame/);
});

test('first frame: rendered frame wins, sketch is a noted fallback', () => {
    assert.deepEqual(pickFirstFrame({ sketch: { url: 's' }, frame: { url: 'f' } }), { url: 'f', source: 'frame', note: null });
    const fallback = pickFirstFrame({ sketch: { url: 's' }, frame: { status: 'failed', error: 'x' } });
    assert.equal(fallback.url, 's');
    assert.equal(fallback.source, 'sketch');
    assert.match(fallback.note, /sketch/);
    assert.equal(pickFirstFrame({}).url, null);
    assert.equal(pickFirstFrame(undefined).source, null);
});

// ── Cost ─────────────────────────────────────────────────────────────────────

test('cost estimate is rough and labelled as such', () => {
    const c = estimateCost({ sketches: 12 });
    assert.equal(c.usd, 0.24);
    assert.equal(c.label, '≈ $0.24 (rough estimate)');
    assert.equal(estimateCost({ renders: 1 }).usd, 0.044);
    assert.equal(estimateCost({ sketches: 10, renders: 10 }).usd, 0.64);
    assert.ok(estimateCost({ renders: 1, renderModel: 'nano-banana-pro-edit' }).usd > 0.044);
    assert.equal(estimateCost({ renders: 1, renderModel: 'unknown' }).usd, 0.044);
    assert.equal(estimateCost().usd, 0);
    assert.equal(formatUsd(0.044), '$0.044');
    assert.equal(formatUsd(0.02), '$0.02');
    assert.equal(formatUsd(1.2), '$1.20');
    assert.equal(formatUsd(0), '$0.00');
});

// ── Export ───────────────────────────────────────────────────────────────────

test('shotlist CSV has the documented columns and escapes commas, quotes and newlines', () => {
    const p = panel({
        id: 'P2',
        node_id: 'N2-wrong-A',
        scene: 'Dock, night',
        action: 'She shouts "Help!" toward the office',
        dialogue: [{ speaker: 'Maya', line: 'Help, now!' }, { speaker: 'Dev', line: '…' }],
    });
    const media = { P2: { sketch: { status: 'done', url: 'https://x/s.png?a=1,2' }, video: { status: 'done', url: 'https://x/v.mp4', model: 'seedance-2.0-fast-i2v' } } };
    const csv = exportShotlistCSV(board([p]), media);
    const [header, row, ...rest] = parseCSV(csv);
    assert.equal(rest.length, 0);
    assert.deepEqual(header, ['panel_id', 'node_id', 'scene', 'shot', 'angle', 'move', 'lens', 'characters', 'action', 'dialogue', 'sketch_url', 'frame_url', 'video_url', 'video_model']);
    const rec = Object.fromEntries(header.map((h, i) => [h, row[i]]));
    assert.equal(rec.panel_id, 'P2');
    assert.equal(rec.node_id, 'N2-wrong-A');
    assert.equal(rec.scene, 'Dock, night');
    assert.equal(rec.lens, '47');
    assert.equal(rec.characters, 'Maya: kneeling by the pallet, focused');
    assert.equal(rec.action, 'She shouts "Help!" toward the office');
    assert.equal(rec.dialogue, 'Maya: Help, now!\nDev: …');
    assert.equal(rec.sketch_url, 'https://x/s.png?a=1,2');
    assert.equal(rec.frame_url, '');
    assert.equal(rec.video_url, 'https://x/v.mp4');
    assert.equal(rec.video_model, 'seedance-2.0-fast-i2v');
    assert.ok(csv.includes('"She shouts ""Help!"" toward the office"'));
    assert.ok(csv.includes('"Dock, night"'));
    assert.equal(shotlistRows(board([]), {}).length, 1, 'header only');
});

test('storyboard JSON export round-trips through import, media and sheets included', () => {
    const sb = board([panel(), panel({ id: 'P2', node_id: 'N3' })]);
    const media = { P1: { sketch: { status: 'done', url: 's1' }, frame: { status: 'done', url: 'f1' }, video: { status: 'done', url: 'v1', model: 'kling-v4-i2v' } } };
    const cast = [{ uid: 'a', name: 'Maya', description: 'mid-30s, hi-vis vest', sheetUrl: 'https://x/maya.png' }, { uid: 'b', name: 'Dev', description: '', sheetUrl: '' }];
    const json = exportStoryboardJSON(sb, { media, cast, now: () => '2026-10-22T00:00:00.000Z' });
    const out = JSON.parse(json);
    assert.equal(out.studio.format, 'storyboard-studio/1');
    assert.deepEqual(validateStoryboard(out), [], 'the export is still a valid Storyboard');

    const back = parseStoryboardImport(json);
    assert.deepEqual(back.storyboard, normalizeStoryboard(sb));
    assert.equal(back.media.P1.sketch.url, 's1');
    assert.equal(back.media.P1.video.model, 'kling-v4-i2v');
    assert.equal(back.media.P2, undefined);
    assert.equal(back.cast.find((c) => c.name === 'Maya').sheetUrl, 'https://x/maya.png');
    assert.equal(back.cast.find((c) => c.name === 'Dev').description, 'forklift operator, grey hoodie');

    assert.equal(parseStoryboardImport(JSON.stringify({ storyboard: sb })).storyboard.panels.length, 2, 'planner response shape');
    assert.throws(() => parseStoryboardImport('{nope'), /Not valid JSON/);
    assert.throws(() => parseStoryboardImport(JSON.stringify({ nodes: [{ id: 'N1', type: 'scene' }] })), /branch map/);
    assert.throws(() => parseStoryboardImport(JSON.stringify({ title: 'x' })), /panels/);
});

// ── Planner wrapper ──────────────────────────────────────────────────────────

const fakeFetch = (status, body) => async (url, init) => {
    fakeFetch.last = { url, init };
    return { ok: status >= 200 && status < 300, status, json: async () => (body === undefined ? Promise.reject(new Error('no json')) : body) };
};

test('planner request body is cleaned and clamped', () => {
    const body = plannerRequest({ source: '  A plot.  ', characters: [{ name: ' Maya ', description: ' vest ' }, { name: '' }], aspect_ratio: '21:9', panels_per_node: 9, max_panels: 0 });
    assert.deepEqual(body, { source: 'A plot.', characters: [{ name: 'Maya', description: 'vest' }], aspect_ratio: '16:9', panels_per_node: 4, max_panels: 1 });
    assert.equal(plannerRequest({ source: { nodes: [] } }).source, '{"nodes":[]}');
    assert.throws(() => plannerRequest({ source: '   ' }), PlannerError);
});

test('planStoryboard posts the contract and normalizes the result; errors carry status', async () => {
    const sb = await planStoryboard({ source: 'plot', characters: [] }, { fetchImpl: fakeFetch(200, { storyboard: { title: 'T', aspect_ratio: '9:16', characters: [], panels: [{ id: 'P1', action: 'x' }] } }) });
    assert.equal(fakeFetch.last.url, '/api/storyboard');
    assert.equal(fakeFetch.last.init.method, 'POST');
    assert.equal(JSON.parse(fakeFetch.last.init.body).source, 'plot');
    assert.equal(sb.aspect_ratio, '9:16');
    assert.equal(sb.panels[0].shot, 'medium');
    assert.deepEqual(sb.panels[0].dialogue, []);

    for (const [status, re] of [[404, /not installed/], [503, /not configured.*no key/], [422, /valid storyboard/], [502, /upstream/]]) {
        await assert.rejects(
            planStoryboard({ source: 'plot' }, { fetchImpl: fakeFetch(status, status === 404 ? undefined : { error: 'no key' }) }),
            (err) => err instanceof PlannerError && err.status === status && re.test(err.message),
        );
    }
    await assert.rejects(
        planStoryboard({ source: 'plot' }, { fetchImpl: fakeFetch(422, { error: 'The storyboard did not pass validation', errors: ['panel P1: lens 50'] }) }),
        /did not pass validation; panel P1: lens 50/,
    );
    await assert.rejects(planStoryboard({ source: 'plot' }, { fetchImpl: async () => { throw new TypeError('fetch failed'); } }), /Could not reach/);
});

test('checkPlanner never throws', async () => {
    assert.deepEqual(await checkPlanner({ fetchImpl: fakeFetch(200, { available: true }) }), { available: true });
    assert.equal((await checkPlanner({ fetchImpl: fakeFetch(200, { available: false }) })).available, false);
    assert.match((await checkPlanner({ fetchImpl: fakeFetch(404) })).reason, /not installed/);
    assert.equal((await checkPlanner({ fetchImpl: async () => { throw new Error('offline'); } })).available, false);
});

// ── Editing helpers, grouping, recovery ──────────────────────────────────────

test('panel ids, duplicate, move and missing-id normalization', () => {
    const panels = [panel({ id: 'P1' }), panel({ id: 'P3' }), panel({ id: 'X' })];
    assert.equal(nextPanelId(panels), 'P4');
    assert.equal(newPanel(panels).id, 'P4');
    const dup = duplicatePanel(panels, 'P1');
    assert.deepEqual(dup.map((p) => p.id), ['P1', 'P4', 'P3', 'X']);
    assert.notEqual(dup[1].characters, panels[0].characters, 'deep copy');
    assert.deepEqual(movePanel(panels, 'P3', -1).map((p) => p.id), ['P3', 'P1', 'X']);
    assert.equal(movePanel(panels, 'P1', -1), panels);
    const sb = normalizeStoryboard({ panels: [{ action: 'a' }, { action: 'b' }] });
    assert.deepEqual(sb.panels.map((p) => p.id), ['P1', 'P2']);
    assert.deepEqual(validateStoryboard(sb), []);
});

test('validation problems split into board-level and per-panel', () => {
    const errors = validateStoryboard(board([panel({ lens: 50, characters: [{ name: 'Zed', pose: '', expression: '' }] })]));
    const { board: b, panels } = groupProblems([...errors, 'no panels']);
    assert.deepEqual(b, ['no panels']);
    assert.deepEqual(panels.P1, ['lens 50', 'Zed is not in the cast']);
});

test('board groups follow reading order by node, or by scene for plots', () => {
    const byNode = boardGroups([panel({ id: 'P1', node_id: 'N1' }), panel({ id: 'P2', node_id: 'N1' }), panel({ id: 'P3', node_id: 'N2' }), panel({ id: 'P4', node_id: 'N1' })]);
    assert.deepEqual(byNode.map((g) => [g.label, g.panels.map((p) => p.id)]), [['N1', ['P1', 'P2']], ['N2', ['P3']], ['N1', ['P4']]]);
    const byScene = boardGroups([panel({ id: 'P1', scene: 'A' }), panel({ id: 'P2', scene: 'A' }), panel({ id: 'P3', scene: '' })]);
    assert.deepEqual(byScene.map((g) => g.label), ['A', 'Untitled scene']);
});

test('branch map summary and cast prefill', () => {
    const map = { title: 'Choking', characters: [{ name: 'Ana' }, { name: 'Li' }], nodes: [{ id: 'N1', type: 'scene', video: 'N1.mp4' }, { id: 'N1-wrong-A', type: 'consequence', video: null }, { id: 'N2-end', type: 'ending', video: 'N2-end.mp4' }] };
    assert.deepEqual(branchMapSummary(map), { title: 'Choking', total: 3, filmable: 2, characters: ['Ana', 'Li'] });
    assert.equal(branchMapSummary({ title: 'no nodes' }), null);
    let n = 0;
    const cast = mergeCast([{ uid: 'x', name: 'ana', description: '', sheetUrl: 'https://x/a.png' }], [{ name: 'Ana', description: 'teacher' }, { name: 'Li' }], () => `u${++n}`);
    assert.deepEqual(cast, [
        { uid: 'x', name: 'ana', description: 'teacher', sheetUrl: 'https://x/a.png' },
        { uid: 'u1', name: 'Li', description: '', sheetUrl: '' },
    ]);
});

test('reload recovery resumes jobs with a request id and fails the rest', () => {
    const { media, resumes } = reviveMedia({
        P1: { sketch: { status: 'running', requestId: 'req-1' }, frame: { status: 'done', url: 'f' } },
        P2: { video: { status: 'running' } },
    });
    assert.deepEqual(resumes, [{ panelId: 'P1', kind: 'sketch', requestId: 'req-1' }]);
    assert.equal(media.P1.sketch.status, 'running');
    assert.equal(media.P1.frame.url, 'f');
    assert.equal(media.P2.video.status, 'failed');
    assert.match(media.P2.video.error, /Interrupted/);
    assert.deepEqual(panelsMissing([panel({ id: 'P1' }), panel({ id: 'P2' }), panel({ id: 'P3' })], { P1: media.P1, P3: { sketch: { url: 'old', status: 'failed' } } }).map((p) => p.id), ['P2']);
});

test('runPool caps concurrency, keeps order, collects errors and honours stop', async () => {
    let active = 0;
    let peak = 0;
    const results = await runPool([1, 2, 3, 4, 5], 2, async (n) => {
        active++;
        peak = Math.max(peak, active);
        await new Promise((r) => setTimeout(r, 5));
        active--;
        if (n === 3) throw new Error('boom');
        return n * 10;
    });
    assert.equal(peak, 2);
    assert.deepEqual(results.map((r) => (r.ok ? r.value : r.error.message)), [10, 20, 'boom', 40, 50]);

    let started = 0;
    const stopped = await runPool([1, 2, 3, 4], 1, async () => { started++; }, { shouldStop: () => started >= 2 });
    assert.equal(started, 2);
    assert.equal(stopped.filter(Boolean).length, 2);
});

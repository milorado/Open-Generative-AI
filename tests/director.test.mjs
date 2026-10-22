import test from 'node:test';
import assert from 'node:assert/strict';

import { gatewayModels } from '../packages/studio/src/models.js';
import { presets } from '../packages/studio/src/presets/presets.js';
import {
    DIRECTOR_MODEL,
    MAX_PROMPT_CHARS,
    directorProfile,
    buildDirectorSystemPrompt,
    buildDirectorUserMessage,
    buildDirectorRequest,
    validateDirectorInput,
    parseDirectorResponse,
    stripWrapping,
} from '../lib/director/prompts.js';
import * as G from '../lib/director/guidance.js';

test('every prompt-taking catalog model gets a profile; prompt-less ones do not', () => {
    for (const [endpoint, model] of Object.entries(gatewayModels)) {
        const profile = directorProfile(endpoint);
        if (model.hasPrompt === false) assert.equal(profile, null, endpoint);
        else assert.ok(profile && profile.blocks.length > 0, endpoint);
    }
    assert.equal(directorProfile('not-a-model'), null);
    assert.equal(directorProfile('toString'), null);
});

test('guidance is picked by model family and kind', () => {
    const seedance = buildDirectorSystemPrompt('seedance-2.5');
    assert.ok(seedance.includes(G.SEEDANCE) && seedance.includes(G.PERFORMANCE) && seedance.includes(G.VIDEO));
    assert.ok(!seedance.includes(G.SILENT), 'Seedance renders audio');

    const kling = buildDirectorSystemPrompt('kling-v4-i2v');
    assert.ok(kling.includes(G.KLING) && kling.includes(G.SILENT), 'Kling 4 has no audio field');
    assert.ok(!kling.includes(G.SEEDANCE));
    assert.ok(!buildDirectorSystemPrompt('kling-v3-pro').includes(G.SILENT), 'Kling 3 Pro generates audio');
    assert.ok(buildDirectorSystemPrompt('wan-3.0').includes(G.WAN));
    assert.ok(buildDirectorSystemPrompt('kling-v3-pro-motion-control').includes(G.RECAST));

    const gpt = buildDirectorSystemPrompt('gpt-image-2');
    assert.ok(gpt.includes(G.IMAGE) && gpt.includes(G.GPT_IMAGE) && !gpt.includes(G.VIDEO));
    const edit = buildDirectorSystemPrompt('nano-banana-pro-edit');
    assert.ok(edit.includes(G.EDIT) && !edit.includes(G.GPT_IMAGE));

    const tts = buildDirectorSystemPrompt('elevenlabs-tts-v4');
    assert.ok(tts.includes(G.TTS) && !tts.includes(G.VISUAL), 'speech gets no camera rules');
    assert.ok(buildDirectorSystemPrompt('elevenlabs-music').includes(G.MUSIC));
    assert.ok(buildDirectorSystemPrompt('elevenlabs-sfx').includes(G.SFX));

    for (const endpoint of ['seedance-2.5', 'gpt-image-2', 'elevenlabs-tts-v4']) {
        const system = buildDirectorSystemPrompt(endpoint);
        assert.ok(system.startsWith(G.CORE) && system.endsWith(G.OUTPUT), endpoint);
    }
});

test('the system prompt is stable for a model (cacheable)', () => {
    assert.equal(buildDirectorSystemPrompt('seedance-2.5'), buildDirectorSystemPrompt('seedance-2.5'));
});

test('input validation', () => {
    assert.match(validateDirectorInput(null).error, /JSON object/);
    assert.match(validateDirectorInput({ model: 'seedance-2.5' }).error, /prompt/);
    assert.match(validateDirectorInput({ prompt: '   ', model: 'seedance-2.5' }).error, /prompt/);
    assert.match(validateDirectorInput({ prompt: 'x'.repeat(MAX_PROMPT_CHARS + 1), model: 'seedance-2.5' }).error, /longer/);
    assert.match(validateDirectorInput({ prompt: 'x', model: 'gpt-5' }).error, /catalog/);
    assert.match(validateDirectorInput({ prompt: 'x', model: '__proto__' }).error, /catalog/);
    assert.match(validateDirectorInput({ prompt: 'x', model: 'sync-lipsync-v3' }).error, /no prompt/);
    assert.match(validateDirectorInput({ prompt: 'x', model: 'seedance-2.5', preset_id: 'nope' }).error, /preset/);

    const ok = validateDirectorInput({ prompt: '  a cat  ', model: 'seedance-2.5', preset_id: 'seedance-directed-oner' });
    assert.equal(ok.error, undefined);
    assert.equal(ok.prompt, 'a cat');
    assert.equal(ok.preset.id, 'seedance-directed-oner');
    assert.equal(validateDirectorInput({ prompt: 'x', model: 'seedance-2.5' }).preset, null);
});

test('user message carries model, preset references and run settings', () => {
    const preset = presets.find((p) => p.id === 'ugc-testimonial');
    const msg = buildDirectorUserMessage({ prompt: 'DRAFT TEXT', model: preset.model, preset });
    assert.match(msg, /Seedance 2\.5 Reference \(seedance-2\.5-reference\)/);
    assert.match(msg, /@Image1 = Product; @Image2 = Avatar/);
    assert.match(msg, /duration: 15s/);
    assert.match(msg, /aspect_ratio: 9:16/);
    assert.match(msg, /<draft>\nDRAFT TEXT\n<\/draft>$/);

    const i2v = presets.find((p) => p.id === 'performance-take');
    assert.match(buildDirectorUserMessage({ prompt: 'x', model: i2v.model, preset: i2v }), /start frame = Character still/);
    assert.doesNotMatch(buildDirectorUserMessage({ prompt: 'x', model: 'flux-3' }), /Preset:/);
});

test('request follows the Messages API shape', () => {
    const { headers, body } = buildDirectorRequest({ prompt: 'a cat', model: 'gpt-image-2', preset: null });
    assert.equal(headers['anthropic-version'], '2023-06-01');
    assert.equal(headers['anthropic-beta'], 'server-side-fallback-2026-07-01');
    assert.ok(!('x-api-key' in headers), 'the key is added by the route');
    assert.equal(body.model, DIRECTOR_MODEL);
    assert.equal(body.model, 'claude-opus-5-5');
    assert.equal(body.fallbacks, 'default');
    assert.equal(body.output_config.effort, 'medium');
    assert.ok(!('thinking' in body) && !('temperature' in body), 'Opus 5.5 rejects disabled thinking and sampling params');
    assert.equal(body.system[0].text, buildDirectorSystemPrompt('gpt-image-2'));
    assert.equal(body.messages.length, 1);
    assert.equal(body.messages[0].role, 'user');
});

test('response parsing returns only the prompt text', () => {
    const data = {
        stop_reason: 'end_turn',
        content: [
            { type: 'thinking', thinking: '' },
            { type: 'text', text: 'SCENE CONTEXT\nA barista.' },
        ],
    };
    assert.equal(parseDirectorResponse(data), 'SCENE CONTEXT\nA barista.');
    assert.equal(parseDirectorResponse({ stop_reason: 'end_turn', content: [{ type: 'text', text: '```json\n{"a":1}\n```' }] }), '{"a":1}');
    assert.throws(() => parseDirectorResponse({ stop_reason: 'refusal', content: [] }), (e) => e.status === 422);
    assert.throws(() => parseDirectorResponse({ stop_reason: 'end_turn', content: [] }), (e) => e.status === 502);
    assert.throws(() => parseDirectorResponse({ stop_reason: 'max_tokens', content: [{ type: 'text', text: 'half' }] }), /ran out/);
});

test('stripWrapping only removes a wrapper around the whole reply', () => {
    assert.equal(stripWrapping('<prompt>\nhello\n</prompt>'), 'hello');
    assert.equal(stripWrapping('says { hi } and ```x```'), 'says { hi } and ```x```');
});

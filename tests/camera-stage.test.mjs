import test from 'node:test';
import assert from 'node:assert/strict';

import {
    ASPECTS, aspectInfo, DEFAULT_SHOT, SHOT_PRESETS, LIMITS, LOOK_MODELS, DEPTH_MODEL,
    normalizeShot, verticalFov, cameraPose, depthRange, depthShade, describeShot,
    lookPrompt, depthPrompt, motionPrompt,
} from '../packages/studio/src/cameraStage.js';
import { gatewayModels } from '../packages/studio/src/models.js';
import { getGatewayModel, toFalInput } from '../lib/falGateway.js';
import { estimateCost } from '../packages/studio/src/pricing.js';

const close = (a, b, eps = 1e-6) => assert.ok(Math.abs(a - b) < eps, `${a} ≉ ${b}`);

test('normalizeShot fills gaps, clamps and wraps the orbit', () => {
    assert.deepEqual(normalizeShot(), DEFAULT_SHOT);
    assert.deepEqual(normalizeShot({ lens: 'x', height: null }), DEFAULT_SHOT);
    const s = normalizeShot({ azimuth: 270, height: 99, distance: -1, aim: 2, roll: -90, lens: 500 });
    assert.equal(s.azimuth, -90);
    assert.equal(s.height, LIMITS.height.max);
    assert.equal(s.distance, LIMITS.distance.min);
    assert.equal(s.aim, 1);
    assert.equal(s.roll, LIMITS.roll.min);
    assert.equal(s.lens, LIMITS.lens.max);
    assert.equal(normalizeShot({ azimuth: -190 }).azimuth, 170);
    assert.equal(normalizeShot({ azimuth: 180 }).azimuth, -180);
});

test('every preset is a valid shot', () => {
    for (const p of SHOT_PRESETS) {
        const full = { ...DEFAULT_SHOT, ...p.shot };
        assert.deepEqual(normalizeShot(full), full, p.id);
    }
});

test('verticalFov follows the full-frame sensor on the long side', () => {
    // 50 mm on a 3:2 frame is the textbook 27.0° vertical (36 × 24 mm).
    close(verticalFov(50, 3 / 2), 2 * Math.atan(12 / 50) * 180 / Math.PI);
    // Portrait: the long side is vertical, so it gets the full 36 mm.
    close(verticalFov(50, 9 / 16), 2 * Math.atan(18 / 50) * 180 / Math.PI);
    assert.ok(verticalFov(24, 16 / 9) > verticalFov(85, 16 / 9));
});

test('cameraPose puts azimuth 0 in front (+z) and 90 on +x', () => {
    const front = cameraPose({ azimuth: 0, distance: 3, height: 0.5, aim: 0.4 });
    close(front.position[0], 0);
    close(front.position[2], 3);
    assert.equal(front.position[1], 0.5);
    assert.deepEqual(front.target, [0, 0.4, 0]);
    const side = cameraPose({ azimuth: 90, distance: 2 });
    close(side.position[0], 2);
    close(side.position[2], 0);
});

test('depthRange brackets the model; depthShade gives it strong relief', () => {
    const box = [[-0.25, 0, -0.25], [0.25, 1, 0.25]];
    const range = depthRange([0, 0.5, 3], box);
    const nearest = Math.hypot(0.25, 0.5, 2.75);
    const farthest = Math.hypot(0.25, 0.5, 3.25);
    close(range.near, nearest * 0.75);
    close(range.far, farthest * 2);
    assert.equal(depthShade(range.near, range), 1);
    assert.equal(depthShade(range.far, range), 0);
    assert.equal(depthShade(100, range), 0);
    const front = depthShade(nearest, range);
    const back = depthShade(farthest, range);
    assert.ok(front > back + 0.15, `subject relief ${front} → ${back}`);
    assert.ok(front < 1 && back > 0, 'the subject is not clipped');
    // A camera inside the box still gets a positive near plane.
    assert.ok(depthRange([0, 0.5, 0], box).near >= 0.01);
});

test('describeShot reads like a camera note', () => {
    assert.equal(describeShot(DEFAULT_SHOT), 'an eye-level shot from the front, full shot, 35 mm lens');
    assert.match(describeShot({ height: 0.05, distance: 1.5, aim: 0.6 }), /low-angle/);
    assert.match(describeShot({ height: 3.6, distance: 0.35, aim: 0.3 }), /top-down overhead/);
    assert.match(describeShot({ azimuth: 90 }), /right side, in profile/);
    assert.match(describeShot({ azimuth: -40 }), /front-left/);
    assert.match(describeShot({ azimuth: 180 }), /from behind/);
    assert.match(describeShot({ distance: 1, lens: 85 }), /close-up, 85 mm/);
    assert.match(describeShot({ roll: -15 }), /tilted 15°/);
});

test('prompts carry the camera, the subject and the setting', () => {
    const shot = { azimuth: 30, height: 0.2, lens: 24 };
    const look = lookPrompt(shot, '  a rainy   street ');
    assert.match(look, /Keep the exact camera: .*24 mm/);
    assert.match(look, /a rainy street/);
    assert.match(lookPrompt(shot), /believable real-world setting/);
    const depth = depthPrompt(shot, { subject: 'a firefighter', scene: 'at dusk' });
    assert.match(depth, /A firefighter, at dusk\./);
    assert.match(depthPrompt(shot), /The subject\./);
    assert.equal(motionPrompt(shot, 'She turns'), `She turns. Camera: ${describeShot(shot)}, holding this framing.`);
});

test('frame models are in the catalog and priced', () => {
    for (const id of [...LOOK_MODELS, DEPTH_MODEL]) {
        assert.ok(gatewayModels[id], `${id} missing from the catalog`);
        assert.ok(estimateCost(id, { aspect_ratio: '16:9', resolution: '1k' }).usd > 0, `${id} has no price`);
    }
    for (const a of ASPECTS) assert.equal(aspectInfo(a.id), a);
    assert.equal(aspectInfo('nope'), ASPECTS[0]);
});

test('the depth model maps aspect to image_size and never re-estimates depth', () => {
    const model = getGatewayModel(DEPTH_MODEL);
    assert.equal(model.fal.id, 'fal-ai/z-image/turbo/controlnet');
    for (const [aspect, size] of [['16:9', 'landscape_16_9'], ['9:16', 'portrait_16_9'], ['1:1', 'square_hd'], ['4:3', 'landscape_4_3']]) {
        const input = toFalInput(model, { prompt: 'p', image_url: 'https://x/d.png', aspect_ratio: aspect, control_scale: 0.6 });
        assert.equal(input.image_size, size);
        assert.equal(input.preprocess, 'none');
        assert.equal(input.image_url, 'https://x/d.png');
        assert.equal(input.control_scale, 0.6);
        assert.equal(input.aspect_ratio, undefined);
    }
    assert.equal(toFalInput(model, { prompt: 'p', image_url: 'u' }).control_scale, 0.75);
});

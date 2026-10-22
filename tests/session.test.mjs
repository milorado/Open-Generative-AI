import test from 'node:test';
import assert from 'node:assert/strict';

import {
    SESSION_MAX_AGE,
    createSessionToken,
    verifySessionToken,
    safeEqual,
    gateMode,
    isPublicPath,
    sanitizeNextPath,
} from '../lib/session.js';

const NOW = Date.UTC(2026, 9, 22);

test('a fresh token verifies with the same password', async () => {
    const token = await createSessionToken('hunter2', NOW);
    assert.match(token, /^v1\.\d+\.[A-Za-z0-9_-]+$/);
    assert.equal(await verifySessionToken(token, 'hunter2', NOW), true);
    assert.equal(await verifySessionToken(token, 'hunter2', NOW + (SESSION_MAX_AGE - 60) * 1000), true);
});

test('tokens expire after 30 days', async () => {
    const token = await createSessionToken('hunter2', NOW);
    assert.equal(SESSION_MAX_AGE, 30 * 24 * 60 * 60);
    assert.equal(await verifySessionToken(token, 'hunter2', NOW + SESSION_MAX_AGE * 1000), false);
});

test('changing the password invalidates existing tokens', async () => {
    const token = await createSessionToken('hunter2', NOW);
    assert.equal(await verifySessionToken(token, 'hunter3', NOW), false);
    assert.equal(await verifySessionToken(token, '', NOW), false);
    assert.equal(await verifySessionToken(token, undefined, NOW), false);
});

test('tampered or malformed tokens are rejected', async () => {
    const token = await createSessionToken('hunter2', NOW);
    const [, expiry, sig] = token.split('.');
    const later = String(Number(expiry) + 86400);
    for (const bad of [
        `v1.${later}.${sig}`,                   // extended expiry, old signature
        `v2.${expiry}.${sig}`,
        `v1.${expiry}.${sig.slice(0, -1)}A`,
        `v1.${expiry}`,
        `v1.${expiry}.${sig}.x`,
        `v1.-1.${sig}`,
        `v1.1e10.${sig}`,
        '',
        undefined,
        null,
    ]) {
        assert.equal(await verifySessionToken(bad, 'hunter2', NOW), false, String(bad));
    }
});

test('safeEqual compares exactly', async () => {
    assert.equal(await safeEqual('abc', 'abc'), true);
    assert.equal(await safeEqual('abc', 'abd'), false);
    assert.equal(await safeEqual('abc', 'abcd'), false);
    assert.equal(await safeEqual('', ''), true);
    assert.equal(await safeEqual('abc', undefined), false);
    assert.equal(await safeEqual(null, 'abc'), false);
});

test('gate mode: on with a password, fail closed in production without one', () => {
    assert.equal(gateMode('pw', 'production'), 'on');
    assert.equal(gateMode('pw', 'development'), 'on');
    assert.equal(gateMode('', 'production'), 'unconfigured');
    assert.equal(gateMode(undefined, 'production'), 'unconfigured');
    assert.equal(gateMode(undefined, 'development'), 'off');
    assert.equal(gateMode(undefined, 'test'), 'off');
});

test('only the login flow, Next internals and static files are public', () => {
    for (const p of ['/login', '/api/login', '/api/logout', '/_next/static/chunks/a.js', '/__nextjs_original-stack-frame', '/banner.png', '/assets/logo.svg', '/favicon.ico']) {
        assert.equal(isPublicPath(p), true, p);
    }
    for (const p of ['/', '/studio', '/studio/video', '/api/api/v1/upload_url', '/api/api/v1/flux.png', '/api/loginx', '/loginx', '/api/login/extra']) {
        assert.equal(isPublicPath(p), false, p);
    }
});

test('next paths stay on this site', () => {
    assert.equal(sanitizeNextPath('/studio'), '/studio');
    assert.equal(sanitizeNextPath('/studio/video?tab=i2v#x'), '/studio/video?tab=i2v#x');
    assert.equal(sanitizeNextPath('/studio/%2F%2Fevil.com'), '/studio/%2F%2Fevil.com');
    for (const bad of [
        '//evil.com',
        '//evil.com/studio',
        '/\\evil.com',
        '\\\\evil.com',
        'https://evil.com',
        'http:/evil.com',
        'javascript:alert(1)',
        'studio',
        '/\tevil',
        '/\n/evil.com',
        '/login',
        '/login?next=/studio',
        '/api/api/v1/upload_url',
        '',
        undefined,
        null,
        ['/studio'],
        `/${'a'.repeat(3000)}`,
    ]) {
        assert.equal(sanitizeNextPath(bad), '/', String(bad));
    }
    assert.equal(sanitizeNextPath('//evil.com', '/studio'), '/studio');
});

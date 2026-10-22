import test from 'node:test';
import assert from 'node:assert/strict';

import { isAllowedContentType, sanitizeFileName, parseUploadRequest, isAllowedUploadUrl, falInitiateUrl } from '../lib/upload.js';
import { initiateFalUpload } from '../lib/falGateway.js';

test('only image, video and audio content types are accepted', () => {
    for (const ok of ['image/png', 'image/jpeg', 'image/svg+xml', 'video/mp4', 'video/quicktime', 'audio/mpeg', 'audio/x-wav', 'Image/PNG']) {
        assert.equal(isAllowedContentType(ok), true, ok);
    }
    for (const bad of ['', 'application/pdf', 'text/html', 'application/octet-stream', 'image/', 'image', 'imagex/png', 'image/png\r\nX-Evil: 1', ' image/png', undefined, null, 42]) {
        assert.equal(isAllowedContentType(bad), false, String(bad));
    }
});

test('upload requests are validated and normalized', () => {
    assert.deepEqual(parseUploadRequest({ content_type: 'video/mp4', file_name: 'clip.mp4', multipart: true }), {
        contentType: 'video/mp4',
        fileName: 'clip.mp4',
        multipart: true,
    });
    assert.equal(parseUploadRequest({ content_type: 'image/png', file_name: 'a.png' }).multipart, false);
    assert.equal(parseUploadRequest({ content_type: 'image/png', multipart: 'yes' }).multipart, false);
    assert.match(parseUploadRequest({ content_type: 'application/zip', file_name: 'a.zip' }).error, /Unsupported file type/);
    assert.match(parseUploadRequest({}).error, /Unsupported file type "unknown"/);
    assert.ok(parseUploadRequest(null).error);
    assert.ok(parseUploadRequest('image/png').error);
});

test('file names lose path parts and get a default when empty', () => {
    assert.equal(sanitizeFileName('../../etc/passwd', 'image/png'), '.._.._etc_passwd');
    assert.equal(sanitizeFileName('a\u0000b.png', 'image/png'), 'a_b.png');
    assert.equal(sanitizeFileName(`${'x'.repeat(300)}.png`, 'image/png').length, 200);
    assert.ok(sanitizeFileName(`${'x'.repeat(300)}.png`, 'image/png').endsWith('.png'));
    assert.match(sanitizeFileName('', 'image/png'), /^\d+\.png$/);
    assert.match(sanitizeFileName(undefined, 'audio/x-wav'), /^\d+\.x$/);
    assert.match(sanitizeFileName('..', 'video/mp4'), /^\d+\.mp4$/);
    assert.match(sanitizeFileName('  ', 'image/svg+xml'), /^\d+\.svg$/);
});

test('signed upload URLs must be https on fal.media', () => {
    assert.equal(isAllowedUploadUrl('https://v3.fal.media/files/upload/abc?sig=1'), true);
    assert.equal(isAllowedUploadUrl('https://fal.media/files/abc'), true);
    assert.equal(isAllowedUploadUrl('https://v3b.fal.media/files/b/x'), true);
    for (const bad of ['http://v3.fal.media/x', 'https://evilfal.media/x', 'https://fal.media.evil.com/x', 'https://rest.fal.ai/x', 'not a url', '']) {
        assert.equal(isAllowedUploadUrl(bad), false, bad);
    }
});

test('initiate URLs match @fal-ai/client storage.js', () => {
    assert.equal(falInitiateUrl(false), 'https://rest.fal.ai/storage/upload/initiate?storage_type=fal-cdn-v3');
    assert.equal(falInitiateUrl(true), 'https://rest.fal.ai/storage/upload/initiate-multipart?storage_type=fal-cdn-v3');
});

function fakeFetch(status, body, calls) {
    return async (url, init) => {
        calls.push({ url, init });
        return new Response(JSON.stringify(body), { status, headers: { 'Content-Type': 'application/json' } });
    };
}

test('initiateFalUpload sends the fal client request and returns the signed URLs', async () => {
    const calls = [];
    const result = await initiateFalUpload('KEY', { contentType: 'image/png', fileName: 'a.png', multipart: false },
        fakeFetch(200, { upload_url: 'https://v3.fal.media/files/upload/x?s=1', file_url: 'https://v3b.fal.media/files/b/x/a.png' }, calls));
    assert.deepEqual(result, { upload_url: 'https://v3.fal.media/files/upload/x?s=1', file_url: 'https://v3b.fal.media/files/b/x/a.png' });
    assert.equal(calls.length, 1);
    assert.equal(calls[0].url, falInitiateUrl(false));
    assert.equal(calls[0].init.method, 'POST');
    assert.equal(calls[0].init.headers.Authorization, 'Key KEY');
    assert.deepEqual(JSON.parse(calls[0].init.body), { content_type: 'image/png', file_name: 'a.png' });

    await initiateFalUpload('KEY', { contentType: 'video/mp4', fileName: 'b.mp4', multipart: true },
        fakeFetch(200, { upload_url: 'https://v3.fal.media/m/x', file_url: 'https://v3b.fal.media/f' }, calls));
    assert.equal(calls[1].url, falInitiateUrl(true));
});

test('initiateFalUpload surfaces fal errors and unexpected upload hosts', async () => {
    await assert.rejects(
        initiateFalUpload('KEY', { contentType: 'image/png', fileName: 'a.png' }, fakeFetch(401, { detail: 'bad key' }, [])),
        (error) => error.status === 401 && error.body.detail === 'bad key',
    );
    await assert.rejects(
        initiateFalUpload('KEY', { contentType: 'image/png', fileName: 'a.png' }, fakeFetch(200, { file_url: 'https://v3b.fal.media/f' }, [])),
        (error) => error.status === 502,
    );
    await assert.rejects(
        initiateFalUpload('KEY', { contentType: 'image/png', fileName: 'a.png' }, fakeFetch(200, { upload_url: 'https://storage.example.com/x?sig=secret', file_url: 'https://v3b.fal.media/f' }, [])),
        (error) => error.status === 502 && /FAL_UPLOAD_HOSTS/.test(error.body.detail) && !error.body.detail.includes('secret'),
    );
});

// Server-side media helpers shared by Clipping and QC: run ffmpeg/ffprobe and
// fetch remote media into a temp dir. Needs ffmpeg + ffprobe on PATH (the Docker
// image installs them); FFMPEG_PATH / FFPROBE_PATH override the binaries.

import { spawn } from 'node:child_process';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';

export const FFMPEG = process.env.FFMPEG_PATH || 'ffmpeg';
export const FFPROBE = process.env.FFPROBE_PATH || 'ffprobe';

// Runs a binary; resolves { stdout, stderr } (Buffers) or rejects with the tail of stderr.
export function run(bin, args, { timeoutMs = 10 * 60 * 1000 } = {}) {
    return new Promise((resolve, reject) => {
        const child = spawn(bin, args, { stdio: ['ignore', 'pipe', 'pipe'] });
        const out = [];
        const err = [];
        const timer = setTimeout(() => child.kill('SIGKILL'), timeoutMs);
        child.stdout.on('data', (d) => out.push(d));
        child.stderr.on('data', (d) => err.push(d));
        child.on('error', (e) => {
            clearTimeout(timer);
            reject(e.code === 'ENOENT' ? new Error(`${bin} is not installed`) : e);
        });
        child.on('close', (code, signal) => {
            clearTimeout(timer);
            const stdout = Buffer.concat(out);
            const stderr = Buffer.concat(err);
            if (code === 0) return resolve({ stdout, stderr });
            const tail = stderr.toString('utf8').trim().split('\n').slice(-6).join('\n');
            reject(new Error(`${path.basename(bin)} ${signal ? `killed (${signal})` : `exited ${code}`}: ${tail}`));
        });
    });
}

export const ffmpeg = (args, opts) => run(FFMPEG, ['-hide_banner', '-nostdin', ...args], opts);
export const ffprobe = (args, opts) => run(FFPROBE, ['-hide_banner', ...args], opts);

// Stream/format info for a local file or URL.
export async function probe(input) {
    const { stdout } = await ffprobe(['-v', 'error', '-print_format', 'json', '-show_format', '-show_streams', input]);
    const data = JSON.parse(stdout.toString('utf8'));
    const video = data.streams?.find((s) => s.codec_type === 'video');
    const audio = data.streams?.find((s) => s.codec_type === 'audio');
    const [num, den] = String(video?.avg_frame_rate || '0/1').split('/').map(Number);
    return {
        duration: Number(data.format?.duration) || Number(video?.duration) || 0,
        width: video?.width || 0,
        height: video?.height || 0,
        fps: den ? num / den : 0,
        hasVideo: Boolean(video),
        hasAudio: Boolean(audio),
        raw: data,
    };
}

// A fresh temp dir; always pair with cleanup().
export async function makeTempDir(prefix = 'studio-media-') {
    return mkdtemp(path.join(/* turbopackIgnore: true */ tmpdir(), prefix));
}

export async function cleanup(dir) {
    if (dir) await rm(dir, { recursive: true, force: true });
}

// Only http(s) media is fetched; maxBytes guards against huge downloads.
export async function download(url, dir, { name = 'input', maxBytes = 2 * 1024 * 1024 * 1024 } = {}) {
    const parsed = new URL(url);
    if (!['http:', 'https:'].includes(parsed.protocol)) throw new Error('Only http(s) media URLs are allowed');
    const res = await fetch(parsed);
    if (!res.ok) throw new Error(`Download failed: ${res.status}`);
    const length = Number(res.headers.get('content-length') || 0);
    if (length > maxBytes) throw new Error('Media file is too large');
    const buf = Buffer.from(await res.arrayBuffer());
    if (buf.length > maxBytes) throw new Error('Media file is too large');
    const ext = path.extname(parsed.pathname).slice(0, 6) || '.bin';
    const file = path.join(/* turbopackIgnore: true */ dir, `${name}${ext}`);
    await writeFile(file, buf);
    return file;
}

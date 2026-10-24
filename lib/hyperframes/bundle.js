// "Send to HyperFrames": turns a library video item into a ready-to-render
// HyperFrames project (a .zip: index.html, compositions/*.html, the clip in
// assets/, captions.srt, README.txt) or a single index.html.

import { buildProject, buildComposition, canvasFor } from './composition.js';
import { buildCaptionGroups, toSrt } from './captions.js';

export const RENDER_COMMAND = 'npx hyperframes render --output final.mp4';

export const slugify = (text, fallback = 'clip') => String(text || '')
    .toLowerCase()
    .normalize('NFKD')
    .replace(/[\u0300-\u036f]/g, '')
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '')
    .slice(0, 40) || fallback;

const clamp = (n, lo, hi) => Math.min(hi, Math.max(lo, n));

/**
 * Validate the export request against the item.
 * @param {object} item  a library item (lib/library/db.js toItem)
 * @param {object} body  { clipDuration?, width?, height?, aspect?, title?, titleSubtitle?, endCard?, endSubtitle?,
 *                         captions?, keepAudio?, titleSeconds?, endSeconds?, format? }
 * @returns {{ error: string } | { options: object }}
 */
export function exportOptions(item, body = {}) {
    if (!item) return { error: 'Item not found' };
    if (item.kind !== 'video') return { error: 'Only video items can be sent to HyperFrames' };
    const params = item.params || {};
    const measured = Number(body.clipDuration);
    const fromParams = Number(params.duration ?? params.duration_seconds);
    const clipDuration = Number.isFinite(measured) && measured > 0 ? measured : (Number.isFinite(fromParams) && fromParams > 0 ? fromParams : null);
    if (!clipDuration) return { error: "The clip's duration is unknown: open it in the viewer so its length can be measured, or pass clipDuration" };
    if (clipDuration > 600) return { error: 'Clips longer than 10 minutes are not supported' };
    const width = Number(body.width);
    const height = Number(body.height);
    const canvas = canvasFor({
        width: Number.isFinite(width) && width > 0 ? width : undefined,
        height: Number.isFinite(height) && height > 0 ? height : undefined,
        aspect: typeof body.aspect === 'string' && body.aspect ? body.aspect : params.aspect_ratio,
    });
    const text = (v, max) => (typeof v === 'string' && v.trim() ? v.trim().slice(0, max) : null);
    const captionsText = typeof body.captions === 'string' ? body.captions.slice(0, 100000) : '';
    const title = text(body.title, 200);
    const endCard = text(body.endCard, 200);
    return {
        options: {
            format: body.format === 'html' ? 'html' : body.format === 'json' ? 'json' : 'zip',
            clipDuration: Math.round(clipDuration * 1000) / 1000,
            canvas,
            keepAudio: body.keepAudio !== false,
            title: title ? { text: title, subtitle: text(body.titleSubtitle, 300), duration: clamp(Number(body.titleSeconds) || 2, 0.5, 15) } : null,
            endCard: endCard ? { text: endCard, subtitle: text(body.endSubtitle, 300), duration: clamp(Number(body.endSeconds) || 2.5, 0.5, 15) } : null,
            captionsText,
            captions: buildCaptionGroups(captionsText, clipDuration),
        },
    };
}

function fmt(s) {
    return `${(Math.round(s * 10) / 10).toFixed(1)} s`;
}

export function buildReadme({ item, options, folder, embedded, assetName, duration, timeline, studioName = 'TomaClip' }) {
    const { width, height } = options.canvas;
    const row = (name, what) => `  ${name.padEnd(30)} ${what}`;
    const lines = [
        `HyperFrames project: ${folder}`,
        `Exported from the ${studioName} library on ${new Date().toISOString().slice(0, 10)}.`,
        '',
        `Source item   ${item.id} (${item.model})`,
        `Created       ${new Date(item.createdAt).toISOString()}`,
        ...(item.prompt ? [`Prompt        ${item.prompt.replace(/\s+/g, ' ').slice(0, 600)}`] : []),
        `Canvas        ${width}x${height}, ${fmt(duration)}`,
        '',
        'FILES',
        row('index.html', 'root composition: the clip plus one host per scene'),
        ...(timeline.some((t) => t.kind === 'title') ? [row('compositions/title-card.html', 'title card')] : []),
        ...(timeline.some((t) => t.kind === 'caption') ? [row('compositions/captions.html', 'every caption group (one captions track)')] : []),
        ...(timeline.some((t) => t.kind === 'end') ? [row('compositions/end-card.html', 'end card')] : []),
        ...(embedded ? [row(assetName, 'the clip, copied from the library')] : []),
        ...(options.captions.length ? [row('captions.srt', 'the captions as placed (clip-relative times)')] : []),
        '',
        'RENDER (Node.js 22+; the CLI uses your Chrome and FFmpeg)',
        `  cd ${folder}`,
        '  npx hyperframes lint',
        '  npx hyperframes preview                     # optional: watch / edit before rendering',
        `  ${RENDER_COMMAND}`,
        '  npx hyperframes render --docker --output final.mp4   # bit-for-bit reproducible',
        '',
    ];
    if (!embedded) {
        lines.push(
            'MEDIA',
            '  The clip is NOT inside this bundle (the library had no local copy), so',
            '  index.html points at its CDN URL, which may expire. For a self-contained',
            '  project, download it and point the <video id="clip"> src at the file:',
            `    mkdir -p assets && curl -L -o assets/clip.mp4 '${item.remoteUrl}'`,
            '',
        );
    }
    lines.push('TIMELINE');
    for (const t of timeline) {
        const label = t.kind === 'video' ? 'clip' : t.kind === 'caption' ? `caption "${t.text}"` : `${t.kind} card "${t.text}"`;
        lines.push(`  ${fmt(t.start).padStart(7)} - ${fmt(t.end).padEnd(7)}  ${label}`);
    }
    lines.push(
        '',
        'NOTES',
        '  Built to the HyperFrames contract: timed elements carry class="clip", data-start and',
        '  data-duration; one paused GSAP timeline per composition registered on window.__timelines;',
        '  no Date.now(), Math.random(), timers or fetches, so every render is identical.',
        '  Card text is editable as composition variables (HyperFrames Studio > Variables).',
        '  Captions sit inside the title-safe area; on 9:16 they stay in the 168-1330 px band',
        '  above the platform UI. Docs: https://hyperframes.heygen.com',
        '',
    );
    return lines.join('\n');
}

/**
 * Everything the route needs to answer: file list (zip) or one HTML file.
 * @param {object} item
 * @param {object} options  from exportOptions()
 * @param {{ localFile?: string, ext?: string }} media  local copy to embed, if any
 */
export function buildBundle(item, options, media = {}) {
    const embedded = Boolean(media.localFile);
    const assetName = `assets/clip.${media.ext || 'mp4'}`;
    const folder = `hyperframes-${slugify(item.title || options.title?.text || item.model)}-${item.id.slice(0, 8)}`;
    const common = {
        canvas: options.canvas,
        clipDuration: options.clipDuration,
        keepAudio: options.keepAudio,
        title: options.title,
        endCard: options.endCard,
        captions: options.captions,
        label: options.title?.text || item.title || item.model,
    };
    if (options.format === 'html') {
        if (!/^https:\/\//.test(item.remoteUrl || '')) return { error: 'This item has no https URL to reference from a single HTML file; download the .zip instead' };
        const built = buildComposition({ ...common, videoSrc: item.remoteUrl });
        return { kind: 'html', folder, filename: `${folder}.html`, html: built.html, duration: built.duration, timeline: built.timeline };
    }
    const videoSrc = embedded ? assetName : item.remoteUrl;
    if (!embedded && !/^https:\/\//.test(videoSrc || '')) return { error: 'The clip has neither a local copy nor an https URL' };
    const project = buildProject({ ...common, videoSrc });
    const readme = buildReadme({ item, options, folder, embedded, assetName, duration: project.duration, timeline: project.timeline, studioName: process.env.NEXT_PUBLIC_STUDIO_NAME || 'TomaClip' });
    const entries = project.files.map((f) => ({ name: `${folder}/${f.name}`, data: f.data }));
    entries.push({ name: `${folder}/README.txt`, data: readme });
    if (options.captions.length) entries.push({ name: `${folder}/captions.srt`, data: toSrt(options.captions) });
    if (embedded) entries.push({ name: `${folder}/${assetName}`, file: media.localFile });
    return {
        kind: 'zip',
        folder,
        filename: `${folder}.zip`,
        entries,
        embedded,
        duration: project.duration,
        timeline: project.timeline,
        readme,
        renderCommand: `cd ${folder} && ${RENDER_COMMAND}`,
    };
}

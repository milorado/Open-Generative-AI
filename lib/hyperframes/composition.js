// Builds a HyperFrames composition around one library video: optional title
// card -> the clip, full frame at its own aspect -> optional end card, with
// optional burned-in captions.
//   buildProject()      index.html + compositions/{title-card,captions,end-card}.html
//                       (the editable layout HyperFrames recommends; lints with
//                       0 errors / 0 warnings on hyperframes 0.8.185)
//   buildComposition()  the same in one self-contained index.html (0 errors; warns
//                       that cards/captions are not sub-compositions)
//
// Contract followed (github.com/heygen-com/hyperframes, skills/hyperframes/SKILL.md,
// docs/reference/html-schema.mdx, docs/concepts/determinism.mdx):
// - root #root has data-composition-id="main", data-start="0", data-width,
//   data-height and an explicit data-duration (the render length);
// - every timed element has an id, class="clip", data-start, data-duration
//   (seconds) and a Studio lane (data-track-index); paint order is z-index;
//   scene hosts carry data-composition-src and data-track-kind, and scene
//   files wrap styles/markup/scripts in <template> with the root styled as #root;
// - one paused GSAP timeline per composition, registered on window.__timelines
//   under its composition id after its tweens; only fromTo/to/set at fixed times, no Date.now, Math.random,
//   timers, network fetches or infinite repeats; GSAP never touches a .clip
//   (it animates a child) and no animated element has a CSS transform;
// - the <video> is never played/paused/seeked by script; it declares
//   data-has-audio="true" or is muted; no crossorigin;
// - captions: one caption lane (same data-track-index, data-track-kind="captions"),
//   absolutely positioned, one group visible at a time, a hard kill
//   (tl.set opacity 0 / visibility hidden) after each exit;
// - only bundled fonts (Montserrat, Inter); copy is editable through
//   data-composition-variables + data-var-text.

const STANDARD = [
    { ratio: 16 / 9, width: 1920, height: 1080 },
    { ratio: 9 / 16, width: 1080, height: 1920 },
    { ratio: 1, width: 1080, height: 1080 },
    { ratio: 4 / 3, width: 1440, height: 1080 },
    { ratio: 3 / 4, width: 1080, height: 1440 },
    { ratio: 4 / 5, width: 1080, height: 1350 },
    { ratio: 21 / 9, width: 2520, height: 1080 },
];

const even = (n) => Math.max(2, Math.round(n / 2) * 2);

/**
 * Canvas for a clip: the standard HyperFrames size for its aspect (short side
 * 1080), or a short-side-1080 canvas of its exact ratio.
 * @param {{ width?: number, height?: number, aspect?: string }} source
 */
export function canvasFor({ width, height, aspect } = {}) {
    let ratio = null;
    if (Number.isFinite(width) && Number.isFinite(height) && width > 0 && height > 0) ratio = width / height;
    else if (typeof aspect === 'string' && /^\d+(\.\d+)?:\d+(\.\d+)?$/.test(aspect)) {
        const [a, b] = aspect.split(':').map(Number);
        if (a > 0 && b > 0) ratio = a / b;
    }
    if (!ratio) ratio = 16 / 9;
    const match = STANDARD.find((s) => Math.abs(s.ratio - ratio) / s.ratio < 0.015);
    if (match) return { width: match.width, height: match.height };
    return ratio >= 1 ? { width: even(1080 * ratio), height: 1080 } : { width: 1080, height: even(1080 / ratio) };
}

export function orientationOf({ width, height }) {
    if (height > width * 1.05) return 'portrait';
    if (width > height * 1.05) return 'landscape';
    return 'square';
}

const escapeHtml = (s) => String(s ?? '').replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
const num = (n) => String(Math.round(n * 1000) / 1000);
const px = (n) => `${Math.round(n)}px`;

/**
 * Safe-zone layout for captions and cards, in canvas pixels.
 * Portrait follows HyperFrames' 9:16 guidance on 1080x1920: nothing in the
 * top 168 px, words inside the 168–1330 px band, captions at the bottom of
 * that band (about 600 px from the bottom), clear of the right-hand action
 * rail; everything inside the 80% title-safe box.
 */
export function layoutFor(canvas) {
    const { width: W, height: H } = canvas;
    const o = orientationOf(canvas);
    if (o === 'portrait') {
        return {
            orientation: o,
            captionBottom: H * (590 / 1920),
            captionSide: W * 0.12,
            captionMaxWidth: Math.min(900, W * 0.76),
            captionFont: Math.round(W * (60 / 1080)),
            cardTop: H * (168 / 1920),
            cardBottom: H * (590 / 1920),
            cardSide: W * 0.1,
            titleFont: Math.round(W * (96 / 1080)),
            subtitleFont: Math.round(W * (40 / 1080)),
        };
    }
    if (o === 'square') {
        return {
            orientation: o,
            captionBottom: H * 0.12,
            captionSide: W * 0.1,
            captionMaxWidth: W * 0.8,
            captionFont: Math.round(H * (54 / 1080)),
            cardTop: H * 0.1,
            cardBottom: H * 0.1,
            cardSide: W * 0.1,
            titleFont: Math.round(H * (84 / 1080)),
            subtitleFont: Math.round(H * (36 / 1080)),
        };
    }
    return {
        orientation: o,
        captionBottom: H * (100 / 1080),
        captionSide: W * 0.1,
        captionMaxWidth: Math.min(1600, W * 0.8),
        captionFont: Math.round(H * (52 / 1080)),
        cardTop: H * 0.1,
        cardBottom: H * 0.1,
        cardSide: W * 0.1,
        titleFont: Math.round(H * (96 / 1080)),
        subtitleFont: Math.round(H * (38 / 1080)),
    };
}

const DEFAULT_TITLE_SECONDS = 2;
const DEFAULT_END_SECONDS = 2.5;

function cardSpec(card, fallbackSeconds) {
    if (!card) return null;
    const text = typeof card === 'string' ? card : card.text;
    if (!text || !String(text).trim()) return null;
    const duration = Number(card.duration);
    return {
        text: String(text).trim().slice(0, 200),
        subtitle: typeof card.subtitle === 'string' && card.subtitle.trim() ? card.subtitle.trim().slice(0, 300) : null,
        duration: Number.isFinite(duration) && duration >= 0.5 && duration <= 15 ? duration : fallbackSeconds,
    };
}


// ── Plan: what plays when (shared by both output shapes) ──────────────────────

/**
 * @param {object} opts
 * @param {string} opts.videoSrc        'assets/clip.mp4' (bundled) or an https URL
 * @param {number} opts.clipDuration    seconds of the clip to show (its full length)
 * @param {{width:number,height:number}} [opts.canvas]   from canvasFor()
 * @param {boolean} [opts.keepAudio=true]   keep the clip's own sound in the mix
 * @param {string|{text,subtitle?,duration?}} [opts.title]    title card before the clip
 * @param {string|{text,subtitle?,duration?}} [opts.endCard]  end card after the clip
 * @param {Array<{start,end,text}>} [opts.captions]  groups from buildCaptionGroups (clip-relative seconds)
 * @param {string} [opts.label]         document <title>
 */
export function planComposition(opts) {
    const canvas = opts.canvas || canvasFor({});
    const clipDuration = Number(opts.clipDuration);
    if (!(clipDuration > 0 && clipDuration <= 3600)) throw new Error('clipDuration must be between 0 and 3600 seconds');
    if (typeof opts.videoSrc !== 'string' || !(opts.videoSrc.startsWith('assets/') || opts.videoSrc.startsWith('https://'))) {
        throw new Error('videoSrc must be a project path (assets/...) or an https URL');
    }
    const title = cardSpec(opts.title, DEFAULT_TITLE_SECONDS);
    const end = cardSpec(opts.endCard, DEFAULT_END_SECONDS);
    const clipStart = title ? title.duration : 0;
    const clipEnd = clipStart + clipDuration;
    const total = clipEnd + (end ? end.duration : 0);
    // Captions stay clip-relative here; each output shape offsets them as it needs.
    const captions = (opts.captions || [])
        .filter((c) => c && c.text && c.end > c.start && c.start < clipDuration)
        .map((c, i) => ({ id: `cap-${i + 1}`, start: c.start, end: Math.min(c.end, clipDuration), text: String(c.text).slice(0, 300) }));

    const timeline = [];
    if (title) timeline.push({ id: 'title-card', kind: 'title', start: 0, end: title.duration, text: title.text });
    timeline.push({ id: 'clip', kind: 'video', start: clipStart, end: clipEnd });
    for (const c of captions) timeline.push({ id: c.id, kind: 'caption', start: clipStart + c.start, end: clipStart + c.end, text: c.text });
    if (end) timeline.push({ id: 'end-card', kind: 'end', start: clipEnd, end: total, text: end.text });

    return {
        canvas,
        layout: layoutFor(canvas),
        videoSrc: opts.videoSrc,
        keepAudio: opts.keepAudio !== false,
        label: opts.label || title?.text || 'Library clip',
        title,
        end,
        clipStart,
        clipDuration,
        clipEnd,
        total: Math.round(total * 1000) / 1000,
        captions,
        timeline,
    };
}

// ── Markup pieces ────────────────────────────────────────────────────────────

const GSAP = '<script src="https://cdn.jsdelivr.net/npm/gsap@3.14.2/dist/gsap.min.js"></script>';

const baseCss = (W, H) => `
      * { margin: 0; padding: 0; box-sizing: border-box; }
      html, body { margin: 0; width: ${W}px; height: ${H}px; overflow: hidden; background: #000; }
      body { font-family: "Inter", sans-serif; }`;

const clipCss = (W, H) => `#clip { position: absolute; left: 0; top: 0; width: ${W}px; height: ${H}px; object-fit: contain; z-index: 1; background: #000; }`;

const cardCss = (L, scope) => `
      ${scope}.card-bg { position: absolute; inset: 0; background: #0a0a0b; }
      ${scope}.card-inner {
        position: absolute; left: ${px(L.cardSide)}; right: ${px(L.cardSide)}; top: ${px(L.cardTop)}; bottom: ${px(L.cardBottom)};
        display: flex; flex-direction: column; align-items: center; justify-content: center; text-align: center; gap: ${px(L.subtitleFont * 0.6)};
      }
      ${scope}.card-title { font-family: "Montserrat", sans-serif; font-weight: 800; font-size: ${px(L.titleFont)}; line-height: 1.05; letter-spacing: -0.02em; color: #ffffff; overflow-wrap: anywhere; }
      ${scope}.card-subtitle { font-family: "Inter", sans-serif; font-weight: 500; font-size: ${px(L.subtitleFont)}; line-height: 1.3; color: #22d3ee; overflow-wrap: anywhere; }`;

const captionCss = (L, scope) => `
      ${scope}.caption { position: absolute; inset: 0; pointer-events: none; }
      ${scope}.caption-line { position: absolute; left: ${px(L.captionSide)}; right: ${px(L.captionSide)}; bottom: ${px(L.captionBottom)}; text-align: center; overflow: visible; }
      ${scope}.caption-text {
        display: inline-block; max-width: ${px(L.captionMaxWidth)};
        font-family: "Montserrat", sans-serif; font-weight: 800; font-size: ${px(L.captionFont)}; line-height: 1.15;
        color: #ffffff; text-shadow: 0 2px 10px rgba(0, 0, 0, 0.55);
        background: rgba(0, 0, 0, 0.35); padding: 0.12em 0.4em; border-radius: 0.2em; overflow-wrap: anywhere;
      }`;

const cardBody = (prefix, spec, textVar, subVar) => `<div id="${prefix}-bg" class="card-bg"></div>
        <div id="${prefix}-inner" class="card-inner">
          <h1 id="${prefix}-text" class="card-title" data-var-text="${textVar}">${escapeHtml(spec.text)}</h1>${spec.subtitle ? `
          <p id="${prefix}-sub" class="card-subtitle" data-var-text="${subVar}">${escapeHtml(spec.subtitle)}</p>` : ''}
        </div>`;

// Card in: visible from its first frame (frame 0 is the thumbnail), settling into place; out: fade before the cut.
const cardTweens = (prefix, start, duration, H) => [
    `tl.fromTo("#${prefix}-inner", { y: ${Math.round(H * 0.02)}, opacity: 0.6 }, { y: 0, opacity: 1, duration: 0.5, ease: "power3.out" }, ${num(start)});`,
    `tl.to("#${prefix}-inner", { opacity: 0, duration: 0.25, ease: "power2.in" }, ${num(start + Math.max(0.3, duration - 0.3))});`,
];

const captionTweens = (c, offset, L) => {
    const start = offset + c.start;
    const end = offset + c.end;
    const edge = Math.min(0.12, (c.end - c.start) / 4);
    return [
        `tl.fromTo("#${c.id}-text", { opacity: 0, y: ${Math.round(L.captionFont * 0.25)} }, { opacity: 1, y: 0, duration: ${num(edge)}, ease: "power2.out" }, ${num(start)});`,
        `tl.to("#${c.id}-text", { opacity: 0, duration: ${num(edge)}, ease: "power2.in" }, ${num(end - edge)});`,
        `tl.set("#${c.id}-text", { opacity: 0, visibility: "hidden" }, ${num(end)});`,
    ];
};

const captionGroup = (c, offset) => `<div id="${c.id}" class="clip caption" data-start="${num(offset + c.start)}" data-duration="${num(c.end - c.start)}" data-track-index="0">
          <div class="caption-line"><span id="${c.id}-text" class="caption-text">${escapeHtml(c.text)}</span></div>
        </div>`;

const videoTag = (plan, trackIndex = 0) => `<video id="clip" class="clip" src="${escapeHtml(plan.videoSrc)}" data-start="${num(plan.clipStart)}" data-duration="${num(plan.clipDuration)}" data-track-index="${trackIndex}" playsinline ${plan.keepAudio ? 'data-has-audio="true"' : 'muted'}></video>`;

const varsAttr = (vars) => (vars.length ? ` data-composition-variables='${escapeHtml(JSON.stringify(vars))}'` : '');
const valuesAttr = (vars) => (vars.length ? ` data-variable-values='${escapeHtml(JSON.stringify(Object.fromEntries(vars.map((v) => [v.id, v.default]))))}'` : '');

function cardVars(spec, prefix) {
    const vars = [{ id: `${prefix}_text`, type: 'string', label: `${prefix === 'title' ? 'Title' : 'End'} card`, default: spec.text, maxLength: 200 }];
    if (spec.subtitle) vars.push({ id: `${prefix}_subtitle`, type: 'string', label: `${prefix === 'title' ? 'Title' : 'End'} card subtitle`, default: spec.subtitle, maxLength: 300 });
    return vars;
}

// ── Project: index.html + one scene file per card and one for the captions ──

function sceneFile(id, plan, body, css, tweens, vars) {
    const { width: W, height: H } = plan.canvas;
    return `<template>
  <style>
    #root { position: absolute; inset: 0; }${css}
  </style>
  <div id="root" data-composition-id="${id}" data-width="${W}" data-height="${H}"${varsAttr(vars)}>
        ${body}
  </div>
  <script>
    window.__timelines = window.__timelines || {};
    const tl = gsap.timeline({ paused: true });
    ${tweens.join('\n    ')}
    window.__timelines["${id}"] = tl;
  </script>
</template>
`;
}

/**
 * The editable HyperFrames project: index.html mounts the clip and one scene
 * per card (compositions/title-card.html, end-card.html) plus one captions
 * scene holding every caption group (compositions/captions.html).
 * @returns {{ files: Array<{ name, data }>, duration, canvas, timeline }}
 */
export function buildProject(opts) {
    const plan = planComposition(opts);
    const { width: W, height: H } = plan.canvas;
    const L = plan.layout;
    const files = [];
    const hosts = [];
    const host = (id, start, duration, track, kind, vars) => `<div id="${id}" data-composition-id="${id}" data-composition-src="compositions/${id}.html" data-start="${num(start)}" data-duration="${num(duration)}" data-track-index="${track}" data-track-kind="${kind}" data-width="${W}" data-height="${H}" style="z-index: ${kind === 'captions' ? 3 : 2}"${valuesAttr(vars)}></div>`;

    if (plan.title) {
        const vars = cardVars(plan.title, 'title');
        files.push({ name: 'compositions/title-card.html', data: sceneFile('title-card', plan, cardBody('title-card', plan.title, 'title_text', 'title_subtitle'), cardCss(L, ''), cardTweens('title-card', 0, plan.title.duration, H), vars) });
        hosts.push(host('title-card', 0, plan.title.duration, 1, 'graphics', vars));
    }
    if (plan.captions.length) {
        const body = plan.captions.map((c) => captionGroup(c, 0)).join('\n        ');
        const tweens = plan.captions.flatMap((c) => captionTweens(c, 0, L));
        files.push({ name: 'compositions/captions.html', data: sceneFile('captions', plan, body, captionCss(L, ''), tweens, []) });
        hosts.push(host('captions', plan.clipStart, plan.clipDuration, 2, 'captions', []));
    }
    if (plan.end) {
        const vars = cardVars(plan.end, 'end');
        files.push({ name: 'compositions/end-card.html', data: sceneFile('end-card', plan, cardBody('end-card', plan.end, 'end_text', 'end_subtitle'), cardCss(L, ''), cardTweens('end-card', 0, plan.end.duration, H), vars) });
        hosts.push(host('end-card', plan.clipEnd, plan.end.duration, 3, 'graphics', vars));
    }

    const index = `<!doctype html>
<html lang="en">
  <head>
    <meta charset="UTF-8" />
    <meta name="viewport" content="width=${W}, height=${H}" />
    <title>${escapeHtml(plan.label)}</title>
    ${GSAP}
    <style>${baseCss(W, H)}
      #root { position: relative; width: ${W}px; height: ${H}px; overflow: hidden; background: #000; isolation: isolate; }
      ${clipCss(W, H)}
    </style>
  </head>
  <body>
    <div id="root" data-composition-id="main" data-start="0" data-duration="${num(plan.total)}" data-width="${W}" data-height="${H}">
      ${[videoTag(plan), ...hosts].join('\n      ')}
    </div>
    <script>
      window.__timelines = window.__timelines || {};
      window.__timelines["main"] = gsap.timeline({ paused: true });
    </script>
  </body>
</html>
`;
    files.unshift({ name: 'index.html', data: index });
    return { files, duration: plan.total, canvas: plan.canvas, timeline: plan.timeline };
}

// ── Single file: everything inline in index.html ─────────────────────────────

/**
 * The same video as one self-contained index.html (no scene files). It lints
 * clean of errors but HyperFrames warns that the cards and captions are not
 * sub-compositions; prefer buildProject() unless one file is required.
 * @returns {{ html, duration, canvas, timeline }}
 */
export function buildComposition(opts) {
    const plan = planComposition(opts);
    const { width: W, height: H } = plan.canvas;
    const L = plan.layout;
    const vars = [...(plan.title ? cardVars(plan.title, 'title') : []), ...(plan.end ? cardVars(plan.end, 'end') : [])];
    const parts = [];
    const tweens = [];
    if (plan.title) {
        parts.push(`<section id="title-card" class="clip card" data-start="0" data-duration="${num(plan.title.duration)}" data-track-index="1">
        ${cardBody('title-card', plan.title, 'title_text', 'title_subtitle')}
      </section>`);
        tweens.push(...cardTweens('title-card', 0, plan.title.duration, H));
    }
    parts.push(videoTag(plan));
    for (const c of plan.captions) {
        parts.push(captionGroup(c, plan.clipStart).replace('data-track-index="0"', 'data-track-index="2" data-track-kind="captions"'));
        tweens.push(...captionTweens(c, plan.clipStart, L));
    }
    if (plan.end) {
        parts.push(`<section id="end-card" class="clip card" data-start="${num(plan.clipEnd)}" data-duration="${num(plan.end.duration)}" data-track-index="1">
        ${cardBody('end-card', plan.end, 'end_text', 'end_subtitle')}
      </section>`);
        tweens.push(...cardTweens('end-card', plan.clipEnd, plan.end.duration, H));
    }
    const html = `<!doctype html>
<html lang="en"${varsAttr(vars)}>
  <head>
    <meta charset="UTF-8" />
    <meta name="viewport" content="width=${W}, height=${H}" />
    <title>${escapeHtml(plan.label)}</title>
    ${GSAP}
    <style>${baseCss(W, H)}
      #root { position: relative; width: ${W}px; height: ${H}px; overflow: hidden; background: #000; isolation: isolate; }
      ${clipCss(W, H)}
      .card { position: absolute; inset: 0; z-index: 2; }${cardCss(L, '')}
      .caption { z-index: 3; }${captionCss(L, '')}
    </style>
  </head>
  <body>
    <div id="root" data-composition-id="main" data-start="0" data-duration="${num(plan.total)}" data-width="${W}" data-height="${H}">
      ${parts.join('\n      ')}
    </div>
    <script>
      window.__timelines = window.__timelines || {};
      const tl = gsap.timeline({ paused: true });
      ${tweens.join('\n      ')}
      window.__timelines["main"] = tl;
    </script>
  </body>
</html>
`;
    return { html, duration: plan.total, canvas: plan.canvas, timeline: plan.timeline };
}

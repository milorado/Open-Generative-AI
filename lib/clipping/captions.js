// Burned-in captions (ASS for libass) and sidecar .srt from word timings,
// built to the shorts house style (~/.claude/skills/shorts-house-style,
// references/layout-captions-sound.md):
//   - 1–3 words per chunk (3–5 for the calm "minimal" style), break at pauses
//     >= 150 ms and at sentence/clause punctuation; one group on screen at a time
//   - heavy sans caps, one highlighted key word, a scrim sized to the text
//   - placed inside the 9:16 safe zone (x 90–930, caption bottom at y ≈ 1300,
//     ~620 px from the bottom, right ~150 px clear), 5% title-safe on 1:1 / 4:5
//   - reveals lead their word by 40 ms (house range 20–60 ms); hard swaps
// Input words are clip-relative: [{ text, start, end }] in seconds.

import { OUTPUT_SIZE } from 'studio/src/clipping/options.js';

export const CAPTION_LEAD = 0.04;
export const PAUSE_BREAK = 0.15;
const HOLD_AFTER = 0.25; // a chunk stays this long after its last word when a pause follows
const SWAP_GAP = 0.6; // gaps shorter than this hard-swap to the next chunk (no blank frames)
const MIN_EVENT = 0.12;
export const FLOOR_SIZE = 28; // house floor for any on-screen text

// Colors are ASS &HAABBGGRR (AA = transparency, 00 opaque).
export const COLORS = {
    white: '&H00FFFFFF',
    black: '&H00000000',
    highlight: '&H0000E1FF', // #FFE100 warm yellow: one accent, readable on the scrim
    scrim: '&H60000000', // black at ~62% opacity, sized to the text (BorderStyle 3)
    shadow: '&H80000000',
};
// Inline override tags take &HBBGGRR& (no alpha).
export const TAGS = { highlight: '&H00E1FF&', white: '&HFFFFFF&' };

const STYLE_RULES = {
    bold: { maxWords: 3, maxChars: 18, caps: true, box: true, highlight: 'one', base: 78, min: 42 },
    karaoke: { maxWords: 3, maxChars: 18, caps: true, box: true, highlight: 'spoken', base: 78, min: 42 },
    minimal: { maxWords: 5, maxChars: 30, caps: false, box: false, highlight: 'none', base: 60, min: 42 },
};

// Frame size and margins per output aspect. maxWidth is the widest a line may be.
export function captionLayout(aspect = '9:16') {
    const [width, height] = OUTPUT_SIZE[aspect] || OUTPUT_SIZE['9:16'];
    if (aspect === '9:16') {
        // Safe zone x 90–930, y 200–1330: caption bottom at y 1300.
        return { width, height, marginL: 90, marginR: 150, marginV: height - 1300, maxWidth: 840, scale: 1 };
    }
    // 1:1 and 4:5: 5% title-safe sides, caption bottom ~16% above the frame bottom.
    const side = Math.round(width * 0.05);
    return { width, height, marginL: side, marginR: side, marginV: Math.round(height * 0.16), maxWidth: width - 2 * side - 72, scale: 0.85 };
}

// Rough rendered width of a line: heavy caps run ~0.66 em per glyph, mixed case ~0.56.
export function estimateWidth(text, size, caps) {
    let em = 0;
    for (const ch of text) em += ch === ' ' ? 0.3 : /[.,'’!:;|]/.test(ch) ? 0.3 : caps ? 0.66 : 0.56;
    return em * size;
}

// Largest size from base down to min that fits maxWidth (fitText base 78, min 42).
export function fitFontSize(text, { base, min, maxWidth, caps }) {
    const width = estimateWidth(text, base, caps);
    if (width <= maxWidth) return base;
    return Math.max(min, Math.floor((base * maxWidth) / width));
}

// Splits a line in two at the space nearest the middle when it is still too
// wide at the minimum size. Returns an array of lines.
export function splitLines(text, { min, maxWidth, caps }) {
    if (estimateWidth(text, min, caps) <= maxWidth || !text.includes(' ')) return [text];
    const mid = text.length / 2;
    let best = -1;
    for (let i = 0; i < text.length; i++) {
        if (text[i] === ' ' && (best < 0 || Math.abs(i - mid) < Math.abs(best - mid))) best = i;
    }
    return [text.slice(0, best), text.slice(best + 1)];
}

const BREAK_AFTER = /[.!?…,;:—–]["'”’)\]]*$/;

// Groups words into on-screen chunks.
export function chunkWords(words, style = 'bold') {
    const rules = STYLE_RULES[style] || STYLE_RULES.bold;
    const chunks = [];
    let cur = [];
    let chars = 0;
    const flush = () => {
        if (cur.length) chunks.push({ words: cur, start: cur[0].start, end: cur[cur.length - 1].end });
        cur = [];
        chars = 0;
    };
    for (let i = 0; i < words.length; i++) {
        const w = words[i];
        const len = w.text.length + (cur.length ? 1 : 0);
        if (cur.length && (cur.length >= rules.maxWords || chars + len > rules.maxChars)) flush();
        cur.push(w);
        chars += w.text.length + (cur.length > 1 ? 1 : 0);
        const next = words[i + 1];
        if (!next || BREAK_AFTER.test(w.text) || next.start - w.end >= PAUSE_BREAK) flush();
    }
    flush();
    return chunks;
}

const STOP = new Set(('a an and are as at be but by for from had has have he her his i if in into is it its just like me my no not of on or our she so that the their them then there they this to too up us was we were what when which who will with you your ' +
    "i'm it's that's you're we're don't can't le la les un une des et de du en est que qui pour pas ce il elle on nous vous ils au aux y el los las del por con es lo se no").split(/\s+/));

const bare = (text) => text.toLowerCase().replace(/^[^\p{L}\p{N}]+|[^\p{L}\p{N}]+$/gu, '');

// Index of the chunk's key word: the longest non-stopword (ties: the first).
export function pickHighlight(words) {
    let best = -1;
    let bestLen = -1;
    words.forEach((w, i) => {
        const b = bare(w.text);
        const len = STOP.has(b) ? b.length / 10 : b.length;
        if (len > bestLen) {
            best = i;
            bestLen = len;
        }
    });
    return best;
}

// Text that is safe inside an ASS Dialogue: no override blocks, no escapes,
// no line breaks. Braces and backslashes become look-alike glyphs.
export function escapeAssText(text) {
    return String(text)
        .replace(/\\/g, '⧵')
        .replace(/\{/g, '⦃')
        .replace(/\}/g, '⦄')
        .replace(/[\r\n\t]+/g, ' ')
        .replace(/\s{2,}/g, ' ')
        .trim();
}

// H:MM:SS.cc
export function assTime(sec) {
    const cs = Math.max(0, Math.round(sec * 100));
    const h = Math.floor(cs / 360000);
    const m = Math.floor((cs % 360000) / 6000);
    const s = Math.floor((cs % 6000) / 100);
    const c = cs % 100;
    return `${h}:${String(m).padStart(2, '0')}:${String(s).padStart(2, '0')}.${String(c).padStart(2, '0')}`;
}

// When each chunk is on screen: reveal 40 ms before its first word, hard-swap
// to the next chunk across short gaps, otherwise hold briefly after the last
// word. Never overlapping, never past the clip.
export function chunkTimings(chunks, duration) {
    return chunks.map((chunk, i) => {
        const next = chunks[i + 1];
        const start = Math.max(0, chunk.start - CAPTION_LEAD);
        const nextStart = next ? Math.max(0, next.start - CAPTION_LEAD) : Infinity;
        let end = next && next.start - chunk.end < SWAP_GAP ? nextStart : chunk.end + HOLD_AFTER;
        end = Math.min(end, nextStart, duration);
        if (end - start < MIN_EVENT) end = Math.min(start + MIN_EVENT, nextStart, duration);
        return { start, end };
    });
}

const caseFor = (text, caps, language) => (caps ? text.toLocaleUpperCase(language || undefined) : text);

function lineText(words, { caps, language, highlightIndex }) {
    return words
        .map((w, i) => {
            const t = escapeAssText(caseFor(w.text, caps, language));
            return i === highlightIndex ? `{\\c${TAGS.highlight}}${t}{\\c${TAGS.white}}` : t;
        })
        .join(' ');
}

// The Dialogue text of one chunk with one word highlighted (or none: -1).
function chunkText(words, rules, layout, language, highlightIndex) {
    const plain = words.map((w) => caseFor(escapeAssText(w.text), rules.caps, language)).join(' ');
    const fit = { base: Math.round(rules.base * layout.scale), min: rules.min, maxWidth: layout.maxWidth, caps: rules.caps };
    const lines = splitLines(plain, fit);
    let size = lines.length > 1 ? Math.max(rules.min, Math.min(...lines.map((l) => fitFontSize(l, fit)))) : fitFontSize(plain, fit);
    // One unbreakable word wider than the frame: go below the style minimum, never below the 28 px floor.
    const widest = Math.max(...lines.map((l) => estimateWidth(l, size, rules.caps)));
    if (widest > layout.maxWidth) size = Math.max(FLOOR_SIZE, Math.floor((size * layout.maxWidth) / widest));
    const opts = { caps: rules.caps, language };
    let text;
    if (lines.length > 1) {
        const firstCount = lines[0].split(' ').length;
        const a = words.slice(0, firstCount);
        const b = words.slice(firstCount);
        text = `${lineText(a, { ...opts, highlightIndex })}\\N${lineText(b, { ...opts, highlightIndex: highlightIndex - firstCount })}`;
    } else {
        text = lineText(words, { ...opts, highlightIndex });
    }
    return `{\\fs${size}}${text}`;
}

/**
 * Builds a complete .ass file.
 * @param {{ words: Array<{text,start,end}>, duration: number, aspect?: string, style?: string, font?: string, language?: string }} p
 */
export function buildAss({ words, duration, aspect = '9:16', style = 'bold', font = 'Montserrat', language = '' }) {
    const rules = STYLE_RULES[style] || STYLE_RULES.bold;
    const layout = captionLayout(aspect);
    const fontName = String(font).replace(/[,\r\n]/g, ' ').trim() || 'Montserrat';
    const size = Math.round(rules.base * layout.scale);
    const style0 = rules.box
        ? `Style: Caption,${fontName},${size},${COLORS.white},${COLORS.white},${COLORS.scrim},${COLORS.scrim},-1,0,0,0,100,100,0,0,3,14,0,2,${layout.marginL},${layout.marginR},${layout.marginV},1`
        : `Style: Caption,${fontName},${size},${COLORS.white},${COLORS.white},${COLORS.black},${COLORS.shadow},-1,0,0,0,100,100,0,0,1,5,2,2,${layout.marginL},${layout.marginR},${layout.marginV},1`;

    const chunks = chunkWords(words, style);
    const times = chunkTimings(chunks, duration);
    const events = [];
    chunks.forEach((chunk, i) => {
        const { start, end } = times[i];
        if (end <= start) return;
        if (rules.highlight === 'spoken') {
            // One event per word: the word being spoken is lit, the rest stay white.
            chunk.words.forEach((w, j) => {
                const s = j === 0 ? start : Math.max(start, w.start - CAPTION_LEAD);
                const nextWord = chunk.words[j + 1];
                const e = nextWord ? Math.min(end, Math.max(s + MIN_EVENT / 2, nextWord.start - CAPTION_LEAD)) : end;
                if (e > s) events.push({ start: s, end: e, text: chunkText(chunk.words, rules, layout, language, j) });
            });
        } else {
            const hi = rules.highlight === 'one' ? pickHighlight(chunk.words) : -1;
            events.push({ start, end, text: chunkText(chunk.words, rules, layout, language, hi) });
        }
    });

    return [
        '[Script Info]',
        'ScriptType: v4.00+',
        `PlayResX: ${layout.width}`,
        `PlayResY: ${layout.height}`,
        'WrapStyle: 2',
        'ScaledBorderAndShadow: yes',
        'YCbCr Matrix: TV.709',
        '',
        '[V4+ Styles]',
        'Format: Name, Fontname, Fontsize, PrimaryColour, SecondaryColour, OutlineColour, BackColour, Bold, Italic, Underline, StrikeOut, ScaleX, ScaleY, Spacing, Angle, BorderStyle, Outline, Shadow, Alignment, MarginL, MarginR, MarginV, Encoding',
        style0,
        '',
        '[Events]',
        'Format: Layer, Start, End, Style, Name, MarginL, MarginR, MarginV, Effect, Text',
        ...events.map((e) => `Dialogue: 0,${assTime(e.start)},${assTime(e.end)},Caption,,0,0,0,,${e.text}`),
        '',
    ].join('\n');
}

// ── SRT sidecar ──────────────────────────────────────────────────────────────

export function srtTime(sec) {
    const ms = Math.max(0, Math.round(sec * 1000));
    const h = Math.floor(ms / 3600000);
    const m = Math.floor((ms % 3600000) / 60000);
    const s = Math.floor((ms % 60000) / 1000);
    return `${String(h).padStart(2, '0')}:${String(m).padStart(2, '0')}:${String(s).padStart(2, '0')},${String(ms % 1000).padStart(3, '0')}`;
}

const SRT_LINE = 42;
const SRT_MIN = 1.0;

// Subtitle cues of up to two 42-character lines, broken at sentence ends and
// pauses >= 0.5 s; each stays up at least 1 s (never into the next cue).
export function buildSrt(words, duration = Infinity) {
    const cues = [];
    let cur = [];
    const flush = () => {
        if (cur.length) cues.push(cur);
        cur = [];
    };
    for (let i = 0; i < words.length; i++) {
        const w = words[i];
        const text = [...cur, w].map((x) => x.text).join(' ');
        if (cur.length && text.length > SRT_LINE * 2) flush();
        cur.push(w);
        const next = words[i + 1];
        if (!next || /[.!?…]["'”’)\]]*$/.test(w.text) || next.start - w.end >= 0.5) flush();
    }
    flush();
    const lines = cues.map((cue, i) => {
        const start = cue[0].start;
        const nextStart = cues[i + 1] ? cues[i + 1][0].start : duration;
        const end = Math.min(Math.max(cue[cue.length - 1].end, start + SRT_MIN), nextStart, duration);
        const text = cue.map((x) => x.text.replace(/[\r\n]+/g, ' ')).join(' ');
        const wrapped = text.length > SRT_LINE ? wrapTwo(text) : text;
        return `${i + 1}\n${srtTime(start)} --> ${srtTime(Math.max(end, start + 0.001))}\n${wrapped}\n`;
    });
    return lines.join('\n');
}

function wrapTwo(text) {
    const mid = text.length / 2;
    let best = -1;
    for (let i = 0; i < text.length; i++) {
        if (text[i] === ' ' && (best < 0 || Math.abs(i - mid) < Math.abs(best - mid))) best = i;
    }
    return best < 0 ? text : `${text.slice(0, best)}\n${text.slice(best + 1)}`;
}

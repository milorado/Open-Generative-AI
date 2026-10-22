// Captions for a HyperFrames export: SRT / WebVTT cues, or plain text spread
// over the clip, cut into short groups that show one at a time (HyperFrames'
// caption guidance: 3–5 words per group for conversational speech, no caption
// at exactly 0 s, one group visible at a time).

const TIME = /(?:(\d{1,2}):)?(\d{1,2}):(\d{1,2})(?:[.,](\d{1,3}))?/;
const CUE_LINE = new RegExp(`^\\s*${TIME.source}\\s*-->\\s*${TIME.source}`);

function seconds(h, m, s, ms) {
    return Number(h || 0) * 3600 + Number(m) * 60 + Number(s) + (ms ? Number(ms.padEnd(3, '0')) / 1000 : 0);
}

const stripMarkup = (text) => text
    .replace(/<[^>]*>/g, '') // <i>, <b>, <c.color>, <v Speaker>
    .replace(/\{\\[^}]*\}/g, '') // {\an8}
    .replace(/\s+/g, ' ')
    .trim();

/** True when the text has at least one "00:00:01,000 --> 00:00:02,000" line. */
export const looksTimed = (text) => String(text || '').split(/\r?\n/).some((line) => CUE_LINE.test(line));

/** SRT or WebVTT -> [{ start, end, text }] (seconds), in file order. */
export function parseTimedCaptions(text) {
    const cues = [];
    const lines = String(text || '').replace(/^﻿/, '').split(/\r?\n/);
    for (let i = 0; i < lines.length; i++) {
        const m = CUE_LINE.exec(lines[i]);
        if (!m) continue;
        const start = seconds(m[1], m[2], m[3], m[4]);
        const end = seconds(m[5], m[6], m[7], m[8]);
        const body = [];
        for (i += 1; i < lines.length && lines[i].trim() !== '' && !CUE_LINE.test(lines[i]); i++) body.push(lines[i]);
        if (i < lines.length && CUE_LINE.test(lines[i])) i -= 1; // a cue without a blank line before the next
        const cueText = stripMarkup(body.join(' '));
        if (cueText && end > start) cues.push({ start, end, text: cueText });
    }
    return cues;
}

function chunkWords(words, maxWords) {
    // Sentences first, then each sentence into balanced groups of at most
    // maxWords (7 words -> 4 + 3, not 5 + 2), so no word is left on its own.
    const sentences = [];
    let current = [];
    for (const word of words) {
        current.push(word);
        if (/[.!?…]["')\]]?$/.test(word)) {
            sentences.push(current);
            current = [];
        }
    }
    if (current.length) sentences.push(current);
    const groups = [];
    for (const sentence of sentences) {
        const count = Math.ceil(sentence.length / maxWords);
        const size = Math.ceil(sentence.length / count);
        for (let i = 0; i < sentence.length; i += size) groups.push(sentence.slice(i, i + size));
    }
    return groups;
}

/** Plain text spread over [lead, duration - tail], each group's time proportional to its length. */
export function plainTextCues(text, duration, { maxWords = 4, lead = 0.2, tail = 0.2 } = {}) {
    const words = stripMarkup(String(text || '')).split(' ').filter(Boolean);
    if (!words.length || !(duration > lead + tail)) return [];
    const groups = chunkWords(words, maxWords).map((g) => g.join(' '));
    const weights = groups.map((g) => g.length + 4);
    const total = weights.reduce((a, b) => a + b, 0);
    const span = duration - lead - tail;
    let t = lead;
    return groups.map((g, i) => {
        const start = t;
        t += (span * weights[i]) / total;
        return { start, end: t, text: g };
    });
}

/** Split cues longer than maxWords into consecutive groups, timed by word count. */
export function splitCues(cues, maxWords = 5) {
    const out = [];
    for (const cue of cues) {
        const words = cue.text.split(' ').filter(Boolean);
        if (words.length <= maxWords) {
            out.push(cue);
            continue;
        }
        const groups = chunkWords(words, maxWords);
        const span = cue.end - cue.start;
        let t = cue.start;
        for (const g of groups) {
            const start = t;
            t += (span * g.length) / words.length;
            out.push({ start, end: t, text: g.join(' ') });
        }
    }
    return out;
}

const r3 = (n) => Math.round(n * 1000) / 1000;

/**
 * Captions ready to place: groups inside [0, duration), not overlapping, none
 * at exactly 0 s, each at least 0.3 s long.
 * @param {string} text  SRT/VTT or plain text
 * @param {number} duration  clip length in seconds
 */
export function buildCaptionGroups(text, duration, { maxWords = 5, minStart = 0.15, minLength = 0.3 } = {}) {
    if (!text || !String(text).trim() || !(duration > 0)) return [];
    const raw = looksTimed(text) ? splitCues(parseTimedCaptions(text), maxWords) : plainTextCues(text, duration, { maxWords: Math.min(maxWords, 4) });
    const sorted = raw.slice().sort((a, b) => a.start - b.start);
    const groups = [];
    for (let i = 0; i < sorted.length; i++) {
        const start = Math.max(sorted[i].start, minStart, groups.length ? groups[groups.length - 1].end : 0);
        let end = Math.min(sorted[i].end, duration);
        if (i + 1 < sorted.length) end = Math.min(end, Math.max(sorted[i + 1].start, start + minLength));
        if (end - start < minLength) end = Math.min(duration, start + minLength);
        if (start >= duration || end - start < 0.1) continue;
        groups.push({ start: r3(start), end: r3(end), text: sorted[i].text });
    }
    return groups;
}

const srtTime = (s) => {
    const ms = Math.round(s * 1000);
    const pad = (n, w = 2) => String(n).padStart(w, '0');
    return `${pad(Math.floor(ms / 3600000))}:${pad(Math.floor(ms / 60000) % 60)}:${pad(Math.floor(ms / 1000) % 60)},${pad(ms % 1000, 3)}`;
};

/** Groups back to SRT (clip-relative times), shipped in the bundle for reference. */
export const toSrt = (groups) => groups.map((g, i) => `${i + 1}\n${srtTime(g.start)} --> ${srtTime(g.end)}\n${g.text}\n`).join('\n');

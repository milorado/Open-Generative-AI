// Word-timestamped transcripts: normalizing the transcriber's output and
// grouping words into sentences (the units Claude picks highlights from).
// Pure functions; times are seconds in the source video.

// Scribe returns { text, language_code, words: [{ text, start, end, type }] }
// where type is 'word' | 'spacing' | 'audio_event'. Keeps timed words only.
export function normalizeWords(data) {
    const raw = Array.isArray(data?.words) ? data.words : [];
    const words = [];
    for (const w of raw) {
        if (w?.type && w.type !== 'word') continue;
        const text = typeof w?.text === 'string' ? w.text.trim() : '';
        if (typeof w?.start !== 'number' || !Number.isFinite(w.start) || !text) continue;
        const start = w.start;
        let end = Number(w?.end);
        if (!Number.isFinite(end) || end < start) end = start;
        words.push({ text, start, end });
    }
    words.sort((a, b) => a.start - b.start);
    // Never let a word run past the next one's start (keeps captions one at a time).
    for (let i = 0; i < words.length - 1; i++) {
        if (words[i].end > words[i + 1].start) words[i].end = Math.max(words[i].start, words[i + 1].start);
    }
    return words;
}

const SENTENCE_END = /[.!?…。！？]["'”’)\]]*$/;
export const SENTENCE_GAP = 1.2; // a pause this long ends a sentence even without punctuation
export const SENTENCE_MAX_WORDS = 45;

// Groups words into sentences: { index, start, end, text, words: [first, last] }
// (words holds indices into the word array, inclusive).
export function buildSentences(words, { gap = SENTENCE_GAP, maxWords = SENTENCE_MAX_WORDS } = {}) {
    const sentences = [];
    let first = 0;
    const close = (last) => {
        const slice = words.slice(first, last + 1);
        sentences.push({
            index: sentences.length,
            start: words[first].start,
            end: words[last].end,
            text: slice.map((w) => w.text).join(' '),
            words: [first, last],
        });
        first = last + 1;
    };
    for (let i = 0; i < words.length; i++) {
        const next = words[i + 1];
        const count = i - first + 1;
        if (!next || SENTENCE_END.test(words[i].text) || next.start - words[i].end >= gap || count >= maxWords) close(i);
    }
    return sentences;
}

// Words overlapping [start, end], re-timed relative to `start` and clamped to the clip.
export function clipWords(words, start, end) {
    const out = [];
    for (const w of words) {
        if (w.end <= start || w.start >= end) continue;
        out.push({
            text: w.text,
            start: Math.max(0, w.start - start),
            end: Math.min(end - start, Math.max(w.end, w.start) - start),
        });
    }
    return out;
}

export const textOfWords = (words) => words.map((w) => w.text).join(' ');

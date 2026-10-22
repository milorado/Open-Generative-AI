// HTTP Range parsing for the media route. One range only (what <video> seeking
// sends); multi-range requests are answered with the whole file.

/**
 * @param {string|null} header  the Range header
 * @param {number} size         file size in bytes
 * @returns {null | 'unsatisfiable' | { start: number, end: number }}  null = send the whole file
 */
export function parseRange(header, size) {
    if (!header) return null;
    const match = /^bytes=(\d*)-(\d*)$/.exec(String(header).trim());
    if (!match) return null; // malformed or multi-range: ignore it (RFC 9110 allows that)
    const [, a, b] = match;
    if (a === '' && b === '') return null;
    let start;
    let end;
    if (a === '') {
        // Suffix range: the last N bytes.
        const n = Number(b);
        if (n === 0) return 'unsatisfiable';
        start = Math.max(0, size - n);
        end = size - 1;
    } else {
        start = Number(a);
        end = b === '' ? size - 1 : Math.min(Number(b), size - 1);
        if (b !== '' && Number(b) < start) return null; // invalid: ignore
    }
    if (!Number.isSafeInteger(start) || !Number.isSafeInteger(end)) return null;
    if (start >= size || size === 0) return 'unsatisfiable';
    return { start, end };
}

// RFC-4180 CSV (and TSV) parsing and serialization for the Batch studio.
// Handles quoted fields with embedded delimiters, quotes ("") and newlines,
// a leading BOM, and CRLF / LF / CR line endings.

// Picks ',' or '\t' from the first record (outside quotes).
export function detectDelimiter(text) {
    let commas = 0;
    let tabs = 0;
    let inQuotes = false;
    for (let i = 0; i < text.length; i++) {
        const ch = text[i];
        if (ch === '"') inQuotes = !inQuotes;
        else if (!inQuotes && (ch === '\n' || ch === '\r')) break;
        else if (!inQuotes && ch === ',') commas++;
        else if (!inQuotes && ch === '\t') tabs++;
    }
    return tabs > commas ? '\t' : ',';
}

// Returns string[][]. Fully blank lines are skipped; a trailing newline does
// not add an empty record. Throws on an unterminated quoted field.
export function parseCSV(text, { delimiter } = {}) {
    let src = String(text ?? '');
    if (src.charCodeAt(0) === 0xfeff) src = src.slice(1);
    const delim = delimiter || detectDelimiter(src);

    const records = [];
    let record = [];
    let field = '';
    let quoted = false; // current field started with a quote
    let inQuotes = false;
    let line = 1;
    let quoteLine = 1;

    const endField = () => {
        record.push(field);
        field = '';
        quoted = false;
    };
    const endRecord = () => {
        const blank = record.length === 0 && field === '' && !quoted;
        endField();
        if (!blank) records.push(record);
        record = [];
    };

    for (let i = 0; i < src.length; i++) {
        const ch = src[i];
        if (inQuotes) {
            if (ch === '"') {
                if (src[i + 1] === '"') {
                    field += '"';
                    i++;
                } else {
                    inQuotes = false;
                }
            } else {
                if (ch === '\n' || (ch === '\r' && src[i + 1] !== '\n')) line++;
                field += ch;
            }
            continue;
        }
        if (ch === '"' && field === '' && !quoted) {
            inQuotes = true;
            quoted = true;
            quoteLine = line;
        } else if (ch === delim) {
            endField();
        } else if (ch === '\r' || ch === '\n') {
            if (ch === '\r' && src[i + 1] === '\n') i++;
            endRecord();
            line++;
        } else {
            // Lenient: a stray quote inside an unquoted field (or text after a
            // closing quote) is kept as-is.
            field += ch;
        }
    }
    if (inQuotes) throw new Error(`Unterminated quoted field starting on line ${quoteLine}`);
    if (field !== '' || quoted || record.length) endRecord();
    return records;
}

function quoteField(value, delim) {
    const s = value === null || value === undefined ? '' : String(value);
    if (s.includes(delim) || s.includes('"') || s.includes('\n') || s.includes('\r')) {
        return `"${s.replace(/"/g, '""')}"`;
    }
    return s;
}

// rows: any[][] (null/undefined become ''). RFC-4180 uses CRLF by default.
export function serializeCSV(rows, { delimiter = ',', eol = '\r\n', bom = false } = {}) {
    const body = rows.map((r) => r.map((v) => quoteField(v, delimiter)).join(delimiter)).join(eol);
    return (bom ? '﻿' : '') + (body ? body + eol : '');
}

// Parses a header + records into { columns, records: [{ [column]: value }], warnings }.
// Blank/duplicate header names get unique fallbacks so no cell is lost.
export function parseTable(text, options) {
    const rows = parseCSV(text, options);
    const warnings = [];
    if (!rows.length) return { columns: [], records: [], warnings };

    const columns = [];
    const seen = new Set();
    const uniq = (name) => {
        let out = name;
        for (let n = 2; seen.has(out); n++) out = `${name}_${n}`;
        seen.add(out);
        return out;
    };
    rows[0].forEach((raw, i) => {
        const name = raw.trim() || `col_${i + 1}`;
        const unique = uniq(name);
        if (unique !== name) warnings.push(`Duplicate column "${name}" renamed to "${unique}"`);
        columns.push(unique);
    });

    const records = rows.slice(1).map((cells, r) => {
        if (cells.length > columns.length) {
            warnings.push(`Row ${r + 1} has ${cells.length - columns.length} more cell(s) than the header`);
            while (columns.length < cells.length) columns.push(uniq(`col_${columns.length + 1}`));
        }
        return Object.fromEntries(columns.map((c, i) => [c, cells[i] ?? '']));
    });
    // Columns added for over-long rows must exist on every record.
    for (const rec of records) for (const c of columns) if (!(c in rec)) rec[c] = '';
    return { columns, records, warnings };
}

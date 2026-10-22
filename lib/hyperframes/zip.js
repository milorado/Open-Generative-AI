// Minimal ZIP writer: STORE method only (no compression, no dependencies),
// streaming, with CRC-32. Enough for a HyperFrames project bundle: a couple of
// small text files and one already-compressed video.
//
// Format: APPNOTE.TXT 6.3. Each entry is a local file header + data; then a
// central directory and the end-of-central-directory record. Names are UTF-8
// (general purpose bit 11). No ZIP64, so the whole archive must stay under
// 4 GiB (the library caps media copies at 2 GiB).

import fs from 'node:fs';
import zlib from 'node:zlib';

// ── CRC-32 (IEEE 802.3, the polynomial ZIP uses) ──────────────────────────────

const TABLE = (() => {
    const t = new Uint32Array(256);
    for (let n = 0; n < 256; n++) {
        let c = n;
        for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
        t[n] = c >>> 0;
    }
    return t;
})();

/** CRC-32 of a chunk, continuing from `crc` (0 to start). Pure JS, used by tests and as fallback. */
export function crc32Js(data, crc = 0) {
    let c = (crc ^ 0xffffffff) >>> 0;
    for (let i = 0; i < data.length; i++) c = TABLE[(c ^ data[i]) & 0xff] ^ (c >>> 8);
    return (c ^ 0xffffffff) >>> 0;
}

/** CRC-32, using zlib's native implementation when this Node has it (22.2+). */
export const crc32 = typeof zlib.crc32 === 'function' ? (data, crc = 0) => zlib.crc32(data, crc) >>> 0 : crc32Js;

/** CRC-32 and size of a file, read as a stream. */
export async function crc32File(file) {
    let crc = 0;
    let size = 0;
    for await (const chunk of fs.createReadStream(file, { highWaterMark: 1 << 20 })) {
        crc = crc32(chunk, crc);
        size += chunk.length;
    }
    return { crc, size };
}

// ── Records ─────────────────────────────────────────────────────────────────

const MAX_ZIP_BYTES = 0xffffffff;

// MS-DOS date/time. ZIP can't store dates before 1980.
function dosDateTime(date) {
    const d = date instanceof Date && !Number.isNaN(date.getTime()) ? date : new Date(Date.UTC(1980, 0, 1));
    const year = Math.max(1980, d.getUTCFullYear());
    return {
        time: ((d.getUTCHours() & 31) << 11) | ((d.getUTCMinutes() & 63) << 5) | ((d.getUTCSeconds() / 2) & 31),
        date: (((year - 1980) & 127) << 9) | (((d.getUTCMonth() + 1) & 15) << 5) | (d.getUTCDate() & 31),
    };
}

function checkName(name) {
    if (typeof name !== 'string' || !name || name.length > 255 || name.startsWith('/') || name.includes('\\') || name.split('/').includes('..')) {
        throw new Error(`Invalid zip entry name: ${name}`);
    }
    return Buffer.from(name, 'utf8');
}

function localHeader(nameBuf, crc, size, dos) {
    const b = Buffer.alloc(30);
    b.writeUInt32LE(0x04034b50, 0);
    b.writeUInt16LE(20, 4); // version needed: 2.0
    b.writeUInt16LE(0x0800, 6); // flags: UTF-8 names
    b.writeUInt16LE(0, 8); // method: STORE
    b.writeUInt16LE(dos.time, 10);
    b.writeUInt16LE(dos.date, 12);
    b.writeUInt32LE(crc, 14);
    b.writeUInt32LE(size, 18); // compressed size
    b.writeUInt32LE(size, 22); // uncompressed size
    b.writeUInt16LE(nameBuf.length, 26);
    b.writeUInt16LE(0, 28); // extra length
    return b;
}

function centralHeader(nameBuf, crc, size, dos, offset) {
    const b = Buffer.alloc(46);
    b.writeUInt32LE(0x02014b50, 0);
    b.writeUInt16LE(0x0314, 4); // made by: UNIX (3), spec version 2.0 (0x14)
    b.writeUInt16LE(20, 6); // version needed
    b.writeUInt16LE(0x0800, 8);
    b.writeUInt16LE(0, 10);
    b.writeUInt16LE(dos.time, 12);
    b.writeUInt16LE(dos.date, 14);
    b.writeUInt32LE(crc, 16);
    b.writeUInt32LE(size, 20);
    b.writeUInt32LE(size, 24);
    b.writeUInt16LE(nameBuf.length, 28);
    b.writeUInt16LE(0, 30); // extra
    b.writeUInt16LE(0, 32); // comment
    b.writeUInt16LE(0, 34); // disk number
    b.writeUInt16LE(0, 36); // internal attributes
    b.writeUInt32LE((0o100644 << 16) >>> 0, 38); // external: regular file, rw-r--r--
    b.writeUInt32LE(offset, 42);
    return b;
}

function endRecord(count, cdSize, cdOffset) {
    const b = Buffer.alloc(22);
    b.writeUInt32LE(0x06054b50, 0);
    b.writeUInt16LE(0, 4);
    b.writeUInt16LE(0, 6);
    b.writeUInt16LE(count, 8);
    b.writeUInt16LE(count, 10);
    b.writeUInt32LE(cdSize, 12);
    b.writeUInt32LE(cdOffset, 16);
    b.writeUInt16LE(0, 20);
    return b;
}

/**
 * Prepare entries: { name, data: string|Buffer } or { name, file: path } (file
 * entries are read once now for their CRC, then streamed when written).
 * @returns {Promise<{ entries: object[], size: number }>} size = exact archive length
 */
export async function prepareZip(entries, { date = new Date() } = {}) {
    const dos = dosDateTime(date);
    const prepared = [];
    let size = 22; // end record
    const names = new Set();
    for (const entry of entries) {
        const nameBuf = checkName(entry.name);
        if (names.has(entry.name)) throw new Error(`Duplicate zip entry: ${entry.name}`);
        names.add(entry.name);
        let crc;
        let length;
        let data = null;
        if (entry.file) {
            ({ crc, size: length } = await crc32File(entry.file));
        } else {
            data = Buffer.isBuffer(entry.data) ? entry.data : Buffer.from(String(entry.data ?? ''), 'utf8');
            crc = crc32(data);
            length = data.length;
        }
        prepared.push({ nameBuf, crc, size: length, data, file: entry.file || null, dos });
        size += 30 + nameBuf.length + length + 46 + nameBuf.length;
    }
    if (size > MAX_ZIP_BYTES || prepared.length > 0xffff) throw new Error('Bundle too large for a ZIP without ZIP64 (4 GiB)');
    return { entries: prepared, size };
}

/** Async generator of the archive's bytes. */
export async function* zipChunks(prepared) {
    let offset = 0;
    const central = [];
    for (const e of prepared.entries) {
        const header = localHeader(e.nameBuf, e.crc, e.size, e.dos);
        central.push(centralHeader(e.nameBuf, e.crc, e.size, e.dos, offset));
        yield header;
        yield e.nameBuf;
        offset += header.length + e.nameBuf.length;
        if (e.data) {
            yield e.data;
            offset += e.data.length;
        } else {
            let written = 0;
            for await (const chunk of fs.createReadStream(e.file, { highWaterMark: 1 << 20 })) {
                written += chunk.length;
                yield chunk;
            }
            if (written !== e.size) throw new Error(`${e.file} changed size while zipping`);
            offset += written;
        }
    }
    let cdSize = 0;
    for (const c of central) cdSize += c.length;
    for (let i = 0; i < central.length; i++) {
        yield central[i];
        yield prepared.entries[i].nameBuf;
        cdSize += prepared.entries[i].nameBuf.length;
    }
    yield endRecord(prepared.entries.length, cdSize, offset);
}

/** Whole archive in memory (tests, small bundles). */
export async function zipToBuffer(entries, opts) {
    const chunks = [];
    for await (const chunk of zipChunks(await prepareZip(entries, opts))) chunks.push(chunk);
    return Buffer.concat(chunks);
}

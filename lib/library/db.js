// The asset library and spend ledger: one SQLite file (node:sqlite, built into
// Node 22.5+, no npm dependency) at DATA_DIR/library.sqlite.
//
// jobs     one row per gateway submit (any backend). Doubles as the spend
//          ledger: committed_usd is what the job counts against the daily cap
//          (its estimate; 0 once it failed). Deleting library items never
//          deletes jobs, so deleting assets can't reset the cap.
//   id, request_id (gateway id handed to the browser; NULL while submitting),
//   backend ('fal', ...), endpoint, model_name, kind (image|video|audio),
//   prompt, params (sanitized JSON), estimate_usd (NULL = unpriced),
//   estimate_basis, priced (0|1), committed_usd, status
//   (submitting|running|completed|failed), error, created_at / finished_at
//   (ms epoch), day (UTC yyyy-mm-dd of created_at), hidden (all outputs deleted),
//   actual_usd / usage_tokens (what the backend reported billing, when it does:
//   BytePlus, Claude; once known, committed_usd follows actual_usd),
//   moved_to (the request id that took over a job its backend refused to run
//   after accepting it; polls of this job's id follow it)
//
// outputs  one row per output file of a completed job: the library items.
//   id, job_id, idx, url (backend CDN URL), kind, local_path
//   ('<yyyy-mm>/<id>.<ext>' under DATA_DIR/media), bytes, content_type,
//   copy_status (pending|copying|done|error|skipped), copy_error, copied_at,
//   title, tags (JSON array), favorite (0|1), created_at (= the job's, so
//   items sort and filter by when they were generated), notes (free text; a
//   cast member's description, see packages/studio/src/cast/mentions.js)

import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import { mediaRoot, mediaUrl, isMediaRelPath } from './paths.js';
import { utcDay } from '../spend/policy.js';

const SCHEMA_VERSION = 5;

const SCHEMA = `
CREATE TABLE IF NOT EXISTS jobs (
    id             TEXT PRIMARY KEY,
    request_id     TEXT UNIQUE,
    backend        TEXT NOT NULL,
    endpoint       TEXT NOT NULL,
    model_name     TEXT,
    kind           TEXT,
    prompt         TEXT,
    params         TEXT NOT NULL DEFAULT '{}',
    estimate_usd   REAL,
    estimate_basis TEXT,
    priced         INTEGER NOT NULL DEFAULT 0,
    committed_usd  REAL NOT NULL DEFAULT 0,
    status         TEXT NOT NULL,
    error          TEXT,
    created_at     INTEGER NOT NULL,
    finished_at    INTEGER,
    day            TEXT NOT NULL,
    hidden         INTEGER NOT NULL DEFAULT 0,
    actual_usd     REAL,
    usage_tokens   INTEGER,
    moved_to       TEXT
);
CREATE INDEX IF NOT EXISTS jobs_day ON jobs(day);
CREATE TABLE IF NOT EXISTS outputs (
    id           TEXT PRIMARY KEY,
    job_id       TEXT NOT NULL REFERENCES jobs(id) ON DELETE CASCADE,
    idx          INTEGER NOT NULL,
    url          TEXT NOT NULL,
    kind         TEXT,
    local_path   TEXT,
    bytes        INTEGER,
    content_type TEXT,
    copy_status  TEXT NOT NULL DEFAULT 'pending',
    copy_error   TEXT,
    copied_at    INTEGER,
    title        TEXT,
    tags         TEXT NOT NULL DEFAULT '[]',
    favorite     INTEGER NOT NULL DEFAULT 0,
    created_at   INTEGER NOT NULL,
    notes        TEXT,
    UNIQUE(job_id, idx)
);
CREATE INDEX IF NOT EXISTS outputs_created ON outputs(created_at);
CREATE INDEX IF NOT EXISTS outputs_copy ON outputs(copy_status);
`;

function loadSqlite() {
    // getBuiltinModule keeps the bundler from trying to resolve node:sqlite.
    const mod = typeof process.getBuiltinModule === 'function' ? process.getBuiltinModule('node:sqlite') : null;
    if (!mod?.DatabaseSync) throw new Error('node:sqlite is not available in this Node.js runtime (Node 22.5+ is required for the library)');
    return mod;
}

export const newId = () => crypto.randomBytes(10).toString('hex');

const parseJson = (text, fallback) => {
    try {
        return text ? JSON.parse(text) : fallback;
    } catch {
        return fallback;
    }
};

const MAX_TAGS = 20;
const MAX_TAG = 40;
const MAX_TITLE = 200;
const MAX_NOTES = 1000;

/** Trimmed, de-duplicated (case-insensitive) tags, at most 20 of 40 chars each. */
export function normalizeTags(tags) {
    if (!Array.isArray(tags)) return [];
    const seen = new Set();
    const out = [];
    for (const tag of tags) {
        if (typeof tag !== 'string') continue;
        // eslint-disable-next-line no-control-regex
        const t = tag.replace(/[\u0000-\u001f\u007f]/g, '').trim().slice(0, MAX_TAG);
        if (!t || seen.has(t.toLowerCase())) continue;
        seen.add(t.toLowerCase());
        out.push(t);
        if (out.length >= MAX_TAGS) break;
    }
    return out;
}

const likePattern = (q) => `%${q.replace(/[\\%_]/g, (c) => `\\${c}`)}%`;

// 'YYYY-MM-DD' (UTC day), an ISO date-time, or ms. `end` makes a bare day inclusive.
function parseTime(value, end = false) {
    if (value === undefined || value === null || value === '') return null;
    if (/^\d{4}-\d{2}-\d{2}$/.test(value)) {
        const ms = Date.parse(`${value}T00:00:00Z`);
        return Number.isFinite(ms) ? ms + (end ? 86400000 : 0) : null;
    }
    if (/^\d{10,14}$/.test(String(value))) return Number(value);
    const ms = Date.parse(value);
    return Number.isFinite(ms) ? ms : null;
}

/** Library list filters from URLSearchParams (or a plain object). */
export function parseListQuery(input) {
    const get = (k) => (typeof input?.get === 'function' ? input.get(k) : input?.[k]) ?? null;
    const kind = get('kind');
    const limit = Math.min(200, Math.max(1, Number.parseInt(get('limit'), 10) || 48));
    const offset = Math.max(0, Number.parseInt(get('offset'), 10) || 0);
    const fav = get('favorite');
    return {
        kind: ['image', 'video', 'audio', 'model'].includes(kind) ? kind : null,
        model: get('model') ? String(get('model')).slice(0, 200) : null,
        requestId: get('requestId') ? String(get('requestId')).slice(0, 500) : null,
        q: get('q') ? String(get('q')).trim().slice(0, 200) || null : null,
        tag: get('tag') ? String(get('tag')).trim().slice(0, MAX_TAG) || null : null,
        from: parseTime(get('from')),
        to: parseTime(get('to'), true),
        favorite: fav === '1' || fav === 'true' || fav === true,
        limit,
        offset,
    };
}

function toItem(row) {
    if (!row) return null;
    const localUrl = row.copy_status === 'done' && isMediaRelPath(row.local_path) ? mediaUrl(row.local_path) : null;
    return {
        id: row.id,
        jobId: row.job_id,
        requestId: row.request_id,
        backend: row.backend,
        index: row.idx,
        kind: row.kind || row.job_kind,
        endpoint: row.endpoint,
        model: row.model_name || row.endpoint,
        prompt: row.prompt,
        params: parseJson(row.params, {}),
        title: row.title,
        tags: parseJson(row.tags, []),
        notes: row.notes ?? null,
        favorite: row.favorite === 1,
        status: row.status,
        createdAt: row.created_at,
        finishedAt: row.finished_at,
        estimateUsd: row.estimate_usd,
        estimateBasis: row.estimate_basis,
        actualUsd: row.actual_usd ?? null,
        url: localUrl || row.url,
        localUrl,
        remoteUrl: row.url,
        localPath: row.local_path,
        bytes: row.bytes,
        contentType: row.content_type,
        copyStatus: row.copy_status,
        copyError: row.copy_error,
    };
}

const ITEM_SELECT = `
SELECT o.*, j.request_id, j.backend, j.endpoint, j.model_name, j.kind AS job_kind, j.prompt, j.params,
       j.status, j.finished_at, j.estimate_usd, j.estimate_basis, j.actual_usd
FROM outputs o JOIN jobs j ON j.id = o.job_id`;

export class Library {
    constructor(dir) {
        this.dir = path.resolve(dir);
        this.mediaDir = mediaRoot(this.dir);
        fs.mkdirSync(this.mediaDir, { recursive: true });
        const { DatabaseSync } = loadSqlite();
        this.file = path.join(this.dir, 'library.sqlite');
        this.db = new DatabaseSync(this.file);
        this.db.exec('PRAGMA journal_mode = WAL; PRAGMA busy_timeout = 5000; PRAGMA foreign_keys = ON;');
        const { user_version: version } = this.db.prepare('PRAGMA user_version').get();
        if (version < SCHEMA_VERSION) {
            this.db.exec(SCHEMA);
            // v1 → v2: the jobs table already existed without the usage columns.
            const columns = new Set(this.db.prepare('PRAGMA table_info(jobs)').all().map((c) => c.name));
            if (!columns.has('actual_usd')) this.db.exec('ALTER TABLE jobs ADD COLUMN actual_usd REAL');
            if (!columns.has('usage_tokens')) this.db.exec('ALTER TABLE jobs ADD COLUMN usage_tokens INTEGER');
            // v2 → v3: outputs gain notes.
            const outputColumns = new Set(this.db.prepare('PRAGMA table_info(outputs)').all().map((c) => c.name));
            if (!outputColumns.has('notes')) this.db.exec('ALTER TABLE outputs ADD COLUMN notes TEXT');
            // v3 → v4: jobs gain moved_to.
            if (!columns.has('moved_to')) this.db.exec('ALTER TABLE jobs ADD COLUMN moved_to TEXT');
            if (!columns.has('submission_key')) this.db.exec('ALTER TABLE jobs ADD COLUMN submission_key TEXT');
            this.db.exec('CREATE UNIQUE INDEX IF NOT EXISTS jobs_submission_key ON jobs(submission_key)');
            this.db.exec(`PRAGMA user_version = ${SCHEMA_VERSION}`);
        }
        // Copies interrupted by a restart go back in the queue.
        this.db.prepare("UPDATE outputs SET copy_status = 'pending' WHERE copy_status = 'copying'").run();
    }

    close() {
        this.db.close();
    }

    /** Runs fn inside BEGIN IMMEDIATE, so a check-then-insert is atomic across processes too. */
    transaction(fn) {
        this.db.exec('BEGIN IMMEDIATE');
        try {
            const result = fn();
            this.db.exec('COMMIT');
            return result;
        } catch (error) {
            this.db.exec('ROLLBACK');
            throw error;
        }
    }

    // ── Jobs / ledger ─────────────────────────────────────────────────────

    /** USD committed on a UTC day (failed jobs are 0). */
    committedOn(day) {
        return this.db.prepare('SELECT COALESCE(SUM(committed_usd), 0) AS usd FROM jobs WHERE day = ?').get(day).usd;
    }

    insertJob({ backend, endpoint, modelName = null, kind = null, prompt = null, params = {}, estimate = null, committedUsd = 0, priced = false, status = 'submitting', requestId = null, submissionKey = null, now = Date.now() }) {
        const id = newId();
        this.db.prepare(`INSERT INTO jobs (id, request_id, backend, endpoint, model_name, kind, prompt, params, estimate_usd, estimate_basis, priced, committed_usd, status, created_at, day, submission_key)
                         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`).run(
            id, requestId, backend, endpoint, modelName, kind, prompt, JSON.stringify(params || {}),
            Number.isFinite(estimate?.usd) ? estimate.usd : null,
            estimate ? [estimate.basis, estimate.reason].filter(Boolean).join(' — ') || null : null,
            priced ? 1 : 0, committedUsd, status, now, utcDay(now), submissionKey,
        );
        return id;
    }

    getJob(id) {
        return this.db.prepare('SELECT * FROM jobs WHERE id = ?').get(id) || null;
    }

    jobBySubmissionKey(key) {
        return this.db.prepare('SELECT * FROM jobs WHERE submission_key = ?').get(key) || null;
    }

    releaseSubmissionKey(jobId) {
        this.db.prepare('UPDATE jobs SET submission_key = NULL WHERE id = ?').run(jobId);
    }

    jobByRequestId(requestId) {
        return this.db.prepare('SELECT * FROM jobs WHERE request_id = ?').get(requestId) || null;
    }

    /** The backend accepted the job: store its request id. */
    /** Jobs of one backend still running (submitted at or after `since`), oldest first. */
    runningJobs(backend, since = 0) {
        return this.db.prepare("SELECT * FROM jobs WHERE backend = ? AND status = 'running' AND request_id IS NOT NULL AND created_at >= ? ORDER BY created_at").all(backend, since);
    }

    /** A job's outputs by its gateway request id (id, url, local_path, kind, content_type), in output order. */
    outputsForRequest(requestId) {
        return this.db.prepare(`SELECT o.id, o.url, o.local_path, o.kind, o.content_type, o.copy_status, j.backend, j.endpoint FROM outputs o JOIN jobs j ON j.id = o.job_id
                                WHERE j.request_id = ? ORDER BY o.idx`).all(requestId).map((r) => ({ ...r }));
    }

    markSubmitted(jobId, requestId) {
        this.db.prepare("UPDATE jobs SET request_id = ?, status = 'running' WHERE id = ?").run(requestId, jobId);
    }

    /**
     * Failed (at submit or on the backend): refund its estimate. With
     * refund: false the estimate stays committed (it may have been billed, e.g.
     * a Claude reply that broke off mid-stream). Returns true if the row changed.
     */
    markFailed(jobId, error, now = Date.now(), { refund = true } = {}) {
        const res = this.db.prepare(`UPDATE jobs SET status = 'failed', committed_usd = ${refund ? '0' : 'committed_usd'}, error = ?, finished_at = ? WHERE id = ? AND status IN ('submitting', 'running')`)
            .run(String(error || 'failed').slice(0, 2000), now, jobId);
        return res.changes > 0;
    }

    /** A failed job was taken over by another request (another backend). */
    markMoved(requestId, movedTo) {
        this.db.prepare('UPDATE jobs SET moved_to = ? WHERE request_id = ?').run(movedTo, requestId);
    }

    /** The request id that took over this one, or null. */
    movedTo(requestId) {
        return this.db.prepare('SELECT moved_to FROM jobs WHERE request_id = ?').get(requestId)?.moved_to || null;
    }

    /**
     * Completed with outputs. Idempotent: only the first call for a running job
     * records outputs (later polls of the same id return null).
     * @returns {string[]|null} new output ids
     */
    markCompleted(jobId, urls, { kindOf = () => null, usage = null, now = Date.now() } = {}) {
        return this.transaction(() => {
            const res = this.db.prepare("UPDATE jobs SET status = 'completed', finished_at = ?, error = NULL WHERE id = ? AND status IN ('submitting', 'running')").run(now, jobId);
            if (res.changes === 0) return null;
            // The backend's billed amount replaces our estimate in the ledger.
            if (Number.isFinite(usage?.usd)) {
                this.db.prepare('UPDATE jobs SET actual_usd = ?, usage_tokens = ?, committed_usd = ? WHERE id = ?')
                    .run(usage.usd, Number.isFinite(usage.tokens) ? Math.round(usage.tokens) : null, usage.usd, jobId);
            }
            const job = this.getJob(jobId);
            const insert = this.db.prepare('INSERT INTO outputs (id, job_id, idx, url, kind, created_at) VALUES (?, ?, ?, ?, ?, ?)');
            const ids = [];
            [...new Set((urls || []).filter((u) => typeof u === 'string' && u))].forEach((url, idx) => {
                const id = newId();
                insert.run(id, jobId, idx, url.slice(0, 4000), kindOf(url) || job.kind, job.created_at);
                ids.push(id);
            });
            return ids;
        });
    }

    /**
     * Totals for the spend panel: today (UTC) and the last `days` days, by model.
     */
    spendSummary({ now = Date.now(), days = 30 } = {}) {
        const today = utcDay(now);
        const since = utcDay(now - (days - 1) * 86400000);
        const byModel = (where, ...args) => this.db.prepare(`
            SELECT endpoint, MAX(model_name) AS model, backend,
                   ROUND(SUM(committed_usd), 4) AS usd, COUNT(*) AS jobs,
                   SUM(CASE WHEN priced = 0 AND status != 'failed' THEN 1 ELSE 0 END) AS unpriced,
                   SUM(CASE WHEN status = 'failed' THEN 1 ELSE 0 END) AS failed,
                   SUM(CASE WHEN status IN ('submitting', 'running') THEN 1 ELSE 0 END) AS running
            FROM jobs WHERE ${where} GROUP BY backend, endpoint ORDER BY usd DESC, jobs DESC`).all(...args).map((r) => ({ ...r }));
        const total = (rows) => ({
            usd: Math.round(rows.reduce((s, r) => s + (r.usd || 0), 0) * 10000) / 10000,
            jobs: rows.reduce((s, r) => s + r.jobs, 0),
            unpriced: rows.reduce((s, r) => s + r.unpriced, 0),
            failed: rows.reduce((s, r) => s + r.failed, 0),
        });
        const todayRows = byModel('day = ?', today);
        const windowRows = byModel('day >= ?', since);
        const byDay = this.db.prepare('SELECT day, ROUND(SUM(committed_usd), 4) AS usd, COUNT(*) AS jobs FROM jobs WHERE day >= ? GROUP BY day ORDER BY day')
            .all(since).map((r) => ({ ...r }));
        return {
            today: { day: today, ...total(todayRows), byModel: todayRows },
            window: { days, since, ...total(windowRows), byModel: windowRows, byDay },
        };
    }

    // ── Outputs / library items ───────────────────────────────────────────

    listItems(filters = {}) {
        const where = ['1 = 1'];
        const args = [];
        if (filters.kind) { where.push('o.kind = ?'); args.push(filters.kind); }
        if (filters.model) { where.push('j.endpoint = ?'); args.push(filters.model); }
        if (filters.requestId) { where.push('j.request_id = ?'); args.push(filters.requestId); }
        if (filters.favorite) where.push('o.favorite = 1');
        if (filters.q) {
            where.push("(j.prompt LIKE ? ESCAPE '\\' OR o.title LIKE ? ESCAPE '\\' OR j.model_name LIKE ? ESCAPE '\\')");
            const p = likePattern(filters.q);
            args.push(p, p, p);
        }
        if (filters.tag) {
            where.push('EXISTS (SELECT 1 FROM json_each(o.tags) WHERE lower(json_each.value) = lower(?))');
            args.push(filters.tag);
        }
        if (Number.isFinite(filters.from)) { where.push('o.created_at >= ?'); args.push(filters.from); }
        if (Number.isFinite(filters.to)) { where.push('o.created_at < ?'); args.push(filters.to); }
        const limit = filters.limit || 48;
        const offset = filters.offset || 0;
        const clause = where.join(' AND ');
        const rows = this.db.prepare(`${ITEM_SELECT} WHERE ${clause} ORDER BY o.created_at DESC, o.job_id, o.idx LIMIT ? OFFSET ?`).all(...args, limit, offset);
        const { n: total } = this.db.prepare(`SELECT COUNT(*) AS n FROM outputs o JOIN jobs j ON j.id = o.job_id WHERE ${clause}`).get(...args);
        return {
            items: rows.map(toItem),
            total,
            offset,
            limit,
            nextOffset: offset + rows.length < total ? offset + rows.length : null,
        };
    }

    /** Models and tags present in the library, for the filter controls. */
    facets() {
        const models = this.db.prepare(`SELECT j.endpoint, MAX(j.model_name) AS model, COUNT(*) AS count
                                        FROM outputs o JOIN jobs j ON j.id = o.job_id GROUP BY j.endpoint ORDER BY count DESC`).all().map((r) => ({ ...r }));
        const tags = this.db.prepare(`SELECT json_each.value AS tag, COUNT(*) AS count FROM outputs o, json_each(o.tags)
                                      GROUP BY lower(json_each.value) ORDER BY count DESC LIMIT 100`).all().map((r) => ({ ...r }));
        const kinds = this.db.prepare('SELECT kind, COUNT(*) AS count FROM outputs GROUP BY kind').all().map((r) => ({ ...r }));
        return { models, tags, kinds };
    }

    getItem(id) {
        if (typeof id !== 'string' || !/^[a-f0-9]{20}$/.test(id)) return null;
        return toItem(this.db.prepare(`${ITEM_SELECT} WHERE o.id = ?`).get(id));
    }

    /** PATCH { favorite?, tags?, title? }. Returns the updated item, or null if it doesn't exist. */
    updateItem(id, patch = {}) {
        if (!this.getItem(id)) return null;
        const sets = [];
        const args = [];
        if (patch.favorite !== undefined) { sets.push('favorite = ?'); args.push(patch.favorite ? 1 : 0); }
        if (patch.tags !== undefined) { sets.push('tags = ?'); args.push(JSON.stringify(normalizeTags(patch.tags))); }
        if (patch.title !== undefined) {
            // eslint-disable-next-line no-control-regex
            const title = typeof patch.title === 'string' ? patch.title.replace(/[\u0000-\u001f\u007f]/g, ' ').trim().slice(0, MAX_TITLE) : '';
            sets.push('title = ?');
            args.push(title || null);
        }
        if (patch.notes !== undefined) {
            // eslint-disable-next-line no-control-regex
            const notes = typeof patch.notes === 'string' ? patch.notes.replace(/[\u0000-\u0008\u000b-\u001f\u007f]/g, ' ').trim().slice(0, MAX_NOTES) : '';
            sets.push('notes = ?');
            args.push(notes || null);
        }
        if (sets.length) this.db.prepare(`UPDATE outputs SET ${sets.join(', ')} WHERE id = ?`).run(...args, id);
        return this.getItem(id);
    }

    /**
     * Deletes an item's row and its local copy. The job row (spend ledger) is
     * kept and hidden once it has no outputs left. Nothing is deleted on the
     * backend's CDN.
     */
    deleteItem(id) {
        const item = this.getItem(id);
        if (!item) return null;
        this.transaction(() => {
            this.db.prepare('DELETE FROM outputs WHERE id = ?').run(id);
            const { n } = this.db.prepare('SELECT COUNT(*) AS n FROM outputs WHERE job_id = ?').get(item.jobId);
            if (n === 0) this.db.prepare('UPDATE jobs SET hidden = 1 WHERE id = ?').run(item.jobId);
        });
        const removed = [];
        if (isMediaRelPath(item.localPath)) {
            const full = path.join(this.mediaDir, item.localPath);
            for (const file of [full, `${full}.part`]) {
                try {
                    fs.unlinkSync(file);
                    removed.push(file);
                } catch (error) {
                    if (error.code !== 'ENOENT') throw error;
                }
            }
        }
        return { id, removedFiles: removed.length };
    }

    // ── Copy queue (lib/library/copy.js) ───────────────────────────────────

    pendingCopies(limit = 20) {
        return this.db.prepare(`SELECT o.id, o.url, o.job_id, o.created_at, j.backend FROM outputs o JOIN jobs j ON j.id = o.job_id
                                WHERE o.copy_status = 'pending' ORDER BY o.created_at LIMIT ?`).all(limit).map((r) => ({ ...r }));
    }

    /** pending -> copying; false if another worker already took it (or it's gone). */
    claimCopy(outputId) {
        return this.db.prepare("UPDATE outputs SET copy_status = 'copying', copy_error = NULL WHERE id = ? AND copy_status = 'pending'").run(outputId).changes > 0;
    }

    finishCopy(outputId, { localPath, bytes, contentType, kind }, now = Date.now()) {
        const res = this.db.prepare(`UPDATE outputs SET copy_status = 'done', local_path = ?, bytes = ?, content_type = ?, kind = COALESCE(?, kind), copied_at = ?, copy_error = NULL
                                     WHERE id = ? AND copy_status = 'copying'`).run(localPath, bytes, contentType || null, kind || null, now, outputId);
        return res.changes > 0;
    }

    failCopy(outputId, error, status = 'error') {
        this.db.prepare("UPDATE outputs SET copy_status = ?, copy_error = ? WHERE id = ? AND copy_status = 'copying'")
            .run(status === 'skipped' ? 'skipped' : 'error', String(error || 'copy failed').slice(0, 1000), outputId);
    }

    /** Put a failed copy back in the queue (e.g. from the UI's retry). */
    retryCopy(outputId) {
        return this.db.prepare("UPDATE outputs SET copy_status = 'pending', copy_error = NULL WHERE id = ? AND copy_status IN ('error', 'skipped')").run(outputId).changes > 0;
    }
}

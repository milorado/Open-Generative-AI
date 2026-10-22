// Spend checks against the library's jobs table (lib/library/db.js), which is
// the ledger. The check and the insert of the job's row happen in one
// BEGIN IMMEDIATE transaction, so two concurrent submits (or two server
// processes sharing DATA_DIR) can't both squeeze under the cap.

import { decideSpend, utcDay, readSpendConfig } from './policy.js';

/**
 * Check the caps and, if allowed, record the job as 'submitting' with its
 * estimate committed against today.
 * @returns {{ ok: true, jobId: string, committedUsd: number, priced: boolean, spentToday: number }
 *          | { ok: false, code: string, error: string, body: object }}
 */
export function reserveSpend(library, job, { config = readSpendConfig(), now = Date.now() } = {}) {
    return library.transaction(() => {
        const spentToday = library.committedOn(utcDay(now));
        const decision = decideSpend(job.estimate, spentToday, config, job.modelName || job.endpoint);
        if (!decision.ok) return decision;
        const jobId = library.insertJob({
            ...job,
            committedUsd: decision.committedUsd,
            priced: decision.priced,
            status: 'submitting',
            now,
        });
        return { ok: true, jobId, committedUsd: decision.committedUsd, priced: decision.priced, spentToday };
    });
}

/** The same decision without recording anything (spend preview). */
export function previewSpend(library, estimate, label, { config = readSpendConfig(), now = Date.now() } = {}) {
    const spentToday = library.committedOn(utcDay(now));
    const decision = decideSpend(estimate, spentToday, config, label);
    return {
        allowed: decision.ok,
        ...(decision.ok ? {} : { code: decision.code, error: decision.error }),
        estimate,
        spentToday,
        cap: Number.isFinite(config.dailyCapUsd) ? config.dailyCapUsd : null,
        maxRequest: Number.isFinite(config.maxRequestUsd) ? config.maxRequestUsd : null,
        unknownPrice: config.unknownPrice,
    };
}

/** Caps as the spend API reports them (null = no limit). */
export function capsForApi(config = readSpendConfig()) {
    return {
        dailyUsd: Number.isFinite(config.dailyCapUsd) ? config.dailyCapUsd : null,
        maxRequestUsd: Number.isFinite(config.maxRequestUsd) ? config.maxRequestUsd : null,
        unknownPrice: config.unknownPrice,
        dayBoundary: 'UTC',
    };
}

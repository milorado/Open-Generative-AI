// Run reliability for the studios: retry delays with backoff and jitter,
// idempotency keys for submits, a leave warning while a run is in flight, and
// a saved record of multi-step runs (Body Swap's frame → anchor → swap) so a
// reload can pick up where it stopped instead of paying for a step twice.

import { useEffect } from "react";

const POLL_MS = 2000;
const MAX_BACKOFF_MS = 20_000;

/**
 * Wait before the next poll or retry. failures = consecutive failed attempts
 * (0 = the last one was fine). Backoff doubles from 2 s up to 20 s, with up to
 * 25% random jitter so retries from many tabs don't line up. retryAfterSeconds
 * (a 429's Retry-After) wins when it is longer.
 */
export function retryDelay(failures = 0, { retryAfterSeconds, random = Math.random } = {}) {
  const base = failures > 0 ? Math.min(MAX_BACKOFF_MS, POLL_MS * 2 ** failures) : POLL_MS;
  const jittered = failures > 0 ? Math.round(base * (1 + 0.25 * random())) : base;
  const after = Number(retryAfterSeconds) * 1000;
  return Number.isFinite(after) && after > jittered ? Math.min(after, 60_000) : jittered;
}

/** A fresh Idempotency-Key for one Generate click (retries reuse it). */
export function newIdempotencyKey() {
  if (typeof crypto !== "undefined" && crypto.randomUUID) return crypto.randomUUID();
  return `k${Date.now().toString(36)}${Math.random().toString(36).slice(2, 12)}`;
}

/** Warn before closing or reloading the tab while `active` is true. */
export function useLeaveGuard(active) {
  useEffect(() => {
    if (!active) return undefined;
    const warn = (event) => {
      event.preventDefault();
      event.returnValue = "";
    };
    window.addEventListener("beforeunload", warn);
    return () => window.removeEventListener("beforeunload", warn);
  }, [active]);
}

// ─── Saved runs ─────────────────────────────────────────────────────────────

export const PENDING_RUN_MAX_AGE_MS = 3 * 60 * 60 * 1000; // provider results outlive this

function storage() {
  try {
    return typeof window !== "undefined" ? window.localStorage : null;
  } catch {
    return null;
  }
}

/** Save (merge into) the in-flight run under `key`. */
export function savePendingRun(key, patch, store = storage(), now = Date.now()) {
  if (!store) return null;
  let run = null;
  try {
    run = JSON.parse(store.getItem(key) || "null");
  } catch { /* corrupt: start over */ }
  const next = { startedAt: now, ...(run || {}), ...patch, updatedAt: now };
  try {
    store.setItem(key, JSON.stringify(next));
  } catch { /* storage full or blocked: the run just can't be resumed */ }
  return next;
}

/** The saved run under `key`, or null when there is none or it is too old to resume. */
export function loadPendingRun(key, store = storage(), now = Date.now(), maxAgeMs = PENDING_RUN_MAX_AGE_MS) {
  if (!store) return null;
  try {
    const run = JSON.parse(store.getItem(key) || "null");
    if (!run || typeof run !== "object") return null;
    if (!(now - (run.startedAt || 0) < maxAgeMs)) {
      store.removeItem(key);
      return null;
    }
    return run;
  } catch {
    return null;
  }
}

export function clearPendingRun(key, store = storage()) {
  try {
    store?.removeItem(key);
  } catch { /* ignore */ }
}

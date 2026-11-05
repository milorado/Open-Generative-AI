"use client";

// Batch studio: runs one preset over many rows (pasted / uploaded CSV or an
// inline table), with one-variable A/B variants, shared media uploads, a
// spend confirm, a pausable queue and a tracker-compatible CSV export.
// The logic lives in ../batch (no React); this file is the UI around it.

import { useState, useEffect, useMemo, useRef, useCallback } from "react";
import { uploadFile, resumeRequest } from "../muapi.js";
import { gatewayModels } from "../models.js";
import { presets as allPresets } from "../presets/presets.js";
import { buildPresetParams, runPreset, runPresetParams, validatePreset } from "../presets/runPreset.js";
import { useCast } from "./CastPromptTextarea.jsx";
import { refUrls } from "../cast/mentions.js";
import { libraryCopyUploader } from "../cast/upload.js";
import { castRunPlan, rowCast, takesCast, withCast } from "../batch/cast.js";
import { voiceRegisters } from "../cast/reference.js";
import {
  parseTable,
  serializeCSV,
  normalizeHeader,
  expectedColumns,
  templateRows,
  tableToRuns,
  planColumns,
  mediaColumn,
  STATE_LOOKUP,
  makeVariants,
  nextPairId,
  checkPairIntegrity,
  createBatchQueue,
  clampConcurrency,
  reviveStatuses,
  exportCSV,
  isQcColumn,
  isQcOutputColumn,
  qcRequestBody,
  qcFromRecord,
  stripQcCells,
  qcColumnsFor,
  isStaleQc,
  retryNote,
  pairConflicts,
  qcEntryFromResponse,
  createQcRunner,
  QC_RETRY_COLUMN,
  QC_CONCURRENCY_MAX,
} from "../batch/index.js";

const PERSIST_KEY = "hg_batch_studio_persistent";
const CONFIRM_OVER = 10; // runs cost money: confirm explicitly above this
const MAX_CONCURRENCY = 4;

const presets = allPresets.filter((p) => validatePreset(p) === null);

const newUid = () => `r${Math.random().toString(36).slice(2, 9)}${Date.now().toString(36).slice(-4)}`;
const isStateColumn = (c) => Boolean(STATE_LOOKUP[normalizeHeader(c)]);
const sameColumn = (a, b) => normalizeHeader(a) === normalizeHeader(b);

function mergeColumns(columns, extra) {
  const out = [...columns];
  for (const c of extra) if (!out.some((o) => sameColumn(o, c))) out.push(c);
  return out;
}

function mediaKind(url, fallback) {
  const path = String(url || "").split("?")[0].toLowerCase();
  if (/\.(mp4|webm|mov|m4v)$/.test(path)) return "video";
  if (/\.(mp3|wav|ogg|m4a|aac|flac)$/.test(path)) return "audio";
  if (/\.(png|jpe?g|webp|gif|avif)$/.test(path)) return "image";
  return fallback;
}

function downloadText(filename, text, type = "text/csv;charset=utf-8") {
  const blob = new Blob([text], { type });
  const href = URL.createObjectURL(blob);
  const a = document.createElement("a");
  a.href = href;
  a.download = filename;
  document.body.appendChild(a);
  a.click();
  document.body.removeChild(a);
  URL.revokeObjectURL(href);
}

function readStored() {
  try {
    const raw = localStorage.getItem(PERSIST_KEY);
    return raw ? JSON.parse(raw) : null;
  } catch {
    return null;
  }
}

function writeStored(data) {
  try {
    localStorage.setItem(PERSIST_KEY, JSON.stringify(data));
  } catch (err) {
    console.warn("Batch save failed", err);
  }
}

// ── Runtime ──────────────────────────────────────────────────────────────────
// The queue lives at module scope so a batch keeps running (and recording
// results) when the user switches to another studio and back. While no
// BatchStudio is mounted, results are patched straight into localStorage.

const runtime = {
  queue: null,
  apiKey: null,
  runId: null,
  listener: null,
  callbacks: {},
  lastStatus: {},
  qcRunner: null,
  qcListener: null,
  qcUrls: {}, // row id -> the result URL its QC is checking
  qcLive: {}, // row id -> queued | running while the QC runner has it
};

function resultFromItem(item) {
  return {
    status: item.status,
    url: item.url,
    requestId: item.requestId,
    error: item.error,
    startedAt: item.startedAt,
    finishedAt: item.finishedAt,
    attempts: item.attempts,
    runId: runtime.runId,
  };
}

function handleQueueEvent(event) {
  const { item } = event;
  if (item) {
    const prev = runtime.lastStatus[item.id];
    runtime.lastStatus[item.id] = item.status;
    const result = resultFromItem(item);
    if (prev === "running" && item.status === "done") {
      const payload = runtime.queue?.payloadOf(item.id);
      runtime.callbacks.onGenerationComplete?.({ url: item.url, model: payload?.preset.model, prompt: payload?.renderedPrompt, type: "batch" });
    } else if (prev === "running" && item.status === "failed") {
      runtime.callbacks.onGenerationError?.(`Batch row failed: ${item.error}`.slice(0, 160));
    }
    if (runtime.listener) runtime.listener.item(item.id, result);
    else {
      const stored = readStored();
      if (stored) writeStored({ ...stored, results: { ...(stored.results || {}), [item.id]: result } });
    }
  }
  runtime.listener?.state(event.state);
}

// A row with a cast: the preset's params plus the cast's faces (@Image after the
// preset's images) and voices (@Video after its videos), lines tagged
// (../batch/cast.js). Cast files only in the Library copy go to fal first.
async function runWithCast(p, onRequestId) {
  const params = buildPresetParams(p.preset, { slots: p.slots, media: p.media, overrides: p.overrides });
  if (p.prompt) params.prompt = p.prompt;
  const plan = castRunPlan(p.preset, params, p.cast.names, p.cast.members, { media: p.media, register: p.cast.register });
  if (!plan) return runPresetParams(runtime.apiKey, p.preset, { ...params, onRequestId });
  const upload = libraryCopyUploader(runtime.apiKey);
  runtime.castUploads ||= new Map();
  const images = await refUrls(plan.imageRefs, upload, runtime.castUploads, { preferOriginal: true });
  const voices = await refUrls(plan.voiceRefs, upload, runtime.castUploads);
  return runPresetParams(runtime.apiKey, p.preset, { ...withCast(params, plan, { images, voices }), onRequestId });
}

function getQueue() {
  if (!runtime.queue) {
    runtime.queue = createBatchQueue({
      concurrency: 2,
      onEvent: handleQueueEvent,
      run: (p, { onRequestId }) =>
        p.cast?.names?.length
          ? runWithCast(p, onRequestId)
          : runPreset(runtime.apiKey, p.preset, {
            slots: p.slots,
            media: p.media,
            overrides: p.overrides,
            prompt: p.prompt || undefined,
            onRequestId,
          }),
    });
  }
  return runtime.queue;
}

// QC gate runs (POST /api/qc) share the same module-scope pattern: a QC keeps
// going while another studio is open and its verdict is patched into storage.
// The server runs one QC at a time; this runner sends at most 2.

async function postQc(payload) {
  const res = await fetch("/api/qc", {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify(payload.body),
  });
  const data = await res.json().catch(() => null);
  if (!res.ok) throw new Error(data?.error || `QC failed (${res.status})`);
  return { response: data, url: payload.body.url };
}

function handleQcUpdate({ id, status, error, result }) {
  const url = runtime.qcUrls[id] || null;
  const entry = status === "done" ? qcEntryFromResponse(result.response, result.url) : { status, error: error || null, url };
  if (status === "done" || status === "failed" || status === "cancelled") delete runtime.qcLive[id];
  else runtime.qcLive[id] = status;
  if (runtime.qcListener) runtime.qcListener(id, entry);
  else {
    const stored = readStored();
    if (stored) writeStored({ ...stored, qc: { ...(stored.qc || {}), [id]: entry } });
  }
}

function getQcRunner() {
  if (!runtime.qcRunner) runtime.qcRunner = createQcRunner({ run: postQc, concurrency: 1, onUpdate: handleQcUpdate });
  return runtime.qcRunner;
}

const QC_STYLE = {
  promote: "text-emerald-300 bg-emerald-400/10 border-emerald-400/30",
  hold: "text-amber-300 bg-amber-400/10 border-amber-400/30",
  regen: "text-red-300 bg-red-500/10 border-red-500/30",
  queued: "text-white/60 bg-white/5 border-white/10",
  running: "text-[#22d3ee] bg-[#22d3ee]/10 border-[#22d3ee]/30 animate-pulse",
  failed: "text-red-300/80 bg-transparent border-red-500/30 border-dashed",
  stale: "text-white/40 bg-transparent border-white/15 border-dashed",
};

function QcBadge({ entry, stale }) {
  if (!entry || entry.status === "cancelled") return null;
  const key = stale ? "stale" : entry.status === "done" ? entry.decision || entry.columns?.decision : entry.status;
  const label = stale ? "QC stale" : entry.status === "done" ? key || "qc" : entry.status === "failed" ? "QC error" : `QC ${entry.status}`;
  return (
    <span
      className={`inline-block px-2 py-0.5 rounded border text-[10px] font-bold uppercase tracking-wide ${QC_STYLE[key] || QC_STYLE.queued}`}
      title={stale ? "Checked an earlier output of this row" : entry.error || entry.columns?.qc_fail_reason || ""}
    >
      {label}
    </span>
  );
}

const RESULT_TONE = { pass: "text-emerald-300/80", "n/a": "text-white/30", info: "text-white/40", skip: "text-white/30", warn: "text-amber-300", flag: "text-amber-300", unsure: "text-amber-300", fail: "text-red-300" };

function QcDetails({ entry }) {
  const cols = entry.columns || {};
  const lint = entry.detail?.lint;
  const review = entry.detail?.review;
  return (
    <div className="flex flex-col gap-1.5 text-[10px] leading-snug">
      {cols.qc_fail_reason && <div><span className="text-white/40">Failing: </span><span className="text-red-200 break-words">{cols.qc_fail_reason.split(",").join(", ")}</span></div>}
      {cols.next_variable && <div><span className="text-white/40">Change next: </span><span className="text-white/85">{cols.next_variable}</span></div>}
      {cols.finish_fix && <div><span className="text-white/40">Finishing fix: </span>{cols.finish_fix}</div>}
      {lint?.checks && (
        <div>
          <div className="text-white/40 uppercase tracking-wide mt-1">Lint {lint.result}{lint.probe ? ` · ${lint.probe.duration}s ${lint.probe.aspect} ${lint.probe.fps}fps · ${lint.pacing?.cuts ?? 0} cuts` : ""}</div>
          {lint.checks.map((c) => (
            <div key={c.code} className="flex gap-1"><span className={`w-9 shrink-0 font-semibold ${RESULT_TONE[c.result] || ""}`}>{c.result}</span><span className="text-white/70 break-words min-w-0"><b className="font-semibold">{c.code}</b> {c.evidence}</span></div>
          ))}
        </div>
      )}
      {lint?.error && <div className="text-red-300">Lint error: {lint.error}</div>}
      {review && (
        <div>
          <div className="text-white/40 uppercase tracking-wide mt-1">Review {review.skipped ? `skipped — ${review.reason}` : `(${review.effort || "low"} effort)`}</div>
          {(review.rules || []).map((r) => (
            <div key={r.code} className="flex gap-1"><span className={`w-9 shrink-0 font-semibold ${RESULT_TONE[r.result] || ""}`}>{r.result}</span><span className="text-white/70 break-words min-w-0"><b className="font-semibold">{r.code}</b>{r.confidence ? ` (${r.confidence})` : ""} {r.evidence}</span></div>
          ))}
        </div>
      )}
      {cols.qc_notes && <p className="text-white/40 break-words mt-1">{cols.qc_notes}</p>}
    </div>
  );
}

const liveCounts = (state) => ({
  running: state?.counts?.running || 0,
  queued: state?.counts?.queued || 0,
  paused: Boolean(state?.paused),
});

// ── Small pieces ─────────────────────────────────────────────────────────────

const STATUS_STYLE = {
  queued: "text-white/60 bg-white/5 border-white/10",
  running: "text-[#22d3ee] bg-[#22d3ee]/10 border-[#22d3ee]/30 animate-pulse",
  done: "text-emerald-300 bg-emerald-400/10 border-emerald-400/25",
  failed: "text-red-300 bg-red-500/10 border-red-500/25",
  cancelled: "text-amber-300 bg-amber-400/10 border-amber-400/25",
  pending: "text-violet-300 bg-violet-400/10 border-violet-400/25",
};

function StatusBadge({ status }) {
  if (!status) return <span className="text-[10px] text-white/30">—</span>;
  return (
    <span className={`inline-block px-2 py-0.5 rounded border text-[10px] font-bold uppercase tracking-wide ${STATUS_STYLE[status] || STATUS_STYLE.queued}`}>
      {status}
    </span>
  );
}

function Section({ title, right, children, className = "" }) {
  return (
    <section className={`bg-[#0a0a0b] border border-white/[0.08] rounded-2xl p-3 sm:p-4 ${className}`}>
      {(title || right) && (
        <div className="flex flex-wrap items-center justify-between gap-2 mb-3">
          {title && <h3 className="text-xs font-bold uppercase tracking-wider text-white/70">{title}</h3>}
          {right}
        </div>
      )}
      {children}
    </section>
  );
}

const BTN = "px-3 py-1.5 rounded-lg text-xs font-semibold border transition-all disabled:opacity-40 disabled:cursor-not-allowed";
const BTN_GHOST = `${BTN} text-white/80 bg-white/[0.04] border-white/10 hover:bg-white/[0.08]`;
const BTN_PRIMARY = `${BTN} text-black bg-[#22d3ee] border-[#22d3ee]/20 hover:opacity-90 shadow-lg shadow-[#22d3ee]/20`;
const BTN_DANGER = `${BTN} text-red-300 bg-red-500/10 border-red-500/25 hover:bg-red-500/20`;
const INPUT = "w-full bg-[#030303] border border-white/10 rounded-lg px-2.5 py-1.5 text-xs text-white placeholder:text-white/25 focus:outline-none focus:border-[#22d3ee]/50";

function ResultMedia({ url, kind }) {
  if (!url) return <div className="w-full aspect-square bg-white/[0.02] flex items-center justify-center text-[10px] text-white/20">no output</div>;
  if (kind === "video") {
    return <video src={url} className="w-full aspect-square object-cover bg-black" controls muted playsInline preload="metadata" />;
  }
  if (kind === "audio") {
    return (
      <div className="w-full aspect-square flex items-center justify-center bg-black p-2">
        <audio src={url} controls className="w-full" />
      </div>
    );
  }
  return (
    <a href={url} target="_blank" rel="noreferrer">
      <img src={url} alt="" className="w-full aspect-square object-cover bg-black" loading="lazy" />
    </a>
  );
}

// ── Main component ───────────────────────────────────────────────────────────

export default function BatchStudio({ apiKey, droppedFiles, onFilesHandled, onGenerationComplete, onGenerationError }) {
  const [hydrated, setHydrated] = useState(false);
  const [presetId, setPresetId] = useState(presets.find((p) => p.id === "ugc-testimonial")?.id || presets[0]?.id);
  const [presetQuery, setPresetQuery] = useState("");
  const [pickerOpen, setPickerOpen] = useState(false);
  const [columns, setColumns] = useState([]);
  const [rows, setRows] = useState([]);
  const [results, setResults] = useState({});
  const [sharedMedia, setSharedMedia] = useState([]);
  const [concurrency, setConcurrency] = useState(2);
  const [inputTab, setInputTab] = useState("table");
  const [pasteText, setPasteText] = useState("");
  const [importNote, setImportNote] = useState(null);
  const [newColumn, setNewColumn] = useState("");
  const [variant, setVariant] = useState({ open: false, baseUid: "", column: "", values: "", pairId: "", replaceBase: true, error: null });
  const [uploading, setUploading] = useState(null);
  const [mediaTarget, setMediaTarget] = useState({});
  const [confirmRun, setConfirmRun] = useState(null); // { ids, retry }
  const [live, setLive] = useState(() => liveCounts(runtime.queue?.getState()));
  const [resultFilter, setResultFilter] = useState("all");
  const [qc, setQc] = useState({}); // row uid -> { status, url, decision, columns, detail, error }
  const [qcBrand, setQcBrand] = useState("");
  const [qcConcurrency, setQcConcurrency] = useState(1);
  const [qcInfo, setQcInfo] = useState(null); // GET /api/qc
  const [qcOpen, setQcOpen] = useState({});

  const fileInputRef = useRef(null);
  const mediaInputRef = useRef(null);

  const preset = useMemo(() => presets.find((p) => p.id === presetId) || presets[0], [presetId]);
  const model = gatewayModels[preset?.model];
  // The cast for rows without a cast column (reference presets only).
  const { members: castMembers, refresh: refreshCast } = useCast();
  const [castPick, setCastPick] = useState([]);
  const [castRegister, setCastRegister] = useState(""); // voice bed for rows without a voice_register column

  runtime.apiKey = apiKey;
  runtime.callbacks = { onGenerationComplete, onGenerationError };

  // ── Persistence ────────────────────────────────────────────────────────────

  useEffect(() => {
    const stored = readStored();
    const p = presets.find((x) => x.id === stored?.presetId) || preset;
    if (stored) {
      setPresetId(p.id);
      setColumns(mergeColumns(stored.columns || [], expectedColumns(p)));
      setRows((Array.isArray(stored.rows) ? stored.rows : []).filter((r) => r?.uid && r.cells && typeof r.cells === "object"));
      setSharedMedia(stored.sharedMedia || []);
      setConcurrency(clampConcurrency(stored.concurrency ?? 2, MAX_CONCURRENCY));
      // Rows still in flight in this tab's queue keep their live state;
      // anything else that was running is an interrupted run.
      const revived = reviveStatuses(stored.results || {});
      for (const item of runtime.queue?.getState().items || []) {
        if (item.status === "running" || item.status === "queued") revived[item.id] = resultFromItem(item);
      }
      setResults(revived);
      // An interrupted run may still finish on the gateway: poll its request
      // once more instead of leaving it failed (nothing is resubmitted).
      for (const [id, r] of Object.entries(revived)) {
        if (r.status !== "failed" || !r.requestId || !r.error?.startsWith("interrupted")) continue;
        resumeRequest(r.requestId)
          .then((res) => {
            if (!res?.url) throw new Error("no output");
            setResults((prev) => ({ ...prev, [id]: { ...prev[id], status: "done", url: res.url, error: undefined, finishedAt: new Date().toISOString() } }));
          })
          .catch((err) => setResults((prev) => ({ ...prev, [id]: { ...prev[id], error: `interrupted; re-check failed: ${err.message}` } })));
      }
      // QC verdicts survive; a QC that was in flight when the page went away
      // simply didn't happen (nothing to resume, run it again).
      const storedQc = {};
      for (const [id, entry] of Object.entries(stored.qc || {})) {
        if (!entry) continue;
        if ((entry.status === "running" || entry.status === "queued") && !runtime.qcLive[id]) continue;
        storedQc[id] = entry;
      }
      setQc(storedQc);
      setQcBrand(typeof stored.qcBrand === "string" ? stored.qcBrand : "");
      setQcConcurrency(clampConcurrency(stored.qcConcurrency ?? 1, QC_CONCURRENCY_MAX));
    } else {
      setColumns(expectedColumns(p));
      setRows([{ uid: newUid(), cells: {} }]);
    }
    setHydrated(true);
  }, []); // eslint-disable-line react-hooks/exhaustive-deps

  const snapshotRef = useRef(null);
  snapshotRef.current = { v: 1, presetId, columns, rows, results, sharedMedia, concurrency, qc, qcBrand, qcConcurrency };

  useEffect(() => {
    if (!hydrated) return;
    const timer = setTimeout(() => writeStored(snapshotRef.current), 400);
    return () => clearTimeout(timer);
  }, [hydrated, presetId, columns, rows, results, sharedMedia, concurrency, qc, qcBrand, qcConcurrency]);

  // Which brands / whether the vision review is available on this server.
  useEffect(() => {
    let alive = true;
    fetch("/api/qc")
      .then((res) => (res.ok ? res.json() : Promise.reject(new Error(`QC unavailable (${res.status})`))))
      .then((data) => alive && setQcInfo(data))
      .catch((err) => alive && setQcInfo({ error: err.message, brands: [] }));
    return () => {
      alive = false;
    };
  }, []);

  // Attach to the shared queue; flush state on unmount so a background batch
  // patches the latest snapshot.
  useEffect(() => {
    runtime.listener = {
      item: (id, result) => setResults((prev) => ({ ...prev, [id]: result })),
      state: (state) => setLive(liveCounts(state)),
    };
    if (runtime.queue) setLive(liveCounts(runtime.queue.getState()));
    runtime.qcListener = (id, entry) => setQc((prev) => ({ ...prev, [id]: entry }));
    return () => {
      runtime.listener = null;
      runtime.qcListener = null;
      if (snapshotRef.current?.columns?.length) writeStored(snapshotRef.current);
    };
  }, []);

  // ── Derived ────────────────────────────────────────────────────────────────

  const records = useMemo(() => rows.map((r) => r.cells), [rows]);
  const mapping = useMemo(() => (preset ? tableToRuns(preset, columns, records) : { plan: [], runs: [], warnings: [] }), [preset, columns, records]);
  const pairProblems = useMemo(() => checkPairIntegrity(columns, records), [columns, records]);
  const roleOf = useMemo(() => Object.fromEntries(mapping.plan.map((c) => [c.column, c])), [mapping]);
  // QC output columns are shown as the decision badge, not as editable cells.
  const visibleColumns = columns.filter((c) => !isStateColumn(c) && !isQcColumn(c));
  const expected = preset ? expectedColumns(preset) : [];
  const locked = live.running > 0 || live.queued > 0;

  const summary = useMemo(() => {
    const s = { total: rows.length, toRun: [], retryable: [], done: 0, failed: 0, pending: 0, inFlight: 0, invalid: [], warnings: 0 };
    rows.forEach((row, i) => {
      const run = mapping.runs[i];
      const status = results[row.uid]?.status;
      if (run?.warnings.length) s.warnings += run.warnings.length;
      if (status === "failed") s.failed++;
      if (status === "done") s.done++;
      else if (status === "pending") s.pending++;
      else if (status === "running" || status === "queued") s.inFlight++;
      else if (run?.errors.length) s.invalid.push(i);
      else if (status === "failed") s.retryable.push(row.uid);
      else s.toRun.push(row.uid);
    });
    return s;
  }, [rows, results, mapping]);

  // ── QC ─────────────────────────────────────────────────────────────────────

  const isVideoResult = (result) => result?.status === "done" && Boolean(result.url) && mediaKind(result.url, preset?.category) === "video";
  const qcSummary = useMemo(() => {
    const s = { eligible: [], promote: 0, hold: 0, regen: 0, running: 0, failed: 0, videos: 0, decisions: [] };
    rows.forEach((row) => {
      const result = results[row.uid];
      const entry = qc[row.uid];
      const current = entry && !isStaleQc(entry, result?.url) ? entry : null;
      s.decisions.push(current?.status === "done" ? current.decision : null);
      if (!isVideoResult(result)) return;
      s.videos++;
      if (current?.status === "queued" || current?.status === "running") s.running++;
      else if (current?.status === "done") {
        if (current.decision in s) s[current.decision]++;
      }
      else {
        if (current?.status === "failed") s.failed++;
        s.eligible.push(row.uid);
      }
    });
    return s;
  }, [rows, results, qc, preset]); // eslint-disable-line react-hooks/exhaustive-deps
  const qcPairProblems = useMemo(() => pairConflicts(columns, records, qcSummary.decisions), [columns, records, qcSummary]);

  const runQcFor = (uids) => {
    const items = [];
    for (const uid of uids) {
      const i = rows.findIndex((r) => r.uid === uid);
      const result = results[uid];
      if (i < 0 || !isVideoResult(result)) continue;
      runtime.qcUrls[uid] = result.url;
      items.push({ id: uid, payload: { body: qcRequestBody({ columns, record: rows[i].cells, run: mapping.runs[i], url: result.url, brand: qcBrand }) } });
    }
    if (!items.length) return;
    setQc((prev) => {
      const next = { ...prev };
      for (const { id } of items) next[id] = { status: "queued", url: runtime.qcUrls[id] };
      return next;
    });
    const runner = getQcRunner();
    runner.setConcurrency(qcConcurrency);
    runner.add(items);
  };

  const changeQcConcurrency = (n) => {
    const v = clampConcurrency(n, QC_CONCURRENCY_MAX);
    setQcConcurrency(v);
    runtime.qcRunner?.setConcurrency(v);
  };

  // Sends a held / regen row back: notes the suggested change in
  // qc_retry_note and clears its run state so it runs again on the next Start
  // (after the user edits the variable). Nothing is submitted here.
  const retryWithChange = (uid) => {
    const entry = qc[uid];
    const i = rows.findIndex((r) => r.uid === uid);
    if (i < 0) return;
    const note = retryNote(entry?.columns);
    const col = columns.find((c) => sameColumn(c, QC_RETRY_COLUMN)) || QC_RETRY_COLUMN;
    if (!columns.some((c) => sameColumn(c, QC_RETRY_COLUMN))) setColumns((prev) => [...prev, col]);
    setCell(uid, col, note);
    resetResult(uid);
    setImportNote({ ok: `Row ${i + 1} is ready to run again. Change one thing first: ${entry?.columns?.next_variable || "see the QC notes"}. Then Start.` });
  };

  const resultRows = rows
    .map((row, i) => ({ row, i, result: results[row.uid] }))
    .filter(({ result }) => result && (resultFilter === "all" || result.status === resultFilter));

  // ── Row editing ────────────────────────────────────────────────────────────

  const choosePreset = (id) => {
    if (id === presetId) return setPickerOpen(false);
    const hasResults = Object.keys(results).length > 0;
    if (hasResults && !confirm("Switching presets clears this batch's run results (rows are kept). Export first if you need them. Continue?")) return;
    const next = presets.find((p) => p.id === id);
    setPresetId(id);
    setColumns((cols) => mergeColumns(cols, expectedColumns(next)));
    if (hasResults) {
      setResults({});
      setQc({});
    }
    setPickerOpen(false);
  };

  const setCell = (uid, column, value) =>
    setRows((prev) => prev.map((r) => (r.uid === uid ? { ...r, cells: { ...r.cells, [column]: value } } : r)));

  const addRow = () => setRows((prev) => [...prev, { uid: newUid(), cells: {} }]);

  const duplicateRow = (uid) =>
    setRows((prev) => {
      const i = prev.findIndex((r) => r.uid === uid);
      if (i < 0) return prev;
      const cells = { ...prev[i].cells };
      for (const c of Object.keys(cells)) if (isStateColumn(c) || isQcOutputColumn(c) || sameColumn(c, "id")) cells[c] = "";
      return [...prev.slice(0, i + 1), { uid: newUid(), cells }, ...prev.slice(i + 1)];
    });

  const dropKey = (uid) => (prev) => {
    if (!(uid in prev)) return prev;
    const next = { ...prev };
    delete next[uid];
    return next;
  };

  const removeRow = (uid) => {
    setRows((prev) => prev.filter((r) => r.uid !== uid));
    setResults(dropKey(uid));
    setQc(dropKey(uid));
  };

  const addColumn = () => {
    const name = newColumn.trim();
    if (!name || columns.some((c) => sameColumn(c, name))) return;
    setColumns((prev) => [...prev, name]);
    setNewColumn("");
  };

  const removeColumn = (column) => {
    if (!confirm(`Remove column "${column}" and its values?`)) return;
    setColumns((prev) => prev.filter((c) => c !== column));
    setRows((prev) => prev.map((r) => {
      const cells = { ...r.cells };
      delete cells[column];
      return { ...r, cells };
    }));
  };

  const resetResult = (uid) => {
    setResults(dropKey(uid));
    setQc(dropKey(uid));
  };

  const clearResults = () => {
    if (!confirm("Clear every row's status, results and QC verdicts? Done rows will run (and bill) again if you start the batch.")) return;
    setResults({});
    setQc({});
  };

  // ── Import / export ────────────────────────────────────────────────────────

  const importText = useCallback((text, source) => {
    let table;
    try {
      table = parseTable(text);
    } catch (err) {
      setImportNote({ error: err.message });
      return;
    }
    if (!table.columns.length || !table.records.length) {
      setImportNote({ error: "No rows found — the first line must be the header." });
      return;
    }
    if (rows.some((r) => Object.values(r.cells).some((v) => String(v).trim())) && !confirm(`Replace the current ${rows.length} row(s) with ${table.records.length} row(s) from ${source}?`)) return;
    const { runs } = tableToRuns(preset, table.columns, table.records);
    // QC verdicts move out of the cells into QC state (tied to the row's
    // result_url), so an edited or re-run row never exports a stale verdict.
    const nextRows = table.records.map((cells) => ({ uid: newUid(), cells: stripQcCells(table.columns, cells) }));
    const nextResults = {};
    const nextQc = {};
    nextRows.forEach((row, i) => {
      if (runs[i]?.state) nextResults[row.uid] = runs[i].state;
      const restored = qcFromRecord(table.columns, table.records[i], runs[i]?.state?.url);
      if (restored) nextQc[row.uid] = restored;
    });
    const meta = planColumns(preset, table.columns).filter((c) => c.role === "meta").map((c) => c.column);
    setColumns(mergeColumns(table.columns, expectedColumns(preset)));
    setRows(nextRows);
    setResults(nextResults);
    setQc(nextQc);
    setInputTab("table");
    setImportNote({
      ok: `Loaded ${nextRows.length} row(s) from ${source}.${meta.length ? ` Kept as metadata: ${meta.join(", ")}.` : ""}${Object.keys(nextResults).length ? ` Restored ${Object.keys(nextResults).length} status(es) from the tracker.` : ""}${Object.keys(nextQc).length ? ` Restored ${Object.keys(nextQc).length} QC verdict(s).` : ""}`,
      warnings: table.warnings,
    });
  }, [rows, preset]);

  const handleCsvFile = async (file) => {
    if (!file) return;
    try {
      importText(await file.text(), file.name);
    } catch (err) {
      setImportNote({ error: err.message });
    }
  };

  const downloadTemplate = () => downloadText(`${preset.id}-template.csv`, serializeCSV(templateRows(preset)));

  const exportBatch = () => {
    const csv = exportCSV({
      columns,
      records,
      results: rows.map((r) => results[r.uid]),
      qc: rows.map((r) => qcColumnsFor(qc[r.uid], results[r.uid]?.url)),
      preset,
    });
    downloadText(`${preset.id}-batch-${new Date().toISOString().slice(0, 16).replace(/[:T]/g, "-")}.csv`, csv);
  };

  // ── Shared media ───────────────────────────────────────────────────────────

  const uploadShared = useCallback(async (files) => {
    for (const file of files) {
      setUploading({ name: file.name, pct: 0 });
      try {
        const url = await uploadFile(apiKey, file, (pct) => setUploading({ name: file.name, pct }));
        const kind = file.type.split("/")[0] || "image";
        setSharedMedia((prev) => [...prev, { id: newUid(), name: file.name, url, kind }]);
      } catch (err) {
        onGenerationError?.(`Upload failed: ${err.message}`.slice(0, 160));
      }
    }
    setUploading(null);
  }, [apiKey, onGenerationError]);

  const insertShared = (asset, mode) => {
    const key = mediaTarget[asset.id] || preset.media?.[0]?.key;
    if (!key) return;
    const col = mapping.plan.find((c) => c.role === "media" && c.key === key)?.column || mediaColumn(preset, key);
    if (!columns.includes(col)) setColumns((prev) => [...prev, col]);
    setRows((prev) => prev.map((r) => {
      const current = String(r.cells[col] ?? "").trim();
      if (mode === "empty" && current) return r;
      return { ...r, cells: { ...r.cells, [col]: asset.url } };
    }));
  };

  useEffect(() => {
    if (!droppedFiles?.length) return;
    const csv = droppedFiles.find((f) => /\.(csv|tsv|txt)$/i.test(f.name) || /csv|tab-separated/.test(f.type));
    const media = droppedFiles.filter((f) => /^(image|video|audio)\//.test(f.type));
    if (csv && !locked) handleCsvFile(csv);
    if (media.length) uploadShared(media);
    onFilesHandled?.();
  }, [droppedFiles]); // eslint-disable-line react-hooks/exhaustive-deps

  // ── Variants ───────────────────────────────────────────────────────────────

  const openVariants = () => {
    const base = rows[0];
    setVariant({
      open: true,
      baseUid: base?.uid || "",
      column: preset.slots?.[0]?.key || "",
      values: "",
      pairId: nextPairId(columns, records),
      replaceBase: true,
      error: null,
    });
  };

  const addVariants = () => {
    const base = rows.find((r) => r.uid === variant.baseUid);
    try {
      const out = makeVariants({
        columns,
        base: base?.cells || {},
        column: variant.column,
        values: variant.values.split("\n"),
        pairId: variant.pairId.trim(),
      });
      const newRows = out.records.map((cells) => ({ uid: newUid(), cells }));
      setColumns(mergeColumns(columns, out.columns));
      setRows((prev) => {
        const i = prev.findIndex((r) => r.uid === variant.baseUid);
        if (i < 0) return [...prev, ...newRows];
        return variant.replaceBase && !results[variant.baseUid]
          ? [...prev.slice(0, i), ...newRows, ...prev.slice(i + 1)]
          : [...prev.slice(0, i + 1), ...newRows, ...prev.slice(i + 1)];
      });
      setVariant((v) => ({ ...v, open: false, error: null }));
    } catch (err) {
      setVariant((v) => ({ ...v, error: err.message }));
    }
  };

  // ── Running ────────────────────────────────────────────────────────────────

  const queueItems = (uids) => uids.map((uid) => {
    const i = rows.findIndex((r) => r.uid === uid);
    const run = mapping.runs[i];
    const names = takesCast(preset) ? rowCast(run, castPick) : [];
    const register = run.voiceRegister || castRegister || null;
    const plan = names.length && run.params ? castRunPlan(preset, run.params, names, castMembers, { media: run.media, register }) : null;
    return {
      id: uid,
      payload: {
        preset,
        slots: run.slots,
        media: run.media,
        overrides: run.overrides,
        prompt: run.prompt,
        renderedPrompt: plan?.prompt || run.params?.prompt,
        // A snapshot of the members, so a queued row runs with the cast it was queued with.
        ...(names.length ? { cast: { names, register, members: castMembers.filter((m) => names.some((n) => n.toLowerCase() === m.name.toLowerCase())) } } : {}),
      },
    };
  });
  const castPreview = useMemo(() => {
    if (!takesCast(preset)) return null;
    const i = mapping.runs.findIndex((r) => r.params && rowCast(r, castPick).length);
    if (i < 0) return null;
    const run = mapping.runs[i];
    return { row: i + 1, plan: castRunPlan(preset, run.params, rowCast(run, castPick), castMembers, { media: run.media, register: run.voiceRegister || castRegister || null }) };
  }, [preset, mapping, castPick, castMembers, castRegister]);

  const submit = (uids) => {
    if (!uids.length) return;
    const queue = getQueue();
    queue.setConcurrency(concurrency);
    if (!live.running && !live.queued) runtime.runId = new Date().toISOString();
    queue.add(queueItems(uids));
    queue.start();
    setConfirmRun(null);
  };

  const requestRun = (uids, retry = false) => {
    if (!uids.length) return;
    if (uids.length > CONFIRM_OVER) setConfirmRun({ uids, retry });
    else submit(uids);
  };

  const changeConcurrency = (n) => {
    const v = clampConcurrency(n, MAX_CONCURRENCY);
    setConcurrency(v);
    runtime.queue?.setConcurrency(v);
  };

  // ── Render ─────────────────────────────────────────────────────────────────

  if (!preset) {
    return <div className="w-full h-full flex items-center justify-center bg-[#030303] text-white/50 text-sm">No valid presets found.</div>;
  }

  const filteredPresets = presets.filter((p) => {
    const q = presetQuery.trim().toLowerCase();
    if (!q) return true;
    return [p.name, p.id, p.description, p.category, p.model].some((v) => String(v || "").toLowerCase().includes(q));
  });
  const mediaColumns = (preset.media || []).map((m) => m.key);
  const slotByKey = Object.fromEntries((preset.slots || []).map((s) => [s.key, s]));
  const mediaByKey = Object.fromEntries((preset.media || []).map((m) => [m.key, m]));
  const variantColumns = mergeColumns((preset.slots || []).map((s) => s.key), visibleColumns.filter((c) => !["id", "pair_id", "arm", "variable_tested"].includes(normalizeHeader(c))));

  return (
    <div className="w-full h-full overflow-y-auto overflow-x-hidden bg-[#030303] text-white custom-scrollbar">
      <datalist id="batch-shared-media">
        {sharedMedia.map((m) => <option key={m.id} value={m.url}>{m.name}</option>)}
      </datalist>
      {(preset.slots || []).filter((s) => s.options).map((s) => (
        <datalist key={s.key} id={`batch-opt-${s.key}`}>
          {s.options.map((o) => <option key={o} value={o} />)}
        </datalist>
      ))}

      <div className="max-w-7xl mx-auto px-4 py-4 sm:py-6 flex flex-col gap-4 pb-24">
        <header className="flex flex-wrap items-end justify-between gap-3">
          <div>
            <h2 className="text-lg font-bold">Batch</h2>
            <p className="text-xs text-white/40">Run one preset over many rows. Each row is a paid generation.</p>
          </div>
          <div className="flex flex-wrap gap-2">
            <button type="button" className={BTN_GHOST} onClick={exportBatch} disabled={!rows.length}>Export CSV</button>
            <button type="button" className={BTN_GHOST} onClick={clearResults} disabled={locked || !Object.keys(results).length}>Clear results</button>
          </div>
        </header>

        <div className="grid grid-cols-1 lg:grid-cols-[300px_minmax(0,1fr)] gap-4 items-start">
          {/* ── Left: preset + shared media ── */}
          <div className="flex flex-col gap-4 min-w-0">
            <Section title="Preset">
              <button
                type="button"
                onClick={() => setPickerOpen((o) => !o)}
                disabled={locked}
                className="w-full text-left p-3 rounded-xl border border-[#22d3ee]/25 bg-[#22d3ee]/[0.06] hover:bg-[#22d3ee]/10 transition-all disabled:opacity-60"
              >
                <div className="flex items-center justify-between gap-2">
                  <span className="text-sm font-semibold text-white truncate">{preset.name}</span>
                  <span className="text-[10px] uppercase text-[#22d3ee] font-bold shrink-0">{pickerOpen ? "Close" : "Change"}</span>
                </div>
                <p className="text-[11px] text-white/50 mt-1 line-clamp-2">{preset.description}</p>
                <p className="text-[10px] text-white/35 mt-1">{model?.name || preset.model} · {preset.category}</p>
              </button>
              {pickerOpen && (
                <div className="mt-3 flex flex-col gap-2">
                  <input className={INPUT} placeholder="Search presets…" value={presetQuery} onChange={(e) => setPresetQuery(e.target.value)} autoFocus />
                  <div className="max-h-72 overflow-y-auto custom-scrollbar flex flex-col gap-1 pr-1">
                    {filteredPresets.map((p) => (
                      <button
                        key={p.id}
                        type="button"
                        onClick={() => choosePreset(p.id)}
                        className={`text-left px-2.5 py-2 rounded-lg border transition-all ${p.id === presetId ? "border-[#22d3ee]/40 bg-[#22d3ee]/10" : "border-transparent hover:bg-white/[0.05]"}`}
                      >
                        <div className="flex items-center justify-between gap-2">
                          <span className="text-xs font-semibold truncate">{p.name}</span>
                          <span className="text-[9px] uppercase text-white/35 shrink-0">{p.category}</span>
                        </div>
                        <p className="text-[10px] text-white/40 line-clamp-1">{p.description}</p>
                      </button>
                    ))}
                    {!filteredPresets.length && <p className="text-xs text-white/30 p-2">No presets match.</p>}
                  </div>
                </div>
              )}
            </Section>

            <Section
              title="Shared media"
              right={
                <>
                  <input ref={mediaInputRef} type="file" className="hidden" multiple accept="image/*,video/*,audio/*" onChange={(e) => { uploadShared(Array.from(e.target.files || [])); e.target.value = ""; }} />
                  <button type="button" className={BTN_GHOST} onClick={() => mediaInputRef.current?.click()} disabled={Boolean(uploading)}>
                    {uploading ? `${uploading.pct}%` : "Upload"}
                  </button>
                </>
              }
            >
              <p className="text-[11px] text-white/40 mb-2">Upload once, then insert the URL into a media column. Media cells also suggest these.</p>
              <div className="flex flex-col gap-2">
                {sharedMedia.map((m) => (
                  <div key={m.id} className="flex gap-2 items-start p-2 rounded-lg bg-white/[0.02] border border-white/[0.06]">
                    <div className="w-12 h-12 rounded-md overflow-hidden bg-black shrink-0 flex items-center justify-center">
                      {m.kind === "image" ? <img src={m.url} alt="" className="w-full h-full object-cover" /> : <span className="text-[9px] uppercase text-white/40">{m.kind}</span>}
                    </div>
                    <div className="min-w-0 flex-1 flex flex-col gap-1">
                      <span className="text-[11px] truncate" title={m.url}>{m.name}</span>
                      {mediaColumns.length > 0 && (
                        <div className="flex flex-wrap gap-1 items-center">
                          <select
                            className="bg-[#030303] border border-white/10 rounded px-1 py-0.5 text-[10px]"
                            value={mediaTarget[m.id] || mediaColumns[0]}
                            onChange={(e) => setMediaTarget((t) => ({ ...t, [m.id]: e.target.value }))}
                          >
                            {mediaColumns.map((c) => <option key={c} value={c}>{mediaByKey[c]?.label || c}</option>)}
                          </select>
                          <button type="button" className="text-[10px] text-[#22d3ee] hover:underline disabled:opacity-40" disabled={locked} onClick={() => insertShared(m, "empty")}>Fill empty</button>
                          <button type="button" className="text-[10px] text-white/60 hover:underline disabled:opacity-40" disabled={locked} onClick={() => insertShared(m, "all")}>All rows</button>
                        </div>
                      )}
                      <div className="flex gap-2">
                        <button type="button" className="text-[10px] text-white/40 hover:text-white" onClick={() => navigator.clipboard?.writeText(m.url)}>Copy URL</button>
                        <button type="button" className="text-[10px] text-red-300/70 hover:text-red-300" onClick={() => setSharedMedia((prev) => prev.filter((x) => x.id !== m.id))}>Remove</button>
                      </div>
                    </div>
                  </div>
                ))}
                {!sharedMedia.length && <p className="text-[11px] text-white/25">Nothing uploaded yet.</p>}
              </div>
            </Section>
          </div>

          {/* ── Right: rows, summary, results ── */}
          <div className="flex flex-col gap-4 min-w-0">
            <Section
              title="Rows"
              right={
                <div className="flex flex-wrap gap-1.5">
                  {["table", "paste"].map((t) => (
                    <button key={t} type="button" onClick={() => setInputTab(t)} className={`${BTN} ${inputTab === t ? "text-[#22d3ee] bg-[#22d3ee]/10 border-[#22d3ee]/30" : "text-white/60 bg-transparent border-white/10 hover:bg-white/[0.05]"}`}>
                      {t === "table" ? "Table" : "Paste CSV/TSV"}
                    </button>
                  ))}
                  <input ref={fileInputRef} type="file" className="hidden" accept=".csv,.tsv,.txt,text/csv,text/tab-separated-values" onChange={(e) => { handleCsvFile(e.target.files?.[0]); e.target.value = ""; }} />
                  <button type="button" className={BTN_GHOST} onClick={() => fileInputRef.current?.click()} disabled={locked}>Upload .csv</button>
                  <button type="button" className={BTN_GHOST} onClick={downloadTemplate}>Template CSV</button>
                </div>
              }
            >
              <div className="mb-3 text-[11px] text-white/45 leading-relaxed">
                Expected header: <code className="text-[#22d3ee]/90 break-all">{expected.join(",")}</code>
                <span className="block mt-1 text-white/30">
                  Optional: aspect_ratio, duration, resolution{model?.inputs ? `, ${Object.keys(model.inputs).filter((k) => !["prompt", "text", "images_list", "aspect_ratio", "duration", "resolution"].includes(k)).join(", ")}` : ""} · gen_prompt (sent verbatim) · several media URLs separated by |. Other columns (pair_id, arm, hypothesis…) are kept in the export.
                </span>
              </div>

              {importNote && (
                <div className={`mb-3 text-[11px] rounded-lg px-3 py-2 border ${importNote.error ? "text-red-300 bg-red-500/10 border-red-500/20" : "text-emerald-200 bg-emerald-400/[0.06] border-emerald-400/20"}`}>
                  <div className="flex justify-between gap-2">
                    <span>{importNote.error || importNote.ok}</span>
                    <button type="button" className="text-white/40 hover:text-white shrink-0" onClick={() => setImportNote(null)}>✕</button>
                  </div>
                  {importNote.warnings?.map((w) => <div key={w} className="text-amber-200/80 mt-1">{w}</div>)}
                </div>
              )}

              {inputTab === "paste" ? (
                <div className="flex flex-col gap-2">
                  <textarea
                    className={`${INPUT} min-h-[180px] font-mono`}
                    placeholder={serializeCSV(templateRows(preset), { eol: "\n" })}
                    value={pasteText}
                    onChange={(e) => setPasteText(e.target.value)}
                    disabled={locked}
                  />
                  <div className="flex justify-end">
                    <button type="button" className={BTN_PRIMARY} disabled={locked || !pasteText.trim()} onClick={() => importText(pasteText, "pasted text")}>Load rows</button>
                  </div>
                </div>
              ) : (
                <>
                  <div className="overflow-x-auto custom-scrollbar -mx-1 px-1">
                    <table className="min-w-full text-xs border-separate border-spacing-0">
                      <thead>
                        <tr>
                          <th className="sticky left-0 bg-[#0a0a0b] z-10 text-left text-[10px] text-white/40 font-semibold px-1.5 py-1 border-b border-white/10">#</th>
                          {visibleColumns.map((c) => {
                            const role = roleOf[c]?.role || "meta";
                            const removable = !expected.some((e) => sameColumn(e, c));
                            return (
                              <th key={c} className="text-left text-[10px] font-semibold px-1.5 py-1 border-b border-white/10 whitespace-nowrap">
                                <span className={role === "meta" ? "text-white/40" : role === "media" ? "text-violet-300" : role === "override" || role === "prompt" ? "text-amber-200" : "text-[#22d3ee]"}>
                                  {(roleOf[c]?.role === "slot" && slotByKey[roleOf[c].key]?.label) || (roleOf[c]?.role === "media" && mediaByKey[roleOf[c].key]?.label) || c}
                                </span>
                                <span className="text-white/25 font-normal ml-1">{role}</span>
                                {removable && !locked && (
                                  <button type="button" className="ml-1 text-white/25 hover:text-red-300" title={`Remove ${c}`} onClick={() => removeColumn(c)}>✕</button>
                                )}
                              </th>
                            );
                          })}
                          <th className="text-left text-[10px] text-white/40 font-semibold px-1.5 py-1 border-b border-white/10">Status</th>
                          <th className="border-b border-white/10" />
                        </tr>
                      </thead>
                      <tbody>
                        {rows.map((row, i) => {
                          const run = mapping.runs[i];
                          const rowLocked = locked || ["running", "queued"].includes(results[row.uid]?.status);
                          return (
                            <tr key={row.uid} className="align-top">
                              <td className="sticky left-0 bg-[#0a0a0b] z-10 px-1.5 py-1 text-white/35 border-b border-white/[0.04]">
                                <span className={run?.errors.length ? "text-red-300" : ""} title={[...(run?.errors || []), ...(run?.warnings || [])].join("\n")}>{i + 1}</span>
                              </td>
                              {visibleColumns.map((c) => {
                                const role = roleOf[c]?.role;
                                const slot = role === "slot" ? slotByKey[roleOf[c].key] : null;
                                const media = role === "media" ? mediaByKey[roleOf[c].key] : null;
                                const listId = slot?.options ? `batch-opt-${slot.key}` : media ? "batch-shared-media" : undefined;
                                return (
                                  <td key={c} className="px-1 py-1 border-b border-white/[0.04]">
                                    <input
                                      className={`${INPUT} ${slot?.type === "textarea" || role === "prompt" ? "min-w-[260px]" : media ? "min-w-[200px]" : "min-w-[120px]"}`}
                                      value={row.cells[c] ?? ""}
                                      placeholder={slot?.default ?? slot?.placeholder ?? (media ? (media.required ? "https://… (required)" : "https://…") : "")}
                                      list={listId}
                                      disabled={rowLocked}
                                      onChange={(e) => setCell(row.uid, c, e.target.value)}
                                    />
                                  </td>
                                );
                              })}
                              <td className="px-1.5 py-1.5 border-b border-white/[0.04] whitespace-nowrap">
                                <div className="flex gap-1 items-center">
                                  <StatusBadge status={results[row.uid]?.status} />
                                  <QcBadge entry={qc[row.uid]} stale={isStaleQc(qc[row.uid], results[row.uid]?.url)} />
                                </div>
                              </td>
                              <td className="px-1 py-1 border-b border-white/[0.04] whitespace-nowrap">
                                <button type="button" className="text-[10px] text-white/45 hover:text-white px-1 disabled:opacity-30" disabled={locked} onClick={() => duplicateRow(row.uid)}>Dup</button>
                                <button type="button" className="text-[10px] text-red-300/60 hover:text-red-300 px-1 disabled:opacity-30" disabled={rowLocked} onClick={() => removeRow(row.uid)}>Del</button>
                              </td>
                            </tr>
                          );
                        })}
                      </tbody>
                    </table>
                  </div>
                  {!rows.length && <p className="text-xs text-white/30 py-4 text-center">No rows yet — add one, paste a CSV, or upload a file.</p>}
                  <div className="flex flex-wrap gap-2 mt-3 items-center">
                    <button type="button" className={BTN_GHOST} onClick={addRow} disabled={locked}>+ Row</button>
                    <button type="button" className={BTN_GHOST} onClick={openVariants} disabled={locked || !rows.length}>A/B variants…</button>
                    <div className="flex gap-1 items-center ml-auto">
                      <input className={`${INPUT} w-36`} placeholder="New column (e.g. pair_id)" value={newColumn} onChange={(e) => setNewColumn(e.target.value)} onKeyDown={(e) => e.key === "Enter" && addColumn()} disabled={locked} />
                      <button type="button" className={BTN_GHOST} onClick={addColumn} disabled={locked || !newColumn.trim()}>Add</button>
                    </div>
                  </div>
                </>
              )}

              {variant.open && (
                <div className="mt-4 p-3 rounded-xl border border-[#22d3ee]/20 bg-[#22d3ee]/[0.03] flex flex-col gap-2">
                  <div className="flex justify-between items-center">
                    <span className="text-xs font-semibold">One-variable A/B variants</span>
                    <button type="button" className="text-white/40 hover:text-white text-xs" onClick={() => setVariant((v) => ({ ...v, open: false }))}>✕</button>
                  </div>
                  <p className="text-[11px] text-white/45">Clones the base row once per value; arms differ only in the chosen column and get pair_id / arm / variable_tested tags.</p>
                  <div className="grid grid-cols-1 sm:grid-cols-3 gap-2">
                    <label className="text-[10px] text-white/50 flex flex-col gap-1">Base row
                      <select className={INPUT} value={variant.baseUid} onChange={(e) => setVariant((v) => ({ ...v, baseUid: e.target.value }))}>
                        {rows.map((r, i) => {
                          const idCol = columns.find((c) => sameColumn(c, "id"));
                          return <option key={r.uid} value={r.uid}>{`Row ${i + 1}${idCol && r.cells[idCol] ? ` · ${r.cells[idCol]}` : ""}`}</option>;
                        })}
                      </select>
                    </label>
                    <label className="text-[10px] text-white/50 flex flex-col gap-1">Variable (column)
                      <select className={INPUT} value={variant.column} onChange={(e) => setVariant((v) => ({ ...v, column: e.target.value }))}>
                        {variantColumns.map((c) => <option key={c} value={c}>{slotByKey[c]?.label ? `${slotByKey[c].label} (${c})` : c}</option>)}
                      </select>
                    </label>
                    <label className="text-[10px] text-white/50 flex flex-col gap-1">Pair id
                      <input className={INPUT} value={variant.pairId} onChange={(e) => setVariant((v) => ({ ...v, pairId: e.target.value }))} />
                    </label>
                  </div>
                  <label className="text-[10px] text-white/50 flex flex-col gap-1">Values — one per line (arm A, B, …)
                    <textarea className={`${INPUT} min-h-[90px]`} value={variant.values} onChange={(e) => setVariant((v) => ({ ...v, values: e.target.value }))} />
                  </label>
                  <div className="flex flex-wrap items-center justify-between gap-2">
                    <label className="text-[11px] text-white/60 flex items-center gap-2">
                      <input type="checkbox" checked={variant.replaceBase} onChange={(e) => setVariant((v) => ({ ...v, replaceBase: e.target.checked }))} />
                      Replace the base row (unless it has results)
                    </label>
                    <button type="button" className={BTN_PRIMARY} onClick={addVariants}>Add arms</button>
                  </div>
                  {variant.error && <p className="text-[11px] text-red-300">{variant.error}</p>}
                </div>
              )}
            </Section>

            {/* ── Summary + run controls ── */}
            <Section title="Run">
              <div className="grid grid-cols-2 sm:grid-cols-4 gap-2 mb-3">
                {[
                  ["Rows", summary.total],
                  ["Will run", summary.toRun.length],
                  ["Done (skipped)", summary.done],
                  ["Failed", summary.failed],
                ].map(([label, value]) => (
                  <div key={label} className="rounded-xl bg-white/[0.03] border border-white/[0.06] px-3 py-2">
                    <div className="text-[10px] text-white/40 uppercase tracking-wide">{label}</div>
                    <div className="text-lg font-bold">{value}</div>
                  </div>
                ))}
              </div>
              <p className="text-[11px] text-white/45 mb-2">
                Model <span className="text-white/80">{model?.name || preset.model}</span>
                {preset.settings && ` · ${Object.entries(preset.settings).map(([k, v]) => `${k} ${v}`).join(", ")}`}
                {summary.pending > 0 && ` · ${summary.pending} pending (not generation-ready) skipped`}
                {summary.inFlight > 0 && ` · ${summary.inFlight} in flight`}
              </p>

              {(summary.invalid.length > 0 || pairProblems.length > 0 || mapping.warnings.length > 0 || summary.warnings > 0) && (
                <div className="mb-3 max-h-48 overflow-y-auto custom-scrollbar rounded-lg border border-white/[0.06] bg-[#030303] p-2 text-[11px] flex flex-col gap-1">
                  {summary.invalid.map((i) => (
                    <div key={`e${i}`} className="text-red-300">
                      Row {i + 1}{mapping.runs[i].id ? ` (${mapping.runs[i].id})` : ""}: {mapping.runs[i].errors.join("; ")} — skipped
                    </div>
                  ))}
                  {pairProblems.map((p) => (
                    <div key={`p${p.pairId}`} className="text-amber-200">Pair {p.pairId} {p.reason}{p.fields.length ? `: ${p.fields.join(", ")}` : ""}</div>
                  ))}
                  {mapping.warnings.map((w) => <div key={w} className="text-amber-200/80">{w}</div>)}
                  {mapping.runs.map((run, i) => run.warnings.length > 0 && !run.errors.length && (
                    <div key={`w${i}`} className="text-white/45">Row {i + 1}: {run.warnings.join("; ")}</div>
                  ))}
                </div>
              )}

              {takesCast(preset) && castMembers.length > 0 && (
                <div className="flex flex-col gap-1.5">
                  <div className="flex flex-wrap items-center gap-1.5" onMouseEnter={() => refreshCast()}>
                    <span className="text-[11px] text-white/50 mr-1">Cast in every row</span>
                    {castMembers.filter((m) => m.kind === "character" || m.refs.length).map((m) => {
                      const on = castPick.includes(m.name);
                      return (
                        <button
                          key={m.id}
                          type="button"
                          disabled={locked}
                          onClick={() => setCastPick((prev) => (on ? prev.filter((n) => n !== m.name) : [...prev, m.name]))}
                          className={`h-6 px-2 rounded-full border text-[10px] font-semibold ${on ? "border-[#22d3ee]/40 bg-[#22d3ee]/10 text-[#22d3ee]" : "border-white/10 text-white/50 hover:text-white"}`}
                          title={`${m.refs.length} picture${m.refs.length === 1 ? "" : "s"}${m.voice ? " and a voice" : ""}`}
                        >
                          @{m.name}{m.voice ? " · voice" : ""}
                        </button>
                      );
                    })}
                  </div>
                  {voiceRegisters(castMembers).length > 0 && (
                    <label className="text-[11px] text-white/50 flex items-center gap-2">
                      Voice bed
                      <select className="bg-[#030303] border border-white/10 rounded-lg px-2 py-1 text-xs" value={castRegister} disabled={locked} onChange={(e) => setCastRegister(e.target.value)}>
                        <option value="">Default</option>
                        {voiceRegisters(castMembers).map((r) => <option key={r} value={r}>{r}</option>)}
                      </select>
                    </label>
                  )}
                  <p className="text-[10px] text-white/35">Rows with a <code>cast</code> column (names, | between) use their own; a <code>voice_register</code> column picks a row's voice bed. Faces go after the preset's images, voices as @Video after its videos; each of a voiced character's lines asks for that voice.</p>
                  {castPreview?.plan?.warnings?.map((w) => <p key={w} className="text-[10px] text-amber-300/80">Row {castPreview.row}: {w}</p>)}
                </div>
              )}

              <div className="flex flex-wrap items-center gap-2">
                <label className="text-[11px] text-white/50 flex items-center gap-2 mr-1">
                  Parallel
                  <select className="bg-[#030303] border border-white/10 rounded-lg px-2 py-1 text-xs" value={concurrency} onChange={(e) => changeConcurrency(e.target.value)}>
                    {Array.from({ length: MAX_CONCURRENCY }, (_, i) => i + 1).map((n) => <option key={n} value={n}>{n}</option>)}
                  </select>
                </label>
                <button type="button" className={BTN_PRIMARY} disabled={!summary.toRun.length || live.paused} onClick={() => requestRun(summary.toRun)}>
                  {locked ? `Queue ${summary.toRun.length} more` : `Start ${summary.toRun.length} run${summary.toRun.length === 1 ? "" : "s"}`}
                </button>
                {live.paused ? (
                  <button type="button" className={BTN_GHOST} onClick={() => runtime.queue?.resume()}>Resume</button>
                ) : (
                  <button type="button" className={BTN_GHOST} disabled={!live.queued} onClick={() => runtime.queue?.pause()}>Pause</button>
                )}
                <button type="button" className={BTN_DANGER} disabled={!live.queued} onClick={() => runtime.queue?.cancel()}>Cancel remaining</button>
                <button type="button" className={BTN_GHOST} disabled={!summary.retryable.length} onClick={() => requestRun(summary.retryable, true)}>
                  Retry failed{summary.retryable.length ? ` (${summary.retryable.length})` : ""}
                </button>
              </div>
              {(live.running > 0 || live.queued > 0) && (
                <p className="text-[11px] text-[#22d3ee]/80 mt-2">
                  {live.running} running · {live.queued} queued{live.paused ? " · paused (running rows will finish)" : ""}
                </p>
              )}
            </Section>

            {/* ── QC gate ── */}
            <Section
              title="QC gate"
              right={
                <span className="text-[10px] text-white/35">
                  {qcInfo?.error ? qcInfo.error : qcInfo ? (qcInfo.review ? `lint + vision review (${qcInfo.effort} effort)` : "lint only: no ANTHROPIC_API_KEY on the server") : "…"}
                </span>
              }
            >
              <p className="text-[11px] text-white/45 mb-2">
                Measures each finished video (frame 0, frozen screen, dead tail, audio, loudness, loop seam) and checks the brand's hard rules from sampled frames, then decides promote / hold / regen. Only promote rows should go on to finishing or publish.
                {qcInfo && !qcInfo.review && !qcInfo.error && " Without the vision review nothing is promoted: compliance stays unverified."}
              </p>
              <div className="flex flex-wrap items-center gap-2">
                <label className="text-[11px] text-white/50 flex items-center gap-2">
                  Brand
                  <select className="bg-[#030303] border border-white/10 rounded-lg px-2 py-1 text-xs" value={qcBrand} onChange={(e) => setQcBrand(e.target.value)}>
                    <option value="">No brand (universal rules)</option>
                    {(qcInfo?.brands || []).map((b) => <option key={b.id} value={b.id}>{b.name}</option>)}
                  </select>
                </label>
                <label className="text-[11px] text-white/50 flex items-center gap-2">
                  Parallel
                  <select className="bg-[#030303] border border-white/10 rounded-lg px-2 py-1 text-xs" value={qcConcurrency} onChange={(e) => changeQcConcurrency(e.target.value)}>
                    {Array.from({ length: QC_CONCURRENCY_MAX }, (_, i) => i + 1).map((n) => <option key={n} value={n}>{n}</option>)}
                  </select>
                </label>
                <button type="button" className={BTN_PRIMARY} disabled={!qcSummary.eligible.length || Boolean(qcInfo?.error)} onClick={() => runQcFor(qcSummary.eligible)}>
                  QC all done rows{qcSummary.eligible.length ? ` (${qcSummary.eligible.length})` : ""}
                </button>
                <button type="button" className={BTN_GHOST} disabled={!qcSummary.running} onClick={() => runtime.qcRunner?.cancel()}>Cancel QC</button>
              </div>
              <div className="flex flex-wrap gap-3 mt-2 text-[11px] text-white/50">
                <span><span className="text-emerald-300 font-semibold">{qcSummary.promote}</span> promote</span>
                <span><span className="text-amber-300 font-semibold">{qcSummary.hold}</span> hold</span>
                <span><span className="text-red-300 font-semibold">{qcSummary.regen}</span> regen</span>
                {qcSummary.running > 0 && <span className="text-[#22d3ee]">{qcSummary.running} checking</span>}
                {qcSummary.failed > 0 && <span className="text-red-300/80">{qcSummary.failed} QC error(s)</span>}
                <span className="text-white/30">{qcSummary.videos} finished video(s)</span>
              </div>
              {qcPairProblems.map((p) => (
                <p key={p.pairId} className="text-[11px] text-amber-200 mt-1">Pair {p.pairId}: {p.count} arms promoted. Without virality scores the gate can't pick the winner; score the arms before placing both.</p>
              ))}
              <p className="text-[10px] text-white/30 mt-2">
                Optional row columns: loop (true for clips meant to loop), transcript, disclosure (the AI-disclosure plan), allow_silent. Virality columns stay empty: Higgsfield's Virality Predictor isn't available in-app. Text safe-zone OCR checks are not run.
              </p>
            </Section>

            {/* ── Results ── */}
            <Section
              title="Results"
              right={
                <div className="flex gap-1">
                  {["all", "done", "failed", "running"].map((f) => (
                    <button key={f} type="button" onClick={() => setResultFilter(f)} className={`px-2 py-1 rounded text-[10px] font-semibold uppercase ${resultFilter === f ? "text-[#22d3ee] bg-[#22d3ee]/10" : "text-white/40 hover:text-white"}`}>{f}</button>
                  ))}
                </div>
              }
            >
              {resultRows.length ? (
                <div className="grid grid-cols-2 sm:grid-cols-3 xl:grid-cols-4 gap-3">
                  {resultRows.map(({ row, i, result }) => {
                    const run = mapping.runs[i];
                    return (
                      <div key={row.uid} className="rounded-xl overflow-hidden border border-white/10 bg-[#030303] flex flex-col min-w-0">
                        {result.status === "done" ? (
                          <ResultMedia url={result.url} kind={mediaKind(result.url, preset.category)} />
                        ) : (
                          <div className="w-full aspect-square flex items-center justify-center bg-white/[0.02] p-3">
                            {result.status === "failed" ? (
                              <p className="text-[10px] text-red-300/90 line-clamp-6 break-words">{result.error}</p>
                            ) : (
                              <StatusBadge status={result.status} />
                            )}
                          </div>
                        )}
                        <div className="p-2 flex flex-col gap-1">
                          <div className="flex items-center justify-between gap-1">
                            <span className="text-[11px] font-semibold truncate">{run?.id || `Row ${i + 1}`}</span>
                            <StatusBadge status={result.status} />
                          </div>
                          {result.requestId && <span className="text-[9px] text-white/30 truncate" title={result.requestId}>req {result.requestId}</span>}
                          <div className="flex gap-2">
                            {result.url && <a href={result.url} target="_blank" rel="noreferrer" className="text-[10px] text-[#22d3ee] hover:underline">Open</a>}
                            {run?.params?.prompt && (
                              <button type="button" className="text-[10px] text-white/45 hover:text-white" onClick={() => navigator.clipboard?.writeText(run.params.prompt)}>Copy prompt</button>
                            )}
                            {!["running", "queued"].includes(result.status) && (
                              <button type="button" className="text-[10px] text-white/30 hover:text-white ml-auto" title="Clear this row's status so it can run again" onClick={() => resetResult(row.uid)}>Reset</button>
                            )}
                          </div>
                          {isVideoResult(result) && (() => {
                            const entry = qc[row.uid];
                            const stale = isStaleQc(entry, result.url);
                            const busy = entry && !stale && (entry.status === "queued" || entry.status === "running");
                            const done = entry && !stale && entry.status === "done";
                            const decision = done ? entry.decision || entry.columns?.decision : null;
                            return (
                              <div className="mt-1 pt-1.5 border-t border-white/[0.06] flex flex-col gap-1">
                                <div className="flex items-center gap-1.5 flex-wrap">
                                  {entry ? <QcBadge entry={entry} stale={stale} /> : <span className="text-[10px] text-white/30">Not QC'd</span>}
                                  <button type="button" className="text-[10px] text-[#22d3ee] hover:underline disabled:opacity-40 ml-auto" disabled={busy || Boolean(qcInfo?.error)} onClick={() => runQcFor([row.uid])}>
                                    {done ? "Re-run QC" : "Run QC"}
                                  </button>
                                </div>
                                {entry?.status === "failed" && !stale && <p className="text-[10px] text-red-300/80 break-words">{entry.error}</p>}
                                {done && entry.columns?.next_variable && <p className="text-[10px] text-white/55 line-clamp-2" title={entry.columns.next_variable}>Next: {entry.columns.next_variable}</p>}
                                {done && (
                                  <div className="flex gap-2">
                                    <button type="button" className="text-[10px] text-white/45 hover:text-white" onClick={() => setQcOpen((o) => ({ ...o, [row.uid]: !o[row.uid] }))}>
                                      {qcOpen[row.uid] ? "Hide details" : "Details"}
                                    </button>
                                    {(decision === "regen" || decision === "hold") && (
                                      <button type="button" className="text-[10px] text-amber-200/80 hover:text-amber-200 ml-auto disabled:opacity-40" disabled={locked} title="Notes the suggested change in qc_retry_note and clears the run so this row runs again on the next Start" onClick={() => retryWithChange(row.uid)}>
                                        Retry with change
                                      </button>
                                    )}
                                  </div>
                                )}
                                {done && qcOpen[row.uid] && <QcDetails entry={entry} />}
                              </div>
                            );
                          })()}
                        </div>
                      </div>
                    );
                  })}
                </div>
              ) : (
                <p className="text-xs text-white/30 py-6 text-center">Results appear here as rows finish.</p>
              )}
            </Section>
          </div>
        </div>
      </div>

      {confirmRun && (
        <div className="fixed inset-0 z-50 bg-black/70 backdrop-blur-sm flex items-center justify-center p-4" onClick={() => setConfirmRun(null)}>
          <div className="w-full max-w-md bg-[#0a0a0b] border border-white/10 rounded-2xl p-5 shadow-2xl" onClick={(e) => e.stopPropagation()}>
            <h3 className="text-base font-bold mb-2">Submit {confirmRun.uids.length} paid runs?</h3>
            <p className="text-xs text-white/60 leading-relaxed mb-4">
              {confirmRun.retry ? "Retrying" : "Running"} <span className="text-white">{preset.name}</span> on <span className="text-white">{model?.name || preset.model}</span> {confirmRun.uids.length} times, {concurrency} at a time. Each run is billed by the gateway; cancelling stops only the runs that haven't started.
            </p>
            <div className="flex justify-end gap-2">
              <button type="button" className={BTN_GHOST} onClick={() => setConfirmRun(null)}>Cancel</button>
              <button type="button" className={BTN_PRIMARY} onClick={() => submit(confirmRun.uids)}>Submit {confirmRun.uids.length} runs</button>
            </div>
          </div>
        </div>
      )}
    </div>
  );
}

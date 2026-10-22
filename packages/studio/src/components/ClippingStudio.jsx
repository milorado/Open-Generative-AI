"use client";

import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { uploadFile } from "../muapi.js";
import {
  ASPECTS,
  CAPTION_STYLES,
  DEFAULT_OPTIONS,
  LANGUAGES,
  LIMITS,
  MAX_UPLOAD_BYTES,
  cancelClippingJob,
  checkClipping,
  clipFileName,
  downloadText,
  downloadUrl,
  formatBytes,
  formatClock,
  formatUsd,
  getClippingJob,
  isTerminal,
  jobRequest,
  planClipping,
  pollClippingJob,
  startClipping,
} from "../clipping/client.js";

// Clipping Studio: a long video in, vertical shorts out. The server
// (/api/clipping, lib/clipping) transcribes with word timestamps, has Claude
// pick hook-first highlights and place the crop, then renders each clip with
// ffmpeg (9:16 / 1:1 / 4:5 at 1080 wide, -14 LUFS, burned captions) and
// uploads it to fal storage. Flow here: source -> options -> plan (cost) ->
// confirm -> progress per stage -> results.

const PERSIST_KEY = "clipping_studio_v2";
const NOTIFIED_KEY = "clipping_studio_notified";
const LENGTH_PRESETS = [
  [15, 30],
  [15, 60],
  [30, 60],
  [45, 90],
];
const ASPECT_LABELS = { "9:16": "9:16 Shorts", "1:1": "1:1 Square", "4:5": "4:5 Portrait" };
const ASPECT_CLASS = { "9:16": "aspect-[9/16]", "1:1": "aspect-square", "4:5": "aspect-[4/5]" };
const GRID_CLASS = {
  "9:16": "grid-cols-2 sm:grid-cols-3 2xl:grid-cols-4",
  "1:1": "grid-cols-1 min-[420px]:grid-cols-2 xl:grid-cols-3",
  "4:5": "grid-cols-1 min-[420px]:grid-cols-2 xl:grid-cols-3",
};

// ── Small helpers ────────────────────────────────────────────────────────────

function readStorage(key, fallback) {
  try {
    const raw = localStorage.getItem(key);
    return raw ? JSON.parse(raw) : fallback;
  } catch {
    return fallback;
  }
}

function writeStorage(key, value) {
  try {
    localStorage.setItem(key, JSON.stringify(value));
  } catch {
    // Private mode / quota: the studio still works without it.
  }
}

function requestKey(videoUrl, opts) {
  try {
    return JSON.stringify(jobRequest(videoUrl, opts));
  } catch {
    return "";
  }
}

function sourceLabel(job) {
  try {
    const url = new URL(job?.input?.video_url);
    const name = decodeURIComponent(url.pathname.split("/").pop() || "");
    return name || url.hostname;
  } catch {
    return "Video";
  }
}

function formatWhen(iso) {
  try {
    return new Date(iso).toLocaleString([], { month: "short", day: "numeric", hour: "2-digit", minute: "2-digit" });
  } catch {
    return "";
  }
}

// ── Icons ────────────────────────────────────────────────────────────────────

const Icon = ({ children, size = 14, strokeWidth = 2 }) => (
  <svg width={size} height={size} viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth={strokeWidth} strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
    {children}
  </svg>
);
const ScissorsIcon = () => (
  <Icon size={18}>
    <circle cx="6" cy="6" r="3" />
    <circle cx="6" cy="18" r="3" />
    <line x1="9.8" y1="8.2" x2="21" y2="19.4" />
    <line x1="9.8" y1="15.8" x2="21" y2="4.6" />
  </Icon>
);
const UploadIcon = () => (
  <Icon size={18}>
    <path d="M21 15v4a2 2 0 01-2 2H5a2 2 0 01-2-2v-4" />
    <polyline points="17 8 12 3 7 8" />
    <line x1="12" y1="3" x2="12" y2="15" />
  </Icon>
);
const DownloadIcon = () => (
  <Icon size={13}>
    <path d="M21 15v4a2 2 0 01-2 2H5a2 2 0 01-2-2v-4" />
    <polyline points="7 10 12 15 17 10" />
    <line x1="12" y1="15" x2="12" y2="3" />
  </Icon>
);
const CloseIcon = () => (
  <Icon size={12} strokeWidth={2.5}>
    <line x1="18" y1="6" x2="6" y2="18" />
    <line x1="6" y1="6" x2="18" y2="18" />
  </Icon>
);
const CheckIcon = () => (
  <Icon size={12} strokeWidth={3}>
    <polyline points="20 6 9 17 4 12" />
  </Icon>
);
const CopyIcon = () => (
  <Icon size={13}>
    <rect x="9" y="9" width="13" height="13" rx="2" />
    <path d="M5 15H4a2 2 0 01-2-2V4a2 2 0 012-2h9a2 2 0 012 2v1" />
  </Icon>
);
const RetryIcon = () => (
  <Icon size={13}>
    <polyline points="1 4 1 10 7 10" />
    <path d="M3.51 15a9 9 0 102.13-9.36L1 10" />
  </Icon>
);

// ── Pieces ───────────────────────────────────────────────────────────────────

function SectionTitle({ children, hint }) {
  return (
    <div className="flex items-baseline justify-between gap-2 mb-2">
      <h3 className="text-[10px] font-bold uppercase tracking-[0.15em] text-white/40">{children}</h3>
      {hint && <span className="text-[10px] text-white/30">{hint}</span>}
    </div>
  );
}

function Segmented({ value, options, onChange, disabled }) {
  return (
    <div className="flex gap-1 p-1 rounded-xl bg-white/[0.04] border border-white/10">
      {options.map((o) => (
        <button
          key={o.value}
          type="button"
          disabled={disabled}
          onClick={() => onChange(o.value)}
          className={`flex-1 min-w-0 px-2 py-1.5 rounded-lg text-[11px] font-semibold transition-colors truncate disabled:opacity-50 ${
            value === o.value ? "bg-[#22d3ee] text-black" : "text-white/60 hover:text-white hover:bg-white/5"
          }`}
        >
          {o.label}
        </button>
      ))}
    </div>
  );
}

function Stepper({ value, min, max, onChange, disabled, suffix }) {
  const set = (v) => onChange(Math.min(max, Math.max(min, v)));
  return (
    <div className="flex items-center rounded-xl bg-white/[0.04] border border-white/10 overflow-hidden">
      <button type="button" disabled={disabled || value <= min} onClick={() => set(value - 1)} className="w-9 h-9 text-white/70 hover:bg-white/5 disabled:opacity-30" aria-label="Fewer">
        −
      </button>
      <span className="flex-1 text-center text-[13px] font-semibold tabular-nums">
        {value}
        {suffix && <span className="text-white/40 font-normal"> {suffix}</span>}
      </span>
      <button type="button" disabled={disabled || value >= max} onClick={() => set(value + 1)} className="w-9 h-9 text-white/70 hover:bg-white/5 disabled:opacity-30" aria-label="More">
        +
      </button>
    </div>
  );
}

function SecondsInput({ label, value, onChange, disabled }) {
  return (
    <label className="flex-1 min-w-0 flex items-center gap-2 rounded-xl bg-white/[0.04] border border-white/10 px-3 h-9 focus-within:border-[#22d3ee]/60">
      <span className="text-[10px] font-bold uppercase tracking-wider text-white/35">{label}</span>
      <input
        type="number"
        inputMode="numeric"
        min={LIMITS.minSeconds}
        max={LIMITS.maxSeconds}
        value={value}
        disabled={disabled}
        onChange={(e) => onChange(e.target.value === "" ? "" : Number(e.target.value))}
        className="flex-1 min-w-0 bg-transparent text-[13px] font-semibold text-white tabular-nums focus:outline-none [appearance:textfield]"
      />
      <span className="text-[11px] text-white/35">s</span>
    </label>
  );
}

function Toggle({ checked, onChange, disabled, label }) {
  return (
    <button
      type="button"
      role="switch"
      aria-checked={checked}
      aria-label={label}
      disabled={disabled}
      onClick={() => onChange(!checked)}
      className={`relative w-10 h-6 rounded-full transition-colors shrink-0 disabled:opacity-50 ${checked ? "bg-[#22d3ee]" : "bg-white/15"}`}
    >
      <span className={`absolute top-1 w-4 h-4 rounded-full bg-white transition-all ${checked ? "left-5" : "left-1"}`} />
    </button>
  );
}

function Spinner({ size = 12 }) {
  return <span className="inline-block rounded-full border-2 border-[#22d3ee]/30 border-t-[#22d3ee] animate-spin" style={{ width: size, height: size }} />;
}

function StageList({ stages }) {
  return (
    <ol className="space-y-2">
      {stages.map((s) => {
        const tone = {
          pending: "border-white/15 text-white/30",
          active: "border-[#22d3ee] text-[#22d3ee]",
          done: "border-[#22d3ee] bg-[#22d3ee] text-black",
          skipped: "border-white/20 text-white/40",
          failed: "border-red-400 bg-red-400/20 text-red-300",
          canceled: "border-white/30 text-white/50",
        }[s.state] || "border-white/15 text-white/30";
        return (
          <li key={s.id} className="flex items-start gap-3 min-w-0">
            <span className={`mt-0.5 w-5 h-5 shrink-0 rounded-full border-2 flex items-center justify-center ${tone}`}>
              {s.state === "active" ? <Spinner size={10} /> : s.state === "done" ? <CheckIcon /> : s.state === "failed" ? <CloseIcon /> : s.state === "skipped" ? "–" : null}
            </span>
            <div className="min-w-0">
              <p className={`text-[12px] font-semibold ${s.state === "pending" ? "text-white/40" : "text-white/90"}`}>{s.label}</p>
              {s.detail && <p className="text-[11px] text-white/45 break-words">{s.detail}</p>}
            </div>
          </li>
        );
      })}
    </ol>
  );
}

function ClipCard({ clip, aspect }) {
  const [copied, setCopied] = useState(false);
  const copy = async () => {
    try {
      await navigator.clipboard.writeText(clip.transcript || "");
      setCopied(true);
      setTimeout(() => setCopied(false), 1500);
    } catch {
      setCopied(false);
    }
  };
  return (
    <article className="min-w-0 rounded-2xl border border-white/10 bg-[#0a0a0b] overflow-hidden flex flex-col">
      <div className={`relative w-full ${ASPECT_CLASS[aspect] || ASPECT_CLASS["9:16"]} bg-black`}>
        <video src={clip.url} controls playsInline preload="metadata" className="absolute inset-0 w-full h-full object-contain bg-black" />
        <span className="absolute top-2 left-2 px-1.5 py-0.5 rounded-md bg-black/70 text-[10px] font-bold text-[#22d3ee] pointer-events-none">#{clip.rank}</span>
      </div>
      <div className="p-3 flex flex-col gap-1.5 flex-1 min-w-0">
        <h4 className="text-[13px] font-bold leading-snug break-words">{clip.title}</h4>
        <p className="text-[10px] text-white/40 tabular-nums">
          {formatClock(clip.start)}–{formatClock(clip.end)} · {Math.round(clip.duration)} s · score {clip.score}
          {clip.captions === "srt-only" && <span className="text-amber-300/80"> · captions: .srt only</span>}
        </p>
        {clip.hook && <p className="text-[11px] text-white/70 italic break-words">“{clip.hook}”</p>}
        {clip.reason && <p className="text-[11px] text-white/45 break-words line-clamp-3">{clip.reason}</p>}
        <div className="mt-auto pt-2 flex flex-wrap gap-1.5">
          <button type="button" onClick={() => downloadUrl(clip.url, clipFileName(clip, "mp4"))} className="flex items-center gap-1 px-2 py-1.5 rounded-lg bg-[#22d3ee] text-black text-[11px] font-bold hover:bg-[#67e8f9]">
            <DownloadIcon /> MP4
          </button>
          <button type="button" onClick={() => downloadText(clip.srt || "", clipFileName(clip, "srt"))} disabled={!clip.srt} className="flex items-center gap-1 px-2 py-1.5 rounded-lg bg-white/5 text-white/80 text-[11px] font-semibold hover:bg-white/10 disabled:opacity-40">
            <DownloadIcon /> SRT
          </button>
          <button type="button" onClick={copy} className="flex items-center gap-1 px-2 py-1.5 rounded-lg bg-white/5 text-white/80 text-[11px] font-semibold hover:bg-white/10" title="Copy the clip transcript">
            {copied ? <CheckIcon /> : <CopyIcon />} {copied ? "Copied" : "Text"}
          </button>
        </div>
      </div>
    </article>
  );
}

function PlanCard({ plan, busy, onConfirm, onDismiss }) {
  return (
    <div className="rounded-2xl border border-[#22d3ee]/30 bg-[#22d3ee]/[0.04] p-4 space-y-3">
      <div className="flex items-baseline justify-between gap-2">
        <h3 className="text-[13px] font-bold">Estimated cost</h3>
        <span className="text-[20px] font-bold text-[#22d3ee] tabular-nums">{formatUsd(plan.cost.usd)}</span>
      </div>
      <p className="text-[11px] text-white/50">
        Source {formatClock(plan.source.duration)}
        {plan.source.width ? ` · ${plan.source.width}×${plan.source.height}` : ""}
        {plan.source.bytes ? ` · ${formatBytes(plan.source.bytes)}` : ""}
      </p>
      <ul className="space-y-1.5">
        {plan.cost.items.map((item) => (
          <li key={item.id} className="flex items-start justify-between gap-3 text-[11px]">
            <span className="min-w-0">
              <span className="text-white/80">{item.label}</span>
              <span className="block text-white/35 break-words">{item.basis}</span>
            </span>
            <span className="tabular-nums text-white/80 shrink-0">{formatUsd(item.usd)}</span>
          </li>
        ))}
      </ul>
      <p className="text-[10px] text-white/35 leading-relaxed">{plan.cost.note}</p>
      {plan.warnings?.length > 0 && (
        <ul className="space-y-1">
          {plan.warnings.map((w) => (
            <li key={w} className="text-[11px] text-amber-300/90 leading-snug">
              {w}
            </li>
          ))}
        </ul>
      )}
      <div className="flex gap-2">
        <button type="button" disabled={busy} onClick={onConfirm} className="flex-1 h-10 rounded-xl bg-[#22d3ee] text-black text-[13px] font-bold hover:bg-[#67e8f9] disabled:opacity-50 flex items-center justify-center gap-2">
          {busy ? <Spinner /> : null} Confirm &amp; clip · {formatUsd(plan.cost.usd)}
        </button>
        <button type="button" disabled={busy} onClick={onDismiss} className="px-3 h-10 rounded-xl bg-white/5 text-white/70 text-[12px] font-semibold hover:bg-white/10 disabled:opacity-50">
          Change
        </button>
      </div>
    </div>
  );
}

// ── Studio ───────────────────────────────────────────────────────────────────

export default function ClippingStudio({ apiKey, droppedFiles, onFilesHandled, onGenerationComplete, onGenerationError }) {
  const [service, setService] = useState(null); // { available, missing, reason? }
  const [recent, setRecent] = useState([]);
  const [videoUrl, setVideoUrl] = useState("");
  const [sourceName, setSourceName] = useState("");
  const [urlDraft, setUrlDraft] = useState("");
  const [upload, setUpload] = useState(null); // { name, progress }
  const [opts, setOpts] = useState(DEFAULT_OPTIONS);
  const [plan, setPlan] = useState(null);
  const [planFor, setPlanFor] = useState("");
  const [busy, setBusy] = useState(null); // 'plan' | 'start' | 'cancel'
  const [error, setError] = useState("");
  const [job, setJob] = useState(null);
  const [loaded, setLoaded] = useState(false);
  const [dragOver, setDragOver] = useState(false);
  const fileInputRef = useRef(null);
  const rootRef = useRef(null);
  const callbacks = useRef({ onGenerationComplete, onGenerationError });
  callbacks.current = { onGenerationComplete, onGenerationError };
  const seenStatus = useRef({});

  const locked = Boolean(upload) || busy === "start";
  const currentKey = useMemo(() => requestKey(videoUrl, opts), [videoUrl, opts]);
  const planValid = plan && planFor === currentKey;
  const jobActive = job && !isTerminal(job);

  // ── Load / persist ──
  useEffect(() => {
    const saved = readStorage(PERSIST_KEY, {});
    if (typeof saved.videoUrl === "string") setVideoUrl(saved.videoUrl);
    if (typeof saved.sourceName === "string") setSourceName(saved.sourceName);
    if (saved.opts && typeof saved.opts === "object") setOpts({ ...DEFAULT_OPTIONS, ...saved.opts });
    if (typeof saved.jobId === "string") {
      getClippingJob(saved.jobId)
        .then((j) => {
          seenStatus.current[j.id] = j.status; // don't re-announce a job that finished before the reload
          setJob(j);
        })
        .catch(() => {});
    }
    setLoaded(true);
    checkClipping().then((data) => {
      setService({ available: data.available, missing: data.missing || [], reason: data.reason });
      setRecent(Array.isArray(data.jobs) ? data.jobs : []);
    });
  }, []);

  useEffect(() => {
    if (!loaded) return;
    const t = setTimeout(() => writeStorage(PERSIST_KEY, { videoUrl, sourceName, opts, jobId: job?.id || null }), 300);
    return () => clearTimeout(t);
  }, [loaded, videoUrl, sourceName, opts, job?.id]);

  // ── Poll the active job ──
  const jobId = job?.id;
  useEffect(() => {
    if (!jobId || !jobActive) return undefined;
    const controller = new AbortController();
    pollClippingJob(jobId, { signal: controller.signal, onUpdate: (j) => setJob(j) }).catch((err) => {
      if (err?.name !== "AbortError") setError(err.message);
    });
    return () => controller.abort();
  }, [jobId, jobActive]);

  const refreshRecent = useCallback(() => {
    checkClipping().then((data) => {
      setService({ available: data.available, missing: data.missing || [], reason: data.reason });
      if (Array.isArray(data.jobs)) setRecent(data.jobs);
    });
  }, []);

  // ── Announce a job once, when it is seen finishing in this session ──
  // (seenStatus is primed for jobs restored after a reload or opened from the
  // list, so those are not announced again.)
  useEffect(() => {
    if (!job) return;
    const prev = seenStatus.current[job.id];
    seenStatus.current[job.id] = job.status;
    if (!isTerminal(job) || prev === undefined || isTerminal({ status: prev })) return;
    refreshRecent();
    if (job.status === "done") {
      const notified = new Set(readStorage(NOTIFIED_KEY, []));
      if (notified.has(job.id)) return;
      for (const clip of job.result?.clips || []) {
        callbacks.current.onGenerationComplete?.({ url: clip.url, model: "clipping", prompt: clip.title, type: "video" });
      }
      notified.add(job.id);
      writeStorage(NOTIFIED_KEY, [...notified].slice(-100));
    } else if (job.status === "failed") {
      callbacks.current.onGenerationError?.(`Clipping failed: ${job.error || "unknown error"}`.slice(0, 160));
    }
  }, [job, refreshRecent]);

  // ── Source ──
  const startUpload = useCallback(
    async (file) => {
      if (!file) return;
      if (!file.type.startsWith("video/")) {
        setError("That file is not a video.");
        return;
      }
      if (file.size > MAX_UPLOAD_BYTES) {
        setError(`The video is larger than ${formatBytes(MAX_UPLOAD_BYTES)}.`);
        return;
      }
      setError("");
      setPlan(null);
      setUpload({ name: file.name, progress: 0 });
      try {
        const url = await uploadFile(apiKey, file, (pct) => setUpload({ name: file.name, progress: pct }));
        setVideoUrl(url);
        setSourceName(file.name);
      } catch (err) {
        setError(`Upload failed: ${err.message}`);
      } finally {
        setUpload(null);
        if (fileInputRef.current) fileInputRef.current.value = "";
      }
    },
    [apiKey],
  );

  // The shell hands drops to every mounted studio; only take them while this one is on screen.
  useEffect(() => {
    if (!droppedFiles?.length) return;
    const visible = rootRef.current && rootRef.current.getClientRects().length > 0;
    if (!visible) return;
    const file = droppedFiles.find((f) => f.type?.startsWith("video/"));
    if (file && !upload && !jobActive) startUpload(file);
    onFilesHandled?.();
  }, [droppedFiles]); // eslint-disable-line react-hooks/exhaustive-deps

  const setOpt = (key, value) => setOpts((o) => ({ ...o, [key]: value }));

  const commitUrl = (value = urlDraft) => {
    const text = value.trim();
    if (!text) return;
    if (!/^https?:\/\/\S+$/i.test(text)) {
      setError("Paste a full http(s) link to a video file.");
      return;
    }
    setError("");
    setVideoUrl(text);
    setSourceName("");
    setPlan(null);
    setUrlDraft("");
  };

  // ── Actions ──
  const estimate = async () => {
    setError("");
    setBusy("plan");
    try {
      const p = await planClipping(videoUrl, opts);
      setPlan(p);
      setPlanFor(currentKey);
    } catch (err) {
      setPlan(null);
      setError(err.message);
    } finally {
      setBusy(null);
    }
  };

  const start = async (input = null, maxUsd = plan?.cost?.usd) => {
    setError("");
    setBusy("start");
    try {
      const data = input ? await startClipping(input.video_url, input.options, { maxUsd }) : await startClipping(videoUrl, opts, { maxUsd });
      seenStatus.current[data.job.id] = data.job.status;
      setJob(data.job);
      setPlan(null);
      refreshRecent();
    } catch (err) {
      if (err.status === 409 && err.data?.plan) {
        setPlan(err.data.plan);
        setPlanFor(currentKey);
      }
      setError(err.message);
    } finally {
      setBusy(null);
    }
  };

  const cancel = async () => {
    if (!job) return;
    setBusy("cancel");
    try {
      setJob(await cancelClippingJob(job.id));
    } catch (err) {
      setError(err.message);
    } finally {
      setBusy(null);
    }
  };

  const retry = (j) => {
    setVideoUrl(j.input.video_url);
    setOpts({ ...DEFAULT_OPTIONS, ...j.input.options });
    start(j.input, j.plan?.cost?.usd);
  };

  const openJob = (j) => {
    seenStatus.current[j.id] = j.status;
    setJob(j);
    setError("");
  };

  const clearSource = () => {
    setVideoUrl("");
    setSourceName("");
    setPlan(null);
  };

  // ── Derived ──
  const missing = service?.missing || [];
  const unavailable = service && !service.available;
  const minS = Number(opts.min_seconds);
  const maxS = Number(opts.max_seconds);
  const lengthError =
    !Number.isFinite(minS) || !Number.isFinite(maxS) || opts.min_seconds === "" || opts.max_seconds === ""
      ? "Enter both lengths"
      : minS < LIMITS.minSeconds || maxS > LIMITS.maxSeconds
        ? `Lengths must be ${LIMITS.minSeconds}–${LIMITS.maxSeconds} s`
        : maxS - minS < LIMITS.minSpread
          ? `Max must be at least ${LIMITS.minSpread} s above min`
          : "";
  const canEstimate = Boolean(videoUrl) && !upload && !lengthError && !busy && !unavailable && !jobActive;
  const clips = job?.result?.clips || [];
  const jobAspect = job?.input?.options?.aspect || opts.aspect;

  // ── Render ──
  return (
    <div ref={rootRef} className="w-full h-full bg-[#030303] text-white overflow-y-auto lg:overflow-hidden flex flex-col lg:flex-row">
      {/* ── Setup ── */}
      <aside className="w-full lg:w-[380px] xl:w-[400px] shrink-0 lg:h-full lg:overflow-y-auto border-b lg:border-b-0 lg:border-r border-white/[0.06] bg-[#0a0a0b]">
        <div className="px-4 pt-4 pb-6 space-y-5">
          <header className="flex items-center gap-3">
            <span className="w-9 h-9 rounded-xl bg-[#22d3ee]/10 text-[#22d3ee] flex items-center justify-center shrink-0">
              <ScissorsIcon />
            </span>
            <div className="min-w-0">
              <h2 className="text-[15px] font-bold tracking-tight">Clipping</h2>
              <p className="text-[11px] text-white/45">Long video in, captioned vertical shorts out.</p>
            </div>
          </header>

          {unavailable && (
            <div className="rounded-xl border border-amber-400/30 bg-amber-400/[0.06] px-3 py-2.5 text-[11px] text-amber-200/90 leading-relaxed">
              {missing.length
                ? `Clipping needs ${missing.join(" and ")} on the server. Add ${missing.length > 1 ? "them" : "it"} to the environment and restart.`
                : service.reason || "The clipping service is not available."}
            </div>
          )}

          {/* Source */}
          <section>
            <SectionTitle hint="mp4 / mov / webm · up to 2 h">Source video</SectionTitle>
            {videoUrl && !upload ? (
              <div className="rounded-xl border border-white/10 bg-white/[0.02] p-2 space-y-2">
                <video src={videoUrl} controls playsInline preload="metadata" className="w-full max-h-48 rounded-lg bg-black object-contain" />
                <div className="flex items-center justify-between gap-2 px-1">
                  <span className="text-[11px] text-white/60 truncate min-w-0" title={videoUrl}>
                    {sourceName || videoUrl}
                  </span>
                  <button type="button" onClick={clearSource} disabled={locked || jobActive} className="flex items-center gap-1 text-[11px] font-semibold text-white/50 hover:text-white disabled:opacity-40 shrink-0">
                    <CloseIcon /> Remove
                  </button>
                </div>
              </div>
            ) : (
              <div
                onDragOver={(e) => {
                  e.preventDefault();
                  setDragOver(true);
                }}
                onDragLeave={() => setDragOver(false)}
                onDrop={(e) => {
                  e.preventDefault();
                  e.stopPropagation(); // the shell's own drop handler would upload it again
                  setDragOver(false);
                  startUpload(e.dataTransfer.files?.[0]);
                }}
                className={`rounded-xl border border-dashed p-4 text-center transition-colors ${dragOver ? "border-[#22d3ee] bg-[#22d3ee]/5" : "border-white/15 bg-white/[0.02]"}`}
              >
                {upload ? (
                  <div className="space-y-2">
                    <p className="text-[12px] text-white/70 truncate">Uploading {upload.name}…</p>
                    <div className="h-1.5 rounded-full bg-white/10 overflow-hidden">
                      <div className="h-full bg-[#22d3ee] transition-all" style={{ width: `${upload.progress}%` }} />
                    </div>
                    <p className="text-[10px] text-white/40 tabular-nums">{upload.progress}%</p>
                  </div>
                ) : (
                  <button type="button" onClick={() => fileInputRef.current?.click()} className="w-full flex flex-col items-center gap-1.5 text-white/60 hover:text-white">
                    <UploadIcon />
                    <span className="text-[12px] font-semibold">Drop a video or click to upload</span>
                  </button>
                )}
                <input ref={fileInputRef} type="file" accept="video/*" className="hidden" onChange={(e) => startUpload(e.target.files?.[0])} />
              </div>
            )}
            {!videoUrl && !upload && (
              <form
                onSubmit={(e) => {
                  e.preventDefault();
                  commitUrl();
                }}
                className="mt-2 flex gap-2"
              >
                <input
                  type="url"
                  inputMode="url"
                  value={urlDraft}
                  placeholder="…or paste an https:// link to a video file"
                  onChange={(e) => setUrlDraft(e.target.value)}
                  onPaste={(e) => {
                    const text = e.clipboardData.getData("text").trim();
                    if (/^https?:\/\/\S+$/i.test(text)) {
                      e.preventDefault();
                      commitUrl(text);
                    }
                  }}
                  className="flex-1 min-w-0 h-9 rounded-xl bg-white/[0.04] border border-white/10 px-3 text-[12px] text-white placeholder:text-white/30 focus:outline-none focus:border-[#22d3ee]/60"
                />
                <button type="submit" disabled={!urlDraft.trim()} className="px-3 h-9 rounded-xl bg-white/5 text-white/80 text-[12px] font-semibold hover:bg-white/10 disabled:opacity-40">
                  Use
                </button>
              </form>
            )}
            <p className="mt-1.5 text-[10px] text-white/30">A direct link to the file (not a YouTube page).</p>
          </section>

          {/* Options */}
          <section className="space-y-4">
            <div className="grid grid-cols-2 gap-3">
              <div>
                <SectionTitle>Clips</SectionTitle>
                <Stepper value={opts.clips} min={LIMITS.minClips} max={LIMITS.maxClips} onChange={(v) => setOpt("clips", v)} disabled={locked} />
              </div>
              <div>
                <SectionTitle>Aspect</SectionTitle>
                <select
                  value={opts.aspect}
                  disabled={locked}
                  onChange={(e) => setOpt("aspect", e.target.value)}
                  className="w-full h-9 rounded-xl bg-white/[0.04] border border-white/10 px-2 text-[12px] font-semibold text-white focus:outline-none focus:border-[#22d3ee]/60"
                >
                  {ASPECTS.map((a) => (
                    <option key={a} value={a} className="bg-[#0a0a0b]">
                      {ASPECT_LABELS[a]}
                    </option>
                  ))}
                </select>
              </div>
            </div>

            <div>
              <SectionTitle hint={lengthError || "per clip"}>Length</SectionTitle>
              <div className="flex gap-2">
                <SecondsInput label="Min" value={opts.min_seconds} onChange={(v) => setOpt("min_seconds", v)} disabled={locked} />
                <SecondsInput label="Max" value={opts.max_seconds} onChange={(v) => setOpt("max_seconds", v)} disabled={locked} />
              </div>
              <div className="flex flex-wrap gap-1.5 mt-2">
                {LENGTH_PRESETS.map(([a, b]) => {
                  const on = opts.min_seconds === a && opts.max_seconds === b;
                  return (
                    <button
                      key={`${a}-${b}`}
                      type="button"
                      disabled={locked}
                      onClick={() => setOpts((o) => ({ ...o, min_seconds: a, max_seconds: b }))}
                      className={`px-2.5 py-1 rounded-full text-[10px] font-semibold transition-colors ${on ? "bg-[#22d3ee] text-black" : "bg-white/5 text-white/55 hover:bg-white/10 hover:text-white"}`}
                    >
                      {a}–{b} s
                    </button>
                  );
                })}
              </div>
            </div>

            <div>
              <div className="flex items-center justify-between gap-2 mb-2">
                <h3 className="text-[10px] font-bold uppercase tracking-[0.15em] text-white/40">Captions</h3>
                <Toggle checked={opts.captions} onChange={(v) => setOpt("captions", v)} disabled={locked} label="Burn in captions" />
              </div>
              {opts.captions && (
                <>
                  <Segmented value={opts.caption_style} options={CAPTION_STYLES.map((s) => ({ value: s.id, label: s.label }))} onChange={(v) => setOpt("caption_style", v)} disabled={locked} />
                  <p className="mt-1.5 text-[10px] text-white/35">{CAPTION_STYLES.find((s) => s.id === opts.caption_style)?.description}</p>
                </>
              )}
            </div>

            <div>
              <SectionTitle>Language</SectionTitle>
              <select
                value={opts.language}
                disabled={locked}
                onChange={(e) => setOpt("language", e.target.value)}
                className="w-full h-9 rounded-xl bg-white/[0.04] border border-white/10 px-2 text-[12px] text-white focus:outline-none focus:border-[#22d3ee]/60"
              >
                {LANGUAGES.map((l) => (
                  <option key={l.code || "auto"} value={l.code} className="bg-[#0a0a0b]">
                    {l.label}
                  </option>
                ))}
              </select>
            </div>

            <div>
              <SectionTitle hint={`${(opts.instructions || "").length}/${LIMITS.maxInstructions}`}>Notes for the editor (optional)</SectionTitle>
              <textarea
                value={opts.instructions}
                disabled={locked}
                maxLength={LIMITS.maxInstructions}
                onChange={(e) => setOpt("instructions", e.target.value)}
                rows={2}
                placeholder="e.g. focus on the pricing discussion; skip the intro"
                className="w-full rounded-xl bg-white/[0.04] border border-white/10 px-3 py-2 text-[12px] text-white placeholder:text-white/30 focus:outline-none focus:border-[#22d3ee]/60 resize-y"
              />
            </div>
          </section>

          {/* Plan / confirm */}
          <section className="space-y-3">
            {error && <p className="rounded-xl border border-red-400/30 bg-red-400/[0.06] px-3 py-2 text-[11px] text-red-200 break-words">{error}</p>}
            {planValid ? (
              <PlanCard plan={plan} busy={busy === "start"} onConfirm={() => start()} onDismiss={() => setPlan(null)} />
            ) : (
              <button
                type="button"
                disabled={!canEstimate}
                onClick={estimate}
                className="w-full h-10 rounded-xl bg-[#22d3ee] text-black text-[13px] font-bold hover:bg-[#67e8f9] disabled:opacity-40 disabled:cursor-not-allowed flex items-center justify-center gap-2"
              >
                {busy === "plan" ? <Spinner /> : null}
                {busy === "plan" ? "Reading the video…" : jobActive ? "A job is running" : "Estimate cost"}
              </button>
            )}
            <p className="text-[10px] text-white/30 leading-relaxed">Nothing is billed until you confirm. You pay for transcription (fal) and two Claude calls; rendering is free.</p>
          </section>
        </div>
      </aside>

      {/* ── Progress + results ── */}
      {/* On phones a running job shows above the form. */}
      <main className={`shrink-0 lg:shrink lg:flex-1 min-w-0 lg:h-full lg:overflow-y-auto ${jobActive ? "order-first lg:order-none" : ""}`}>
        <div className="max-w-6xl mx-auto px-4 sm:px-6 py-5 pb-24 space-y-6">
          {!job ? (
            <div className="flex flex-col items-center justify-center text-center py-16 px-4">
              <span className="w-12 h-12 rounded-2xl bg-[#22d3ee]/10 text-[#22d3ee] flex items-center justify-center mb-3">
                <ScissorsIcon />
              </span>
              <h3 className="text-[15px] font-semibold">Turn a long video into shorts</h3>
              <p className="text-[12px] text-white/45 mt-1 max-w-md leading-relaxed">
                Word-level transcription, hook-first highlights picked by Claude, a crop that follows the speaker, -14 LUFS sound and burned-in captions inside the 9:16 safe zone.
              </p>
            </div>
          ) : (
            <section className="rounded-2xl border border-white/10 bg-[#0a0a0b] p-4">
              <div className="flex flex-wrap items-start justify-between gap-3 mb-4">
                <div className="min-w-0">
                  <h3 className="text-[14px] font-bold truncate">{sourceLabel(job)}</h3>
                  <p className="text-[11px] text-white/45">
                    {job.input?.options?.clips} clip{job.input?.options?.clips === 1 ? "" : "s"} · {job.input?.options?.min_seconds}–{job.input?.options?.max_seconds} s · {job.input?.options?.aspect}
                    {job.queuePosition ? ` · queued #${job.queuePosition}` : ""} · {formatWhen(job.createdAt)}
                  </p>
                </div>
                <div className="flex items-center gap-2">
                  <span
                    className={`px-2 py-0.5 rounded-md text-[10px] font-bold uppercase tracking-wider ${
                      job.status === "done" ? "bg-[#22d3ee]/15 text-[#22d3ee]" : job.status === "failed" ? "bg-red-400/15 text-red-300" : job.status === "canceled" ? "bg-white/10 text-white/50" : "bg-amber-300/15 text-amber-200"
                    }`}
                  >
                    {job.status}
                  </span>
                  {jobActive && (
                    <button type="button" onClick={cancel} disabled={busy === "cancel"} className="px-2.5 py-1 rounded-lg bg-white/5 text-white/70 text-[11px] font-semibold hover:bg-white/10 disabled:opacity-50">
                      Cancel
                    </button>
                  )}
                  {(job.status === "failed" || job.status === "canceled") && (
                    <button type="button" onClick={() => retry(job)} disabled={Boolean(busy)} className="flex items-center gap-1 px-2.5 py-1 rounded-lg bg-[#22d3ee] text-black text-[11px] font-bold hover:bg-[#67e8f9] disabled:opacity-50">
                      <RetryIcon /> Retry
                    </button>
                  )}
                </div>
              </div>

              <div className="h-1.5 rounded-full bg-white/10 overflow-hidden mb-4">
                <div className={`h-full transition-all ${job.status === "failed" ? "bg-red-400" : "bg-[#22d3ee]"}`} style={{ width: `${Math.round((job.progress || 0) * 100)}%` }} />
              </div>

              <div className="grid grid-cols-1 md:grid-cols-[minmax(0,1fr)_minmax(0,1fr)] gap-4">
                <StageList stages={job.stages || []} />
                <div className="space-y-2 min-w-0">
                  {job.error && job.status !== "canceled" && <p className="text-[12px] text-red-300 break-words">{job.error}</p>}
                  {job.warnings?.map((w) => (
                    <p key={w} className="text-[11px] text-amber-300/90 leading-snug break-words">
                      {w}
                    </p>
                  ))}
                  {(job.cost?.actual || job.cost?.estimate) && (
                    <p className="text-[11px] text-white/45">
                      {job.cost.actual ? `Spent ${formatUsd(job.cost.actual.usd)}` : `Estimated ${formatUsd(job.cost.estimate.usd)}`}
                      {job.cost.actual && job.cost.estimate ? ` (estimated ${formatUsd(job.cost.estimate.usd)})` : ""}
                    </p>
                  )}
                </div>
              </div>
            </section>
          )}

          {clips.length > 0 && (
            <section>
              <SectionTitle hint={`${clips.length}${job?.result?.planned && job.result.planned !== clips.length ? ` of ${job.result.planned}` : ""} ready`}>Clips</SectionTitle>
              <div className={`grid gap-3 ${GRID_CLASS[jobAspect] || GRID_CLASS["9:16"]}`}>
                {clips.map((clip) => (
                  <ClipCard key={`${clip.index}-${clip.url}`} clip={clip} aspect={jobAspect} />
                ))}
              </div>
            </section>
          )}

          {recent.length > 0 && (
            <section>
              <SectionTitle>Recent jobs</SectionTitle>
              <ul className="divide-y divide-white/[0.06] rounded-2xl border border-white/10 bg-[#0a0a0b] overflow-hidden">
                {recent.slice(0, 12).map((j) => (
                  <li key={j.id}>
                    <button type="button" onClick={() => openJob(j)} className={`w-full flex items-center gap-3 px-3 py-2.5 text-left hover:bg-white/[0.03] ${job?.id === j.id ? "bg-white/[0.04]" : ""}`}>
                      <span className={`w-2 h-2 rounded-full shrink-0 ${j.status === "done" ? "bg-[#22d3ee]" : j.status === "failed" ? "bg-red-400" : j.status === "canceled" ? "bg-white/30" : "bg-amber-300"}`} />
                      <span className="flex-1 min-w-0">
                        <span className="block text-[12px] text-white/80 truncate">{j.result?.clips?.[0]?.title || sourceLabel(j)}</span>
                        <span className="block text-[10px] text-white/35">
                          {formatWhen(j.createdAt)} · {j.status}
                          {j.result?.clips?.length ? ` · ${j.result.clips.length} clip${j.result.clips.length === 1 ? "" : "s"}` : ""}
                        </span>
                      </span>
                    </button>
                  </li>
                ))}
              </ul>
            </section>
          )}
        </div>
      </main>
    </div>
  );
}

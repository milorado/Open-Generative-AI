"use client";

import { useState, useEffect, useMemo, useRef } from "react";
import { uploadFile } from "../muapi.js";
import { gatewayModels } from "../models.js";
import { presets as PRESETS } from "../presets/presets.js";
import {
  runPreset,
  renderTemplate,
  defaultSlotValues,
  presetTakesPrompt,
  presetOutputType,
} from "../presets/runPreset.js";

// Presets Studio: browse the preset library (presets/presets.js), fill a
// preset's slots and media, optionally have the prompt director rewrite the
// prompt (/api/director), and run it through runPreset like the other studios.

const PERSIST_KEY = "hg_presets_studio_persistent";
const HISTORY_LIMIT = 30;
const DIRECTOR_MAX_CHARS = 6000; // matches lib/director MAX_PROMPT_CHARS

const CATEGORIES = [
  { id: "all", label: "All" },
  { id: "image", label: "Image" },
  { id: "video", label: "Video" },
  { id: "audio", label: "Audio" },
];

const KIND_LABELS = {
  image: "Text → Image",
  i2i: "Image Edit",
  t2v: "Text → Video",
  i2v: "Image → Video",
  reference: "Reference Video",
  recast: "Recast",
  lipsync: "Lip-sync",
  translate: "Translate",
  audio: "Audio",
};

const ACCEPT = { image: "image/*", video: "video/*", audio: "audio/*" };
const EXT = { image: "png", video: "mp4", audio: "mp3" };
const EMPTY_DRAFT = { slots: {}, media: {}, promptOverride: null, undoPrompt: null };

// ── Helpers ──────────────────────────────────────────────────────────────────

const modelName = (endpoint) => gatewayModels[endpoint]?.name || endpoint;

function formatSetting(key, value) {
  if (key === "duration") return `${value}s`;
  if (key === "aspect_ratio" || key === "resolution" || key === "quality") return String(value);
  return `${key.replace(/_/g, " ")}: ${value}`;
}

function formatTime(ts) {
  try {
    return new Date(ts).toLocaleString([], { month: "short", day: "numeric", hour: "2-digit", minute: "2-digit" });
  } catch {
    return "";
  }
}

const mediaUrls = (media = {}) =>
  Object.fromEntries(Object.entries(media).filter(([, m]) => m?.url).map(([k, m]) => [k, m.url]));

async function downloadFile(url, filename) {
  try {
    const response = await fetch(url);
    const blob = await response.blob();
    const blobUrl = URL.createObjectURL(blob);
    const a = document.createElement("a");
    a.href = blobUrl;
    a.download = filename;
    document.body.appendChild(a);
    a.click();
    document.body.removeChild(a);
    URL.revokeObjectURL(blobUrl);
  } catch {
    window.open(url, "_blank");
  }
}

function matchesPreset(preset, query) {
  if (!query) return true;
  const haystack = [preset.name, preset.description, preset.source, modelName(preset.model), KIND_LABELS[preset.kind], preset.category]
    .join(" ")
    .toLowerCase();
  return query.toLowerCase().split(/\s+/).filter(Boolean).every((word) => haystack.includes(word));
}

// ── Icons ────────────────────────────────────────────────────────────────────

const Icon = ({ d, size = 14, strokeWidth = 2 }) => (
  <svg width={size} height={size} viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth={strokeWidth} strokeLinecap="round" strokeLinejoin="round">
    {d}
  </svg>
);
const SearchIcon = () => <Icon d={<><circle cx="11" cy="11" r="7" /><line x1="21" y1="21" x2="16.65" y2="16.65" /></>} />;
const BackIcon = () => <Icon d={<polyline points="15 18 9 12 15 6" />} size={16} />;
const SparkIcon = () => <Icon d={<path d="M12 3l1.9 5.6L19.5 10l-5.6 1.9L12 17.5l-1.9-5.6L4.5 10l5.6-1.4z" />} />;
const DownloadIcon = () => <Icon d={<><path d="M21 15v4a2 2 0 01-2 2H5a2 2 0 01-2-2v-4" /><polyline points="7 10 12 15 17 10" /><line x1="12" y1="15" x2="12" y2="3" /></>} />;
const UploadIcon = () => <Icon d={<><path d="M21 15v4a2 2 0 01-2 2H5a2 2 0 01-2-2v-4" /><polyline points="17 8 12 3 7 8" /><line x1="12" y1="3" x2="12" y2="15" /></>} size={18} />;
const CloseIcon = () => <Icon d={<><line x1="18" y1="6" x2="6" y2="18" /><line x1="6" y1="6" x2="18" y2="18" /></>} size={12} strokeWidth={2.5} />;
const PlayIcon = () => <Icon d={<polygon points="6 4 20 12 6 20 6 4" />} size={12} />;
const AudioIcon = () => <Icon d={<><path d="M9 18V5l12-2v13" /><circle cx="6" cy="18" r="3" /><circle cx="18" cy="16" r="3" /></>} size={18} />;

// ── Pieces ───────────────────────────────────────────────────────────────────

function Chip({ children, tone = "muted" }) {
  const tones = {
    muted: "bg-white/5 text-white/60 border-white/10",
    accent: "bg-[#22d3ee]/10 text-[#22d3ee] border-[#22d3ee]/20",
  };
  return (
    <span className={`inline-flex items-center px-2 py-0.5 rounded-md border text-[10px] font-semibold tracking-wide whitespace-nowrap ${tones[tone]}`}>
      {children}
    </span>
  );
}

function MediaPreview({ type, url, className = "" }) {
  if (type === "video") return <video src={url} controls playsInline className={`w-full max-h-48 rounded-lg bg-black object-contain ${className}`} />;
  if (type === "audio") return <audio src={url} controls className={`w-full ${className}`} />;
  return <img src={url} alt="" className={`w-full max-h-48 rounded-lg bg-black object-contain ${className}`} />;
}

function MediaInput({ def, value, progress, error, onFile, onClear }) {
  const inputRef = useRef(null);
  const [dragOver, setDragOver] = useState(false);
  const uploading = progress !== undefined;

  const pick = (files) => {
    const file = files?.[0];
    if (file) onFile(file);
  };

  return (
    <div className="rounded-xl border border-white/10 bg-white/[0.02] p-3 min-w-0">
      <div className="flex items-center justify-between gap-2 mb-2">
        <span className="text-[11px] font-bold uppercase tracking-wider text-white/70 truncate">
          {def.label}
          {def.required && <span className="text-[#22d3ee] ml-1">*</span>}
        </span>
        <span className="text-[10px] text-white/30 shrink-0">{def.accept}</span>
      </div>

      <input
        ref={inputRef}
        type="file"
        accept={ACCEPT[def.accept]}
        className="hidden"
        onChange={(e) => {
          pick(e.target.files);
          e.target.value = "";
        }}
      />

      {value?.url && !uploading ? (
        <div className="space-y-2">
          <MediaPreview type={value.type || def.accept} url={value.url} />
          <div className="flex items-center gap-2">
            <span className="text-[10px] text-white/40 truncate flex-1 min-w-0">{value.name || "Uploaded"}</span>
            <button type="button" onClick={() => inputRef.current?.click()} className="text-[11px] font-semibold text-white/70 hover:text-white px-2 py-1 rounded-md bg-white/5 hover:bg-white/10 transition-colors">
              Replace
            </button>
            <button type="button" onClick={onClear} title="Remove" className="p-1.5 rounded-md bg-white/5 text-white/60 hover:bg-red-500/20 hover:text-red-300 transition-colors">
              <CloseIcon />
            </button>
          </div>
        </div>
      ) : (
        <button
          type="button"
          disabled={uploading}
          onClick={() => inputRef.current?.click()}
          onDragOver={(e) => {
            e.preventDefault();
            setDragOver(true);
          }}
          onDragLeave={() => setDragOver(false)}
          onDrop={(e) => {
            e.preventDefault();
            e.stopPropagation();
            setDragOver(false);
            pick(e.dataTransfer.files);
          }}
          className={`w-full h-24 rounded-lg border border-dashed flex flex-col items-center justify-center gap-1.5 transition-colors ${
            dragOver ? "border-[#22d3ee] bg-[#22d3ee]/5 text-[#22d3ee]" : "border-white/15 text-white/40 hover:border-white/30 hover:text-white/70"
          }`}
        >
          {uploading ? (
            <div className="w-2/3">
              <div className="h-1.5 rounded-full bg-white/10 overflow-hidden">
                <div className="h-full bg-[#22d3ee] transition-all" style={{ width: `${progress}%` }} />
              </div>
              <div className="text-[10px] text-center mt-1.5 text-white/50">Uploading {progress}%</div>
            </div>
          ) : (
            <>
              <UploadIcon />
              <span className="text-[11px] font-medium">Upload or drop {def.accept}</span>
            </>
          )}
        </button>
      )}
      {error && <p className="text-[11px] text-red-300 mt-2">{error}</p>}
    </div>
  );
}

function SlotField({ slot, value, onChange }) {
  const base = "w-full rounded-lg bg-[#0a0a0b] border border-white/10 text-[13px] text-white placeholder:text-white/25 focus:outline-none focus:border-[#22d3ee]/60 transition-colors";
  return (
    <label className="block min-w-0">
      <span className="block text-[11px] font-bold uppercase tracking-wider text-white/60 mb-1.5">{slot.label}</span>
      {slot.type === "select" ? (
        <select value={value} onChange={(e) => onChange(e.target.value)} className={`${base} px-3 py-2.5 truncate`}>
          {slot.options.map((opt) => (
            <option key={opt} value={opt} className="bg-[#0a0a0b]">
              {opt}
            </option>
          ))}
        </select>
      ) : slot.type === "textarea" ? (
        <textarea value={value} placeholder={slot.placeholder} onChange={(e) => onChange(e.target.value)} rows={3} className={`${base} px-3 py-2.5 resize-y leading-relaxed`} />
      ) : (
        <input type="text" value={value} placeholder={slot.placeholder} onChange={(e) => onChange(e.target.value)} className={`${base} px-3 py-2.5`} />
      )}
    </label>
  );
}

function PresetCard({ preset, selected, onSelect }) {
  return (
    <button
      type="button"
      onClick={onSelect}
      className={`w-full text-left rounded-xl border p-3 transition-all ${
        selected ? "border-[#22d3ee]/60 bg-[#22d3ee]/[0.06]" : "border-white/[0.06] bg-white/[0.02] hover:border-white/20 hover:bg-white/[0.04]"
      }`}
    >
      <div className="flex items-start justify-between gap-2">
        <span className={`text-[13px] font-semibold leading-snug ${selected ? "text-[#22d3ee]" : "text-white"}`}>{preset.name}</span>
        <Chip>{KIND_LABELS[preset.kind]}</Chip>
      </div>
      <p className="text-[11px] text-white/45 leading-relaxed mt-1" style={{ display: "-webkit-box", WebkitLineClamp: 2, WebkitBoxOrient: "vertical", overflow: "hidden" }}>
        {preset.description}
      </p>
      <div className="flex items-center gap-1.5 mt-2 text-[10px] text-white/30 min-w-0">
        <span className="truncate">{modelName(preset.model)}</span>
        {preset.source && (
          <>
            <span>·</span>
            <span className="truncate">{preset.source}</span>
          </>
        )}
      </div>
    </button>
  );
}

function ResultView({ entry }) {
  if (!entry) return null;
  const { type, resultUrl } = entry;
  if (type === "video") return <video key={resultUrl} src={resultUrl} controls autoPlay loop playsInline className="w-full max-h-[60vh] rounded-xl bg-black object-contain" />;
  if (type === "audio")
    return (
      <div className="rounded-xl border border-white/10 bg-white/[0.02] p-4 flex items-center gap-3">
        <span className="text-[#22d3ee] shrink-0">
          <AudioIcon />
        </span>
        <audio key={resultUrl} src={resultUrl} controls autoPlay className="w-full min-w-0" />
      </div>
    );
  return <img src={resultUrl} alt={entry.presetName} className="w-full max-h-[60vh] rounded-xl bg-black object-contain" />;
}

function HistoryThumb({ entry }) {
  if (entry.type === "image") return <img src={entry.resultUrl} alt="" className="w-full h-full object-cover" />;
  if (entry.type === "video") return <video src={entry.resultUrl} muted playsInline preload="metadata" className="w-full h-full object-cover" />;
  return (
    <div className="w-full h-full flex items-center justify-center text-[#22d3ee]">
      <AudioIcon />
    </div>
  );
}

// ── Main component ───────────────────────────────────────────────────────────

export default function PresetsStudio({ apiKey, droppedFiles, onFilesHandled, onGenerationComplete, onGenerationError }) {
  const [query, setQuery] = useState("");
  const [category, setCategory] = useState("all");
  const [selectedId, setSelectedId] = useState(null);
  const [mobileDetail, setMobileDetail] = useState(false);
  const [drafts, setDrafts] = useState({}); // presetId -> { slots, media, promptOverride, undoPrompt }
  const [history, setHistory] = useState([]);
  const [hydrated, setHydrated] = useState(false);

  const [uploadProgress, setUploadProgress] = useState({}); // `${presetId}:${mediaKey}` -> pct
  const [uploadErrors, setUploadErrors] = useState({});
  const [run, setRun] = useState({ status: "idle" }); // idle | running | done | error
  const [now, setNow] = useState(Date.now());
  const [viewing, setViewing] = useState(null); // history entry shown in the result panel

  const [directorAvailable, setDirectorAvailable] = useState(null);
  const [directing, setDirecting] = useState(false);
  const [directorError, setDirectorError] = useState(null);

  // ── Persistence ─────────────────────────────────────────────────────────

  useEffect(() => {
    try {
      const stored = JSON.parse(localStorage.getItem(PERSIST_KEY) || "null");
      if (stored) {
        if (stored.selectedId && PRESETS.some((p) => p.id === stored.selectedId)) setSelectedId(stored.selectedId);
        if (stored.category) setCategory(stored.category);
        if (stored.drafts && typeof stored.drafts === "object") setDrafts(stored.drafts);
        if (Array.isArray(stored.history)) setHistory(stored.history.slice(0, HISTORY_LIMIT));
      }
    } catch (err) {
      console.warn("Presets Studio: could not restore state", err);
    }
    setHydrated(true);
  }, []);

  useEffect(() => {
    if (!hydrated) return;
    const timer = setTimeout(() => {
      try {
        localStorage.setItem(PERSIST_KEY, JSON.stringify({ selectedId, category, drafts, history }));
      } catch (err) {
        console.warn("Presets Studio: could not save state", err);
      }
    }, 400);
    return () => clearTimeout(timer);
  }, [hydrated, selectedId, category, drafts, history]);

  // ── Director availability ───────────────────────────────────────────────

  useEffect(() => {
    let cancelled = false;
    fetch("/api/director")
      .then((r) => (r.ok ? r.json() : null))
      .then((data) => !cancelled && setDirectorAvailable(Boolean(data?.available)))
      .catch(() => !cancelled && setDirectorAvailable(false));
    return () => {
      cancelled = true;
    };
  }, []);

  // Ticks the elapsed-time readout while a run is in flight.
  useEffect(() => {
    if (run.status !== "running") return;
    const timer = setInterval(() => setNow(Date.now()), 1000);
    return () => clearInterval(timer);
  }, [run.status]);

  // ── Derived ─────────────────────────────────────────────────────────────

  const preset = PRESETS.find((p) => p.id === selectedId) || null;
  const draft = (preset && drafts[preset.id]) || EMPTY_DRAFT;
  const slotValues = preset ? { ...defaultSlotValues(preset), ...draft.slots } : {};
  const renderedPrompt = preset ? renderTemplate(preset.template || "", slotValues) : "";
  const prompt = draft.promptOverride ?? renderedPrompt;
  const takesPrompt = preset ? presetTakesPrompt(preset) : false;
  const isUploading = preset ? Object.keys(uploadProgress).some((k) => k.startsWith(`${preset.id}:`)) : false;
  const running = run.status === "running";

  const filtered = useMemo(
    () => PRESETS.filter((p) => (category === "all" || p.category === category) && matchesPreset(p, query.trim())),
    [category, query],
  );
  const groups = useMemo(
    () => CATEGORIES.filter((c) => c.id !== "all").map((c) => ({ ...c, items: filtered.filter((p) => p.category === c.id) })).filter((g) => g.items.length),
    [filtered],
  );

  // ── Draft updates ───────────────────────────────────────────────────────

  const updateDraft = (presetId, fn) => setDrafts((prev) => ({ ...prev, [presetId]: fn({ ...EMPTY_DRAFT, ...prev[presetId] }) }));

  const setSlot = (key, value) => updateDraft(preset.id, (d) => ({ ...d, slots: { ...d.slots, [key]: value } }));
  const setPrompt = (value) => updateDraft(preset.id, (d) => ({ ...d, promptOverride: value }));
  const resetPrompt = () => updateDraft(preset.id, (d) => ({ ...d, promptOverride: null, undoPrompt: null }));
  const undoDirect = () => updateDraft(preset.id, (d) => ({ ...d, promptOverride: d.undoPrompt, undoPrompt: null }));

  const selectPreset = (id) => {
    setSelectedId(id);
    setMobileDetail(true);
    setRun((r) => (r.status === "running" ? r : { status: "idle" }));
    setDirectorError(null);
  };

  // ── Uploads ─────────────────────────────────────────────────────────────

  const uploadMedia = async (presetId, def, file) => {
    const progressKey = `${presetId}:${def.key}`;
    if (!file.type?.startsWith(`${def.accept}/`)) {
      setUploadErrors((e) => ({ ...e, [progressKey]: `Expected a ${def.accept} file` }));
      return;
    }
    setUploadErrors((e) => ({ ...e, [progressKey]: null }));
    setUploadProgress((p) => ({ ...p, [progressKey]: 0 }));
    try {
      const url = await uploadFile(apiKey, file, (pct) => setUploadProgress((p) => ({ ...p, [progressKey]: pct })));
      updateDraft(presetId, (d) => ({ ...d, media: { ...d.media, [def.key]: { url, type: def.accept, name: file.name } } }));
    } catch (err) {
      setUploadErrors((e) => ({ ...e, [progressKey]: err.message || "Upload failed" }));
    } finally {
      setUploadProgress((p) => {
        const next = { ...p };
        delete next[progressKey];
        return next;
      });
    }
  };

  const clearMedia = (key) =>
    updateDraft(preset.id, (d) => {
      const media = { ...d.media };
      delete media[key];
      return { ...d, media };
    });

  // Files dropped onto the app go to the first matching media input of the
  // selected preset (empty inputs first).
  const uploadRef = useRef(uploadMedia);
  uploadRef.current = uploadMedia;
  useEffect(() => {
    if (!droppedFiles || droppedFiles.length === 0) return;
    if (preset && preset.media?.length) {
      const taken = new Set();
      for (const file of droppedFiles) {
        const fits = preset.media.filter((m) => file.type?.startsWith(`${m.accept}/`) && !taken.has(m.key));
        const target = fits.find((m) => !draft.media[m.key]?.url) || fits[0];
        if (!target) continue;
        taken.add(target.key);
        uploadRef.current(preset.id, target, file);
      }
    }
    onFilesHandled?.();
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [droppedFiles]);

  // ── Director ────────────────────────────────────────────────────────────

  const handleDirect = async () => {
    if (!preset || !prompt.trim() || directing) return;
    setDirecting(true);
    setDirectorError(null);
    const before = prompt;
    try {
      const res = await fetch("/api/director", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ prompt: before, model: preset.model, preset_id: preset.id }),
      });
      const data = await res.json().catch(() => ({}));
      if (res.status === 503) {
        setDirectorAvailable(false);
        throw new Error(data.error || "The prompt director is not configured on the server");
      }
      if (!res.ok || !data.prompt) throw new Error(data.error || `Director failed (${res.status})`);
      updateDraft(preset.id, (d) => ({ ...d, promptOverride: data.prompt, undoPrompt: before }));
    } catch (err) {
      setDirectorError(err.message || "Director failed");
    } finally {
      setDirecting(false);
    }
  };

  // ── Generate ────────────────────────────────────────────────────────────

  const execute = async (target, { slots, media, prompt: runPrompt, promptEdited }) => {
    if (running) return;
    const urls = mediaUrls(media);
    const missing = (target.media || []).filter((m) => m.required && !urls[m.key]);
    if (missing.length) {
      setRun({ status: "error", error: `Add ${missing.map((m) => m.label).join(", ")} first.` });
      return;
    }
    const usesPrompt = presetTakesPrompt(target);
    const finalPrompt = usesPrompt ? (runPrompt || "").trim() : "";
    if (usesPrompt && !finalPrompt) {
      setRun({ status: "error", error: "The prompt is empty." });
      return;
    }

    setViewing(null);
    setNow(Date.now());
    setRun({ status: "running", startedAt: Date.now(), presetId: target.id });
    try {
      const result = await runPreset(apiKey, target, {
        slots,
        media: urls,
        prompt: finalPrompt || undefined,
        onRequestId: (requestId) => setRun((r) => ({ ...r, requestId })),
      });
      const url = result?.url || result?.outputs?.[0];
      if (!url) throw new Error("The run finished without a result.");
      const entry = {
        id: `${Date.now()}-${Math.random().toString(36).slice(2, 7)}`,
        presetId: target.id,
        presetName: target.name,
        model: target.model,
        type: presetOutputType(target),
        slots,
        media,
        prompt: finalPrompt,
        promptEdited: Boolean(promptEdited),
        resultUrl: url,
        timestamp: Date.now(),
      };
      setHistory((h) => [entry, ...h].slice(0, HISTORY_LIMIT));
      setRun({ status: "done", entry });
      onGenerationComplete?.({ url, model: target.model, prompt: finalPrompt, type: "presets" });
    } catch (err) {
      const message = err?.message?.slice(0, 200) || "Generation failed";
      setRun({ status: "error", error: message });
      onGenerationError?.(message);
    }
  };

  const handleGenerate = () =>
    preset && execute(preset, { slots: slotValues, media: draft.media, prompt, promptEdited: draft.promptOverride !== null });

  // Puts a past run's inputs back into the form (and optionally runs it).
  const loadEntry = (entry, { andRun = false } = {}) => {
    const target = PRESETS.find((p) => p.id === entry.presetId);
    if (!target) return;
    setSelectedId(target.id);
    setMobileDetail(true);
    updateDraft(target.id, () => ({ ...EMPTY_DRAFT, slots: entry.slots || {}, media: entry.media || {}, promptOverride: entry.promptEdited ? entry.prompt : null }));
    if (andRun) execute(target, { slots: entry.slots || {}, media: entry.media || {}, prompt: entry.prompt, promptEdited: entry.promptEdited });
  };

  const removeEntry = (id) => {
    setHistory((h) => h.filter((e) => e.id !== id));
    setViewing((v) => (v?.id === id ? null : v));
  };

  const shownEntry = viewing || (run.status === "done" ? run.entry : null);
  const elapsed = run.startedAt ? Math.max(0, Math.round((now - run.startedAt) / 1000)) : 0;
  const promptState = draft.undoPrompt !== null && draft.promptOverride !== null ? "directed" : draft.promptOverride !== null ? "edited" : "template";
  const directDisabledReason =
    directorAvailable === false
      ? "Prompt director needs ANTHROPIC_API_KEY on the server"
      : prompt.length > DIRECTOR_MAX_CHARS
        ? `Prompt is longer than ${DIRECTOR_MAX_CHARS} characters`
        : !prompt.trim()
          ? "Write a prompt first"
          : null;

  // ── Render ──────────────────────────────────────────────────────────────

  return (
    <div className="w-full h-full flex bg-[#030303] text-white overflow-hidden">
      {/* ── Gallery ── */}
      <aside className={`${mobileDetail ? "hidden" : "flex"} lg:flex flex-col w-full lg:w-[340px] xl:w-[380px] shrink-0 min-h-0 border-r border-white/[0.06] bg-[#0a0a0b]`}>
        <div className="px-4 pt-4 pb-3 space-y-3 border-b border-white/[0.06]">
          <div className="flex items-baseline justify-between">
            <h2 className="text-[15px] font-bold tracking-tight">Presets</h2>
            <span className="text-[11px] text-white/35">{filtered.length} of {PRESETS.length}</span>
          </div>
          <label className="flex items-center gap-2 rounded-lg bg-white/[0.04] border border-white/10 px-3 py-2 text-white/40 focus-within:border-[#22d3ee]/60">
            <SearchIcon />
            <input
              type="search"
              value={query}
              onChange={(e) => setQuery(e.target.value)}
              placeholder="Search presets, models, skills…"
              className="flex-1 min-w-0 bg-transparent text-[13px] text-white placeholder:text-white/30 focus:outline-none"
            />
          </label>
          <div className="flex gap-1.5 overflow-x-auto">
            {CATEGORIES.map((c) => (
              <button
                key={c.id}
                type="button"
                onClick={() => setCategory(c.id)}
                className={`px-3 py-1.5 rounded-full text-[11px] font-semibold transition-colors whitespace-nowrap ${
                  category === c.id ? "bg-[#22d3ee] text-black" : "bg-white/5 text-white/60 hover:bg-white/10 hover:text-white"
                }`}
              >
                {c.label}
              </button>
            ))}
          </div>
        </div>

        <div className="flex-1 overflow-y-auto px-3 py-3 space-y-5 min-h-0">
          {groups.length === 0 && <p className="text-[12px] text-white/40 text-center py-10">No presets match “{query}”.</p>}
          {groups.map((group) => (
            <section key={group.id}>
              <h3 className="px-1 mb-2 text-[10px] font-bold uppercase tracking-[0.15em] text-white/35">
                {group.label} <span className="text-white/20">· {group.items.length}</span>
              </h3>
              <div className="space-y-2">
                {group.items.map((p) => (
                  <PresetCard key={p.id} preset={p} selected={p.id === selectedId} onSelect={() => selectPreset(p.id)} />
                ))}
              </div>
            </section>
          ))}
        </div>
      </aside>

      {/* ── Detail ── */}
      <main className={`${mobileDetail ? "flex" : "hidden"} lg:flex flex-1 flex-col min-w-0 min-h-0`}>
        <div className="flex-1 overflow-y-auto min-h-0">
          {!preset ? (
            <div className="h-full flex flex-col items-center justify-center text-center px-6 py-16">
              <span className="text-[#22d3ee] mb-3">
                <SparkIcon />
              </span>
              <h3 className="text-[15px] font-semibold">Pick a preset</h3>
              <p className="text-[12px] text-white/45 mt-1 max-w-sm">
                Each preset is a production recipe distilled from our directing skills — fill in the blanks, add media, and run it.
              </p>
              {history.length > 0 && (
                <button type="button" onClick={() => loadEntry(history[0])} className="mt-4 text-[12px] font-semibold text-[#22d3ee] hover:underline">
                  Continue with your last run
                </button>
              )}
            </div>
          ) : (
            <div className="max-w-6xl mx-auto px-4 sm:px-6 py-4 sm:py-6 pb-24">
              <button type="button" onClick={() => setMobileDetail(false)} className="lg:hidden flex items-center gap-1 text-[12px] font-semibold text-white/60 hover:text-white mb-4">
                <BackIcon /> All presets
              </button>

              {/* Header */}
              <header className="mb-6">
                <div className="flex flex-wrap items-center gap-1.5 mb-2">
                  <Chip tone="accent">{KIND_LABELS[preset.kind]}</Chip>
                  <Chip>{modelName(preset.model)}</Chip>
                  {Object.entries(preset.settings || {}).map(([k, v]) => (
                    <Chip key={k}>{formatSetting(k, v)}</Chip>
                  ))}
                </div>
                <h1 className="text-xl sm:text-2xl font-bold tracking-tight">{preset.name}</h1>
                <p className="text-[13px] text-white/55 mt-1 leading-relaxed">{preset.description}</p>
                {preset.source && <p className="text-[11px] text-white/30 mt-1.5">Distilled from the {preset.source} skill</p>}
                {preset.firstAid && (
                  <div className="mt-3 rounded-lg border border-amber-400/20 bg-amber-400/[0.06] px-3 py-2 space-y-1.5">
                    <div className="flex flex-wrap items-center gap-1.5">
                      <Chip tone="accent">{preset.firstAid.aiLabel}</Chip>
                      <Chip>Needs clinician review before publish</Chip>
                      <Chip>Never auto-publishes</Chip>
                    </div>
                    <p className="text-[11px] text-white/50 leading-relaxed">
                      Protocol points come only from you and your clinician (Canadian protocols). Disclosure: {preset.firstAid.disclosure}.
                    </p>
                  </div>
                )}
              </header>

              <div className="grid grid-cols-1 xl:grid-cols-[minmax(0,1fr)_minmax(0,440px)] gap-6">
                {/* Form */}
                <div className="space-y-6 min-w-0">
                  {preset.media?.length > 0 && (
                    <section>
                      <h4 className="text-[11px] font-bold uppercase tracking-[0.15em] text-white/40 mb-2">Media</h4>
                      <div className="grid grid-cols-1 sm:grid-cols-2 gap-3">
                        {preset.media.map((def) => {
                          const key = `${preset.id}:${def.key}`;
                          return (
                            <MediaInput
                              key={def.key}
                              def={def}
                              value={draft.media[def.key]}
                              progress={uploadProgress[key]}
                              error={uploadErrors[key]}
                              onFile={(file) => uploadMedia(preset.id, def, file)}
                              onClear={() => clearMedia(def.key)}
                            />
                          );
                        })}
                      </div>
                    </section>
                  )}

                  {preset.slots?.length > 0 && (
                    <section>
                      <h4 className="text-[11px] font-bold uppercase tracking-[0.15em] text-white/40 mb-2">Inputs</h4>
                      <div className="grid grid-cols-1 sm:grid-cols-2 gap-x-4 gap-y-4">
                        {preset.slots.map((slot) => (
                          <div key={slot.key} className={slot.type === "textarea" ? "sm:col-span-2" : ""}>
                            <SlotField slot={slot} value={slotValues[slot.key] ?? ""} onChange={(v) => setSlot(slot.key, v)} />
                          </div>
                        ))}
                      </div>
                    </section>
                  )}

                  <section>
                    <div className="flex flex-wrap items-center justify-between gap-2 mb-2">
                      <h4 className="text-[11px] font-bold uppercase tracking-[0.15em] text-white/40">
                        Prompt
                        {takesPrompt && (
                          <span className={`ml-2 normal-case tracking-normal font-semibold ${promptState === "template" ? "text-white/30" : "text-[#22d3ee]"}`}>
                            {promptState === "template" ? "· live from inputs" : promptState === "directed" ? "· directed" : "· edited"}
                          </span>
                        )}
                      </h4>
                      {takesPrompt && (
                        <div className="flex items-center gap-1.5">
                          {draft.undoPrompt !== null && (
                            <button type="button" onClick={undoDirect} className="text-[11px] font-semibold text-white/60 hover:text-white px-2 py-1 rounded-md bg-white/5 hover:bg-white/10">
                              Undo
                            </button>
                          )}
                          {draft.promptOverride !== null && (
                            <button type="button" onClick={resetPrompt} className="text-[11px] font-semibold text-white/60 hover:text-white px-2 py-1 rounded-md bg-white/5 hover:bg-white/10">
                              Reset to template
                            </button>
                          )}
                          <span title={directDisabledReason || "Rewrite this prompt for the target model with Claude"}>
                            <button
                              type="button"
                              onClick={handleDirect}
                              disabled={Boolean(directDisabledReason) || directing || directorAvailable === null}
                              className="flex items-center gap-1.5 text-[11px] font-bold px-2.5 py-1 rounded-md border border-[#22d3ee]/40 text-[#22d3ee] hover:bg-[#22d3ee]/10 disabled:opacity-35 disabled:hover:bg-transparent disabled:cursor-not-allowed transition-colors"
                            >
                              <SparkIcon />
                              {directing ? "Directing…" : "Direct"}
                            </button>
                          </span>
                        </div>
                      )}
                    </div>

                    {takesPrompt ? (
                      <>
                        <textarea
                          value={prompt}
                          onChange={(e) => setPrompt(e.target.value)}
                          spellCheck={false}
                          className="w-full min-h-[220px] rounded-xl bg-[#0a0a0b] border border-white/10 px-3.5 py-3 text-[12px] leading-relaxed font-mono text-white/85 focus:outline-none focus:border-[#22d3ee]/60 resize-y"
                        />
                        <div className="flex flex-wrap items-center justify-between gap-2 mt-1.5 text-[10px] text-white/30">
                          <span>{promptState === "template" ? "Edit freely — your text is what runs." : "Input changes no longer update this prompt. Reset to template to re-sync."}</span>
                          <span className={prompt.length > DIRECTOR_MAX_CHARS ? "text-amber-300" : ""}>{prompt.length} chars</span>
                        </div>
                        {directorError && <p className="text-[11px] text-red-300 mt-2">{directorError}</p>}
                      </>
                    ) : (
                      <p className="rounded-xl border border-white/10 bg-white/[0.02] px-3.5 py-3 text-[12px] text-white/50">
                        {modelName(preset.model)} takes no prompt — it runs on the media inputs alone.
                      </p>
                    )}
                  </section>

                  <div className="space-y-2">
                    <button
                      type="button"
                      onClick={handleGenerate}
                      disabled={running || isUploading}
                      className="w-full sm:w-auto sm:min-w-[220px] flex items-center justify-center gap-2 px-6 py-3 rounded-xl bg-[#22d3ee] text-black text-[13px] font-bold hover:bg-[#06b6d4] disabled:opacity-50 disabled:cursor-not-allowed transition-colors"
                    >
                      {running ? (
                        <>
                          <span className="w-3.5 h-3.5 rounded-full border-2 border-black/30 border-t-black animate-spin" />
                          Generating… {elapsed}s
                        </>
                      ) : isUploading ? (
                        "Waiting for uploads…"
                      ) : (
                        <>
                          <PlayIcon /> Generate
                        </>
                      )}
                    </button>
                    {running && run.presetId !== preset.id && (
                      <p className="text-[11px] text-white/40">Another preset is still running — its result will appear when it finishes.</p>
                    )}
                    {run.status === "error" && <p className="rounded-lg border border-red-500/20 bg-red-500/10 px-3 py-2 text-[12px] text-red-200 break-words">{run.error}</p>}
                  </div>
                </div>

                {/* Result + history */}
                <div className="space-y-6 min-w-0">
                  <section>
                    <h4 className="text-[11px] font-bold uppercase tracking-[0.15em] text-white/40 mb-2">Result</h4>
                    {running && !viewing ? (
                      <div className="rounded-xl border border-white/10 bg-white/[0.02] aspect-video flex flex-col items-center justify-center gap-3 text-white/50">
                        <span className="w-8 h-8 rounded-full border-2 border-white/10 border-t-[#22d3ee] animate-spin" />
                        <span className="text-[12px]">
                          {run.requestId ? "Rendering" : "Submitting"} · {elapsed}s
                        </span>
                        <span className="text-[10px] text-white/30">Video runs can take a few minutes.</span>
                      </div>
                    ) : shownEntry ? (
                      <div className="space-y-2">
                        <ResultView entry={shownEntry} />
                        <div className="flex flex-wrap items-center gap-2">
                          <span className="text-[11px] text-white/40 flex-1 min-w-0 truncate">
                            {shownEntry.presetName} · {formatTime(shownEntry.timestamp)}
                          </span>
                          <button
                            type="button"
                            onClick={() => downloadFile(shownEntry.resultUrl, `${shownEntry.presetId}-${shownEntry.timestamp}.${EXT[shownEntry.type] || "bin"}`)}
                            className="flex items-center gap-1.5 text-[11px] font-semibold px-2.5 py-1.5 rounded-md bg-white/5 hover:bg-white/10 text-white/80"
                          >
                            <DownloadIcon /> Download
                          </button>
                          <a href={shownEntry.resultUrl} target="_blank" rel="noreferrer" className="text-[11px] font-semibold px-2.5 py-1.5 rounded-md bg-white/5 hover:bg-white/10 text-white/80">
                            Open
                          </a>
                        </div>
                      </div>
                    ) : (
                      <div className="rounded-xl border border-dashed border-white/10 aspect-video flex items-center justify-center text-[12px] text-white/30 px-6 text-center">
                        Your result shows up here.
                      </div>
                    )}
                  </section>

                  <section>
                    <div className="flex items-baseline justify-between mb-2">
                      <h4 className="text-[11px] font-bold uppercase tracking-[0.15em] text-white/40">History</h4>
                      <span className="text-[10px] text-white/25">last {HISTORY_LIMIT} runs</span>
                    </div>
                    {history.length === 0 ? (
                      <p className="text-[12px] text-white/30">No runs yet.</p>
                    ) : (
                      <ul className="space-y-2">
                        {history.map((entry) => {
                          const available = PRESETS.some((p) => p.id === entry.presetId);
                          return (
                            <li key={entry.id} className={`flex items-center gap-3 rounded-xl border p-2 ${shownEntry?.id === entry.id ? "border-[#22d3ee]/40 bg-[#22d3ee]/[0.04]" : "border-white/[0.06] bg-white/[0.02]"}`}>
                              <button type="button" onClick={() => setViewing(entry)} className="w-14 h-14 shrink-0 rounded-lg overflow-hidden bg-black border border-white/10" title="Show result">
                                <HistoryThumb entry={entry} />
                              </button>
                              <div className="flex-1 min-w-0">
                                <div className="text-[12px] font-semibold truncate">{entry.presetName}</div>
                                <div className="text-[10px] text-white/35 truncate">
                                  {formatTime(entry.timestamp)} · {modelName(entry.model)}
                                  {entry.promptEdited ? " · edited prompt" : ""}
                                </div>
                                <div className="flex flex-wrap gap-1.5 mt-1.5">
                                  <button
                                    type="button"
                                    disabled={!available || running}
                                    onClick={() => loadEntry(entry, { andRun: true })}
                                    className="text-[10px] font-bold px-2 py-0.5 rounded bg-[#22d3ee]/10 text-[#22d3ee] hover:bg-[#22d3ee]/20 disabled:opacity-40 disabled:cursor-not-allowed"
                                  >
                                    Re-run with these inputs
                                  </button>
                                  <button
                                    type="button"
                                    disabled={!available}
                                    onClick={() => loadEntry(entry)}
                                    className="text-[10px] font-semibold px-2 py-0.5 rounded bg-white/5 text-white/60 hover:bg-white/10 disabled:opacity-40"
                                  >
                                    Load
                                  </button>
                                  <button type="button" onClick={() => removeEntry(entry.id)} className="text-[10px] font-semibold px-2 py-0.5 rounded text-white/35 hover:text-red-300">
                                    Remove
                                  </button>
                                </div>
                              </div>
                            </li>
                          );
                        })}
                      </ul>
                    )}
                  </section>
                </div>
              </div>
            </div>
          )}
        </div>
      </main>
    </div>
  );
}

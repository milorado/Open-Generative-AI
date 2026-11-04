"use client";

import { useState, useEffect, useMemo, useRef, useCallback } from "react";
import { gatewayModels } from "../models.js";
import {
  listLibrary,
  getLibraryItem,
  updateLibraryItem,
  deleteLibraryItem,
  getSpend,
  estimateLocally,
  fitsCaps,
  formatUsd,
  exportHyperframes,
  downloadUrl,
} from "../library/client.js";
import ModelViewer from "./ModelViewer.jsx";
import { sendToStudio } from "../handoff.js";
import { isViewableModel } from "../threeD.js";
import { CAST_KINDS, castKindFromTags, castNameProblem, falFetchable, withCastTag } from "../cast/mentions.js";
import { VOICE_BED, VOICE_REGISTERS, registerFromTags, trustNote, trustOf, withRegisterTag } from "../cast/voice.js";
import { libraryCopyUploader } from "../cast/upload.js";
import { videoTool } from "../muapi.js";

// Library Studio: every output of every gateway job, from every studio and
// device (server-side, app/api/library), with filters, favorites, tags, a
// viewer, downloads, deletion, a spend panel (app/api/spend) and "Send to
// HyperFrames" for videos (app/api/hyperframes). The per-studio localStorage
// histories are untouched; this reads the server's record of the same jobs.

const PAGE = 48;
const KINDS = [
  { id: "", label: "All" },
  { id: "image", label: "Images" },
  { id: "video", label: "Videos" },
  { id: "audio", label: "Audio" },
  { id: "model", label: "3D" },
];
const RENDER_COMMAND = "npx hyperframes render --output final.mp4";

// ── Helpers ──────────────────────────────────────────────────────────────────

function formatTime(ts) {
  try {
    return new Date(ts).toLocaleString([], { month: "short", day: "numeric", hour: "2-digit", minute: "2-digit" });
  } catch {
    return "";
  }
}

function formatBytes(n) {
  if (!Number.isFinite(n)) return null;
  if (n < 1024 * 1024) return `${Math.max(1, Math.round(n / 1024))} KB`;
  return `${(n / 1048576).toFixed(n < 100 * 1048576 ? 1 : 0)} MB`;
}

async function downloadItem(item) {
  const url = downloadUrl(item);
  if (!url) return;
  if (item.localUrl) {
    // Same origin, served with Content-Disposition: attachment.
    const a = document.createElement("a");
    a.href = url;
    a.download = "";
    document.body.appendChild(a);
    a.click();
    a.remove();
    return;
  }
  try {
    const blob = await (await fetch(url)).blob();
    const blobUrl = URL.createObjectURL(blob);
    const a = document.createElement("a");
    a.href = blobUrl;
    a.download = url.split("/").pop()?.split("?")[0] || `${item.id}`;
    document.body.appendChild(a);
    a.click();
    a.remove();
    setTimeout(() => URL.revokeObjectURL(blobUrl), 30000);
  } catch {
    window.open(url, "_blank", "noopener");
  }
}

const shortParams = (params = {}) =>
  Object.entries(params).filter(([k, v]) => !["prompt", "text", "script"].includes(k) && v !== null && v !== "" && !(Array.isArray(v) && v.length === 0));

// ── Small pieces ─────────────────────────────────────────────────────────────

const Chip = ({ children, tone }) => (
  <span
    className={`inline-flex items-center px-2 py-0.5 rounded-md text-[10px] font-semibold whitespace-nowrap ${
      tone === "accent" ? "bg-[#22d3ee]/10 text-[#22d3ee]" : tone === "warn" ? "bg-amber-400/10 text-amber-300" : "bg-white/5 text-white/60"
    }`}
  >
    {children}
  </span>
);

const StarIcon = ({ filled }) => (
  <svg width="16" height="16" viewBox="0 0 24 24" fill={filled ? "currentColor" : "none"} stroke="currentColor" strokeWidth="2" strokeLinejoin="round">
    <path d="M12 2l3.09 6.26L22 9.27l-5 4.87 1.18 6.88L12 17.77l-6.18 3.25L7 14.14 2 9.27l6.91-1.01L12 2z" />
  </svg>
);

const SearchIcon = () => (
  <svg width="15" height="15" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round">
    <circle cx="11" cy="11" r="7" />
    <path d="M21 21l-4.3-4.3" />
  </svg>
);

const CloseIcon = () => (
  <svg width="18" height="18" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round">
    <path d="M18 6L6 18M6 6l12 12" />
  </svg>
);

const CubeGlyph = () => (
  <svg width="34" height="34" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.6" strokeLinecap="round" strokeLinejoin="round">
    <path d="M21 16V8a2 2 0 0 0-1-1.73l-7-4a2 2 0 0 0-2 0l-7 4A2 2 0 0 0 3 8v8a2 2 0 0 0 1 1.73l7 4a2 2 0 0 0 2 0l7-4A2 2 0 0 0 21 16z" />
    <polyline points="3.27 6.96 12 12.01 20.73 6.96" />
    <line x1="12" y1="22.08" x2="12" y2="12" />
  </svg>
);

const AudioGlyph = () => (
  <svg width="28" height="28" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.8" strokeLinecap="round" strokeLinejoin="round">
    <path d="M9 18V5l12-2v13" />
    <circle cx="6" cy="18" r="3" />
    <circle cx="18" cy="16" r="3" />
  </svg>
);

function CopyBadge({ item }) {
  if (item.copyStatus === "done") return <Chip tone="accent">Saved</Chip>;
  if (item.copyStatus === "pending" || item.copyStatus === "copying") return <Chip>Saving…</Chip>;
  return <Chip tone="warn">CDN only</Chip>;
}

function Thumb({ item }) {
  const [broken, setBroken] = useState(false);
  if (broken) return <div className="w-full h-full flex items-center justify-center text-[11px] text-white/30 px-3 text-center">Preview unavailable</div>;
  if (item.kind === "image") return <img src={item.url} alt={item.title || item.prompt || ""} loading="lazy" onError={() => setBroken(true)} className="w-full h-full object-cover" />;
  if (item.kind === "video")
    return <video src={`${item.url}#t=0.1`} muted playsInline preload="metadata" onError={() => setBroken(true)} className="w-full h-full object-cover" />;
  if (item.kind === "model")
    return (
      <div className="w-full h-full flex flex-col items-center justify-center gap-1.5 text-[#22d3ee]/70 bg-gradient-to-br from-[#22d3ee]/[0.06] to-transparent">
        <CubeGlyph />
        <span className="text-[10px] text-white/40">3D model</span>
      </div>
    );
  return (
    <div className="w-full h-full flex flex-col items-center justify-center gap-2 text-[#22d3ee]/70 bg-gradient-to-br from-[#22d3ee]/[0.06] to-transparent">
      <AudioGlyph />
    </div>
  );
}

function ItemCard({ item, onOpen, onFavorite }) {
  return (
    <div className="group relative rounded-xl overflow-hidden border border-white/[0.06] bg-white/[0.02] hover:border-[#22d3ee]/40 transition-colors">
      <button type="button" onClick={onOpen} className="block w-full text-left">
        <div className="aspect-square bg-black/60 overflow-hidden">
          <Thumb item={item} />
        </div>
        <div className="p-2 space-y-1">
          <p className="text-[11px] text-white/80 truncate">{item.title || item.prompt || item.model}</p>
          <div className="flex items-center justify-between gap-1">
            <span className="text-[10px] text-white/35 truncate">{item.model}</span>
            <span className="text-[10px] text-white/30 shrink-0">{formatTime(item.createdAt)}</span>
          </div>
        </div>
      </button>
      <button
        type="button"
        onClick={onFavorite}
        aria-label={item.favorite ? "Remove from favorites" : "Add to favorites"}
        className={`absolute top-1.5 right-1.5 p-1.5 rounded-lg bg-black/60 backdrop-blur ${item.favorite ? "text-[#22d3ee]" : "text-white/50 opacity-100 sm:opacity-0 sm:group-hover:opacity-100"} hover:text-[#22d3ee]`}
      >
        <StarIcon filled={item.favorite} />
      </button>
      <span className="absolute top-1.5 left-1.5 px-1.5 py-0.5 rounded-md bg-black/60 text-[9px] font-bold uppercase tracking-wider text-white/70">{item.kind}</span>
    </div>
  );
}

// ── Viewer ───────────────────────────────────────────────────────────────────

function TagEditor({ tags, onChange }) {
  const [draft, setDraft] = useState("");
  const add = () => {
    const t = draft.trim();
    if (!t) return;
    if (!tags.some((x) => x.toLowerCase() === t.toLowerCase())) onChange([...tags, t]);
    setDraft("");
  };
  return (
    <div className="flex flex-wrap items-center gap-1.5">
      {tags.map((t) => (
        <span key={t} className="inline-flex items-center gap-1 pl-2 pr-1 py-0.5 rounded-md bg-white/5 text-[11px] text-white/75">
          {t}
          <button type="button" aria-label={`Remove tag ${t}`} onClick={() => onChange(tags.filter((x) => x !== t))} className="px-1 text-white/40 hover:text-white">
            ×
          </button>
        </span>
      ))}
      <input
        value={draft}
        onChange={(e) => setDraft(e.target.value)}
        onKeyDown={(e) => {
          if (e.key === "Enter" || e.key === ",") {
            e.preventDefault();
            add();
          }
        }}
        onBlur={add}
        maxLength={40}
        placeholder="Add tag"
        className="w-24 bg-transparent text-[11px] text-white placeholder:text-white/30 border-b border-white/10 focus:border-[#22d3ee]/60 focus:outline-none py-0.5"
      />
    </div>
  );
}

function HyperframesPanel({ item, media, onDone, onError }) {
  const [title, setTitle] = useState("");
  const [titleSubtitle, setTitleSubtitle] = useState("");
  const [endCard, setEndCard] = useState("");
  const [endSubtitle, setEndSubtitle] = useState("");
  const [captions, setCaptions] = useState("");
  const [keepAudio, setKeepAudio] = useState(true);
  const [busy, setBusy] = useState(false);
  const [result, setResult] = useState(null);
  const [error, setError] = useState(null);
  const [copied, setCopied] = useState(false);

  const run = async (format) => {
    setBusy(true);
    setError(null);
    try {
      const out = await exportHyperframes(item.id, {
        format,
        title,
        titleSubtitle,
        endCard,
        endSubtitle,
        captions,
        keepAudio,
        clipDuration: media.duration || undefined,
        width: media.width || undefined,
        height: media.height || undefined,
      });
      setResult(out);
      onDone?.(out);
    } catch (e) {
      setError(e.message);
      onError?.(e.message);
    } finally {
      setBusy(false);
    }
  };

  const command = result?.renderCommand || `cd <unzipped folder> && ${RENDER_COMMAND}`;
  const copyCommand = async () => {
    try {
      await navigator.clipboard.writeText(result?.renderCommand || RENDER_COMMAND);
      setCopied(true);
      setTimeout(() => setCopied(false), 1500);
    } catch {
      /* clipboard blocked */
    }
  };

  const field = "w-full rounded-lg bg-white/[0.04] border border-white/10 px-3 py-2 text-[12px] text-white placeholder:text-white/30 focus:outline-none focus:border-[#22d3ee]/60";
  return (
    <section className="rounded-xl border border-white/[0.08] bg-white/[0.02] p-3 space-y-3">
      <div>
        <h4 className="text-[12px] font-bold">Send to HyperFrames</h4>
        <p className="text-[11px] text-white/45 mt-0.5">
          A ready-to-render project: the clip full-frame at its aspect, optional title and end cards, and burned-in captions kept inside the safe zone.
        </p>
      </div>
      <div className="grid grid-cols-1 sm:grid-cols-2 gap-2">
        <input className={field} value={title} onChange={(e) => setTitle(e.target.value)} maxLength={200} placeholder="Title card (optional)" />
        <input className={field} value={titleSubtitle} onChange={(e) => setTitleSubtitle(e.target.value)} maxLength={300} placeholder="Title subtitle" disabled={!title.trim()} />
        <input className={field} value={endCard} onChange={(e) => setEndCard(e.target.value)} maxLength={200} placeholder="End card (optional)" />
        <input className={field} value={endSubtitle} onChange={(e) => setEndSubtitle(e.target.value)} maxLength={300} placeholder="End card subtitle" disabled={!endCard.trim()} />
      </div>
      <textarea
        className={`${field} min-h-[90px] font-mono text-[11px]`}
        value={captions}
        onChange={(e) => setCaptions(e.target.value)}
        placeholder={"Captions (optional): paste SRT/VTT, or plain text to spread over the clip\n\n1\n00:00:00,500 --> 00:00:02,000\nHello there"}
      />
      <label className="flex items-center gap-2 text-[12px] text-white/70">
        <input type="checkbox" checked={keepAudio} onChange={(e) => setKeepAudio(e.target.checked)} className="accent-[#22d3ee]" />
        Keep the clip&apos;s own audio
      </label>
      {!media.duration && <p className="text-[11px] text-amber-300/80">Waiting for the video to load so its length can be measured…</p>}
      <div className="flex flex-wrap gap-2">
        <button
          type="button"
          disabled={busy}
          onClick={() => run("zip")}
          className="px-3 py-2 rounded-lg bg-[#22d3ee] text-black text-[12px] font-bold hover:bg-[#67e8f9] disabled:opacity-50"
        >
          {busy ? "Building…" : "Download project (.zip)"}
        </button>
        <button
          type="button"
          disabled={busy || !item.remoteUrl}
          onClick={() => run("html")}
          title="One index.html that references the clip's CDN URL"
          className="px-3 py-2 rounded-lg bg-white/5 text-white/80 text-[12px] font-semibold hover:bg-white/10 disabled:opacity-40"
        >
          Single HTML
        </button>
      </div>
      {error && <p className="rounded-lg border border-red-500/20 bg-red-500/10 px-3 py-2 text-[12px] text-red-200 break-words">{error}</p>}
      <div className="space-y-1">
        <p className="text-[10px] font-bold uppercase tracking-wider text-white/40">Render it (unzip first)</p>
        <div className="flex items-start gap-2">
          <code className="flex-1 min-w-0 rounded-lg bg-black/50 border border-white/[0.06] px-2.5 py-2 text-[11px] text-[#22d3ee] break-all">{command}</code>
          <button type="button" onClick={copyCommand} className="shrink-0 px-2.5 py-2 rounded-lg bg-white/5 text-[11px] text-white/70 hover:bg-white/10">
            {copied ? "Copied" : "Copy"}
          </button>
        </div>
        {result && <p className="text-[11px] text-white/45">Saved {result.filename}. README.txt inside lists lint, preview and Docker render options.</p>}
      </div>
    </section>
  );
}

// Cast: an image with a title and the "cast" tag can be @mentioned by its
// title in Image and Video Studio prompts (packages/studio/src/cast/mentions.js).
// A cast video with the same title is that character's voice reference (the
// voice over a black screen), sent to Seedance 2.5 Reference as @VideoN.
function CastEditor({ item, title, onPatch }) {
  const kind = castKindFromTags(item.tags || []);
  const isVoice = item.kind === "video";
  const trust = item.kind === "image" ? trustOf(item) : null;
  const [notes, setNotes] = useState(item.notes || "");
  useEffect(() => setNotes(item.notes || ""), [item.id, item.notes]);
  const problem = kind ? castNameProblem(title) : null;
  const field = "w-full bg-white/[0.04] border border-white/[0.08] rounded-lg px-2.5 py-1.5 text-[12px] text-white placeholder:text-white/25 focus:outline-none focus:border-[#22d3ee]/50";
  return (
    <div>
      <p className="text-[10px] font-bold uppercase tracking-wider text-white/40 mb-1.5">Cast</p>
      <select
        value={kind || ""}
        onChange={(e) => onPatch({ tags: withCastTag(item.tags || [], e.target.value || null) })}
        className={field}
        aria-label="Cast role"
      >
        <option value="" className="bg-[#0a0a0b]">Not in the cast</option>
        {(isVoice ? ["character"] : CAST_KINDS).map((k) => (
          <option key={k} value={k} className="bg-[#0a0a0b]">{k.charAt(0).toUpperCase() + k.slice(1)}</option>
        ))}
      </select>
      {kind && isVoice && (
        <select
          value={registerFromTags(item.tags || []) || ""}
          onChange={(e) => onPatch({ tags: withRegisterTag(item.tags || [], e.target.value || null) })}
          className={`${field} mt-2`}
          aria-label="Voice register"
        >
          <option value="" className="bg-[#0a0a0b]">Default voice bed</option>
          {VOICE_REGISTERS.map((r) => <option key={r} value={r} className="bg-[#0a0a0b]">{r.charAt(0).toUpperCase() + r.slice(1)} bed</option>)}
        </select>
      )}
      {kind && (
        <div className="mt-2 space-y-1.5">
          {problem ? (
            <p className="text-[11px] text-amber-300/80">{problem}</p>
          ) : (
            <p className="text-[11px] text-white/45">
              {isVoice
                ? <>The voice of <span className="text-[#22d3ee]">@{title.trim()}</span>: on Seedance 2.5 Reference it goes along as a reference video and each of their lines asks for this voice. Give the face picture the same title.</>
                : <>Type <span className="text-[#22d3ee]">@{title.trim()}</span> in an Image or Video Studio prompt. Images with the same title are one cast member with several pictures; a cast video with the same title is their voice.</>}
            </p>
          )}
          {trust && <p className={`text-[11px] ${trust.state === "fresh" ? "text-emerald-300/80" : "text-amber-300/80"}`}>{trustNote(trust)}</p>}
          <textarea
            value={notes}
            onChange={(e) => setNotes(e.target.value)}
            onBlur={() => notes !== (item.notes || "") && onPatch({ notes })}
            maxLength={1000}
            rows={3}
            placeholder="What the prompt says about them, e.g. a woman in her forties, short grey hair, red wool coat"
            className={`${field} resize-y`}
          />
        </div>
      )}
    </div>
  );
}

// Makes a cast voice reference from this audio (or a video's sound): the
// server lays it over a black screen (ffmpeg, free) and saves it to the Library
// with the name as title and the cast tag. Use 12-15 s of clean speech in one
// register (packages/studio/src/cast/voice.js).
function CastVoiceMaker({ item, apiKey, onAdded }) {
  const [name, setName] = useState(item.title || "");
  const [register, setRegister] = useState("");
  const [busy, setBusy] = useState(false);
  const [message, setMessage] = useState(null);
  const problem = name.trim() ? castNameProblem(name) : null;
  const make = async () => {
    setBusy(true);
    setMessage(null);
    try {
      const remote = item.remoteUrl || item.url;
      const url = falFetchable(remote) ? remote : await libraryCopyUploader(apiKey)(item.localUrl || item.url);
      const res = await videoTool("voiceref", { url, name: name.trim(), register: register || undefined });
      const notes = [res.padded && "padded to 3 s", res.trimmed && `cut to ${VOICE_BED.maxSeconds} s`].filter(Boolean).join(", ");
      setMessage({ ok: true, text: `Saved the ${register ? `${register} ` : ""}voice of @${name.trim()} (${res.seconds} s${notes ? `, ${notes}` : ""}).` });
      if (res.item) onAdded?.(res.item);
    } catch (e) {
      setMessage({ ok: false, text: e.message });
    } finally {
      setBusy(false);
    }
  };
  const field = "w-full bg-white/[0.04] border border-white/[0.08] rounded-lg px-2.5 py-1.5 text-[12px] text-white placeholder:text-white/25 focus:outline-none focus:border-[#22d3ee]/50";
  return (
    <div>
      <p className="text-[10px] font-bold uppercase tracking-wider text-white/40 mb-1.5">Cast voice</p>
      <p className="text-[11px] text-white/45 mb-1.5">
        Turn this into a character's voice reference (the sound over a black screen, which locks a voice in Seedance far better than an audio reference). Best with {VOICE_BED.targetSeconds.join("-")} s of clean speech in one emotional register; longer clips are cut at {VOICE_BED.maxSeconds} s. Make a calm and an urgent bed if the character needs both.
      </p>
      <div className="flex gap-2">
        <input value={name} onChange={(e) => setName(e.target.value)} placeholder="Character name (the @name)" maxLength={40} className={field} />
        <select value={register} onChange={(e) => setRegister(e.target.value)} className={`${field} w-auto`} aria-label="Voice register" title="One emotional register per bed: a character may have a calm and an urgent bed">
          <option value="" className="bg-[#0a0a0b]">Default</option>
          {VOICE_REGISTERS.map((r) => <option key={r} value={r} className="bg-[#0a0a0b]">{r}</option>)}
        </select>
        <button type="button" disabled={busy || !name.trim() || Boolean(problem)} onClick={make} className="shrink-0 px-3 py-1.5 rounded-lg bg-[#22d3ee]/15 text-[11px] font-semibold text-[#22d3ee] hover:bg-[#22d3ee]/25 disabled:opacity-40">
          {busy ? "Making…" : "Make voice"}
        </button>
      </div>
      {problem && <p className="mt-1 text-[11px] text-amber-300/80">{problem}</p>}
      {message && <p className={`mt-1 text-[11px] ${message.ok ? "text-emerald-300/80" : "text-amber-300/80"}`}>{message.text}</p>}
    </div>
  );
}

function Viewer({ item, apiKey, onClose, onChange, onAdded, onDeleted, onComplete, onError }) {
  const [title, setTitle] = useState(item.title || "");
  const [confirming, setConfirming] = useState(false);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState(null);
  const [media, setMedia] = useState({ duration: null, width: null, height: null });

  useEffect(() => {
    setTitle(item.title || "");
    setConfirming(false);
    setError(null);
    setMedia({ duration: null, width: null, height: null });
  }, [item.id]); // eslint-disable-line react-hooks/exhaustive-deps

  useEffect(() => {
    const onKey = (e) => e.key === "Escape" && onClose();
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [onClose]);

  const patch = async (p) => {
    setError(null);
    try {
      onChange(await updateLibraryItem(item.id, p));
    } catch (e) {
      setError(e.message);
    }
  };

  const remove = async () => {
    setBusy(true);
    setError(null);
    try {
      await deleteLibraryItem(item.id);
      onDeleted(item.id);
    } catch (e) {
      setError(e.message);
      onError?.(e.message);
      setBusy(false);
    }
  };

  const params = shortParams(item.params);
  return (
    <div className="fixed inset-0 z-50 flex items-stretch sm:items-center justify-center bg-black/80 backdrop-blur-sm sm:p-4" onClick={onClose}>
      <div
        role="dialog"
        aria-modal="true"
        aria-label="Library item"
        onClick={(e) => e.stopPropagation()}
        className="w-full sm:max-w-5xl max-h-full sm:max-h-[92vh] overflow-y-auto bg-[#0a0a0b] sm:rounded-2xl border border-white/[0.08] flex flex-col lg:flex-row"
      >
        <div className="shrink-0 lg:shrink lg:flex-1 lg:min-w-0 bg-black flex items-center justify-center min-h-[240px] relative">
          <button type="button" onClick={onClose} aria-label="Close" className="absolute top-2 right-2 z-10 p-2 rounded-lg bg-black/60 text-white/70 hover:text-white lg:hidden">
            <CloseIcon />
          </button>
          {item.kind === "image" && <img src={item.url} alt={item.title || item.prompt || ""} className="max-w-full max-h-[60vh] lg:max-h-[85vh] object-contain" />}
          {item.kind === "video" && (
            <video
              key={item.id}
              src={item.url}
              controls
              playsInline
              loop
              onLoadedMetadata={(e) => setMedia({ duration: e.currentTarget.duration, width: e.currentTarget.videoWidth, height: e.currentTarget.videoHeight })}
              className="max-w-full max-h-[60vh] lg:max-h-[85vh] object-contain"
            />
          )}
          {item.kind === "model" && isViewableModel(item.url) && (
            <div className="w-full h-[60vh] lg:h-[85vh]">
              <ModelViewer src={item.url} alt={item.title || item.prompt || "3D model"} className="w-full h-full" />
            </div>
          )}
          {item.kind === "model" && !isViewableModel(item.url) && (
            <div className="w-full p-6 flex flex-col items-center gap-3 text-center text-[#22d3ee]/70">
              <CubeGlyph />
              <p className="text-[12px] text-white/60 max-w-xs">{String(item.url).split(/[?#]/)[0].split(".").pop().toUpperCase()} file: open it in Blender, Unity or Unreal. Use Download below.</p>
            </div>
          )}
          {item.kind === "audio" && (
            <div className="w-full p-6 flex flex-col items-center gap-4 text-[#22d3ee]/70">
              <AudioGlyph />
              <audio src={item.url} controls className="w-full max-w-md" />
            </div>
          )}
        </div>

        <div className="w-full lg:w-[400px] shrink-0 p-4 space-y-4 lg:max-h-[92vh] lg:overflow-y-auto">
          <div className="flex items-start gap-2">
            <input
              value={title}
              onChange={(e) => setTitle(e.target.value)}
              onBlur={() => title !== (item.title || "") && patch({ title })}
              onKeyDown={(e) => e.key === "Enter" && e.currentTarget.blur()}
              maxLength={200}
              placeholder="Untitled"
              className="flex-1 min-w-0 bg-transparent text-[15px] font-bold text-white placeholder:text-white/30 focus:outline-none border-b border-transparent focus:border-[#22d3ee]/60"
            />
            <button type="button" onClick={() => patch({ favorite: !item.favorite })} aria-label="Toggle favorite" className={`p-1.5 rounded-lg ${item.favorite ? "text-[#22d3ee]" : "text-white/40 hover:text-white"}`}>
              <StarIcon filled={item.favorite} />
            </button>
            <button type="button" onClick={onClose} aria-label="Close" className="hidden lg:block p-1.5 rounded-lg text-white/50 hover:text-white">
              <CloseIcon />
            </button>
          </div>

          <div className="flex flex-wrap gap-1.5">
            <Chip tone="accent">{item.model}</Chip>
            <Chip>{item.kind}</Chip>
            <CopyBadge item={item} />
            {item.bytes ? <Chip>{formatBytes(item.bytes)}</Chip> : null}
          </div>

          {item.prompt && (
            <div>
              <p className="text-[10px] font-bold uppercase tracking-wider text-white/40 mb-1">Prompt</p>
              <p className="text-[12px] text-white/80 whitespace-pre-wrap break-words max-h-40 overflow-y-auto">{item.prompt}</p>
            </div>
          )}

          <dl className="grid grid-cols-[auto,1fr] gap-x-3 gap-y-1 text-[11px]">
            <dt className="text-white/40">Created</dt>
            <dd className="text-white/75">{formatTime(item.createdAt)}</dd>
            <dt className="text-white/40">Est. cost</dt>
            <dd className="text-white/75" title={item.estimateBasis || ""}>
              {item.estimateUsd === null || item.estimateUsd === undefined ? "unpriced" : formatUsd(item.estimateUsd)}
              {item.estimateBasis ? <span className="block text-white/35 break-words">{item.estimateBasis}</span> : null}
            </dd>
            {item.actualUsd !== null && item.actualUsd !== undefined && (
              <>
                <dt className="text-white/40">Billed</dt>
                <dd className="text-white/75">{formatUsd(item.actualUsd)} <span className="text-white/35">(from the backend&apos;s token count)</span></dd>
              </>
            )}
            {params.map(([k, v]) => (
              <FragmentRow key={k} label={k.replace(/_/g, " ")} value={Array.isArray(v) ? `${v.length} item${v.length === 1 ? "" : "s"}` : typeof v === "object" ? JSON.stringify(v) : String(v)} />
            ))}
          </dl>

          <div>
            <p className="text-[10px] font-bold uppercase tracking-wider text-white/40 mb-1.5">Tags</p>
            <TagEditor tags={item.tags || []} onChange={(tags) => patch({ tags })} />
          </div>

          {(item.kind === "image" || item.kind === "video") && <CastEditor item={item} title={title} onPatch={patch} />}
          {(item.kind === "audio" || (item.kind === "video" && !castKindFromTags(item.tags || []))) && <CastVoiceMaker item={item} apiKey={apiKey} onAdded={onAdded} />}

          {item.copyStatus === "error" || item.copyStatus === "skipped" ? (
            <p className="text-[11px] text-amber-300/80 break-words">
              Not saved locally{item.copyError ? `: ${item.copyError}` : ""}. The CDN link may expire.{" "}
              {item.copyStatus === "error" && (
                <button type="button" onClick={() => patch({ retryCopy: true })} className="underline hover:text-amber-200">
                  Retry
                </button>
              )}
            </p>
          ) : null}

          <div className="flex flex-wrap gap-2">
            <button type="button" onClick={() => downloadItem(item)} className="px-3 py-2 rounded-lg bg-white/5 text-[12px] font-semibold text-white/85 hover:bg-white/10">
              Download
            </button>
            {["video", "image", "audio"].includes(item.kind) && (
              <button
                type="button"
                title={item.kind === "audio" ? "Use as the music bed in Assemble" : "Add to the Assemble timeline"}
                onClick={() => {
                  sendToStudio("assemble", item.kind === "audio"
                    ? { music: { url: item.url, itemId: item.id, name: item.title || item.model }, from: "the Library" }
                    : { segments: [{ type: item.kind === "image" ? "still" : "clip", url: item.url, itemId: item.id, name: item.title || item.model }], from: "the Library" });
                  onClose();
                }}
                className="px-3 py-2 rounded-lg bg-white/5 text-[12px] font-semibold text-white/85 hover:bg-white/10"
              >
                {item.kind === "audio" ? "Use in Assemble" : "Add to Assemble"}
              </button>
            )}
            {!confirming ? (
              <button type="button" onClick={() => setConfirming(true)} className="px-3 py-2 rounded-lg bg-white/5 text-[12px] font-semibold text-red-300/80 hover:bg-red-500/10">
                Delete
              </button>
            ) : (
              <div className="w-full rounded-lg border border-red-500/20 bg-red-500/[0.06] p-2.5 space-y-2">
                <p className="text-[11px] text-red-200/90">Delete this item and its local copy? Nothing is deleted on fal, and its cost stays in the spend history.</p>
                <div className="flex gap-2">
                  <button type="button" disabled={busy} onClick={remove} className="px-3 py-1.5 rounded-lg bg-red-500/80 text-white text-[12px] font-bold hover:bg-red-500 disabled:opacity-50">
                    {busy ? "Deleting…" : "Delete"}
                  </button>
                  <button type="button" onClick={() => setConfirming(false)} className="px-3 py-1.5 rounded-lg bg-white/5 text-[12px] text-white/70 hover:bg-white/10">
                    Cancel
                  </button>
                </div>
              </div>
            )}
          </div>

          {error && <p className="rounded-lg border border-red-500/20 bg-red-500/10 px-3 py-2 text-[12px] text-red-200 break-words">{error}</p>}

          {item.kind === "video" && (
            <HyperframesPanel
              item={item}
              media={media}
              onDone={(out) => onComplete?.({ type: "hyperframes", url: item.url, model: item.model, prompt: item.prompt, filename: out.filename })}
              onError={onError}
            />
          )}
        </div>
      </div>
    </div>
  );
}

const FragmentRow = ({ label, value }) => (
  <>
    <dt className="text-white/40 capitalize">{label}</dt>
    <dd className="text-white/75 break-words">{value}</dd>
  </>
);

// ── Spend panel ──────────────────────────────────────────────────────────────

const modelOptions = Object.values(gatewayModels)
  .map((m) => ({ endpoint: m.endpoint, name: m.name }))
  .sort((a, b) => a.name.localeCompare(b.name) || a.endpoint.localeCompare(b.endpoint));

function Estimator({ spend }) {
  const [endpoint, setEndpoint] = useState(modelOptions[0]?.endpoint || "");
  const [values, setValues] = useState({});
  const model = gatewayModels[endpoint];
  const controls = useMemo(
    () => Object.values(model?.inputs || {}).filter((i) => ["resolution", "duration", "duration_seconds", "aspect_ratio", "quality", "music_length_ms"].includes(i.name)),
    [model]
  );
  useEffect(() => setValues({}), [endpoint]);
  const params = useMemo(() => {
    const p = {};
    for (const c of controls) {
      const v = values[c.name] ?? c.default;
      if (v !== undefined && v !== "") p[c.name] = v;
    }
    return p;
  }, [controls, values]);
  const estimate = useMemo(() => estimateLocally(endpoint, params), [endpoint, params]);
  const fit = spend ? fitsCaps(estimate, spend) : null;
  const field = "w-full rounded-lg bg-white/[0.04] border border-white/10 px-2.5 py-2 text-[12px] text-white focus:outline-none focus:border-[#22d3ee]/60";

  return (
    <section className="rounded-xl border border-white/[0.08] bg-white/[0.02] p-3 space-y-3">
      <h4 className="text-[12px] font-bold">Estimate a request</h4>
      <select value={endpoint} onChange={(e) => setEndpoint(e.target.value)} className={field}>
        {modelOptions.map((m) => (
          <option key={m.endpoint} value={m.endpoint} className="bg-[#0a0a0b]">
            {m.name} ({m.endpoint})
          </option>
        ))}
      </select>
      {controls.length > 0 && (
        <div className="grid grid-cols-2 gap-2">
          {controls.map((c) => (
            <label key={c.name} className="space-y-1">
              <span className="block text-[10px] font-bold uppercase tracking-wider text-white/40">{c.title || c.name}</span>
              {Array.isArray(c.enum) ? (
                <select value={values[c.name] ?? c.default ?? ""} onChange={(e) => setValues((v) => ({ ...v, [c.name]: e.target.value }))} className={field}>
                  {c.enum.map((opt) => (
                    <option key={String(opt)} value={opt} className="bg-[#0a0a0b]">
                      {String(opt)}
                    </option>
                  ))}
                </select>
              ) : (
                <input
                  type="number"
                  min={c.minValue}
                  max={c.maxValue}
                  step={c.step || 1}
                  value={values[c.name] ?? c.default ?? ""}
                  onChange={(e) => setValues((v) => ({ ...v, [c.name]: e.target.value }))}
                  className={field}
                />
              )}
            </label>
          ))}
        </div>
      )}
      <div className="flex items-baseline justify-between gap-2">
        <span className="text-[20px] font-bold tabular-nums">{estimate.usd === null ? "—" : formatUsd(estimate.usd)}</span>
        {fit && <Chip tone={fit.ok ? "accent" : "warn"}>{fit.ok ? "Fits today's caps" : "Would be refused"}</Chip>}
      </div>
      <p className="text-[11px] text-white/45 break-words">{estimate.usd === null ? estimate.reason || "No price on record for this model." : estimate.basis}</p>
      {fit?.reason && <p className="text-[11px] text-white/55">{fit.reason}</p>}
    </section>
  );
}

function SpendPanel({ spend, error, onRefresh }) {
  if (error) {
    return (
      <div className="p-4">
        <p className="rounded-lg border border-red-500/20 bg-red-500/10 px-3 py-2 text-[12px] text-red-200 break-words">{error}</p>
        <button type="button" onClick={onRefresh} className="mt-3 text-[12px] font-semibold text-[#22d3ee] hover:underline">
          Retry
        </button>
      </div>
    );
  }
  if (!spend) return <p className="p-6 text-[12px] text-white/40">Loading spend…</p>;
  const { caps, today, window: win } = spend;
  const cap = caps.dailyUsd;
  const pct = cap ? Math.min(100, (today.usd / cap) * 100) : 0;
  const maxDay = Math.max(0.0001, ...win.byDay.map((d) => d.usd || 0));
  return (
    <div className="max-w-3xl mx-auto px-4 sm:px-6 py-4 sm:py-6 space-y-5 pb-24">
      <section className="rounded-xl border border-white/[0.08] bg-white/[0.02] p-4 space-y-3">
        <div className="flex items-baseline justify-between gap-2">
          <h3 className="text-[13px] font-bold">Today (UTC {today.day})</h3>
          <button type="button" onClick={onRefresh} className="text-[11px] font-semibold text-white/50 hover:text-white">
            Refresh
          </button>
        </div>
        <div className="flex items-baseline gap-2">
          <span className="text-[28px] font-bold tabular-nums">{formatUsd(today.usd)}</span>
          <span className="text-[12px] text-white/45">{cap === null ? "no daily cap" : `of ${formatUsd(cap)} daily cap`}</span>
        </div>
        {cap !== null && (
          <div className="h-2 rounded-full bg-white/10 overflow-hidden">
            <div className={`h-full rounded-full ${pct >= 90 ? "bg-red-400" : pct >= 70 ? "bg-amber-300" : "bg-[#22d3ee]"}`} style={{ width: `${pct}%` }} />
          </div>
        )}
        <div className="flex flex-wrap gap-1.5">
          <Chip>{today.jobs} jobs</Chip>
          {today.remainingUsd !== null && <Chip tone="accent">{formatUsd(today.remainingUsd)} left</Chip>}
          <Chip>Max per request {caps.maxRequestUsd === null ? "none" : formatUsd(caps.maxRequestUsd)}</Chip>
          {today.failed > 0 && <Chip>{today.failed} failed (refunded)</Chip>}
          {today.unpriced > 0 && <Chip tone="warn">{today.unpriced} unpriced (not counted)</Chip>}
        </div>
        <p className="text-[11px] text-white/40">
          Amounts are the gateway&apos;s estimates at submit time, replaced by the billed amount where the backend reports one (BytePlus). Unknown-price models are {caps.unknownPrice === "block" ? "blocked" : "allowed and counted as $0"} (SPEND_UNKNOWN_PRICE={caps.unknownPrice}).
        </p>
        {today.byModel.length > 0 && <ModelTable rows={today.byModel} />}
      </section>

      <section className="rounded-xl border border-white/[0.08] bg-white/[0.02] p-4 space-y-3">
        <div className="flex items-baseline justify-between gap-2">
          <h3 className="text-[13px] font-bold">Last {win.days} days</h3>
          <span className="text-[13px] font-bold tabular-nums">{formatUsd(win.usd)}</span>
        </div>
        {win.byDay.length > 0 ? (
          <div className="flex items-end gap-[3px] h-20" aria-label="Spend per day">
            {win.byDay.map((d) => (
              <div key={d.day} title={`${d.day}: ${formatUsd(d.usd)} · ${d.jobs} jobs`} className="flex-1 min-w-[4px] max-w-[28px] rounded-t bg-[#22d3ee]/60 hover:bg-[#22d3ee]" style={{ height: `${Math.max(3, ((d.usd || 0) / maxDay) * 100)}%` }} />
            ))}
          </div>
        ) : (
          <p className="text-[12px] text-white/40">No jobs yet.</p>
        )}
        {win.byModel.length > 0 && <ModelTable rows={win.byModel} />}
      </section>

      <Estimator spend={spend} />
    </div>
  );
}

function ModelTable({ rows }) {
  return (
    <div className="overflow-x-auto">
      <table className="w-full text-[11px]">
        <thead>
          <tr className="text-white/35 text-left">
            <th className="font-semibold py-1 pr-2">Model</th>
            <th className="font-semibold py-1 px-2 text-right">Jobs</th>
            <th className="font-semibold py-1 pl-2 text-right">Spend</th>
          </tr>
        </thead>
        <tbody>
          {rows.map((r) => (
            <tr key={`${r.backend}:${r.endpoint}`} className="border-t border-white/[0.05]">
              <td className="py-1.5 pr-2 text-white/80">
                {r.model || r.endpoint}
                {r.unpriced > 0 && <span className="ml-1.5 text-amber-300/80">unpriced</span>}
              </td>
              <td className="py-1.5 px-2 text-right tabular-nums text-white/60">{r.jobs}</td>
              <td className="py-1.5 pl-2 text-right tabular-nums text-white/85">{formatUsd(r.usd)}</td>
            </tr>
          ))}
        </tbody>
      </table>
    </div>
  );
}

// ── Studio ───────────────────────────────────────────────────────────────────

export default function LibraryStudio({ apiKey, onGenerationComplete, onGenerationError }) { // eslint-disable-line no-unused-vars
  const [view, setView] = useState("assets");
  const [kind, setKind] = useState("");
  const [query, setQuery] = useState("");
  const [q, setQ] = useState("");
  const [model, setModel] = useState("");
  const [tag, setTag] = useState("");
  const [favorite, setFavorite] = useState(false);
  const [from, setFrom] = useState("");
  const [to, setTo] = useState("");
  const [showFilters, setShowFilters] = useState(false);

  const [items, setItems] = useState([]);
  const [total, setTotal] = useState(0);
  const [nextOffset, setNextOffset] = useState(null);
  const [facets, setFacets] = useState(null);
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState(null);
  const [openId, setOpenId] = useState(null);

  const [spend, setSpend] = useState(null);
  const [spendError, setSpendError] = useState(null);
  const requestSeq = useRef(0);

  // Debounced search.
  useEffect(() => {
    const t = setTimeout(() => setQ(query.trim()), 300);
    return () => clearTimeout(t);
  }, [query]);

  const filters = useMemo(() => ({ kind, q, model, tag, favorite, from, to }), [kind, q, model, tag, favorite, from, to]);

  const load = useCallback(
    async (offset = 0) => {
      const seq = ++requestSeq.current;
      setLoading(true);
      setError(null);
      try {
        const res = await listLibrary({ ...filters, limit: PAGE, offset, facets: offset === 0 });
        if (seq !== requestSeq.current) return;
        setItems((prev) => (offset === 0 ? res.items : [...prev, ...res.items.filter((i) => !prev.some((p) => p.id === i.id))]));
        setTotal(res.total);
        setNextOffset(res.nextOffset);
        if (res.facets) setFacets(res.facets);
      } catch (e) {
        if (seq === requestSeq.current) setError(e.message);
      } finally {
        if (seq === requestSeq.current) setLoading(false);
      }
    },
    [filters]
  );

  useEffect(() => {
    load(0);
  }, [load]);

  const loadSpend = useCallback(async () => {
    setSpendError(null);
    try {
      setSpend(await getSpend());
    } catch (e) {
      setSpendError(e.message);
    }
  }, []);

  useEffect(() => {
    loadSpend();
  }, [loadSpend]);

  // Items still being copied to the server: re-read just those every few seconds.
  const copyingIds = items.filter((i) => i.copyStatus === "pending" || i.copyStatus === "copying").map((i) => i.id).slice(0, 12).join(",");
  useEffect(() => {
    if (!copyingIds || view !== "assets") return undefined;
    const t = setInterval(async () => {
      for (const id of copyingIds.split(",")) {
        try {
          const fresh = await getLibraryItem(id);
          setItems((prev) => prev.map((i) => (i.id === id ? fresh : i)));
        } catch {
          /* deleted or offline: the next full load sorts it out */
        }
      }
    }, 6000);
    return () => clearInterval(t);
  }, [copyingIds, view]);

  const replaceItem = (item) => setItems((prev) => prev.map((i) => (i.id === item.id ? item : i)));
  const toggleFavorite = async (item) => {
    replaceItem({ ...item, favorite: !item.favorite });
    try {
      replaceItem(await updateLibraryItem(item.id, { favorite: !item.favorite }));
    } catch (e) {
      replaceItem(item);
      onGenerationError?.(e.message);
    }
  };

  const openItem = items.find((i) => i.id === openId) || null;
  const activeFilters = [model, tag, favorite, from, to].filter(Boolean).length;
  const field = "w-full rounded-lg bg-white/[0.04] border border-white/10 px-2.5 py-2 text-[12px] text-white focus:outline-none focus:border-[#22d3ee]/60";
  const resetFilters = () => {
    setModel("");
    setTag("");
    setFavorite(false);
    setFrom("");
    setTo("");
  };

  return (
    <div className="w-full h-full flex flex-col bg-[#030303] text-white overflow-hidden">
      {/* ── Header ── */}
      <header className="shrink-0 border-b border-white/[0.06] bg-[#0a0a0b] px-4 pt-3 pb-3 space-y-3">
        <div className="flex items-center justify-between gap-3">
          <div className="flex items-baseline gap-2 min-w-0">
            <h2 className="text-[15px] font-bold tracking-tight">Library</h2>
            <span className="text-[11px] text-white/35 truncate">{view === "assets" ? `${total} item${total === 1 ? "" : "s"}` : "spend"}</span>
          </div>
          <div className="flex rounded-lg bg-white/5 p-0.5 shrink-0">
            {[
              ["assets", "Assets"],
              ["spend", spend?.today ? `Spend · ${formatUsd(spend.today.usd)}` : "Spend"],
            ].map(([id, label]) => (
              <button
                key={id}
                type="button"
                onClick={() => {
                  setView(id);
                  if (id === "spend") loadSpend();
                }}
                className={`px-3 py-1.5 rounded-md text-[11px] font-semibold transition-colors whitespace-nowrap ${view === id ? "bg-[#22d3ee] text-black" : "text-white/60 hover:text-white"}`}
              >
                {label}
              </button>
            ))}
          </div>
        </div>

        {view === "assets" && (
          <>
            <div className="flex gap-2">
              <label className="flex-1 min-w-0 flex items-center gap-2 rounded-lg bg-white/[0.04] border border-white/10 px-3 py-2 text-white/40 focus-within:border-[#22d3ee]/60">
                <SearchIcon />
                <input
                  type="search"
                  value={query}
                  onChange={(e) => setQuery(e.target.value)}
                  placeholder="Search prompts, titles, models…"
                  className="flex-1 min-w-0 bg-transparent text-[13px] text-white placeholder:text-white/30 focus:outline-none"
                />
              </label>
              <button
                type="button"
                onClick={() => setShowFilters((s) => !s)}
                className={`shrink-0 px-3 rounded-lg text-[12px] font-semibold ${showFilters || activeFilters ? "bg-[#22d3ee]/10 text-[#22d3ee]" : "bg-white/5 text-white/60 hover:text-white"}`}
              >
                Filters{activeFilters ? ` · ${activeFilters}` : ""}
              </button>
            </div>
            <div className="flex gap-1.5 overflow-x-auto">
              {KINDS.map((k) => (
                <button
                  key={k.id || "all"}
                  type="button"
                  onClick={() => setKind(k.id)}
                  className={`px-3 py-1.5 rounded-full text-[11px] font-semibold transition-colors whitespace-nowrap ${kind === k.id ? "bg-[#22d3ee] text-black" : "bg-white/5 text-white/60 hover:bg-white/10 hover:text-white"}`}
                >
                  {k.label}
                </button>
              ))}
              <button
                type="button"
                onClick={() => setFavorite((f) => !f)}
                className={`flex items-center gap-1 px-3 py-1.5 rounded-full text-[11px] font-semibold whitespace-nowrap ${favorite ? "bg-[#22d3ee] text-black" : "bg-white/5 text-white/60 hover:bg-white/10 hover:text-white"}`}
              >
                <StarIcon filled={favorite} /> Favorites
              </button>
            </div>
            {showFilters && (
              <div className="grid grid-cols-2 sm:grid-cols-4 gap-2">
                <label className="space-y-1">
                  <span className="block text-[10px] font-bold uppercase tracking-wider text-white/40">Model</span>
                  <select value={model} onChange={(e) => setModel(e.target.value)} className={field}>
                    <option value="" className="bg-[#0a0a0b]">All models</option>
                    {(facets?.models || []).map((m) => (
                      <option key={m.endpoint} value={m.endpoint} className="bg-[#0a0a0b]">
                        {m.model || m.endpoint} ({m.count})
                      </option>
                    ))}
                  </select>
                </label>
                <label className="space-y-1">
                  <span className="block text-[10px] font-bold uppercase tracking-wider text-white/40">Tag</span>
                  <select value={tag} onChange={(e) => setTag(e.target.value)} className={field}>
                    <option value="" className="bg-[#0a0a0b]">Any tag</option>
                    {(facets?.tags || []).map((t) => (
                      <option key={t.tag} value={t.tag} className="bg-[#0a0a0b]">
                        {t.tag} ({t.count})
                      </option>
                    ))}
                  </select>
                </label>
                <label className="space-y-1">
                  <span className="block text-[10px] font-bold uppercase tracking-wider text-white/40">From (UTC)</span>
                  <input type="date" value={from} onChange={(e) => setFrom(e.target.value)} className={field} />
                </label>
                <label className="space-y-1">
                  <span className="block text-[10px] font-bold uppercase tracking-wider text-white/40">To (UTC)</span>
                  <input type="date" value={to} onChange={(e) => setTo(e.target.value)} className={field} />
                </label>
                {activeFilters > 0 && (
                  <button type="button" onClick={resetFilters} className="col-span-2 sm:col-span-4 justify-self-start text-[11px] font-semibold text-white/50 hover:text-white">
                    Clear filters
                  </button>
                )}
              </div>
            )}
          </>
        )}
      </header>

      {/* ── Body ── */}
      <main className="flex-1 overflow-y-auto min-h-0">
        {view === "spend" ? (
          <SpendPanel spend={spend} error={spendError} onRefresh={loadSpend} />
        ) : (
          <div className="px-3 sm:px-4 py-4 pb-24">
            {error && (
              <div className="mb-4 rounded-lg border border-red-500/20 bg-red-500/10 px-3 py-2 text-[12px] text-red-200 break-words">
                {error}{" "}
                <button type="button" onClick={() => load(0)} className="underline">
                  Retry
                </button>
              </div>
            )}
            {!error && !loading && items.length === 0 && (
              <div className="py-20 text-center px-6">
                <h3 className="text-[15px] font-semibold">{q || kind || activeFilters ? "Nothing matches" : "No generations yet"}</h3>
                <p className="text-[12px] text-white/45 mt-1 max-w-sm mx-auto">
                  {q || kind || activeFilters
                    ? "Try another search or clear the filters."
                    : "Everything generated in any studio, on any device, lands here and is copied to the server so it outlives the CDN link."}
                </p>
              </div>
            )}
            <div className="grid grid-cols-2 sm:grid-cols-3 lg:grid-cols-4 xl:grid-cols-5 2xl:grid-cols-6 gap-2 sm:gap-3">
              {items.map((item) => (
                <ItemCard key={item.id} item={item} onOpen={() => setOpenId(item.id)} onFavorite={() => toggleFavorite(item)} />
              ))}
            </div>
            {loading && <p className="text-center text-[12px] text-white/40 py-6">Loading…</p>}
            {!loading && nextOffset !== null && (
              <div className="flex justify-center pt-6">
                <button type="button" onClick={() => load(nextOffset)} className="px-4 py-2 rounded-lg bg-white/5 text-[12px] font-semibold text-white/75 hover:bg-white/10">
                  Load more ({total - items.length} left)
                </button>
              </div>
            )}
          </div>
        )}
      </main>

      {openItem && (
        <Viewer
          item={openItem}
          apiKey={apiKey}
          onClose={() => setOpenId(null)}
          onChange={replaceItem}
          onAdded={(added) => {
            setItems((prev) => [added, ...prev.filter((i) => i.id !== added.id)]);
            setTotal((t) => t + 1);
          }}
          onDeleted={(id) => {
            setItems((prev) => prev.filter((i) => i.id !== id));
            setTotal((t) => Math.max(0, t - 1));
            setOpenId(null);
          }}
          onComplete={onGenerationComplete}
          onError={onGenerationError}
        />
      )}
    </div>
  );
}

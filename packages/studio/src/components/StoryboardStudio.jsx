"use client";

// Storyboard studio: turns a plot or a scenario-writer branch map into
// storyboard panels (planned by Claude via /api/storyboard, or written by
// hand), draws each panel cheaply as line art from the character sheets,
// optionally renders a finished key frame, and animates any panel with an
// image-to-video model using it as the first frame.
// The logic lives in ../storyboard (no React); this file is the UI around it.

import { useState, useEffect, useMemo, useRef, useCallback } from "react";
import { generateImage, generateI2I, generateI2V, generateMarketingStudioAd, uploadFile, resumeRequest } from "../muapi.js";
import { useCast } from "./CastPromptTextarea.jsx";
import { refUrls } from "../cast/mentions.js";
import { libraryCopyUploader } from "../cast/upload.js";
import { trustNote } from "../cast/voice.js";
import { voiceRegisters } from "../cast/reference.js";
import { sendToStudio } from "../handoff.js";
import { segmentsFromStoryboard } from "../assemble.js";
import { i2vModels, referenceModels, getI2IModelById, getI2VModelById, getDurationsForI2VModel, getResolutionsForI2VModel } from "../models.js";
import { SHOTS, ANGLES, MOVES, LENSES, ASPECTS, validateStoryboard, animatePrompt } from "../storyboard/schema.js";
import {
  checkPlanner,
  estimatePlan,
  formatPlanEstimate,
  planStoryboard,
  normalizeStoryboard,
  newPanel,
  duplicatePanel,
  movePanel,
  groupProblems,
  boardGroups,
  parseJSONText,
  branchMapSummary,
  castToCharacters,
  mergeCast,
  pickSketchCall,
  buildRenderParams,
  buildAnimateParams,
  buildReferenceAnimateParams,
  storyboardCastMembers,
  isAnimateModel,
  REFERENCE_ANIMATE_MODEL,
  pickFirstFrame,
  estimateCost,
  formatUsd,
  COST_ESTIMATES,
  runPool,
  reviveMedia,
  panelsMissing,
  exportStoryboardJSON,
  exportShotlistCSV,
  parseStoryboardImport,
  RENDER_MODELS,
  DEFAULT_RENDER_MODEL,
  DEFAULT_ANIMATE_MODEL,
  MAX_PANELS_LIMIT,
} from "../storyboard/client.js";

const PERSIST_KEY = "hg_storyboard_studio_persistent";
const CONFIRM_OVER = 12; // drawing more panels than this asks first, with an estimate
const DRAW_CONCURRENCY = 2;

const DEFAULT_SETTINGS = {
  aspect_ratio: "16:9",
  panels_per_node: 2,
  max_panels: 24,
  renderModel: DEFAULT_RENDER_MODEL,
  animateModel: DEFAULT_ANIMATE_MODEL,
  animateResolution: "",
  animateDraft: false,
  animateVoiceRegister: "",
};

const LENS_LABEL = { 84: "84° wide", 63: "63° mod. wide", 47: "47° normal", 29: "29° tele" };
const KIND_LABEL = { sketch: "Sketch", frame: "Frame", video: "Video" };
const RUNNING_LABEL = { sketch: "Drawing…", frame: "Rendering frame…", video: "Animating…" };
const SOURCE_TABS = [
  { id: "plot", label: "Plot text" },
  { id: "branch", label: "Branch map" },
  { id: "import", label: "Import storyboard" },
];

const newUid = () => `c${Math.random().toString(36).slice(2, 9)}${Date.now().toString(36).slice(-4)}`;
const slug = (s) => String(s || "storyboard").toLowerCase().replace(/[^a-z0-9]+/g, "-").replace(/^-|-$/g, "").slice(0, 40) || "storyboard";
const cssAspect = (ar) => (ASPECTS.includes(ar) ? ar.replace(":", " / ") : "16 / 9");
const jobKey = (panelId, kind) => `${panelId}:${kind}`;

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
    console.warn("Storyboard save failed", err);
  }
}

function downloadText(filename, text, type) {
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

// ── Runtime ──────────────────────────────────────────────────────────────────
// Jobs live at module scope so a drawing run keeps going (and recording
// results) when the user switches to another studio and back. While no
// StoryboardStudio is mounted, job updates are patched into localStorage.

const runtime = {
  apiKey: null,
  callbacks: {},
  listener: null,
  inflight: new Set(), // jobKey → still tracked by a promise in this tab
  drawRun: null, // { total, done, failed, stopped, finished }
};

function patchJob(panelId, kind, patch) {
  if (runtime.listener) return runtime.listener.job(panelId, kind, patch);
  const stored = readStored();
  if (!stored) return;
  const media = stored.media || {};
  const entry = media[panelId] || {};
  writeStored({ ...stored, media: { ...media, [panelId]: { ...entry, [kind]: { ...(entry[kind] || {}), ...patch } } } });
}

function emitDraw() {
  runtime.listener?.draw(runtime.drawRun);
}

// call(onRequestId) → Promise<{ url }>. meta: { model, prompt } of this job.
// resumeRequestId: re-checking a request submitted before a reload.
async function runJob(panelId, kind, meta, call, { resumeRequestId } = {}) {
  const key = jobKey(panelId, kind);
  runtime.inflight.add(key);
  patchJob(panelId, kind, {
    status: "running",
    error: null,
    requestId: resumeRequestId || null,
    pendingModel: meta.model,
    pendingPrompt: meta.prompt,
    startedAt: new Date().toISOString(),
  });
  try {
    const res = await call((requestId) => patchJob(panelId, kind, { requestId }));
    if (!res?.url) throw new Error("No output URL returned");
    patchJob(panelId, kind, { status: "done", url: res.url, model: meta.model, prompt: meta.prompt, finishedAt: new Date().toISOString() });
    runtime.callbacks.onGenerationComplete?.({ url: res.url, model: meta.model, prompt: meta.prompt, type: "storyboard" });
    return res;
  } catch (err) {
    const message = String(err?.message || err || "Generation failed").slice(0, 300);
    patchJob(panelId, kind, { status: "failed", error: message, finishedAt: new Date().toISOString() });
    runtime.callbacks.onGenerationError?.(`Panel ${panelId} ${KIND_LABEL[kind].toLowerCase()} failed: ${message}`.slice(0, 160));
    throw err;
  } finally {
    runtime.inflight.delete(key);
  }
}

function runSketch(panelId, sketch) {
  const generate = sketch.kind === "i2i" ? generateI2I : generateImage;
  return runJob(panelId, "sketch", { model: sketch.model, prompt: sketch.params.prompt }, (onRequestId) =>
    generate(runtime.apiKey, { ...sketch.params, onRequestId }));
}

// jobs: [{ panelId, sketch }] — calls are built up front, so the run doesn't
// depend on the component staying mounted.
async function drawMany(jobs) {
  if (runtime.drawRun && !runtime.drawRun.finished) return;
  runtime.drawRun = { total: jobs.length, done: 0, failed: 0, stopped: false, finished: false };
  emitDraw();
  await runPool(jobs, DRAW_CONCURRENCY, async (job) => {
    try {
      await runSketch(job.panelId, job.sketch);
      runtime.drawRun.done++;
    } catch {
      runtime.drawRun.failed++;
    }
    emitDraw();
  }, { shouldStop: () => runtime.drawRun.stopped });
  runtime.drawRun = { ...runtime.drawRun, finished: true };
  emitDraw();
}

// ── Small pieces ─────────────────────────────────────────────────────────────

const BTN = "px-3 py-1.5 rounded-lg text-xs font-semibold border transition-all disabled:opacity-40 disabled:cursor-not-allowed";
const BTN_GHOST = `${BTN} text-white/80 bg-white/[0.04] border-white/10 hover:bg-white/[0.08]`;
const BTN_PRIMARY = `${BTN} text-black bg-[#22d3ee] border-[#22d3ee]/20 hover:opacity-90 shadow-lg shadow-[#22d3ee]/20`;
const BTN_DANGER = `${BTN} text-red-300 bg-red-500/10 border-red-500/25 hover:bg-red-500/20`;
const LINK_BASE = "text-[11px] font-semibold disabled:opacity-30 disabled:cursor-not-allowed";
const LINK = `${LINK_BASE} text-white/55 hover:text-white`;
const LINK_ACCENT = `${LINK_BASE} text-[#22d3ee]/90 hover:text-[#22d3ee]`;
const INPUT = "w-full min-w-0 bg-[#030303] border border-white/10 rounded-lg px-2.5 py-1.5 text-xs text-white placeholder:text-white/25 focus:outline-none focus:border-[#22d3ee]/50";
const LABEL = "block text-[10px] font-semibold uppercase tracking-wide text-white/40 mb-1";

const STATUS_DOT = {
  running: "bg-[#22d3ee] animate-pulse",
  done: "bg-emerald-400",
  failed: "bg-red-400",
};

function Section({ title, right, children, className = "" }) {
  return (
    <section className={`bg-[#0a0a0b] border border-white/[0.08] rounded-2xl p-3 sm:p-4 min-w-0 ${className}`}>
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

function Badge({ children, tone = "plain", title }) {
  const tones = {
    plain: "text-white/70 bg-white/[0.05] border-white/10",
    accent: "text-[#22d3ee] bg-[#22d3ee]/10 border-[#22d3ee]/25",
    warn: "text-amber-200 bg-amber-400/10 border-amber-400/25",
  };
  return (
    <span title={title} className={`inline-block px-1.5 py-0.5 rounded border text-[10px] font-semibold whitespace-nowrap ${tones[tone]}`}>
      {children}
    </span>
  );
}

function Modal({ onClose, children, wide = false }) {
  return (
    <div className="fixed inset-0 z-50 bg-black/70 backdrop-blur-sm flex items-start sm:items-center justify-center p-2 sm:p-4 overflow-y-auto" onClick={onClose}>
      <div
        className={`w-full ${wide ? "max-w-2xl" : "max-w-md"} bg-[#0a0a0b] border border-white/10 rounded-2xl p-4 sm:p-5 shadow-2xl my-auto max-h-[96vh] overflow-y-auto custom-scrollbar`}
        onClick={(e) => e.stopPropagation()}
      >
        {children}
      </div>
    </div>
  );
}

// A select that keeps an out-of-vocabulary value visible (flagged) instead of
// silently replacing it.
function VocabSelect({ value, options, onChange, format = (v) => v }) {
  const known = options.some((o) => String(o) === String(value));
  return (
    <select className={INPUT} value={String(value ?? "")} onChange={(e) => onChange(e.target.value)}>
      {!known && <option value={String(value ?? "")}>{String(value ?? "") || "—"} (not allowed)</option>}
      {options.map((o) => <option key={o} value={String(o)}>{format(o)}</option>)}
    </select>
  );
}

// ── Panel card ───────────────────────────────────────────────────────────────

function PanelCard({ panel, entry = {}, aspect, problems = [], view, onView, onDraw, onRender, onAnimate, onEdit, onMove, onDuplicate, onDelete, isFirst, isLast, fileBase }) {
  const kinds = ["sketch", "frame", "video"].filter((k) => entry[k]);
  const withUrl = kinds.filter((k) => entry[k]?.url);
  const shown = withUrl.includes(view) ? view : withUrl.includes("sketch") ? "sketch" : withUrl[0] || null;
  const runningKind = shown && entry[shown]?.status === "running" ? shown : !shown ? kinds.find((k) => entry[k]?.status === "running") : null;
  const sketchBusy = entry.sketch?.status === "running";
  const frameBusy = entry.frame?.status === "running";
  const videoBusy = entry.video?.status === "running";
  const errors = kinds.filter((k) => entry[k]?.status === "failed").map((k) => ({ kind: k, error: entry[k].error }));

  return (
    <article className="bg-[#030303] border border-white/[0.08] rounded-xl overflow-hidden flex flex-col min-w-0">
      <div className="relative w-full bg-white/[0.03]" style={{ aspectRatio: cssAspect(aspect) }}>
        {shown === "video" ? (
          <video src={entry.video.url} className="absolute inset-0 w-full h-full object-contain bg-black" controls playsInline preload="metadata" />
        ) : shown ? (
          <a href={entry[shown].url} target="_blank" rel="noreferrer">
            <img src={entry[shown].url} alt={`${panel.id} ${shown}`} className="absolute inset-0 w-full h-full object-cover bg-white" loading="lazy" />
          </a>
        ) : (
          <div className="absolute inset-0 flex flex-col items-center justify-center gap-1 p-3 text-center border-b border-dashed border-white/10">
            <span className="text-lg font-bold text-white/20">{panel.id}</span>
            <span className="text-[10px] text-white/25">{panel.shot} · not drawn yet</span>
          </div>
        )}
        {runningKind && (
          <div className="absolute inset-0 bg-black/60 flex flex-col items-center justify-center gap-1 p-2 text-center pointer-events-none">
            <span className="w-5 h-5 border-2 border-[#22d3ee]/30 border-t-[#22d3ee] rounded-full animate-spin" />
            <span className="text-[11px] text-[#22d3ee] font-semibold">{RUNNING_LABEL[runningKind]}</span>
            {entry[runningKind].requestId && <span className="text-[9px] text-white/40 max-w-full truncate">req {entry[runningKind].requestId}</span>}
          </div>
        )}
      </div>

      <div className="p-2.5 flex flex-col gap-2 min-w-0">
        <div className="flex flex-wrap items-center gap-1.5">
          <span className="text-xs font-bold">{panel.id}</span>
          {kinds.map((k) => (
            <button
              key={k}
              type="button"
              disabled={!entry[k]?.url}
              onClick={() => onView(k)}
              className={`flex items-center gap-1 px-1.5 py-0.5 rounded border text-[10px] font-semibold transition-all ${shown === k ? "border-[#22d3ee]/40 text-[#22d3ee] bg-[#22d3ee]/10" : "border-white/10 text-white/50 hover:text-white"} disabled:cursor-default`}
              title={entry[k]?.status === "failed" ? entry[k].error : entry[k]?.status}
            >
              <span className={`w-1.5 h-1.5 rounded-full ${STATUS_DOT[entry[k]?.status] || "bg-white/30"}`} />
              {KIND_LABEL[k]}
            </button>
          ))}
          <span className="ml-auto text-[10px] text-white/35">{panel.duration_sec}s</span>
        </div>

        <div className="flex flex-wrap gap-1">
          <Badge tone="accent">{panel.shot}</Badge>
          <Badge>{panel.angle}</Badge>
          <Badge title="Horizontal field of view">{LENS_LABEL[panel.lens] || `${panel.lens}°`}</Badge>
          <Badge>{panel.move}</Badge>
        </div>

        {panel.action && <p className="text-[11px] text-white/80 leading-snug break-words">{panel.action}</p>}

        {panel.characters.length > 0 && (
          <ul className="flex flex-col gap-0.5">
            {panel.characters.map((c, i) => (
              <li key={`${c.name}-${i}`} className="text-[10px] text-white/50 break-words">
                <span className="text-white/75 font-semibold">{c.name}</span>
                {[c.pose, c.expression].filter(Boolean).length > 0 && ` — ${[c.pose, c.expression].filter(Boolean).join(", ")}`}
              </li>
            ))}
          </ul>
        )}

        {panel.dialogue.length > 0 && (
          <div className="flex flex-col gap-1 border-l-2 border-[#22d3ee]/30 pl-2">
            {panel.dialogue.map((d, i) => (
              <p key={i} className="text-[11px] leading-snug break-words">
                <span className="text-[10px] font-bold uppercase tracking-wide text-[#22d3ee]/80 mr-1">{d.speaker || "—"}</span>
                <span className="text-white/85">“{d.line}”</span>
              </p>
            ))}
          </div>
        )}
        {panel.sfx && <p className="text-[10px] italic text-white/40 break-words">SFX: {panel.sfx}</p>}

        {problems.length > 0 && (
          <ul className="text-[10px] text-amber-200/90 bg-amber-400/[0.06] border border-amber-400/20 rounded-lg px-2 py-1">
            {problems.map((p) => <li key={p}>{p}</li>)}
          </ul>
        )}
        {errors.map(({ kind, error }) => (
          <p key={kind} className="text-[10px] text-red-300/90 break-words">
            {KIND_LABEL[kind]} failed: {error}
          </p>
        ))}

        <div className="flex flex-wrap gap-1.5 pt-1 border-t border-white/[0.06]">
          <button type="button" className={`${BTN} px-2 py-1 text-[11px] text-[#22d3ee] bg-[#22d3ee]/10 border-[#22d3ee]/25 hover:bg-[#22d3ee]/20`} onClick={onDraw} disabled={sketchBusy}>
            {entry.sketch?.url || entry.sketch?.status === "failed" ? "Redraw" : "Draw"}
          </button>
          <button type="button" className={`${BTN_GHOST} px-2 py-1 text-[11px]`} onClick={onRender} disabled={!entry.sketch?.url || frameBusy} title={entry.sketch?.url ? "Render a finished key frame from the sketch" : "Draw the panel first"}>
            {entry.frame?.url ? "Re-render" : "Render frame"}
          </button>
          <button type="button" className={`${BTN_GHOST} px-2 py-1 text-[11px]`} onClick={onAnimate} disabled={!entry.sketch?.url && !entry.frame?.url} title={entry.sketch?.url ? "Animate from this panel" : "Draw the panel first"}>
            {videoBusy ? "Animating…" : "Animate"}
          </button>
          <button type="button" className={`${BTN_GHOST} px-2 py-1 text-[11px]`} onClick={onEdit}>Edit</button>
        </div>
        <div className="flex flex-wrap items-center gap-3">
          <button type="button" className={LINK} onClick={() => onMove(-1)} disabled={isFirst} aria-label="Move panel up">↑ Up</button>
          <button type="button" className={LINK} onClick={() => onMove(1)} disabled={isLast} aria-label="Move panel down">↓ Down</button>
          <button type="button" className={LINK} onClick={onDuplicate}>Duplicate</button>
          {entry.video?.url && <button type="button" className={LINK_ACCENT} onClick={() => downloadFile(entry.video.url, `${fileBase}-${panel.id}.mp4`)}>Download video</button>}
          <button type="button" className="text-[11px] font-semibold text-red-300/70 hover:text-red-300 ml-auto" onClick={onDelete}>Delete</button>
        </div>
      </div>
    </article>
  );
}

// ── Panel editor ─────────────────────────────────────────────────────────────

function PanelEditor({ panel, castNames, problems, busy, onChange, onRename, onClose, onDuplicate, onDelete }) {
  const [idDraft, setIdDraft] = useState(panel.id);
  const [idError, setIdError] = useState(null);
  useEffect(() => setIdDraft(panel.id), [panel.id]);

  const names = [...castNames, ...panel.characters.map((c) => c.name).filter((n) => !castNames.includes(n))];
  const inPanel = (name) => panel.characters.find((c) => c.name === name);
  const toggleCharacter = (name, on) =>
    onChange({ characters: on ? [...panel.characters, { name, pose: "", expression: "" }] : panel.characters.filter((c) => c.name !== name) });
  const setCharacter = (name, patch) => onChange({ characters: panel.characters.map((c) => (c.name === name ? { ...c, ...patch } : c)) });
  const setLine = (i, patch) => onChange({ dialogue: panel.dialogue.map((d, j) => (j === i ? { ...d, ...patch } : d)) });

  const commitId = () => {
    const next = idDraft.trim();
    if (next === panel.id) return setIdError(null);
    const err = onRename(next);
    setIdError(err);
    if (err) setIdDraft(panel.id);
  };

  return (
    <Modal onClose={onClose} wide>
      <div className="flex items-center justify-between gap-2 mb-4">
        <h3 className="text-base font-bold">Edit panel {panel.id}</h3>
        <button type="button" className="text-white/40 hover:text-white text-sm" onClick={onClose} aria-label="Close">✕</button>
      </div>

      {problems.length > 0 && (
        <ul className="mb-3 text-[11px] text-amber-200/90 bg-amber-400/[0.06] border border-amber-400/20 rounded-lg px-3 py-2">
          {problems.map((p) => <li key={p}>{p}</li>)}
        </ul>
      )}

      <div className="grid grid-cols-2 sm:grid-cols-3 gap-3">
        <label className="min-w-0">
          <span className={LABEL}>Panel id</span>
          <input className={INPUT} value={idDraft} disabled={busy} onChange={(e) => setIdDraft(e.target.value)} onBlur={commitId} onKeyDown={(e) => e.key === "Enter" && commitId()} />
          {idError && <span className="text-[10px] text-red-300">{idError}</span>}
        </label>
        <label className="min-w-0">
          <span className={LABEL}>Node id</span>
          <input className={INPUT} value={panel.node_id || ""} placeholder="e.g. N2 (optional)" onChange={(e) => onChange({ node_id: e.target.value.trim() || null })} />
        </label>
        <label className="min-w-0 col-span-2 sm:col-span-1">
          <span className={LABEL}>Scene</span>
          <input className={INPUT} value={panel.scene} placeholder="Short scene heading" onChange={(e) => onChange({ scene: e.target.value })} />
        </label>
        <label className="min-w-0">
          <span className={LABEL}>Shot</span>
          <VocabSelect value={panel.shot} options={SHOTS} onChange={(v) => onChange({ shot: v })} />
        </label>
        <label className="min-w-0">
          <span className={LABEL}>Angle</span>
          <VocabSelect value={panel.angle} options={ANGLES} onChange={(v) => onChange({ angle: v })} />
        </label>
        <label className="min-w-0">
          <span className={LABEL}>Camera move</span>
          <VocabSelect value={panel.move} options={MOVES} onChange={(v) => onChange({ move: v })} />
        </label>
        <label className="min-w-0">
          <span className={LABEL}>Lens (FOV)</span>
          <VocabSelect value={panel.lens} options={LENSES} format={(l) => LENS_LABEL[l] || `${l}°`} onChange={(v) => onChange({ lens: Number(v) })} />
        </label>
        <label className="min-w-0">
          <span className={LABEL}>Duration (4–15s)</span>
          <input
            type="number"
            min={4}
            max={15}
            step={1}
            className={INPUT}
            value={panel.duration_sec}
            onChange={(e) => onChange({ duration_sec: e.target.value === "" ? "" : Number(e.target.value) })}
          />
        </label>
        <label className="min-w-0 col-span-2 sm:col-span-1">
          <span className={LABEL}>SFX</span>
          <input className={INPUT} value={panel.sfx} placeholder="Sound note (optional)" onChange={(e) => onChange({ sfx: e.target.value })} />
        </label>
      </div>

      <div className="grid grid-cols-1 sm:grid-cols-2 gap-3 mt-3">
        <label className="min-w-0">
          <span className={LABEL}>Setting</span>
          <textarea className={`${INPUT} min-h-[64px]`} value={panel.setting} placeholder="Where, with light sources that exist in the scene" onChange={(e) => onChange({ setting: e.target.value })} />
        </label>
        <label className="min-w-0">
          <span className={LABEL}>Action</span>
          <textarea className={`${INPUT} min-h-[64px]`} value={panel.action} placeholder="What visibly happens (present tense, physical)" onChange={(e) => onChange({ action: e.target.value })} />
        </label>
      </div>

      <div className="mt-4">
        <span className={LABEL}>In frame</span>
        {names.length === 0 && <p className="text-[11px] text-white/30">Add cast members on the left to put them in panels.</p>}
        <div className="flex flex-col gap-2">
          {names.map((name) => {
            const c = inPanel(name);
            const outsideCast = !castNames.includes(name);
            return (
              <div key={name} className={`rounded-lg border p-2 ${c ? "border-[#22d3ee]/25 bg-[#22d3ee]/[0.04]" : "border-white/[0.06]"}`}>
                <label className="flex items-center gap-2 text-xs cursor-pointer">
                  <input type="checkbox" checked={Boolean(c)} onChange={(e) => toggleCharacter(name, e.target.checked)} className="accent-[#22d3ee]" />
                  <span className="font-semibold">{name}</span>
                  {outsideCast && <Badge tone="warn">not in cast</Badge>}
                </label>
                {c && (
                  <div className="grid grid-cols-1 sm:grid-cols-2 gap-2 mt-2">
                    <input className={INPUT} value={c.pose} placeholder="Pose (physical, drawable)" onChange={(e) => setCharacter(name, { pose: e.target.value })} />
                    <input className={INPUT} value={c.expression} placeholder="Expression" onChange={(e) => setCharacter(name, { expression: e.target.value })} />
                  </div>
                )}
              </div>
            );
          })}
        </div>
      </div>

      <div className="mt-4">
        <div className="flex items-center justify-between mb-1">
          <span className={LABEL}>Dialogue</span>
          <button type="button" className={LINK} onClick={() => onChange({ dialogue: [...panel.dialogue, { speaker: castNames[0] || "", line: "" }] })}>+ Add line</button>
        </div>
        <datalist id="storyboard-speakers">
          {names.map((n) => <option key={n} value={n} />)}
        </datalist>
        {panel.dialogue.length === 0 && <p className="text-[11px] text-white/30">No lines.</p>}
        <div className="flex flex-col gap-2">
          {panel.dialogue.map((d, i) => (
            <div key={i} className="flex flex-col sm:flex-row gap-2">
              <input className={`${INPUT} sm:w-32 sm:flex-none`} list="storyboard-speakers" value={d.speaker} placeholder="Speaker" onChange={(e) => setLine(i, { speaker: e.target.value })} />
              <div className="flex gap-2 flex-1 min-w-0">
                <input className={INPUT} value={d.line} placeholder="Line (spoken exactly)" onChange={(e) => setLine(i, { line: e.target.value })} />
                <button type="button" className="text-white/30 hover:text-red-300 text-xs px-1" aria-label="Remove line" onClick={() => onChange({ dialogue: panel.dialogue.filter((_, j) => j !== i) })}>✕</button>
              </div>
            </div>
          ))}
        </div>
      </div>

      <div className="flex flex-wrap justify-between gap-2 mt-5">
        <div className="flex gap-2">
          <button type="button" className={BTN_DANGER} onClick={onDelete} disabled={busy}>Delete</button>
          <button type="button" className={BTN_GHOST} onClick={onDuplicate}>Duplicate</button>
        </div>
        <button type="button" className={BTN_PRIMARY} onClick={onClose}>Done</button>
      </div>
    </Modal>
  );
}

// ── Animate dialog ───────────────────────────────────────────────────────────

function AnimateDialog({ panel, entry = {}, storyboard, cast = [], settings, setSettings, promptOverride, setPromptOverride, onGenerate, onClose, title }) {
  const firstFrame = pickFirstFrame(entry);
  const model = isAnimateModel(settings.animateModel) ? settings.animateModel : DEFAULT_ANIMATE_MODEL;
  // Seedance 2.5 Reference: the cast's faces and voices go along (storyboard/client.js).
  const isRef = model === REFERENCE_ANIMATE_MODEL;
  const refInputs = isRef ? referenceModels.find((m) => m.id === model)?.inputs : null;
  const info = isRef ? { name: "Seedance 2.5 Reference" } : getI2VModelById(model);
  const resolutions = isRef ? refInputs.resolution.enum : getResolutionsForI2VModel(model);
  const durations = isRef ? refInputs.duration.enum.filter((d) => typeof d === "number") : getDurationsForI2VModel(model);
  const prompt = promptOverride ?? animatePrompt(panel);
  const registers = isRef ? voiceRegisters(storyboardCastMembers(cast)) : [];
  let params = null;
  let plan = null;
  let paramError = null;
  try {
    if (isRef) ({ params, plan } = buildReferenceAnimateParams(panel, storyboard, { cast, firstFrameUrl: firstFrame.url, prompt, resolution: settings.animateResolution, draft: settings.animateDraft, register: settings.animateVoiceRegister || null }));
    else params = buildAnimateParams(panel, storyboard, { model, firstFrameUrl: firstFrame.url, prompt, resolution: settings.animateResolution });
  } catch (err) {
    paramError = err.message;
  }
  const video = entry.video;
  const running = video?.status === "running";

  return (
    <Modal onClose={onClose} wide>
      <div className="flex items-center justify-between gap-2 mb-4">
        <h3 className="text-base font-bold">Animate {panel.id}</h3>
        <button type="button" className="text-white/40 hover:text-white text-sm" onClick={onClose} aria-label="Close">✕</button>
      </div>

      <div className="grid grid-cols-1 sm:grid-cols-2 gap-4">
        <div className="min-w-0">
          <span className={LABEL}>First frame · {firstFrame.source === "frame" ? "rendered frame" : firstFrame.source === "sketch" ? "sketch" : "none"}</span>
          <div className="relative w-full rounded-lg overflow-hidden bg-white/[0.03] border border-white/10" style={{ aspectRatio: cssAspect(storyboard.aspect_ratio) }}>
            {firstFrame.url && <img src={firstFrame.url} alt="First frame" className="absolute inset-0 w-full h-full object-cover bg-white" />}
          </div>
          {firstFrame.note && (
            <p className={`mt-2 text-[11px] rounded-lg px-2 py-1.5 border ${firstFrame.source === "sketch" ? "text-amber-200 bg-amber-400/[0.06] border-amber-400/20" : "text-white/50 border-white/10"}`}>
              {firstFrame.note}
            </p>
          )}
        </div>

        <div className="min-w-0 flex flex-col gap-3">
          <label>
            <span className={LABEL}>Image-to-video model</span>
            <select className={INPUT} value={model} onChange={(e) => setSettings((s) => ({ ...s, animateModel: e.target.value }))}>
              {i2vModels.map((m) => <option key={m.id} value={m.id}>{m.name}{m.id === DEFAULT_ANIMATE_MODEL ? " (cheap drafts)" : ""}</option>)}
              <option value={REFERENCE_ANIMATE_MODEL}>Seedance 2.5 Reference · cast faces + voices</option>
            </select>
          </label>
          {isRef && (
            <label className="flex items-center gap-2 text-[11px] text-white/60">
              <input type="checkbox" checked={Boolean(settings.animateDraft)} onChange={(e) => setSettings((s) => ({ ...s, animateDraft: e.target.checked }))} />
              Draft (480p preview; finish at 1080p on fal within 7 days)
            </label>
          )}
          {isRef && registers.length > 0 && (
            <label>
              <span className={LABEL}>Voice bed</span>
              <select className={INPUT} value={settings.animateVoiceRegister || ""} onChange={(e) => setSettings((s) => ({ ...s, animateVoiceRegister: e.target.value }))}>
                <option value="">Default</option>
                {registers.map((r) => <option key={r} value={r}>{r}</option>)}
              </select>
            </label>
          )}
          {resolutions.length > 0 && (
            <label>
              <span className={LABEL}>Resolution</span>
              <select className={INPUT} value={params?.resolution || resolutions[0]} onChange={(e) => setSettings((s) => ({ ...s, animateResolution: e.target.value }))}>
                {resolutions.map((r) => <option key={r} value={r}>{r}</option>)}
              </select>
            </label>
          )}
          <ul className="text-[11px] text-white/50 flex flex-col gap-0.5">
            <li>
              Duration:{" "}
              {durations.length
                ? <span className="text-white/80">{params?.duration ?? "—"}s</span>
                : <span className="text-white/80">chosen by the model</span>}
              {durations.length > 0 && params?.duration !== panel.duration_sec && <span> (panel says {panel.duration_sec}s; {info?.name} allows {durations.join(", ")})</span>}
            </li>
            <li>
              Aspect:{" "}
              <span className="text-white/80">
                {params?.aspect_ratio ? (["auto", "adaptive"].includes(params.aspect_ratio) ? `${params.aspect_ratio} (follows the first frame)` : params.aspect_ratio) : "not an input on this model (follows the first frame)"}
              </span>
            </li>
          </ul>
        </div>
      </div>

      <label className="block mt-4">
        <div className="flex items-center justify-between mb-1">
          <span className={LABEL}>Prompt</span>
          {promptOverride != null && <button type="button" className={LINK} onClick={() => setPromptOverride(null)}>Reset to panel prompt</button>}
        </div>
        <textarea className={`${INPUT} min-h-[110px]`} value={prompt} onChange={(e) => setPromptOverride(e.target.value)} />
      </label>

      {isRef && (
        <div className="mt-2 text-[11px] text-white/50 flex flex-col gap-1">
          <p>
            The frame goes in as @Image1, a reference rather than a locked start frame
            {plan?.voices?.length ? `; voices: ${plan.voices.map((v) => `${v.name} ${v.handle}`).join(", ")}` : "; no character in this panel has a voice"}.
            Untested: whether Seedance 2.5 holds a frame and a voice reference together (a source says it rejects a start frame with audio).
          </p>
          {plan?.warnings?.map((w) => <p key={w} className="text-amber-300/80">{w}</p>)}
          {params?.prompt && (
            <details>
              <summary className="cursor-pointer text-white/40">Prompt as sent</summary>
              <pre className="whitespace-pre-wrap text-white/60 mt-1">{params.prompt}</pre>
            </details>
          )}
        </div>
      )}
      {paramError && <p className="mt-2 text-[11px] text-red-300">{paramError}</p>}
      {video?.status === "failed" && <p className="mt-2 text-[11px] text-red-300 break-words">Last attempt failed: {video.error}</p>}

      {video?.url && (
        <div className="mt-4">
          <span className={LABEL}>Result{video.model ? ` · ${getI2VModelById(video.model)?.name || (video.model === REFERENCE_ANIMATE_MODEL ? "Seedance 2.5 Reference" : video.model)}` : ""}</span>
          <video src={video.url} className="w-full rounded-lg bg-black" style={{ aspectRatio: cssAspect(storyboard.aspect_ratio) }} controls playsInline preload="metadata" />
          <div className="flex gap-3 mt-2">
            <button type="button" className={LINK} onClick={() => downloadFile(video.url, `${slug(title)}-${panel.id}.mp4`)}>Download</button>
            <a href={video.url} target="_blank" rel="noreferrer" className={LINK}>Open</a>
          </div>
        </div>
      )}

      <div className="flex flex-wrap justify-end gap-2 mt-5">
        <button type="button" className={BTN_GHOST} onClick={onClose}>Close</button>
        <button type="button" className={BTN_PRIMARY} disabled={!params || running} onClick={() => onGenerate(params)}>
          {running ? `Animating…${video?.requestId ? "" : " (submitting)"}` : video?.url ? "Animate again" : "Animate"}
        </button>
      </div>
    </Modal>
  );
}

// ── Main component ───────────────────────────────────────────────────────────

export default function StoryboardStudio({ apiKey, droppedFiles, onFilesHandled, onGenerationComplete, onGenerationError }) {
  const [hydrated, setHydrated] = useState(false);
  const [sourceTab, setSourceTab] = useState("plot");
  const [plot, setPlot] = useState("");
  const [branchText, setBranchText] = useState("");
  const [importText, setImportText] = useState("");
  const [prefilledFrom, setPrefilledFrom] = useState("");
  const [cast, setCast] = useState([]);
  const [settings, setSettings] = useState(DEFAULT_SETTINGS);
  const [storyboard, setStoryboard] = useState(null);
  const [media, setMedia] = useState({});
  const [animPrompts, setAnimPrompts] = useState({});
  const [planner, setPlanner] = useState({ available: null, reason: "" });
  const [planning, setPlanning] = useState(false);
  const [planEstimate, setPlanEstimate] = useState(null); // { usd, max_usd, allowed, error? } | null
  const [notice, setNotice] = useState(null); // { ok } | { error }
  const [editingId, setEditingId] = useState(null);
  const [animateId, setAnimateId] = useState(null);
  const [confirmDraw, setConfirmDraw] = useState(null); // [panelId]
  const [drawRun, setDrawRun] = useState(runtime.drawRun);
  const [uploads, setUploads] = useState({}); // cast uid → { pct, preview }
  const [sheetTarget, setSheetTarget] = useState(null); // cast uid that receives dropped images
  const [cardView, setCardView] = useState({});

  const branchFileRef = useRef(null);
  const importFileRef = useRef(null);
  const sheetInputRef = useRef(null);
  const sheetInputFor = useRef(null);

  const snapshotRef = useRef(null);

  runtime.apiKey = apiKey;
  runtime.callbacks = { onGenerationComplete, onGenerationError };

  // ── Persistence and reload recovery ────────────────────────────────────────

  useEffect(() => {
    runtime.listener = {
      job: (panelId, kind, patch) =>
        setMedia((prev) => ({ ...prev, [panelId]: { ...(prev[panelId] || {}), [kind]: { ...(prev[panelId]?.[kind] || {}), ...patch } } })),
      draw: (run) => setDrawRun(run ? { ...run } : null),
    };
    setDrawRun(runtime.drawRun ? { ...runtime.drawRun } : null);

    const stored = readStored();
    if (stored) {
      setSourceTab(SOURCE_TABS.some((t) => t.id === stored.sourceTab) ? stored.sourceTab : "plot");
      setPlot(stored.plot || "");
      setBranchText(stored.branchText || "");
      setPrefilledFrom(stored.prefilledFrom || "");
      setCast(Array.isArray(stored.cast) ? stored.cast.filter((c) => c?.uid) : []);
      const s = { ...DEFAULT_SETTINGS, ...(stored.settings || {}) };
      if (!RENDER_MODELS.includes(s.renderModel)) s.renderModel = DEFAULT_RENDER_MODEL;
      if (!isAnimateModel(s.animateModel)) s.animateModel = DEFAULT_ANIMATE_MODEL;
      if (!ASPECTS.includes(s.aspect_ratio)) s.aspect_ratio = DEFAULT_SETTINGS.aspect_ratio;
      setSettings(s);
      setAnimPrompts(stored.animPrompts || {});
      try {
        setStoryboard(stored.storyboard ? normalizeStoryboard(stored.storyboard) : null);
      } catch {
        setStoryboard(null);
      }
      const storedMedia = stored.media || {};
      const { media: revived, resumes } = reviveMedia(storedMedia);
      // Jobs still tracked by a promise in this tab keep their live state.
      for (const key of runtime.inflight) {
        const cut = key.lastIndexOf(":");
        const panelId = key.slice(0, cut);
        const kind = key.slice(cut + 1);
        const job = storedMedia[panelId]?.[kind];
        if (job) revived[panelId] = { ...(revived[panelId] || {}), [kind]: job };
      }
      setMedia(revived);
      // Requests submitted before a reload are polled again, never resubmitted.
      for (const r of resumes) {
        if (runtime.inflight.has(jobKey(r.panelId, r.kind))) continue;
        const job = storedMedia[r.panelId][r.kind];
        runJob(r.panelId, r.kind, { model: job.pendingModel || job.model, prompt: job.pendingPrompt || job.prompt }, () => resumeRequest(r.requestId), { resumeRequestId: r.requestId }).catch(() => {});
      }
    }
    setHydrated(true);
    let cancelled = false;
    checkPlanner().then((p) => !cancelled && setPlanner(p));
    return () => {
      cancelled = true;
      runtime.listener = null;
      if (snapshotRef.current) writeStored(snapshotRef.current);
    };
  }, []); // eslint-disable-line react-hooks/exhaustive-deps

  snapshotRef.current = hydrated ? { v: 1, sourceTab, plot, branchText, prefilledFrom, cast, settings, storyboard, media, animPrompts } : null;

  useEffect(() => {
    if (!hydrated) return;
    const timer = setTimeout(() => writeStored(snapshotRef.current), 400);
    return () => clearTimeout(timer);
  }, [hydrated, sourceTab, plot, branchText, prefilledFrom, cast, settings, storyboard, media, animPrompts]);

  // ── Derived ────────────────────────────────────────────────────────────────

  const characters = useMemo(() => castToCharacters(cast), [cast]);
  const castNames = useMemo(() => characters.map((c) => c.name), [characters]);
  const sheets = useMemo(() => cast.filter((c) => c.name?.trim() && c.sheetUrl).map((c) => ({ name: c.name.trim(), url: c.sheetUrl })), [cast]);
  // Prompts and validation use the studio cast (with its descriptions) once there is one.
  const effective = useMemo(() => (storyboard ? { ...storyboard, characters: characters.length ? characters : storyboard.characters } : null), [storyboard, characters]);
  const problems = useMemo(() => (effective ? groupProblems(validateStoryboard(effective)) : { board: [], panels: {} }), [effective]);
  const panels = storyboard?.panels || [];
  const groups = useMemo(() => boardGroups(panels), [panels]);
  const missing = useMemo(() => panelsMissing(panels, media, "sketch"), [panels, media]);
  const drawing = Boolean(drawRun && !drawRun.finished);
  const portrait = ["9:16", "3:4"].includes(storyboard?.aspect_ratio);

  const branchParsed = useMemo(() => parseJSONText(branchText), [branchText]);
  const branchSummary = useMemo(() => branchMapSummary(branchParsed.value), [branchParsed]);
  const panelProblemCount = Object.values(problems.panels).reduce((n, list) => n + list.length, 0);
  const hasMedia = Object.values(media).some((e) => e && Object.values(e).some((j) => j?.url));

  // What planning would cost (and whether today's spend cap allows it), asked
  // of the server a moment after the source or settings stop changing.
  const planSource = sourceTab === "branch" ? (branchSummary ? JSON.stringify(branchParsed.value) : "") : sourceTab === "plot" ? plot : "";
  useEffect(() => {
    if (!planSource.trim() || planner.available !== true) {
      setPlanEstimate(null);
      return undefined;
    }
    const controller = new AbortController();
    const timer = setTimeout(() => {
      estimatePlan({ source: planSource, characters, aspect_ratio: settings.aspect_ratio, panels_per_node: settings.panels_per_node, max_panels: settings.max_panels }, { signal: controller.signal })
        .then(setPlanEstimate)
        .catch(() => {});
    }, 600);
    return () => {
      clearTimeout(timer);
      controller.abort();
    };
  }, [planSource, characters, settings.aspect_ratio, settings.panels_per_node, settings.max_panels, planner.available]);

  // A newly loaded branch map pre-fills the cast with its character names (once
  // per map, so removing someone afterwards sticks).
  useEffect(() => {
    if (!hydrated || !branchSummary?.characters.length) return;
    const signature = `${branchSummary.title}|${branchSummary.characters.join(",")}`;
    if (signature === prefilledFrom) return;
    setCast((prev) => mergeCast(prev, branchSummary.characters.map((name) => ({ name })), newUid));
    setPrefilledFrom(signature);
  }, [hydrated, branchSummary, prefilledFrom]);

  // ── Cast ───────────────────────────────────────────────────────────────────

  const addCastMember = () => setCast((prev) => [...prev, { uid: newUid(), name: "", description: "", sheetUrl: "" }]);
  // The Library cast (pictures + voices); a member can join this storyboard's cast.
  const { members: libraryCast, refresh: refreshLibraryCast } = useCast();
  const castUploads = useRef(new Map());
  const [castImport, setCastImport] = useState(null); // { busy: name } | { error }
  const importLibraryCast = async (id) => {
    const member = libraryCast.find((m) => m.id === id);
    if (!member) return;
    setCastImport({ busy: member.name });
    try {
      const upload = libraryCopyUploader(apiKey);
      const face = member.refs[0] || null;
      const [sheetUrl] = face ? await refUrls([face], upload, castUploads.current) : [""];
      // Every voice bed (default, calm, urgent …), each on fal storage.
      const beds = member.voices?.length ? member.voices : member.voice ? [member.voice] : [];
      const bedUrls = await refUrls(beds, upload, castUploads.current);
      const voiceBeds = beds.map((b, i) => ({ register: b.register || null, url: bedUrls[i], seconds: b.seconds || null }));
      const faceOriginal = face?.trust ? { original: face.trust.original, at: face.trust.at } : null;
      setCast((prev) => mergeCast(prev, [{ name: member.name, description: member.notes, sheetUrl, voiceBeds, faceOriginal }], newUid));
      setCastImport(null);
    } catch (err) {
      setCastImport({ error: `${member.name}: ${err.message}` });
    }
  };
  const updateCast = (uid, patch) => setCast((prev) => prev.map((c) => (c.uid === uid ? { ...c, ...patch } : c)));
  const removeCast = (uid) => {
    setCast((prev) => prev.filter((c) => c.uid !== uid));
    if (sheetTarget === uid) setSheetTarget(null);
  };

  const uploadSheet = useCallback(async (uid, file) => {
    if (!file || !/^image\//.test(file.type)) {
      onGenerationError?.("Character sheets must be images");
      return;
    }
    const preview = URL.createObjectURL(file);
    setUploads((u) => ({ ...u, [uid]: { pct: 0, preview } }));
    try {
      const url = await uploadFile(apiKey, file, (pct) => setUploads((u) => (u[uid] ? { ...u, [uid]: { ...u[uid], pct } } : u)));
      setCast((prev) => prev.map((c) => (c.uid === uid ? { ...c, sheetUrl: url, sheetName: file.name } : c)));
    } catch (err) {
      onGenerationError?.(`Sheet upload failed: ${err.message}`.slice(0, 160));
    } finally {
      URL.revokeObjectURL(preview);
      setUploads((u) => {
        const next = { ...u };
        delete next[uid];
        return next;
      });
    }
  }, [apiKey, onGenerationError]);

  const pickSheetFile = (uid) => {
    sheetInputFor.current = uid;
    setSheetTarget(uid);
    sheetInputRef.current?.click();
  };

  // A dropped image goes to the selected cast member's sheet slot; anything
  // else is ignored.
  useEffect(() => {
    if (!droppedFiles?.length) return;
    const image = droppedFiles.find((f) => /^image\//.test(f.type));
    const target = cast.find((c) => c.uid === sheetTarget);
    if (image && target) uploadSheet(target.uid, image);
    onFilesHandled?.();
  }, [droppedFiles]); // eslint-disable-line react-hooks/exhaustive-deps

  // ── Sources ────────────────────────────────────────────────────────────────

  const readJsonFile = async (file, setter) => {
    if (!file) return;
    try {
      setter(await file.text());
    } catch (err) {
      setNotice({ error: `Could not read ${file.name}: ${err.message}` });
    }
  };

  const replaceBoard = (next, nextMedia = {}, label) => {
    if (storyboard?.panels.length && !confirm(`Replace the current storyboard (${storyboard.panels.length} panels${hasMedia ? ", with its drawings and videos" : ""}) with ${label}? Export it first if you need it.`)) return false;
    setStoryboard(next);
    setMedia(nextMedia);
    setAnimPrompts({});
    setCardView({});
    setSettings((s) => ({ ...s, aspect_ratio: next.aspect_ratio }));
    return true;
  };

  const importStoryboard = () => {
    let parsed;
    try {
      parsed = parseStoryboardImport(importText);
    } catch (err) {
      setNotice({ error: err.message });
      return;
    }
    if (!replaceBoard(parsed.storyboard, parsed.media, `"${parsed.storyboard.title}"`)) return;
    setCast((prev) => mergeCast(prev, parsed.cast, newUid));
    setNotice({ ok: `Loaded "${parsed.storyboard.title}": ${parsed.storyboard.panels.length} panels${Object.keys(parsed.media).length ? `, media for ${Object.keys(parsed.media).length}` : ""}.` });
  };

  const plan = async () => {
    const isBranch = sourceTab === "branch";
    if (isBranch && !branchSummary) {
      setNotice({ error: branchParsed.error || "Paste or upload a branch map first." });
      return;
    }
    const source = isBranch ? JSON.stringify(branchParsed.value) : plot;
    if (storyboard?.panels.length && !confirm(`Planning replaces the current ${storyboard.panels.length} panels${hasMedia ? " and their drawings" : ""}. Continue?`)) return;
    setPlanning(true);
    setNotice(null);
    let cost = null;
    try {
      const sb = await planStoryboard({
        source,
        characters,
        aspect_ratio: settings.aspect_ratio,
        panels_per_node: settings.panels_per_node,
        max_panels: settings.max_panels,
      }, { onCost: (c) => { cost = c; } });
      setStoryboard(sb);
      setMedia({});
      setAnimPrompts({});
      setCardView({});
      setCast((prev) => mergeCast(prev, sb.characters, newUid));
      setSettings((s) => ({ ...s, aspect_ratio: sb.aspect_ratio }));
      setNotice({ ok: `Planned "${sb.title}": ${sb.panels.length} panels.${cost ? ` Claude cost $${cost.usd.toFixed(cost.usd < 0.01 ? 4 : 2)}.` : ""}` });
    } catch (err) {
      setNotice({ error: err.message });
      if (err.status === 404 || err.status === 503) setPlanner({ available: false, reason: err.message });
    } finally {
      setPlanning(false);
    }
  };

  // ── Panels ─────────────────────────────────────────────────────────────────

  const isBusy = (panelId) => ["sketch", "frame", "video"].some((k) => media[panelId]?.[k]?.status === "running");

  const addPanel = () => {
    const base = storyboard || { title: "Untitled storyboard", aspect_ratio: settings.aspect_ratio, characters, panels: [] };
    const last = base.panels[base.panels.length - 1];
    const panel = newPanel(base.panels, { scene: last?.scene || "", node_id: last?.node_id || null, setting: last?.setting || "" });
    setStoryboard({ ...base, panels: [...base.panels, panel] });
    setEditingId(panel.id);
  };

  const updatePanel = (id, patch) =>
    setStoryboard((sb) => (sb ? { ...sb, panels: sb.panels.map((p) => (p.id === id ? { ...p, ...patch } : p)) } : sb));

  // Returns an error string, or null when renamed (media follows the panel).
  const renamePanel = (oldId, newId) => {
    if (!newId) return "The id can't be empty";
    if (panels.some((p) => p.id === newId)) return `${newId} is already used`;
    if (isBusy(oldId)) return "Wait for this panel's generation to finish";
    const rekey = (obj) => {
      if (!(oldId in obj)) return obj;
      const next = { ...obj, [newId]: obj[oldId] };
      delete next[oldId];
      return next;
    };
    updatePanel(oldId, { id: newId });
    setMedia(rekey);
    setAnimPrompts(rekey);
    setCardView(rekey);
    setEditingId(newId);
    return null;
  };

  const deletePanel = (id) => {
    const hasOutput = Object.values(media[id] || {}).some((j) => j?.url);
    if (!confirm(`Delete panel ${id}${hasOutput ? " and its drawings/videos" : ""}?`)) return;
    setStoryboard((sb) => ({ ...sb, panels: sb.panels.filter((p) => p.id !== id) }));
    setMedia((m) => {
      const next = { ...m };
      delete next[id];
      return next;
    });
    if (editingId === id) setEditingId(null);
    if (animateId === id) setAnimateId(null);
  };

  const duplicate = (id) => setStoryboard((sb) => ({ ...sb, panels: duplicatePanel(sb.panels, id) }));
  const move = (id, delta) => setStoryboard((sb) => ({ ...sb, panels: movePanel(sb.panels, id, delta) }));

  const clearBoard = () => {
    if (!confirm("Clear the whole storyboard? Export it first if you need it.")) return;
    setStoryboard(null);
    setMedia({});
    setAnimPrompts({});
    setCardView({});
  };

  // ── Generation ─────────────────────────────────────────────────────────────

  const drawOne = (panel) => runSketch(panel.id, pickSketchCall(panel, effective, sheets)).catch(() => {});

  const startDrawAll = (ids) => {
    setConfirmDraw(null);
    const jobs = ids
      .map((id) => panels.find((p) => p.id === id))
      .filter(Boolean)
      .map((p) => ({ panelId: p.id, sketch: pickSketchCall(p, effective, sheets) }));
    if (jobs.length) drawMany(jobs);
  };

  const drawAllMissing = () => {
    const ids = missing.map((p) => p.id);
    if (!ids.length) return;
    if (ids.length > CONFIRM_OVER) setConfirmDraw(ids);
    else startDrawAll(ids);
  };

  const stopDrawing = () => {
    if (runtime.drawRun) runtime.drawRun.stopped = true;
    emitDraw();
  };

  const renderOne = (panel) => {
    const sketchUrl = media[panel.id]?.sketch?.url;
    let params;
    try {
      params = buildRenderParams(panel, sketchUrl, sheets, { model: settings.renderModel, aspect_ratio: effective.aspect_ratio });
    } catch (err) {
      onGenerationError?.(err.message);
      return;
    }
    runJob(panel.id, "frame", { model: params.model, prompt: params.prompt }, (onRequestId) => generateI2I(apiKey, { ...params, onRequestId })).catch(() => {});
  };

  const animate = (panel, params) => {
    const run = params.model === REFERENCE_ANIMATE_MODEL ? generateMarketingStudioAd : generateI2V;
    runJob(panel.id, "video", { model: params.model, prompt: params.prompt }, (onRequestId) => run(apiKey, { ...params, onRequestId })).catch(() => {});
  };

  // ── Export ─────────────────────────────────────────────────────────────────

  const stamp = () => new Date().toISOString().slice(0, 16).replace(/[:T]/g, "-");
  const exportJson = () => downloadText(`${slug(storyboard.title)}-storyboard-${stamp()}.json`, exportStoryboardJSON(effective, { media, cast }), "application/json");
  const exportCsv = () => downloadText(`${slug(storyboard.title)}-shotlist-${stamp()}.csv`, exportShotlistCSV(effective, media), "text/csv;charset=utf-8");
  // Assemble: the panels' videos (or frames, as stills) in order, dialogue as captions.
  const assembleSegments = segmentsFromStoryboard({ title: storyboard?.title, panels, media });
  const sendToAssemble = () => sendToStudio("assemble", {
    segments: assembleSegments,
    replace: true,
    captions: assembleSegments.some((s) => s.caption),
    label: storyboard?.title || "Storyboard",
    from: "Storyboard",
  });

  // ── Render ─────────────────────────────────────────────────────────────────

  const editingPanel = panels.find((p) => p.id === editingId);
  const animatingPanel = panels.find((p) => p.id === animateId);
  const missingCost = estimateCost({ sketches: missing.length });
  const plannerBlocked = planner.available === false;
  const overCap = planEstimate?.allowed === false;
  const sourceReady = sourceTab === "plot" ? Boolean(plot.trim()) : Boolean(branchSummary);
  const planTooltip = plannerBlocked ? planner.reason : planner.available === null ? "Checking the planner…" : !sourceReady ? (sourceTab === "plot" ? "Write a plot first" : "Load a branch map first") : "Claude plans the panels from your source";
  const renderInfo = getI2IModelById(settings.renderModel);

  return (
    <div className="w-full h-full overflow-y-auto overflow-x-hidden bg-[#030303] text-white custom-scrollbar">
      <input
        ref={sheetInputRef}
        type="file"
        className="hidden"
        accept="image/*"
        onChange={(e) => {
          const file = e.target.files?.[0];
          if (file && sheetInputFor.current) uploadSheet(sheetInputFor.current, file);
          e.target.value = "";
        }}
      />

      <div className="max-w-7xl mx-auto px-4 py-4 sm:py-6 flex flex-col gap-4 pb-24">
        <header className="flex flex-wrap items-end justify-between gap-3">
          <div className="min-w-0">
            <h2 className="text-lg font-bold">Storyboard</h2>
            <p className="text-xs text-white/40">Plot or branch map → panels → line-art sketches → key frames → animated shots.</p>
          </div>
          {storyboard && (
            <div className="flex flex-wrap gap-2">
              <button type="button" className={BTN_GHOST} onClick={exportJson} disabled={!panels.length}>Export JSON</button>
              <button type="button" className={BTN_GHOST} onClick={exportCsv} disabled={!panels.length}>Shotlist CSV</button>
              <button type="button" className={BTN_GHOST} onClick={sendToAssemble} disabled={!assembleSegments.some((s) => s.type !== "title")} title="Stitch the panels' videos (or frames) into one video, with dialogue as captions">Assemble</button>
            </div>
          )}
        </header>

        {notice && (
          <div className={`text-[11px] rounded-lg px-3 py-2 border flex justify-between gap-2 ${notice.error ? "text-red-300 bg-red-500/10 border-red-500/20" : "text-emerald-200 bg-emerald-400/[0.06] border-emerald-400/20"}`}>
            <span className="break-words min-w-0">{notice.error || notice.ok}</span>
            <button type="button" className="text-white/40 hover:text-white shrink-0" onClick={() => setNotice(null)} aria-label="Dismiss">✕</button>
          </div>
        )}

        <div className="grid grid-cols-1 lg:grid-cols-[340px_minmax(0,1fr)] gap-4 items-start">
          {/* ── Left: source, cast, settings ── */}
          <div className="flex flex-col gap-4 min-w-0">
            <Section title="Source">
              <div className="flex flex-wrap gap-1.5 mb-3">
                {SOURCE_TABS.map((t) => (
                  <button
                    key={t.id}
                    type="button"
                    onClick={() => setSourceTab(t.id)}
                    className={`${BTN} ${sourceTab === t.id ? "text-[#22d3ee] bg-[#22d3ee]/10 border-[#22d3ee]/30" : "text-white/60 bg-transparent border-white/10 hover:bg-white/[0.05]"}`}
                  >
                    {t.label}
                  </button>
                ))}
              </div>

              {sourceTab === "plot" && (
                <>
                  <textarea
                    className={`${INPUT} min-h-[160px]`}
                    placeholder="A forklift operator collapses at the end of a night shift. His coworker Maya runs over, checks the scene, and starts CPR while Dev's radio crackles…"
                    value={plot}
                    onChange={(e) => setPlot(e.target.value)}
                  />
                  <p className="text-[10px] text-white/30 mt-1 text-right">{plot.length} chars</p>
                </>
              )}

              {sourceTab === "branch" && (
                <div className="flex flex-col gap-2">
                  <textarea
                    className={`${INPUT} min-h-[160px] font-mono text-[11px]`}
                    placeholder='Paste a scenario-writer branch map: { "title": …, "characters": […], "nodes": […] }'
                    value={branchText}
                    onChange={(e) => setBranchText(e.target.value)}
                  />
                  <div className="flex flex-wrap items-center gap-2">
                    <input ref={branchFileRef} type="file" className="hidden" accept=".json,application/json" onChange={(e) => { readJsonFile(e.target.files?.[0], setBranchText); e.target.value = ""; }} />
                    <button type="button" className={BTN_GHOST} onClick={() => branchFileRef.current?.click()}>Upload .json</button>
                    {branchText && <button type="button" className={LINK} onClick={() => setBranchText("")}>Clear</button>}
                  </div>
                  {branchText.trim() && (
                    branchSummary ? (
                      <div className="text-[11px] rounded-lg px-3 py-2 border border-[#22d3ee]/20 bg-[#22d3ee]/[0.05]">
                        <p className="font-semibold text-white break-words">{branchSummary.title}</p>
                        <p className="text-white/55">
                          {branchSummary.filmable} filmable node{branchSummary.filmable === 1 ? "" : "s"} of {branchSummary.total}
                          {branchSummary.characters.length > 0 && ` · cast: ${branchSummary.characters.join(", ")}`}
                        </p>
                      </div>
                    ) : (
                      <p className="text-[11px] text-red-300 break-words">{branchParsed.error || "Not a branch map: expected a nodes array where every node has an id and a type."}</p>
                    )
                  )}
                </div>
              )}

              {sourceTab === "import" && (
                <div className="flex flex-col gap-2">
                  <textarea
                    className={`${INPUT} min-h-[160px] font-mono text-[11px]`}
                    placeholder="Paste a storyboard JSON (this studio's export, or any Storyboard with a panels array)"
                    value={importText}
                    onChange={(e) => setImportText(e.target.value)}
                  />
                  <div className="flex flex-wrap items-center gap-2">
                    <input ref={importFileRef} type="file" className="hidden" accept=".json,application/json" onChange={(e) => { readJsonFile(e.target.files?.[0], setImportText); e.target.value = ""; }} />
                    <button type="button" className={BTN_GHOST} onClick={() => importFileRef.current?.click()}>Upload .json</button>
                    <button type="button" className={`${BTN_PRIMARY} ml-auto`} onClick={importStoryboard} disabled={!importText.trim() || drawing}>Load storyboard</button>
                  </div>
                </div>
              )}

              {sourceTab !== "import" && (
                <div className="mt-3 flex flex-col gap-2">
                  <div className="flex flex-wrap gap-2">
                    <span title={planTooltip} className="inline-flex">
                      <button type="button" className={BTN_PRIMARY} onClick={plan} disabled={plannerBlocked || planner.available === null || planning || drawing || !sourceReady || overCap}>
                        {planning ? "Planning…" : planEstimate ? `Plan panels · ${formatPlanEstimate(planEstimate)}` : "Plan panels"}
                      </button>
                    </span>
                    <button type="button" className={BTN_GHOST} onClick={addPanel} disabled={planning}>Add panel manually</button>
                  </div>
                  {planning && <p className="text-[11px] text-[#22d3ee]/80">Claude is planning the panels — a full board can take a few minutes.</p>}
                  {plannerBlocked && <p className="text-[11px] text-white/40">Planner unavailable: {planner.reason} You can still build the board by hand with “Add panel”.</p>}
                  {overCap && <p className="text-[11px] text-red-300/90">Not planned: {planEstimate.error}</p>}
                  {planEstimate && !overCap && !planning && <p className="text-[11px] text-white/35">Claude estimate; the second figure covers a repair round. Counted in today’s spend.</p>}
                </div>
              )}
            </Section>

            <Section title="Cast" right={<button type="button" className={BTN_GHOST} onClick={addCastMember}>+ Add</button>}>
              <p className="text-[11px] text-white/40 mb-3">
                Character sheets keep drawings on-model: up to 4 sheets go into each sketch. Select a sheet slot, then drop an image anywhere — or tap Upload.
              </p>
              {libraryCast.some((m) => m.kind === "character") && (
                <div className="mb-3 flex items-center gap-2">
                  <select
                    className={INPUT}
                    value=""
                    onFocus={() => refreshLibraryCast()}
                    onChange={(e) => e.target.value && importLibraryCast(e.target.value)}
                    disabled={Boolean(castImport?.busy)}
                    aria-label="Add from the Library cast"
                  >
                    <option value="">{castImport?.busy ? `Adding ${castImport.busy}…` : "+ From the Library cast (face + voice)"}</option>
                    {libraryCast.filter((m) => m.kind === "character").map((m) => (
                      <option key={m.id} value={m.id}>{m.name}{m.voice ? " · voice" : ""}{m.refs.length ? "" : " · no picture"}</option>
                    ))}
                  </select>
                </div>
              )}
              {castImport?.error && <p className="text-[11px] text-red-300 mb-2">{castImport.error}</p>}
              <div className="flex flex-col gap-2">
                {cast.map((c) => {
                  const up = uploads[c.uid];
                  const thumb = up?.preview || c.sheetUrl;
                  const selected = sheetTarget === c.uid;
                  return (
                    <div key={c.uid} className="flex gap-2 items-start p-2 rounded-lg bg-white/[0.02] border border-white/[0.06]">
                      <button
                        type="button"
                        onClick={() => setSheetTarget(c.uid)}
                        onFocus={() => setSheetTarget(c.uid)}
                        onDragOver={(e) => { e.preventDefault(); e.stopPropagation(); }}
                        onDrop={(e) => {
                          e.preventDefault();
                          e.stopPropagation();
                          const file = Array.from(e.dataTransfer?.files || []).find((f) => /^image\//.test(f.type));
                          if (file) uploadSheet(c.uid, file);
                        }}
                        title={selected ? "Selected: dropped images go here" : "Select, then drop a character sheet"}
                        className={`relative w-16 h-16 rounded-lg overflow-hidden shrink-0 flex items-center justify-center text-center border-2 transition-all ${selected ? "border-[#22d3ee] bg-[#22d3ee]/10" : "border-dashed border-white/15 bg-black hover:border-white/30"}`}
                      >
                        {thumb ? <img src={thumb} alt={`${c.name || "Character"} sheet`} className="w-full h-full object-cover" /> : <span className="text-[9px] text-white/35 px-1 leading-tight">{selected ? "Drop image" : "Sheet"}</span>}
                        {up && <span className="absolute inset-0 bg-black/60 flex items-center justify-center text-[10px] font-bold text-[#22d3ee]">{up.pct}%</span>}
                      </button>
                      <div className="min-w-0 flex-1 flex flex-col gap-1.5">
                        <input className={INPUT} value={c.name} placeholder="Name" onChange={(e) => updateCast(c.uid, { name: e.target.value })} />
                        <textarea className={`${INPUT} min-h-[44px]`} value={c.description} placeholder="Short look: age, build, hair, wardrobe" onChange={(e) => updateCast(c.uid, { description: e.target.value })} />
                        {(c.voiceUrl || c.voiceBeds?.length > 0) && (
                          <p className="text-[10px] text-[#22d3ee]/80">
                            Voice {c.voiceBeds?.length ? c.voiceBeds.map((b) => `${b.register || "default"}${b.seconds ? ` ${b.seconds} s` : ""}`).join(", ") : `reference${c.voiceSeconds ? ` · ${c.voiceSeconds} s` : ""}`}: goes along when animating with Seedance 2.5 Reference.{" "}
                            <button type="button" className={LINK} onClick={() => updateCast(c.uid, { voiceUrl: "", voiceSeconds: null, voiceBeds: [] })}>Remove voice</button>
                          </p>
                        )}
                        {c.faceOriginal && <p className="text-[10px] text-white/45">{trustNote(storyboardCastMembers([c])[0]?.refs[0]?.trust)}</p>}
                        <div className="flex flex-wrap gap-3">
                          <button type="button" className={LINK_ACCENT} onClick={() => pickSheetFile(c.uid)} disabled={Boolean(up)}>{c.sheetUrl ? "Replace sheet" : "Upload sheet"}</button>
                          {c.sheetUrl && <button type="button" className={LINK} onClick={() => updateCast(c.uid, { sheetUrl: "", sheetName: "" })}>Remove sheet</button>}
                          <button type="button" className="text-[11px] font-semibold text-red-300/70 hover:text-red-300 ml-auto" onClick={() => removeCast(c.uid)}>Remove</button>
                        </div>
                      </div>
                    </div>
                  );
                })}
                {!cast.length && <p className="text-[11px] text-white/25">No cast yet. Add people (or load a branch map with characters).</p>}
              </div>
            </Section>

            <Section title="Settings">
              <div className="grid grid-cols-2 gap-3">
                <label className="min-w-0">
                  <span className={LABEL}>Aspect ratio</span>
                  <select
                    className={INPUT}
                    value={storyboard?.aspect_ratio || settings.aspect_ratio}
                    onChange={(e) => {
                      const ar = e.target.value;
                      setSettings((s) => ({ ...s, aspect_ratio: ar }));
                      setStoryboard((sb) => (sb ? { ...sb, aspect_ratio: ar } : sb));
                    }}
                  >
                    {ASPECTS.map((a) => <option key={a} value={a}>{a}</option>)}
                  </select>
                </label>
                <label className="min-w-0" title={sourceTab === "branch" ? "" : "Branch maps only"}>
                  <span className={LABEL}>Panels per node</span>
                  <select className={INPUT} value={settings.panels_per_node} disabled={sourceTab !== "branch"} onChange={(e) => setSettings((s) => ({ ...s, panels_per_node: Number(e.target.value) }))}>
                    {[1, 2, 3, 4].map((n) => <option key={n} value={n}>{n}</option>)}
                  </select>
                </label>
                <label className="min-w-0">
                  <span className={LABEL}>Max panels</span>
                  <input
                    type="number"
                    min={1}
                    max={MAX_PANELS_LIMIT}
                    className={INPUT}
                    value={settings.max_panels}
                    onChange={(e) => setSettings((s) => ({ ...s, max_panels: Math.min(MAX_PANELS_LIMIT, Math.max(1, Number(e.target.value) || 1)) }))}
                  />
                </label>
                <label className="min-w-0">
                  <span className={LABEL}>Render model</span>
                  <select className={INPUT} value={settings.renderModel} onChange={(e) => setSettings((s) => ({ ...s, renderModel: e.target.value }))}>
                    {RENDER_MODELS.map((id) => <option key={id} value={id}>{getI2IModelById(id)?.name || id}</option>)}
                  </select>
                </label>
              </div>
              <p className="text-[10px] text-white/30 mt-3 leading-relaxed">
                Rough estimates, not billing: sketch ≈ {formatUsd(COST_ESTIMATES.sketch)} each (FLUX 2 Klein), key frame ≈ {formatUsd(COST_ESTIMATES.render[settings.renderModel] ?? COST_ESTIMATES.render[DEFAULT_RENDER_MODEL])} each ({renderInfo?.name || settings.renderModel}). Video cost depends on the model and length.
              </p>
            </Section>
          </div>

          {/* ── Right: board ── */}
          <div className="flex flex-col gap-4 min-w-0">
            {!storyboard ? (
              <Section>
                <div className="py-10 text-center flex flex-col items-center gap-3">
                  <p className="text-sm text-white/60">No storyboard yet.</p>
                  <p className="text-xs text-white/35 max-w-sm">Plan panels from a plot or branch map, import a storyboard JSON, or start by hand.</p>
                  <button type="button" className={BTN_GHOST} onClick={addPanel}>Add first panel</button>
                </div>
              </Section>
            ) : (
              <Section>
                <div className="flex flex-col gap-3 mb-4">
                  <div className="flex flex-wrap items-center gap-2">
                    <input
                      className={`${INPUT} text-sm font-semibold flex-1 min-w-[160px]`}
                      value={storyboard.title}
                      onChange={(e) => setStoryboard((sb) => ({ ...sb, title: e.target.value }))}
                      aria-label="Storyboard title"
                    />
                    <Badge>{storyboard.aspect_ratio}</Badge>
                    <Badge>{panels.length} panel{panels.length === 1 ? "" : "s"}</Badge>
                  </div>
                  <div className="flex flex-wrap gap-2">
                    {drawing ? (
                      <button type="button" className={BTN_DANGER} onClick={stopDrawing} disabled={drawRun?.stopped}>{drawRun?.stopped ? "Stopping…" : "Stop drawing"}</button>
                    ) : (
                      <button type="button" className={BTN_PRIMARY} onClick={drawAllMissing} disabled={!missing.length}>
                        {missing.length ? `Draw all missing (${missing.length}) · ${missingCost.label.replace(" (rough estimate)", "")}` : "All panels drawn"}
                      </button>
                    )}
                    <button type="button" className={BTN_GHOST} onClick={addPanel}>Add panel</button>
                    <button type="button" className={`${BTN_GHOST} ml-auto`} onClick={clearBoard} disabled={drawing}>Clear board</button>
                  </div>
                  {drawRun && (drawing || drawRun.done + drawRun.failed > 0) && (
                    <div className="flex flex-col gap-1">
                      <div className="flex justify-between text-[11px] text-white/50">
                        <span>
                          {drawing ? "Drawing" : drawRun.stopped ? "Stopped" : "Finished"} {drawRun.done + drawRun.failed}/{drawRun.total}
                          {drawRun.failed > 0 && <span className="text-red-300"> · {drawRun.failed} failed</span>}
                          {drawing && ` · ${DRAW_CONCURRENCY} at a time`}
                        </span>
                        {!drawing && <button type="button" className={LINK} onClick={() => { runtime.drawRun = null; setDrawRun(null); }}>Dismiss</button>}
                      </div>
                      <div className="h-1.5 rounded-full bg-white/[0.06] overflow-hidden">
                        <div className="h-full bg-[#22d3ee] transition-all" style={{ width: `${drawRun.total ? ((drawRun.done + drawRun.failed) / drawRun.total) * 100 : 0}%` }} />
                      </div>
                    </div>
                  )}
                  {(problems.board.length > 0 || panelProblemCount > 0) && (
                    <div className="text-[11px] text-amber-200/90 bg-amber-400/[0.06] border border-amber-400/20 rounded-lg px-3 py-2">
                      <p className="font-semibold">Storyboard check: {problems.board.length + panelProblemCount} problem{problems.board.length + panelProblemCount === 1 ? "" : "s"}</p>
                      {problems.board.map((p) => <p key={p}>{p}</p>)}
                      {panelProblemCount > 0 && <p className="text-amber-200/70">Panel problems are shown on each panel; you can still draw them.</p>}
                    </div>
                  )}
                </div>

                {!panels.length && <p className="text-xs text-white/30 py-6 text-center">No panels. Add one to start.</p>}

                <div className="flex flex-col gap-5">
                  {groups.map((g, gi) => (
                    <div key={`${g.key}-${gi}`} className="min-w-0">
                      <div className="flex flex-wrap items-baseline gap-2 mb-2">
                        <h4 className="text-xs font-bold text-[#22d3ee]">{g.label}</h4>
                        {g.scene && <span className="text-[11px] text-white/45 break-words min-w-0">{g.scene}</span>}
                        <span className="text-[10px] text-white/25">{g.panels.length} panel{g.panels.length === 1 ? "" : "s"}</span>
                      </div>
                      <div className={`grid gap-3 grid-cols-1 ${portrait ? "sm:grid-cols-3 xl:grid-cols-4" : "sm:grid-cols-2 2xl:grid-cols-3"}`}>
                        {g.panels.map((p) => {
                          const index = panels.indexOf(p);
                          return (
                            <PanelCard
                              key={p.id}
                              panel={p}
                              entry={media[p.id]}
                              aspect={storyboard.aspect_ratio}
                              problems={problems.panels[p.id]}
                              view={cardView[p.id]}
                              onView={(k) => setCardView((v) => ({ ...v, [p.id]: k }))}
                              onDraw={() => drawOne(p)}
                              onRender={() => renderOne(p)}
                              onAnimate={() => setAnimateId(p.id)}
                              onEdit={() => setEditingId(p.id)}
                              onMove={(d) => move(p.id, d)}
                              onDuplicate={() => duplicate(p.id)}
                              onDelete={() => deletePanel(p.id)}
                              isFirst={index === 0}
                              isLast={index === panels.length - 1}
                              fileBase={slug(storyboard.title)}
                            />
                          );
                        })}
                      </div>
                    </div>
                  ))}
                </div>
              </Section>
            )}
          </div>
        </div>
      </div>

      {editingPanel && (
        <PanelEditor
          panel={editingPanel}
          castNames={castNames}
          problems={problems.panels[editingPanel.id] || []}
          busy={isBusy(editingPanel.id)}
          onChange={(patch) => updatePanel(editingPanel.id, patch)}
          onRename={(next) => renamePanel(editingPanel.id, next)}
          onClose={() => setEditingId(null)}
          onDuplicate={() => duplicate(editingPanel.id)}
          onDelete={() => deletePanel(editingPanel.id)}
        />
      )}

      {animatingPanel && (
        <AnimateDialog
          panel={animatingPanel}
          entry={media[animatingPanel.id]}
          storyboard={effective}
          cast={cast}
          title={storyboard.title}
          settings={settings}
          setSettings={setSettings}
          promptOverride={animPrompts[animatingPanel.id] ?? null}
          setPromptOverride={(value) =>
            setAnimPrompts((prev) => {
              const next = { ...prev };
              if (value == null) delete next[animatingPanel.id];
              else next[animatingPanel.id] = value;
              return next;
            })}
          onGenerate={(params) => animate(animatingPanel, params)}
          onClose={() => setAnimateId(null)}
        />
      )}

      {confirmDraw && (
        <Modal onClose={() => setConfirmDraw(null)}>
          <h3 className="text-base font-bold mb-2">Draw {confirmDraw.length} panels?</h3>
          <p className="text-xs text-white/60 leading-relaxed mb-4">
            Each panel is a paid sketch generation (FLUX 2 Klein), {DRAW_CONCURRENCY} at a time. Estimated cost{" "}
            <span className="text-white font-semibold">{estimateCost({ sketches: confirmDraw.length }).label}</span> — about {formatUsd(COST_ESTIMATES.sketch)} per sketch. Stopping only skips panels that haven't started.
          </p>
          <div className="flex justify-end gap-2">
            <button type="button" className={BTN_GHOST} onClick={() => setConfirmDraw(null)}>Cancel</button>
            <button type="button" className={BTN_PRIMARY} onClick={() => startDrawAll(confirmDraw)}>Draw {confirmDraw.length} panels</button>
          </div>
        </Modal>
      )}
    </div>
  );
}

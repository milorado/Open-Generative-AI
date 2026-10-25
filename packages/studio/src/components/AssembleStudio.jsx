"use client";

// Assemble: put clips, stills and title cards in order and render one finished
// MP4 on the server (../assemble.js, lib/media/assemble.js): cuts or
// dissolves, burned-in titles and captions, and a music bed that ducks under
// the clips' sound. Free: ffmpeg on the studio server. Parts come from the
// Library browser here, an upload, or "Assemble" in Storyboard / Cinema /
// the Library. The finished video is saved in the Library.

import { useEffect, useMemo, useRef, useState } from "react";
import { uploadFile, assembleVideo } from "../muapi.js";
import { listLibrary } from "../library/client.js";
import { useHandoff } from "../handoff.js";
import { useLeaveGuard } from "../runGuard.js";
import {
  ASSEMBLE_LIMITS, TRANSITIONS, DEFAULT_TRANSITION, SIZES, MUSIC,
  segmentSeconds, assembleTimeline, formatSeconds,
} from "../assemble.js";

const PERSIST_KEY = "hg_assemble_studio_v1";
const CHIP = "px-2 py-0.5 bg-white/5 hover:bg-primary/20 hover:text-primary rounded text-[10px] font-medium text-white/70 border border-white/10 disabled:opacity-50";
const INPUT = "w-full rounded-lg bg-white/[0.04] border border-white/10 px-2.5 py-1.5 text-[12px] text-white placeholder:text-white/25 focus:outline-none focus:border-primary/50";
const NUM = "w-16 rounded-md bg-white/[0.04] border border-white/10 px-1.5 py-1 text-[11px] text-white focus:outline-none focus:border-primary/50";
const LIBRARY_KINDS = [
  { id: "video", label: "Clips" },
  { id: "image", label: "Stills" },
  { id: "audio", label: "Music" },
];
const TYPE_LABEL = { clip: "Clip", still: "Still", title: "Title" };

let nextId = 1;
const newId = () => `p${Date.now().toString(36)}${(nextId++).toString(36)}`;

// A part as the server expects it (packages/studio/src/assemble.js).
function toRequestSegment(part) {
  if (part.type === "title") return { type: "title", text: part.text, subtext: part.subtext, seconds: part.seconds };
  const base = { type: part.type, url: part.url, itemId: part.itemId, caption: part.caption, name: part.name };
  if (part.type === "still") return { ...base, seconds: part.seconds };
  return { ...base, start: part.start || 0, end: part.end || null, muted: Boolean(part.muted) };
}

// Parts handed over by another studio: { type, url, itemId?, name?, caption?, seconds?, text? }.
function fromIncoming(raw) {
  if (!raw?.type) return null;
  if (raw.type === "title") return { id: newId(), type: "title", text: raw.text || "", subtext: raw.subtext || "", seconds: raw.seconds || ASSEMBLE_LIMITS.title.default };
  if (!raw.url) return null;
  return {
    id: newId(),
    type: raw.type === "still" ? "still" : "clip",
    url: raw.url,
    itemId: raw.itemId,
    name: raw.name || (raw.type === "still" ? "Still" : "Clip"),
    caption: raw.caption || "",
    seconds: raw.seconds || ASSEMBLE_LIMITS.still.default,
    start: raw.start || 0,
    end: raw.end || null,
    muted: false,
  };
}

// Reads a video's length in the browser (works for Library and fal links alike).
function useDurations(parts) {
  const [durations, setDurations] = useState({});
  useEffect(() => {
    const missing = parts.filter((p) => p.type === "clip" && p.url && durations[p.url] === undefined);
    missing.forEach((p) => {
      const v = document.createElement("video");
      v.preload = "metadata";
      v.muted = true;
      v.onloadedmetadata = () => setDurations((d) => ({ ...d, [p.url]: Number.isFinite(v.duration) ? v.duration : null }));
      v.onerror = () => setDurations((d) => ({ ...d, [p.url]: null }));
      v.src = p.url;
      setDurations((d) => ({ ...d, [p.url]: d[p.url] ?? NaN }));
    });
  }, [parts]); // eslint-disable-line react-hooks/exhaustive-deps
  return durations;
}

export default function AssembleStudio({ apiKey, onGenerationComplete, onGenerationError }) {
  const [parts, setParts] = useState([]);
  const [transition, setTransition] = useState(DEFAULT_TRANSITION);
  const [transitionSeconds, setTransitionSeconds] = useState(ASSEMBLE_LIMITS.transition.default);
  const [size, setSize] = useState("first");
  const [fit, setFit] = useState("cover");
  const [captions, setCaptions] = useState(false);
  const [music, setMusic] = useState(null); // { url, itemId?, name }
  const [musicVolume, setMusicVolume] = useState(MUSIC.volume);
  const [duck, setDuck] = useState(true);
  const [label, setLabel] = useState("");
  const [loaded, setLoaded] = useState(false);

  const [libraryKind, setLibraryKind] = useState("video");
  const [libraryQuery, setLibraryQuery] = useState("");
  const [libraryItems, setLibraryItems] = useState([]);
  const [libraryBusy, setLibraryBusy] = useState(false);
  const [libraryError, setLibraryError] = useState(null);
  const [uploading, setUploading] = useState(0);
  const fileRef = useRef(null);

  const [rendering, setRendering] = useState(false);
  const [result, setResult] = useState(null);
  const [error, setError] = useState(null);
  const [notice, setNotice] = useState(null);

  useLeaveGuard(rendering);
  const durations = useDurations(parts);

  // ── Persistence ────────────────────────────────────────────────────────────
  useEffect(() => {
    try {
      const data = JSON.parse(localStorage.getItem(PERSIST_KEY) || "null");
      if (data) {
        if (Array.isArray(data.parts)) setParts(data.parts.map((p) => ({ ...p, id: p.id || newId() })));
        if (data.transition) setTransition(data.transition);
        if (data.transitionSeconds) setTransitionSeconds(data.transitionSeconds);
        if (data.size) setSize(data.size);
        if (data.fit) setFit(data.fit);
        if (typeof data.captions === "boolean") setCaptions(data.captions);
        if (data.music) setMusic(data.music);
        if (data.musicVolume) setMusicVolume(data.musicVolume);
        if (typeof data.duck === "boolean") setDuck(data.duck);
        if (data.label) setLabel(data.label);
        if (data.result) setResult(data.result);
      }
    } catch { /* corrupt or blocked storage: start fresh */ }
    setLoaded(true);
  }, []);
  useEffect(() => {
    if (!loaded) return;
    try {
      localStorage.setItem(PERSIST_KEY, JSON.stringify({ parts, transition, transitionSeconds, size, fit, captions, music, musicVolume, duck, label, result }));
    } catch { /* storage full or blocked */ }
  }, [loaded, parts, transition, transitionSeconds, size, fit, captions, music, musicVolume, duck, label, result]);

  // ── Hand-offs: Storyboard sends a whole cut, Cinema / Library add parts ────
  useHandoff("assemble", (payload) => {
    const incoming = (payload.segments || []).map(fromIncoming).filter(Boolean);
    if (payload.music?.url) {
      setMusic({ url: payload.music.url, itemId: payload.music.itemId, name: payload.music.name || "Music" });
      if (!incoming.length) setNotice(`Music set to “${payload.music.name || "Music"}”.`);
    }
    if (!incoming.length) return;
    if (payload.replace && parts.length && !confirm(`Replace the ${parts.length} parts here with ${incoming.length} from ${payload.from || "the other studio"}?`)) return;
    setParts((prev) => (payload.replace ? incoming : [...prev, ...incoming]).slice(0, ASSEMBLE_LIMITS.maxSegments));
    if (payload.label) setLabel(payload.label);
    if (payload.captions) setCaptions(true);
    setNotice(`${payload.replace ? "Loaded" : "Added"} ${incoming.length} part${incoming.length === 1 ? "" : "s"}${payload.from ? ` from ${payload.from}` : ""}.`);
  });

  // ── Library browser ────────────────────────────────────────────────────────
  useEffect(() => {
    let cancelled = false;
    setLibraryBusy(true);
    setLibraryError(null);
    const t = setTimeout(() => {
      listLibrary({ kind: libraryKind, q: libraryQuery.trim(), limit: 24 })
        .then((data) => { if (!cancelled) setLibraryItems(data.items || []); })
        .catch((e) => { if (!cancelled) setLibraryError(e.message); })
        .finally(() => { if (!cancelled) setLibraryBusy(false); });
    }, 250);
    return () => { cancelled = true; clearTimeout(t); };
  }, [libraryKind, libraryQuery, result]);

  const full = parts.length >= ASSEMBLE_LIMITS.maxSegments;
  const addPart = (part) => {
    if (full) return setNotice(`At most ${ASSEMBLE_LIMITS.maxSegments} parts.`);
    setParts((prev) => [...prev, part]);
  };
  const addFromLibrary = (item) => {
    const name = item.title || item.model || (item.kind === "image" ? "Still" : "Clip");
    if (item.kind === "audio") return setMusic({ url: item.url, itemId: item.id, name });
    addPart(fromIncoming({ type: item.kind === "image" ? "still" : "clip", url: item.url, itemId: item.id, name }));
  };
  const addTitle = () => addPart({ id: newId(), type: "title", text: "", subtext: "", seconds: ASSEMBLE_LIMITS.title.default });

  const upload = async (file) => {
    const kind = file.type.startsWith("audio/") ? "audio" : file.type.startsWith("image/") ? "image" : file.type.startsWith("video/") ? "video" : null;
    if (!kind) return setError("Upload a video, an image or an audio file.");
    setUploading(1);
    try {
      const url = await uploadFile(apiKey, file, (pct) => setUploading(Math.max(1, pct)));
      if (kind === "audio") setMusic({ url, name: file.name });
      else addPart(fromIncoming({ type: kind === "image" ? "still" : "clip", url, name: file.name }));
    } catch (e) {
      setError(`Upload failed: ${e.message}`);
    } finally {
      setUploading(0);
    }
  };

  const update = (id, patch) => setParts((prev) => prev.map((p) => (p.id === id ? { ...p, ...patch } : p)));
  const move = (index, delta) => setParts((prev) => {
    const next = [...prev];
    const [p] = next.splice(index, 1);
    next.splice(index + delta, 0, p);
    return next;
  });
  const remove = (id) => setParts((prev) => prev.filter((p) => p.id !== id));

  // ── Length ─────────────────────────────────────────────────────────────────
  const lengths = useMemo(() => parts.map((p) => (p.type === "clip" ? segmentSeconds(p, durations[p.url]) : segmentSeconds(p))), [parts, durations]);
  const known = lengths.every((d) => Number.isFinite(d));
  const timeline = known && lengths.length ? assembleTimeline(lengths, transition, transitionSeconds) : null;
  const tooLong = timeline && timeline.total > ASSEMBLE_LIMITS.maxSeconds;
  const untitled = parts.some((p) => p.type === "title" && !p.text.trim());
  const hasMedia = parts.some((p) => p.type !== "title");
  const blocked = !hasMedia ? "Add at least one clip or still" : untitled ? "A title card has no text" : tooLong ? `Longer than ${ASSEMBLE_LIMITS.maxSeconds / 60} minutes` : null;

  const render = async () => {
    setRendering(true);
    setError(null);
    setNotice(null);
    try {
      const out = await assembleVideo({
        segments: parts.map(toRequestSegment),
        transition,
        transitionSeconds,
        size,
        fit,
        captions,
        music: music ? { url: music.url, itemId: music.itemId, volume: musicVolume, duck } : null,
        label: label.trim(),
      });
      const entry = { ...out, label: label.trim(), at: new Date().toISOString() };
      setResult(entry);
      onGenerationComplete?.({ url: out.url, type: "video", model: "Assemble", prompt: label.trim() || `${parts.length} parts` });
    } catch (e) {
      setError(e.message);
      onGenerationError?.(`Assemble failed: ${e.message?.slice(0, 120)}`);
    } finally {
      setRendering(false);
    }
  };

  // ── Render ─────────────────────────────────────────────────────────────────
  return (
    <div className="w-full h-full overflow-y-auto overflow-x-hidden bg-[#030303] text-white custom-scrollbar">
      <input
        ref={fileRef}
        type="file"
        className="hidden"
        accept="video/*,image/*,audio/*"
        onChange={(e) => {
          const file = e.target.files?.[0];
          e.target.value = "";
          if (file) upload(file);
        }}
      />
      <div className="max-w-7xl mx-auto px-4 py-4 sm:py-6 flex flex-col gap-4 pb-24">
        <header className="flex flex-wrap items-end justify-between gap-3">
          <div className="min-w-0">
            <h2 className="text-lg font-bold">Assemble</h2>
            <p className="text-xs text-white/40">Clips, stills and title cards → one finished video with transitions, captions and music. Free; rendered on the studio server.</p>
          </div>
          {parts.length > 0 && (
            <button type="button" className={CHIP} onClick={() => { if (confirm("Clear all parts?")) setParts([]); }}>Clear</button>
          )}
        </header>

        {(notice || error) && (
          <div className={`text-[11px] rounded-lg px-3 py-2 border flex justify-between gap-2 ${error ? "text-red-300 bg-red-500/10 border-red-500/20" : "text-emerald-200 bg-emerald-400/[0.06] border-emerald-400/20"}`}>
            <span className="break-words min-w-0">{error || notice}</span>
            <button type="button" className="text-white/40 hover:text-white shrink-0" onClick={() => { setError(null); setNotice(null); }} aria-label="Dismiss">✕</button>
          </div>
        )}

        <div className="grid grid-cols-1 lg:grid-cols-[320px_minmax(0,1fr)] gap-4 items-start">
          {/* Library browser */}
          <section className="rounded-2xl border border-white/10 bg-[#0a0a0a] p-3 flex flex-col gap-3">
            <div className="flex items-center gap-1">
              {LIBRARY_KINDS.map((k) => (
                <button key={k.id} type="button" onClick={() => setLibraryKind(k.id)} className={`px-2.5 py-1 rounded-lg text-[11px] font-semibold ${libraryKind === k.id ? "bg-primary/20 text-primary" : "text-white/50 hover:text-white"}`}>
                  {k.label}
                </button>
              ))}
              <button type="button" className={`${CHIP} ml-auto`} disabled={uploading > 0} onClick={() => fileRef.current?.click()}>
                {uploading ? `Uploading ${uploading}%` : "Upload"}
              </button>
            </div>
            <input className={INPUT} value={libraryQuery} placeholder="Search the Library" onChange={(e) => setLibraryQuery(e.target.value)} />
            {libraryError && <p className="text-[11px] text-red-300 break-words">{libraryError}</p>}
            <div className="grid grid-cols-2 gap-2 max-h-[60vh] overflow-y-auto custom-scrollbar">
              {libraryItems.map((item) => (
                <button key={item.id} type="button" onClick={() => addFromLibrary(item)} disabled={item.kind !== "audio" && full} title={item.prompt || item.model} className="group relative rounded-lg overflow-hidden border border-white/10 bg-black/40 text-left disabled:opacity-40">
                  {item.kind === "video" && <video src={`${item.url}#t=0.5`} className="w-full aspect-video object-cover" muted playsInline preload="metadata" onMouseOver={(e) => e.target.play().catch(() => {})} onMouseOut={(e) => { e.target.pause(); e.target.currentTime = 0; }} />}
                  {item.kind === "image" && <img src={item.url} alt="" className="w-full aspect-video object-cover" loading="lazy" />}
                  {item.kind === "audio" && <div className="w-full aspect-video flex items-center justify-center text-2xl text-white/30">♪</div>}
                  <span className="block px-1.5 py-1 text-[10px] text-white/60 truncate">{item.title || item.model}</span>
                  <span className="absolute top-1 right-1 px-1.5 py-0.5 rounded bg-black/70 text-[10px] font-semibold text-primary opacity-0 group-hover:opacity-100">{item.kind === "audio" ? "Use as music" : "+ Add"}</span>
                </button>
              ))}
              {!libraryBusy && !libraryItems.length && <p className="col-span-2 text-[11px] text-white/30 py-6 text-center">Nothing here yet.</p>}
            </div>
          </section>

          {/* Timeline and settings */}
          <section className="flex flex-col gap-4 min-w-0">
            <div className="rounded-2xl border border-white/10 bg-[#0a0a0a] p-3 flex flex-col gap-2">
              <div className="flex items-center gap-2">
                <h3 className="text-[12px] font-semibold text-white/80">Parts</h3>
                <span className="text-[11px] text-white/35">{parts.length}/{ASSEMBLE_LIMITS.maxSegments}</span>
                <button type="button" className={`${CHIP} ml-auto`} disabled={full} onClick={addTitle}>+ Title card</button>
              </div>
              {!parts.length && <p className="text-[12px] text-white/35 py-8 text-center">Add clips and stills from the Library, upload them, or send a Storyboard here with its “Assemble” button.</p>}
              {parts.map((part, i) => (
                <PartRow
                  key={part.id}
                  part={part}
                  index={i}
                  last={i === parts.length - 1}
                  sourceSeconds={durations[part.url]}
                  seconds={lengths[i]}
                  starts={timeline?.starts[i]}
                  captions={captions}
                  onChange={(patch) => update(part.id, patch)}
                  onMove={(d) => move(i, d)}
                  onRemove={() => remove(part.id)}
                />
              ))}
            </div>

            <div className="rounded-2xl border border-white/10 bg-[#0a0a0a] p-3 grid grid-cols-1 md:grid-cols-2 gap-4">
              <div className="flex flex-col gap-2">
                <Label>Transition</Label>
                <div className="flex flex-wrap gap-1">
                  {TRANSITIONS.map((t) => (
                    <button key={t.id} type="button" title={t.hint} onClick={() => setTransition(t.id)} className={`px-2.5 py-1 rounded-lg text-[11px] font-semibold border ${transition === t.id ? "bg-primary/20 text-primary border-primary/30" : "border-white/10 text-white/60 hover:text-white"}`}>{t.label}</button>
                  ))}
                  {transition !== "cut" && (
                    <label className="flex items-center gap-1 text-[11px] text-white/50 ml-1">
                      <input type="number" className={NUM} min={ASSEMBLE_LIMITS.transition.min} max={ASSEMBLE_LIMITS.transition.max} step="0.1" value={transitionSeconds} onChange={(e) => setTransitionSeconds(Number(e.target.value))} /> s
                    </label>
                  )}
                </div>
                <Label>Frame</Label>
                <div className="flex flex-wrap gap-1 items-center">
                  <select className={`${INPUT} w-auto`} value={size} onChange={(e) => setSize(e.target.value)}>
                    {SIZES.map((s) => <option key={s.id} value={s.id}>{s.label}</option>)}
                  </select>
                  {[["cover", "Fill (crop)"], ["contain", "Fit (bars)"]].map(([id, text]) => (
                    <button key={id} type="button" onClick={() => setFit(id)} className={`px-2.5 py-1 rounded-lg text-[11px] font-semibold border ${fit === id ? "bg-primary/20 text-primary border-primary/30" : "border-white/10 text-white/60 hover:text-white"}`}>{text}</button>
                  ))}
                </div>
                <label className="flex items-center gap-2 text-[12px] text-white/70 mt-1">
                  <input type="checkbox" checked={captions} onChange={(e) => setCaptions(e.target.checked)} />
                  Burn in captions <span className="text-white/35 text-[11px]">(each part's caption, at the bottom)</span>
                </label>
              </div>

              <div className="flex flex-col gap-2">
                <Label>Music</Label>
                {music ? (
                  <>
                    <div className="flex items-center gap-2 text-[12px] text-white/80 min-w-0">
                      <span className="text-white/40">♪</span>
                      <span className="truncate flex-1" title={music.name}>{music.name}</span>
                      <button type="button" className={CHIP} onClick={() => setMusic(null)}>Remove</button>
                    </div>
                    <audio src={music.url} controls className="w-full h-8" preload="none" />
                    <label className="flex items-center gap-2 text-[11px] text-white/50">
                      Level
                      <input type="range" className="flex-1" min={MUSIC.minVolume} max={MUSIC.maxVolume} step="0.05" value={musicVolume} onChange={(e) => setMusicVolume(Number(e.target.value))} />
                      <span className="w-9 text-right">{Math.round(musicVolume * 100)}%</span>
                    </label>
                    <label className="flex items-center gap-2 text-[12px] text-white/70">
                      <input type="checkbox" checked={duck} onChange={(e) => setDuck(e.target.checked)} />
                      Duck under speech <span className="text-white/35 text-[11px]">(drops while the clips have sound)</span>
                    </label>
                  </>
                ) : (
                  <p className="text-[11px] text-white/35">None. Pick a track under “Music” in the Library, or upload one. It loops to the length and fades out at the end.</p>
                )}
                <Label>Name</Label>
                <input className={INPUT} value={label} maxLength={80} placeholder="Shown in the Library (optional)" onChange={(e) => setLabel(e.target.value)} />
              </div>
            </div>

            <div className="flex flex-wrap items-center gap-3">
              <button type="button" onClick={render} disabled={rendering || Boolean(blocked)} title={blocked || ""} className="px-5 py-2.5 rounded-xl font-bold text-black bg-[#22d3ee] hover:brightness-110 disabled:opacity-40">
                {rendering ? "Assembling…" : "Assemble"}
                <span className="ml-2 text-[11px] font-semibold text-black/60">Free</span>
              </button>
              <span className="text-[12px] text-white/50">
                {timeline ? `${formatSeconds(timeline.total)} finished` : parts.length ? "Measuring clips…" : ""}
                {timeline && timeline.overlap > 0 && ` · ${formatSeconds(timeline.overlap)} dissolves`}
              </span>
              {blocked && parts.length > 0 && <span className="text-[11px] text-amber-300/80">{blocked}</span>}
              {rendering && <span className="text-[11px] text-white/40">Rendering on the server; a minute or two for a few minutes of footage. Keep this tab open.</span>}
            </div>

            {result && (
              <div className="rounded-2xl border border-white/10 bg-[#0a0a0a] overflow-hidden">
                <video src={result.url} controls playsInline className="w-full max-h-[70vh] bg-black" />
                <div className="p-3 flex flex-wrap items-center gap-2 text-[12px] text-white/60">
                  <span className="px-2 py-0.5 rounded bg-primary/10 border border-primary/20 text-[10px] font-semibold text-primary">Assemble</span>
                  <span>{result.label || `${result.parts} parts`} · {formatSeconds(result.duration)} · {result.width}×{result.height}</span>
                  <a href={result.url} target="_blank" rel="noreferrer" className={`${CHIP} ml-auto`}>Open</a>
                  <span className="text-[11px] text-white/35">Saved in the Library.</span>
                </div>
                {result.warnings?.length > 0 && (
                  <ul className="px-3 pb-3 text-[11px] text-amber-300/80 list-disc list-inside">
                    {result.warnings.map((w) => <li key={w}>{w}</li>)}
                  </ul>
                )}
              </div>
            )}
          </section>
        </div>
      </div>
    </div>
  );
}

const Label = ({ children }) => <span className="text-[11px] font-semibold uppercase tracking-wide text-white/40">{children}</span>;

function PartRow({ part, index, last, sourceSeconds, seconds, starts, captions, onChange, onMove, onRemove }) {
  const num = (v) => (v === "" ? null : Number(v));
  return (
    <div className="flex gap-3 rounded-xl border border-white/[0.07] bg-white/[0.02] p-2">
      <div className="w-28 shrink-0 rounded-lg overflow-hidden bg-black/50 aspect-video flex items-center justify-center">
        {part.type === "clip" && <video src={`${part.url}#t=${(part.start || 0) + 0.5}`} className="w-full h-full object-cover" muted playsInline preload="metadata" />}
        {part.type === "still" && <img src={part.url} alt="" className="w-full h-full object-cover" />}
        {part.type === "title" && <span className="px-1 text-[10px] font-bold text-white/70 text-center line-clamp-3">{part.text || "Title"}</span>}
      </div>
      <div className="flex-1 min-w-0 flex flex-col gap-1.5">
        <div className="flex items-center gap-2 min-w-0">
          <span className="text-[10px] font-semibold text-white/40">{index + 1}</span>
          <span className="px-1.5 py-0.5 rounded bg-white/5 text-[10px] font-semibold text-white/60">{TYPE_LABEL[part.type]}</span>
          {part.type !== "title" && <span className="text-[11px] text-white/70 truncate" title={part.name}>{part.name}</span>}
          <span className="ml-auto text-[10px] text-white/35 shrink-0">
            {Number.isFinite(seconds) ? formatSeconds(seconds) : "…"}{Number.isFinite(starts) ? ` @ ${formatSeconds(starts)}` : ""}
          </span>
        </div>
        {part.type === "title" && (
          <div className="flex flex-col sm:flex-row gap-1.5">
            <input className={INPUT} value={part.text} maxLength={ASSEMBLE_LIMITS.titleText} placeholder="Title" onChange={(e) => onChange({ text: e.target.value })} />
            <input className={INPUT} value={part.subtext} maxLength={ASSEMBLE_LIMITS.titleText} placeholder="Subtitle (optional)" onChange={(e) => onChange({ subtext: e.target.value })} />
          </div>
        )}
        <div className="flex flex-wrap items-center gap-2 text-[11px] text-white/50">
          {part.type === "clip" ? (
            <>
              <label className="flex items-center gap-1">From <input type="number" className={NUM} min="0" step="0.1" value={part.start || 0} onChange={(e) => onChange({ start: num(e.target.value) || 0 })} /></label>
              <label className="flex items-center gap-1">to <input type="number" className={NUM} min="0" step="0.1" value={part.end ?? ""} placeholder={Number.isFinite(sourceSeconds) ? sourceSeconds.toFixed(1) : "end"} onChange={(e) => onChange({ end: num(e.target.value) })} /> s</label>
              <label className="flex items-center gap-1"><input type="checkbox" checked={Boolean(part.muted)} onChange={(e) => onChange({ muted: e.target.checked })} /> Mute</label>
            </>
          ) : (
            <label className="flex items-center gap-1">Hold <input type="number" className={NUM} min={ASSEMBLE_LIMITS[part.type].min} max={ASSEMBLE_LIMITS[part.type].max} step="0.5" value={part.seconds} onChange={(e) => onChange({ seconds: num(e.target.value) })} /> s</label>
          )}
          <span className="ml-auto flex items-center gap-1">
            <button type="button" className={CHIP} disabled={index === 0} onClick={() => onMove(-1)} aria-label="Move up">↑</button>
            <button type="button" className={CHIP} disabled={last} onClick={() => onMove(1)} aria-label="Move down">↓</button>
            <button type="button" className={CHIP} onClick={onRemove} aria-label="Remove">✕</button>
          </span>
        </div>
        {captions && part.type !== "title" && (
          <input className={INPUT} value={part.caption || ""} maxLength={ASSEMBLE_LIMITS.caption} placeholder="Caption for this part (optional)" onChange={(e) => onChange({ caption: e.target.value })} />
        )}
      </div>
    </div>
  );
}

"use client";

// 3D studio: text or image to a textured 3D model (GLB) with Tripo P2 or H3.1,
// shown in an in-browser viewer. The gateway runs these on Tripo's own API
// when TRIPO_API_KEY is set and on fal otherwise (same price); finished models
// and their preview renders are copied to the Library. A finished model can be
// rigged, animated and exported (ThreeDNextSteps); each step is a new job here.

import { useState, useEffect, useMemo, useRef, useCallback } from "react";
import { generate3D, run3DTool, uploadFile, resumeRequest } from "../muapi.js";
import { threeDModels } from "../models.js";
import { estimateCost } from "../pricing.js";
import { listLibrary } from "../library/client.js";
import ModelViewer from "./ModelViewer.jsx";
import ThreeDNextSteps from "./ThreeDNextSteps.jsx";
import { isViewableModel } from "../threeD.js";
import { sendToStudio } from "../handoff.js";

const PERSIST_KEY = "hg_3d_studio_jobs";
const MAX_JOBS = 30;

const BTN = "px-3 py-1.5 rounded-lg text-xs font-semibold border transition-all disabled:opacity-40 disabled:cursor-not-allowed";
const BTN_GHOST = `${BTN} text-white/80 bg-white/[0.04] border-white/10 hover:bg-white/[0.08]`;
const BTN_PRIMARY = `${BTN} text-black bg-[#22d3ee] border-[#22d3ee]/20 hover:opacity-90 shadow-lg shadow-[#22d3ee]/20`;
const INPUT = "w-full min-w-0 bg-[#030303] border border-white/10 rounded-lg px-2.5 py-1.5 text-xs text-white placeholder:text-white/25 focus:outline-none focus:border-[#22d3ee]/50";
const LABEL = "block text-[10px] font-bold uppercase tracking-wider text-white/40 mb-1";

const FAMILIES = [
  { id: "p2", label: "Tripo P2", hint: "Clean, game-ready topology; quads optional" },
  { id: "h31", label: "Tripo H3.1", hint: "Most detail, cheapest" },
];

const DEFAULT_OPTIONS = { texture: true, pbr: true, texture_quality: "standard", quad: false, geometry_quality: "standard", face_limit: "", auto_size: false };

const modelFor = (family, mode) => threeDModels.find((m) => m.id === `tripo-${family}-${mode}`);
const formatUsd = (usd) => (usd === null || usd === undefined ? "—" : `$${usd < 1 ? usd.toFixed(usd < 0.1 ? 3 : 2) : usd.toFixed(2)}`);
const newId = () => `${Date.now().toString(36)}${Math.random().toString(36).slice(2, 6)}`;

function loadJobs() {
  try {
    const jobs = JSON.parse(localStorage.getItem(PERSIST_KEY) || "[]");
    return Array.isArray(jobs) ? jobs : [];
  } catch {
    return [];
  }
}

// The library's own copies of a job's outputs ({ model, preview } local URLs),
// once the server has saved them. Provider links can't always be shown in the
// viewer: Tripo's file host sends no CORS header, so the browser refuses them.
async function localCopies(requestId, { tries = 30, waitMs = 2000 } = {}) {
  for (let i = 0; i < tries; i++) {
    try {
      const { items = [] } = await listLibrary({ requestId, limit: 10 });
      const mine = items.filter((it) => it.requestId === requestId);
      const model = mine.find((it) => it.kind === "model");
      if (model?.localUrl) return { model: model.localUrl, preview: mine.find((it) => it.kind === "image")?.localUrl || null };
      if (model && model.copyStatus !== "pending" && model.copyStatus !== "copying") return null;
    } catch { /* library unavailable: fall back to the provider link */ }
    await new Promise((r) => setTimeout(r, waitMs));
  }
  return null;
}

function saveJobs(jobs) {
  try { localStorage.setItem(PERSIST_KEY, JSON.stringify(jobs.slice(0, MAX_JOBS))); } catch { /* storage full or blocked */ }
}

// Only the options this model takes, with empty values dropped.
function requestOptions(model, options) {
  const out = {};
  for (const key of Object.keys(model?.inputs || {})) {
    if (key === "prompt") continue;
    const value = options[key];
    if (value === "" || value === undefined || value === null) continue;
    out[key] = key === "face_limit" ? Number(value) : value;
  }
  return out;
}

function Toggle({ label, checked, onChange, disabled, hint }) {
  return (
    <label className={`flex items-center justify-between gap-3 text-xs ${disabled ? "opacity-40" : "text-white/80"}`} title={hint}>
      <span>{label}</span>
      <input type="checkbox" className="accent-[#22d3ee]" checked={Boolean(checked)} disabled={disabled} onChange={(e) => onChange(e.target.checked)} />
    </label>
  );
}

export default function ThreeDStudio({ apiKey, onGenerationComplete, onGenerationError }) {
  const [mode, setMode] = useState("image");
  const [family, setFamily] = useState("p2");
  const [prompt, setPrompt] = useState("");
  const [negative, setNegative] = useState("");
  const [imageUrl, setImageUrl] = useState("");
  const [upload, setUpload] = useState(null);
  const [options, setOptions] = useState(DEFAULT_OPTIONS);
  const [jobs, setJobs] = useState([]);
  const [selectedId, setSelectedId] = useState(null);
  const [formError, setFormError] = useState(null);
  const fileRef = useRef(null);
  const resumed = useRef(false);

  const model = modelFor(family, mode);
  const set = (key) => (value) => setOptions((o) => ({ ...o, [key]: value }));
  const params = useMemo(() => requestOptions(model, options), [model, options]);
  const estimate = useMemo(() => estimateCost(model.endpoint, params), [model, params]);
  const qualities = model.inputs.texture_quality.enum;
  const textured = options.pbr || options.texture;

  const updateJob = useCallback((id, patch) => {
    setJobs((list) => {
      const next = list.map((j) => (j.id === id ? { ...j, ...patch } : j));
      saveJobs(next);
      return next;
    });
  }, []);

  const finish = useCallback(async (job, result) => {
    const [remoteModel, remotePreview] = result.outputs || [result.url];
    if (!remoteModel) {
      updateJob(job.id, { status: "failed", error: "No model file came back" });
      return;
    }
    updateJob(job.id, { status: "saving" });
    const local = job.requestId ? await localCopies(job.requestId) : null;
    const modelUrl = local?.model || remoteModel;
    // Rigs, animations and exports have no render of their own: keep the parent's.
    const previewUrl = local?.preview || remotePreview || job.previewUrl || null;
    updateJob(job.id, { status: "done", modelUrl, previewUrl, remoteModelUrl: remoteModel });
    onGenerationComplete?.({ type: "3d", url: modelUrl, model: job.modelName, prompt: job.prompt });
  }, [updateJob, onGenerationComplete]);

  const fail = useCallback((job, error) => {
    updateJob(job.id, { status: "failed", error: error?.message || String(error) });
    onGenerationError?.(error?.message || String(error));
  }, [updateJob, onGenerationError]);

  // Restore the session's jobs; pick up ones still running before a reload.
  useEffect(() => {
    if (resumed.current) return;
    resumed.current = true;
    const saved = loadJobs();
    setJobs(saved);
    setSelectedId(saved.find((j) => j.status === "done")?.id || null);
    for (const job of saved) {
      if ((job.status === "running" || job.status === "saving") && job.requestId) {
        resumeRequest(job.requestId, 600).then((r) => finish(job, r)).catch((e) => fail(job, e));
      } else if (job.status === "running") {
        updateJob(job.id, { status: "failed", error: "Interrupted before the request was accepted" });
      } else if (job.status === "done" && job.requestId && !String(job.modelUrl).startsWith("/")) {
        // Finished before the library copy existed: switch to the local copy.
        localCopies(job.requestId, { tries: 1 }).then((local) => local && updateJob(job.id, { modelUrl: local.model, previewUrl: local.preview || job.previewUrl, remoteModelUrl: job.modelUrl }));
      }
    }
  }, [finish, fail, updateJob]);

  const onFile = async (file) => {
    if (!file) return;
    if (!/^image\/(png|jpe?g|webp)$/.test(file.type)) {
      setFormError("Use a PNG, JPEG or WebP image.");
      return;
    }
    setFormError(null);
    setUpload({ name: file.name, pct: 0 });
    try {
      const url = await uploadFile(apiKey, file, (pct) => setUpload({ name: file.name, pct }));
      setImageUrl(url);
    } catch (e) {
      setFormError(`Upload failed: ${e.message}`);
    } finally {
      setUpload(null);
    }
  };

  const generate = () => {
    setFormError(null);
    if (mode === "text" && !prompt.trim()) return setFormError("Describe the object or character.");
    if (mode === "image" && !/^https:\/\//.test(imageUrl.trim())) return setFormError("Upload an image or paste an https image link.");
    const job = {
      id: newId(),
      mode,
      model: model.id,
      modelName: model.name,
      prompt: mode === "text" ? prompt.trim() : "",
      imageUrl: mode === "image" ? imageUrl.trim() : "",
      estimate: estimate.usd,
      status: "running",
      startedAt: Date.now(),
    };
    setJobs((list) => {
      const next = [job, ...list].slice(0, MAX_JOBS);
      saveJobs(next);
      return next;
    });
    setSelectedId(job.id);
    let requestId = null;
    generate3D(apiKey, {
      model: model.id,
      ...params,
      prompt: job.prompt,
      negative_prompt: mode === "text" ? negative.trim() : "",
      image_url: job.imageUrl,
      onRequestId: (id) => { requestId = id; updateJob(job.id, { requestId: id }); },
    })
      .then((r) => finish({ ...job, requestId }, r))
      .catch((e) => fail(job, e));
  };

  // A rig / animation / export of the selected model, as a new job.
  const runTool = (endpoint, label, payload, extra = {}) => {
    const source = jobs.find((j) => j.id === selectedId);
    if (!source?.requestId) return;
    const job = {
      id: newId(),
      kind: extra.kind,
      parentId: source.id,
      model: endpoint,
      modelName: label,
      prompt: source.prompt,
      imageUrl: source.imageUrl,
      previewUrl: source.previewUrl || null,
      rigType: extra.rigType || source.rigType || null,
      estimate: extra.estimate ?? null,
      status: "running",
      startedAt: Date.now(),
    };
    setJobs((list) => {
      const next = [job, ...list].slice(0, MAX_JOBS);
      saveJobs(next);
      return next;
    });
    setSelectedId(job.id);
    let requestId = null;
    run3DTool(apiKey, endpoint, { source_request_id: source.requestId, ...payload }, (id) => { requestId = id; updateJob(job.id, { requestId: id }); })
      .then((r) => finish({ ...job, requestId }, r))
      .catch((e) => fail(job, e));
  };

  const selected = jobs.find((j) => j.id === selectedId) || null;
  const running = jobs.filter((j) => j.status === "running" || j.status === "saving").length;

  return (
    <div className="h-full w-full flex flex-col lg:flex-row bg-[#050505] text-white overflow-hidden">
      {/* Controls */}
      <aside className="w-full lg:w-[360px] shrink-0 border-b lg:border-b-0 lg:border-r border-white/[0.06] p-4 space-y-4 overflow-y-auto">
        <div>
          <h1 className="text-sm font-bold">3D Studio</h1>
          <p className="text-[11px] text-white/45 mt-0.5">Image or text to a textured 3D model (GLB). Rigging and animation are next.</p>
        </div>

        <div className="grid grid-cols-2 gap-1 p-1 rounded-lg bg-white/[0.04] border border-white/[0.06]">
          {[["image", "Image → 3D"], ["text", "Text → 3D"]].map(([id, label]) => (
            <button key={id} type="button" onClick={() => setMode(id)} className={`py-1.5 rounded-md text-xs font-semibold ${mode === id ? "bg-[#22d3ee] text-black" : "text-white/60 hover:text-white"}`}>{label}</button>
          ))}
        </div>

        <div>
          <span className={LABEL}>Model</span>
          <div className="space-y-1.5">
            {FAMILIES.map((f) => (
              <button key={f.id} type="button" onClick={() => setFamily(f.id)} className={`w-full text-left px-3 py-2 rounded-lg border text-xs ${family === f.id ? "border-[#22d3ee]/50 bg-[#22d3ee]/[0.06]" : "border-white/10 bg-white/[0.02] hover:bg-white/[0.05]"}`}>
                <span className="font-semibold">{f.label}</span>
                <span className="block text-[10px] text-white/45">{f.hint}</span>
              </button>
            ))}
          </div>
        </div>

        {mode === "image" ? (
          <div>
            <span className={LABEL}>Image</span>
            <div
              onDragOver={(e) => e.preventDefault()}
              onDrop={(e) => { e.preventDefault(); onFile(e.dataTransfer.files?.[0]); }}
              onClick={() => fileRef.current?.click()}
              className="cursor-pointer rounded-lg border border-dashed border-white/15 hover:border-[#22d3ee]/40 bg-white/[0.02] aspect-square flex items-center justify-center overflow-hidden"
            >
              {upload ? (
                <span className="text-[11px] text-white/50">Uploading {upload.name}… {Math.round(upload.pct || 0)}%</span>
              ) : imageUrl ? (
                <img src={imageUrl} alt="Input" className="w-full h-full object-contain" />
              ) : (
                <span className="text-[11px] text-white/40 px-6 text-center">Drop or click to upload one image of a single object or character on a plain background.</span>
              )}
            </div>
            <input ref={fileRef} type="file" accept="image/png,image/jpeg,image/webp" className="hidden" onChange={(e) => { onFile(e.target.files?.[0]); e.target.value = ""; }} />
            <input value={imageUrl} onChange={(e) => setImageUrl(e.target.value)} placeholder="…or paste an https image link" className={`${INPUT} mt-2`} />
          </div>
        ) : (
          <div className="space-y-2">
            <div>
              <span className={LABEL}>Describe it</span>
              <textarea value={prompt} onChange={(e) => setPrompt(e.target.value)} rows={4} placeholder="A stylised wooden fishing boat with a red stripe, 3 m long" className={`${INPUT} resize-y`} />
            </div>
            <div>
              <span className={LABEL}>Avoid (optional)</span>
              <input value={negative} onChange={(e) => setNegative(e.target.value)} placeholder="text, logos, base, ground plane" className={INPUT} />
            </div>
          </div>
        )}

        <div className="space-y-2 rounded-lg border border-white/[0.06] bg-white/[0.02] p-3">
          <Toggle label="PBR materials" checked={options.pbr} onChange={set("pbr")} hint="Metallic, roughness and normal maps (turns texture on)" />
          <Toggle label="Texture" checked={textured} disabled={options.pbr} onChange={set("texture")} hint="Off = bare grey mesh (cheaper)" />
          <div className={textured ? "" : "opacity-40 pointer-events-none"}>
            <span className={LABEL}>Texture quality</span>
            <select value={qualities.includes(options.texture_quality) ? options.texture_quality : "standard"} onChange={(e) => set("texture_quality")(e.target.value)} className={INPUT}>
              {qualities.map((q) => <option key={q} value={q}>{q}</option>)}
            </select>
          </div>
          {model.inputs.quad && <Toggle label="Quad mesh" checked={options.quad} onChange={set("quad")} hint="Four-sided polygons, easier to edit and rig" />}
          {model.inputs.geometry_quality && (
            <div>
              <span className={LABEL}>Geometry</span>
              <select value={options.geometry_quality} onChange={(e) => set("geometry_quality")(e.target.value)} className={INPUT}>
                <option value="standard">standard</option>
                <option value="detailed">detailed (+$0.20)</option>
              </select>
            </div>
          )}
          <div>
            <span className={LABEL}>Max faces (optional)</span>
            <input type="number" min={48} value={options.face_limit} onChange={(e) => set("face_limit")(e.target.value)} placeholder="Automatic" className={INPUT} />
          </div>
          <Toggle label="Real-world size (metres)" checked={options.auto_size} onChange={set("auto_size")} hint="Scale the model for AR or a game engine" />
        </div>

        {formError && <p className="rounded-lg border border-red-500/20 bg-red-500/10 px-3 py-2 text-[12px] text-red-200">{formError}</p>}

        <div className="flex items-center justify-between gap-3">
          <div className="text-[11px] text-white/50" title={estimate.basis}>
            <span className="text-white text-sm font-bold tabular-nums">{formatUsd(estimate.usd)}</span> per model
          </div>
          <button type="button" className={BTN_PRIMARY} disabled={Boolean(upload)} onClick={generate}>Generate 3D</button>
        </div>
        <p className="text-[10px] text-white/30">Runs on Tripo's API when its key is set, otherwise on fal at the same price. Usually 1–3 minutes.</p>
      </aside>

      {/* Viewer + history */}
      <main className="flex-1 min-w-0 flex flex-col">
        <div className="flex-1 min-h-[320px] relative bg-[radial-gradient(ellipse_at_center,rgba(34,211,238,0.06),transparent_70%)]">
          {selected?.status === "done" && !isViewableModel(selected.modelUrl) ? (
            <div className="absolute inset-0 flex flex-col items-center justify-center gap-3 px-8 text-center">
              {selected.previewUrl && <img src={selected.previewUrl} alt="" className="max-h-[45%] object-contain opacity-60" />}
              <p className="text-[12px] text-white/60">{selected.modelName} is ready. This format opens in Blender, Unity or Unreal, not in the browser.</p>
              <a href={selected.modelUrl} download className={BTN_PRIMARY}>Download {String(selected.modelUrl).split(/[?#]/)[0].split(".").pop().toUpperCase()}</a>
            </div>
          ) : selected?.status === "done" ? (
            <ModelViewer src={selected.modelUrl} alt={selected.prompt || selected.modelName} className="absolute inset-0" />
          ) : selected?.status === "running" || selected?.status === "saving" ? (
            <div className="absolute inset-0 flex flex-col items-center justify-center gap-2 text-white/50 text-xs">
              <div className="w-6 h-6 rounded-full border-2 border-[#22d3ee]/30 border-t-[#22d3ee] animate-spin" />
              {selected.status === "saving" ? "Saving the model to the Library…" : `Building the model with ${selected.modelName}…`}
            </div>
          ) : selected?.status === "failed" ? (
            <div className="absolute inset-0 flex items-center justify-center px-8 text-center text-[12px] text-red-200/80">{selected.error}</div>
          ) : (
            <div className="absolute inset-0 flex items-center justify-center text-[12px] text-white/30">Your models appear here. Drag to orbit, scroll to zoom.</div>
          )}
          {selected?.status === "done" && isViewableModel(selected.modelUrl) && (
            <div className="absolute top-3 right-3 flex gap-2">
              <button type="button" className={BTN_GHOST} title="Frame this model in the Camera Stage and make a photoreal first frame" onClick={() => sendToStudio("camera-stage", { modelUrl: selected.modelUrl, name: selected.modelName || "3D model", subject: selected.prompt?.slice(0, 120) })}>Set up a shot</button>
              <a href={selected.modelUrl} download className={BTN_GHOST}>Download GLB</a>
              {selected.previewUrl && <a href={selected.previewUrl} target="_blank" rel="noreferrer" className={BTN_GHOST}>Preview image</a>}
            </div>
          )}
        </div>

        {selected?.status === "done" && selected.requestId && (
          <div className="shrink-0 border-t border-white/[0.06] p-3">
            <ThreeDNextSteps apiKey={apiKey} job={selected} onRun={runTool} />
          </div>
        )}

        <div className="shrink-0 border-t border-white/[0.06] p-3">
          <div className="flex items-center justify-between mb-2">
            <span className={LABEL}>This session{running ? ` · ${running} running` : ""}</span>
            <span className="text-[10px] text-white/30">Every model is also saved in the Library (3D filter).</span>
          </div>
          {jobs.length === 0 ? (
            <p className="text-[11px] text-white/30">No models yet.</p>
          ) : (
            <div className="flex gap-2 overflow-x-auto pb-1">
              {jobs.map((job) => (
                <button
                  key={job.id}
                  type="button"
                  onClick={() => setSelectedId(job.id)}
                  title={job.prompt || job.imageUrl}
                  className={`shrink-0 w-24 rounded-lg border overflow-hidden text-left ${job.id === selectedId ? "border-[#22d3ee]/60" : "border-white/10 hover:border-white/25"}`}
                >
                  <div className="h-20 bg-white/[0.03] flex items-center justify-center">
                    {job.status === "done" && job.previewUrl ? (
                      <img src={job.previewUrl} alt="" className="w-full h-full object-cover" />
                    ) : job.imageUrl ? (
                      <img src={job.imageUrl} alt="" className={`w-full h-full object-cover ${job.status === "done" ? "" : "opacity-40"}`} />
                    ) : (
                      <span className="text-[10px] text-white/30">3D</span>
                    )}
                  </div>
                  <div className="px-1.5 py-1 text-[9px] text-white/50 truncate">
                    {job.status === "running" ? "Building…" : job.status === "saving" ? "Saving…" : job.status === "failed" ? "Failed" : job.modelName.replace(/ \(.*\)$/, "")}
                  </div>
                </button>
              ))}
            </div>
          )}
        </div>
      </main>
    </div>
  );
}

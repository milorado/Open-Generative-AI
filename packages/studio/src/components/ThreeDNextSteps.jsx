"use client";

// The 3D Studio's next steps for a finished model: rig check (free), auto-rig
// (skeleton naming for bipeds), animation presets on a Tripo rig, and export to
// FBX / USDZ / OBJ / … Each paid step becomes a new job in the session (onRun);
// the rig check just answers here. All of them run through the gateway, which
// resolves the source model (lib/tripo/source.js).

import { useState, useEffect } from "react";
import { run3DTool } from "../muapi.js";
import { estimateTripo } from "../pricing.js";
import {
  RIG_TYPES,
  RIG_SPECS,
  RIG_SPEC_LABELS,
  DEFAULT_RIG_SPEC,
  EXPORT_FORMATS,
  EXPORT_FORMAT_HINTS,
  ANIMATION_PRESETS,
  MAX_ANIMATIONS,
  presetLabel,
  isViewableModel,
} from "../threeD.js";

const BTN = "px-3 py-1.5 rounded-lg text-xs font-semibold border transition-all disabled:opacity-40 disabled:cursor-not-allowed";
const BTN_GHOST = `${BTN} text-white/80 bg-white/[0.04] border-white/10 hover:bg-white/[0.08]`;
const BTN_PRIMARY = `${BTN} text-black bg-[#22d3ee] border-[#22d3ee]/20 hover:opacity-90`;
const INPUT = "bg-[#030303] border border-white/10 rounded-lg px-2 py-1 text-xs text-white focus:outline-none focus:border-[#22d3ee]/50";
const STEP = "rounded-lg border border-white/[0.06] bg-white/[0.02] p-3 space-y-2 min-w-[220px] flex-1";
const TITLE = "text-[10px] font-bold uppercase tracking-wider text-white/40";

const usd = (endpoint, params) => estimateTripo(endpoint, params).usd;
const money = (n) => (n === 0 ? "free" : `$${n.toFixed(2)}`);

export default function ThreeDNextSteps({ apiKey, job, onRun }) {
  const kind = job.kind || "model";
  const tripoRig = kind === "rig" && String(job.requestId || "").startsWith("tp_");
  const [check, setCheck] = useState(null);
  const [rigType, setRigType] = useState(job.rigType || "biped");
  const [spec, setSpec] = useState(DEFAULT_RIG_SPEC);
  const [animations, setAnimations] = useState([]);
  const [inPlace, setInPlace] = useState(true);
  const [format, setFormat] = useState("FBX");

  const presets = ANIMATION_PRESETS[job.rigType || rigType] || [];

  // A different model: start its steps fresh.
  useEffect(() => {
    setCheck(null);
    setRigType(job.rigType || "biped");
    const list = ANIMATION_PRESETS[job.rigType || "biped"] || [];
    setAnimations(list.filter((p) => /:(idle|walk|run)$/.test(p)).slice(0, MAX_ANIMATIONS));
  }, [job.id, job.rigType]);

  const runCheck = () => {
    setCheck({ status: "running" });
    run3DTool(apiKey, "tripo-rig-check", { source_request_id: job.requestId })
      .then((r) => {
        const data = r.data || {};
        setCheck({ status: "done", riggable: data.riggable, rigType: data.rig_type });
        if (data.rig_type && RIG_TYPES.includes(data.rig_type)) setRigType(data.rig_type);
      })
      .catch((e) => setCheck({ status: "failed", error: e.message }));
  };

  const toggleAnimation = (preset) => {
    setAnimations((list) => (list.includes(preset) ? list.filter((p) => p !== preset) : list.length >= MAX_ANIMATIONS ? list : [...list, preset]));
  };

  const rigPayload = { rig_type: rigType, ...(rigType === "biped" ? { spec } : {}) };
  const animatePayload = { animations, animate_in_place: inPlace };

  return (
    <div className="flex flex-wrap gap-2">
      {kind === "model" && (
        <div className={STEP}>
          <div className="flex items-center justify-between gap-2">
            <span className={TITLE}>Rig</span>
            <button type="button" className={BTN_GHOST} disabled={check?.status === "running"} onClick={runCheck}>
              {check?.status === "running" ? "Checking…" : "Check (free)"}
            </button>
          </div>
          {check?.status === "done" && (
            <p className={`text-[11px] ${check.riggable ? "text-emerald-300/80" : "text-amber-200/80"}`}>
              {check.riggable ? `Riggable as ${check.rigType || "biped"}.` : "Tripo says this model can't be rigged as is."}
            </p>
          )}
          {check?.status === "failed" && <p className="text-[11px] text-red-200/80 break-words">{check.error}</p>}
          <div className="flex flex-wrap items-center gap-2">
            <select value={rigType} onChange={(e) => setRigType(e.target.value)} className={INPUT} aria-label="Rig type">
              {RIG_TYPES.map((t) => <option key={t} value={t}>{t}</option>)}
            </select>
            {rigType === "biped" && (
              <select value={spec} onChange={(e) => setSpec(e.target.value)} className={INPUT} aria-label="Skeleton naming">
                {RIG_SPECS.map((s) => <option key={s} value={s}>{RIG_SPEC_LABELS[s]} bones</option>)}
              </select>
            )}
          </div>
          <button
            type="button"
            className={BTN_PRIMARY}
            onClick={() => onRun("tripo-rig", `Rig · ${rigType}${rigType === "biped" ? ` (${RIG_SPEC_LABELS[spec]})` : ""}`, rigPayload, { kind: "rig", rigType, estimate: usd("tripo-rig", rigPayload) })}
          >
            Rig · {money(usd("tripo-rig", rigPayload))}
          </button>
          <p className="text-[10px] text-white/30">If Tripo is unavailable, Meshy on fal rigs it instead ($0.80, its own skeleton, no presets).</p>
        </div>
      )}

      {kind === "rig" && tripoRig && (
        <div className={STEP}>
          <span className={TITLE}>Animate · up to {MAX_ANIMATIONS}</span>
          {presets.length === 0 ? (
            <p className="text-[11px] text-white/45">Tripo has no animation presets for a {job.rigType} rig.</p>
          ) : (
            <>
              <div className="flex flex-wrap gap-1">
                {presets.map((p) => (
                  <button
                    key={p}
                    type="button"
                    onClick={() => toggleAnimation(p)}
                    className={`px-2 py-0.5 rounded-md border text-[11px] ${animations.includes(p) ? "border-[#22d3ee]/60 bg-[#22d3ee]/10 text-white" : "border-white/10 text-white/50 hover:text-white"}`}
                  >
                    {presetLabel(p)}
                  </button>
                ))}
              </div>
              <label className="flex items-center gap-2 text-[11px] text-white/70">
                <input type="checkbox" className="accent-[#22d3ee]" checked={inPlace} onChange={(e) => setInPlace(e.target.checked)} />
                In place (no root motion; for game loops)
              </label>
              <button
                type="button"
                className={BTN_PRIMARY}
                disabled={!animations.length}
                onClick={() => onRun("tripo-animate", `Animated · ${animations.map(presetLabel).join(", ")}`, animatePayload, { kind: "animation", rigType: job.rigType, estimate: usd("tripo-animate", animatePayload) })}
              >
                Animate · {money(usd("tripo-animate", animatePayload))}
              </button>
            </>
          )}
        </div>
      )}
      {kind === "rig" && !tripoRig && (
        <div className={STEP}>
          <span className={TITLE}>Animate</span>
          <p className="text-[11px] text-white/45">This rig came from the Meshy backup. Animation presets need a Tripo rig — rig the original model again once Tripo is available.</p>
        </div>
      )}

      {kind !== "export" && isViewableModel(job.modelUrl) && (
        <div className={STEP}>
          <span className={TITLE}>Export</span>
          <div className="flex flex-wrap items-center gap-2">
            <select value={format} onChange={(e) => setFormat(e.target.value)} className={INPUT} aria-label="Export format">
              {EXPORT_FORMATS.map((f) => <option key={f} value={f}>{f} · {EXPORT_FORMAT_HINTS[f]}</option>)}
            </select>
            <button type="button" className={BTN_PRIMARY} onClick={() => onRun("tripo-export", `Export · ${format}`, { format }, { kind: "export", rigType: job.rigType, estimate: usd("tripo-export", { format }) })}>
              Export · {money(usd("tripo-export", { format }))}
            </button>
          </div>
          <p className="text-[10px] text-white/30">GLB is already downloadable above; skeleton and animations carry over to FBX and GLTF.</p>
        </div>
      )}
    </div>
  );
}

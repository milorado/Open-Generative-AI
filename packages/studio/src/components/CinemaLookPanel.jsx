"use client";

// Cinema Studio's look panel: shot size, light, film stock, genre look, colour
// grade, and a colour palette sampled from a picture on this device (it never
// leaves the browser; the colours go into the prompt as words).

import { useRef, useState } from "react";
import { LOOK_GROUPS, dominantColors, nameColor } from "../cinema/look.js";

const SELECT = "w-full bg-[#030303] border border-white/10 rounded-lg px-2 py-1.5 text-xs text-white focus:outline-none focus:border-[#22d3ee]/50";

async function paletteFromFile(file) {
  const url = URL.createObjectURL(file);
  try {
    const img = await new Promise((resolve, reject) => {
      const el = new Image();
      el.onload = () => resolve(el);
      el.onerror = () => reject(new Error("Could not read that image"));
      el.src = url;
    });
    const canvas = document.createElement("canvas");
    canvas.width = 80;
    canvas.height = 80;
    const ctx = canvas.getContext("2d", { willReadFrequently: true });
    ctx.drawImage(img, 0, 0, 80, 80);
    return dominantColors(ctx.getImageData(0, 0, 80, 80).data, { max: 5 });
  } finally {
    URL.revokeObjectURL(url);
  }
}

export default function CinemaLookPanel({ look = {}, onChange, onClose }) {
  const fileRef = useRef(null);
  const [error, setError] = useState(null);
  const set = (key, value) => onChange({ ...look, [key]: value || undefined });
  const chosen = LOOK_GROUPS.filter((g) => look[g.key]).length + (look.palette?.length ? 1 : 0);

  const onFile = async (file) => {
    if (!file) return;
    setError(null);
    try {
      set("palette", await paletteFromFile(file));
    } catch (e) {
      setError(e.message);
    }
  };

  return (
    <div className="absolute bottom-full mb-2 left-0 z-50 w-[min(22rem,calc(100vw-2rem))] rounded-xl border border-white/10 bg-[#0b0b0c] shadow-2xl p-3 space-y-2" onClick={(e) => e.stopPropagation()}>
      <div className="flex items-center justify-between">
        <span className="text-[11px] font-bold uppercase tracking-wider text-white/50">Look {chosen ? `· ${chosen} set` : ""}</span>
        <div className="flex items-center gap-2">
          {chosen > 0 && <button type="button" onClick={() => onChange({})} className="text-[11px] text-white/40 hover:text-white">Reset</button>}
          <button type="button" onClick={onClose} className="text-white/40 hover:text-white text-xs">✕</button>
        </div>
      </div>
      <div className="grid grid-cols-2 gap-2">
        {LOOK_GROUPS.map((g) => (
          <label key={g.key} className="space-y-1">
            <span className="block text-[10px] uppercase tracking-wider text-white/40">{g.title}</span>
            <select value={look[g.key] || ""} onChange={(e) => set(g.key, e.target.value)} className={SELECT}>
              <option value="">Auto</option>
              {Object.keys(g.options).map((name) => <option key={name} value={name}>{name}</option>)}
            </select>
          </label>
        ))}
        <div className="space-y-1">
          <span className="block text-[10px] uppercase tracking-wider text-white/40">Palette</span>
          <button type="button" onClick={() => fileRef.current?.click()} className={`${SELECT} text-left text-white/70 hover:text-white`}>
            {look.palette?.length ? "From another picture…" : "From a picture…"}
          </button>
          <input ref={fileRef} type="file" accept="image/*" className="hidden" onChange={(e) => { onFile(e.target.files?.[0]); e.target.value = ""; }} />
        </div>
      </div>
      {look.palette?.length ? (
        <div className="flex items-center gap-1.5 flex-wrap">
          {look.palette.map((hex) => (
            <span key={hex} title={`${nameColor(hex)} ${hex}`} className="w-6 h-6 rounded-md border border-white/20" style={{ background: hex }} />
          ))}
          <span className="text-[10px] text-white/40 ml-1">{[...new Set(look.palette.map(nameColor))].join(", ")}</span>
          <button type="button" onClick={() => set("palette", null)} className="ml-auto text-[10px] text-white/40 hover:text-white">Clear</button>
        </div>
      ) : null}
      {error && <p className="text-[11px] text-red-300/80">{error}</p>}
      <p className="text-[10px] text-white/30">Each choice adds a few words to the prompt; the palette picture stays on this device.</p>
    </div>
  );
}

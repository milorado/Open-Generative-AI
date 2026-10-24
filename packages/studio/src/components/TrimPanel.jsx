"use client";

// Pick a part of a video: start and end (seconds) with a looped preview of
// just that part, then "Use this part" cuts it on the server (free, ffmpeg)
// and hands back the new clip. Shown when a video is longer than the model takes.

import { useEffect, useRef, useState } from "react";
import { videoTool } from "../muapi.js";
import { formatSeconds } from "../videoParts.js";

const INPUT = "w-20 bg-[#030303] border border-white/10 rounded-lg px-2 py-1 text-xs text-white focus:outline-none focus:border-[#22d3ee]/50";

export default function TrimPanel({ videoUrl, duration, maxSeconds, onTrimmed, onClose }) {
  const limit = Math.min(maxSeconds || 15, duration || maxSeconds || 15);
  const [start, setStart] = useState(0);
  const [end, setEnd] = useState(Math.round(limit * 10) / 10);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState(null);
  const ref = useRef(null);

  // Loop the preview inside [start, end).
  useEffect(() => {
    const el = ref.current;
    if (!el) return undefined;
    const onTime = () => {
      if (el.currentTime < start || el.currentTime >= end) el.currentTime = start;
    };
    el.currentTime = start;
    el.addEventListener("timeupdate", onTime);
    return () => el.removeEventListener("timeupdate", onTime);
  }, [start, end]);

  const length = Math.round((end - start) * 10) / 10;
  const valid = start >= 0 && end > start && length >= 1 && (!maxSeconds || length <= maxSeconds + 0.05) && (!duration || end <= duration + 0.05);

  const setStartKeep = (value) => {
    const s = Math.max(0, Math.min(Number(value) || 0, (duration || 9999) - 1));
    setStart(s);
    if (maxSeconds && end - s > maxSeconds) setEnd(Math.round((s + maxSeconds) * 10) / 10);
    if (end <= s) setEnd(Math.round(Math.min(s + Math.min(limit, maxSeconds || limit), duration || s + limit) * 10) / 10);
  };

  const apply = async () => {
    setBusy(true);
    setError(null);
    try {
      const part = await videoTool("trim", { url: videoUrl, start, end });
      onTrimmed?.(part);
    } catch (e) {
      setError(e.message);
    } finally {
      setBusy(false);
    }
  };

  return (
    <div className="rounded-xl border border-white/10 bg-[#0b0b0c] p-3 space-y-2 w-full max-w-md">
      <div className="flex items-center justify-between">
        <span className="text-[11px] font-bold uppercase tracking-wider text-white/50">Trim to a part</span>
        {onClose && <button type="button" onClick={onClose} className="text-white/40 hover:text-white text-xs">✕</button>}
      </div>
      <p className="text-[11px] text-white/45">
        The video is {formatSeconds(duration)}; this model takes up to {formatSeconds(maxSeconds)}. Pick the part to use.
      </p>
      <video ref={ref} src={videoUrl} muted playsInline autoPlay className="w-full max-h-48 rounded-lg bg-black object-contain" />
      <div className="flex items-center gap-2 text-[11px] text-white/60">
        <label className="flex items-center gap-1">From <input type="number" step="0.1" min="0" value={start} onChange={(e) => setStartKeep(e.target.value)} className={INPUT} /></label>
        <label className="flex items-center gap-1">to <input type="number" step="0.1" min="0" value={end} onChange={(e) => setEnd(Number(e.target.value) || 0)} className={INPUT} /></label>
        <span className={valid ? "text-white/50" : "text-amber-300/80"}>= {formatSeconds(length)}</span>
      </div>
      {error && <p className="text-[11px] text-red-300/80 break-words">{error}</p>}
      <button
        type="button"
        disabled={!valid || busy}
        onClick={apply}
        className="w-full px-3 py-1.5 rounded-lg text-xs font-semibold text-black bg-[#22d3ee] disabled:opacity-40"
      >
        {busy ? "Cutting…" : "Use this part (free)"}
      </button>
    </div>
  );
}

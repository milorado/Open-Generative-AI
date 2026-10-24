"use client";

// Before / after: the result over the source, split by a draggable divider.
// Videos play in sync (the source follows the result's clock). Used as a
// full-screen modal from Body Swap and Video Studio results.

import { useEffect, useRef, useState } from "react";

function Media({ src, video, mediaRef, className, style }) {
  if (video) return <video ref={mediaRef} src={src} className={className} style={style} muted playsInline loop preload="auto" />;
  return <img ref={mediaRef} src={src} alt="" className={className} style={style} />;
}

export default function CompareSlider({ before, after, video = true, beforeLabel = "Source", afterLabel = "Result", onClose }) {
  const [split, setSplit] = useState(50);
  const [playing, setPlaying] = useState(true);
  const boxRef = useRef(null);
  const beforeRef = useRef(null);
  const afterRef = useRef(null);
  const dragging = useRef(false);

  useEffect(() => {
    if (!video) return undefined;
    const a = afterRef.current;
    const b = beforeRef.current;
    if (!a || !b) return undefined;
    const sync = () => {
      if (Math.abs((b.currentTime || 0) - (a.currentTime || 0)) > 0.08) b.currentTime = a.currentTime;
    };
    a.addEventListener("timeupdate", sync);
    a.addEventListener("seeked", sync);
    return () => {
      a.removeEventListener("timeupdate", sync);
      a.removeEventListener("seeked", sync);
    };
  }, [video, before, after]);

  useEffect(() => {
    if (!video) return;
    for (const el of [afterRef.current, beforeRef.current]) {
      if (!el) continue;
      if (playing) el.play?.().catch(() => {});
      else el.pause?.();
    }
  }, [playing, video, before, after]);

  const moveTo = (clientX) => {
    const rect = boxRef.current?.getBoundingClientRect();
    if (!rect) return;
    setSplit(Math.min(100, Math.max(0, ((clientX - rect.left) / rect.width) * 100)));
  };

  return (
    <div className="fixed inset-0 z-[110] bg-black/95 flex flex-col items-center justify-center p-4" onClick={onClose}>
      <div className="w-full max-w-5xl flex items-center justify-between mb-3 text-[12px] text-white/60" onClick={(e) => e.stopPropagation()}>
        <span>Drag to compare · {beforeLabel} on the left, {afterLabel} on the right</span>
        <div className="flex gap-2">
          {video && (
            <button type="button" onClick={() => setPlaying((p) => !p)} className="px-3 py-1 rounded-lg border border-white/15 bg-white/[0.04] hover:bg-white/[0.08] text-white/80">
              {playing ? "Pause" : "Play"}
            </button>
          )}
          <button type="button" onClick={onClose} className="px-3 py-1 rounded-lg border border-white/15 bg-white/[0.04] hover:bg-white/[0.08] text-white/80">Close</button>
        </div>
      </div>
      <div
        ref={boxRef}
        className="relative w-full max-w-5xl max-h-[80vh] aspect-video bg-black rounded-xl overflow-hidden select-none cursor-ew-resize"
        onClick={(e) => e.stopPropagation()}
        onPointerDown={(e) => { dragging.current = true; e.currentTarget.setPointerCapture?.(e.pointerId); moveTo(e.clientX); }}
        onPointerMove={(e) => { if (dragging.current) moveTo(e.clientX); }}
        onPointerUp={() => { dragging.current = false; }}
      >
        <Media src={after} video={video} mediaRef={afterRef} className="absolute inset-0 w-full h-full object-contain" />
        <Media
          src={before}
          video={video}
          mediaRef={beforeRef}
          className="absolute inset-0 w-full h-full object-contain"
          style={{ clipPath: `inset(0 ${100 - split}% 0 0)` }}
        />
        <div className="absolute top-0 bottom-0 w-0.5 bg-[#22d3ee] shadow-[0_0_8px_rgba(34,211,238,0.8)]" style={{ left: `${split}%` }}>
          <div className="absolute top-1/2 -translate-y-1/2 -translate-x-1/2 w-7 h-7 rounded-full bg-[#22d3ee] text-black text-[11px] font-bold flex items-center justify-center">⇆</div>
        </div>
        <span className="absolute top-2 left-2 px-2 py-0.5 rounded bg-black/60 text-[10px] text-white/80">{beforeLabel}</span>
        <span className="absolute top-2 right-2 px-2 py-0.5 rounded bg-black/60 text-[10px] text-white/80">{afterLabel}</span>
      </div>
    </div>
  );
}

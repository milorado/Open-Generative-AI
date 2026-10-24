"use client";

// The anchor preview shared by Body Swap and Re-shoot: the source's first frame
// next to the anchor made from it, with Approve (sends the paid video), Redo
// (a new anchor, about $0.04, with the direction as edited here) and Discard.

import { useEffect, useState } from "react";

export default function AnchorReview({ title, frameUrl, anchorUrl, direction = "", directionLabel = "Direction", approveLabel, redoLabel = "Redo anchor · ~$0.04", tries = 1, onApprove, onRedo, onDiscard }) {
  const [text, setText] = useState(direction);
  useEffect(() => { setText(direction); }, [direction, anchorUrl]);
  const changed = text.trim() !== String(direction || "").trim();

  return (
    <div className="absolute inset-0 z-50 flex items-center justify-center bg-black/70 backdrop-blur-sm p-4">
      <div className="w-full max-w-3xl rounded-2xl border border-white/10 bg-[#0b0b0c] shadow-2xl p-4 space-y-3">
        <div className="flex items-center justify-between">
          <span className="text-[12px] font-bold uppercase tracking-wider text-white/60">{title}</span>
          {tries > 1 && <span className="text-[11px] text-white/35">Try {tries}</span>}
        </div>
        <div className="grid grid-cols-2 gap-3">
          <figure className="space-y-1">
            {frameUrl ? <img src={frameUrl} alt="Source first frame" className="w-full max-h-[40vh] object-contain rounded-lg bg-black" /> : <div className="aspect-video rounded-lg bg-white/[0.03]" />}
            <figcaption className="text-[10px] text-white/40">Source, first frame</figcaption>
          </figure>
          <figure className="space-y-1">
            <img src={anchorUrl} alt="Anchor" className="w-full max-h-[40vh] object-contain rounded-lg bg-black" />
            <figcaption className="text-[10px] text-white/40">Anchor: the video starts from this</figcaption>
          </figure>
        </div>
        <label className="block space-y-1">
          <span className="text-[10px] uppercase tracking-wider text-white/40">{directionLabel}</span>
          <textarea
            value={text}
            onChange={(e) => setText(e.target.value)}
            rows={2}
            placeholder="Optional: what to change in the next anchor"
            className="w-full resize-none rounded-lg bg-white/[0.03] border border-white/10 px-3 py-2 text-[12px] text-white/80 placeholder:text-white/25 focus:outline-none focus:border-[#22d3ee]/40"
          />
        </label>
        <div className="flex items-center gap-2 flex-wrap">
          <button
            type="button"
            disabled={changed}
            title={changed ? "The direction changed: redo the anchor to use it" : undefined}
            onClick={() => onApprove?.()}
            className="px-4 py-2 rounded-xl text-[13px] font-bold text-black bg-[#22d3ee] disabled:opacity-40"
          >
            {approveLabel}
          </button>
          <button type="button" onClick={() => onRedo?.(text)} className="px-3 py-2 rounded-xl text-[12px] font-semibold border border-white/15 text-white/80 hover:bg-white/[0.06]">
            {changed ? "Redo with this direction · ~$0.04" : redoLabel}
          </button>
          <button type="button" onClick={() => onDiscard?.()} className="ml-auto text-[12px] text-white/40 hover:text-white">Discard</button>
        </div>
      </div>
    </div>
  );
}

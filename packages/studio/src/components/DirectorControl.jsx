"use client";

// The Director button in a prompt composer: genre, camera, framing, light,
// film stock, look, grade and era for every shot, plus camera move and speed
// ramp for video. The picks are compiled after the prompt at submit
// (directedPrompt in ../director/catalog.js); the textarea is never rewritten.
// The owning studio keeps the open/closed state with its other dropdowns.

import { useCallback, useEffect, useState } from "react";
import {
  CAMERA_MOVES,
  DIRECTOR_AXES,
  EMPTY_DIRECTION,
  ERA_MAX,
  ERA_MIN,
  SPEED_RAMPS,
  directionSummary,
  directionText,
  eraDecade,
  normalizeDirection,
  pickGenre,
} from "../director/catalog.js";
import {
  PROMPT_CONTROL_LABEL_CLASS,
  PromptChevronIcon,
  PromptPopover,
  PromptPopoverHeader,
  PromptSegmentOption,
  promptControlClassName,
} from "./prompt/PromptComposer.jsx";

/** Director picks kept per studio in localStorage (a per-viewer convenience). */
export function useDirection(storageKey) {
  const [direction, setDirection] = useState(EMPTY_DIRECTION);
  useEffect(() => {
    try {
      const saved = JSON.parse(localStorage.getItem(storageKey) || "null");
      if (saved) setDirection(normalizeDirection(saved));
    } catch { /* storage blocked or corrupt: start empty */ }
  }, [storageKey]);
  const update = useCallback((next) => {
    setDirection(next);
    try { localStorage.setItem(storageKey, JSON.stringify(next)); } catch { /* not persisted */ }
  }, [storageKey]);
  return [direction, update];
}

function ChipRow({ options, value, onPick }) {
  return (
    <div className="flex flex-wrap gap-1 mb-3">
      {options.map((o) => (
        <PromptSegmentOption key={o.id} selected={value === o.id} onClick={() => onPick(o.id)} title={o.note || o.text || undefined}>
          {o.label}
        </PromptSegmentOption>
      ))}
    </div>
  );
}

function FilmIcon() {
  return (
    <svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round" className="text-current opacity-[0.45] flex-shrink-0" aria-hidden="true">
      <rect x="3" y="4" width="18" height="16" rx="2" />
      <path d="M7 4v16M17 4v16M3 9h4M3 15h4M17 9h4M17 15h4" />
    </svg>
  );
}

export default function DirectorControl({ value = EMPTY_DIRECTION, onChange, video = true, open = false, onToggle, disabled = false }) {
  const summary = directionSummary(value, { video });
  const preview = directionText(value, { video });
  const axes = value.axes || {};
  const set = (patch) => onChange({ ...value, ...patch });
  const setAxis = (axisId, optionId) => set({ axes: axisId === "genre" ? pickGenre(axes, optionId) : { ...axes, [axisId]: optionId } });
  const eraOn = value.era !== null && value.era !== undefined;

  return (
    <div className="relative">
      <button
        type="button"
        onClick={onToggle}
        disabled={disabled}
        title={summary.length ? summary.join(" · ") : "Genre, camera, light, film stock, era"}
        className={promptControlClassName({ active: open || summary.length > 0, compact: true })}
      >
        <FilmIcon />
        <span className={PROMPT_CONTROL_LABEL_CLASS}>{summary.length ? `Director · ${summary.length}` : "Director"}</span>
        <PromptChevronIcon />
      </button>
      {open && (
        <PromptPopover
          className="w-[min(88vw,420px)] max-h-[60vh]"
          positionClassName="absolute bottom-[calc(100%+12px)] right-0 z-50"
          onClick={(e) => e.stopPropagation()}
        >
          {DIRECTOR_AXES.map((axis) => (
            <div key={axis.id}>
              <PromptPopoverHeader>{axis.label}</PromptPopoverHeader>
              <ChipRow options={axis.options} value={axes[axis.id] || "auto"} onPick={(id) => setAxis(axis.id, id)} />
            </div>
          ))}

          <PromptPopoverHeader>Era</PromptPopoverHeader>
          <div className="flex items-center gap-3 mb-3 px-1">
            <PromptSegmentOption selected={!eraOn} onClick={() => set({ era: eraOn ? null : 1980 })}>
              {eraOn ? "Off" : "Set an era"}
            </PromptSegmentOption>
            {eraOn && (
              <>
                <input
                  type="range"
                  min={ERA_MIN}
                  max={ERA_MAX}
                  step={1}
                  value={value.era}
                  onChange={(e) => set({ era: Number(e.target.value) })}
                  aria-label="Era"
                  className="flex-1 accent-[#22d3ee]"
                />
                <span className="text-xs font-semibold text-[#22d3ee] w-12 text-right">{eraDecade(value.era).label}</span>
              </>
            )}
          </div>

          {video && (
            <>
              <PromptPopoverHeader>Camera move</PromptPopoverHeader>
              <ChipRow options={CAMERA_MOVES} value={value.move || "free"} onPick={(id) => set({ move: id })} />
              <PromptPopoverHeader>Speed ramp</PromptPopoverHeader>
              <ChipRow options={SPEED_RAMPS} value={value.ramp || "linear"} onPick={(id) => set({ ramp: id })} />
              <p className="text-[10px] text-white/35 -mt-2 mb-3 px-1">Asked for in words; the clip is not retimed afterwards.</p>
            </>
          )}

          <div className="flex items-start justify-between gap-3 pt-2 border-t border-white/[0.05]">
            <p className="text-[10px] text-white/40 leading-relaxed min-w-0">
              {preview ? <>Added after your prompt: <span className="text-white/60">{preview}</span></> : "Nothing picked: the prompt goes as written."}
            </p>
            {summary.length > 0 && (
              <button type="button" onClick={() => onChange(EMPTY_DIRECTION)} className="text-[11px] font-semibold text-white/50 hover:text-[#22d3ee] shrink-0">
                Reset
              </button>
            )}
          </div>
        </PromptPopover>
      )}
    </div>
  );
}

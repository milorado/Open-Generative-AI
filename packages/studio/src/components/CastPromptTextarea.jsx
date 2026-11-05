"use client";

// A prompt textarea that knows the cast (Library images and voice videos
// tagged "cast", see ../cast/mentions.js). Typing @ opens the cast list;
// picking one writes @Name into the text. The members the prompt names show as
// chips under it, with whether their pictures go along (the model takes
// reference images and there are free slots) or only their words, and on a
// reference-to-video model whether their voice goes too (../cast/reference.js).
// Resolution happens in the studio at submit; this component only edits the text.

import { forwardRef, useCallback, useEffect, useImperativeHandle, useMemo, useRef, useState } from "react";
import { listLibrary } from "../library/client.js";
import { allocate, castFromLibrary, mentionMatches, mentionQuery, mentioned } from "../cast/mentions.js";
import {
  PromptMenuItem,
  PromptMenuList,
  PromptPopover,
  PromptPopoverHeader,
  PromptTextarea,
} from "./prompt/PromptComposer.jsx";

const REFRESH_MS = 15_000;

/** The cast from the Library, reloaded on focus when it is older than 15 s. Empty when the Library is unavailable. */
export function useCast() {
  const [members, setMembers] = useState([]);
  const loadedAt = useRef(0);
  const refresh = useCallback(async (force = false) => {
    if (!force && Date.now() - loadedAt.current < REFRESH_MS) return;
    loadedAt.current = Date.now();
    try {
      // Pictures and voices (videos); castFromLibrary drops everything else.
      const { items } = await listLibrary({ tag: "cast", limit: 200 });
      setMembers(castFromLibrary(items || []));
    } catch {
      setMembers([]);
    }
  }, []);
  useEffect(() => { refresh(true); }, [refresh]);
  return { members, refresh };
}

const KIND_LABEL = { character: "Character", product: "Product", place: "Place" };

const CastPromptTextarea = forwardRef(function CastPromptTextarea(
  { value, onValueChange, onChange, onKeyDown, members, refSlots = 0, plan = null, ...props },
  forwardedRef,
) {
  const ref = useRef(null);
  useImperativeHandle(forwardedRef, () => ref.current);
  const [query, setQuery] = useState(null);
  const [highlight, setHighlight] = useState(0);

  const matches = useMemo(() => (query ? mentionMatches(query.query, members) : []), [query, members]);
  const named = useMemo(() => mentioned(value || "", members), [value, members]);

  const sync = (el) => {
    const next = members.length ? mentionQuery(el.value, el.selectionStart ?? el.value.length) : null;
    if (!next || next.query !== query?.query) setHighlight(0);
    setQuery(next);
  };

  const pick = (member) => {
    const el = ref.current;
    if (!el || !query) return;
    const caret = el.selectionStart ?? value.length;
    const after = value.slice(caret);
    const insert = `@${member.name}${/^[\s.,;:!?]/.test(after) ? "" : " "}`;
    onValueChange(value.slice(0, query.at) + insert + after);
    setQuery(null);
    requestAnimationFrame(() => {
      el.focus();
      const pos = query.at + insert.length;
      el.setSelectionRange(pos, pos);
    });
  };

  const keys = (e) => {
    if (query && matches.length) {
      if (e.key === "ArrowDown" || e.key === "ArrowUp") {
        e.preventDefault();
        setHighlight((h) => (h + (e.key === "ArrowDown" ? 1 : -1) + matches.length) % matches.length);
        return;
      }
      if (e.key === "Enter" || e.key === "Tab") {
        e.preventDefault();
        pick(matches[Math.min(highlight, matches.length - 1)]);
        return;
      }
    }
    if (query && e.key === "Escape") {
      e.preventDefault();
      setQuery(null);
      return;
    }
    onKeyDown?.(e);
  };

  // The same allocation resolveCast() makes at submit, or the reference plan
  // (castReference) when the studio passes one.
  const sendsPictures = plan
    ? new Set(plan.members.filter((m) => plan.imageRefs.some((r) => m.refs.includes(r))).map((m) => m.id))
    : new Set(allocate(named.filter((m) => m.refs.length), refSlots).map((p) => p.member.id));
  const voiceOf = new Map((plan?.voices || []).map((v) => [v.name, v.handle]));

  return (
    <div className="relative w-full">
      <PromptTextarea
        {...props}
        ref={ref}
        value={value}
        onChange={(e) => { onChange?.(e); sync(e.currentTarget); }}
        onKeyDown={keys}
        onKeyUp={(e) => (e.key === "ArrowLeft" || e.key === "ArrowRight" || e.key === "Home" || e.key === "End") && sync(e.currentTarget)}
        onClick={(e) => sync(e.currentTarget)}
        onBlur={() => setTimeout(() => setQuery(null), 150)}
      />
      {query && matches.length > 0 && (
        <PromptPopover className="w-[min(90vw,280px)]" positionClassName="absolute bottom-[calc(100%+8px)] left-0 z-50">
          <PromptPopoverHeader>Cast</PromptPopoverHeader>
          <PromptMenuList>
            {matches.map((m, i) => (
              <PromptMenuItem
                key={m.id}
                selected={i === highlight}
                description={`${KIND_LABEL[m.kind] || m.kind} · ${m.refs.length} picture${m.refs.length === 1 ? "" : "s"}${m.voice ? " · voice" : ""}${m.notes ? ` · ${m.notes}` : ""}`}
                onMouseDown={(e) => { e.preventDefault(); pick(m); }}
              >
                @{m.name}
              </PromptMenuItem>
            ))}
          </PromptMenuList>
        </PromptPopover>
      )}
      {named.length > 0 && (
        <div className="flex flex-wrap gap-1.5 pt-1.5">
          {named.map((m) => {
            const pictures = sendsPictures.has(m.id);
            return (
              <span
                key={m.id}
                title={pictures ? "Its pictures go to the model as reference images" : m.refs.length ? "This model takes no more reference images here: only the name and notes are sent" : "No picture fal can read: only the name and notes are sent"}
                className={`inline-flex items-center gap-1.5 h-6 pl-0.5 pr-2 rounded-full border text-[10px] font-semibold ${pictures ? "border-[#22d3ee]/30 bg-[#22d3ee]/10 text-[#22d3ee]" : "border-white/10 bg-white/[0.04] text-white/55"}`}
              >
                {m.refs[0]?.thumb ? <img src={m.refs[0].thumb} alt="" className="w-5 h-5 rounded-full object-cover" /> : <span className="w-5" />}
                @{m.name}
                <span className="opacity-60">{pictures ? "pictures" : "words only"}{voiceOf.has(m.name) ? ` + voice ${voiceOf.get(m.name)}` : ""}</span>
              </span>
            );
          })}
        </div>
      )}
      {plan?.warnings?.length > 0 && (
        <ul className="pt-1.5 space-y-0.5">
          {plan.warnings.map((w) => <li key={w} className="text-[10px] text-amber-300/80">{w}</li>)}
        </ul>
      )}
    </div>
  );
});

export default CastPromptTextarea;

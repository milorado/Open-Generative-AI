"use client";

// A GLB/glTF viewer: Google's <model-viewer> web component (Apache-2.0, built
// on three.js), loaded in the browser on first use so it never runs on the
// server. Orbit with the mouse or touch; animated models play their first clip.

import { useEffect, useRef, useState } from "react";

let loading = null;
const loadModelViewer = () => (loading ||= import("@google/model-viewer"));
const isDefined = () => typeof window !== "undefined" && Boolean(window.customElements?.get("model-viewer"));

// Loads eagerly and without a poster: by default <model-viewer> waits until it
// scrolls into view, and below the fold (narrow layouts) it never started.
export default function ModelViewer({ src, alt = "3D model", autoRotate = true, className = "" }) {
  const [ready, setReady] = useState(isDefined);
  const [error, setError] = useState(null);
  const [clips, setClips] = useState([]);
  const [clip, setClip] = useState("");
  const ref = useRef(null);

  useEffect(() => {
    if (ready) return undefined;
    let live = true;
    loadModelViewer()
      .then(() => live && setReady(true))
      .catch((e) => live && setError(`3D viewer failed to load: ${e.message}`));
    return () => { live = false; };
  }, [ready]);

  useEffect(() => {
    const el = ref.current;
    if (!el) return undefined;
    setError(null);
    setClips([]);
    const onError = () => setError("This model could not be displayed. Download it to open it in Blender or a game engine.");
    // Animated models (rigged + retargeted) carry one clip per animation.
    const onLoad = () => {
      const names = Array.isArray(el.availableAnimations) ? el.availableAnimations : [];
      setClips(names);
      setClip(names[0] || "");
      // autoplay alone didn't start the clip on animated Tripo GLBs; start it here.
      if (names.length) {
        el.animationName = names[0];
        el.play?.();
      }
    };
    el.addEventListener("error", onError);
    el.addEventListener("load", onLoad);
    return () => {
      el.removeEventListener("error", onError);
      el.removeEventListener("load", onLoad);
    };
  }, [ready, src]);

  const playClip = (name) => {
    setClip(name);
    const el = ref.current;
    if (!el) return;
    el.animationName = name;
    el.play?.();
  };

  if (error) {
    return <div className={`flex items-center justify-center text-center text-[12px] text-white/50 px-6 ${className}`}>{error}</div>;
  }
  if (!ready) {
    return <div className={`flex items-center justify-center text-[12px] text-white/40 ${className}`}>Loading 3D viewer…</div>;
  }
  // The wrapper anchors the clip picker; keep the caller's positioning
  // (e.g. absolute inset-0) and only add `relative` when it has none.
  const positioned = /(^|\s)(absolute|fixed|relative|sticky)(\s|$)/.test(className);
  return (
    <div className={`${positioned ? "" : "relative "}${className}`}>
    <model-viewer
      ref={ref}
      key={src}
      src={src}
      alt={alt}
      loading="eager"
      camera-controls=""
      touch-action="pan-y"
      {...(autoRotate ? { "auto-rotate": "" } : {})}
      autoplay=""
      shadow-intensity="1"
      exposure="1"
      environment-image="neutral"
      interaction-prompt="none"
      style={{ width: "100%", height: "100%", background: "transparent", "--poster-color": "transparent" }}
    />
    {clips.length > 0 && (
      <label className="absolute bottom-3 left-3 flex items-center gap-2 rounded-lg bg-black/60 border border-white/10 px-2 py-1 text-[11px] text-white/70">
        Animation
        <select value={clip} onChange={(e) => playClip(e.target.value)} className="bg-transparent text-white text-[11px] focus:outline-none">
          {clips.map((name) => <option key={name} value={name} className="bg-black">{name}</option>)}
        </select>
      </label>
    )}
    </div>
  );
}

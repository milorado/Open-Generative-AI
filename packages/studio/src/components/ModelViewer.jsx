"use client";

// A GLB/glTF viewer: Google's <model-viewer> web component (Apache-2.0, built
// on three.js), loaded in the browser on first use so it never runs on the
// server. Orbit with the mouse or touch; animated models play their first clip.

import { useEffect, useRef, useState } from "react";

let loading = null;
const loadModelViewer = () => (loading ||= import("@google/model-viewer"));
const isDefined = () => typeof window !== "undefined" && Boolean(window.customElements?.get("model-viewer"));

export default function ModelViewer({ src, poster, alt = "3D model", autoRotate = true, className = "" }) {
  const [ready, setReady] = useState(isDefined);
  const [error, setError] = useState(null);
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
    const onError = () => setError("This model could not be displayed. Download it to open it in Blender or a game engine.");
    el.addEventListener("error", onError);
    return () => el.removeEventListener("error", onError);
  }, [ready, src]);

  if (error) {
    return <div className={`flex items-center justify-center text-center text-[12px] text-white/50 px-6 ${className}`}>{error}</div>;
  }
  if (!ready) {
    return <div className={`flex items-center justify-center text-[12px] text-white/40 ${className}`}>Loading 3D viewer…</div>;
  }
  return (
    <model-viewer
      ref={ref}
      key={src}
      src={src}
      poster={poster || undefined}
      alt={alt}
      camera-controls=""
      touch-action="pan-y"
      {...(autoRotate ? { "auto-rotate": "" } : {})}
      autoplay=""
      shadow-intensity="1"
      exposure="1"
      environment-image="neutral"
      interaction-prompt="none"
      class={className}
      style={{ width: "100%", height: "100%", background: "transparent", "--poster-color": "transparent" }}
    />
  );
}

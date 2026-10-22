"use client";

import { useState } from "react";
import manifest from "./localMedia.manifest.json";

// Studio thumbnails are served from our own /public folder and declared in
// localMedia.manifest.json. `file` stays null until scripts/generate-thumbnails.mjs
// has produced the image, so a fresh checkout never requests a missing file and
// never falls back to someone else's CDN — it shows a gradient tile instead.

export function localMediaUrl(set, id) {
  const group = manifest.sets?.[set];
  const file = group?.items?.[id]?.file;
  return file ? `/${group.dir}/${file}` : null;
}

export function localMediaItems(set) {
  const group = manifest.sets?.[set];
  if (!group) return [];
  return Object.entries(group.items).map(([id, item]) => ({
    id,
    label: item.label,
    url: item.file ? `/${group.dir}/${item.file}` : null,
  }));
}

// FNV-1a plus a final avalanche, so ids that differ by one character
// ("hero-2" vs "hero-3") still land on clearly different hues.
function hashString(value) {
  let h = 0x811c9dc5;
  for (let i = 0; i < value.length; i++) {
    h ^= value.charCodeAt(i);
    h = Math.imul(h, 0x01000193);
  }
  h ^= h >>> 16;
  h = Math.imul(h, 0x85ebca6b);
  h ^= h >>> 13;
  h = Math.imul(h, 0xc2b2ae35);
  h ^= h >>> 16;
  return h >>> 0;
}

// Deterministic two-tone gradient so each placeholder tile looks distinct.
export function placeholderGradient(seed = "") {
  const hue = hashString(seed) % 360;
  const hue2 = (hue + 48) % 360;
  return [
    `radial-gradient(120% 90% at 20% 10%, hsla(${hue}, 85%, 62%, 0.35) 0%, transparent 60%)`,
    `linear-gradient(145deg, hsl(${hue}, 45%, 22%) 0%, hsl(${hue2}, 55%, 11%) 100%)`,
  ].join(", ");
}

/**
 * <LocalThumb set="influencer" id="elf" label="Elf" />
 * Renders the local thumbnail when it exists, otherwise a gradient placeholder.
 * `showLabel` prints the label on the placeholder (turn it off when the caller
 * already overlays its own label). Pass `src` to bypass the manifest lookup.
 */
export default function LocalThumb({
  set,
  id,
  src,
  label = "",
  alt,
  showLabel = true,
  className = "",
  imgClassName = "w-full h-full object-cover",
  loading = "lazy",
}) {
  const url = src ?? (set && id ? localMediaUrl(set, id) : null);
  const [failedUrl, setFailedUrl] = useState(null);

  if (url && failedUrl !== url) {
    return (
      <img
        src={url}
        alt={alt ?? label}
        loading={loading}
        className={`${imgClassName} ${className}`}
        onError={() => setFailedUrl(url)}
      />
    );
  }

  return (
    <div
      role="img"
      aria-label={alt ?? label}
      className={`w-full h-full relative overflow-hidden flex items-center justify-center ${className}`}
      style={{ backgroundImage: placeholderGradient(`${set || ""}:${id || label}`) }}
    >
      <span className="absolute inset-0 opacity-[0.07] bg-[repeating-linear-gradient(135deg,#fff_0px,#fff_1px,transparent_1px,transparent_9px)]" />
      {showLabel && label && (
        <span className="relative px-1.5 text-center text-[10px] font-bold uppercase tracking-wider text-white/70 leading-tight">
          {label}
        </span>
      )}
    </div>
  );
}

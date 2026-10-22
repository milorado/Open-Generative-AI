"use client";

// Provider marks for the model pickers. These are our own monograms on a
// per-provider tint — no logo files and no requests to anyone else's CDN.

const PROVIDERS = {
  openai: { text: "OA", color: "#34d399" },
  google: { text: "G", color: "#60a5fa" },
  kling: { text: "KL", color: "#fb7185" },
  alibaba: { text: "AL", color: "#fb923c" },
  bytedance: { text: "BD", color: "#c084fc" },
  blackforest: { text: "BFL", color: "#fbbf24" },
  minimax: { text: "MX", color: "#f472b6" },
  suno: { text: "SU", color: "#facc15" },
  elevenlabs: { text: "11", color: "#e5e7eb" },
  anthropic: { text: "AN", color: "#d6a77a" },
  meshy: { text: "ME", color: "#a3e635" },
  tripo3d: { text: "T3", color: "#2dd4bf" },
  grok: { text: "xAI", color: "#f97316" },
  midjourney: { text: "MJ", color: "#818cf8" },
  vidu: { text: "VD", color: "#22d3ee" },
  runway: { text: "RW", color: "#e5e7eb" },
  luma: { text: "LM", color: "#5eead4" },
  ideogram: { text: "ID", color: "#fde047" },
  leonardoai: { text: "LE", color: "#a78bfa" },
  hunyuan: { text: "HY", color: "#38bdf8" },
  hidream: { text: "HD", color: "#f0abfc" },
  lightricks: { text: "LX", color: "#93c5fd" },
  pixverse: { text: "PV", color: "#4ade80" },
  reve: { text: "RV", color: "#fca5a5" },
  stability: { text: "SD", color: "#e879f9" },
  sync: { text: "SY", color: "#67e8f9" },
  fal: { text: "fal", color: "#22d3ee" },
};

const FALLBACK_COLORS = ["#22d3ee", "#a78bfa", "#f472b6", "#fbbf24", "#34d399", "#60a5fa"];

export function getProviderMark(provider, name) {
  if (provider && PROVIDERS[provider]) return PROVIDERS[provider];
  const source = (name || provider || "AI").replace(/[^a-z0-9 ]/gi, "").trim() || "AI";
  const words = source.split(/\s+/);
  const text = (words.length > 1 ? words[0][0] + words[1][0] : source.slice(0, 2)).toUpperCase();
  let h = 0;
  for (let i = 0; i < source.length; i++) h = (h * 31 + source.charCodeAt(i)) | 0;
  return { text, color: FALLBACK_COLORS[Math.abs(h) % FALLBACK_COLORS.length] };
}

const SIZES = {
  xs: { box: "w-4 h-4", font: 7 },
  sm: { box: "w-8 h-8", font: 10 },
  md: { box: "w-9 h-9", font: 11 },
};

/**
 * <ProviderBadge provider="google" name="Google" size="sm" shape="circle" />
 * `dim` renders the inactive state used by unselected provider tabs.
 */
export default function ProviderBadge({ provider, name, size = "sm", shape = "circle", dim = false, className = "" }) {
  const { text, color } = getProviderMark(provider, name);
  const s = SIZES[size] || SIZES.sm;
  const radius = shape === "circle" ? "rounded-full" : size === "xs" ? "rounded" : "rounded-xl";
  const fontSize = text.length >= 3 ? s.font - 2 : s.font;
  return (
    <span
      title={name || provider}
      aria-label={name || provider}
      className={`${s.box} ${radius} shrink-0 inline-flex items-center justify-center border font-black leading-none tracking-tight select-none transition-opacity ${dim ? "opacity-50" : ""} ${className}`}
      style={{
        color,
        backgroundColor: `${color}1f`,
        borderColor: `${color}40`,
        fontSize,
      }}
    >
      {text}
    </span>
  );
}

// Cinema Studio's "look" layer: shot size, light, film stock, genre look,
// colour grade and a colour palette sampled from a picture (sent as words, so
// it costs nothing extra). Pure: the studio UI and tests use the same builders.

export const SHOTS = {
  "Extreme wide": "extreme wide shot, subject small in a vast environment",
  Wide: "wide shot showing the full scene",
  Full: "full shot, head to toe",
  Medium: "medium shot from the waist up",
  "Medium close-up": "medium close-up from the chest up",
  "Close-up": "close-up on the face",
  "Extreme close-up": "extreme close-up on a detail",
};

export const LIGHTS = {
  "Golden hour": "warm low golden-hour sunlight with long soft shadows",
  "Blue hour": "cool blue-hour twilight with soft ambient light",
  "Overcast soft": "soft diffused overcast daylight, gentle shadows",
  "Hard noon sun": "hard overhead noon sunlight with crisp shadows",
  "Neon night": "night scene lit by coloured neon signs, wet reflections",
  Candlelight: "intimate warm candlelight, deep falloff into darkness",
  "Studio softbox": "clean studio softbox key light with subtle fill",
  Moonlight: "pale cool moonlight, low-key night exposure",
  "Practical lamps": "motivated practical lighting from lamps in the scene",
  "Backlit silhouette": "strong backlight creating a silhouette and rim light",
};

export const FILM_STOCKS = {
  "Kodak Vision3 500T": "shot on Kodak Vision3 500T tungsten film, fine grain, rich shadows",
  "Kodak Portra 400": "Kodak Portra 400 film look, natural skin tones, soft grain",
  "Fuji Eterna 250D": "Fuji Eterna 250D film look, muted greens, gentle contrast",
  "CineStill 800T": "CineStill 800T look, halation glow around highlights",
  "Kodak Ektachrome": "Kodak Ektachrome slide film look, saturated clean colour",
  "Ilford HP5 B&W": "black and white Ilford HP5 film, punchy grain",
};

export const LOOKS = {
  Noir: "film noir mood, hard shadows, venetian-blind light",
  "Sci-fi": "science-fiction production design, sleek and atmospheric",
  Western: "classic western, dusty sunlit landscape",
  Romance: "romantic, soft and warm, gentle bokeh",
  Thriller: "tense thriller atmosphere, tight framing",
  Documentary: "observational documentary realism, natural and unposed",
  Fantasy: "epic fantasy, painterly atmosphere",
  Horror: "horror mood, unsettling shadows, cold palette",
  Commercial: "premium commercial advertising look, clean and polished",
};

export const GRADES = {
  "Teal & orange": "teal and orange colour grade",
  "Bleach bypass": "bleach bypass grade, desaturated with high contrast",
  "Warm vintage": "warm vintage grade with lifted blacks",
  "Cool desaturated": "cool desaturated grade",
  "High-contrast mono": "high-contrast monochrome grade",
  Pastel: "soft pastel grade",
  Natural: "natural true-to-life colour",
};

export const LOOK_GROUPS = [
  { key: "shot", title: "Shot size", options: SHOTS },
  { key: "light", title: "Light", options: LIGHTS },
  { key: "film", title: "Film stock", options: FILM_STOCKS },
  { key: "look", title: "Genre look", options: LOOKS },
  { key: "grade", title: "Colour grade", options: GRADES },
];

/** Prompt words for the chosen look (unset keys add nothing). */
export function lookPhrases(look = {}) {
  const parts = [];
  for (const { key, options } of LOOK_GROUPS) {
    const choice = look[key];
    if (choice && options[choice]) parts.push(options[choice]);
  }
  const palette = palettePhrase(look.palette);
  if (palette) parts.push(palette);
  return parts;
}

// ─── Palette ────────────────────────────────────────────────────────────────

const NAMED = [
  ["black", [12, 12, 12]], ["charcoal", [54, 54, 58]], ["slate grey", [112, 122, 134]], ["silver", [192, 192, 196]], ["white", [244, 244, 240]],
  ["ivory", [240, 232, 208]], ["beige", [214, 196, 160]], ["sand", [196, 168, 120]], ["tan", [176, 132, 92]], ["brown", [110, 72, 44]],
  ["chocolate", [70, 42, 28]], ["burnt orange", [204, 92, 32]], ["orange", [240, 140, 40]], ["amber", [240, 176, 48]], ["mustard", [200, 164, 48]],
  ["gold", [212, 172, 72]], ["yellow", [244, 220, 72]], ["olive", [118, 120, 52]], ["moss green", [88, 110, 60]], ["forest green", [34, 84, 50]],
  ["green", [72, 160, 80]], ["mint", [160, 220, 190]], ["teal", [24, 120, 124]], ["deep teal", [16, 72, 80]], ["turquoise", [56, 190, 196]],
  ["sky blue", [130, 190, 236]], ["blue", [44, 100, 200]], ["navy", [24, 36, 84]], ["indigo", [60, 50, 140]], ["lavender", [180, 164, 220]],
  ["purple", [120, 60, 150]], ["plum", [96, 40, 80]], ["magenta", [200, 50, 140]], ["pink", [236, 150, 180]], ["blush", [232, 196, 190]],
  ["coral", [236, 116, 96]], ["red", [200, 40, 40]], ["crimson", [150, 20, 40]], ["burgundy", [100, 24, 36]], ["rust", [160, 72, 40]],
];

const dist2 = (a, b) => (a[0] - b[0]) ** 2 + (a[1] - b[1]) ** 2 + (a[2] - b[2]) ** 2;
export const hexToRgb = (hex) => {
  const h = String(hex).replace("#", "");
  return [0, 2, 4].map((i) => parseInt(h.slice(i, i + 2), 16));
};
const toHex = ([r, g, b]) => `#${[r, g, b].map((v) => Math.max(0, Math.min(255, Math.round(v))).toString(16).padStart(2, "0")).join("")}`;

/** Nearest friendly colour name for a hex colour. */
export function nameColor(hex) {
  const rgb = hexToRgb(hex);
  let best = NAMED[0];
  for (const entry of NAMED) if (dist2(rgb, entry[1]) < dist2(rgb, best[1])) best = entry;
  return best[0];
}

/**
 * Dominant colours of an image: RGBA pixel data (e.g. from an 80×80 canvas)
 * quantized to steps of 32, ranked by how many pixels fall in each bucket,
 * with near-duplicates and fully transparent pixels skipped. Returns hex strings.
 */
export function dominantColors(rgba, { max = 5, step = 32, minDistance = 56 } = {}) {
  const counts = new Map();
  for (let i = 0; i + 3 < rgba.length; i += 4) {
    if (rgba[i + 3] < 128) continue;
    const key = [rgba[i], rgba[i + 1], rgba[i + 2]].map((v) => Math.min(255, Math.floor(v / step) * step + step / 2)).join(",");
    const bucket = counts.get(key) || { n: 0, sum: [0, 0, 0] };
    bucket.n += 1;
    bucket.sum[0] += rgba[i];
    bucket.sum[1] += rgba[i + 1];
    bucket.sum[2] += rgba[i + 2];
    counts.set(key, bucket);
  }
  const ranked = [...counts.values()].sort((a, b) => b.n - a.n).map((b) => b.sum.map((v) => v / b.n));
  const picked = [];
  for (const rgb of ranked) {
    if (picked.every((p) => Math.sqrt(dist2(p, rgb)) >= minDistance)) picked.push(rgb);
    if (picked.length >= max) break;
  }
  return picked.map(toHex);
}

/** "colour palette of deep teal, burnt orange and ivory" (deduplicated names), or "". */
export function palettePhrase(hexes) {
  const names = [...new Set((hexes || []).filter(Boolean).map(nameColor))];
  if (!names.length) return "";
  const list = names.length === 1 ? names[0] : `${names.slice(0, -1).join(", ")} and ${names[names.length - 1]}`;
  return `colour palette of ${list}`;
}

// ─── Models and takes ───────────────────────────────────────────────────────

// Image models Cinema Studio can shoot with: text-to-image id and its edit
// twin (used when a reference image is attached). null edit = no reference.
export const CINEMA_MODELS = [
  { id: "nano-banana-pro", edit: "nano-banana-pro-edit", label: "Nano Banana Pro", hint: "Best all-rounder" },
  { id: "nano-banana-2.1", edit: "nano-banana-2.1-edit", label: "Nano Banana 2.1", hint: "Fast and cheap" },
  { id: "flux-3", edit: "flux-3-edit", label: "FLUX.3", hint: "Layout and text" },
  { id: "seedream-5-pro", edit: "seedream-5-pro-edit", label: "Seedream 5 Pro", hint: "Photoreal people" },
  { id: "gpt-image-2", edit: null, label: "GPT Image 2", hint: "No reference image" },
];

export const TAKE_LETTERS = ["A", "B", "C", "D"];
export const MAX_TAKES = TAKE_LETTERS.length;

/** The closest aspect ratio a model supports to the one asked for. */
export function closestAspect(wanted, supported = []) {
  if (!supported.length || supported.includes(wanted)) return wanted;
  const ratio = (s) => { const [w, h] = String(s).split(":").map(Number); return w / h; };
  const target = ratio(wanted);
  return supported.reduce((best, s) => (Math.abs(Math.log(ratio(s) / target)) < Math.abs(Math.log(ratio(best) / target)) ? s : best), supported[0]);
}

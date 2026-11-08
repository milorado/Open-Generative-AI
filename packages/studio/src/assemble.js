// Assemble: stitch clips, stills and title cards into one finished MP4 (cuts or
// crossfades, burned-in titles and captions, a music bed that ducks under
// speech). Pure: the Assemble tab, the server (lib/media/assemble.js) and the
// tests share these limits and the timeline arithmetic.
//
// A segment is one of
//   { type: 'clip',  url | itemId, start?, end?, caption?, muted?, name? }
//   { type: 'still', url | itemId, seconds, caption?, name? }   (a Cinema take, a frame)
//   { type: 'title', text, subtext?, seconds }                  (a card on a dark ground)

export const ASSEMBLE_LIMITS = {
  maxSegments: 20,
  maxSeconds: 600,
  title: { min: 1, max: 10, default: 2.5 },
  still: { min: 1, max: 15, default: 3 },
  transition: { min: 0.2, max: 2, default: 0.5 },
  caption: 200,
  titleText: 120,
  badge: 40,
};

export const TRANSITIONS = [
  { id: "cut", label: "Cut", hint: "Straight cuts. The length is the sum of the parts." },
  { id: "crossfade", label: "Crossfade", hint: "Each shot dissolves into the next; picture and sound overlap." },
  { id: "dip", label: "Dip to black", hint: "Each shot fades through black into the next." },
];
export const DEFAULT_TRANSITION = "cut";

// Output frame: 'first' follows the first clip or still; the rest are fixed.
export const SIZES = [
  { id: "first", label: "Match first clip" },
  { id: "16:9", label: "16:9", width: 1920, height: 1080 },
  { id: "9:16", label: "9:16", width: 1080, height: 1920 },
  { id: "1:1", label: "1:1", width: 1080, height: 1080 },
  { id: "4:5", label: "4:5", width: 1080, height: 1350 },
];

export const MUSIC = { volume: 0.3, minVolume: 0.05, maxVolume: 1 };

const clamp = (v, lo, hi) => Math.min(hi, Math.max(lo, v));
const round3 = (v) => Math.round(v * 1000) / 1000;
const num = (v) => (v === null || v === undefined || v === "" ? NaN : Number(v));

/**
 * Seconds a segment lasts. Clips use their trim (start..end) inside the source
 * length; stills and titles their own seconds, clamped to the limits.
 */
export function segmentSeconds(segment, sourceDuration = NaN) {
  if (segment?.type === "title") return round3(clamp(num(segment.seconds) || ASSEMBLE_LIMITS.title.default, ASSEMBLE_LIMITS.title.min, ASSEMBLE_LIMITS.title.max));
  if (segment?.type === "still") return round3(clamp(num(segment.seconds) || ASSEMBLE_LIMITS.still.default, ASSEMBLE_LIMITS.still.min, ASSEMBLE_LIMITS.still.max));
  const length = Number(sourceDuration);
  const start = Math.max(0, num(segment?.start) || 0);
  let end = num(segment?.end);
  if (!Number.isFinite(end) || end <= start) end = Number.isFinite(length) ? length : NaN;
  if (Number.isFinite(length)) end = Math.min(end, length);
  return Number.isFinite(end) ? round3(Math.max(0, end - start)) : NaN;
}

/**
 * The transition length actually used: none for cuts or a single segment, and
 * never more than half the shortest segment (so a dissolve never swallows a shot).
 */
export function effectiveTransition(durations, transition = DEFAULT_TRANSITION, seconds = ASSEMBLE_LIMITS.transition.default) {
  if (transition === "cut" || durations.length < 2) return 0;
  const wanted = clamp(num(seconds) || ASSEMBLE_LIMITS.transition.default, ASSEMBLE_LIMITS.transition.min, ASSEMBLE_LIMITS.transition.max);
  return round3(Math.max(0, Math.min(wanted, Math.min(...durations) / 2)));
}

/**
 * Where each segment starts on the finished timeline and how long the whole is.
 * With a transition of T seconds, segment i starts at sum(d[0..i-1]) - i*T.
 */
export function assembleTimeline(durations, transition = DEFAULT_TRANSITION, seconds) {
  const overlap = effectiveTransition(durations, transition, seconds);
  const starts = [];
  let at = 0;
  durations.forEach((d, i) => {
    starts.push(round3(Math.max(0, at - i * overlap)));
    at += d;
  });
  const total = round3(Math.max(0, at - Math.max(0, durations.length - 1) * overlap));
  return { starts, total, overlap };
}

/** Output width × height (even numbers, longest side ≤ 1920) for a size id. */
export function outputSize(sizeId, first = {}) {
  const fixed = SIZES.find((s) => s.id === sizeId && s.width);
  if (fixed) return { width: fixed.width, height: fixed.height };
  const w = Number(first.width) || 1920;
  const h = Number(first.height) || 1080;
  const scale = Math.min(1, 1920 / Math.max(w, h));
  const even = (v) => Math.max(16, Math.round((v * scale) / 2) * 2);
  return { width: even(w), height: even(h) };
}

/** "1:05" style length for the UI. */
export function formatSeconds(seconds) {
  if (!Number.isFinite(seconds)) return "—";
  const s = Math.round(seconds * 10) / 10;
  const m = Math.floor(s / 60);
  const rest = s - m * 60;
  return m ? `${m}:${String(Math.floor(rest)).padStart(2, "0")}` : `${rest.toFixed(1).replace(/\.0$/, "")} s`;
}

/**
 * Segments from a Storyboard: each panel's video (or its key frame / sketch as
 * a still when it has no video yet), its dialogue as the caption, and a title
 * card with the storyboard's name first.
 */
export function segmentsFromStoryboard({ title, panels = [], media = {} }) {
  const segments = [];
  if (title && String(title).trim()) segments.push({ type: "title", text: String(title).trim().slice(0, ASSEMBLE_LIMITS.titleText), seconds: ASSEMBLE_LIMITS.title.default });
  panels.forEach((panel, i) => {
    const entry = media[panel.id] || {};
    const caption = (panel.dialogue || []).map((d) => String(d?.line || "").trim()).filter(Boolean).join(" ").slice(0, ASSEMBLE_LIMITS.caption);
    const name = `Panel ${i + 1}`;
    if (entry.video?.url) segments.push({ type: "clip", url: entry.video.url, caption, name });
    else if (entry.frame?.url || entry.sketch?.url) {
      segments.push({ type: "still", url: entry.frame?.url || entry.sketch.url, seconds: clamp(Number(panel.duration_sec) || ASSEMBLE_LIMITS.still.default, ASSEMBLE_LIMITS.still.min, ASSEMBLE_LIMITS.still.max), caption, name });
    }
  });
  return segments.slice(0, ASSEMBLE_LIMITS.maxSegments);
}

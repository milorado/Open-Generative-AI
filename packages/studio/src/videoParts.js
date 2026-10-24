// Helpers shared by the video-to-video studios (Body Swap, Video Studio) and the
// server's video tools (lib/media/tools.js): how long an input a model takes,
// whether two frame shapes differ, and the first-frame anchor prompt.

import { PRICES } from "./pricing.js";

/** Longest input (seconds) a length-priced model takes, or null when unlimited/unknown. */
export function maxInputSeconds(endpoint, { characterOrientation } = {}) {
  const price = PRICES[endpoint];
  if (!price) return null;
  if (characterOrientation === "video" && price.maxSecondsVideoOrientation) return price.maxSecondsVideoOrientation;
  return price.maxSeconds || null;
}

/** True when two frame shapes differ by more than `tolerance` in aspect ratio. */
export function aspectDiffers(a, b, tolerance = 0.02) {
  if (!a?.width || !a?.height || !b?.width || !b?.height) return false;
  const ra = a.width / a.height;
  const rb = b.width / b.height;
  return Math.abs(ra - rb) / rb > tolerance;
}

export const formatSeconds = (s) => (Number.isFinite(s) ? `${Math.round(s * 10) / 10}s` : "—");

// First-frame anchor for character swaps (the Openjutsu / Genjutsu technique):
// an image-edit model puts the character into the source's first frame, and the
// video model starts from that frame, which locks face and outfit early.
export const ANCHOR_MODEL = "nano-banana-2.1-edit";
export const ANCHOR_RESOLUTION = "1k";
export function anchorPrompt(direction = "") {
  const extra = String(direction || "").trim();
  return [
    "Replace the main person in image 1 with the character from image 2: the same face, hair, skin tone, body shape and full outfit as image 2.",
    "Keep image 1's pose, body position, framing, camera angle, background and lighting exactly as they are. Change nothing else.",
    extra ? `Also: ${extra}` : "",
  ].filter(Boolean).join(" ");
}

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

// MiniMax H3 used as a swap (reference-to-video): the prompt names the inputs
// the way H3 expects (Video 1, Image 1), and the output is as long as the
// source, rounded up to H3's 5–15 s range.
export const REFERENCE_SWAP_SECONDS = { min: 5, max: 15 };
export function referenceSwapDuration(sourceSeconds) {
  const s = Math.ceil(Number(sourceSeconds) - 0.05);
  if (!Number.isFinite(s)) return REFERENCE_SWAP_SECONDS.min;
  return Math.min(REFERENCE_SWAP_SECONDS.max, Math.max(REFERENCE_SWAP_SECONDS.min, s));
}
export function referenceSwapPrompt(direction = "") {
  const extra = String(direction || "").trim();
  return [
    "Replace the main person in Video 1 with the person from Image 1: the same face, hair, skin tone, body shape and full outfit as Image 1.",
    "Keep everything else from Video 1 exactly: every movement and its timing, the camera move and framing, the background, the lighting and the other people and objects. Add nothing and remove nothing.",
    extra ? `Also: ${extra}` : "",
  ].filter(Boolean).join(" ");
}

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

// Anchor preview: with previewAnchor on, a run stops once its anchor exists
// and waits for Approve before the paid video is sent. Redo makes a new anchor
// (new idempotency key, so it really runs again) with the edited direction,
// keeping the extracted first frame.
export function anchorAwaitsReview(run) {
  return Boolean(run?.inputs?.previewAnchor && run.anchorUrl && !run.anchorApproved);
}

export function redoAnchorPatch(run, { directionKey, direction, key }) {
  return {
    inputs: { ...run.inputs, [directionKey]: direction ?? run.inputs?.[directionKey] ?? "" },
    anchorUrl: null,
    anchorRequestId: null,
    anchorSkipped: false,
    anchorApproved: false,
    anchorKey: key,
    anchorTries: (run.anchorTries || 1) + 1,
  };
}

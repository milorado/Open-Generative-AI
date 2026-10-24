// Re-shoot: film an existing clip again from a new camera position (Comfy's
// Re-shoot app, built on what fal hosts). An image edit first re-draws the
// clip's first frame from the new angle (the anchor), then MiniMax H3 films it:
//   from frame (default): image-to-video from the anchor, with the clip's action
//     described in words (Claude reads a few frames). The angle holds; the
//     motion is re-created, not copied.
//   match motion: reference-to-video with the clip as Video 1 and the anchor as
//     Image 1. Motion and timing are copied closely, but in tests H3 also kept
//     the source's camera, so the angle barely changes.
// (24 October 2026: one Low-angle test of each, docs/comfy-parity-plan.md.)
// Comfy's version adds a depth-based preview and a camera-angle LoRA for H3;
// neither is available on fal's hosted H3, so the angle is given in words.
// Pure: the studio and the tests use the same builders.

export const RESHOOT_MODEL = "minimax-h3-reshoot";        // match motion
export const RESHOOT_FRAME_MODEL = "minimax-h3-reshoot-i2v"; // from frame

export const RESHOOT_MODES = [
  { id: "frame", label: "New angle", model: RESHOOT_FRAME_MODEL, hint: "Holds the new angle. The action is re-created from a description, so details can differ." },
  { id: "motion", label: "Match motion", model: RESHOOT_MODEL, hint: "Copies the motion and timing closely, but the camera tends to stay near the original." },
];
export const DEFAULT_MODE = "frame";
export const reshootMode = (id) => RESHOOT_MODES.find((m) => m.id === id) || RESHOOT_MODES[0];

// id -> { label, words }: words describe the new camera position.
export const ANGLE_PRESETS = [
  { id: "low", label: "Low angle", words: "a low angle, the camera near the ground looking up at the subject" },
  { id: "high", label: "High angle", words: "a high angle, the camera above the subject looking down" },
  { id: "overhead", label: "Overhead", words: "a top-down overhead shot looking straight down" },
  { id: "orbit-left", label: "Orbit left 30°", words: "the camera moved about 30 degrees to the left around the subject, same distance" },
  { id: "orbit-right", label: "Orbit right 30°", words: "the camera moved about 30 degrees to the right around the subject, same distance" },
  { id: "profile", label: "Side profile", words: "the camera at 90 degrees to the side, showing the subject in profile" },
  { id: "reverse", label: "Reverse angle", words: "the reverse angle, the camera on the opposite side looking back toward where the original camera stood" },
  { id: "close", label: "Closer", words: "a tighter close-up on the main subject's face and hands, same viewing direction" },
  { id: "wide", label: "Wider", words: "a wider shot from further back showing more of the surroundings, same viewing direction" },
  { id: "ots", label: "Over the shoulder", words: "an over-the-shoulder shot from behind the main subject" },
  { id: "dutch", label: "Dutch tilt", words: "the same position with the camera tilted about 15 degrees for a dutch angle" },
];

export const DEFAULT_ANGLE = "orbit-left";

export function anglePreset(id) {
  return ANGLE_PRESETS.find((p) => p.id === id) || ANGLE_PRESETS.find((p) => p.id === DEFAULT_ANGLE);
}

const also = (direction) => {
  const extra = String(direction || "").trim();
  return extra ? `Also: ${extra}` : "";
};

/** Image-edit prompt: the source's first frame (image 1) seen from the new angle. */
export function reangleFramePrompt(angleId, direction = "") {
  const { words } = anglePreset(angleId);
  return [
    `Show this exact moment from a different camera position: ${words}.`,
    "Same people in the same pose and action at this instant, same faces, hair and clothes, same place, props, lighting and time of day.",
    "Fill in whatever the new angle reveals so it matches the setting. Photorealistic, no text, no borders.",
    also(direction),
  ].filter(Boolean).join(" ");
}

/** Match motion (reference-to-video): Video 1 as the motion reference, the camera where Image 1 shows it. */
export function reshootPrompt(angleId, direction = "", { hasAnchor = true } = {}) {
  const { words } = anglePreset(angleId);
  return [
    "Video 1 is a motion reference only: copy what the people do and the timing of every movement, but not its camera.",
    hasAnchor
      ? `The camera is where Image 1 shows it: ${words}. Start exactly on Image 1 and keep the camera in that position for the whole shot, at the same height, distance and angle; never move back to Video 1's viewpoint.`
      : `Film it from a different camera position: ${words}, and keep the camera there for the whole shot.`,
    hasAnchor ? "Same people, clothes, setting, props and lighting as Image 1." : "Same people, clothes, setting, props and lighting as Video 1.",
    also(direction),
  ].filter(Boolean).join(" ");
}

/** From frame (image-to-video): the described action, filmed from where the first frame stands. */
export function reshootFromFramePrompt(angleId, action, direction = "") {
  const { words } = anglePreset(angleId);
  return [
    String(action || "").trim(),
    `The camera stays where this first frame shows it, ${words}, steady for the whole shot.`,
    // "Fully in frame" alone still cropped heads at a low angle; naming head,
    // face and hands kept the face in (test, 24 October 2026).
    "Keep every person's whole head, face and hands in frame for the entire shot.",
    "Same people, clothes, setting and lighting as the first frame. Realistic, natural motion.",
    also(direction),
  ].filter(Boolean).join(" ");
}

// Camera Stage: frame a 3D model (a GLB from the 3D Studio) like a real camera
// (orbit, height, distance, lens, aim), snapshot it, and turn the snapshot into
// a photoreal first frame for image-to-video. Pure: the stage component and the
// tests share the camera maths, presets, frame models and prompts.
//
// Units are "subject heights": the model is scaled so its height is 1, sits on
// the ground (y = 0) and is centred on x/z. Azimuth 0 looks at the model's
// front (+z, the glTF convention), positive azimuth moves the camera to the
// model's left (the viewer's right). Lenses are full-frame focal lengths
// (36 × 24 mm sensor), the long side of the frame matching the sensor's.

export const ASPECTS = [
  { id: "16:9", width: 1280, height: 720 },
  { id: "9:16", width: 720, height: 1280 },
  { id: "1:1", width: 1024, height: 1024 },
  { id: "4:3", width: 1152, height: 864 },
];
export const DEFAULT_ASPECT = "16:9";
export const aspectInfo = (id) => ASPECTS.find((a) => a.id === id) || ASPECTS[0];

export const LENSES = [14, 18, 24, 35, 50, 85, 135];

export const LIMITS = {
  azimuth: { min: -180, max: 180 },
  height: { min: 0.02, max: 4 },
  distance: { min: 0.3, max: 12 },
  aim: { min: 0, max: 1 },
  lens: { min: 10, max: 200 },
  roll: { min: -30, max: 30 },
};

export const DEFAULT_SHOT = { azimuth: 0, height: 0.6, distance: 2.6, lens: 35, aim: 0.55, roll: 0 };

// One-click starting points; the sliders take it from there.
export const SHOT_PRESETS = [
  { id: "eye", label: "Eye level", shot: { height: 0.92, distance: 2.6, lens: 35, aim: 0.6 } },
  { id: "low", label: "Low angle", shot: { height: 0.12, distance: 2.2, lens: 24, aim: 0.6 } },
  { id: "high", label: "High angle", shot: { height: 2, distance: 2.4, lens: 35, aim: 0.4 } },
  { id: "overhead", label: "Overhead", shot: { height: 3.6, distance: 0.35, lens: 24, aim: 0.3 } },
  { id: "wide", label: "Wide", shot: { height: 0.7, distance: 6, lens: 24, aim: 0.5 } },
  { id: "close", label: "Close-up", shot: { height: 0.88, distance: 1.1, lens: 85, aim: 0.86 } },
  { id: "hero", label: "Hero (low)", shot: { height: 0.05, distance: 3.6, lens: 50, aim: 0.6 } },
  { id: "dutch", label: "Dutch tilt", shot: { height: 0.9, distance: 2.6, lens: 35, aim: 0.6, roll: 15 } },
];

const clamp = (v, lo, hi) => Math.min(hi, Math.max(lo, v));
const finite = (v, fallback) => (v !== null && v !== '' && Number.isFinite(Number(v)) ? Number(v) : fallback);
const DEG = Math.PI / 180;

/** A shot with every value present and inside its limits (azimuth wrapped to ±180). */
export function normalizeShot(shot = {}) {
  const out = {};
  for (const key of Object.keys(DEFAULT_SHOT)) {
    const { min, max } = LIMITS[key];
    let v = finite(shot[key], DEFAULT_SHOT[key]);
    if (key === "azimuth") v = ((((v + 180) % 360) + 360) % 360) - 180;
    out[key] = clamp(v, min, max);
  }
  return out;
}

/**
 * Vertical field of view (degrees) for a full-frame focal length: the long side
 * of the frame spans the sensor's 36 mm, the short side follows the aspect.
 */
export function verticalFov(lens, aspect) {
  const f = clamp(finite(lens, 35), LIMITS.lens.min, LIMITS.lens.max);
  const halfLong = Math.atan(18 / f);
  const half = aspect >= 1 ? Math.atan(Math.tan(halfLong) / aspect) : halfLong;
  return (2 * half) / DEG;
}

/**
 * Camera position and look-at target in model space (subject height 1).
 * Distance is measured on the ground from the model's centre line.
 */
export function cameraPose(shot) {
  const s = normalizeShot(shot);
  const az = s.azimuth * DEG;
  return {
    position: [Math.sin(az) * s.distance, s.height, Math.cos(az) * s.distance],
    target: [0, s.aim, 0],
    roll: s.roll,
  };
}

/**
 * Near/far planes for the depth map: the model's nearest and farthest box
 * corners set the scale. The map is inverse depth (as depth estimators such as
 * Depth Anything produce, and depth ControlNets are trained on): white near,
 * falling off towards black at twice the farthest corner, so the subject keeps
 * strong relief and the floor fades out behind it instead of ending in a hard edge.
 */
export function depthRange(position, box) {
  const [min, max] = box;
  let near = Infinity;
  let far = 0;
  for (const x of [min[0], max[0]]) for (const y of [min[1], max[1]]) for (const z of [min[2], max[2]]) {
    const d = Math.hypot(x - position[0], y - position[1], z - position[2]);
    near = Math.min(near, d);
    far = Math.max(far, d);
  }
  near = Math.max(0.01, near * 0.75);
  return { near, far: Math.max(far * 2, near + 0.1) };
}

/** Depth-map brightness (0 far … 1 near) for a view distance: normalised inverse depth. */
export function depthShade(distance, { near, far }) {
  const t = (1 / Math.max(distance, 1e-6) - 1 / far) / (1 / near - 1 / far);
  return Math.min(1, Math.max(0, t));
}

/** Plain words for a shot, for the prompt ("a low-angle shot from the front-left, 24 mm lens"). */
export function describeShot(shot) {
  const s = normalizeShot(shot);
  const elevation = Math.atan2(s.height - s.aim, Math.max(0.01, s.distance)) / DEG;
  const angle = s.height > 2.5 && s.distance < 0.8 ? "a top-down overhead shot"
    : elevation > 35 ? "a steep high-angle shot looking down"
      : elevation > 12 ? "a high-angle shot"
        : elevation < -25 ? "a very low-angle shot looking up"
          : elevation < -8 ? "a low-angle shot"
            : "an eye-level shot";
  const a = Math.abs(s.azimuth);
  const side = s.azimuth > 0 ? "right" : "left"; // camera moved to the subject's left = viewer's right
  const facing = a <= 15 ? "from the front"
    : a <= 60 ? `from the front-${side}`
      : a <= 120 ? `from the ${side} side, in profile`
        : a <= 165 ? `from behind on the ${side}`
          : "from behind";
  const size = s.distance / (s.lens / 35);
  const framing = size < 0.9 ? "close-up" : size < 1.8 ? "medium shot" : size < 4 ? "full shot" : "wide shot";
  const tilt = s.roll ? `, camera tilted ${Math.abs(Math.round(s.roll))}°` : "";
  return `${angle} ${facing}, ${framing}, ${Math.round(s.lens)} mm lens${tilt}`;
}

// ── Turning the snapshot into a first frame ────────────────────────────────

// "look": an image edit keeps the model's colours and textures (the lit
// snapshot is the input). "depth": a depth ControlNet keeps the exact shape and
// camera from the depth map and invents the look from the prompt (cheapest).
export const FRAME_MODES = [
  { id: "look", label: "Keep the look", hint: "An image edit of the snapshot: keeps the model's colours and textures and the framing." },
  { id: "depth", label: "Depth only", hint: "Exact shape and camera from the depth map; the look comes from your words. Under a cent." },
];
export const DEFAULT_FRAME_MODE = "look";
export const LOOK_MODELS = ["nano-banana-2.1-edit", "nano-banana-pro-edit", "seedream-5-pro-edit"];
export const DEFAULT_LOOK_MODEL = "nano-banana-2.1-edit";
export const DEPTH_MODEL = "z-image-depth";

const also = (text) => {
  const t = String(text || "").trim();
  return t ? ` ${t.replace(/\s+/g, " ")}` : "";
};

/** Prompt for the image edit: the render becomes a photograph, camera untouched. */
export function lookPrompt(shot, scene = "") {
  return [
    "Turn this 3D render into a real, photorealistic film still.",
    `Keep the exact camera: ${describeShot(shot)}, the same framing, perspective and horizon.`,
    "Keep the subject's pose, shape, proportions, colours and materials exactly; make them look real, not like a 3D model.",
    `Replace the plain grey studio and floor with the setting.${also(scene) || " A believable real-world setting that suits the subject."}`,
    "Natural light, real camera depth of field, no text, no borders, no grid.",
  ].join(" ");
}

/** Prompt for the depth ControlNet: what the shapes are and where. */
export function depthPrompt(shot, { subject = "", scene = "" } = {}) {
  const who = String(subject || "").trim() || "the subject";
  return [
    `Photorealistic film still, ${describeShot(shot)}.`,
    `${who.charAt(0).toUpperCase()}${who.slice(1)}${also(scene) ? `,${also(scene)}` : ""}.`,
    "Natural light, sharp focus on the subject, realistic textures, cinematic colour.",
  ].join(" ");
}

/** The video prompt handed to the Video Studio with the frame. */
export function motionPrompt(shot, action = "") {
  const what = String(action || "").trim();
  return `${what ? `${what}. ` : ""}Camera: ${describeShot(shot)}, holding this framing.`;
}

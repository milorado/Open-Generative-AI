// Director vocabulary: genre, camera, framing, light, film stock, look, grade,
// camera moves, an era scrubber and speed ramps. Each option is a prompt
// fragment; directedPrompt() appends the picked ones to the user's prompt at
// submit, so the textarea keeps what the user wrote. Pure: the studios and the
// tests use the same builders.
//
// Adapted from OpenField by David Wexler / Strangeloop Studios (MIT,
// https://github.com/wexloops/openfield, src/catalog.ts at 96cf7c1). See
// THIRD-PARTY-NOTICES.md. Changes from the original: plain JS; fragments that
// fought our prompt rules reworded (no "zoom" for camera moves, no aspect ratio
// in a lens, no film or camera brand names); speed ramps carry prompt words
// because there is no retime pass here; the era grade knobs are kept as data.
//
// The rig axes (lens, focal length, aperture, angle, palette) and the film and
// digital camera bodies are adapted from Chucksi, formerly Massless, by Chuck
// Crawley (MIT, https://github.com/ChuckGPTX/massless, public/data/rig.json at
// 1ce581b). See THIRD-PARTY-NOTICES.md. Changes: no VHS body (it invites an
// on-screen timestamp), Chucksi's "natural" palette is our silent auto, and its
// angles move out of Framing into their own axis so a close-up can also be low.

/**
 * Director axes. A genre option also `sets` other axes when it is picked; the
 * user can override them after.
 */
export const DIRECTOR_AXES = [
  { id: "genre", label: "Genre", options: [
    { id: "auto", label: "Auto", text: "" },
    { id: "drama", label: "Drama", text: "intimate character drama, naturalistic performances, emotional weight in small gestures", sets: { camera: "large-format", light: "overcast", grade: "natural" } },
    { id: "noir", label: "Noir", text: "film noir, moral shadows, smoke and venetian-blind light, a city that keeps secrets", sets: { light: "chiaroscuro", film: "bw", look: "noir", grade: "mono" } },
    { id: "horror", label: "Horror", text: "horror film, creeping tension, the camera lingers on what should not be there", sets: { light: "moon", look: "horror", grade: "steel" } },
    { id: "action", label: "Action", text: "high-octane action film, kinetic momentum, debris and speed, bodies in motion", sets: { camera: "anamorphic", light: "hard", grade: "teal" } },
    { id: "comedy", label: "Comedy", text: "bright comedy, playful timing, warm and open frames, expressive faces", sets: { camera: "wide-prime", light: "golden", grade: "pastel" } },
    { id: "epic", label: "Epic", text: "sweeping epic, mythic scale, vast landscapes and tiny figures against them", sets: { camera: "anamorphic", light: "golden", look: "epic" } },
    { id: "scifi", label: "Sci-fi", text: "science fiction, cold engineered spaces, the future made physical", sets: { light: "neon", look: "scifi", grade: "steel" } },
  ] },
  // A camera preset that bundles a lens, focal length or aperture also lists
  // its `parts`: once the user picks one of those axes, that part of the
  // preset drops out so the prompt never names two lenses (cameraText).
  { id: "camera", label: "Camera", options: [
    { id: "auto", label: "Auto", text: "" },
    { id: "large-format", label: "Large format · 50mm f/2", text: "shot on a large-format digital cinema camera, 50mm lens at f/2, shallow depth of field",
      parts: [["body", "shot on a large-format digital cinema camera"], ["focal", "50mm lens"], ["aperture", "aperture f/2, shallow depth of field"]] },
    { id: "anamorphic", label: "Anamorphic · 40mm", text: "anamorphic 40mm lens, oval bokeh, horizontal lens flares",
      parts: [["lens", "anamorphic lens, oval bokeh, horizontal lens flares"], ["focal", "40mm lens"]] },
    { id: "wide-prime", label: "Wide prime · 24mm", text: "24mm wide prime lens, deep focus, environmental framing",
      parts: [["focal", "24mm wide prime lens"], ["aperture", "deep focus"], ["body", "environmental framing"]] },
    { id: "tele", label: "Telephoto · 135mm", text: "135mm telephoto lens, compressed background, creamy falloff",
      parts: [["focal", "135mm telephoto lens, compressed background"], ["aperture", "creamy falloff"]] },
    { id: "16mm", label: "16mm film camera", text: "shot on a 16mm film camera, handheld intimacy, visible grain" },
    { id: "vintage", label: "Vintage glass", text: "vintage uncoated lens, soft halation, gentle vignette",
      parts: [["lens", "vintage uncoated lens, soft halation, gentle vignette"]] },
    { id: "65mm", label: "65mm film", text: "shot on 65mm large-format film, immense detail, epic scale, fine organic grain" },
    { id: "35mm", label: "35mm film", text: "shot on 35mm motion picture film, organic grain, gentle highlight rolloff" },
    { id: "s35", label: "Super 35 digital", text: "shot on a Super 35 digital cinema camera, natural skin tones" },
    { id: "super8", label: "Super 8", text: "shot on Super 8 film, heavy grain, faded warm colors, home movie" },
  ] },
  { id: "lens", label: "Lens", options: [
    { id: "auto", label: "Auto", text: "" },
    { id: "spherical", label: "Clean spherical", note: "Sharp and neutral", text: "modern spherical prime lens, crisp, neutral rendering" },
    { id: "vintage", label: "Vintage prime", note: "Glow, low contrast", text: "vintage prime lens, soft glow, blooming highlights, lower contrast" },
    { id: "anamorphic", label: "Anamorphic", note: "Oval bokeh, streak flares", text: "anamorphic lens, oval bokeh, horizontal lens flares, widescreen character" },
    { id: "macro", label: "Macro", note: "Tiny worlds up close", text: "macro lens, extreme close detail, razor-thin focus plane" },
    { id: "tiltshift", label: "Tilt-shift", note: "Miniature effect", text: "tilt-shift lens, miniature effect, selective focus band" },
  ] },
  { id: "focal", label: "Focal length", options: [
    { id: "auto", label: "Auto", text: "" },
    { id: "8", label: "8mm", note: "Fisheye", text: "8mm fisheye lens, extreme ultra-wide, curved horizon" },
    { id: "14", label: "14mm", note: "Ultra-wide", text: "14mm ultra-wide lens, dramatic perspective" },
    { id: "24", label: "24mm", note: "Wide", text: "24mm wide-angle lens, environmental framing" },
    { id: "35", label: "35mm", note: "Natural", text: "35mm lens, natural perspective" },
    { id: "50", label: "50mm", note: "Normal", text: "50mm lens, normal human perspective" },
    { id: "85", label: "85mm", note: "Portrait", text: "85mm portrait lens, flattering compression" },
    { id: "135", label: "135mm", note: "Telephoto", text: "135mm telephoto lens, strong background compression" },
  ] },
  { id: "aperture", label: "Aperture", options: [
    { id: "auto", label: "Auto", text: "" },
    { id: "1.4", label: "f/1.4", note: "Very shallow focus", text: "aperture f/1.4, very shallow depth of field, creamy bokeh" },
    { id: "2.8", label: "f/2.8", note: "Shallow focus", text: "aperture f/2.8, shallow depth of field" },
    { id: "5.6", label: "f/5.6", note: "Moderate depth", text: "aperture f/5.6, moderate depth of field" },
    { id: "11", label: "f/11", note: "Everything sharp", text: "aperture f/11, deep focus, everything sharp" },
  ] },
  { id: "framing", label: "Framing", options: [
    { id: "auto", label: "Auto", text: "" },
    { id: "wide", label: "Wide", text: "wide establishing shot" },
    { id: "full", label: "Full body", text: "wide shot, full body with surroundings" },
    { id: "medium", label: "Medium", text: "medium shot, waist up" },
    { id: "mcu", label: "Medium close-up", text: "medium close-up, chest up" },
    { id: "close", label: "Close-up", text: "close-up on the face" },
    { id: "ecu", label: "Extreme close-up", text: "extreme close-up detail" },
  ] },
  { id: "angle", label: "Angle", options: [
    { id: "auto", label: "Auto", text: "" },
    { id: "eye", label: "Eye level", text: "eye-level camera" },
    { id: "low", label: "Low angle", text: "low-angle shot looking up, heroic" },
    { id: "high", label: "High angle", text: "high-angle shot looking down" },
    { id: "top", label: "Top down", text: "top-down overhead shot" },
    { id: "dutch", label: "Dutch tilt", text: "dutch angle, tilted horizon, unease" },
    { id: "ots", label: "Over the shoulder", text: "over-the-shoulder shot" },
  ] },
  { id: "light", label: "Light", options: [
    { id: "auto", label: "Auto", text: "" },
    { id: "golden", label: "Golden hour", text: "warm low golden-hour sun, long shadows" },
    { id: "overcast", label: "Overcast soft", text: "soft overcast daylight, gentle wraparound light" },
    { id: "practical", label: "Practical night", text: "night lit only by practical lamps and signs, pools of light" },
    { id: "hard", label: "Hard noon", text: "hard midday sun, crisp black shadows" },
    { id: "neon", label: "Neon", text: "saturated neon light, magenta and cyan spill" },
    { id: "candle", label: "Candlelight", text: "flickering candlelight, warm falloff into darkness" },
    { id: "moon", label: "Moonlight", text: "cold blue moonlight, silver rim light" },
    { id: "chiaroscuro", label: "Chiaroscuro", text: "single hard key light, deep chiaroscuro shadows" },
  ] },
  { id: "film", label: "Film stock", options: [
    { id: "auto", label: "Auto", text: "" },
    { id: "500t", label: "Tungsten 500T", text: "tungsten-balanced 500T motion picture film, fine grain, cool shadows" },
    { id: "250d", label: "Daylight 250D", text: "daylight 250D motion picture film, natural color" },
    { id: "reversal", label: "Slide reversal", text: "color reversal slide film, rich saturated color, deep blacks" },
    { id: "bw", label: "Black and white 400", text: "black and white 400 speed film, strong grain, silver tones" },
    { id: "digital", label: "Clean digital", text: "clean digital cinema image, no grain" },
  ] },
  { id: "look", label: "Look", options: [
    { id: "auto", label: "Auto", text: "" },
    { id: "noir", label: "Neo-noir", text: "neo-noir mood, rain-slick, menace" },
    { id: "epic", label: "Epic", text: "epic scale, vast, awe" },
    { id: "horror", label: "Dread", text: "quiet dread, negative space, something wrong in the frame" },
    { id: "doc", label: "Documentary", text: "observational documentary realism" },
    { id: "dream", label: "Dreamlike", text: "dreamlike and uncanny, soft surreal atmosphere" },
    { id: "scifi", label: "Hard sci-fi", text: "hard science fiction, practical-feeling machinery" },
  ] },
  { id: "grade", label: "Grade", options: [
    { id: "auto", label: "Auto", text: "" },
    { id: "teal", label: "Teal and orange", text: "teal and orange color grade" },
    { id: "bleach", label: "Bleach bypass", text: "bleach-bypass grade, low saturation, high contrast" },
    { id: "pastel", label: "Warm pastel", text: "warm pastel grade, lifted blacks" },
    { id: "steel", label: "Cold steel", text: "cold steel-blue grade" },
    { id: "mono", label: "Monochrome", text: "monochrome grade" },
    { id: "natural", label: "Natural", text: "natural, true-to-life color" },
  ] },
  { id: "palette", label: "Palette", options: [
    { id: "auto", label: "Auto", text: "" },
    { id: "amber", label: "Warm amber", text: "warm amber and honey color palette" },
    { id: "steel", label: "Cool steel", text: "cool steel blue and slate color palette" },
    { id: "neon", label: "Neon", text: "electric magenta and cyan neon color palette" },
    { id: "earth", label: "Earth tones", text: "earthy ochre, olive and umber color palette" },
    { id: "pastel", label: "Pastel", text: "soft pastel color palette" },
    { id: "crimson", label: "Crimson accent", text: "muted palette with a single crimson accent color" },
    { id: "teal", label: "Teal monochrome", text: "monochromatic teal color palette" },
  ] },
];

/** Picks that used to live under Framing and now have their own Angle axis. */
const ANGLE_IDS = new Set(["low", "high", "top", "ots"]);

/** Axes whose pick replaces the matching part of a bundled camera preset. */
const RIG_AXES = ["lens", "focal", "aperture"];

/** Camera moves for video. Each is a full sentence; "free" adds nothing. */
export const CAMERA_MOVES = [
  { id: "free", label: "Free", epic: false, text: "" },
  { id: "push-in", label: "Push In", epic: false, text: "The camera pushes in slowly and steadily toward the subject." },
  { id: "pull-back", label: "Pull Back Reveal", epic: false, text: "The camera pulls back smoothly, revealing the wider environment around the subject." },
  { id: "orbit-left", label: "Orbit Left", epic: false, text: "The camera orbits slowly to the left around the subject, keeping it centered." },
  { id: "orbit-right", label: "Orbit Right", epic: false, text: "The camera orbits slowly to the right around the subject, keeping it centered." },
  { id: "crane-up", label: "Crane Rise", epic: false, text: "The camera cranes up and rises above the scene, tilting down to keep the subject in frame." },
  { id: "truck-left", label: "Side Track", epic: false, text: "The camera tracks sideways to the left, parallel to the subject, with foreground parallax." },
  { id: "handheld", label: "Handheld Drift", epic: false, text: "Handheld camera, subtle natural sway and breathing, documentary feel." },
  { id: "static", label: "Locked Off", epic: false, text: "The camera is completely still, a locked-off frame. Only the subject and the environment move." },
  { id: "rack-focus", label: "Rack Focus", epic: false, text: "The focus racks from the foreground to the subject in the background, shallow depth of field." },
  { id: "dolly-zoom", label: "Vertigo", epic: true, text: "Vertigo move: the camera dollies forward while the lens widens, the subject holds its size and the background stretches away behind it." },
  { id: "crash-push", label: "Crash Push", epic: true, text: "A sudden fast push-in that rushes the camera onto the subject." },
  { id: "fpv-dive", label: "FPV Dive", epic: true, text: "FPV drone shot, fast and fluid, diving down and swooping through the scene." },
  { id: "whip-pan", label: "Whip Pan", epic: true, text: "A fast whip pan with motion blur that lands on the subject." },
  { id: "aerial-pull", label: "Aerial Pullback", epic: true, text: "Aerial shot pulling back and rising high into the sky, the landscape opening below." },
  { id: "freeze-orbit", label: "Frozen Orbit", epic: true, text: "Time freezes; the camera orbits around the frozen moment, particles suspended in the air." },
  { id: "snorricam", label: "Body Mount", epic: true, text: "Body-mounted camera locked to the subject's face while the world moves around them." },
];

/**
 * Era scrubber, 1960 to 2020. The prompt names the nearest decade. The grade
 * knobs (lift = RGB added in the shadows, gain = RGB multiplied in the
 * highlights) drive a real color pass in OpenField; nothing here applies them
 * yet, they are kept for a grade pass on the output.
 */
export const ERA_MIN = 1960;
export const ERA_MAX = 2020;

export const ERA_DECADES = [
  { year: 1960, label: "1960s", text: "1960s period film, dye-transfer color, rich reds and painted skies, soft contrast, fine grain",
    grade: { sat: 1.3, contrast: 0.92, fade: 0.04, lift: [0.0, 0.04, 0.06], gain: [1.1, 1.0, 0.84], grain: 0.06, bloom: 0.12, vignette: 0.38 } },
  { year: 1970, label: "1970s", text: "1970s film look, warm faded color, lifted blacks, soft contrast, heavy grain",
    grade: { sat: 0.74, contrast: 0.84, fade: 0.11, lift: [0.05, 0.03, 0.0], gain: [1.06, 0.98, 0.82], grain: 0.085, bloom: 0.15, vignette: 0.3 } },
  { year: 1980, label: "1980s", text: "1980s look, punchy saturated color, diffusion filter bloom on the highlights",
    grade: { sat: 1.28, contrast: 1.08, fade: 0.03, lift: [0.025, 0.0, 0.04], gain: [1.03, 0.96, 1.02], grain: 0.05, bloom: 0.42, vignette: 0.2 } },
  { year: 1990, label: "1990s", text: "1990s look, slightly green shadows, analog print texture",
    grade: { sat: 0.94, contrast: 1.06, fade: 0.03, lift: [0.0, 0.035, 0.01], gain: [1.03, 1.0, 0.93], grain: 0.045, bloom: 0.08, vignette: 0.22 } },
  { year: 2000, label: "2000s", text: "early 2000s look, desaturated bleach-bypass contrast, cool steel tones",
    grade: { sat: 0.5, contrast: 1.35, fade: 0.0, lift: [0.0, 0.02, 0.03], gain: [0.94, 1.0, 1.02], grain: 0.035, bloom: 0.05, vignette: 0.3 } },
  { year: 2010, label: "2010s", text: "2010s digital cinema look, teal shadows and warm skin tones, clean image",
    grade: { sat: 1.05, contrast: 1.1, fade: 0.0, lift: [-0.01, 0.02, 0.045], gain: [1.06, 1.0, 0.93], grain: 0.012, bloom: 0.04, vignette: 0.15 } },
  { year: 2020, label: "2020s", text: "modern high-dynamic-range digital look, clean and crisp",
    grade: { sat: 1.08, contrast: 1.04, fade: 0.0, lift: [0.0, 0.0, 0.0], gain: [1.0, 1.0, 1.0], grain: 0.0, bloom: 0.02, vignette: 0.08 } },
];

export const clampEra = (year) => Math.max(ERA_MIN, Math.min(ERA_MAX, Math.round(year)));

/** The decade the prompt names for a year. */
export const eraDecade = (year) =>
  ERA_DECADES.reduce((a, b) => (Math.abs(b.year - year) < Math.abs(a.year - year) ? b : a));

/** The grade knobs for a year: an eased blend between the decades either side. */
export function eraGrade(year) {
  const y = clampEra(year);
  const i = Math.min(ERA_DECADES.length - 2, Math.floor((y - ERA_MIN) / 10));
  const a = ERA_DECADES[i].grade;
  const b = ERA_DECADES[i + 1].grade;
  const lin = (y - ERA_DECADES[i].year) / 10;
  const t = lin * lin * (3 - 2 * lin);
  const mix = (x, z) => Math.round((x + (z - x) * t) * 1000) / 1000;
  const mix3 = (x, z) => [0, 1, 2].map((k) => mix(x[k], z[k]));
  return {
    sat: mix(a.sat, b.sat), contrast: mix(a.contrast, b.contrast), fade: mix(a.fade, b.fade),
    lift: mix3(a.lift, b.lift), gain: mix3(a.gain, b.gain),
    grain: mix(a.grain, b.grain), bloom: mix(a.bloom, b.bloom), vignette: mix(a.vignette, b.vignette),
  };
}

/**
 * Speed ramps. OpenField retimes the rendered clip along a speed curve; here a
 * ramp only asks the model for it in words, so results vary by model.
 * rampSpeed() is the curve (1 = real time), kept for a retime pass.
 */
export const SPEED_RAMPS = [
  { id: "linear", label: "Linear", note: "Real time", text: "" },
  { id: "slowmo", label: "Slow-mo", note: "Half speed throughout", text: "The whole shot plays in smooth slow motion, about half speed." },
  { id: "rampup", label: "Ramp up", note: "Starts slow, ends fast", text: "Speed ramp: the action starts in slow motion and accelerates to full speed by the end." },
  { id: "impact", label: "Impact", note: "Fast in, a hard slow beat in the middle, out", text: "Speed ramp: the action moves fast, drops into a hard slow-motion beat at the moment of impact in the middle, then snaps back to full speed." },
  { id: "bullet", label: "Bullet time", note: "Real time, nearly frozen through the middle, real time", text: "Bullet time: real-time motion, then the action nearly freezes through the middle while the camera keeps moving, then returns to real time." },
];

const smooth = (a, b, x) => {
  const t = Math.max(0, Math.min(1, (x - a) / (b - a)));
  return t * t * (3 - 2 * t);
};

/** Speed at source position u (0..1). Never below 0.2. */
export function rampSpeed(id, u) {
  switch (id) {
    case "slowmo": return 0.5;
    case "rampup": return 0.35 + 1.45 * smooth(0.15, 0.85, u);
    case "impact": return 1.35 - 1.1 * smooth(0.32, 0.44, u) * (1 - smooth(0.6, 0.72, u));
    case "bullet": return 1 - 0.8 * smooth(0.25, 0.4, u) * (1 - smooth(0.6, 0.75, u));
    default: return 1;
  }
}

// ─── Picks ──────────────────────────────────────────────────────────────────

/**
 * What the user picked: { axes: { genre, camera, ... }, era: year|null,
 * move: id, ramp: id }. Missing keys mean "auto" / off.
 */
export const EMPTY_DIRECTION = Object.freeze({ axes: {}, era: null, move: "free", ramp: "linear" });

const axisById = (id) => DIRECTOR_AXES.find((a) => a.id === id);
const optionOf = (axisId, optionId) => axisById(axisId)?.options.find((o) => o.id === optionId) || null;
export const moveById = (id) => CAMERA_MOVES.find((m) => m.id === id) || CAMERA_MOVES[0];
export const rampById = (id) => SPEED_RAMPS.find((r) => r.id === id) || SPEED_RAMPS[0];

/** Axis picks after choosing a genre: its `sets` overwrite those axes, the rest stay. */
export function pickGenre(axes, genre) {
  const opt = optionOf("genre", genre);
  return { ...axes, ...(opt?.sets || {}), genre };
}

/**
 * A camera preset's words given the other picks: the whole preset when no lens,
 * focal length or aperture is picked, else only the parts the user left to it.
 */
export function cameraText(option, axes = {}) {
  if (!option?.parts) return option?.text || "";
  const picked = new Set(RIG_AXES.filter((id) => optionOf(id, axes[id]) && axes[id] !== "auto"));
  if (!picked.size) return option.text;
  return option.parts.filter(([part]) => !picked.has(part)).map(([, words]) => words).join(", ");
}

/** The look fragments in prompt order: genre, the other axes, then the era's decade. Unknown ids are ignored. */
export function directorDirection(direction = EMPTY_DIRECTION) {
  const axes = direction.axes || {};
  const out = DIRECTOR_AXES.map((a) => {
    const opt = optionOf(a.id, axes[a.id] || "auto");
    return a.id === "camera" ? cameraText(opt, axes) : opt?.text;
  }).filter(Boolean);
  if (direction.era !== null && direction.era !== undefined && Number.isFinite(Number(direction.era))) {
    out.push(eraDecade(clampEra(Number(direction.era))).text);
  }
  return out;
}

/** Joins parts into sentences, adding a full stop where one is missing. */
export function compileSentences(parts) {
  return parts
    .map((p) => (p || "").trim())
    .filter(Boolean)
    .map((p) => (/[.!?]$/.test(p) ? p : `${p}.`))
    .join(" ");
}

/**
 * The direction as one block of prompt text. Video gets the camera move and
 * the speed ramp too; stills only get the look.
 */
export function directionText(direction = EMPTY_DIRECTION, { video = true } = {}) {
  const look = directorDirection(direction);
  const parts = [];
  if (video) parts.push(moveById(direction.move).text);
  if (look.length) {
    const sentence = look.join(", ");
    parts.push(sentence.charAt(0).toUpperCase() + sentence.slice(1));
  }
  if (video) parts.push(rampById(direction.ramp).text);
  return compileSentences(parts);
}

/** The prompt as sent: the user's words, then the direction on its own paragraph. */
export function directedPrompt(prompt, direction, options) {
  const base = String(prompt || "").trim();
  const extra = direction ? directionText(direction, options) : "";
  if (!extra) return base;
  return base ? `${base}\n\n${extra}` : extra;
}

/** Short labels of what is picked, for the chips on the Director button. */
export function directionSummary(direction = EMPTY_DIRECTION, { video = true } = {}) {
  const axes = direction.axes || {};
  const out = [];
  for (const a of DIRECTOR_AXES) {
    const opt = optionOf(a.id, axes[a.id]);
    if (opt && opt.id !== "auto") out.push(opt.label);
  }
  if (direction.era !== null && direction.era !== undefined && Number.isFinite(Number(direction.era))) {
    out.push(eraDecade(clampEra(Number(direction.era))).label);
  }
  if (video && direction.move && direction.move !== "free") out.push(moveById(direction.move).label);
  if (video && direction.ramp && direction.ramp !== "linear") out.push(rampById(direction.ramp).label);
  return out;
}

/** Drops unknown ids from a saved direction (an older catalog, a hand-edited store). */
export function normalizeDirection(value) {
  const axes = {};
  for (const [k, v] of Object.entries(value?.axes || {})) if (optionOf(k, v)) axes[k] = v;
  // A saved Framing angle moves to Angle, unless an angle is already picked.
  const framing = value?.axes?.framing;
  if (ANGLE_IDS.has(framing) && !axes.angle) axes.angle = framing;
  const era = Number.isFinite(Number(value?.era)) && value?.era !== null ? clampEra(Number(value.era)) : null;
  return {
    axes,
    era,
    move: CAMERA_MOVES.some((m) => m.id === value?.move) ? value.move : "free",
    ramp: SPEED_RAMPS.some((r) => r.id === value?.ramp) ? value.ramp : "linear",
  };
}

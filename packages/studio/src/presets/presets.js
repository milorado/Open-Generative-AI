// Presets: reusable generation recipes, mostly distilled from our production
// skills (~/.claude/skills). runPreset.js executes them.
//
// {
//   id:          unique, kebab-case
//   name:        shown in the gallery
//   category:    'image' | 'video' | 'audio'  (gallery grouping)
//   kind:        'image' | 'i2i' | 't2v' | 'i2v' | 'reference' | 'recast' | 'lipsync' | 'translate' | 'audio'
//                which client call runs it
//   model:       catalog endpoint id from models.js
//   description: one line for the gallery card
//   template:    prompt with {{slot}} placeholders ('' for models that take no prompt)
//   slots:       [{ key, label, type: 'text' | 'textarea' | 'select', options?, default?, placeholder?, param?, map? }]
//                param: send the value as this request field instead of filling the template
//                map:   { option label: value sent } for a select param slot
//   media:       [{ key, label, accept: 'image' | 'video' | 'audio', required?, maps, person? }]
//                person: true marks the image of the person on screen (a Batch
//                cast then brings that person's voice, not a second face)
//                maps: 'images_list' | 'image_url' | 'last_image' | 'video_url' | 'video_files' | 'audio_url'
//   settings:    fixed params sent with the run (aspect_ratio, duration, resolution, ...)
//   source:      the skill it was distilled from, if any
//   remix?:      ['recreate', 'format'] or a subset: the remix modes it offers (remix.js)
//   firstAid?:   first-aid format metadata (firstAid.js): AI label, disclosure plan,
//                clinician-review flag, autoPublish: false, finishing notes
// }
// Optional slot keys:
//   required:  the run refuses to start while the slot is empty (no default)
//   finishing: carried to the edit (end card, captions, on-screen list), never
//              sent to the model and never in the template
//
// House rules carried over from the skills, so every template follows them:
// - Write the visible: muscles, breath, eyes, light sources and physical moves,
//   never mood words. Positive phrasing (state what must hold).
// - Motion from frame one, a stated final frame, no idle tail (qc-gate DEAD_TAIL).
// - Spoken lines are pinned: "exactly this line and nothing more", no product
//   name or CTA spoken (qc-gate SPOKEN_PLACEHOLDER / SCRIPT_DRIFT).
// - Props live in a named hand that keeps hold (qc-gate HAND_ARTIFACT).
// - Seedance audio syntax: <ambience/SFX>, { dialogue }, (music).
// - Camera moves are physical (push-in, dolly, orbit), never "zoom"; FOV in
//   degrees from the 84/63/47/29 table; white balance in Kelvin.

import { HEYGEN_LANGUAGES } from '../models.js';
import { firstAidPresets } from './firstAid.js';

export const presets = [
  // ── Image ────────────────────────────────────────────────────────────────
  {
    id: 'product-hero-shot',
    name: 'Product Hero Shot',
    category: 'image',
    kind: 'i2i',
    model: 'nano-banana-pro-edit',
    description: 'Studio hero image of an uploaded product — label, logo and proportions locked to the reference.',
    template: 'Commercial studio product photograph of the exact product in the reference image, {{surface}}, {{lighting}}. The reference is the single source of truth: same silhouette and proportions, same closure, label layout, logo spelling, colors and material finish. Change only the setting and the light. {{framing}}. The product rests with its full weight on the surface and a soft contact shadow; matte areas absorb the light, gloss shows one thin clean highlight, printed text reads as crisp ink. Pristine product, generous negative space, no added text, props or hands.',
    slots: [
      { key: 'surface', label: 'Surface', type: 'select', options: ['on a seamless white sweep', 'on polished black stone', 'on a sunlit wooden table', 'on a neutral grey studio cyclorama'], default: 'on a seamless white sweep' },
      { key: 'lighting', label: 'Lighting', type: 'select', options: ['soft diffused key light from front-upper left, 5500K', 'hard rim light with deep shadows, 4000K', 'warm golden-hour window light raking from the side, 3800K'], default: 'soft diffused key light from front-upper left, 5500K' },
      { key: 'framing', label: 'Framing', type: 'select', options: ['3/4 hero angle at eye level, 47° neutral perspective, centered', 'straight-on front view, dead-center, flat orthographic feel', 'low angle looking slightly up, the product towering in frame'], default: '3/4 hero angle at eye level, 47° neutral perspective, centered' },
    ],
    media: [{ key: 'product', label: 'Product photo', accept: 'image', required: true, maps: 'images_list' }],
    settings: { aspect_ratio: '1:1', resolution: '2k' },
    source: 'soul-id-brand-cast',
  },
  {
    id: 'character-sheet-3-view',
    name: 'Character Sheet (3 views)',
    category: 'image',
    kind: 'i2i',
    model: 'nano-banana-2.1-edit',
    description: 'Face close-up + full-length front + back on neutral grey — the locked reference every video shot cites.',
    template: 'Character reference sheet of the person in the reference photo: three views side by side on one seamless neutral light-grey studio cyclorama, no floor seam, no horizon. Identity source is the reference photo — same face, eye shape and spacing, nose, lips, brows, hairline and skin undertone; the resemblance is unmistakable and 100% consistent across all three views. Role: {{role}}. Wardrobe, identical in both full-length views: {{wardrobe}}. LEFT — tight face close-up, head and shoulders, 29° portrait perspective, eye level, {{expression}}. CENTER — full-length front view head to feet, relaxed stance, arms natural, 47° neutral perspective, deep focus from head to hem. RIGHT — full-length back view from directly behind, same pose, same camera distance and height as the front view so the scale matches. Even soft front-upper softbox key with wraparound fill at 5500K, soft contact shadows at the feet. Real human skin with visible pores and fine natural texture, fabric with weave, weight and natural folds. Single subject, no props, no text, no watermark; editorial studio photography.',
    slots: [
      { key: 'role', label: 'Role', type: 'text', default: 'community first-aid instructor' },
      { key: 'wardrobe', label: 'Wardrobe', type: 'textarea', default: 'navy polo shirt with a small plain chest patch, charcoal work trousers, clean white sneakers' },
      { key: 'expression', label: 'Close-up expression', type: 'select', options: ['calm neutral expression, lips relaxed, eyes alive with catchlights', 'soft closed-mouth smile with fine creases at the outer eye corners', 'focused, brows slightly drawn, jaw relaxed, steady gaze into the lens'], default: 'calm neutral expression, lips relaxed, eyes alive with catchlights' },
    ],
    media: [{ key: 'face', label: 'Face photo', accept: 'image', required: true, maps: 'images_list' }],
    settings: { aspect_ratio: '16:9', resolution: '2k' },
    source: 'soul-id-brand-cast',
  },
  {
    id: 'location-master',
    name: 'Location Master',
    category: 'image',
    kind: 'image',
    model: 'nano-banana-pro',
    description: 'Lived-in 3/4-angle wide with real FG/MG/BG depth and practical light — the still your video quality depends on.',
    template: '{{place}}, 3/4-angle wide shot showing real depth, {{register}}. Foreground: {{foreground}}. Midground: the open floor where the action will happen, clear and readable. Background: {{background}}, receding into soft depth. Human texture: {{clutter}}, slightly wrong positions, wear marks and scuffs, a cable trailing on the floor. Light comes only from sources that exist in the scene: {{light}}; white balance fixed. Generic unbranded objects, blank framed posters, no logos, no brand names, no legible text anywhere. Empty of people, ready to be filmed. Photoreal, 16:9.',
    slots: [
      { key: 'place', label: 'Place', type: 'text', default: 'A distribution warehouse racking aisle' },
      { key: 'register', label: 'Register', type: 'select', options: ['lived-in and working, not a showroom', 'quiet after hours, everything in its place but worn', 'mid-shift, signs of work in progress everywhere'], default: 'lived-in and working, not a showroom' },
      { key: 'foreground', label: 'Foreground', type: 'text', default: 'bare polished-concrete floor with faint tire scuffs' },
      { key: 'background', label: 'Background', type: 'text', default: 'tall steel racking with shrink-wrapped pallets, skylight panels above' },
      { key: 'clutter', label: 'Clutter & props', type: 'textarea', default: 'a parked pallet truck with forks lowered, a broom leaning on the racking, a clipboard on a crate' },
      { key: 'light', label: 'Light sources', type: 'select', options: ['LED high-bays overhead plus cool daylight through skylights at 5600K', 'warm tungsten practicals and one window at dusk, 3200K', 'overhead fluorescent panels at 4000K, slightly uneven', 'daylight through an open dock door raking across the floor, 5600K'], default: 'LED high-bays overhead plus cool daylight through skylights at 5600K' },
    ],
    media: [],
    settings: { aspect_ratio: '16:9', resolution: '2k' },
    source: 'seedance-director',
  },
  {
    id: 'gpt-image-explainer',
    name: 'Explainer Layout (GPT Image 2)',
    category: 'image',
    kind: 'image',
    model: 'gpt-image-2',
    description: 'Structured-JSON layout spec — titles, a 4-step band and exact text, where GPT Image 2 is strongest.',
    template: `{
  "type": "{{type}}",
  "style": "{{style}}",
  "layout": {
    "header": { "position": "top-center", "title": "{{title}}", "subtitle": "{{subtitle}}", "typography": "title in large bold geometric sans-serif, subtitle in light sans-serif" },
    "centerpiece": { "position": "upper-middle", "subject": "{{centerpiece}}" },
    "steps": { "position": "middle band, left to right", "count": 4, "labels": ["{{step1}}", "{{step2}}", "{{step3}}", "{{step4}}"], "each": "numbered circle icon above a short bold label" },
    "footer": { "position": "bottom-center", "text": "{{footer}}", "typography": "small caps, letter-spaced" }
  },
  "background": "{{background}}",
  "text_rendering": "every quoted string rendered exactly as written, spelled correctly, sharp and legible"
}`,
    slots: [
      { key: 'type', label: 'Format', type: 'select', options: ['infographic poster', 'step-by-step explainer card for social media', 'one-page quick reference sheet'], default: 'infographic poster' },
      { key: 'style', label: 'Style', type: 'select', options: ['clean flat vector illustration, warm palette, soft shading, generous whitespace', 'bold editorial print design, two-color risograph texture', 'clean high-tech 3D render, studio lighting, glowing cyan accents'], default: 'clean flat vector illustration, warm palette, soft shading, generous whitespace' },
      { key: 'title', label: 'Title', type: 'text', default: 'The Perfect Pour-Over' },
      { key: 'subtitle', label: 'Subtitle', type: 'text', default: 'A four-step morning ritual' },
      { key: 'centerpiece', label: 'Centerpiece', type: 'text', default: 'a gooseneck kettle pouring into a glass dripper over a ceramic mug, steam rising' },
      { key: 'step1', label: 'Step 1', type: 'text', default: 'Rinse the filter' },
      { key: 'step2', label: 'Step 2', type: 'text', default: 'Bloom for 30 seconds' },
      { key: 'step3', label: 'Step 3', type: 'text', default: 'Pour in slow circles' },
      { key: 'step4', label: 'Step 4', type: 'text', default: 'Serve at 3:30' },
      { key: 'footer', label: 'Footer', type: 'text', default: 'brew slow · drink warm' },
      { key: 'background', label: 'Background', type: 'text', default: 'warm off-white paper texture' },
    ],
    media: [],
    settings: { aspect_ratio: '3:4', quality: 'high' },
    source: 'gpt-image-2-director',
  },
  {
    id: 'hook-first-frame',
    name: 'Hook First Frame',
    category: 'image',
    kind: 'image',
    model: 'nano-banana-pro',
    description: 'Draft the scroll-stopping opening frame as a cheap still. Change one lever per run to A/B it.',
    template: 'Vertical opening frame of a short-form video — the single frame that has to stop a thumb mid-scroll. {{subject}} in {{setting}}. Framing: {{proximity}}. Face and body caught mid-moment: {{emotion}}. Pattern-interrupt in frame: {{interrupt}}. The subject sits in the center safe zone with clear space above the head and a calm lower fifth for captions. Natural motivated light, phone-camera realism, slight sensor grain, no text in the image.',
    slots: [
      { key: 'subject', label: 'Subject (hold constant)', type: 'text', default: 'A warehouse worker in a yellow hi-vis vest' },
      { key: 'setting', label: 'Setting (hold constant)', type: 'text', default: 'a racking aisle mid-shift' },
      { key: 'proximity', label: 'Lever — proximity', type: 'select', options: ['extreme close-up on the eyes and mouth', 'medium close-up, chest up, eye level', 'wide reveal, the full body small in a large space'], default: 'medium close-up, chest up, eye level' },
      { key: 'emotion', label: 'Lever — first-frame emotion', type: 'select', options: ['frozen panic — body locked still, eyes wide, breath held, hands hovering', 'dawning realization — brows lifting, lips parting, eyes snapping toward something off-frame', 'flat shock — face slack mid slow-blink, gaze glazed', 'forced calm cracking — steady face, jaw tight, one hand trembling'], default: 'dawning realization — brows lifting, lips parting, eyes snapping toward something off-frame' },
      { key: 'interrupt', label: 'Lever — pattern-interrupt', type: 'select', options: ['none, the face carries the hook', 'an object mid-fall, caught sharp in the air beside them', 'eyes locked straight down the lens, leaning in toward camera', 'an open palm reaching toward the lens'], default: 'none, the face carries the hook' },
    ],
    media: [],
    settings: { aspect_ratio: '9:16', resolution: '1k' },
    source: 'hook-lab-ab-factory',
  },
  {
    id: 'reframe-vertical',
    name: 'Reframe to Vertical',
    category: 'image',
    kind: 'i2i',
    model: 'nano-banana-2.1-edit',
    description: 'Turn a 16:9 frame into a 9:16 short — subject in the safe zone, seamless extension, room for subtitles.',
    template: 'Reframe this image into a vertical 9:16 composition for Shorts, Reels and TikTok. Keep everything in the reference exactly as it is — same faces, pose, wardrobe, light direction, color and grain — and place {{focus}} in the center safe zone, upper-middle third. Extend the scene above and below with the same environment, perspective and lighting so the added area is seamless. Keep the lower fifth calm and uncluttered for burned-in subtitles and the top tenth free of key detail for platform UI. {{tightness}}. Change only the framing; preserve everything else.',
    slots: [
      { key: 'focus', label: 'Keep in focus', type: 'text', default: "the speaker's face and hands" },
      { key: 'tightness', label: 'Crop', type: 'select', options: ['Hold the original tightness on the subject', 'Push slightly tighter on the subject so it reads on a phone screen'], default: 'Hold the original tightness on the subject' },
    ],
    media: [{ key: 'frame', label: 'Source frame (16:9)', accept: 'image', required: true, maps: 'images_list' }],
    settings: { aspect_ratio: '9:16', resolution: '2k' },
    source: 'shortform-repurposer',
  },

  // ── Video ────────────────────────────────────────────────────────────────
  {
    id: 'ugc-testimonial',
    name: 'UGC Testimonial',
    category: 'video',
    kind: 'reference',
    model: 'seedance-2.5-reference',
    description: 'Selfie testimonial with your product + avatar: pinned script, hand accounting, purposeful close.',
    template: 'Phone-native selfie testimonial, one continuous handheld take at eye level with authentic micro-shake, no cuts. @Image1 is the product reference and @Image2 is the speaker reference; both 100% match their references — same face, build and wardrobe, same packaging, label, logo and colors. The speaker is already mid-thought in a {{setting}} with natural, slightly imperfect window light, {{hand}}. They speak straight to the lens: "{{line}}" Delivery is continuous and conversational with small natural breaths; the face reacts a beat before the words. The dialogue is exactly the quoted line and nothing more; no product name, brand name or call to action is spoken. Final 1.5 seconds: {{close}}, ending exactly on the cut. Room ambience only, no music, no on-screen text.',
    slots: [
      { key: 'setting', label: 'Setting', type: 'text', default: 'bright kitchen' },
      { key: 'line', label: 'Spoken line (≤25 words)', type: 'textarea', default: 'Okay, honestly? I was skeptical. Three days in, and I actually look forward to mornings now.', placeholder: 'I honestly did not expect this to work this well...' },
      { key: 'hand', label: 'Hands', type: 'select', options: ["phone in the left hand at arm's length, the product held in the right hand at chest height with the label toward camera, the right hand keeping hold the whole take", 'phone propped at eye level, the product standing on the counter in front of them with the label toward camera, both hands free and gesturing naturally'], default: "phone in the left hand at arm's length, the product held in the right hand at chest height with the label toward camera, the right hand keeping hold the whole take" },
      { key: 'close', label: 'Closing action', type: 'select', options: ['they reach toward the lens to stop the recording', 'a small decisive nod, then they lean in and tap the screen off', 'they lift the product to the lens, label sharp, and the take ends'], default: 'they reach toward the lens to stop the recording' },
    ],
    media: [
      { key: 'product', label: 'Product', accept: 'image', required: true, maps: 'images_list' },
      { key: 'avatar', label: 'Avatar', accept: 'image', required: true, maps: 'images_list', person: true },
    ],
    settings: { aspect_ratio: '9:16', duration: 15, resolution: '720p' },
    source: 'ugc-testimonial-factory',
  },
  {
    id: 'seedance-directed-oner',
    name: 'Directed Oner',
    category: 'video',
    kind: 't2v',
    model: 'seedance-2.5',
    description: 'A 10s single take in the full director block structure — map, first frame, optics, timed action, final frame, locks.',
    template: `SCENE CONTEXT
{{scene}}

LOCATION MAP
{{location}} Left and right are from the camera.

FIRST FRAME / BLOCKING
{{first_frame}} Something is already moving in the first second.

FORMAT MODE
Duration: 10 seconds. Aspect ratio: 16:9. One continuous shot, the camera does not cut on its own.

OPTICS
{{fov}}, rectilinear, 180° shutter motion blur. No drift mid-shot.

CAMERA
{{camera}}, preserving the spatial blocking.

ACTION
{{action}}

PHYSICS
Real mass and inertia: bodies carry weight, contact shadows connect everything to the floor, fabric creases where it bends, nothing floats.

LIGHTING
{{light}} White balance fixed for the whole shot.

AUDIO
{{audio}} No music.

STYLE
Photoreal documentary realism, fine natural grain, real time throughout.

FINAL FRAME
{{final_frame}}

POSITIVE LOCKS
Every person keeps the same face, wardrobe and build in every frame. Props stay where they are placed. One continuous shot, real time, cuts never added by the camera.`,
    slots: [
      { key: 'scene', label: 'Scene context', type: 'textarea', default: 'A barista opens a small corner café alone at dawn, setting up for the day. Interior café, early morning, rain outside.' },
      { key: 'location', label: 'Location map (FG / MG / BG)', type: 'textarea', default: 'Foreground: the wooden counter edge with a stack of cups. Midground: the barista behind the espresso machine. Background: rain-streaked front windows, the street still blue outside. Camera at the end of the counter, chest height, on the shadow side of the barista.' },
      { key: 'first_frame', label: 'First frame', type: 'textarea', default: 'The barista is already mid-motion on camera-right, about 60% of frame height, sliding a portafilter into the group head.' },
      { key: 'fov', label: 'Field of view', type: 'select', options: ['84° wide FOV', '63° FOV', '47° neutral FOV', '29° portrait-compression FOV'], default: '47° neutral FOV' },
      { key: 'camera', label: 'Camera', type: 'select', options: ['Handheld but stable at chest height, small organic sway, moving only when motivated', 'Slow push-in at about 2 km/h, settling into a medium close-up', 'Locked-off static frame, the action plays inside it', 'Smooth lateral track alongside the subject at walking pace'], default: 'Handheld but stable at chest height, small organic sway, moving only when motivated' },
      { key: 'action', label: 'Timed action', type: 'textarea', default: '0.0s to 4.0s — she locks the portafilter in and starts the shot; espresso threads into the cup. 4.0s to 8.0s — she wipes the steam wand and glances at the window as a silhouette passes outside. 8.0s to 10.0s — she sets the cup on the counter edge, steam rising, and exhales.' },
      { key: 'light', label: 'Lighting', type: 'select', options: ['Cool daylight through the windows at 5600K, soft shadows, one warm practical lamp as accent.', 'Warm tungsten practicals at 3200K, pools of light with dark falloff.', 'Overhead fluorescent and LED panels at 4000K, even and documentary.', 'Low golden-hour sun raking through glass at 4500K, long shadows.'], default: 'Cool daylight through the windows at 5600K, soft shadows, one warm practical lamp as accent.' },
      { key: 'audio', label: 'Audio', type: 'text', default: '<Espresso machine hiss, cups clinking, rain on glass, a bus passing far off.>' },
      { key: 'final_frame', label: 'Final frame', type: 'textarea', default: 'The cup sharp in the foreground with steam rising, the barista softly out of focus behind it looking toward the window — the frame holds.' },
    ],
    media: [],
    settings: { aspect_ratio: '16:9', duration: 10, resolution: '720p' },
    source: 'seedance-director',
  },
  {
    id: 'performance-take',
    name: 'Performance Take',
    category: 'video',
    kind: 'i2v',
    model: 'seedance-2.5-i2v',
    description: 'Animate a character still into a real performance — objective, obstacle, business, a beat change, eye life.',
    template: `The shot opens exactly on the reference image and sets it in motion; the person keeps the same face, hair, wardrobe and build, 100% matching the image. One continuous take, the camera does not cut on its own: {{camera}}.

PERFORMANCE
{{character}} wants to {{objective}}, but {{obstacle}}. The hands stay busy {{business}}; the strongest accent is the moment the hands stop. Beat 1 — the first tactic, holding it together, breath low and controlled. Beat 2 — when {{trigger}}, the tactic visibly changes: a micro-pause, a shift of weight, a new tempo. Eye life throughout: small saccades between the partner's eyes and mouth, blinks tied to the state, wet living catchlights, the eyes reach the target a beat before the head turns, the thought readable before the words. Restraint over display — the feeling leaks through behavior.

DIALOGUE
Spoken {{delivery}}: { {{line}} } The line is exactly this and nothing more.

AUDIO
<Room tone of the space in the image, the small sounds of the hands at work.> No music.

FINAL FRAME
A held, stable close on the face after the line lands — eyes alive, the subtext still playing, the frame steady.`,
    slots: [
      { key: 'character', label: 'Who', type: 'text', default: 'She' },
      { key: 'objective', label: 'Objective (a verb at the partner)', type: 'text', default: 'get her brother to admit he needs help' },
      { key: 'obstacle', label: 'Obstacle', type: 'text', default: 'he keeps joking, and she refuses to cry in front of him' },
      { key: 'business', label: 'Business (hands)', type: 'text', default: 'folding a stack of laundry' },
      { key: 'trigger', label: 'Beat-change trigger', type: 'text', default: 'his joke lands too close to the truth' },
      { key: 'line', label: 'Line', type: 'textarea', default: "I'm not asking. I'm telling you. Tomorrow, nine a.m." },
      { key: 'delivery', label: 'Delivery', type: 'select', options: ['quietly, flatter and slower as it gets serious', 'fast and clipped, words stepping on each other', 'warm, with a laugh that does not reach the eyes', 'barely above a whisper, steady'], default: 'quietly, flatter and slower as it gets serious' },
      { key: 'camera', label: 'Camera', type: 'select', options: ['handheld medium close-up at eye level with a gentle breathing sway', 'static close-up at 29° portrait compression, the face does the work', 'slow push-in from medium to close-up, about 15 cm of travel over the take'], default: 'handheld medium close-up at eye level with a gentle breathing sway' },
    ],
    media: [{ key: 'character', label: 'Character still', accept: 'image', required: true, maps: 'image_url' }],
    settings: { aspect_ratio: 'auto', duration: 10, resolution: '720p' },
    source: 'acting-direction',
  },
  {
    id: 'emergency-decision-node',
    name: 'Emergency Training — Decision Node',
    category: 'video',
    kind: 't2v',
    model: 'seedance-2.5',
    description: 'Branching first-aid training clip: documentary register, policy-safe, ending on a stable freeze frame for the choice.',
    template: `SCENE CONTEXT
Workplace first-aid training scene, the decision node of a branching interactive. Interior {{workplace}}, daytime. A coworker {{emergency}}. A trained coworker arrives and responds.

LOCATION MAP
Real Canadian workplace texture, lived-in, generic unbranded equipment, no legible text. Foreground: the floor at casualty level. Midground: the casualty and the responder. Background: the working space receding into soft depth; {{bystanders}}. Camera on the responder's shadow side.

FIRST FRAME / BLOCKING
The responder is already mid-stride toward the casualty; the casualty is already in position. Every person is alive and moving from frame one.

CHARACTER ANCHORS
The casualty stays at the same floor marks, in the same position and state, in every frame. Adults only.

FORMAT MODE
Duration: 15 seconds. Aspect ratio: 16:9. One continuous shot, the camera does not cut on its own.

OPTICS
47° neutral FOV, deep focus so the hands and technique stay sharp, 180° shutter motion blur.

CAMERA
{{camera}}, preserving the spatial blocking.

ACTION
{{action}}

PERFORMANCE
The responder plays controlled urgency: breath audible and shortening, jaw set, movements quick but economical, eyes on the casualty until the final head turn. Pore-level skin realism, wet living eyes with catchlights, visible breath and chest rise.

LIGHTING
Available light only: {{light}}. Camera on the shadow side, white balance fixed. Natural workplace palette 60:30:10 — neutral grey, cool daylight, hi-vis accent.

AUDIO
<Diegetic room tone, footsteps, fabric, breath.> The responder says: { {{line}} } No music, no subtitles.

STYLE
Photoreal documentary realism, fine natural grain, real time. Composed and procedural; the casualty's condition shows through stillness and posture.

FINAL FRAME
{{final_frame}} The frame is stable for the decision freeze: steady camera, the responder's eyes open, crisp edges.

POSITIVE LOCKS
The casualty stays in place and state in every frame. Same faces and wardrobe throughout. One continuous shot, real time.`,
    slots: [
      { key: 'workplace', label: 'Workplace', type: 'select', options: ['warehouse racking aisle', 'commercial kitchen', 'open-plan office', 'construction site trailer', 'retail store floor'], default: 'warehouse racking aisle' },
      { key: 'emergency', label: 'Emergency', type: 'select', options: ['has collapsed and is unresponsive — lying on his back, eyes closed, chest still, arms at his sides', 'is choking — standing bent forward, both hands at the throat in the universal choking sign, face flushed, no sound', 'is having a seizure — lying on her side on the floor, limbs jerking rhythmically, a folded jacket under her head', 'is in a suspected diabetic emergency — seated against the wall, pale, sweating, slow to respond'], default: 'has collapsed and is unresponsive — lying on his back, eyes closed, chest still, arms at his sides' },
      { key: 'bystanders', label: 'Bystanders', type: 'select', options: ['one coworker frozen at a distance — body locked, eyes wide, breath held, phone half-raised', 'one coworker in scattered panic — hands starting three things and finishing none', 'the space otherwise empty and silent, machinery idling'], default: 'one coworker frozen at a distance — body locked, eyes wide, breath held, phone half-raised' },
      { key: 'camera', label: 'Camera', type: 'select', options: ['Handheld but steady at chest height, dropping to knee height as the responder kneels', 'Static wide at casualty level, the responder enters the frame', 'Uneasy handheld with small breathing shakes that settle as the responder takes control'], default: 'Handheld but steady at chest height, dropping to knee height as the responder kneels' },
      { key: 'action', label: 'Timed action', type: 'textarea', default: "0.0s to 3.0s — the responder sees the casualty, stops two steps away and checks the scene: head turns left, right, then up. 3.0s to 7.0s — kneels at the casualty's right shoulder, both knees on the floor, and taps both shoulders firmly twice. 7.0s to 11.0s — leans in close to the face and shouts the line. 11.0s to 15.0s — the casualty stays motionless; the responder straightens, still kneeling, and turns toward off-screen right, mouth opening to call for help." },
      { key: 'line', label: 'Responder line', type: 'text', default: 'Hey! Can you hear me? Open your eyes!' },
      { key: 'light', label: 'Light', type: 'select', options: ['LED high-bays overhead plus cool skylight daylight, 5600K', 'overhead fluorescent panels, 4000K', 'kitchen hood lights and a back-door window, 4500K'], default: 'LED high-bays overhead plus cool skylight daylight, 5600K' },
      { key: 'final_frame', label: 'Final frame', type: 'textarea', default: "The responder kneeling at the casualty's shoulder, head turned toward off-screen right; the casualty unchanged — the frame holds for the decision." },
    ],
    media: [],
    settings: { aspect_ratio: '16:9', duration: 15, resolution: '720p' },
    source: 'emergency-shotlist-director',
  },
  {
    id: 'branch-continuation',
    name: 'Branch Continuation',
    category: 'video',
    kind: 'i2v',
    model: 'seedance-2.5-i2v',
    description: "Open exactly on the previous clip's final frame, restate the anchors verbatim, change only the action.",
    template: `The reference image is the final frame of the preceding clip. The shot opens exactly on this frame and sets it in motion — same camera position, height and FOV, same light, the same people in the same places.

CONTINUITY ANCHORS
{{anchors}}

FORMAT MODE
Duration: 10 seconds. One continuous shot, the camera does not cut on its own.

CAMERA
{{camera}}, preserving the spatial blocking.

ACTION
{{action}}

AUDIO
{{audio}} No music.

FINAL FRAME
{{final_frame}}

POSITIVE LOCKS
Everything in the continuity anchors holds in every frame; only the action changes. Same faces, wardrobe, props and light as the opening frame.`,
    slots: [
      { key: 'anchors', label: 'Continuity anchors (paste verbatim in every sibling)', type: 'textarea', default: 'The casualty lies on his back at the same floor marks, eyes closed, chest still, head toward camera-left. The responder kneels at his right shoulder in a yellow hi-vis vest over a grey t-shirt. The pallet truck stays parked against the left racking, forks lowered. LED high-bays at 5600K.' },
      { key: 'camera', label: 'Camera', type: 'select', options: ['Handheld but steady at knee height, holding both characters in frame', 'Static, matching the opening frame exactly', 'Slow push-in toward the hands, about 15 cm of travel over the take'], default: 'Handheld but steady at knee height, holding both characters in frame' },
      { key: 'action', label: 'Action (the only thing that differs)', type: 'textarea', default: '0.0s to 3.0s — the responder points at a coworker off-screen and gives the instruction. 3.0s to 10.0s — she places the heel of one hand on the center of the chest, the other hand on top with fingers interlocked, arms straight and shoulders over her hands, and begins firm, steady compressions.' },
      { key: 'audio', label: 'Audio', type: 'textarea', default: '<Warehouse room tone, the steady rhythm of compressions.> The responder says: { You! Call 911 — and bring the AED! }' },
      { key: 'final_frame', label: 'Final frame', type: 'textarea', default: 'Mid-compression, arms straight, the casualty unchanged at the same floor marks — the frame holds steady.' },
    ],
    media: [{ key: 'frame', label: "Previous clip's final frame", accept: 'image', required: true, maps: 'image_url' }],
    settings: { aspect_ratio: 'auto', duration: 10, resolution: '720p' },
    source: 'seedance-director',
  },
  {
    id: 'hook-opener-draft',
    name: 'Hook Opener (5s draft)',
    category: 'video',
    kind: 'i2v',
    model: 'seedance-2.0-fast-i2v',
    description: 'Cheap 5s draft of an opener from a first-frame still — one camera or sound lever per variant.',
    template: 'The shot opens exactly on the reference image, the opening frame of a vertical short, and is already moving within the first half-second. One continuous five-second take. Camera: {{move}}. Opening sound: {{sound}} Starting at 0.5 seconds the person says: { {{line}} } The line is exactly this and nothing more. Subject, setting, wardrobe and light stay exactly as in the frame. The take ends on a held, readable close beat with the face sharp.',
    slots: [
      { key: 'move', label: 'Lever — camera move', type: 'select', options: ['a fast crash push-in from medium to the eyes inside the first second', 'a slow push-in, about 1 km/h, steady', 'a handheld whip-pan from the face to what they are looking at', 'locked-off and static, only the subject moves'], default: 'a fast crash push-in from medium to the eyes inside the first second' },
      { key: 'sound', label: 'Lever — opening sound', type: 'select', options: ['<Silence, then one sharp alarm.>', '<A sharp gasp.>', '<The voice already mid-breath, room tone under it.>', '<Room tone only.>'], default: '<Room tone only.>' },
      { key: 'line', label: 'Lever — opener line', type: 'text', default: 'I did nothing. For four seconds.' },
    ],
    media: [{ key: 'frame', label: 'First-frame still', accept: 'image', required: true, maps: 'image_url' }],
    settings: { aspect_ratio: '9:16', duration: 5, resolution: '480p' },
    source: 'hook-lab-ab-factory',
  },
  {
    id: 'spectacle-trendjack',
    name: 'Spectacle Trendjack',
    category: 'video',
    kind: 'i2v',
    model: 'kling-v4-i2v',
    description: 'One locked face, one brand-safe spectacle world, one dominant camera move — committed, obviously-AI reach.',
    template: 'Committed, obviously impossible spectacle built on one person: the subject from the reference image, identity locked — same face, hair and wardrobe in every frame, the only person in focus. World: {{world}}. One dominant camera move: {{move}}. {{beat}} High energy, polished and cinematic; the subject reads confident and in control, the hero of the moment. The take ends on a held hero frame with the face sharp.',
    slots: [
      { key: 'world', label: 'World', type: 'select', options: ['a red-carpet arrival under a storm of paparazzi flashes', 'a stadium hero moment, confetti suspended in the air', 'a futuristic control room of floating holographic panels', 'a city rooftop at blue hour, wind and city lights'], default: 'a red-carpet arrival under a storm of paparazzi flashes' },
      { key: 'move', label: 'Camera move', type: 'select', options: ['a 180-degree bullet-time orbit around the subject frozen mid-step', 'a fast dolly push from wide straight to the eyes', 'a slow-motion crane rise from low angle to eye level', 'a whip-pan landing on the subject as they turn'], default: 'a 180-degree bullet-time orbit around the subject frozen mid-step' },
      { key: 'beat', label: 'Subject beat', type: 'textarea', default: 'They turn to the lens with a calm, knowing half-smile and one slow blink.' },
    ],
    media: [{ key: 'face', label: 'Locked face still', accept: 'image', required: true, maps: 'image_url' }],
    settings: { duration: 5, resolution: '720p' },
    source: 'viral-preset-trendjacker',
  },
  {
    id: 'recast-avatar',
    name: 'Recast onto Avatar',
    category: 'video',
    kind: 'recast',
    model: 'kling-v3-pro-motion-control',
    description: 'Act once, recast many: map one clean single-subject take onto a full-figure avatar still.',
    template: 'The character from the image performs the exact motion and camera move of the reference video, beat for beat. Identity comes only from the image: same face, build, skin, hair and wardrobe, a 100% match in every frame. {{background}} Hands stay anatomically correct with five fingers each, and any prop stays in the same hand from start to finish. {{ending}}',
    slots: [
      { key: 'background', label: 'Background', type: 'select', options: ['The character stays in the setting of their own image; only the motion and camera come from the video.', 'The character is placed in the setting of the reference video, fully replacing the original performer.', 'A clean seamless grey studio backdrop with soft, even light.'], default: 'The character stays in the setting of their own image; only the motion and camera come from the video.' },
      { key: 'ending', label: 'Ending', type: 'select', options: ['The take ends on the same final pose as the reference video, held steady.', 'The take ends on a purposeful final gesture toward the lens.'], default: 'The take ends on the same final pose as the reference video, held steady.' },
    ],
    media: [
      { key: 'motion', label: 'Driving clip (one subject, no cuts)', accept: 'video', required: true, maps: 'video_url' },
      { key: 'avatar', label: 'Avatar still (full figure)', accept: 'image', required: true, maps: 'image_url' },
    ],
    settings: { character_orientation: 'video' },
    source: 'recast-avatar-mill',
  },
  {
    id: 'lipsync-relock',
    name: 'Localized Lip Re-lock',
    category: 'video',
    kind: 'lipsync',
    model: 'sync-lipsync-v3',
    description: "Re-sync an approved master's lips to a localized voice track in the locked brand voice. Needs a visible speaking face.",
    template: '',
    slots: [],
    media: [
      { key: 'master', label: 'Approved master video', accept: 'video', required: true, maps: 'video_url' },
      { key: 'voice', label: 'Localized voice track', accept: 'audio', required: true, maps: 'audio_url' },
    ],
    settings: {},
    source: 'localize-and-fanout',
  },
  {
    id: 'ugc-aroll-avatar',
    name: 'UGC A-roll (Talking Avatar)',
    category: 'video',
    kind: 'lipsync',
    model: 'heygen-avatar-iv',
    description: 'One photo + your script → a talking-to-camera A-roll with HeyGen Avatar IV. $0.10 per second; disclose that the speaker is AI.',
    // The template is the script itself: HeyGen speaks it word for word.
    template: '{{script}}',
    slots: [
      { key: 'script', label: 'Script (spoken word for word)', type: 'textarea', placeholder: 'Hook in the first sentence, then one idea per sentence, the way people talk. About 2.5 words per second: 75 words ≈ 30 s. Only claims you can back up.' },
      { key: 'voice', label: 'Voice', type: 'select', param: 'voice', options: ['Brenda - UGC - 1.mp4', 'Rose - UGC - 1.mp4', 'George UGC 1', 'June - Lifelike', 'Chloe - Lifelike', 'Expressive Evan', 'Chill Brian', 'Warm Pro Narrator', 'Grace Elder', 'Professor Dean'], default: 'Brenda - UGC - 1.mp4' },
      { key: 'format', label: 'Format', type: 'select', param: 'aspect_ratio', options: ['9:16', '1:1', '4:5', '16:9'], default: '9:16' },
      { key: 'delivery', label: 'Delivery', type: 'select', param: 'talking_style', options: ['expressive', 'stable'], default: 'expressive' },
      { key: 'captions', label: 'Captions', type: 'select', param: 'caption', options: ['Burned-in captions', 'No captions'], default: 'Burned-in captions', map: { 'Burned-in captions': true, 'No captions': false } },
    ],
    media: [
      { key: 'avatar', label: 'Avatar photo (clear, front-facing face)', accept: 'image', required: true, maps: 'image_url' },
      { key: 'voiceover', label: 'Voiceover (optional — replaces the script and voice)', accept: 'audio', maps: 'audio_url' },
    ],
    settings: { resolution: '1080p' },
    source: 'ugc-testimonial-factory',
  },
  {
    id: 'translate-video',
    name: 'Translate Video (lip-synced)',
    category: 'video',
    kind: 'translate',
    model: 'heygen-translate',
    description: 'Re-voice a finished video in another language with matching lips (HeyGen Translate). $0.10 per second, up to 8 minutes.',
    template: '',
    slots: [
      { key: 'language', label: 'Language', type: 'select', param: 'output_language', options: HEYGEN_LANGUAGES, default: 'French (Canada)' },
    ],
    media: [{ key: 'video', label: 'Video to translate', accept: 'video', required: true, maps: 'video_url' }],
    settings: {},
    source: 'localize-and-fanout',
  },

  // ── Audio ────────────────────────────────────────────────────────────────
  {
    id: 'locked-voice-line',
    name: 'Locked Voice Line',
    category: 'audio',
    kind: 'audio',
    model: 'elevenlabs-tts-v4',
    description: 'One locked voice for every line and language; author the delivery with punctuation, CAPS and short clauses.',
    template: '{{line}}',
    slots: [
      { key: 'line', label: 'Line (delivery lives in the punctuation)', type: 'textarea', default: 'Hey — HEY! Can you hear me? Open your eyes. Look at me.', placeholder: 'Short clauses. "?!" and CAPS for urgency; periods for calm.' },
    ],
    media: [],
    settings: { voice: 'Rachel', stability: 0.35, similarity_boost: 0.8 },
    source: 'localize-and-fanout',
  },

  // ── First-aid formats (firstAid.js: shared form, AI label, clinician review) ──
  ...firstAidPresets,
];

// Higgsfield-only models, served through our gateway's optional second backend
// (lib/higgsfield/) when HIGGSFIELD_API_KEY and HIGGSFIELD_SECRET are set.
//
// Entries have the same shape as models.js (id, name, endpoint, family,
// provider, inputs, imageField/videoField …) so the studio UI can list them,
// but carry an `hf` block instead of `fal`:
//   path       Higgsfield endpoint id; the gateway POSTs https://api.higgsfield.ai/{path}
//   fields     request fields the model's JSON schema accepts; everything else is dropped
//   images     array field the studio's images_list / image_url goes to (e.g. image_urls)
//   image      … or a single-URL field for the first reference image
//   videos     array field for the studio's videos_list / video_files
//   duration   'int' to send duration as an integer
//   defaults   inputs sent unless the studio sets them
//   rename     { studioField: hfField }
//   auto       fields where the UI's 'auto' choice means "omit" (the API rejects the literal 'auto')
//   lifecycle  'request' (default: /requests/{id}/status) or 'custom-reference' (Soul ID training)
//   doc        the docs page the schema was copied from
// Endpoint ids are prefixed `hf-` so they can never clash with fal catalog endpoints.
//
// Only models whose request schema is published on docs.higgsfield.ai are listed
// (schemas read from https://docs.higgsfield.ai/llms-full.txt, 2026-10-22).
// Prices are in Higgsfield credits and vary per account; POST /estimate/{path}
// returns the exact amount. Where a docs page states a price it is quoted in
// `description`.

const DOCS = 'https://docs.higgsfield.ai/docs/models';

const prompt = { name: 'prompt', title: 'Prompt', type: 'string' };
const aspect = (values, def) => ({ name: 'aspect_ratio', title: 'Aspect Ratio', type: 'string', enum: values, default: def ?? values[0] });
const resolution = (values, def) => ({ name: 'resolution', title: 'Resolution', type: 'string', enum: values, default: def ?? values[0] });
const duration = (values, def) => ({ name: 'duration', title: 'Duration', type: 'int', enum: values, default: def ?? values[0] });
const imagesList = (maxItems) => ({ name: 'images_list', title: 'Images', type: 'array', maxItems });
const choice = (name, title, values, def) => ({ name, title, type: 'string', enum: values, default: def ?? values[0] });
const bool = (name, title, def) => ({ name, title, type: 'boolean', default: def });

// Soul ID character (from the Soul ID training entry below) + how strongly to apply it.
const soulCharacter = {
  custom_reference_id: { name: 'custom_reference_id', title: 'Soul ID character', type: 'string', description: 'Id of a completed Soul ID trained for this Soul family.' },
  custom_reference_strength: { name: 'custom_reference_strength', title: 'Character strength', type: 'float', minValue: 0.05, maxValue: 1, step: 0.05, default: 1 },
};

const SOUL_RATIOS = ['1:1', '16:9', '9:16', '4:3', '3:4', '3:2', '2:3'];
const MARKETING_RATIOS = ['auto', '1:1', '3:2', '2:3', '4:3', '3:4', '16:9', '9:16', '21:9'];
const MARKETING_QUALITY = ['high', 'low', 'medium', 'xhigh', 'max'];
const ADS_RATIOS = ['1:1', '4:5', '5:4', '16:9', '9:16', '4:3', '3:4', '21:9', '3:2', '2:3', '2:1', '1:2', '3:1', '1:3'];
const CINEMA_RATIOS = ['16:9', '4:3', '1:1', '3:4', '9:16', '21:9'];
const GENJUTSU_RES = ['720p', '480p', '1080p'];

const SOUL_FIELDS = ['prompt', 'aspect_ratio', 'resolution', 'enhance_prompt', 'custom_reference_id', 'custom_reference_strength', 'seed', 'batch_size'];
const MARKETING_FIELDS = ['prompt', 'quality', 'preset_id', 'image_urls', 'moderation', 'resolution', 'aspect_ratio', 'enhance_prompt'];

const hfModel = (m) => ({ provider: 'higgsfield', provider_name: 'Higgsfield', ...m });

// ==========================================
// Text-to-Image
// ==========================================
export const higgsfieldT2iModels = [
  hfModel({
    id: 'hf-soul-2',
    name: 'Soul 2',
    endpoint: 'hf-soul-2',
    family: 'soul',
    description: 'Higgsfield SOUL V2: fashion, portrait and editorial photography; takes a Soul ID character.',
    inputs: {
      prompt,
      aspect_ratio: aspect(SOUL_RATIOS),
      resolution: resolution(['720p', '1080p']),
      enhance_prompt: bool('enhance_prompt', 'Enhance prompt', false),
      ...soulCharacter,
    },
    // style_id is accepted (list: GET /v1/text2image/soul-styles/v2); style_strength has no effect per docs, so it is not sent.
    hf: { path: 'higgsfield-ai/soul/v2/standard', fields: [...SOUL_FIELDS, 'style_id'], doc: `${DOCS}/soul-2/generate` },
  }),
  hfModel({
    id: 'hf-soul-cinema',
    name: 'Soul Cinema',
    endpoint: 'hf-soul-cinema',
    family: 'soul',
    description: 'Higgsfield SOUL Cinema: cinema-still look with a fixed style; takes a Soul ID character (model_version cinema).',
    inputs: {
      prompt,
      aspect_ratio: aspect(SOUL_RATIOS),
      resolution: resolution(['720p', '1080p']),
      enhance_prompt: bool('enhance_prompt', 'Enhance prompt', false),
      ...soulCharacter,
    },
    hf: { path: 'higgsfield-ai/soul/cinema', fields: SOUL_FIELDS, doc: `${DOCS}/soul-cinema/generate` },
  }),
  hfModel({
    id: 'hf-soul',
    name: 'Soul',
    endpoint: 'hf-soul',
    family: 'soul',
    description: 'Original Higgsfield SOUL with selectable styles; takes a Soul ID character (model_version v1).',
    // resolution is left out on purpose: the docs page says 720p|1080p while the
    // published OpenAPI says 2K|4K, so we let the server default it.
    inputs: {
      prompt,
      aspect_ratio: aspect(['4:3', '1:1', '16:9', '9:16', '3:4', '3:2', '2:3']),
      enhance_prompt: bool('enhance_prompt', 'Enhance prompt', false),
      ...soulCharacter,
    },
    hf: {
      path: 'higgsfield-ai/soul/standard',
      fields: ['prompt', 'aspect_ratio', 'enhance_prompt', 'style_id', 'style_strength', 'seed', 'custom_reference_id', 'custom_reference_strength', 'image_reference_url', 'batch_size'],
      image: 'image_reference_url',
      doc: `${DOCS}/soul-standard/generate`,
    },
  }),
  hfModel({
    id: 'hf-marketing-image-flare',
    name: 'Marketing Studio Image 2.5 Flare',
    endpoint: 'hf-marketing-image-flare',
    family: 'marketing-studio',
    description: 'Higgsfield Marketing Studio image model for product and ad visuals.',
    inputs: { prompt, aspect_ratio: aspect(MARKETING_RATIOS), resolution: resolution(['2k', '1k', '4k']), quality: choice('quality', 'Quality', MARKETING_QUALITY) },
    hf: { path: 'marketing-studio/image/flare', fields: MARKETING_FIELDS, images: 'image_urls', doc: `${DOCS}/marketing-studio-image/flare` },
  }),
  hfModel({
    id: 'hf-marketing-image-sunburst',
    name: 'Marketing Studio Image 2.5 Sunburst',
    endpoint: 'hf-marketing-image-sunburst',
    family: 'marketing-studio',
    description: 'Higgsfield Marketing Studio image model for product and ad visuals.',
    inputs: { prompt, aspect_ratio: aspect(MARKETING_RATIOS), resolution: resolution(['2k', '1k', '4k']), quality: choice('quality', 'Quality', MARKETING_QUALITY) },
    hf: { path: 'marketing-studio/image/sunburst', fields: MARKETING_FIELDS, images: 'image_urls', doc: `${DOCS}/marketing-studio-image/sunburst` },
  }),
  hfModel({
    id: 'hf-ads-studio',
    name: 'Ads Studio',
    endpoint: 'hf-ads-studio',
    family: 'ads-studio',
    description: 'One brief in, 1–8 rendered ad concepts out (one image each); optional product images. Docs estimate ≈ $0.084 per image (token-metered).',
    inputs: {
      prompt,
      aspect_ratio: aspect(ADS_RATIOS),
      batch_size: { name: 'batch_size', title: 'Concepts', type: 'int', enum: [1, 2, 3, 4, 5, 6, 7, 8], default: 1 },
      niche: { name: 'niche', title: 'Niche', type: 'string' },
      target_audience: { name: 'target_audience', title: 'Target audience', type: 'string' },
      language: { name: 'language', title: 'Language', type: 'string' },
      images_list: imagesList(10),
    },
    hf: {
      path: 'higgsfield/ads-studio/v1.0',
      fields: ['prompt', 'niche', 'language', 'batch_size', 'image_urls', 'aspect_ratio', 'target_audience'],
      images: 'image_urls',
      doc: `${DOCS}/ads-studio/generate`,
    },
  }),
];

// ==========================================
// Image-to-Image (reference edits)
// ==========================================
export const higgsfieldI2iModels = [
  hfModel({
    id: 'hf-marketing-image-flare-edit',
    name: 'Marketing Studio Image 2.5 Flare Edit',
    endpoint: 'hf-marketing-image-flare-edit',
    family: 'marketing-studio',
    description: 'Edit with up to 16 reference images (product shots, models).',
    imageField: 'images_list',
    maxImages: 16,
    inputs: { prompt, aspect_ratio: aspect(MARKETING_RATIOS), resolution: resolution(['2k', '1k', '4k']), quality: choice('quality', 'Quality', MARKETING_QUALITY) },
    hf: { path: 'marketing-studio/image/flare', fields: MARKETING_FIELDS, images: 'image_urls', doc: `${DOCS}/marketing-studio-image/flare` },
  }),
  hfModel({
    id: 'hf-marketing-image-sunburst-edit',
    name: 'Marketing Studio Image 2.5 Sunburst Edit',
    endpoint: 'hf-marketing-image-sunburst-edit',
    family: 'marketing-studio',
    description: 'Edit with up to 16 reference images (product shots, models).',
    imageField: 'images_list',
    maxImages: 16,
    inputs: { prompt, aspect_ratio: aspect(MARKETING_RATIOS), resolution: resolution(['2k', '1k', '4k']), quality: choice('quality', 'Quality', MARKETING_QUALITY) },
    hf: { path: 'marketing-studio/image/sunburst', fields: MARKETING_FIELDS, images: 'image_urls', doc: `${DOCS}/marketing-studio-image/sunburst` },
  }),
];

// ==========================================
// Text-to-Video (and reference-to-video)
// ==========================================
const CINEMA_AUTO = ['genre', 'era', 'pacing', 'light', 'camera_model', 'camera_lens', 'camera_aperture', 'camera_movement', 'color_palette'];
const auto = (name, title, values) => choice(name, title, ['auto', ...values], 'auto');

export const higgsfieldT2vModels = [
  hfModel({
    id: 'hf-cinema-studio-4',
    name: 'Cinema Studio 4.0',
    endpoint: 'hf-cinema-studio-4',
    family: 'cinema-studio',
    description: 'Higgsfield Cinema Studio: directed shots with genre, era, light, camera body, lens and move controls. Text-to-video, or reference-to-video when images/videos are attached (<<<image_1>>> tokens in the prompt).',
    inputs: {
      prompt,
      aspect_ratio: aspect(CINEMA_RATIOS),
      duration: duration([5, 4, 8, 10, 12, 15, 20, 30], 5),
      resolution: resolution(['720p', '480p']),
      genre: auto('genre', 'Genre', ['epic', 'drama', 'noir', 'comedy', 'horror', 'action']),
      era: auto('era', 'Era', ['1960s', '1980s', '1990s', '2000s', '2020s']),
      pacing: auto('pacing', 'Pacing', ['chaotic', 'dynamic', 'calm', 'single-shot']),
      light: auto('light', 'Light', ['silhouette', 'practicals', 'window', 'overhead-fall', 'contre-jour', 'soft-cross']),
      camera_model: auto('camera_model', 'Camera', ['modern', '35mm-film', '8mm-film', 'dv-camcorder']),
      camera_lens: auto('camera_lens', 'Lens', ['clean-sharp', 'anamorphic', 'vintage-anamorphic', 'warm-vintage', 'halation-vintage']),
      camera_aperture: auto('camera_aperture', 'Aperture', ['f14-wide-open', 'f4-moderate', 'f11-deep-focus']),
      camera_movement: auto('camera_movement', 'Camera move', [
        'static-shot', 'dolly-in', 'dolly-out', 'tracking', 'side-tracking', 'handheld', 'pan-left', 'pan-right', 'tilt-up', 'tilt-down',
        'crane-up', 'crane-down', 'pedestal-up', 'pedestal-down', 'truck-left', 'truck-right', 'slider-left', 'slider-right', 'arc-left', 'arc-right',
        'slow-zoom-in', 'slow-zoom-out', 'crush-zoom', 'dolly-zoom', 'rack-focus', 'whip-pan', 'pov', 'snorricam', 'robot-arm', 'drone-orbit',
        'aerial-pullback', 'helicopter-shot', 'bullet-time',
      ]),
      color_palette: auto('color_palette', 'Color palette', [
        'static-noon', 'twilight-fable', 'back-row-kissing-seats', 'on-the-other-side-of-the-porthole', 'the-emerald-ambush', 'highway-standoff',
        'the-faded-fresco', 'oil-ochre', 'the-mountain-convent', 'ghost-in-the-code', 'pink-velvet', 'two-days-to-the-horizon', 'industrial-fog',
        'stairs-go-up', 'field-post', 'home-is-the-next-gas-station', 'glossy-flesh', 'the-crimson-ballet', 'neon-rain-at-midnight',
        'the-morning-after-rain', 'the-iron-borough', 'the-ground', 'the-investigation', 'turquoise-mirage', 'a-dream-in-color',
        'breakfast-on-schedule', 'favela-gold', 'a-hotel-for-one', 'after-dark', 'crimson-vigi', 'the-neighbors-saw-everything', 'the-grey-channel',
        'mirage-at-noon', 'bubblegum-boulevard', 'yellow-room', 'the-earth-keeps-things-reluctantly', 'tropic-fever-dream', 'bioluminescent-night',
        'dont-turn-it-off-im-watching', 'the-silk-curtain-falls', 'the-butterfly', 'playtime', 'wallpaper-romance', 'overtime',
        'the-way-home-is-longer', 'everyone-speaks-in-whispers', 'runaway-summer', 'amber-wasteland', 'the-circus', 'gasoline-sunset',
      ]),
      images_list: imagesList(30),
    },
    hf: {
      path: 'higgsfield/cinema-studio/4.0',
      fields: ['prompt', 'aspect_ratio', 'duration', 'resolution', 'generate_audio', 'image_urls', 'video_urls', 'audio_urls', ...CINEMA_AUTO],
      images: 'image_urls',
      videos: 'video_urls',
      duration: 'int',
      auto: CINEMA_AUTO,
      defaults: { generate_audio: true },
      doc: `${DOCS}/cinema-studio-4/generate`,
    },
  }),
];

// ==========================================
// Video-to-Video
// ==========================================
export const higgsfieldV2vModels = [
  hfModel({
    id: 'hf-genjutsu-restyle',
    name: 'Genjutsu Restyle',
    endpoint: 'hf-genjutsu-restyle',
    family: 'genjutsu',
    videoField: 'video_url',
    hasPrompt: true,
    description: 'Restyle a 4–30 s video (keeps motion, framing and audio). preset_id comes from GET /models/higgsfield/genjutsu/restyle/v1.0/presets. Docs: ≈ $0.318 / $0.681 / $1.632 per source second at 480p / 720p / 1080p.',
    required: ['video_url', 'preset_id'],
    inputs: {
      preset_id: { name: 'preset_id', title: 'Style preset', type: 'string', description: 'Style UUID from the Restyle presets list.' },
      resolution: resolution(['720p', '480p', '1080p']),
    },
    // image_urls: optional 0–5 character references.
    hf: { path: 'higgsfield/genjutsu/restyle/v1.0', fields: ['prompt', 'preset_id', 'video_url', 'image_urls', 'resolution'], images: 'image_urls', doc: `${DOCS}/genjutsu/restyle` },
  }),
  hfModel({
    id: 'hf-seedance-2.5-video-edit',
    name: 'Seedance 2.5 Video Edit',
    endpoint: 'hf-seedance-2.5-video-edit',
    family: 'seedance-2.5',
    videoField: 'video_url',
    hasPrompt: true,
    description: 'Edit an existing video with a prompt and optional image references (output length follows the source).',
    inputs: { resolution: resolution(['720p', '480p', '1080p']) },
    hf: {
      path: 'bytedance/seedance-2.5/video-edit',
      fields: ['prompt', 'video_url', 'audio_urls', 'image_urls', 'resolution', 'video_urls', 'bitrate_mode', 'generate_audio'],
      images: 'image_urls',
      defaults: { generate_audio: true },
      doc: `${DOCS}/seedance-2-5/video-edit`,
    },
  }),
  hfModel({
    id: 'hf-seedance-2.5-video-extend',
    name: 'Seedance 2.5 Video Extend',
    endpoint: 'hf-seedance-2.5-video-extend',
    family: 'seedance-2.5',
    videoField: 'video_url',
    hasPrompt: true,
    description: 'Continue an existing video by 4–30 seconds.',
    inputs: { duration: duration([5, 4, 8, 10, 15, 20, 30], 5), resolution: resolution(['720p', '480p', '1080p']) },
    hf: {
      path: 'bytedance/seedance-2.5/video-extend',
      fields: ['prompt', 'duration', 'video_url', 'audio_urls', 'image_urls', 'resolution', 'video_urls', 'bitrate_mode', 'generate_audio'],
      images: 'image_urls',
      duration: 'int',
      defaults: { generate_audio: true },
      doc: `${DOCS}/seedance-2-5/video-extend`,
    },
  }),
];

// ==========================================
// Recast (source video + character/object image)
// ==========================================
export const higgsfieldRecastModels = [
  hfModel({
    id: 'hf-genjutsu-motion-transfer',
    name: 'Genjutsu Motion Transfer',
    endpoint: 'hf-genjutsu-motion-transfer',
    family: 'genjutsu',
    videoField: 'video_url',
    imageField: 'image_url',
    hasPrompt: true,
    description: 'Move a character image with the motion of a ≥4 s source video (trimmed to 30 s). 1–8 character images.',
    inputs: { resolution: resolution(GENJUTSU_RES) },
    hf: { path: 'higgsfield/genjutsu/motion-transfer/v1.0', fields: ['prompt', 'video_url', 'image_urls', 'resolution'], images: 'image_urls', doc: `${DOCS}/genjutsu/motion-transfer` },
  }),
  hfModel({
    id: 'hf-genjutsu-object-swap',
    name: 'Genjutsu Object Swap',
    endpoint: 'hf-genjutsu-object-swap',
    family: 'genjutsu',
    videoField: 'video_url',
    imageField: 'image_url',
    hasPrompt: true,
    description: 'Replace an object in a ≥4 s video (≥409,600 px per frame, trimmed to 30 s) with the one in your image.',
    inputs: { resolution: resolution(GENJUTSU_RES) },
    hf: { path: 'higgsfield/genjutsu/object-swap/v1.0', fields: ['prompt', 'video_url', 'image_urls', 'resolution'], images: 'image_urls', doc: `${DOCS}/genjutsu/object-swap` },
  }),
];

// ==========================================
// Soul ID character training
// ==========================================
// Not a /requests job: POST /v1/custom-references, poll /v1/custom-references/{id}.
// The gateway reports the trained character's id as `custom_reference_id` on
// completion; pass it to the Soul model whose family matches model_version.
export const higgsfieldCharacterModels = [
  hfModel({
    id: 'hf-soul-id',
    name: 'Soul ID (train character)',
    endpoint: 'hf-soul-id',
    family: 'soul',
    description: 'Train a reusable Soul ID character from 1–100 photos of one person.',
    imageField: 'images_list',
    maxImages: 100,
    hasPrompt: false,
    required: ['name', 'images_list'],
    inputs: {
      name: { name: 'name', title: 'Character name', type: 'string', default: 'My character' },
      model_version: choice('model_version', 'Soul family', ['v2', 'cinema', 'v1'], 'v2'),
      images_list: imagesList(100),
    },
    hf: {
      path: 'v1/custom-references',
      lifecycle: 'custom-reference',
      fields: ['name', 'model_version', 'input_images'],
      doc: `${DOCS}/soul-id/create-character`,
    },
  }),
];

export const higgsfieldModels = [
  ...higgsfieldT2iModels,
  ...higgsfieldI2iModels,
  ...higgsfieldT2vModels,
  ...higgsfieldV2vModels,
  ...higgsfieldRecastModels,
  ...higgsfieldCharacterModels,
];

export const higgsfieldGatewayModels = Object.fromEntries(higgsfieldModels.map((m) => [m.endpoint, m]));

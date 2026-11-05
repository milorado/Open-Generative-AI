// fal.ai price table for every model in gatewayModels (models.js), plus a
// cost estimator so the app can preview and cap spending.
//
// Prices were read from each model's fal page (https://fal.ai/models/<fal.id>,
// including its markdown twin <page>/llms.txt, which carries the same
// "Pricing" section) on 2026-10-22. `notes` quotes the page's pricing text.
// Anything we had to assume rather than read is labelled "ASSUMPTION" in notes.
//
// Entry shape: { unit, usd, notes, source, checked, ...modifiers }
//   unit   'image' | 'megapixel' | 'second' | 'video' | 'request' | '1k_chars' | 'minute'
//   usd    price per unit (null when the page states no usable price)
// Modifiers used below:
//   byResolution  { [resolution]: usd per unit }     (keys lowercase: '720p', '1k', '4k')
//   byQuality     { [quality]: usd per unit }
//   byAudio       { on, off }                         per-second price with/without generated audio
//   mpByResolution{ [resolution]: output megapixels }  for megapixel-billed resolution tiers
//   firstMpUsd    price of the first output megapixel (later ones cost `usd`)
//   inputMp       true when input images are billed per megapixel too (resized to 1 MP each)
//   perExtraInputImage  usd per input image after the first
//   perInputImageOver   { count, usd }: usd per input image beyond `count`
//   aspectMultiplier    { [aspect]: factor } our own padding for wider frames
//   length        how the billed duration is found:
//                   'param'  studio param (duration / duration_seconds / music_length_ms), else default
//                   'media'  length of the uploaded audio/video (opts.mediaSeconds), else maxSeconds
//                   'script' spoken script length (heygen), or the uploaded audio
//                   'fixed'  fixedSeconds
//   defaultSeconds / maxSeconds / fixedSeconds / blockSeconds / roundUpMinutes

import { gatewayModels } from './models.js';

const CHECKED = '2026-10-22';
const page = (falId) => `https://fal.ai/models/${falId}`;

// Pricing text shared by sibling endpoints.
const NOTES = {
  nanoPro: 'Your request will cost $0.15 per image. For $1.00, you can generate 6 standard images. 4K outputs will be charged at double the standard rate. If web search is used, an additional $0.015 will be charged. Note: Pricing may change in the future.',
  nano21: 'Text/thinking tokens (per 1M): $1.764 input, $8.823 output. Image tokens (per 1M): $1.764 input, $35.294 output. Changing the resolution parameter significantly affects cost. Representative cost table on the page (one output image, ~100-token prompt, medium thinking): 1K $0.040 (text-to-image) / $0.044 (edit with two 1K input images); 2K $0.059 / $0.063; 4K $0.134 / $0.138. "Every 1,000 prompt or system prompt tokens adds about $0.002."',
  flux3: 'Image pricing varies by resolution. A 1K (1 MP) image costs $0.048. Page also says "One flat price per image, set by resolution" and "Choose a resolution tier from 512sq up to 4k (16MP)". Billing unit on the page: megapixels at $0.048. No 2K price is given; ASSUMPTION: 2k = 4 MP (the 1k=1MP / 4k=16MP tiers scale with the square of the "k").',
  seedream: 'Tentative pricing is $0.0675 per output image for an area up to and including 1536 × 1536 pixels, or $0.135 per output image for an area above 1536 × 1536 and up to 2048 × 2048 pixels. For example, 2 images at 1536 × 1536 would cost $0.135. Final pricing is not yet confirmed.',
  seedance25: 'For 480p, your request will cost roughly $0.2205 per second of generated video, for 720p, you will be charged roughly $0.4730 per second of generated video, and for 1080p, roughly $1.164 per second of generated video. Your request will cost $0.0214 per 1,000 tokens for 480p and 720p video and roughly $0.0234 per 1,000 tokens for 1080p. The number of tokens is roughly given by (height of output video * width of output video * (input video duration + output video duration) * 24) / 1024. (Rechecked 2026-10-22 evening: fal lowered these from $0.2646/$0.5676/$1.396278.) ASSUMPTION: aspectMultiplier 21:9 = 1.32 is our padding (21:9 at the same height has ~31% more pixels than 16:9); the page gives no per-aspect sizes.',
  seedance20fast: 'For every second of 720p video you generated, you will be charged $0.2419/second. Your request will cost $0.0112 per 1,000 tokens. The number of tokens is given by (height of output video * width of output video * duration * 24) / 1024. No 480p per-second figure is given, so 480p is estimated at the 720p rate (upper bound). ASSUMPTION: aspectMultiplier 21:9 = 1.32 is our padding.',
  kling4: 'Video costs $0.157 per second at 720p and $0.235 per second at 1080p. (Page also says "API access is coming soon.")',
  kling3pro: 'For every second of video you generated, you will be charged $0.112 (audio off) or $0.168 (audio on), if voice control is used while generating audio you will be charged $0.196. For example, a 5s video with audio on and voice control will cost $0.98',
  wan3: 'For every second of video you generate, you will be charged $0.05 480p, $0.10 720p, or $0.20 1080p. For example, a 5s video at 720p will cost $0.50. Pricing is subject to change.',
  ltx25fast: 'Billing is calculated per second of video generated: $0.09 at 720p, $0.13 at 1080p, $0.19 at 1440p, and $0.30 at 4K. Native audio is included at every resolution. For example, a 10-second video at 1080p costs $1.30.',
  aceStep: 'Your request will cost $0.0002 per second of generated audio. For $1 you can generate 5,000 seconds (approximately 83.33 minutes) of music from lyrics.',
  kokoro: 'Your request will cost $0.02 per 1000 character.',
  tripoP2: 'P2 costs $1.00 without textures, $1.10 with fast or standard textures, $1.20 with detailed textures, or $1.30 with extreme textures. PBR enables textures and uses the selected texture rate. Quad topology adds no extra charge. (Checked 2026-10-24.)',
  tripoH31Text: 'Your request will cost $0.10 (without textures), $0.20 (with standard textures), or $0.30 (with HD textures), plus an additional $0.20 for detailed geometry and $0.05 for quad mesh if selected. (Checked 2026-10-24.)',
  tripoH31Image: 'Your request will cost $0.20 (without textures), $0.30 (with standard textures), or $0.40 (with HD textures), plus an additional $0.20 for detailed geometry and $0.05 for quad mesh if selected. (Checked 2026-10-24.)',
};

// MiniMax H3 reference-to-video (Body Swap's H3 swap and Re-shoot).
const H3_REFERENCE_PRICE = {
  unit: 'second', usd: 0.06, byResolution: { '480p': 0.05, '768p': 0.06, '2k': 0.13, '4k': 0.16 }, defaultResolution: '768p',
  length: 'param', defaultSeconds: 5, maxSeconds: 15,
  notes: 'Video costs $0.05 per second at 480p, $0.06 per second at 768p, $0.13 per second at 2K and $0.16 per second at 4K; the first 5 reference images are free and each additional image costs $0.08. (Checked 2026-10-24. Billed on the output duration, 5–15 s, which we set from the source length; maxSeconds is the 15 s reference-video limit. We send at most one image.)',
  checked: '2026-10-24',
};

const P = {
  // ── Text-to-image ────────────────────────────────────────────────────────
  'nano-banana-pro': { unit: 'image', usd: 0.15, byResolution: { '1k': 0.15, '2k': 0.15, '4k': 0.30 }, notes: NOTES.nanoPro },
  'nano-banana-2.1': {
    unit: 'image', usd: 0.134, byResolution: { '1k': 0.040, '2k': 0.059, '4k': 0.134 },
    notes: `${NOTES.nano21} Billed on tokens; usd/byResolution are the page's representative text-to-image costs, not a fixed price.`,
  },
  'flux-3': { unit: 'megapixel', usd: 0.048, mpByResolution: { '512sq': 1, '768sq': 1, '1k': 1, '2k': 4, '4k': 16 }, notes: NOTES.flux3 },
  'flux-2-pro': {
    unit: 'megapixel', usd: 0.015, firstMpUsd: 0.03,
    notes: 'Pricing starts at $0.03 for the first output megapixel, plus $0.015 per additional input or output megapixel, with megapixels rounded up. For this pricing schedule, 1 megapixel is 1024 × 1024 pixels. For example, a 1024 × 1024 output costs $0.03, and a 1920 × 1080 output costs $0.045 without image inputs.',
  },
  'flux-schnell': { unit: 'megapixel', usd: 0.003, notes: 'Your request will cost $0.003 per megapixel. Images are billed by rounding up to the nearest megapixel.' },
  'seedream-5-pro': { unit: 'image', usd: 0.0675, notes: NOTES.seedream },
  'gpt-image-2': {
    unit: 'image', usd: 0.211, byQuality: { high: 0.211, medium: 0.053, low: 0.006 },
    notes: 'Text tokens (per 1M): $5.00 input, $1.25 cached, $10.00 output. Image tokens (per 1M): $8.00 input, $2.00 cached, $30.00 output. Changing the quality parameter significantly affects cost; by default we use high. Total cost is rounded up to the closest hundredth of a cent ($0.0001.) Page table (per image, low/medium/high): 1024x768 $0.005/$0.037/$0.145; 1024x1024 $0.006/$0.053/$0.211; 1024x1536 $0.005/$0.042/$0.165; 1920x1080 $0.005/$0.040/$0.158; 2560x1440 $0.007/$0.056/$0.222; 3840x2160 $0.012/$0.101/$0.401. byQuality uses the 1024x1024 row (the dearest row at our ~1 MP sizes); prompt tokens are extra but tiny.',
  },
  'flux-2-klein': {
    unit: 'megapixel', usd: 0.006,
    notes: 'Your request will cost $0.006 per megapixel. (The text-to-image endpoint is $0.006/MP; the $0.011/MP in models.js applies to the edit endpoint.)',
  },

  // ── Image-to-image ───────────────────────────────────────────────────────
  'nano-banana-pro-edit': { unit: 'image', usd: 0.15, byResolution: { '1k': 0.15, '2k': 0.15, '4k': 0.30 }, notes: NOTES.nanoPro },
  'nano-banana-2.1-edit': {
    unit: 'image', usd: 0.138, byResolution: { '1k': 0.044, '2k': 0.063, '4k': 0.138 }, perInputImageOver: { count: 2, usd: 0.002 },
    notes: `${NOTES.nano21} Billed on tokens; byResolution is the page's representative edit cost (two 1K inputs). ASSUMPTION: each input beyond two adds ~$0.002 (the page's edit-vs-text-to-image difference split over its two inputs).`,
  },
  'flux-3-edit': {
    unit: 'megapixel', usd: 0.048, mpByResolution: { '512sq': 1, '768sq': 1, '1k': 1, '2k': 4, '4k': 16 },
    notes: `${NOTES.flux3} Edit page: "One flat price per image, whatever the number of references."`,
  },
  'seedream-5-pro-edit': {
    unit: 'image', usd: 0.0675, perExtraInputImage: 0.0045,
    notes: 'You will be charged for both input and output images. The first input image is not charged, and every additional input image will cost $0.0045. Tentative pricing is $0.0675+ $(0.0045 x number of additional input images) per output image for images of total area less than or equal to 1536x1536 pixels. For output images with area in between 1536x1536 and 2048x2048 pixels, the price is $0.135 + $(0.0045 x number of additional input images) per image.',
  },
  'flux-kontext-pro': { unit: 'image', usd: 0.04, notes: 'Your request will cost $0.04 per image.' },
  'flux-2-klein-edit': {
    unit: 'megapixel', usd: 0.011, inputMp: true,
    notes: 'Requests cost $0.011 per megapixel of input and output. Input images will be resized to 1MP. For example, a 1024×1024 generation with a 512×512 input image will cost $0.022 (1 MP input + 1 MP output, each costing $0.011).',
  },

  // ── Text-to-video ────────────────────────────────────────────────────────
  'seedance-2.5': { unit: 'second', usd: 0.473, byResolution: { '480p': 0.2205, '720p': 0.473, '1080p': 1.164 }, aspectMultiplier: { '21:9': 1.32 }, length: 'param', notes: NOTES.seedance25 },
  'seedance-2.0-fast': { unit: 'second', usd: 0.2419, byResolution: { '720p': 0.2419 }, aspectMultiplier: { '21:9': 1.32 }, length: 'param', notes: NOTES.seedance20fast },
  'kling-v4': { unit: 'second', usd: 0.235, byResolution: { '720p': 0.157, '1080p': 0.235 }, length: 'param', defaultSeconds: 5, notes: NOTES.kling4 },
  'kling-v3-pro': { unit: 'second', usd: 0.168, byAudio: { on: 0.168, off: 0.112 }, length: 'param', notes: NOTES.kling3pro },
  'wan-3.0': { unit: 'second', usd: 0.20, byResolution: { '480p': 0.05, '720p': 0.10, '1080p': 0.20 }, length: 'param', notes: NOTES.wan3 },
  'ltx-2.5-fast': { unit: 'second', usd: 0.30, byResolution: { '720p': 0.09, '1080p': 0.13, '1440p': 0.19, '2160p': 0.30, '4k': 0.30 }, length: 'param', notes: NOTES.ltx25fast },
  'hunyuan-video-1.5': {
    unit: 'second', usd: 0.075, length: 'fixed', fixedSeconds: 6,
    notes: 'Video costs $0.075 per second. More resolutions are coming soon. (fal default num_frames is 121 ≈ 5.04 s at 24 fps; we bill 6 s, rounded up.)',
  },

  // ── Image-to-video ───────────────────────────────────────────────────────
  'seedance-2.5-i2v': { unit: 'second', usd: 0.473, byResolution: { '480p': 0.2205, '720p': 0.473, '1080p': 1.164 }, aspectMultiplier: { '21:9': 1.32 }, length: 'param', notes: NOTES.seedance25 },
  'seedance-2.0-fast-i2v': { unit: 'second', usd: 0.2419, byResolution: { '720p': 0.2419 }, aspectMultiplier: { '21:9': 1.32 }, length: 'param', notes: NOTES.seedance20fast },
  'kling-v4-i2v': { unit: 'second', usd: 0.235, byResolution: { '720p': 0.157, '1080p': 0.235 }, length: 'param', defaultSeconds: 5, notes: NOTES.kling4 },
  'kling-v3-pro-i2v': { unit: 'second', usd: 0.168, byAudio: { on: 0.168, off: 0.112 }, length: 'param', notes: NOTES.kling3pro },
  'wan-3.0-i2v': { unit: 'second', usd: 0.20, byResolution: { '480p': 0.05, '720p': 0.10, '1080p': 0.20 }, length: 'param', notes: NOTES.wan3 },
  'ltx-2.5-fast-i2v': { unit: 'second', usd: 0.30, byResolution: { '720p': 0.09, '1080p': 0.13, '1440p': 0.19, '2160p': 0.30, '4k': 0.30 }, length: 'param', notes: NOTES.ltx25fast },
  'hunyuan-video-1.5-i2v': {
    unit: 'second', usd: 0.075, length: 'fixed', fixedSeconds: 6,
    notes: 'Your request will cost $0.075 per second. (fal default num_frames is 121 ≈ 5.04 s at 24 fps; we bill 6 s, rounded up.)',
  },

  // ── Reference-to-video ───────────────────────────────────────────────────
  'seedance-2.5-reference': {
    unit: 'second', usd: 0.473, byResolution: { '480p': 0.2205, '720p': 0.473, '1080p': 1.164 }, aspectMultiplier: { '21:9': 1.32 },
    videoInputMultiplier: 0.6, length: 'param', autoSeconds: 30, draftResolution: '480p',
    notes: 'For 480p, your request will cost roughly $0.2205 per second of generated video, for 720p, you will be charged roughly $0.4730 per second of generated video, and for 1080p, roughly $1.164 per second of generated video. Your request will cost $0.0214 per 1,000 tokens for 480p and 720p video and roughly $0.0234 per 1,000 tokens for 1080p video. The number of tokens is roughly given by (height of output video * width of output video * (input video duration + output video duration) * 24) / 1024. If video inputs are provided the price is multiplied by 0.6. With video inputs and 720p resolution, the price is roughly $0.2838 per second of generated video. With video references, you will be charged for both input and output videos. (Rechecked 2026-10-22 evening; fal lowered these.)',
  },

  // ── Video-to-video ───────────────────────────────────────────────────────
  'flux-video-upscale': {
    unit: 'second', usd: 0.474, byResolution: { '1080p': 0.12, '2k': 0.21, '4k': 0.474 }, byMode: { precise: { '1080p': 0.084, '2k': 0.15, '4k': 0.33 } },
    length: 'media', maxSeconds: 20,
    notes: 'Billing is calculated per second of output video, by resolution and mode. In precise mode, 1080p costs $0.084 per second, 2K costs $0.15 per second, and 4K costs $0.33 per second. Creative mode costs more at each tier: $0.12, $0.21, and $0.474 per second respectively. A 10-second 1080p clip runs $0.84 in precise mode or $1.20 in creative mode. You are charged for the delivered output only. (fal defaults to creativity 1 = creative mode; the output tier depends on the source size x2, so we assume 4K unless opts.outputResolution says otherwise. Input max 20 s.)',
  },
  'topaz-upscale-precision': {
    unit: 'second', usd: 0.06, length: 'media', maxSeconds: 60,
    notes: 'Your request will cost $0.10 per 10 seconds of output at 720p, $0.20 at 1080p, and $0.60 at 4K with the precision models (Proteus, Artemis, Iris, Dione, Theia, Gaia HQ/CG, and Rhea). Proteus Natural (2x only) costs $0.10 per 10 seconds at 720p, $0.20 at 1080p, and $0.50 at 4K. (Checked 2026-10-24. The output size is the input size x the scale, which the gateway does not probe, so we price the 4K tier; an unknown length is taken as 60 s.)',
    checked: '2026-10-24',
  },
  'topaz-upscale-starlight': {
    unit: 'second', usd: 0.13, length: 'media', maxSeconds: 60,
    notes: 'Pricing uses the selected model, output resolution, frame rate, and duration. At 30 fps, 10 seconds costs $1.20 up to 1080p or $2.60 at 4K with Starlight Precise 2.6, HQ, Mini, or Sharp; Starlight Fast 2 costs $0.60 up to 1080p or $1.30 at 4K. At 60 fps, the same 10-second examples cost $2.40/$5.10 for the quality models or $1.20/$2.60 for Fast 2. (Checked 2026-10-24. We send Starlight Fast 2 and price the 4K tier; the output size depends on the input, which the gateway does not probe for size.)',
    checked: '2026-10-24',
  },
  'bytedance-upscale-video': {
    unit: 'second', usd: 0.0288, byResolution: { '1080p': 0.0072, '2k': 0.0144, '4k': 0.0288 }, length: 'media', maxSeconds: 60,
    notes: '1080p costs $0.0072/s, 2K costs $0.0144/s, and 4K costs $0.0288/s, at a 30fps rate. Processing at 60fps doubles the cost for any resolution. Processing in pro mode makes the price 10 times of the normal price. (Checked 2026-10-24. We send 30 fps and the standard tier; an unknown length is taken as 60 s.)',
    checked: '2026-10-24',
  },
  'hunyuan-foley': {
    unit: 'second', usd: 0.01, blockSeconds: 10, length: 'media',
    notes: 'Your request will cost $0.1 per 10 second. (usd is per second; we round up to whole 10-second blocks. No max video length on the page, so the input length must be given.)',
  },

  // ── Lip sync / talking avatars ───────────────────────────────────────────
  'sync-lipsync-v3-image': {
    unit: 'second', usd: 0.1333, length: 'media',
    notes: 'Your request will cost $0.1333 per output second. (Output matches the input audio length; billing unit on the page: $8 per minute.)',
  },
  'sync-lipsync-v3': { unit: 'minute', usd: 8, length: 'media', notes: 'Your request will cost $8 per minute. (Prorated per second here; output length follows the shorter of video/audio with the default cut_off mode.)' },
  'ltx-2.5-audio-to-video': {
    unit: 'second', usd: 0.13, length: 'media', maxSeconds: 20,
    notes: 'Billing is calculated at $0.13 per second of input audio at 1080p. Native audio is included. For example, 10 seconds of input audio cost $1.30. (Input audio must be 2-20 seconds.)',
  },
  'heygen-avatar-iv': {
    unit: 'second', usd: 0.1, length: 'script',
    notes: 'Your request will cost $0.1 per output video second. (Output length follows the uploaded audio or the spoken script; scripts are estimated at 12 characters per second, rounded up.)',
  },
  'heygen-translate': {
    unit: 'second', usd: 0.1, length: 'media', maxSeconds: 480,
    notes: 'Your request will cost $0.1 per output video second. (Page billing data lists $0.05/second, but the stated $0.1 is used. Input max 8 minutes; enable_dynamic_duration can make the output longer than the input.)',
  },

  // ── Recast ───────────────────────────────────────────────────────────────
  'kling-v3-pro-motion-control': {
    unit: 'second', usd: 0.168, length: 'media', maxSeconds: 10, maxSecondsVideoOrientation: 30,
    notes: 'Your request will cost $0.168 per second. (Reference video max 10 s with character_orientation "image" (our default), 30 s with "video".)',
  },
  'kling-v3-standard-motion-control': {
    unit: 'second', usd: 0.126, length: 'media', maxSeconds: 10, maxSecondsVideoOrientation: 30,
    notes: 'Your request will cost $0.126 per second. (Reference video max 10 s with character_orientation "image" (our default), 30 s with "video".)',
  },
  'minimax-h3-swap': H3_REFERENCE_PRICE,
  'minimax-h3-reshoot': H3_REFERENCE_PRICE,
  'minimax-h3-reshoot-i2v': H3_REFERENCE_PRICE,
  'wan-2.2-animate-replace': {
    unit: 'second', usd: 0.04, byResolution: { '480p': 0.04, '580p': 0.06, '720p': 0.08 }, defaultResolution: '480p', framesPerBilledSecond: 16, defaultFps: 60,
    length: 'media',
    notes: 'Request is billed based on the number of frames, at a rate of 16 frames per "video second": 720p: $0.08 per video second; 580p: $0.06 per video second; 480p: $0.04 per video second. Total frames = video duration × fps; Video seconds (billed) = total frames ÷ 16; Cost = video seconds × price per second. Example: 5-second video at 60 fps, 720p = 18.75 billed seconds = $1.50. (fal default resolution is 480p; when the source fps is unknown we assume 60 fps, as in the page example.)',
  },

  // ── Audio ────────────────────────────────────────────────────────────────
  'elevenlabs-tts-v4': { unit: '1k_chars', usd: 0.08, textField: 'text', notes: 'Your request will cost $0.08 per 1000 character.' },
  'elevenlabs-music': {
    unit: 'minute', usd: 0.6, roundUpMinutes: true, length: 'param', defaultSeconds: 30, maxSeconds: 300,
    notes: 'Your request will cost $0.6 per output audio minute. The audio will be rounded up to the closest minute. For instance, a generation with 30 seconds output will be billed as 1 minute.',
  },
  'elevenlabs-sfx': {
    unit: 'second', usd: 0.002, length: 'param', maxSeconds: 22,
    notes: 'Your request will cost $0.002 per second. (duration_seconds 0.5-22; when omitted fal picks the length, so we assume 22 s.)',
  },
  'kokoro-en': { unit: '1k_chars', usd: 0.02, textField: 'prompt', notes: NOTES.kokoro },
  'kokoro-fr': { unit: '1k_chars', usd: 0.02, textField: 'prompt', notes: NOTES.kokoro },
  'ace-step-music': { unit: 'second', usd: 0.0002, length: 'param', notes: NOTES.aceStep },
  'ace-step-prompt-music': { unit: 'second', usd: 0.0002, length: 'param', notes: NOTES.aceStep },
  'ace-step-inpaint': {
    unit: 'second', usd: 0.0002, length: 'media', maxSeconds: 240,
    notes: `${NOTES.aceStep} (The whole track is returned; when its length is unknown we assume 240 s, the ACE-Step maximum in our catalog.)`,
  },
  'ace-step-extend': {
    unit: 'second', usd: 0.0002, length: 'media', maxSeconds: 240, addsParams: ['extend_before_duration', 'extend_after_duration'],
    notes: `${NOTES.aceStep} (Output = original track + added time; unknown track length is taken as 240 s.)`,
  },

  // ── 3D (Tripo models on fal; lib/tripo charges the same credits direct) ──────
  // Textured = texture or PBR on (PBR forces texture). Same for text and image on P2.
  'tripo-p2-text': { unit: 'model3d', usd: 1.30, bare: 1.00, textured: 1.10, textureAdd: { fast: 0, standard: 0, detailed: 0.10, extreme: 0.20 }, quad: 0, notes: NOTES.tripoP2, checked: '2026-10-24' },
  'tripo-p2-image': { unit: 'model3d', usd: 1.30, bare: 1.00, textured: 1.10, textureAdd: { fast: 0, standard: 0, detailed: 0.10, extreme: 0.20 }, quad: 0, notes: NOTES.tripoP2, checked: '2026-10-24' },
  'tripo-h31-text': { unit: 'model3d', usd: 0.55, bare: 0.10, textured: 0.20, textureAdd: { standard: 0, detailed: 0.10 }, detailedGeometry: 0.20, quad: 0.05, notes: NOTES.tripoH31Text, checked: '2026-10-24' },
  'tripo-rig': {
    unit: 'request', usd: 0.80,
    notes: 'Meshy rigging on fal: $0.80 per generation (fal billing data, read 2026-10-24; the page shows no price sentence). Used only when Tripo is not configured or refuses; Tripo rigs for $0.25.',
    checked: '2026-10-24',
  },
  'tripo-h31-image': { unit: 'model3d', usd: 0.65, bare: 0.20, textured: 0.30, textureAdd: { standard: 0, detailed: 0.10 }, detailedGeometry: 0.20, quad: 0.05, notes: NOTES.tripoH31Image, checked: '2026-10-24' },

  // ── Camera Stage ───────────────────────────────────────────────────────────
  'z-image-depth': {
    unit: 'megapixel', usd: 0.0065,
    notes: 'Your request will cost $0.0065 per megapixel. Prompt expansion adds $0.0025 (we never turn it on). (fal billing data, read 2026-10-26.)',
    checked: '2026-10-26',
  },

  // ── Utility (server-side, no studio picker) ────────────────────────────────
  'elevenlabs-scribe-v2': {
    unit: 'minute', usd: 0.008, length: 'media',
    notes: 'Your request will cost $0.008 per minute of input audio. If keyterm is used, your request will cost 30% more. (We never send keyterms. ASSUMPTION: billed prorated per second of input audio; the page does not say it rounds up.)',
  },
};

export const UNITS = ['image', 'megapixel', 'second', 'video', 'request', '1k_chars', 'minute', 'model3d', 'per_item'];

export const PRICES = Object.fromEntries(
  Object.entries(P).map(([endpoint, entry]) => {
    const falId = gatewayModels[endpoint]?.fal?.id;
    return [endpoint, { ...entry, source: falId ? page(falId) : null, checked: entry.checked || CHECKED }];
  }),
);

// ── Estimation ─────────────────────────────────────────────────────────────

// fal image_size presets the gateway sends (lib/falGateway.js), in pixels.
const IMAGE_SIZE_PX = {
  square_hd: [1024, 1024],
  square: [512, 512],
  landscape_4_3: [1024, 768],
  portrait_4_3: [768, 1024],
  landscape_16_9: [1024, 576],
  portrait_16_9: [576, 1024],
};
const ASPECT_TO_SIZE = { '1:1': 'square_hd', '4:3': 'landscape_4_3', '3:4': 'portrait_4_3', '16:9': 'landscape_16_9', '9:16': 'portrait_16_9' };
const MP = 1024 * 1024; // fal: "1 megapixel is 1024 × 1024 pixels"

const round = (usd) => Math.ceil(usd * 10000 - 1e-9) / 10000 || 0; // up to $0.0001 (|| 0: no -0)
const num = (v) => (v === undefined || v === null || v === '' ? NaN : Number(v));
const lower = (v) => (typeof v === 'string' ? v.toLowerCase() : v);

function inputDefault(model, name) {
  return model?.inputs?.[name]?.default;
}

// Output megapixels for size-preset models (all presets we send are <= 1 MP).
function outputMegapixels(model, params) {
  const size = params.image_size && IMAGE_SIZE_PX[params.image_size]
    ? params.image_size
    : ASPECT_TO_SIZE[params.aspect_ratio] || ASPECT_TO_SIZE[inputDefault(model, 'aspect_ratio')] || 'landscape_4_3';
  const [w, h] = IMAGE_SIZE_PX[size];
  return { mp: Math.ceil((w * h) / MP - 1e-9), size };
}

function pickRate(table, key, fallback, notes, label) {
  if (!table) return fallback;
  if (key !== undefined && table[key] !== undefined) return table[key];
  const max = Math.max(...Object.values(table));
  notes.push(`${label} ${key ?? '(none)'} not priced on fal's page; used highest listed rate $${max}`);
  return max;
}

function countImages(params, opts) {
  if (Number.isFinite(opts.inputImages)) return opts.inputImages;
  if (Array.isArray(opts.inputImages)) return opts.inputImages.length;
  if (Array.isArray(params.images_list)) return params.images_list.length;
  if (Array.isArray(params.image_urls)) return params.image_urls.length;
  return params.image_url ? 1 : 0;
}

// Seconds of output media the model will bill for, or { unknown: reason }.
function billedSeconds(price, model, params, opts, notes) {
  const media = num(opts.mediaSeconds ?? params.media_seconds ?? params.audio_duration ?? params.video_duration);
  switch (price.length) {
    case 'fixed':
      notes.push(`${price.fixedSeconds}s fixed length`);
      return price.fixedSeconds;
    case 'param': {
      if (price.autoSeconds && lower(String(params.duration ?? '')) === 'auto') {
        notes.push(`duration auto → assumed ${price.autoSeconds}s (the most the model may pick)`);
        return price.autoSeconds;
      }
      let s = num(params.duration ?? params.duration_seconds);
      if (!Number.isFinite(s) && Number.isFinite(num(params.music_length_ms))) s = num(params.music_length_ms) / 1000;
      if (Number.isFinite(s)) return s;
      const def = inputDefault(model, 'duration') ?? inputDefault(model, 'duration_seconds');
      const defMs = inputDefault(model, 'music_length_ms');
      if (Number.isFinite(num(def))) { notes.push(`default ${def}s`); return num(def); }
      if (Number.isFinite(num(defMs))) { notes.push(`default ${defMs / 1000}s`); return num(defMs) / 1000; }
      if (price.defaultSeconds) { notes.push(`fal default ${price.defaultSeconds}s`); return price.defaultSeconds; }
      if (price.maxSeconds) { notes.push(`length not set; assumed max ${price.maxSeconds}s`); return price.maxSeconds; }
      return { unknown: 'no duration and no documented default' };
    }
    case 'script': {
      if (Number.isFinite(media)) return media;
      const text = params.prompt || params.text || '';
      if (!text) return { unknown: 'needs a script (prompt) or opts.mediaSeconds for the uploaded audio' };
      const s = Math.ceil(text.length / 12);
      notes.push(`script ${text.length} chars ≈ ${s}s at 12 chars/s (rounded up)`);
      return s;
    }
    case 'media': {
      let max = price.maxSeconds;
      if (price.maxSecondsVideoOrientation && (params.character_orientation === 'video')) max = price.maxSecondsVideoOrientation;
      let s;
      if (Number.isFinite(media)) s = max ? Math.min(media, max) : media;
      else if (max) { notes.push(`media length unknown; assumed max ${max}s`); s = max; }
      else return { unknown: 'needs opts.mediaSeconds (length of the uploaded audio/video)' };
      for (const p of price.addsParams || []) {
        const add = num(params[p] ?? inputDefault(model, p));
        if (Number.isFinite(add) && add > 0) { s += add; notes.push(`+${add}s ${p}`); }
      }
      return s;
    }
    default:
      return { unknown: 'no length rule' };
  }
}

/**
 * Estimate the fal cost of one request.
 * @param {string} endpoint  our endpoint id (gatewayModels key)
 * @param {object} params    studio params as posted to the gateway
 * @param {object} opts      { inputImages: number|array, mediaSeconds, inputVideoSeconds, outputResolution, fps }
 * @returns {{ usd: number|null, basis: string, reason?: string }}
 */
export function estimateCost(endpoint, params = {}, opts = {}) {
  // opts.priceTable prices the same request on another backend (REPLICATE_PRICES).
  const table = opts?.priceTable || PRICES;
  const price = Object.hasOwn(table, endpoint) ? table[endpoint] : null;
  if (!price || price.usd === null || price.usd === undefined) return { usd: null, basis: 'unknown' };
  const model = gatewayModels[endpoint];
  params = params || {};
  opts = opts || {};
  const notes = [];
  // A draft renders at the model's draft resolution whatever resolution says.
  const draft = price.draftResolution && (params.draft === true || params.draft === 'true');
  const resolution = draft ? price.draftResolution : lower(params.resolution ?? inputDefault(model, 'resolution') ?? price.defaultResolution);
  if (draft) notes.push(`draft → ${price.draftResolution}`);
  let usd;
  let basis;

  switch (price.unit) {
    case 'image': {
      let rate = price.usd;
      if (price.byResolution) rate = pickRate(price.byResolution, resolution, price.usd, notes, 'resolution');
      if (price.byQuality) {
        const q = lower(params.quality ?? inputDefault(model, 'quality'));
        rate = pickRate(price.byQuality, q, price.usd, notes, 'quality');
        notes.push(`quality ${q}`);
      }
      const n = countImages(params, opts);
      let extra = 0;
      if (price.perExtraInputImage && n > 1) extra += (n - 1) * price.perExtraInputImage;
      if (price.perInputImageOver && n > price.perInputImageOver.count) extra += (n - price.perInputImageOver.count) * price.perInputImageOver.usd;
      usd = rate + extra;
      basis = `1 image${resolution && price.byResolution ? ` @ ${resolution}` : ''} × $${rate}`;
      if (extra) basis += ` + ${n} input images ($${round(extra)})`;
      break;
    }
    case 'megapixel': {
      let outMp;
      if (price.mpByResolution) {
        const res = resolution || '1k';
        outMp = price.mpByResolution[res] ?? Math.max(...Object.values(price.mpByResolution));
        notes.push(`${res} = ${outMp} MP`);
      } else {
        const { mp, size } = outputMegapixels(model, params);
        outMp = mp;
        notes.push(`${size} → ${mp} MP (rounded up)`);
      }
      const inputs = price.inputMp ? countImages(params, opts) : 0;
      if (price.firstMpUsd) usd = price.firstMpUsd + (outMp - 1) * price.usd;
      else usd = outMp * price.usd;
      usd += inputs * price.usd;
      basis = `${outMp} output MP${inputs ? ` + ${inputs} input MP (each input resized to 1 MP)` : ''} × $${price.usd}/MP${price.firstMpUsd ? ` (first MP $${price.firstMpUsd})` : ''}`;
      break;
    }
    case 'second':
    case 'minute': {
      const seconds = billedSeconds(price, model, params, opts, notes);
      if (typeof seconds === 'object') return { usd: null, basis: 'unknown', reason: seconds.unknown };
      let rate = price.usd;
      if (price.byMode) {
        const tier = lower(opts.outputResolution) || '4k';
        if (!opts.outputResolution) notes.push('output tier unknown; assumed 4K creative (dearest)');
        const table = params.creativity === 0 || params.creativity === '0' ? price.byMode.precise : price.byResolution;
        rate = pickRate(table, tier, price.usd, notes, 'tier');
      } else if (price.byResolution) {
        rate = pickRate(price.byResolution, resolution, price.usd, notes, 'resolution');
      }
      if (price.byAudio) {
        const audioOn = (params.generate_audio ?? model?.fal?.defaults?.generate_audio ?? true) !== false;
        rate = audioOn ? price.byAudio.on : price.byAudio.off;
        notes.push(`audio ${audioOn ? 'on' : 'off'}`);
      }
      const aspect = params.aspect_ratio;
      if (price.aspectMultiplier && price.aspectMultiplier[aspect]) {
        rate *= price.aspectMultiplier[aspect];
        notes.push(`×${price.aspectMultiplier[aspect]} padding for ${aspect} (our assumption)`);
      }
      let billed = seconds;
      if (price.framesPerBilledSecond) {
        const fps = num(opts.fps);
        const useFps = Number.isFinite(fps) ? fps : price.defaultFps;
        if (!Number.isFinite(fps)) notes.push(`source fps unknown; assumed ${useFps}`);
        billed = (seconds * useFps) / price.framesPerBilledSecond;
        notes.push(`${seconds}s × ${useFps}fps ÷ ${price.framesPerBilledSecond} = ${round(billed)} billed s`);
      }
      if (price.videoInputMultiplier) {
        const hasVideo = (Array.isArray(params.videos_list) && params.videos_list.length) || (Array.isArray(params.video_files) && params.video_files.length) || num(opts.inputVideoSeconds) > 0;
        if (hasVideo) {
          const inSec = num(opts.inputVideoSeconds);
          if (!Number.isFinite(inSec)) return { usd: null, basis: 'unknown', reason: 'video inputs given; needs opts.inputVideoSeconds (input video seconds are billed too)' };
          billed = (seconds + inSec) * price.videoInputMultiplier;
          notes.push(`(${seconds}s out + ${inSec}s input video) × ${price.videoInputMultiplier}`);
        }
      }
      if (price.blockSeconds) {
        billed = Math.ceil(billed / price.blockSeconds - 1e-9) * price.blockSeconds;
        notes.push(`rounded up to ${price.blockSeconds}s blocks`);
      }
      if (price.unit === 'minute') {
        let minutes = billed / 60;
        if (price.roundUpMinutes) { minutes = Math.max(1, Math.ceil(minutes - 1e-9)); notes.push('rounded up to whole minutes'); }
        usd = minutes * rate;
        basis = `${round(minutes)} min × $${rate}/min`;
      } else {
        usd = billed * rate;
        basis = `${round(billed)}s × $${round(rate)}/s${resolution && price.byResolution && !price.byMode ? ` @ ${resolution}` : ''}`;
      }
      break;
    }
    case '1k_chars': {
      const text = String(params[price.textField] ?? params.text ?? params.prompt ?? '');
      if (!text) return { usd: null, basis: 'unknown', reason: `needs ${price.textField} text` };
      usd = (text.length / 1000) * price.usd;
      basis = `${text.length} chars × $${price.usd}/1k chars (prorated)`;
      break;
    }
    case 'model3d': {
      // Tripo 3D: bare or textured base, + texture quality, detailed geometry, quad.
      const textured = params.pbr !== false || params.texture !== false;
      const quality = lower(params.texture_quality ?? 'standard');
      usd = textured ? price.textured + (price.textureAdd?.[quality] ?? 0) : price.bare;
      basis = `1 model, ${textured ? `${quality} texture` : 'no texture'} $${round(usd)}`;
      if (lower(params.geometry_quality) === 'detailed' && price.detailedGeometry) { usd += price.detailedGeometry; notes.push(`detailed geometry +$${price.detailedGeometry}`); }
      if (params.quad === true && price.quad) { usd += price.quad; notes.push(`quad +$${price.quad}`); }
      break;
    }
    case 'per_item': {
      // One price per item in a list param (Tripo: per animation retargeted).
      const items = params[price.countField];
      const n = Math.max(1, Array.isArray(items) ? items.length : items ? 1 : 0);
      usd = n * price.usd;
      basis = `${n} × $${price.usd}`;
      break;
    }
    case 'video':
    case 'request':
      usd = price.usd;
      basis = `flat $${price.usd} per ${price.unit}`;
      break;
    default:
      return { usd: null, basis: 'unknown' };
  }

  if (notes.length) basis += `; ${notes.join('; ')}`;
  return { usd: round(usd), basis };
}

/**
 * Sum estimates for a batch.
 * @param {Array<{ endpoint: string, params?: object, opts?: object, count?: number }>} rows
 * @returns {{ usd: number, complete: boolean, unknown: number, items: Array }}
 *   usd sums the known estimates; complete is false when any row could not be estimated.
 */
export function estimateBatch(rows = []) {
  let total = 0;
  let unknown = 0;
  const items = rows.map((row) => {
    const count = Number.isFinite(row.count) && row.count > 0 ? row.count : 1;
    const est = estimateCost(row.endpoint, row.params, row.opts);
    if (est.usd === null) unknown += 1;
    else total += est.usd * count;
    return { endpoint: row.endpoint, count, ...est };
  });
  return { usd: round(total), complete: unknown === 0, unknown, items };
}

// ── Replicate (optional second backend, lib/replicate) ──────────────────────
// Official listings that are cheaper than fal for the same model
// (docs/backend-pricing.md). Read from each model page's billing config on
// 2026-10-23. Same shapes as PRICES; anything not overridden (length rules,
// max seconds) is fal's entry for the endpoint.
const REPLICATE_CHECKED = '2026-10-23';
const replicatePrice = (endpoint, model, override) => ({
  ...PRICES[endpoint],
  notes: undefined,
  ...override,
  source: `https://replicate.com/${model}`,
  checked: REPLICATE_CHECKED,
});
const FLUX3_REPLICATE = { unit: 'image', usd: 0.3035, byResolution: { '1k': 0.024, '2k': 0.05, '4k': 0.3035 }, mpByResolution: undefined };
const NANO_REPLICATE = { usd: 0.1134, byResolution: { '1k': 0.0336, '2k': 0.0504, '4k': 0.1134 }, perInputImageOver: undefined };

export const REPLICATE_PRICES = {
  'flux-3': replicatePrice('flux-3', 'black-forest-labs/flux-3-image', FLUX3_REPLICATE),
  'flux-3-edit': replicatePrice('flux-3-edit', 'black-forest-labs/flux-3-image', FLUX3_REPLICATE),
  'nano-banana-2.1': replicatePrice('nano-banana-2.1', 'google/nano-banana-2.1', NANO_REPLICATE),
  'nano-banana-2.1-edit': replicatePrice('nano-banana-2.1-edit', 'google/nano-banana-2.1', NANO_REPLICATE),
  'kling-v3-pro-motion-control': replicatePrice('kling-v3-pro-motion-control', 'kwaivgi/kling-v3-motion-control', { usd: 0.12 }),
  'kling-v3-standard-motion-control': replicatePrice('kling-v3-standard-motion-control', 'kwaivgi/kling-v3-motion-control', { usd: 0.07 }),
  'heygen-translate': replicatePrice('heygen-translate', 'heygen/video-translate', { usd: 0.0667 }),
};

/** Prices a request on Replicate (same params and opts as estimateCost). */
export function estimateReplicate(endpoint, params = {}, opts = {}) {
  if (!Object.hasOwn(REPLICATE_PRICES, endpoint)) return { usd: null, basis: 'unknown' };
  const estimate = estimateCost(endpoint, params, { ...opts, priceTable: REPLICATE_PRICES });
  return estimate.usd === null ? estimate : { ...estimate, basis: `Replicate: ${estimate.basis}` };
}

// ── Tripo (optional primary backend for the 3D models, lib/tripo) ────────────
// Tripo's own API bills the same credits as fal's Tripo listings, $0.01 each
// (https://developers.tripo3d.ai/en/pricing, checked 2026-10-24), except that it
// lists quad mesh as +5 credits on every series (fal: free on P2).
const TRIPO_SOURCE = { source: 'https://developers.tripo3d.ai/en/pricing', checked: '2026-10-24' };
export const TRIPO_PRICES = {
  ...Object.fromEntries(
    ['tripo-p2-text', 'tripo-p2-image', 'tripo-h31-text', 'tripo-h31-image'].map((endpoint) => [endpoint, {
      ...PRICES[endpoint],
      quad: 0.05,
      notes: 'Tripo API: 1 credit = $0.01. P series 100 credits bare / 110 textured; H series text 10 / 20, image 20 / 30; detailed texture +10, 8K +20, detailed geometry +20, quad +5.',
      ...TRIPO_SOURCE,
    }]),
  ),
  // Animation: rig check free, auto-rig 25 credits, retarget 10 per animation;
  // format convert 5 (basic: format only, which is all we send).
  'tripo-rig-check': { unit: 'request', usd: 0, notes: 'Rig Check: free.', ...TRIPO_SOURCE },
  'tripo-rig': { unit: 'request', usd: 0.25, notes: 'Auto Rig: 25 credits.', ...TRIPO_SOURCE },
  'tripo-animate': { unit: 'per_item', usd: 0.10, countField: 'animations', notes: 'Animation Retarget: 10 credits per animation.', ...TRIPO_SOURCE },
  'tripo-export': { unit: 'request', usd: 0.05, notes: 'Format Convert (Basic): 5 credits.', ...TRIPO_SOURCE },
};

/** Prices a 3D request on Tripo's own API (same params as estimateCost). */
export function estimateTripo(endpoint, params = {}, opts = {}) {
  if (!Object.hasOwn(TRIPO_PRICES, endpoint)) return { usd: null, basis: 'unknown' };
  const estimate = estimateCost(endpoint, params, { ...opts, priceTable: TRIPO_PRICES });
  return estimate.usd === null ? estimate : { ...estimate, basis: `Tripo: ${estimate.basis}` };
}

// ── BytePlus ModelArk (optional Seedance 2.5 backend, lib/byteplus) ─────────
// Token billing from BytePlus's own pricing page
// (https://ai.byteplus.com/ark/region:ap-southeast-1/docs/model-pricing, checked 2026-10-22):
// tokens = (input video s + output s) × width × height × 24 / 1024, at $/M tokens
// $10.70 (480p/720p) or $11.70 (1080p) without video input, $6.40 / $7.00 with
// video input; audio doesn't change the price. That is ≈ $0.1028 / $0.2311 /
// $0.5686 per output second at 480p / 720p / 1080p (16:9). Video-input jobs also
// have a minimum charge whose amount the page doesn't publish.
export const BYTEPLUS_SEEDANCE_PRICES = {
  endpoints: ['seedance-2.5', 'seedance-2.5-i2v', 'seedance-2.5-reference'],
  pixels: { '480p': 854 * 480, '720p': 1280 * 720, '1080p': 1920 * 1080 },
  perMillion: { '480p': 10.7, '720p': 10.7, '1080p': 11.7 },
  perMillionWithVideo: { '480p': 6.4, '720p': 6.4, '1080p': 7.0 },
  aspectMultiplier: { '21:9': 1.32 }, // our padding, as for fal
  autoDurationSeconds: 15,            // duration -1 / 'auto': the model picks; assume 15 s
  maxInputVideoSeconds: 30,           // reference videos total ≤ 30 s
  source: 'https://ai.byteplus.com/ark/region:ap-southeast-1/docs/model-pricing',
  checked: '2026-10-22',
};

// What a finished BytePlus Seedance task cost: Ark reports the billed tokens
// (usage.completion_tokens); unknown resolutions price at the 1080p rate.
export function bytePlusSeedanceUsd(tokens, { resolution, videoInput = false } = {}) {
  const table = videoInput ? BYTEPLUS_SEEDANCE_PRICES.perMillionWithVideo : BYTEPLUS_SEEDANCE_PRICES.perMillion;
  const rate = table[lower(resolution ?? '')] ?? table['1080p'];
  return round(tokens / 1e6 * rate);
}

// Prices a Seedance 2.5 request on BytePlus from the studio params (same shape as
// estimateCost). opts.inputVideoSeconds overrides the conservative 30 s assumption.
export function estimateBytePlusSeedance(endpoint, params = {}, opts = {}) {
  const P = BYTEPLUS_SEEDANCE_PRICES;
  if (!P.endpoints.includes(endpoint)) return { usd: null, basis: 'unknown' };
  params = params || {};
  const model = gatewayModels[endpoint];
  const draft = params.draft === true || params.draft === 'true';
  // A draft goes to Ark at 480p (lib/byteplus/seedance.js toArkTask).
  const resolution = draft ? '480p' : lower(params.resolution ?? inputDefault(model, 'resolution') ?? '720p');
  const pixels = P.pixels[resolution] ?? P.pixels['1080p'];
  const notes = draft ? ['draft → 480p'] : [];
  let seconds = num(params.duration ?? inputDefault(model, 'duration'));
  if (!Number.isFinite(seconds) || seconds <= 0) {
    seconds = P.autoDurationSeconds;
    notes.push(`duration auto → assumed ${seconds}s`);
  }
  const hasVideo = (Array.isArray(params.videos_list) && params.videos_list.length > 0)
    || (Array.isArray(params.video_files) && params.video_files.length > 0);
  let inSec = 0;
  if (hasVideo) {
    inSec = num(opts.inputVideoSeconds);
    if (!Number.isFinite(inSec)) {
      inSec = P.maxInputVideoSeconds;
      notes.push(`input video length unknown → assumed ${inSec}s (max)`);
    }
  }
  const rate = (hasVideo ? P.perMillionWithVideo : P.perMillion)[resolution] ?? (hasVideo ? P.perMillionWithVideo : P.perMillion)['1080p'];
  const aspect = P.aspectMultiplier[params.aspect_ratio] ?? 1;
  const tokens = (seconds + inSec) * pixels * 24 / 1024 * aspect;
  const usd = round(tokens / 1e6 * rate);
  let basis = `BytePlus ${seconds}s${inSec ? ` + ${inSec}s input video` : ''} @ ${resolution}: ${Math.round(tokens).toLocaleString('en-US')} tokens × $${rate}/M`;
  if (aspect !== 1) notes.push(`${params.aspect_ratio} padding ×${aspect}`);
  if (hasVideo) notes.push('plus an unpublished minimum charge for video-input jobs');
  if (notes.length) basis += ` (${notes.join('; ')})`;
  return { usd, basis };
}

// ── Price ranges for the Generate buttons ─────────────────────────────────────
// The gateway picks the backend at submit time (cheapest configured first, fal
// as the fallback), so the studio shows the range across every backend that
// prices the request. `capped` = a length had to be assumed at the model's
// maximum, so the real price is at most `high`.

const ESTIMATORS = [estimateCost, estimateReplicate, estimateTripo, estimateBytePlusSeedance];

/** { low, high, capped } across backends, or null when nothing prices it. */
export function costRange(endpoint, params = {}, opts = {}) {
  const usds = [];
  let capped = false;
  for (const estimate of ESTIMATORS) {
    const e = estimate(endpoint, params, opts);
    if (e.usd === null || e.usd === undefined) continue;
    usds.push(e.usd);
    if (/assumed (max|\d+s \(max\))|length unknown/.test(e.basis)) capped = true;
  }
  if (!usds.length) return null;
  return { low: Math.min(...usds), high: Math.max(...usds), capped };
}

/** A range for n identical requests (Image Studio's batch, Cinema's takes). */
export function scaleRange(range, n = 1) {
  if (!range) return null;
  const k = Math.max(1, Number(n) || 1);
  return { low: round(range.low * k), high: round(range.high * k), capped: range.capped };
}

/** Sum of ranges (e.g. an anchor image plus the swap); null parts are skipped. */
export function addRanges(...ranges) {
  const known = ranges.filter(Boolean);
  if (!known.length) return null;
  return known.reduce((a, b) => ({ low: round(a.low + b.low), high: round(a.high + b.high), capped: a.capped || b.capped }));
}

/** "$0.13/s" or "$8/min" for a length-billed endpoint (fal's rate), else "". */
export function unitPriceLabel(endpoint) {
  const price = Object.hasOwn(PRICES, endpoint) ? PRICES[endpoint] : null;
  if (!price || !Number.isFinite(price.usd)) return '';
  if (price.unit === 'second') return `$${price.usd < 0.1 ? price.usd.toFixed(3).replace(/0$/, '') : price.usd.toFixed(2)}/s`;
  if (price.unit === 'minute') return `$${price.usd}/min`;
  return '';
}

const usdLabel = (usd) => (usd > 0 && usd < 0.01 ? '<$0.01' : `$${usd.toFixed(2)}`);

/** "$0.35", "$0.35–$0.63", "≤ $1.26" or "" for a costRange() result. */
export function formatCostRange(range) {
  if (!range) return '';
  if (range.capped) return `≤ ${usdLabel(range.high)}`;
  const low = usdLabel(range.low);
  const high = usdLabel(range.high);
  return low === high ? low : `${low}–${high}`;
}

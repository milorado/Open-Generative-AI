import {
  higgsfieldT2iModels,
  higgsfieldI2iModels,
  higgsfieldT2vModels,
  higgsfieldV2vModels,
  higgsfieldRecastModels,
} from './higgsfieldModels.js';
import { bytePlusT2iModels } from './bytePlusModels.js';

// Curated model catalog, served through our fal gateway (app/api/api/v1).
//
// Each entry's `endpoint` is what the studio posts to /api/v1/{endpoint}.
// `fal` tells the gateway which fal model serves it and how to reshape the
// studio's request for that model:
//   id        fal endpoint id
//   fields    input fields the fal model accepts; everything else is dropped
//   size      'image_size' when the model takes a size preset instead of aspect_ratio
//   images    field the studio's images_list goes to (array field) …
//   image     … or the field for a single reference image
//   duration  'string' when the model wants "5" instead of 5
//   upper     uppercase the resolution ('1k' -> '1K')
//   defaults  inputs sent unless the studio sets them
//   rename    { studioField: falField } for models that name an input differently
// Schemas were read from https://fal.ai/api/openapi/queue/openapi.json?endpoint_id=…

const prompt = { name: 'prompt', title: 'Prompt', type: 'string' };
const aspect = (values, def) => ({ name: 'aspect_ratio', title: 'Aspect Ratio', type: 'string', enum: values, default: def ?? values[0] });
const resolution = (values, def) => ({ name: 'resolution', title: 'Resolution', type: 'string', enum: values, default: def ?? values[0] });
const duration = (values, def) => ({ name: 'duration', title: 'Duration', type: 'int', enum: values, default: def ?? values[0] });
const imagesList = (maxItems) => ({ name: 'images_list', title: 'Images', type: 'array', maxItems });

const SIZE_RATIOS = ['1:1', '4:3', '3:4', '16:9', '9:16'];
const NANO_RATIOS = ['1:1', '16:9', '9:16', '4:3', '3:4', '3:2', '2:3', '5:4', '4:5', '21:9'];
const FLUX3_RATIOS = ['1:1', '16:9', '9:16', '4:3', '3:4', '3:2', '2:3', '21:9'];
const SEEDANCE_RATIOS = ['16:9', '9:16', '1:1', '4:3', '3:4', '21:9'];
const WAN_RATIOS = ['16:9', '9:16', '1:1', '4:3', '3:4'];

// ==========================================
// Text-to-Image Models
// ==========================================
export const t2iModels = [
  {
    id: 'nano-banana-pro',
    name: 'Nano Banana Pro',
    endpoint: 'nano-banana-pro',
    family: 'nano-banana',
    provider: 'google',
    provider_name: 'Google',
    inputs: { prompt, aspect_ratio: aspect(NANO_RATIOS), resolution: resolution(['1k', '2k', '4k']) },
    fal: { id: 'fal-ai/nano-banana-pro', fields: ['prompt', 'aspect_ratio', 'resolution', 'seed'], upper: true },
  },
  {
    id: 'nano-banana-2.1',
    name: 'Nano Banana 2.1',
    endpoint: 'nano-banana-2.1',
    family: 'nano-banana',
    provider: 'google',
    provider_name: 'Google',
    inputs: { prompt, aspect_ratio: aspect(NANO_RATIOS), resolution: resolution(['1k', '2k', '4k']) },
    fal: { id: 'google/nano-banana-2.1', fields: ['prompt', 'aspect_ratio', 'resolution', 'seed'], upper: true },
  },
  {
    id: 'flux-3',
    name: 'FLUX 3',
    endpoint: 'flux-3',
    family: 'flux',
    provider: 'blackforest',
    provider_name: 'Black Forest Labs',
    inputs: { prompt, aspect_ratio: aspect(FLUX3_RATIOS), resolution: resolution(['1k', '2k', '4k']) },
    fal: { id: 'blackforestlabs/flux-3/text-to-image', fields: ['prompt', 'aspect_ratio', 'resolution'] },
  },
  {
    id: 'flux-2-pro',
    name: 'FLUX 2 Pro',
    endpoint: 'flux-2-pro',
    family: 'flux',
    provider: 'blackforest',
    provider_name: 'Black Forest Labs',
    inputs: { prompt, aspect_ratio: aspect(SIZE_RATIOS) },
    fal: { id: 'fal-ai/flux-2-pro', fields: ['prompt', 'image_size', 'seed'], size: 'image_size' },
  },
  {
    id: 'flux-schnell',
    name: 'FLUX Schnell',
    endpoint: 'flux-schnell',
    family: 'flux',
    provider: 'blackforest',
    provider_name: 'Black Forest Labs',
    inputs: { prompt, aspect_ratio: aspect(SIZE_RATIOS) },
    fal: { id: 'fal-ai/flux/schnell', fields: ['prompt', 'image_size', 'seed'], size: 'image_size' },
  },
  {
    id: 'seedream-5-pro',
    name: 'Seedream 5 Pro',
    endpoint: 'seedream-5-pro',
    family: 'seedream',
    provider: 'bytedance',
    provider_name: 'ByteDance',
    inputs: { prompt, aspect_ratio: aspect(SIZE_RATIOS) },
    fal: { id: 'bytedance/seedream/v5/pro/text-to-image', fields: ['prompt', 'image_size'], size: 'image_size' },
  },
  {
    id: 'gpt-image-2',
    name: 'GPT Image 2',
    endpoint: 'gpt-image-2',
    family: 'gpt-image',
    provider: 'openai',
    provider_name: 'OpenAI',
    inputs: { prompt, aspect_ratio: aspect(SIZE_RATIOS), quality: { name: 'quality', title: 'Quality', type: 'string', enum: ['high', 'medium', 'low'], default: 'high' } },
    fal: { id: 'openai/gpt-image-2', fields: ['prompt', 'image_size', 'quality'], size: 'image_size' },
  },
  {
    id: 'flux-2-klein',
    name: 'FLUX 2 Klein',
    endpoint: 'flux-2-klein',
    family: 'flux',
    provider: 'blackforest',
    provider_name: 'Black Forest Labs',
    description: 'Very cheap and fast ($0.006/MP); used for storyboard sketches.',
    inputs: { prompt, aspect_ratio: aspect(SIZE_RATIOS) },
    fal: { id: 'fal-ai/flux-2/klein/9b', fields: ['prompt', 'image_size', 'seed'], size: 'image_size' },
  },
];

// ==========================================
// Image-to-Image Models
// ==========================================
export const i2iModels = [
  {
    id: 'nano-banana-pro-edit',
    name: 'Nano Banana Pro Edit',
    endpoint: 'nano-banana-pro-edit',
    family: 'nano-banana',
    provider: 'google',
    provider_name: 'Google',
    imageField: 'images_list',
    maxImages: 14,
    inputs: { prompt, aspect_ratio: aspect(['auto', ...NANO_RATIOS]), resolution: resolution(['1k', '2k', '4k']) },
    fal: { id: 'fal-ai/nano-banana-pro/edit', fields: ['prompt', 'image_urls', 'aspect_ratio', 'resolution', 'seed'], images: 'image_urls', upper: true },
  },
  {
    id: 'nano-banana-2.1-edit',
    name: 'Nano Banana 2.1 Edit',
    endpoint: 'nano-banana-2.1-edit',
    family: 'nano-banana',
    provider: 'google',
    provider_name: 'Google',
    imageField: 'images_list',
    maxImages: 14,
    inputs: { prompt, aspect_ratio: aspect(['auto', ...NANO_RATIOS]), resolution: resolution(['1k', '2k', '4k']) },
    fal: { id: 'google/nano-banana-2.1/edit', fields: ['prompt', 'image_urls', 'aspect_ratio', 'resolution', 'seed'], images: 'image_urls', upper: true },
  },
  {
    id: 'flux-3-edit',
    name: 'FLUX 3 Edit',
    endpoint: 'flux-3-edit',
    family: 'flux',
    provider: 'blackforest',
    provider_name: 'Black Forest Labs',
    imageField: 'images_list',
    maxImages: 10,
    inputs: { prompt, aspect_ratio: aspect(['auto', ...FLUX3_RATIOS]), resolution: resolution(['1k', '2k', '4k']) },
    fal: { id: 'blackforestlabs/flux-3/edit-image', fields: ['prompt', 'image_urls', 'aspect_ratio', 'resolution'], images: 'image_urls' },
  },
  {
    id: 'seedream-5-pro-edit',
    name: 'Seedream 5 Pro Edit',
    endpoint: 'seedream-5-pro-edit',
    family: 'seedream',
    provider: 'bytedance',
    provider_name: 'ByteDance',
    imageField: 'images_list',
    maxImages: 10,
    inputs: { prompt, aspect_ratio: aspect(SIZE_RATIOS) },
    fal: { id: 'bytedance/seedream/v5/pro/edit', fields: ['prompt', 'image_urls', 'image_size'], images: 'image_urls', size: 'image_size' },
  },
  {
    id: 'flux-kontext-pro',
    name: 'FLUX Kontext Pro',
    endpoint: 'flux-kontext-pro',
    family: 'kontext',
    provider: 'blackforest',
    provider_name: 'Black Forest Labs',
    imageField: 'image_url',
    inputs: { prompt, aspect_ratio: aspect(['1:1', '16:9', '9:16', '4:3', '3:4', '3:2', '2:3', '21:9']) },
    fal: { id: 'fal-ai/flux-pro/kontext', fields: ['prompt', 'image_url', 'aspect_ratio', 'seed'] },
  },
  {
    id: 'flux-2-klein-edit',
    name: 'FLUX 2 Klein Edit',
    endpoint: 'flux-2-klein-edit',
    family: 'flux',
    provider: 'blackforest',
    provider_name: 'Black Forest Labs',
    description: 'Very cheap edits with references ($0.011/MP in and out); used for storyboard sketches.',
    imageField: 'images_list',
    maxImages: 4,
    inputs: { prompt, aspect_ratio: aspect(SIZE_RATIOS) },
    fal: { id: 'fal-ai/flux-2/klein/9b/edit', fields: ['prompt', 'image_urls', 'image_size', 'seed'], images: 'image_urls', size: 'image_size' },
  },
];

// ==========================================
// Text-to-Video Models
// ==========================================
export const t2vModels = [
  {
    id: 'seedance-2.5',
    name: 'Seedance 2.5',
    endpoint: 'seedance-2.5',
    family: 'seedance-2.5',
    provider: 'bytedance',
    provider_name: 'ByteDance',
    inputs: { prompt, aspect_ratio: aspect(SEEDANCE_RATIOS), duration: duration([5, 8, 10, 15, 20, 30]), resolution: resolution(['720p', '1080p', '480p']) },
    fal: { id: 'bytedance/seedance-2.5/us/text-to-video', fields: ['prompt', 'aspect_ratio', 'duration', 'resolution', 'generate_audio'], duration: 'string', defaults: { generate_audio: true } },
  },
  {
    id: 'seedance-2.0-fast',
    name: 'Seedance 2.0 Fast',
    endpoint: 'seedance-2.0-fast',
    family: 'seedance-2.0-fast',
    provider: 'bytedance',
    provider_name: 'ByteDance',
    inputs: { prompt, aspect_ratio: aspect(SEEDANCE_RATIOS), duration: duration([5, 8, 10, 15]), resolution: resolution(['720p', '480p']) },
    fal: { id: 'bytedance/seedance-2.0/fast/text-to-video', fields: ['prompt', 'aspect_ratio', 'duration', 'resolution', 'generate_audio'], duration: 'string', defaults: { generate_audio: true } },
  },
  {
    id: 'kling-v4',
    name: 'Kling 4',
    endpoint: 'kling-v4',
    family: 'kling-v4',
    provider: 'kling',
    provider_name: 'Kling',
    inputs: { prompt, aspect_ratio: aspect(['16:9', '9:16', '1:1', '21:9']), duration: duration([5, 10, 15, 20, 30]), resolution: resolution(['1080p', '720p']) },
    fal: { id: 'kling/v4/text-to-video', fields: ['prompt', 'aspect_ratio', 'duration', 'resolution'] },
  },
  {
    id: 'kling-v3-pro',
    name: 'Kling 3 Pro',
    endpoint: 'kling-v3-pro',
    family: 'kling-v3-pro',
    provider: 'kling',
    provider_name: 'Kling',
    inputs: { prompt, aspect_ratio: aspect(['16:9', '9:16', '1:1']), duration: duration([5, 10, 15]) },
    fal: { id: 'fal-ai/kling-video/v3/pro/text-to-video', fields: ['prompt', 'aspect_ratio', 'duration', 'generate_audio'], duration: 'string', defaults: { generate_audio: true } },
  },
  {
    id: 'wan-3.0',
    name: 'Wan 3.0',
    endpoint: 'wan-3.0',
    family: 'wan-3.0',
    provider: 'alibaba',
    provider_name: 'Alibaba',
    inputs: { prompt, aspect_ratio: aspect(WAN_RATIOS), duration: duration([5, 10]), resolution: resolution(['1080p', '720p', '480p']) },
    fal: { id: 'alibaba/wan-3.0/text-to-video', fields: ['prompt', 'aspect_ratio', 'duration', 'resolution', 'audio'], defaults: { audio: true } },
  },
  {
    id: 'ltx-2.5-fast',
    name: 'LTX 2.5 Fast',
    endpoint: 'ltx-2.5-fast',
    family: 'ltx-2.5-fast',
    provider: 'lightricks',
    provider_name: 'Lightricks',
    description: 'Fast, cheap drafts with native audio.',
    inputs: { prompt, aspect_ratio: aspect(['16:9', '9:16']), duration: duration([6, 8, 10, 12, 16, 20]), resolution: resolution(['1080p', '720p', '1440p', '2160p']) },
    fal: { id: 'lightricks/ltx-2.5/text-to-video/fast', fields: ['prompt', 'aspect_ratio', 'duration', 'resolution', 'generate_audio'], defaults: { generate_audio: true } },
  },
  {
    id: 'hunyuan-video-1.5',
    name: 'HunyuanVideo 1.5',
    endpoint: 'hunyuan-video-1.5',
    family: 'hunyuan-video-1.5',
    provider: 'tencent',
    provider_name: 'Tencent',
    description: 'Open-weights model; 480p, about 5 seconds.',
    inputs: { prompt, aspect_ratio: aspect(['16:9', '9:16']) },
    fal: { id: 'fal-ai/hunyuan-video-v1.5/text-to-video', fields: ['prompt', 'aspect_ratio', 'seed'] },
  },
];

// ==========================================
// Image-to-Video Models
// ==========================================
export const i2vModels = [
  {
    id: 'seedance-2.5-i2v',
    name: 'Seedance 2.5',
    endpoint: 'seedance-2.5-i2v',
    family: 'seedance-2.5',
    provider: 'bytedance',
    provider_name: 'ByteDance',
    imageField: 'image_url',
    lastImageField: 'end_image_url',
    inputs: { prompt, aspect_ratio: aspect(['auto', ...SEEDANCE_RATIOS]), duration: duration([5, 8, 10, 15, 20, 30]), resolution: resolution(['720p', '1080p', '480p']) },
    fal: { id: 'bytedance/seedance-2.5/us/image-to-video', fields: ['prompt', 'image_url', 'end_image_url', 'aspect_ratio', 'duration', 'resolution', 'generate_audio'], duration: 'string', defaults: { generate_audio: true } },
  },
  {
    id: 'seedance-2.0-fast-i2v',
    name: 'Seedance 2.0 Fast',
    endpoint: 'seedance-2.0-fast-i2v',
    family: 'seedance-2.0-fast',
    provider: 'bytedance',
    provider_name: 'ByteDance',
    imageField: 'image_url',
    lastImageField: 'end_image_url',
    inputs: { prompt, aspect_ratio: aspect(['auto', ...SEEDANCE_RATIOS]), duration: duration([5, 8, 10, 15]), resolution: resolution(['720p', '480p']) },
    fal: { id: 'bytedance/seedance-2.0/fast/image-to-video', fields: ['prompt', 'image_url', 'end_image_url', 'aspect_ratio', 'duration', 'resolution', 'generate_audio'], duration: 'string', defaults: { generate_audio: true } },
  },
  {
    id: 'kling-v4-i2v',
    name: 'Kling 4',
    endpoint: 'kling-v4-i2v',
    family: 'kling-v4',
    provider: 'kling',
    provider_name: 'Kling',
    imageField: 'start_image_url',
    lastImageField: 'end_image_url',
    inputs: { prompt, duration: duration([5, 10, 15, 20, 30]), resolution: resolution(['1080p', '720p']) },
    fal: { id: 'kling/v4/image-to-video', fields: ['prompt', 'start_image_url', 'end_image_url', 'duration', 'resolution'] },
  },
  {
    id: 'kling-v3-pro-i2v',
    name: 'Kling 3 Pro',
    endpoint: 'kling-v3-pro-i2v',
    family: 'kling-v3-pro',
    provider: 'kling',
    provider_name: 'Kling',
    imageField: 'start_image_url',
    lastImageField: 'end_image_url',
    inputs: { prompt, duration: duration([5, 10, 15]) },
    fal: { id: 'fal-ai/kling-video/v3/pro/image-to-video', fields: ['prompt', 'start_image_url', 'end_image_url', 'duration', 'generate_audio'], duration: 'string', defaults: { generate_audio: true } },
  },
  {
    id: 'wan-3.0-i2v',
    name: 'Wan 3.0',
    endpoint: 'wan-3.0-i2v',
    family: 'wan-3.0',
    provider: 'alibaba',
    provider_name: 'Alibaba',
    imageField: 'start_image_url',
    lastImageField: 'end_image_url',
    inputs: { prompt, aspect_ratio: aspect(['adaptive', ...WAN_RATIOS]), duration: duration([5, 10]), resolution: resolution(['1080p', '720p', '480p']) },
    fal: { id: 'alibaba/wan-3.0/image-to-video', fields: ['prompt', 'start_image_url', 'end_image_url', 'aspect_ratio', 'duration', 'resolution', 'audio'], defaults: { audio: true } },
  },
  {
    id: 'ltx-2.5-fast-i2v',
    name: 'LTX 2.5 Fast',
    endpoint: 'ltx-2.5-fast-i2v',
    family: 'ltx-2.5-fast',
    provider: 'lightricks',
    provider_name: 'Lightricks',
    imageField: 'image_url',
    lastImageField: 'end_image_url',
    inputs: { prompt, aspect_ratio: aspect(['auto', '16:9', '9:16']), duration: duration([6, 8, 10, 12, 16, 20]), resolution: resolution(['1080p', '720p', '1440p', '2160p']) },
    fal: { id: 'lightricks/ltx-2.5/image-to-video/fast', fields: ['prompt', 'image_url', 'end_image_url', 'aspect_ratio', 'duration', 'resolution', 'generate_audio'], defaults: { generate_audio: true } },
  },
  {
    id: 'hunyuan-video-1.5-i2v',
    name: 'HunyuanVideo 1.5',
    endpoint: 'hunyuan-video-1.5-i2v',
    family: 'hunyuan-video-1.5',
    provider: 'tencent',
    provider_name: 'Tencent',
    imageField: 'image_url',
    inputs: { prompt, aspect_ratio: aspect(['16:9', '9:16']) },
    fal: { id: 'fal-ai/hunyuan-video-v1.5/image-to-video', fields: ['prompt', 'image_url', 'aspect_ratio', 'seed'] },
  },
];

// Reference-to-video: images (@Image1…), videos (@Video1…) and audio (@Audio1…)
// guide one clip. Marketing Studio, Presets/Batch and the Cast use it, and it
// is in Video Studio's text-to-video picker.
// fal (checked 2026-11-04): up to 30 images; up to 10 videos of 1.8–30.2 s,
// ≤ 30.2 s combined; up to 10 audio files (MP3/WAV) of 1.8–30.2 s, ≤ 30.2 s
// combined; ≤ 50 files in all. duration 4–30 or 'auto' (the model picks).
// draft renders 480p and returns a draft_id to finish at 1080p within 7 days.
// A voice goes in as a VIDEO (the voice over a black screen, see
// ../cast/voice.js): audio references carry tempo and energy, not the voice.
export const SEEDANCE_25_REFERENCE_LIMITS = Object.freeze({
  images: 30, videos: 10, audios: 10, files: 50, minClipSeconds: 1.8, maxClipSeconds: 30.2, maxTotalSeconds: 30.2,
});
const SEEDANCE_25_REF_DURATIONS = ['auto', ...Array.from({ length: 27 }, (_, i) => i + 4)];

export const referenceModels = [
  {
    id: 'seedance-2.5-reference',
    name: 'Seedance 2.5 Reference',
    endpoint: 'seedance-2.5-reference',
    family: 'seedance-2.5',
    provider: 'bytedance',
    provider_name: 'ByteDance',
    description: 'Images, videos and audio as @Image1 / @Video1 / @Audio1 references. Cast members bring their face and voice.',
    inputs: {
      prompt,
      aspect_ratio: aspect(['auto', ...SEEDANCE_RATIOS], '16:9'),
      duration: duration(SEEDANCE_25_REF_DURATIONS, 5),
      resolution: resolution(['720p', '1080p', '480p']),
      images_list: imagesList(SEEDANCE_25_REFERENCE_LIMITS.images),
      draft: { name: 'draft', title: 'Draft (480p preview)', type: 'boolean', default: false, description: 'Renders a cheap 480p preview and returns a draft_id to finish at 1080p within 7 days.' },
    },
    fal: { id: 'bytedance/seedance-2.5/us/reference-to-video', fields: ['prompt', 'image_urls', 'video_urls', 'audio_urls', 'aspect_ratio', 'duration', 'resolution', 'draft', 'generate_audio'], images: 'image_urls', duration: 'string', defaults: { generate_audio: true } },
  },
];

// ─── Video-to-Video models ────────────────────────────────────────────────────
export const v2vModels = [
  {
    id: 'flux-video-upscale',
    name: 'FLUX Video Upscale',
    endpoint: 'flux-video-upscale',
    family: 'flux',
    provider: 'blackforest',
    provider_name: 'Black Forest Labs',
    videoField: 'video_url',
    hasPrompt: false,
    description: 'Upscale a video 2x.',
    fal: { id: 'blackforestlabs/flux-video-upscale', fields: ['video_url'] },
  },
  {
    id: 'topaz-upscale-precision',
    name: 'Topaz Upscale (Precision)',
    endpoint: 'topaz-upscale-precision',
    family: 'topaz',
    provider: 'topaz',
    provider_name: 'Topaz Labs',
    videoField: 'video_url',
    hasPrompt: false,
    description: 'Faithful 2x upscale (Proteus): 1080p → 4K for $0.60 per 10 s. Output is H.264 so browsers play it.',
    inputs: {
      model: { name: 'model', title: 'Topaz model', type: 'string', enum: ['Proteus', 'Proteus Natural', 'Iris', 'Artemis High Quality', 'Gaia HQ', 'Gaia 2', 'Rhea', 'Theia Fine Tune Detail'], default: 'Proteus', description: 'Proteus fits most footage; Gaia 2 is for animation; Iris for faces.' },
      upscale_factor: { name: 'upscale_factor', title: 'Scale', type: 'number', enum: [2, 4], default: 2 },
    },
    fal: { id: 'topaz/upscale/video/precision', fields: ['video_url', 'model', 'upscale_factor', 'H264_output'], defaults: { model: 'Proteus', upscale_factor: 2, H264_output: true } },
  },
  {
    id: 'topaz-upscale-starlight',
    name: 'Topaz Upscale (Starlight Fast 2, generative)',
    endpoint: 'topaz-upscale-starlight',
    family: 'topaz',
    provider: 'topaz',
    provider_name: 'Topaz Labs',
    videoField: 'video_url',
    hasPrompt: false,
    description: 'Generative 2x upscale that adds real texture (skin, fabric, edges): 1080p → 4K for about $1.30 per 10 s. It can change faces and hands slightly; slow (~20 min per 10 s).',
    inputs: {
      upscale_factor: { name: 'upscale_factor', title: 'Scale', type: 'number', enum: [2, 4], default: 2 },
    },
    fal: { id: 'topaz/upscale/video/generative', fields: ['video_url', 'model', 'upscale_factor', 'H264_output'], defaults: { model: 'Starlight Fast 2', upscale_factor: 2, H264_output: true } },
  },
  {
    id: 'bytedance-upscale-video',
    name: 'ByteDance Upscaler (4K)',
    endpoint: 'bytedance-upscale-video',
    family: 'bytedance',
    provider: 'bytedance',
    provider_name: 'ByteDance',
    videoField: 'video_url',
    hasPrompt: false,
    description: 'Cheap upscale to a target size: 4K for $0.29 per 10 s at 30 fps; tuned for AI-generated video.',
    inputs: {
      resolution: { name: 'resolution', title: 'Target', type: 'string', enum: ['1080p', '2k', '4k'], default: '4k' },
      enhancement_preset: { name: 'enhancement_preset', title: 'Footage', type: 'string', enum: ['aigc', 'general', 'ugc', 'short_series', 'old_film'], default: 'aigc' },
    },
    fal: {
      id: 'fal-ai/bytedance-upscaler/upscale/video',
      fields: ['video_url', 'target_resolution', 'enhancement_preset', 'enhancement_tier', 'fidelity', 'target_fps'],
      // 30 fps keeps the base price (60 fps doubles it); 'pro' tier would cost 10x.
      defaults: { resolution: '4k', enhancement_preset: 'aigc', enhancement_tier: 'standard', fidelity: 'high', target_fps: 30 },
      rename: { resolution: 'target_resolution' },
    },
  },
  {
    id: 'hunyuan-foley',
    name: 'Hunyuan Foley',
    endpoint: 'hunyuan-foley',
    family: 'hunyuan',
    provider: 'tencent',
    provider_name: 'Tencent',
    videoField: 'video_url',
    hasPrompt: true,
    description: 'Add matching sound effects and ambience to a silent video.',
    fal: { id: 'fal-ai/hunyuan-video-foley', fields: ['video_url', 'text_prompt'], rename: { prompt: 'text_prompt' } },
  },
];

// HeyGen voice names exactly as fal lists them (some have trailing spaces).
export const HEYGEN_VOICES = ['Warm Pro Narrator', 'Chill Brian', 'Ivy', 'John Doe', 'Monika Sogam', 'Hope ', 'Archer ', 'Brittney', 'Patrick', 'David Castlemore', 'Michael C', 'Adam Stone ', 'Juniper', 'Cassidy ', 'Jessica Anne Bogart', 'Arabella', 'Andrew', 'Spuds Oxley ', 'Grace Elder', 'Helen', 'Canyon Rivers', 'Derya - Lifelike - Excited 🤩', 'Mellow Marcus', 'Jack Sterling - Broadcaster 🎙️', 'Brenda - UGC - 1.mp4', 'Reid', 'Reagan', 'Terry', 'Jenny', 'Radio Rick', 'Denise', 'Tim in car - Excited 🤩', 'Iskander', 'Thompson', 'Delicate Daisy - Excited 🤩', 'Kingston', 'George UGC 1', 'Bold Blake', 'Jane', 'Expressive Evan', 'Marianne - IA', 'Aaron', 'Modern Recipe Host - Voice 1', 'Willow', 'Cute Chloe - Friendly 😊', 'Rafael', 'June - Lifelike', 'Crisp Chloe', 'Slick Simon', 'Nassim - Informative', 'Baritone Ben', 'Maxwell', 'Ellie Faye - Excited 🤩', 'Milani', 'Feisty Fiona - Excited 🤩', 'Professor Dean', 'Rose - UGC - 1.mp4', 'Shona', 'Hudson Wilder', 'Ann - IA', 'Alastair Kensington', 'Oxley', 'Christina', 'Andrew Rizz ', 'Peyton', 'Gerardo - Outdoor', 'Chloe - Lifelike', 'Stephanie', 'Anthony - IA', 'Signal - Voice 1', 'Luca', 'Lisa - Voice 1', 'T.W.Tucker', 'Jack Sullivan - Serious 😐', 'Winter', 'Mireia - Lifelike', 'Georgia', 'Stella', 'Masha - Lifelike', 'Charming Charles - Friendly 😊', 'Serenity', 'Annie - Excited', 'Ralph', 'Bethany', 'Dominic', 'Mason Finn', 'Leena', 'Veteran Victor', 'Tamara', 'Nik Public', 'Calm Chloe', 'Sevik', 'Reilly', 'Raul', 'Imposing Ian', 'Relaxed Ray', 'Dexter - Professional', 'Relaxed Rick', 'Edwin', 'Rupert Blackwood', 'Ginny', 'Hope'];
// HeyGen Translate targets we offer; fal accepts ~180 (see its schema).
export const HEYGEN_LANGUAGES = ['French (Canada)', 'English (Canada)', 'French (France)', 'English (United States)', 'English (UK)', 'Spanish (Mexico)', 'Spanish (Spain)', 'Portuguese', 'German', 'Italian', 'Japanese', 'Korean', 'Hindi', 'Arabic', 'Mandarin'];

// ─── LipSync / Speech-to-Video models ────────────────────────────────────────
// Image-based: portrait image + audio → talking video
// Video-based: existing video + audio → lipsync video
export const lipsyncModels = [
  {
    id: 'sync-lipsync-v3-image',
    name: 'Sync Lipsync 3 (Image)',
    endpoint: 'sync-lipsync-v3-image',
    category: 'image',
    hasPrompt: false,
    description: 'Animate a portrait to speak the uploaded audio.',
    fal: { id: 'fal-ai/sync-lipsync/v3/image-to-video', fields: ['image_url', 'audio_url'] },
  },
  {
    id: 'sync-lipsync-v3',
    name: 'Sync Lipsync 3 (Video)',
    endpoint: 'sync-lipsync-v3',
    category: 'video',
    hasPrompt: false,
    description: 'Re-sync the lips in an existing video to new audio.',
    fal: { id: 'fal-ai/sync-lipsync/v3', fields: ['video_url', 'audio_url'] },
  },
  {
    id: 'ltx-2.5-audio-to-video',
    name: 'LTX 2.5 Audio-to-Video',
    endpoint: 'ltx-2.5-audio-to-video',
    category: 'image',
    hasPrompt: true,
    description: 'Build a video around 2–20 seconds of audio, starting from your image.',
    fal: { id: 'lightricks/ltx-2.5/audio-to-video/fast', fields: ['image_url', 'audio_url', 'prompt'] },
  },
  {
    id: 'heygen-avatar-iv',
    name: 'HeyGen Avatar IV',
    endpoint: 'heygen-avatar-iv',
    category: 'image',
    hasPrompt: true,
    // The prompt is the script the avatar speaks (word for word); uploaded audio overrides it.
    scriptPrompt: true,
    audioOptional: true,
    promptPlaceholder: 'Script the avatar speaks, or upload audio instead...',
    description: 'Talking avatar from one photo, speaking your script or audio ($0.10 per second of video).',
    inputs: {
      voice: { name: 'voice', title: 'Voice', type: 'string', enum: HEYGEN_VOICES, default: 'Warm Pro Narrator' },
      aspect_ratio: aspect(['9:16', '16:9', '1:1', '4:5', '5:4', 'auto']),
      resolution: resolution(['1080p', '720p', '540p', '480p', '360p']),
      talking_style: { name: 'talking_style', title: 'Talking style', type: 'string', enum: ['expressive', 'stable'], default: 'expressive' },
      caption: { name: 'caption', title: 'Captions', type: 'boolean', default: false },
    },
    fal: { id: 'fal-ai/heygen/avatar4/image-to-video', fields: ['image_url', 'audio_url', 'prompt', 'voice', 'aspect_ratio', 'resolution', 'talking_style', 'caption'], defaults: { voice: 'Warm Pro Narrator' } },
  },
];

// ─── Video translation ───────────────────────────────────────────────────────
// Kept out of v2vModels: Video Studio has no language picker. Runs from Presets
// and Batch (kind 'translate').
export const translateModels = [
  {
    id: 'heygen-translate',
    name: 'HeyGen Translate',
    endpoint: 'heygen-translate',
    family: 'heygen',
    provider: 'heygen',
    provider_name: 'HeyGen',
    videoField: 'video_url',
    hasPrompt: false,
    description: 'Translate the speech in a video into another language with matching lip-sync ($0.10 per second; up to 8 minutes).',
    inputs: {
      output_language: { name: 'output_language', title: 'Language', type: 'string', enum: HEYGEN_LANGUAGES, default: 'French (Canada)' },
    },
    fal: { id: 'fal-ai/heygen/v2/translate/precision', fields: ['video_url', 'output_language'] },
  },
];

// MiniMax H3 reference-to-video on fal: source clips go to reference_video_urls
// (2–15 s each, 15 s total), images to reference_image_urls. Used by Body Swap
// and Re-shoot, which build the prompt themselves.
const H3_REFERENCE = {
  id: 'minimax/h3/reference-to-video',
  fields: ['prompt', 'reference_image_urls', 'reference_video_urls', 'duration', 'resolution', 'aspect_ratio'],
  images: 'reference_image_urls',
  videos: 'reference_video_urls',
  defaults: { resolution: '768P', aspect_ratio: 'adaptive' },
};

// ─── Recast / Body Swap models ───────────────────────────────────────────────
// Source video (the performance / motion) + character image (the new identity)
// → a video of the new character performing the source video's motion.
// The first entry is Body Swap's default.
export const recastModels = [
  {
    // A general reference-to-video model used as a swap: Video 1 = the source,
    // Image 1 = the character (the anchored first frame when Anchor is on).
    // The prompt is built by referenceSwapPrompt(); output length follows the source.
    id: 'minimax-h3-swap',
    name: 'MiniMax H3 (reference swap)',
    endpoint: 'minimax-h3-swap',
    family: 'minimax',
    videoField: 'video_url',
    imageField: 'image_url',
    hasPrompt: true,
    referenceSwap: true,
    description: 'MiniMax H3 told to replace the person in your video with your character. 768p, 2–15 s source.',
    fal: H3_REFERENCE,
  },
  {
    id: 'kling-v3-pro-motion-control',
    name: 'Kling 3 Pro Motion Control',
    endpoint: 'kling-v3-pro-motion-control',
    family: 'kling',
    videoField: 'video_url',
    imageField: 'image_url',
    hasPrompt: true,
    description: 'Transfer the motion from your video onto a character image with maximum fidelity.',
    fal: { id: 'fal-ai/kling-video/v3/pro/motion-control', fields: ['prompt', 'video_url', 'image_url', 'character_orientation'], defaults: { character_orientation: 'image' } },
  },
  {
    id: 'kling-v3-standard-motion-control',
    name: 'Kling 3 Standard Motion Control',
    endpoint: 'kling-v3-standard-motion-control',
    family: 'kling',
    videoField: 'video_url',
    imageField: 'image_url',
    hasPrompt: true,
    description: 'Cheaper motion transfer for drafts.',
    fal: { id: 'fal-ai/kling-video/v3/standard/motion-control', fields: ['prompt', 'video_url', 'image_url', 'character_orientation'], defaults: { character_orientation: 'image' } },
  },
  {
    id: 'wan-2.2-animate-replace',
    name: 'Wan 2.2 Animate',
    endpoint: 'wan-2.2-animate-replace',
    family: 'wan2.2',
    videoField: 'video_url',
    imageField: 'image_url',
    hasPrompt: false,
    description: 'Replace the character in a video clip with your character image.',
    fal: { id: 'fal-ai/wan/v2.2-14b/animate/replace', fields: ['video_url', 'image_url'] },
  },
];

// Re-shoot: the same clip from a new camera position (packages/studio/src/reshoot.js).
export const reshootModels = [
  {
    id: 'minimax-h3-reshoot',
    name: 'MiniMax H3 Re-shoot',
    endpoint: 'minimax-h3-reshoot',
    family: 'minimax',
    videoField: 'video_url',
    imageField: 'image_url',
    hasPrompt: true,
    description: 'Re-film a 2–15 s clip from a new camera angle. 768p.',
    fal: H3_REFERENCE,
  },
  {
    // Re-shoot by animating the re-angled first frame, with the clip's action
    // described in words (no video input, so the angle can't drift back).
    id: 'minimax-h3-reshoot-i2v',
    name: 'MiniMax H3 Re-shoot (from frame)',
    endpoint: 'minimax-h3-reshoot-i2v',
    family: 'minimax',
    imageField: 'image_url',
    hasPrompt: true,
    description: 'Animate the re-angled first frame with the clip\'s action described in words. 768p.',
    fal: { id: 'minimax/h3/image-to-video', fields: ['prompt', 'image_url', 'duration', 'resolution'], defaults: { resolution: '768P' } },
  },
];

// ── Audio Models ──────────────────────────────────────────────────────────
// Audio Studio renders `inputs` as a form and posts the values as-is, so the
// input names here are the fal field names.
const ELEVEN_VOICES = ['Rachel', 'Aria', 'Roger', 'Sarah', 'Laura', 'Charlie', 'George', 'Callum', 'River', 'Liam', 'Charlotte', 'Alice', 'Matilda', 'Will', 'Jessica', 'Eric', 'Chris', 'Brian', 'Daniel', 'Lily', 'Bill'];
// Kokoro American-English voice ids (af_ female, am_ male).
const KOKORO_EN_VOICES = ['af_heart', 'af_alloy', 'af_aoede', 'af_bella', 'af_jessica', 'af_kore', 'af_nicole', 'af_nova', 'af_river', 'af_sarah', 'af_sky', 'am_adam', 'am_echo', 'am_eric', 'am_fenrir', 'am_liam', 'am_michael', 'am_onyx', 'am_puck', 'am_santa'];

export const audioModels = [
  {
    id: 'elevenlabs-tts-v4',
    name: 'ElevenLabs TTS v4',
    endpoint: 'elevenlabs-tts-v4',
    family: 'elevenlabs',
    description: 'Text to speech with ElevenLabs Eleven v4.',
    required: ['text'],
    inputs: {
      text: { name: 'text', title: 'Text', type: 'string', multiline: true, description: 'What the voice should say.' },
      voice: { name: 'voice', title: 'Voice', type: 'string', enum: ELEVEN_VOICES, default: 'Rachel' },
      stability: { name: 'stability', title: 'Stability', type: 'float', minValue: 0, maxValue: 1, step: 0.05, default: 0.5 },
      similarity_boost: { name: 'similarity_boost', title: 'Similarity Boost', type: 'float', minValue: 0, maxValue: 1, step: 0.05, default: 0.75 },
    },
    fal: { id: 'elevenlabs/tts/eleven-v4', fields: ['text', 'voice', 'stability', 'similarity_boost'] },
  },
  {
    id: 'elevenlabs-music',
    name: 'ElevenLabs Music',
    endpoint: 'elevenlabs-music',
    family: 'elevenlabs',
    description: 'Generate a music track from a text description.',
    required: ['prompt'],
    inputs: {
      prompt: { name: 'prompt', title: 'Prompt', type: 'string', description: 'Genre, mood, instruments, structure.' },
      music_length_ms: { name: 'music_length_ms', title: 'Length (ms)', type: 'int', minValue: 10000, maxValue: 300000, step: 5000, default: 30000 },
      force_instrumental: { name: 'force_instrumental', title: 'Instrumental only', type: 'boolean', default: false },
    },
    fal: { id: 'elevenlabs/music/v2.5', fields: ['prompt', 'music_length_ms', 'force_instrumental'] },
  },
  {
    id: 'elevenlabs-sfx',
    name: 'ElevenLabs Sound Effects',
    endpoint: 'elevenlabs-sfx',
    family: 'elevenlabs',
    description: 'Generate a sound effect from a text description.',
    required: ['text'],
    inputs: {
      text: { name: 'text', title: 'Description', type: 'string', description: 'The sound you want.' },
      duration_seconds: { name: 'duration_seconds', title: 'Duration (s)', type: 'float', minValue: 0.5, maxValue: 22, step: 0.5, default: 5 },
      loop: { name: 'loop', title: 'Loop', type: 'boolean', default: false },
    },
    fal: { id: 'fal-ai/elevenlabs/sound-effects/v2', fields: ['text', 'duration_seconds', 'loop'] },
  },
  {
    id: 'kokoro-en',
    name: 'Kokoro TTS (English)',
    endpoint: 'kokoro-en',
    family: 'kokoro',
    description: 'Cheap open-weights voice for drafts and scratch narration (American English).',
    required: ['prompt'],
    inputs: {
      prompt: { name: 'prompt', title: 'Text', type: 'string', description: 'What the voice should say.' },
      voice: { name: 'voice', title: 'Voice', type: 'string', enum: KOKORO_EN_VOICES, default: 'af_heart' },
      speed: { name: 'speed', title: 'Speed', type: 'float', minValue: 0.5, maxValue: 2, step: 0.05, default: 1 },
    },
    fal: { id: 'fal-ai/kokoro/american-english', fields: ['prompt', 'voice', 'speed'] },
  },
  {
    id: 'kokoro-fr',
    name: 'Kokoro TTS (French)',
    endpoint: 'kokoro-fr',
    family: 'kokoro',
    description: 'Cheap open-weights French voice (one voice, ff_siwis).',
    required: ['prompt'],
    inputs: {
      prompt: { name: 'prompt', title: 'Texte', type: 'string', description: 'Ce que la voix doit dire.' },
      speed: { name: 'speed', title: 'Speed', type: 'float', minValue: 0.5, maxValue: 2, step: 0.05, default: 1 },
    },
    fal: { id: 'fal-ai/kokoro/french', fields: ['prompt', 'voice', 'speed'], defaults: { voice: 'ff_siwis' } },
  },
  {
    id: 'ace-step-music',
    name: 'ACE-Step Music',
    endpoint: 'ace-step-music',
    family: 'ace-step',
    description: 'Open-weights music from genre tags and your own lyrics (use [inst] for instrumental).',
    required: ['tags'],
    inputs: {
      tags: { name: 'tags', title: 'Style tags', type: 'string', description: 'Comma-separated genres, instruments, mood: "lofi, hiphop, warm keys, chill".' },
      lyrics: { name: 'lyrics', title: 'Lyrics', type: 'string', multiline: true, description: 'Optional. Use [verse], [chorus] markers, or [inst] for instrumental.' },
      duration: { name: 'duration', title: 'Duration (s)', type: 'int', minValue: 5, maxValue: 240, step: 5, default: 60 },
    },
    fal: { id: 'fal-ai/ace-step', fields: ['tags', 'lyrics', 'duration'] },
  },
  {
    id: 'ace-step-prompt-music',
    name: 'ACE-Step Music (from prompt)',
    endpoint: 'ace-step-prompt-music',
    family: 'ace-step',
    description: 'Describe the song; ACE-Step writes the tags and lyrics itself.',
    required: ['prompt'],
    inputs: {
      prompt: { name: 'prompt', title: 'Prompt', type: 'string', description: 'Genre, mood, instruments, what the song is about.' },
      duration: { name: 'duration', title: 'Duration (s)', type: 'int', minValue: 5, maxValue: 240, step: 5, default: 60 },
      instrumental: { name: 'instrumental', title: 'Instrumental only', type: 'boolean', default: false },
    },
    fal: { id: 'fal-ai/ace-step/prompt-to-audio', fields: ['prompt', 'duration', 'instrumental'] },
  },
  {
    id: 'ace-step-inpaint',
    name: 'ACE-Step Redo Section',
    endpoint: 'ace-step-inpaint',
    family: 'ace-step',
    description: 'Regenerate one time range of a track and keep the rest.',
    required: ['audio_url', 'tags'],
    inputs: {
      audio_url: { name: 'audio_url', title: 'Track', type: 'string', field: 'audio' },
      tags: { name: 'tags', title: 'Style tags', type: 'string', description: 'Style for the new section, e.g. "big drum fill, rising synth".' },
      lyrics: { name: 'lyrics', title: 'Lyrics', type: 'string', multiline: true, description: 'Optional lyrics for the section.' },
      start_time: { name: 'start_time', title: 'From (s)', type: 'float', minValue: 0, maxValue: 240, step: 0.5, default: 0 },
      end_time: { name: 'end_time', title: 'To (s)', type: 'float', minValue: 0, maxValue: 240, step: 0.5, default: 30 },
      variance: { name: 'variance', title: 'Variance', type: 'float', minValue: 0, maxValue: 1, step: 0.05, default: 0.5 },
    },
    fal: { id: 'fal-ai/ace-step/audio-inpaint', fields: ['audio_url', 'tags', 'lyrics', 'start_time', 'end_time', 'variance'] },
  },
  {
    id: 'ace-step-extend',
    name: 'ACE-Step Extend',
    endpoint: 'ace-step-extend',
    family: 'ace-step',
    description: 'Add new music before and/or after a track.',
    required: ['audio_url', 'tags'],
    inputs: {
      audio_url: { name: 'audio_url', title: 'Track', type: 'string', field: 'audio' },
      tags: { name: 'tags', title: 'Style tags', type: 'string', description: 'Style for the added music.' },
      lyrics: { name: 'lyrics', title: 'Lyrics', type: 'string', multiline: true, description: 'Optional lyrics for the added part.' },
      extend_before_duration: { name: 'extend_before_duration', title: 'Add before (s)', type: 'float', minValue: 0, maxValue: 107, step: 1, default: 0 },
      extend_after_duration: { name: 'extend_after_duration', title: 'Add after (s)', type: 'float', minValue: 0, maxValue: 107, step: 1, default: 30 },
    },
    fal: { id: 'fal-ai/ace-step/audio-outpaint', fields: ['audio_url', 'tags', 'lyrics', 'extend_before_duration', 'extend_after_duration'] },
  },
];

// ── Camera Stage ───────────────────────────────────────────────────────────
// Depth-guided first frames (CameraStageStudio): the stage renders an exact
// depth map of the posed 3D model; Z-Image Turbo's ControlNet keeps that shape
// and camera and draws the look from the prompt. The stage's depth map is
// already white-near, so fal's own depth preprocessing stays off.
export const stageModels = [
  {
    id: 'z-image-depth',
    name: 'Z-Image Turbo ControlNet (depth)',
    endpoint: 'z-image-depth',
    family: 'z-image',
    provider: 'tongyi',
    provider_name: 'Tongyi-MAI',
    description: 'Photoreal frame from a depth map (Camera Stage).',
    required: ['prompt', 'image_url'],
    inputs: {
      prompt,
      image_url: { name: 'image_url', title: 'Depth map', type: 'string', field: 'image' },
      aspect_ratio: aspect(['16:9', '9:16', '1:1', '4:3']),
      control_scale: { name: 'control_scale', title: 'Depth strength', type: 'number', minValue: 0, maxValue: 1, step: 0.05, default: 0.75 },
    },
    fal: {
      id: 'fal-ai/z-image/turbo/controlnet',
      fields: ['prompt', 'image_url', 'image_size', 'control_scale', 'control_start', 'control_end', 'preprocess', 'seed', 'output_format'],
      defaults: { preprocess: 'none', control_scale: 0.75, output_format: 'png' },
      size: 'image_size',
    },
  },
];

// ── Utility Models ────────────────────────────────────────────────────────
// Server-side helpers that no studio lists as a model picker. Clipping
// (lib/clipping/fal.js) transcribes with Scribe v2 for word timestamps.
export const utilityModels = [
  {
    id: 'elevenlabs-scribe-v2',
    name: 'ElevenLabs Scribe v2 (speech to text)',
    endpoint: 'elevenlabs-scribe-v2',
    family: 'elevenlabs',
    description: 'Transcription with word-level timestamps (used by the Clipping studio).',
    hasPrompt: false,
    required: ['audio_url'],
    inputs: {
      audio_url: { name: 'audio_url', title: 'Audio', type: 'string', field: 'audio' },
      language_code: { name: 'language_code', title: 'Language', type: 'string', description: 'ISO 639 code; empty = auto-detect.' },
    },
    fal: {
      id: 'fal-ai/elevenlabs/speech-to-text/scribe-v2',
      fields: ['audio_url', 'language_code', 'diarize', 'tag_audio_events'],
      defaults: { diarize: false, tag_audio_events: false },
    },
  },
];

// ─── 3D models ───────────────────────────────────────────────────────────────
// Text or image to a 3D model (GLB). Tripo's own API runs them when
// TRIPO_API_KEY is set (lib/tripo), with these fal listings as the fallback;
// both charge the same Tripo credits. P2 makes clean, game-ready topology
// (quads optional); H3.1 makes more detail for less.
const TRIPO_COMMON = ['face_limit', 'texture', 'pbr', 'texture_quality', 'auto_size', 'model_seed', 'texture_seed'];
const threeDInputs = (qualities, extra = {}) => ({
  texture: { name: 'texture', title: 'Texture', type: 'boolean', default: true },
  pbr: { name: 'pbr', title: 'PBR materials', type: 'boolean', default: true, description: 'Metallic, roughness and normal maps; turns texture on.' },
  texture_quality: { name: 'texture_quality', title: 'Texture quality', type: 'string', enum: qualities, default: 'standard' },
  face_limit: { name: 'face_limit', title: 'Max faces', type: 'int', description: 'Empty = automatic.' },
  auto_size: { name: 'auto_size', title: 'Real-world size (metres)', type: 'boolean', default: false },
  ...extra,
});
const P2_INPUTS = threeDInputs(['fast', 'standard', 'detailed', 'extreme'], {
  quad: { name: 'quad', title: 'Quad mesh', type: 'boolean', default: false },
});
const H31_INPUTS = threeDInputs(['standard', 'detailed'], {
  geometry_quality: { name: 'geometry_quality', title: 'Geometry', type: 'string', enum: ['standard', 'detailed'], default: 'standard' },
});

export const threeDModels = [
  {
    id: 'tripo-p2-text',
    name: 'Tripo P2 (text to 3D)',
    endpoint: 'tripo-p2-text',
    family: 'tripo',
    provider: 'tripo',
    provider_name: 'Tripo',
    mode: 'text',
    description: 'Clean, game-ready topology; optional quad mesh. $1.00 bare, $1.10 textured.',
    inputs: { prompt, ...P2_INPUTS },
    fal: { id: 'tripo3d/p2/text-to-3d', fields: ['prompt', 'negative_prompt', 'quad', ...TRIPO_COMMON] },
  },
  {
    id: 'tripo-p2-image',
    name: 'Tripo P2 (image to 3D)',
    endpoint: 'tripo-p2-image',
    family: 'tripo',
    provider: 'tripo',
    provider_name: 'Tripo',
    mode: 'image',
    hasPrompt: false,
    description: 'Clean, game-ready topology from one image; optional quad mesh. $1.00 bare, $1.10 textured.',
    inputs: { ...P2_INPUTS },
    fal: { id: 'tripo3d/p2/image-to-3d', fields: ['image_url', 'quad', ...TRIPO_COMMON] },
  },
  {
    id: 'tripo-h31-text',
    name: 'Tripo H3.1 (text to 3D)',
    endpoint: 'tripo-h31-text',
    family: 'tripo',
    provider: 'tripo',
    provider_name: 'Tripo',
    mode: 'text',
    description: 'High-detail model from text. $0.10 bare, $0.20 textured.',
    inputs: { prompt, ...H31_INPUTS },
    fal: { id: 'tripo3d/h3.1/text-to-3d', fields: ['prompt', 'negative_prompt', 'geometry_quality', ...TRIPO_COMMON] },
  },
  {
    id: 'tripo-h31-image',
    name: 'Tripo H3.1 (image to 3D)',
    endpoint: 'tripo-h31-image',
    family: 'tripo',
    provider: 'tripo',
    provider_name: 'Tripo',
    mode: 'image',
    hasPrompt: false,
    description: 'High-detail model from one image. $0.20 bare, $0.30 textured.',
    inputs: { ...H31_INPUTS },
    fal: { id: 'tripo3d/h3.1/image-to-3d', fields: ['image_url', 'geometry_quality', ...TRIPO_COMMON] },
  },
];

// Auto-rig for a model made above. Tripo's own rigging runs it (lib/tripo,
// with Mixamo/Unity/Unreal/VRM skeletons); Meshy rigging on fal is the backup,
// with its own skeleton. The route fills model_url from the source model.
// Rig check, animation and export are Tripo-only (lib/tripo TRIPO_TOOLS).
export const threeDToolModels = [
  {
    id: 'tripo-rig',
    name: 'Auto-rig',
    endpoint: 'tripo-rig',
    family: 'tripo',
    provider: 'tripo',
    provider_name: 'Tripo',
    hasPrompt: false,
    description: 'Adds a skeleton to a 3D model. $0.25 on Tripo; $0.80 on the Meshy backup.',
    inputs: {},
    fal: { id: 'fal-ai/meshy/rigging', fields: ['model_url', 'height_meters'], defaults: { height_meters: 1.7 } },
  },
];

// Every model the fal gateway may run, keyed by endpoint.
export const gatewayModels = Object.fromEntries(
  [...t2iModels, ...i2iModels, ...t2vModels, ...i2vModels, ...referenceModels, ...v2vModels, ...lipsyncModels, ...translateModels, ...recastModels, ...reshootModels, ...audioModels, ...utilityModels, ...stageModels, ...threeDModels, ...threeDToolModels]
    .map((m) => [m.endpoint, m]),
);

// Higgsfield-only models run on the optional Higgsfield backend
// (lib/higgsfield, HIGGSFIELD_API_KEY/SECRET). They join the studio pickers only
// when NEXT_PUBLIC_HIGGSFIELD_MODELS=1, after gatewayModels above is built, so
// they never reach the fal gateway. Restyle needs a preset_id the Video Studio
// can't pick, so it stays out of the pickers.
if (process.env.NEXT_PUBLIC_HIGGSFIELD_MODELS === '1') {
  t2iModels.push(...higgsfieldT2iModels);
  i2iModels.push(...higgsfieldI2iModels);
  t2vModels.push(...higgsfieldT2vModels);
  v2vModels.push(...higgsfieldV2vModels.filter((m) => m.id !== 'hf-genjutsu-restyle'));
  recastModels.push(...higgsfieldRecastModels);
}

// Trusted-face image models on the BytePlus backend (see bytePlusModels.js), in
// the Image Studio picker only when NEXT_PUBLIC_BYTEPLUS_MODELS=1.
if (process.env.NEXT_PUBLIC_BYTEPLUS_MODELS === '1') {
  t2iModels.push(...bytePlusT2iModels);
}

export const getModelById = (id) => t2iModels.find(m => m.id === id);

export const getAspectRatiosForModel = (modelId) => {
  const model = getModelById(modelId);
  if (!model) return ['1:1'];

  const arInput = model.inputs?.aspect_ratio;
  if (arInput && arInput.enum) {
    return arInput.enum;
  }

  return ['1:1', '16:9', '9:16', '4:3', '3:2', '21:9'];
};


// Video Studio's text-to-video picker also lists the reference models.
export const videoStudioT2vModels = [...t2vModels, ...referenceModels];
export const getVideoModelById = (id) => videoStudioT2vModels.find(m => m.id === id);
export const isReferenceVideoModel = (id) => referenceModels.some(m => m.id === id);

export const getAspectRatiosForVideoModel = (modelId) => {
  const model = getVideoModelById(modelId);
  if (!model) return ['16:9'];
  const arInput = model.inputs?.aspect_ratio;
  if (arInput && arInput.enum) return arInput.enum;
  return ['16:9', '9:16', '1:1'];
};

export const getDurationsForModel = (modelId) => {
  const model = getVideoModelById(modelId);
  if (!model) return [5];
  const durInput = model.inputs?.duration;
  if (durInput && durInput.enum) return durInput.enum;
  if (durInput) return [durInput.default || 5];
  return [];
};

export const getResolutionsForVideoModel = (modelId) => {
  const model = getVideoModelById(modelId);
  if (!model) return [];
  const resInput = model.inputs?.resolution;
  if (resInput && resInput.enum) return resInput.enum;
  return [];
};
export const getI2IModelById = (id) => i2iModels.find(m => m.id === id);
export const getI2VModelById = (id) => i2vModels.find(m => m.id === id);

export const getMaxImagesForI2VModel = (modelId) => {
    const model = getI2VModelById(modelId);
    if (!model) return 1;
    if (model.maxImages) return model.maxImages;
    if (model.lastImageField) return 2;
    return 1;
};

export const getAspectRatiosForI2IModel = (modelId) => {
    const model = getI2IModelById(modelId);
    if (!model) return ['1:1'];
    if (model.inputs && model.inputs.aspect_ratio && model.inputs.aspect_ratio.enum) return model.inputs.aspect_ratio.enum;
    return ['1:1', '16:9', '9:16'];
};

export const getAspectRatiosForI2VModel = (modelId) => {
    const model = getI2VModelById(modelId);
    if (!model) return ['16:9'];
    if (model.inputs && model.inputs.aspect_ratio && model.inputs.aspect_ratio.enum) return model.inputs.aspect_ratio.enum;
    return ['16:9', '9:16', '1:1'];
};

export const getDurationsForI2VModel = (modelId) => {
    const model = getI2VModelById(modelId);
    if (!model) return [];
    const dur = model.inputs && model.inputs.duration;
    if (!dur) return [];
    if (dur.enum) return dur.enum;
    if (dur.minValue !== undefined && dur.maxValue !== undefined && dur.step) {
        const vals = [];
        for (let v = dur.minValue; v <= dur.maxValue; v += dur.step) vals.push(v);
        return vals;
    }
    if (dur.default) return [dur.default];
    return [];
};

export const getResolutionsForI2VModel = (modelId) => {
    const model = getI2VModelById(modelId);
    if (!model) return [];
    const res = model.inputs && model.inputs.resolution;
    if (res && res.enum) return res.enum;
    return [];
};

// Effect-style models declare `inputs.name` as an enum of effect types.
export const getEffectsForI2VModel = (modelId) => {
    const model = getI2VModelById(modelId);
    return model?.inputs?.name?.enum || [];
};

export const getDefaultEffectForI2VModel = (modelId) => {
    const model = getI2VModelById(modelId);
    return model?.inputs?.name?.default || null;
};

export const getModesForModel = (modelId) => {
    const model = [...t2vModels, ...i2vModels].find(m => m.id === modelId);
    if (!model) return [];
    const modeInput = model.inputs?.mode;
    if (modeInput?.enum) return modeInput.enum;
    return [];
};

export const getResolutionsForI2IModel = (modelId) => {
    const model = getI2IModelById(modelId);
    if (!model) return [];
    if (model.inputs?.resolution?.enum) return model.inputs.resolution.enum;
    if (model.inputs?.quality?.enum) return model.inputs.quality.enum;
    return [];
};

export const getEffectsForI2IModel = (modelId) => {
    const model = getI2IModelById(modelId);
    return model?.inputs?.name?.enum || [];
};

export const getDefaultEffectForI2IModel = (modelId) => {
    const model = getI2IModelById(modelId);
    return model?.inputs?.name?.default || null;
};

// Returns the payload field name for quality/resolution for a t2i model ('resolution', 'quality', or null)
export const getQualityFieldForModel = (modelId) => {
    const model = getModelById(modelId);
    if (!model) return null;
    if (model.inputs?.resolution) return 'resolution';
    if (model.inputs?.quality) return 'quality';
    return null;
};

// Returns quality/resolution options for a t2i model
export const getResolutionsForModel = (modelId) => {
    const model = getModelById(modelId);
    if (!model) return [];
    if (model.inputs?.resolution?.enum) return model.inputs.resolution.enum;
    if (model.inputs?.quality?.enum) return model.inputs.quality.enum;
    return [];
};

// Returns the payload field name for quality/resolution for an i2i model ('resolution', 'quality', or null)
export const getQualityFieldForI2IModel = (modelId) => {
    const model = getI2IModelById(modelId);
    if (!model) return null;
    if (model.inputs?.resolution) return 'resolution';
    if (model.inputs?.quality) return 'quality';
    return null;
};

// Returns the maximum number of images an i2i model accepts (defaults to 1)
export const getMaxImagesForI2IModel = (modelId) => {
    const model = getI2IModelById(modelId);
    return model?.maxImages || 1;
};


export const getLipSyncModelById = (id) => lipsyncModels.find(m => m.id === id);

export const getResolutionsForLipSyncModel = (id) => {
  const model = lipsyncModels.find(m => m.id === id);
  return model?.inputs?.resolution?.enum || [];
};

export const imageLipSyncModels = lipsyncModels.filter(m => m.category === 'image');
export const videoLipSyncModels = lipsyncModels.filter(m => m.category === 'video');

export const getV2VModelById = (id) => v2vModels.find(m => m.id === id);

export const getRecastModelById = (id) => recastModels.find(m => m.id === id);

export const getAspectRatiosForRecastModel = (id) => {
  const model = recastModels.find(m => m.id === id);
  return model?.inputs?.aspect_ratio?.enum || [];
};



export const getAudioModelById = (id) => audioModels.find(m => m.id === id);

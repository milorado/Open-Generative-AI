// Models that only run on the BytePlus ModelArk backend (lib/byteplus).
//
// Seedance 2.5 / 2.0 on BytePlus refuse reference images and videos with faces
// they take for real people (error *.PrivacyInformation), and they often take
// AI-made characters for real people too. BytePlus trusts face-containing
// ORIGINAL outputs from the same account for 30 days — Seedream 5.0
// lite/pro/flash text-to-image images, Seedance videos and their last frames —
// so characters meant for Seedance on BytePlus should be made here, by text
// only (edits of an uploaded photo are not on the trusted list).
// Source: https://ai.byteplus.com/ark/region:ap-southeast-1/docs/seedance-portrait-asset-guide
//
// Shown in the Image Studio picker when NEXT_PUBLIC_BYTEPLUS_MODELS=1.

const prompt = { name: 'prompt', title: 'Prompt', type: 'string' };
const RATIOS = ['9:16', '1:1', '16:9', '4:3', '3:4', '3:2', '2:3', '21:9'];

// Seedream 5.0 pro / flash at the 1.5K tier (same price as 1K, under 2.61 MP),
// from the image generation API reference.
const SIZES_1_5K = {
  '1:1': '1536x1536', '4:3': '1792x1344', '3:4': '1344x1792', '16:9': '2048x1152',
  '9:16': '1152x2048', '3:2': '1872x1248', '2:3': '1248x1872', '21:9': '2352x1008',
};

export const bytePlusT2iModels = [
  {
    id: 'bp-seedream-5-pro',
    name: 'Seedream 5 Pro · trusted face (BytePlus)',
    endpoint: 'bp-seedream-5-pro',
    family: 'seedream',
    provider: 'bytedance',
    provider_name: 'ByteDance (BytePlus)',
    description: 'Characters Seedance on BytePlus accepts as inputs for 30 days. $0.045 per image.',
    inputs: { prompt, aspect_ratio: { name: 'aspect_ratio', title: 'Aspect Ratio', type: 'string', enum: RATIOS, default: '9:16' } },
    bp: { model: 'dola-seedream-5-0-pro-260628', sizes: SIZES_1_5K, usd: 0.045 },
  },
  {
    id: 'bp-seedream-5-flash',
    name: 'Seedream 5 Flash · trusted face (BytePlus)',
    endpoint: 'bp-seedream-5-flash',
    family: 'seedream',
    provider: 'bytedance',
    provider_name: 'ByteDance (BytePlus)',
    description: 'Cheaper trusted-face drafts for Seedance on BytePlus. $0.018 per image.',
    inputs: { prompt, aspect_ratio: { name: 'aspect_ratio', title: 'Aspect Ratio', type: 'string', enum: RATIOS, default: '9:16' } },
    bp: { model: 'dola-seedream-5-0-flash-260915', sizes: SIZES_1_5K, usd: 0.018 },
  },
];

export const bytePlusGatewayModels = Object.fromEntries(bytePlusT2iModels.map((m) => [m.endpoint, m]));

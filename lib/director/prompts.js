// Prompt assembly for the director (/api/director): picks the guidance that fits
// the target model, builds the Messages API request, and reads the reply.
// Pure functions only — the route does the fetch, tests run without network.

import {
    gatewayModels,
    t2iModels,
    i2iModels,
    t2vModels,
    i2vModels,
    referenceModels,
    recastModels,
    reshootModels,
    stageModels,
    v2vModels,
    lipsyncModels,
    audioModels,
    threeDModels,
} from 'studio/src/models.js';
import { presets } from 'studio/src/presets/presets.js';
import * as G from './guidance.js';
import { CLAUDE_MODEL, anthropicHeaders } from '../anthropic.js';

export { ANTHROPIC_URL } from '../anthropic.js';
export const DIRECTOR_MODEL = CLAUDE_MODEL;
export const MAX_PROMPT_CHARS = 6000;

const inList = (list, endpoint) => list.some((m) => m.endpoint === endpoint);

// Which guidance a target model gets, or null when it takes no prompt.
//   { family: 'video' | 'image' | 'audio', blocks: [guidance strings] }
export function directorProfile(endpoint) {
    const model = Object.hasOwn(gatewayModels, endpoint) ? gatewayModels[endpoint] : null;
    if (!model || model.hasPrompt === false) return null;
    const family = model.family || '';

    if (inList(recastModels, endpoint)) {
        return { family: 'video', blocks: [G.VIDEO, G.RECAST] };
    }
    if (inList(reshootModels, endpoint)) {
        return { family: 'video', blocks: [G.VIDEO, G.RESHOOT] };
    }
    if (inList(t2vModels, endpoint) || inList(i2vModels, endpoint) || inList(referenceModels, endpoint)) {
        const blocks = [G.VIDEO, G.PERFORMANCE];
        if (family.startsWith('seedance')) blocks.push(G.SEEDANCE);
        else if (family.startsWith('kling')) blocks.push(G.KLING);
        else if (family.startsWith('wan')) blocks.push(G.WAN);
        if (!model.fal.fields.some((f) => f === 'generate_audio' || f === 'audio')) blocks.push(G.SILENT);
        return { family: 'video', blocks };
    }
    if (inList(t2iModels, endpoint) || inList(i2iModels, endpoint)) {
        const blocks = [G.IMAGE];
        if (inList(i2iModels, endpoint)) blocks.push(G.EDIT);
        if (family === 'gpt-image') blocks.push(G.GPT_IMAGE);
        return { family: 'image', blocks };
    }
    if (inList(stageModels, endpoint)) {
        return { family: 'image', blocks: [G.IMAGE] };
    }
    if (inList(threeDModels, endpoint)) {
        return { family: 'image', blocks: [G.THREE_D] };
    }
    // Models that speak the prompt word for word get voice-script guidance.
    if (model.scriptPrompt) {
        return { family: 'audio', blocks: [G.TTS] };
    }
    if (inList(lipsyncModels, endpoint)) {
        return { family: 'video', blocks: [G.VIDEO, G.PERFORMANCE, G.AUDIO_DRIVEN] };
    }
    if (inList(v2vModels, endpoint)) {
        return { family: 'audio', blocks: [G.FOLEY] };
    }
    if (inList(audioModels, endpoint)) {
        if (endpoint.includes('music') || model.family === 'ace-step') return { family: 'audio', blocks: [G.MUSIC] };
        if (endpoint.includes('sfx')) return { family: 'audio', blocks: [G.SFX] };
        return { family: 'audio', blocks: [G.TTS] };
    }
    return null;
}

// The system prompt depends only on the model's guidance profile, so it stays
// byte-stable (and cacheable) across requests for the same kind of model.
export function buildDirectorSystemPrompt(endpoint) {
    const profile = directorProfile(endpoint);
    if (!profile) throw new Error(`${endpoint} takes no prompt`);
    const base = profile.family === 'audio' ? [G.CORE] : [G.CORE, G.VISUAL];
    return [...base, ...profile.blocks, G.OUTPUT].join('\n\n');
}

// How a preset's media reach the model, so the rewrite keeps the references.
function describeMedia(preset) {
    const media = preset.media || [];
    if (!media.length) return null;
    let imageIndex = 0;
    return media.map((m) => {
        if (m.maps === 'images_list' && preset.kind === 'reference') {
            imageIndex += 1;
            return `@Image${imageIndex} = ${m.label}`;
        }
        if (m.maps === 'image_url' && preset.kind === 'i2v') return `start frame = ${m.label}`;
        if (m.maps === 'last_image') return `end frame = ${m.label}`;
        return `${m.accept} input = ${m.label}`;
    }).join('; ');
}

function describeSettings(settings = {}) {
    const entries = Object.entries(settings);
    if (!entries.length) return null;
    return entries.map(([k, v]) => `${k}: ${v}${k === 'duration' ? 's' : ''}`).join(', ');
}

// The per-request context the director needs alongside the draft.
export function buildDirectorUserMessage({ prompt, model, preset }) {
    const info = gatewayModels[model];
    const lines = [`Target model: ${info.name} (${model}).`];
    if (preset) {
        lines.push(`Preset: ${preset.name} — ${preset.description}`);
        const media = describeMedia(preset);
        if (media) lines.push(`Inputs the model receives with the prompt: ${media}.`);
        const settings = describeSettings(preset.settings);
        if (settings) lines.push(`Run settings (fixed — keep the prompt consistent with them): ${settings}.`);
    }
    lines.push('', 'Rewrite this draft prompt:', '<draft>', prompt, '</draft>');
    return lines.join('\n');
}

// Validates the route's JSON body. Returns { error } or { prompt, model, preset }.
export function validateDirectorInput(body) {
    if (!body || typeof body !== 'object') return { error: 'Expected a JSON object' };
    const { prompt, model, preset_id: presetId } = body;
    if (typeof prompt !== 'string' || !prompt.trim()) return { error: 'prompt is required' };
    if (prompt.length > MAX_PROMPT_CHARS) return { error: `prompt is longer than ${MAX_PROMPT_CHARS} characters` };
    if (typeof model !== 'string' || !Object.hasOwn(gatewayModels, model)) return { error: 'model is not in the catalog' };
    if (!directorProfile(model)) return { error: `${model} takes no prompt` };
    let preset = null;
    if (presetId !== undefined && presetId !== null && presetId !== '') {
        preset = presets.find((p) => p.id === presetId) || null;
        if (!preset) return { error: 'unknown preset_id' };
    }
    return { prompt: prompt.trim(), model, preset };
}

export function buildDirectorRequest({ prompt, model, preset }) {
    return {
        headers: anthropicHeaders(),
        body: {
            model: DIRECTOR_MODEL,
            max_tokens: 16000,
            // A focused rewrite: moderate thinking keeps it quick.
            output_config: { effort: 'medium' },
            fallbacks: 'default',
            system: [{ type: 'text', text: buildDirectorSystemPrompt(model), cache_control: { type: 'ephemeral' } }],
            messages: [{ role: 'user', content: buildDirectorUserMessage({ prompt, model, preset }) }],
        },
    };
}

export class DirectorError extends Error {
    constructor(message, status) {
        super(message);
        this.status = status;
    }
}

// Pulls the rewritten prompt out of a Messages API response body.
export function parseDirectorResponse(data) {
    if (data?.stop_reason === 'refusal') {
        throw new DirectorError('The director declined to rewrite this prompt.', 422);
    }
    const text = (data?.content || [])
        .filter((block) => block.type === 'text')
        .map((block) => block.text)
        .join('')
        .trim();
    const cleaned = stripWrapping(text);
    if (!cleaned) throw new DirectorError('The director returned an empty prompt.', 502);
    if (data?.stop_reason === 'max_tokens') throw new DirectorError('The director ran out of room before finishing.', 502);
    return cleaned;
}

// Defensive cleanup in case the model wraps the prompt despite instructions.
export function stripWrapping(text) {
    let out = text.trim();
    const fenced = out.match(/^```[a-zA-Z]*\n([\s\S]*?)\n```$/);
    if (fenced) out = fenced[1].trim();
    const tagged = out.match(/^<(prompt|draft)>\n?([\s\S]*?)\n?<\/\1>$/);
    if (tagged) out = tagged[2].trim();
    return out;
}

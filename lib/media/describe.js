// Describes what happens in a clip, in words a video model can re-create:
// Re-shoot's "from frame" mode animates a re-angled first frame and needs the
// clip's action as text (MiniMax H3 image-to-video takes no video). A few
// frames go to Claude (about a cent per clip); the camera is left out on
// purpose, since the new angle comes from the frame.

import { downloadSource, probeRemote } from '../clipping/source.js';
import { cleanup, makeTempDir } from './ffmpeg.js';
import { extractFrames } from '../qc/review.js';
import { CLAUDE_MODEL, anthropicHeaders, textOf, AnthropicError } from '../anthropic.js';
import { meteredMessages } from '../spend/metered.js';

export const DESCRIBE_FRAMES = 8;
const MAX_INPUT_BYTES = 500 * 1024 * 1024;
const MAX_CHARS = 900;

export const ACTION_SYSTEM = `You watch frames sampled in order from one short video clip and write what happens in it, so a video model can re-create the same action from a different camera position.

Write one paragraph of 50–100 words, present tense:
- who is in the clip, with the visible details that identify them (clothing, hair, build), and anyone or anything they act on;
- exactly what each person does, in order, with the pace and rhythm of repeated movements; name the activity plainly when it is recognisable (for example "gives CPR chest compressions", "pours coffee", "ties a shoelace");
- body positions (standing, kneeling, lying on their back or front, on a floor or a table) only as the frames clearly show them; look at the whole sequence before deciding;
- the setting, props and lighting in a few words.
Never mention the camera, framing, shot size, angle, lens or cuts. No names, no guesses about identity, no on-screen text, no lists or headings. Describe only what the frames show.`;

export function buildActionRequest(frames, meta = {}) {
    const content = [{ type: 'text', text: `${frames.length} frames from one ${meta.duration ? `${Math.round(meta.duration * 10) / 10} s ` : ''}clip, in order:` }];
    for (const f of frames) {
        content.push({ type: 'text', text: `Frame ${f.index + 1}: ${f.label}` });
        content.push({ type: 'image', source: { type: 'base64', media_type: f.media_type, data: f.data } });
    }
    content.push({ type: 'text', text: 'Describe the action.' });
    return {
        headers: anthropicHeaders(),
        body: {
            model: CLAUDE_MODEL,
            max_tokens: 600,
            output_config: { effort: 'medium' },
            fallbacks: 'default',
            system: ACTION_SYSTEM,
            messages: [{ role: 'user', content }],
        },
    };
}

/** The reply as one clean paragraph; throws when it is unusable. */
export function parseActionReply(data) {
    if (data?.stop_reason === 'refusal') throw new AnthropicError('Claude declined to describe this clip', 422);
    const text = textOf(data).replace(/\s+/g, ' ').trim();
    if (!text) throw new AnthropicError('Claude returned no description', 502);
    return text.slice(0, MAX_CHARS);
}

/**
 * describeAction(url, { apiKey, send }) -> { action, usage }
 * send(request) replaces the Messages API call (tests).
 */
export async function describeAction(url, { apiKey, send, timeoutMs = 90_000 } = {}) {
    const meta = await probeRemote(url);
    const dir = await makeTempDir('studio-describe-');
    try {
        const { file } = await downloadSource(url, dir, { maxBytes: MAX_INPUT_BYTES });
        const frames = await extractFrames(file, meta, dir, { count: DESCRIBE_FRAMES });
        if (frames.length < 2) throw new AnthropicError('Could not read enough frames from the clip', 422);
        const request = buildActionRequest(frames, meta);
        const data = send
            ? await send(request)
            : await meteredMessages({ feature: 'describe', apiKey, headers: request.headers, body: request.body, timeoutMs, label: 'clip describer' });
        return { action: parseActionReply(data), usage: data?.usage ? { input_tokens: data.usage.input_tokens, output_tokens: data.usage.output_tokens } : undefined };
    } finally {
        await cleanup(dir);
    }
}

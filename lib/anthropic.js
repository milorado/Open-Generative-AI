// Shared plumbing for server-side Claude calls (Messages API over fetch, no SDK).
// Used by the prompt director (/api/director) and the storyboard planner
// (/api/storyboard). The key stays on the server (ANTHROPIC_API_KEY).

export const CLAUDE_MODEL = 'claude-opus-5-5';
export const ANTHROPIC_URL = 'https://api.anthropic.com/v1/messages';
export const ANTHROPIC_VERSION = '2023-06-01';
// Refusals are re-run server-side on Anthropic's recommended fallback model
// (`fallbacks: 'default'` in the body pairs with this beta).
export const FALLBACK_BETA = 'server-side-fallback-2026-07-01';

export function anthropicHeaders() {
    return {
        'content-type': 'application/json',
        'anthropic-version': ANTHROPIC_VERSION,
        'anthropic-beta': FALLBACK_BETA,
    };
}

// `status` is the HTTP status our route should answer with.
export class AnthropicError extends Error {
    constructor(message, status) {
        super(message);
        this.status = status;
    }
}

// Busy/rate-limited is worth retrying; anything else (including a rejected
// key) is the server's problem, not the caller's. 503 is kept for "no key
// configured", which the studio uses to hide Claude features.
const upstreamStatus = (status) => (status === 429 || status === 529 ? 429 : 502);

// Joins the text blocks of a Messages API response.
export function textOf(message) {
    return (message?.content || [])
        .filter((block) => block.type === 'text')
        .map((block) => block.text)
        .join('')
        .trim();
}

// Rebuilds a Message object from streamed events (message_start,
// content_block_*, message_delta, …). A server-side fallback arrives as an
// ordinary `fallback` content block, so it needs no special handling here.
export function createStreamAccumulator() {
    let message = null;
    let done = false;
    return {
        push(event) {
            switch (event?.type) {
                case 'message_start':
                    message = { ...event.message, content: [] };
                    break;
                case 'content_block_start':
                    if (message) message.content[event.index] = { ...event.content_block };
                    break;
                case 'content_block_delta': {
                    const block = message?.content[event.index];
                    const d = event.delta || {};
                    if (!block) break;
                    if (d.type === 'text_delta') block.text = (block.text || '') + d.text;
                    else if (d.type === 'thinking_delta') block.thinking = (block.thinking || '') + d.thinking;
                    else if (d.type === 'signature_delta') block.signature = d.signature;
                    else if (d.type === 'input_json_delta') block.partial_json = (block.partial_json || '') + d.partial_json;
                    break;
                }
                case 'message_delta':
                    if (message) {
                        Object.assign(message, event.delta || {});
                        if (event.usage) message.usage = { ...message.usage, ...event.usage };
                    }
                    break;
                case 'message_stop':
                    done = true;
                    break;
                case 'error': {
                    const type = event.error?.type;
                    const busy = type === 'overloaded_error' || type === 'rate_limit_error';
                    throw new AnthropicError(event.error?.message || 'Claude stream failed', busy ? 429 : 502);
                }
                default:
                    break; // ping and future event types
            }
        },
        get done() {
            return done;
        },
        message() {
            return message;
        },
    };
}

// Splits an SSE text buffer into complete events. Returns { events, rest }.
export function parseSSE(buffer) {
    const events = [];
    const parts = buffer.replace(/\r\n/g, '\n').split('\n\n');
    const rest = parts.pop();
    for (const part of parts) {
        const data = part
            .split('\n')
            .filter((line) => line.startsWith('data:'))
            .map((line) => line.slice(5).replace(/^ /, ''))
            .join('\n');
        if (data) events.push(JSON.parse(data));
    }
    return { events, rest };
}

async function readStream(response) {
    const acc = createStreamAccumulator();
    const decoder = new TextDecoder();
    const reader = response.body.getReader();
    let buffer = '';
    for (;;) {
        const { value, done } = await reader.read();
        if (value) buffer += decoder.decode(value, { stream: true });
        const parsed = parseSSE(done ? `${buffer}\n\n` : buffer);
        buffer = parsed.rest;
        for (const event of parsed.events) acc.push(event);
        if (done) break;
    }
    if (!acc.done || !acc.message()) throw new AnthropicError('The Claude stream ended early', 502);
    return acc.message();
}

// POSTs a Messages API request and returns the response Message (streamed
// when body.stream is set — use that for long calls so no HTTP timeout hits
// while the model works). Throws AnthropicError with the status to answer.
export async function sendMessages({ apiKey, headers = anthropicHeaders(), body, timeoutMs, label = 'Claude' }) {
    const signal = AbortSignal.timeout(timeoutMs);
    const fail = (error) => {
        if (error instanceof AnthropicError) return error;
        const timedOut = error?.name === 'TimeoutError';
        return new AnthropicError(timedOut ? `The ${label} timed out` : `Could not reach the ${label}`, timedOut ? 504 : 502);
    };

    let response;
    try {
        response = await fetch(ANTHROPIC_URL, {
            method: 'POST',
            headers: { ...headers, 'x-api-key': apiKey },
            body: JSON.stringify(body),
            signal,
        });
    } catch (error) {
        throw fail(error);
    }

    if (!response.ok) {
        const data = await response.json().catch(() => null);
        const message = data?.error?.message || `${label.charAt(0).toUpperCase()}${label.slice(1)} request failed (${response.status})`;
        throw new AnthropicError(message, upstreamStatus(response.status));
    }

    // From here on the reply has started, so Anthropic may bill it even if it
    // breaks off: `billed` tells the spend ledger to keep its estimate.
    try {
        if (body.stream) return await readStream(response);
        const data = await response.json();
        if (!data) throw new AnthropicError(`The ${label} returned no response`, 502);
        return data;
    } catch (error) {
        throw Object.assign(fail(error), { billed: true });
    }
}

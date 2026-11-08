import { NextResponse } from 'next/server';
import { AnthropicError, sendMessages } from '@/lib/anthropic';
import {
  UgcError,
  buildRepairRequest,
  buildScriptsRequest,
  keepHonest,
  parseScriptsReply,
  validateScriptsInput,
} from '@/lib/ugc/writer';

// UGC script writer: Claude turns a product brief into short ad scripts with
// alternative hooks, under the honesty rules in lib/ugc/writer.js.
//   GET  -> { available }  (is a key configured?)
//   POST { brief } -> { scripts, notes }  (shapes in packages/studio/src/ugc.js)
// Scripts that break a blocking rule get one repair round; any still breaking
// it are dropped and the notes say so. The key stays on the server.

export const runtime = 'nodejs';
export const maxDuration = 300;

const CALL_TIMEOUT_MS = 140_000;
const DEADLINE_MS = 290_000;

export async function GET() {
  return NextResponse.json({ available: Boolean(process.env.ANTHROPIC_API_KEY) });
}

export async function POST(request) {
  const started = Date.now();
  let body;
  try {
    body = await request.json();
  } catch {
    return NextResponse.json({ error: 'Expected a JSON body' }, { status: 400 });
  }
  const input = validateScriptsInput(body);
  if (input.error) return NextResponse.json({ error: input.error }, { status: 400 });
  const { brief } = input;

  const apiKey = process.env.ANTHROPIC_API_KEY;
  if (!apiKey) return NextResponse.json({ error: 'ANTHROPIC_API_KEY is not configured on the server' }, { status: 503 });

  const call = async ({ headers, body: payload }) => {
    const timeoutMs = Math.min(CALL_TIMEOUT_MS, DEADLINE_MS - (Date.now() - started));
    if (timeoutMs < 10_000) throw new AnthropicError('The script writer timed out', 504);
    const data = await sendMessages({ apiKey, headers, body: payload, timeoutMs, label: 'script writer' });
    return parseScriptsReply(data, brief);
  };

  try {
    let reply = await call(buildScriptsRequest(brief));
    if (reply.errors.length) reply = await call(buildRepairRequest(brief, reply.text, reply.errors));
    const { scripts, dropped } = keepHonest(reply.scripts, brief);
    if (!scripts.length) return NextResponse.json({ error: 'No script passed the honesty rules; add claims or reviews to the brief and try again.', errors: reply.errors }, { status: 422 });
    const notes = [reply.notes, dropped ? `${dropped} script${dropped > 1 ? 's' : ''} broke the honesty rules twice and ${dropped > 1 ? 'were' : 'was'} dropped.` : '']
      .filter(Boolean).join(' ');
    return NextResponse.json({ scripts, notes });
  } catch (error) {
    if (error instanceof AnthropicError || error instanceof UgcError) {
      return NextResponse.json({ error: error.message }, { status: error.status });
    }
    throw error;
  }
}

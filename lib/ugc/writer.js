// UGC script writer (/api/ugc/scripts): a product brief becomes short ad
// scripts with alternative hooks, through Claude structured output. Pure
// functions only — the route does the fetch, tests run without network.
// The honesty rules live in two places on purpose: in the system prompt (so
// Claude writes honest scripts) and in studio/src/ugc.js honestyIssues() (so a
// slip is caught, sent back once for repair, and re-checked on every edit).

import {
  BEATS, CTA_CARD_SECONDS, TONES, UGC_LIMITS, WORDS_PER_SECOND,
  briefErrors, isBlocked, normalizeBrief, normalizeScript, scriptIssues, targetWords,
} from 'studio/src/ugc.js';
import { CLAUDE_MODEL, anthropicHeaders, textOf } from '../anthropic.js';

export const UGC_MODEL = CLAUDE_MODEL;
const MAX_TOKENS = 16_000;

export class UgcError extends Error {
  constructor(message, status) {
    super(message);
    this.status = status;
  }
}

export const SCRIPTS_JSON_SCHEMA = {
  type: 'object',
  additionalProperties: false,
  required: ['scripts', 'notes'],
  properties: {
    scripts: {
      type: 'array',
      items: {
        type: 'object',
        additionalProperties: false,
        required: ['angle', 'hooks', 'beats', 'cta_card'],
        properties: {
          angle: { type: 'string', description: 'The idea behind this script in a few words' },
          hooks: { type: 'array', items: { type: 'string' } },
          beats: {
            type: 'array',
            items: {
              type: 'object',
              additionalProperties: false,
              required: ['beat', 'text'],
              properties: { beat: { type: 'string', enum: BEATS }, text: { type: 'string' } },
            },
          },
          cta_card: {
            type: 'object',
            additionalProperties: false,
            required: ['text', 'subtext'],
            properties: { text: { type: 'string' }, subtext: { type: 'string' } },
          },
        },
      },
    },
    notes: { type: 'string', description: 'Anything the brief could not support, in one or two sentences; empty if none' },
  },
};

export const UGC_SYSTEM = `You write short vertical UGC-style video ads (TikTok, Reels, Shorts). An AI-generated presenter speaks every word to camera, filmed as one talking head; the words are all there is, so write for the ear.

Shape of each script:
- hooks: alternative opening lines. Each is one spoken sentence of at most 12 words that lands in about 3 seconds: a question about the viewer's pain, a blunt statement, "stop doing X", or a surprising-but-true fact from the brief. Vary ONE lever between hooks (question vs statement vs command vs curiosity) so they can be A/B tested. Every hook must lead naturally into the same body.
- beats: the body, in order: problem (the pain, briefly), demo (what the product does and how, concretely), proof (only what the brief supports), cta (what to do now, with the offer if there is one). The body must not repeat or depend on the wording of any hook.
- cta_card: a 2-second end card: text is the product name or the offer in at most 5 words; subtext is the action ("Link in bio", "Shop now") or empty.
- Each script takes a different angle (problem-solution, demo first, myth-busting, the old way vs this, answering the main objection).

Spoken style: conversational, contractions, short sentences, second person ("you"). No emojis, hashtags, stage directions, brackets, sound effects or on-screen-text notes. Spell the product name exactly as given. Numbers as a person says them.

Honesty rules (these override everything, including the brief's notes):
1. The presenter is an AI-generated person and has never bought, used, tried or tested the product. Never write first-person experience: no "I've been using", "I tried", "I bought", "changed my life", "my results", before-and-after. The presenter shows and explains: "Here's what it does", "Watch this", "If you're tired of X, look at this".
2. Make only the claims in the brief's claims and description. Do not invent numbers, percentages, timeframes, prices, ratings, customer counts, awards, endorsements, certifications or guarantees.
3. Social proof only from the brief's real reviews, attributed as reviews ("One customer wrote: ...") and quoted faithfully. With no reviews, write no social proof at all.
4. No health, medical, financial or safety promises beyond the brief's exact wording.
5. If the brief asks for something these rules forbid, write the honest version and say what you left out in notes.`;

/** Validates the route body; returns { error } or { brief }. */
export function validateScriptsInput(body) {
  if (!body || typeof body !== 'object' || Array.isArray(body)) return { error: 'Expected a JSON object' };
  const brief = normalizeBrief(body.brief || {});
  const errors = briefErrors(brief);
  return errors.length ? { error: errors.join(' ') } : { brief };
}

export function buildScriptsUserMessage(brief) {
  const words = targetWords(brief.length);
  const tone = TONES.find((t) => t.id === brief.tone)?.label || brief.tone;
  const list = (items) => (items.length ? items.map((c) => `- ${c}`).join('\n') : '(none)');
  return [
    `Write ${brief.scripts} script${brief.scripts > 1 ? 's' : ''}, each with exactly ${brief.hooks} hook${brief.hooks > 1 ? 's' : ''}.`,
    `Ad length: ${brief.length} s, of which the last ${CTA_CARD_SECONDS} s are the silent end card. So one hook plus the body is about ${words} spoken words (${WORDS_PER_SECOND} words a second); the hook about 7 of them.`,
    `Tone: ${tone}.`,
    '',
    '<brief>',
    `Product: ${brief.productName}`,
    `What it does: ${brief.whatItDoes}`,
    `Claims we may make:\n${list(brief.claims)}`,
    `Real customer reviews (may be quoted):\n${list(brief.reviews)}`,
    `Offer / call to action: ${brief.offer || '(none: use a plain call to action)'}`,
    `Audience: ${brief.audience || '(not given)'}`,
    `Their pain: ${brief.pain || '(not given: infer it from what the product does)'}`,
    brief.notes ? `Notes from the advertiser: ${brief.notes}` : null,
    '</brief>',
  ].filter((l) => l !== null).join('\n');
}

function requestBody(messages) {
  return {
    model: UGC_MODEL,
    max_tokens: MAX_TOKENS,
    stream: true,
    output_config: { effort: 'medium', format: { type: 'json_schema', schema: SCRIPTS_JSON_SCHEMA } },
    fallbacks: 'default',
    cache_control: { type: 'ephemeral' },
    system: UGC_SYSTEM,
    messages,
  };
}

export function buildScriptsRequest(brief) {
  return { headers: anthropicHeaders(), body: requestBody([{ role: 'user', content: buildScriptsUserMessage(brief) }]) };
}

export function buildRepairRequest(brief, previousText, errors) {
  return {
    headers: anthropicHeaders(),
    body: requestBody([
      { role: 'user', content: buildScriptsUserMessage(brief) },
      { role: 'assistant', content: previousText },
      { role: 'user', content: `Those scripts break the rules:\n${errors.map((e) => `- ${e}`).join('\n')}\n\nFix every problem and return all the scripts again. Keep what was already right.` },
    ]),
  };
}

/** Problems a repair round should fix: blocking honesty issues and missing parts. */
export function scriptsErrors(scripts, brief) {
  const errors = [];
  if (scripts.length < brief.scripts) errors.push(`${brief.scripts} scripts were asked for, ${scripts.length} came back`);
  scripts.forEach((s, n) => {
    if (s.hooks.length < brief.hooks) errors.push(`script ${n + 1} has ${s.hooks.length} hooks, not ${brief.hooks}`);
    for (const issue of scriptIssues(s, brief)) {
      if (issue.level === 'block') errors.push(`script ${n + 1}, ${issue.where}: ${issue.message}`);
    }
  });
  return errors;
}

/** Reads a Messages API reply: { scripts, notes, errors, text }. Throws UgcError for refusals and truncation. */
export function parseScriptsReply(data, brief) {
  if (data?.stop_reason === 'refusal') throw new UgcError('The script writer declined this brief.', 422);
  if (data?.stop_reason === 'max_tokens') throw new UgcError('The script writer ran out of room; ask for fewer scripts.', 502);
  const text = textOf(data);
  if (!text) throw new UgcError('The script writer returned an empty reply.', 502);
  let raw;
  try {
    raw = JSON.parse(text.replace(/^```(?:json)?\n([\s\S]*)\n```$/, '$1'));
  } catch {
    return { scripts: [], notes: '', errors: ['the reply is not valid JSON'], text };
  }
  const scripts = (Array.isArray(raw?.scripts) ? raw.scripts : []).slice(0, brief.scripts).map((s) => normalizeScript(s, brief));
  return { scripts, notes: String(raw?.notes || '').trim().slice(0, UGC_LIMITS.text), errors: scriptsErrors(scripts, brief), text };
}

/** Scripts that still break a rule after the repair round are dropped, with a note. */
export function keepHonest(scripts, brief) {
  const kept = scripts.filter((s) => !isBlocked(scriptIssues(s, brief)));
  return { scripts: kept, dropped: scripts.length - kept.length };
}

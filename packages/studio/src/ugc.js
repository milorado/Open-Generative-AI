// UGC Ads (components/UgcStudio.jsx, /api/ugc/scripts, lib/ugc/writer.js):
// a product brief becomes a few short ad scripts (Claude), an AI creator
// speaks them (HeyGen Avatar IV: one photo + a stock voice), and Assemble cuts
// hook + body + an end card into a 9:16 ad with speech captions and an
// "AI-generated" label. Pure: the brief, the script shape, the honesty check,
// timing, cost and the Assemble request are shared by the studio, the route
// and the tests.
//
// Each script has 3–5 hooks and one body. The hook is its own clip, so trying
// another hook costs one short clip (~$0.35) instead of a whole ad.

import { estimateCost } from './pricing.js';
import { HEYGEN_VOICES } from './models.js';

export const A_ROLL_MODEL = 'heygen-avatar-iv';
export const DEFAULT_VOICE = 'Brenda - UGC - 1.mp4';
export const TALKING_STYLES = ['expressive', 'stable'];
export const A_ROLL_RESOLUTION = '1080p';
export const AD_ASPECT = '9:16';
export const LENGTHS = [15, 20, 30];
export const DEFAULT_LENGTH = 20;
export const BEATS = ['problem', 'demo', 'proof', 'cta'];
export const TONES = [
  { id: 'friendly', label: 'Friendly' },
  { id: 'energetic', label: 'Energetic' },
  { id: 'calm', label: 'Calm expert' },
  { id: 'blunt', label: 'Blunt and funny' },
];
export const WORDS_PER_SECOND = 2.5; // natural spoken pace for short ads
export const CTA_CARD_SECONDS = 2;
export const UGC_LIMITS = {
  name: 80,
  text: 800,
  line: 200,
  lines: 12,
  scripts: { min: 1, max: 3, default: 2 },
  hooks: { min: 1, max: 5, default: 3 },
  hookWords: 16,
  beatText: 400,
  ctaText: 40,
};

export const ugcVoices = () => HEYGEN_VOICES;

const clean = (value, max) => String(value ?? '').replace(/[\u0000-\u001f\u007f]+/g, ' ').replace(/\s+/g, ' ').trim().slice(0, max);
const lines = (value) => (Array.isArray(value) ? value : String(value ?? '').split('\n'))
  .map((l) => clean(l, UGC_LIMITS.line))
  .filter(Boolean)
  .slice(0, UGC_LIMITS.lines);
const clampInt = (value, { min, max, default: fallback }) => {
  const n = Math.round(Number(value));
  return Number.isFinite(n) ? Math.min(max, Math.max(min, n)) : fallback;
};

/** The brief with every field present, trimmed and inside its limits. */
export function normalizeBrief(raw = {}) {
  return {
    productName: clean(raw.productName, UGC_LIMITS.name),
    whatItDoes: clean(raw.whatItDoes, UGC_LIMITS.text),
    claims: lines(raw.claims),
    reviews: lines(raw.reviews),
    offer: clean(raw.offer, UGC_LIMITS.line),
    audience: clean(raw.audience, UGC_LIMITS.line),
    pain: clean(raw.pain, UGC_LIMITS.line),
    tone: TONES.some((t) => t.id === raw.tone) ? raw.tone : TONES[0].id,
    length: LENGTHS.includes(Number(raw.length)) ? Number(raw.length) : DEFAULT_LENGTH,
    scripts: clampInt(raw.scripts, UGC_LIMITS.scripts),
    hooks: clampInt(raw.hooks, UGC_LIMITS.hooks),
    notes: clean(raw.notes, UGC_LIMITS.text),
  };
}

/** What is missing before scripts can be written. */
export function briefErrors(brief) {
  const errors = [];
  if (!brief.productName) errors.push('Name the product.');
  if (brief.whatItDoes.length < 15) errors.push('Say what the product does (a sentence or two).');
  return errors;
}

export const wordCount = (text) => (String(text || '').match(/[\p{L}\p{N}][\p{L}\p{N}'’-]*/gu) || []).length;
export const speakSeconds = (text) => wordCount(text) / WORDS_PER_SECOND;
/** Spoken words a script's hook + body should hold for an ad of `length` seconds. */
export const targetWords = (length) => Math.round((length - CTA_CARD_SECONDS) * WORDS_PER_SECOND);

// ── Honesty ────────────────────────────────────────────────────────────────
// The presenter is an AI-generated creator, so the ad must not pretend to be
// a customer: no "I bought / I've been using", no invented reviews, results,
// numbers or endorsements. "block" issues stop the clip from being made until
// the text is edited; "warn" issues are shown for a human check.

const TESTIMONIAL = [
  /\bI(?:\s+have|'ve|’ve)?\s+(?:been\s+)?(?:using|used|tried|bought|ordered|switched\s+to|started\s+using|tested)\b/i,
  /\b(?:changed|saved)\s+my\s+life\b/i,
  /\b(?:my|our)\s+(?:results|before\s+and\s+after|transformation)\b/i,
  /\bI\s+(?:lost|gained|saved|made|earned)\s+\$?\d/i,
];
const SOCIAL_PROOF = /\b(?:customers?|users?|people|reviewers?|buyers?|moms?|parents)\s+(?:say|said|love|rave|swear|are\s+obsessed)\b|\b\d[\d,.]*\s*(?:k|\+)?\s+(?:happy\s+)?(?:customers|users|reviews|people|sold)\b|\b\d(?:\.\d)?\s*(?:stars?|★)/i;
const STRONG_CLAIM = /\b(?:cures?|cured|heals?|guarantee[sd]?|clinically\s+proven|doctor[-\s]recommended|dermatologist[-\s]recommended|FDA|Health\s+Canada|risk[-\s]free|100\s*%)/gi;
const NUMBER = /\$?\d[\d,.]*\s*(?:%|percent|x\b|times\b|hours?\b|minutes?\b|days?\b|weeks?\b)/gi;
const PLACEHOLDER = /\[[^\]]*\]|\{\{[^}]*\}\}|<[A-Z][A-Z _]*>|\b(?:PRODUCT|BRAND)\s+NAME\b/;

const briefText = (brief) => [brief.whatItDoes, brief.offer, ...brief.claims, ...brief.reviews, brief.notes].join(' ').toLowerCase();
const digits = (s) => s.replace(/[^\d.]/g, '');

/**
 * Honesty and craft problems in one spoken line, judged against the brief.
 * Returns [{ level: 'block' | 'warn', code, message }].
 */
export function honestyIssues(text, brief) {
  const t = String(text || '');
  const issues = [];
  if (PLACEHOLDER.test(t)) issues.push({ level: 'block', code: 'PLACEHOLDER', message: 'Placeholder text would be spoken aloud.' });
  for (const re of TESTIMONIAL) {
    const m = t.match(re);
    if (m) {
      issues.push({ level: 'block', code: 'FAKE_TESTIMONIAL', message: `“${m[0]}”: the creator is AI and has not used the product. Show or explain it instead.` });
      break;
    }
  }
  const proof = t.match(SOCIAL_PROOF);
  if (proof) {
    issues.push(brief.reviews.length
      ? { level: 'warn', code: 'SOCIAL_PROOF', message: `“${proof[0]}”: check it matches a real review from the brief.` }
      : { level: 'block', code: 'SOCIAL_PROOF', message: `“${proof[0]}”: no real reviews in the brief to back this.` });
  }
  const known = briefText(brief);
  for (const m of t.matchAll(STRONG_CLAIM)) {
    if (!known.includes(m[0].toLowerCase().replace(/\s+/g, ' '))) {
      issues.push({ level: 'warn', code: 'STRONG_CLAIM', message: `“${m[0]}” is not in the brief's claims.` });
    }
  }
  const knownDigits = new Set((known.match(/\d[\d,.]*/g) || []).map(digits));
  for (const m of t.matchAll(NUMBER)) {
    if (!knownDigits.has(digits(m[0]))) issues.push({ level: 'warn', code: 'NUMBER', message: `“${m[0].trim()}” is not in the brief: check it's true.` });
  }
  return issues;
}

// ── Scripts ────────────────────────────────────────────────────────────────

let seq = 0;
const newId = (prefix) => `${prefix}${Date.now().toString(36)}${(seq++).toString(36)}`;

/** A script as the studio keeps it: { id, angle, hooks[], beats[{ beat, text }], cta{ text, subtext } }. */
export function normalizeScript(raw = {}, brief) {
  const hooks = (Array.isArray(raw.hooks) ? raw.hooks : [])
    .map((h) => clean(h, UGC_LIMITS.beatText))
    .filter(Boolean)
    .slice(0, brief?.hooks || UGC_LIMITS.hooks.max);
  const beats = (Array.isArray(raw.beats) ? raw.beats : [])
    .map((b) => ({ beat: BEATS.includes(b?.beat) ? b.beat : 'demo', text: clean(b?.text, UGC_LIMITS.beatText) }))
    .filter((b) => b.text);
  const cta = raw.cta_card || raw.cta || {};
  return {
    id: typeof raw.id === 'string' && raw.id ? raw.id : newId('s'),
    angle: clean(raw.angle, 80) || 'Script',
    hooks,
    beats,
    cta: {
      text: clean(cta.text, UGC_LIMITS.ctaText) || clean(brief?.productName, UGC_LIMITS.ctaText),
      subtext: clean(cta.subtext, UGC_LIMITS.ctaText),
    },
  };
}

/** The body's spoken text: every beat in order. */
export const bodyText = (script) => script.beats.map((b) => String(b.text || '').trim()).filter(Boolean).join(' ');

/** Every issue in a script: [{ where: 'hook 1' | 'demo', level, code, message }]. */
export function scriptIssues(script, brief) {
  const out = [];
  script.hooks.forEach((h, i) => honestyIssues(h, brief).forEach((x) => out.push({ where: `Hook ${i + 1}`, ...x })));
  script.hooks.forEach((h, i) => { if (!String(h).trim()) out.push({ where: `Hook ${i + 1}`, level: 'warn', code: 'EMPTY_HOOK', message: 'Empty: it will be skipped.' }); });
  script.beats.forEach((b) => honestyIssues(b.text, brief).forEach((x) => out.push({ where: b.beat, ...x })));
  if (!script.hooks.length) out.push({ where: 'Hooks', level: 'block', code: 'NO_HOOK', message: 'The script has no hook.' });
  if (!script.beats.length) out.push({ where: 'Body', level: 'block', code: 'NO_BODY', message: 'The script has no body.' });
  script.hooks.forEach((h, i) => {
    if (wordCount(h) > UGC_LIMITS.hookWords) out.push({ where: `Hook ${i + 1}`, level: 'warn', code: 'LONG_HOOK', message: `${wordCount(h)} words: a hook should land in about 3 seconds.` });
  });
  return out;
}

export const isBlocked = (issues) => issues.some((i) => i.level === 'block');

/** Spoken seconds for a hook + body, plus the end card. */
export function adSeconds(script, hookIndex = 0) {
  return speakSeconds(script.hooks[hookIndex] || '') + speakSeconds(bodyText(script)) + CTA_CARD_SECONDS;
}

// ── Clips, cost, assembly ──────────────────────────────────────────────────

/** HeyGen request for one spoken line. */
export function aRollParams(text, creator) {
  return {
    model: A_ROLL_MODEL,
    prompt: text,
    image_url: creator.imageUrl,
    voice: creator.voice || DEFAULT_VOICE,
    talking_style: TALKING_STYLES.includes(creator.style) ? creator.style : TALKING_STYLES[0],
    aspect_ratio: AD_ASPECT,
    resolution: A_ROLL_RESOLUTION,
  };
}

// Same text, face, voice and style → the same clip; any edit makes a new one.
export function clipKey(text, creator) {
  const s = [text, creator.imageUrl, creator.voice, creator.style].join('\u0001');
  let h = 2166136261;
  for (let i = 0; i < s.length; i++) h = Math.imul(h ^ s.charCodeAt(i), 16777619);
  return `c${(h >>> 0).toString(36)}`;
}

/** The clips a set of ads needs: hooks chosen per script plus one body each, de-duplicated. */
export function plannedClips(scripts, picks, creator) {
  const clips = new Map();
  const variants = [];
  for (const script of scripts) {
    const chosen = (picks[script.id] || []).filter((i) => String(script.hooks[i] || '').trim());
    const body = bodyText(script);
    if (!chosen.length || !body) continue;
    const bodyKey = clipKey(body, creator);
    clips.set(bodyKey, { key: bodyKey, text: body, role: 'body', scriptId: script.id });
    for (const i of chosen) {
      const hook = script.hooks[i].trim();
      const hookKey = clipKey(hook, creator);
      clips.set(hookKey, { key: hookKey, text: hook, role: 'hook', scriptId: script.id });
      variants.push({ id: `${script.id}-h${i}-${hookKey}-${bodyKey}`, scriptId: script.id, hookIndex: i, hookKey, bodyKey });
    }
  }
  return { clips: [...clips.values()], variants };
}

/** USD estimate for the clips still to be made (HeyGen bills per second of video). */
export function clipsCost(clips, creator) {
  return clips.reduce((sum, c) => sum + (estimateCost(A_ROLL_MODEL, aRollParams(c.text, creator)).usd || 0), 0);
}

/** The Assemble request for one ad: hook, body, end card; speech captions and the AI label. */
export function assembleRequest({ hookUrl, bodyUrl, cta, music = null, aiLabel = true, label = '' }) {
  const segments = [
    { type: 'clip', url: hookUrl, name: 'Hook' },
    { type: 'clip', url: bodyUrl, name: 'Body' },
  ];
  if (cta?.text) segments.push({ type: 'title', text: cta.text, subtext: cta.subtext || '', seconds: CTA_CARD_SECONDS });
  const body = { segments, transition: 'cut', size: AD_ASPECT, fit: 'cover', captions: 'speech', label: clean(label, 80) };
  if (aiLabel) body.badge = 'AI-generated';
  if (music?.url) body.music = { url: music.url, itemId: music.itemId, volume: 0.15, duck: true };
  return body;
}

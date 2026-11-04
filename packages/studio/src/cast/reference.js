// The Cast on a reference-to-video model (Seedance 2.5 Reference): each cast
// member in the shot brings its pictures as @ImageN and, for characters, its
// voice as @VideoN. After every line that character speaks the prompt says
// "(ensure the voice matches @VideoN)", and one sentence per voice fences the
// reference off so the black screen and its words don't leak into the shot
// (seedance-voice-lock). Pure: Video Studio, Storyboard, Batch and the tests
// all call castReference().
//
// Which lines are whose: a quoted span ("…", “…” or Seedance's {…}) belongs to
// the cast member named last before it, with or without the @, outside other
// quotes. "@Mara turns. Mara says: "Hold still." Then Theo: "Okay."" gives the
// first line to Mara and the second to Theo. A line with no cast name before it
// gets no tag, unless only one cast member is in the shot: then every line is
// theirs (a one-presenter preset whose template never names them). Already-
// tagged lines are left alone, so building twice is safe.

import { SEEDANCE_25_REFERENCE_LIMITS } from "../models.js";
import { KIND_WORD, allocate, imagesPhrase, mentioned, notesOf, rewrite } from "./mentions.js";
import { VOICE_BED, trustNote } from "./voice.js";

const WORD = /[\p{L}\p{N}_]/u;
const QUOTES = /"[^"\n]*"|“[^”\n]*”|\{[^{}\n]*\}/g;
const escapeRe = (s) => s.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");

export const voiceTag = (handle) => `(ensure the voice matches ${handle})`;

export function voiceFence(name, handle) {
  return `Use the audio from ${handle} as the voice reference for ${name}: clone its timbre, accent and pitch so ${name} speaks in exactly that voice. Treat ${handle} as a voice reference only; take the picture, the room and the words from this prompt.`;
}

/** Every quoted span in `text`: [{ start, end }] (end is past the closing quote). */
export function quoteSpans(text) {
  return [...String(text || "").matchAll(QUOTES)].map((m) => ({ start: m.index, end: m.index + m[0].length }));
}

/** Where each speaker's name (with or without @) appears outside quotes: [{ speaker, at }], sorted. */
function nameHits(text, speakers, spans) {
  const inQuote = (i) => spans.some((q) => i > q.start && i < q.end);
  const hits = [];
  for (const sp of speakers) {
    const re = new RegExp(`[@＠]?${escapeRe(sp.name)}`, "giu");
    for (const m of text.matchAll(re)) {
      const before = text[m.index - 1] ?? "";
      const after = text[m.index + m[0].length] ?? "";
      if (WORD.test(before) || WORD.test(after) || inQuote(m.index)) continue;
      hits.push({ speaker: sp, at: m.index });
    }
  }
  // At one spot the longer name wins ("Mara Lee" over "Mara").
  hits.sort((a, b) => a.at - b.at || b.speaker.name.length - a.speaker.name.length);
  const kept = [];
  for (const h of hits) {
    const last = kept[kept.length - 1];
    if (last && h.at < last.at + last.speaker.name.length + 1) continue;
    kept.push(h);
  }
  return kept;
}

/**
 * Adds "(ensure the voice matches @VideoN)" after each line of a voiced speaker.
 * speakers: [{ name, handle | null }] — every cast member in the shot, so a
 * voiceless speaker's line is not given to the voiced one before it.
 */
export function tagVoiceLines(text, speakers) {
  const src = String(text || "");
  const spans = quoteSpans(src);
  if (!spans.length || !speakers?.some((s) => s.handle)) return src;
  const hits = nameHits(src, speakers, spans);
  const solo = speakers.length === 1 ? speakers[0] : null;
  let out = "";
  let at = 0;
  for (const q of spans) {
    const owner = hits.filter((h) => h.at < q.start).pop()?.speaker || solo;
    out += src.slice(at, q.end);
    at = q.end;
    if (!owner?.handle) continue;
    const tag = voiceTag(owner.handle);
    if (src.slice(q.end, q.end + tag.length + 2).includes(tag)) continue;
    out += ` ${tag}`;
  }
  return out + src.slice(at);
}

/** The member's bed for `register`, else its default (warning when one was asked for). */
function pickBed(m, register, warnings) {
  const beds = m.voices?.length ? m.voices : [m.voice];
  if (!register) return beds.find((b) => !b.register) || beds[0];
  const hit = beds.find((b) => b.register === register);
  if (hit) return hit;
  const fallback = beds.find((b) => !b.register) || beds[0];
  warnings.push(`${m.name} has no "${register}" voice bed; sending ${fallback.register ? `the "${fallback.register}" one` : "their default one"}.`);
  return fallback;
}

/** Every register any of these members has a bed for. */
export function voiceRegisters(members = []) {
  const out = new Set();
  for (const m of members) for (const b of m.voices || []) if (b.register) out.add(b.register);
  return [...out];
}

const sentence = (s) => s.replace(/\s*$/, "").replace(/([^.!?)])$/, "$1.");

/**
 * Builds the cast part of one reference-to-video request.
 *   text      the prompt as typed (may @mention cast members)
 *   members   castFromLibrary(...) (or Storyboard's cast in the same shape)
 *   options
 *     picked        names or ids of members in the shot even if the text doesn't
 *                   @mention them (Storyboard panel characters, a Batch cast column)
 *     images        how many images are already in images_list (user uploads, preset media)
 *     videos        seconds of each video already in video_files (null = unknown)
 *     slots         how many cast pictures may go (default: the model's free image slots)
 *     register      which voice bed to send ('calm', 'urgent', …); a character
 *                   without that bed sends its default one, with a warning
 *     faceFrom      { handle, label }: the preset already sends the on-screen
 *                   person; the first character is them and sends no picture
 *     limits        SEEDANCE_25_REFERENCE_LIMITS
 *     now           for the trust ages
 * Returns { prompt, imageRefs, voiceRefs, members, voices, warnings, mode }:
 *   imageRefs / voiceRefs  refs to append to images_list / video_files (refUrls() turns them into URLs)
 *   voices                 [{ name, handle, seconds }]
 *   mode                   'none' (no cast in the shot: prompt unchanged) or 'refs'
 */
export function castReference(text, members = [], { picked = [], images = 0, videos = [], slots, faceFrom = null, register = null, limits = SEEDANCE_25_REFERENCE_LIMITS, now = Date.now() } = {}) {
  const src = String(text || "").trim();
  const byKey = new Map(members.map((m) => [m.id, m]));
  const find = (p) => byKey.get(String(p).trim().toLowerCase()) || members.find((m) => m.name.toLowerCase() === String(p).trim().toLowerCase());
  const named = mentioned(src, members);
  const extra = [];
  const warnings = [];
  for (const p of picked) {
    const m = find(p);
    if (!m) { warnings.push(`"${p}" is not in the cast.`); continue; }
    if (!named.includes(m) && !extra.includes(m)) extra.push(m);
  }
  const inShot = [...named, ...extra];
  if (!inShot.length) return { prompt: src, imageRefs: [], voiceRefs: [], members: [], voices: [], warnings, mode: "none" };

  // Pictures: @Image(images+1)… in allocate() order. With faceFrom (a preset
  // that already sends the on-screen person, e.g. UGC Testimonial's avatar),
  // the first character IS that person: no cast pictures go, so the shot
  // doesn't get a second face for the same speaker.
  const freeImages = Math.max(0, limits.images - images);
  const picks = faceFrom ? [] : allocate(inShot.filter((m) => m.refs.length), Math.min(slots ?? freeImages, freeImages));
  const where = new Map();
  const imageRefs = [];
  let n = images + 1;
  for (const p of picks) {
    where.set(p.member.id, imagesPhrase(n, p.refs.length, true));
    imageRefs.push(...p.refs);
    n += p.refs.length;
  }
  const presetPerson = faceFrom ? inShot.find((m) => m.kind === "character") : null;
  if (presetPerson) {
    where.set(presetPerson.id, faceFrom.handle);
    warnings.push(`${presetPerson.name}'s face comes from the preset's ${faceFrom.label || "person image"} (${faceFrom.handle}); their cast pictures are not sent.`);
  }
  for (const m of inShot) {
    if (faceFrom && m !== presetPerson && m.kind === "character") warnings.push(`${m.name}: the preset has one person image, so only their description${m.voice ? " and voice" : ""} go.`);
    else if (!faceFrom && m.refs.length && !where.has(m.id)) warnings.push(`No image slot left for ${m.name}'s picture; only their description goes.`);
  }

  // Voices: @Video(videos+1)…, within fal's 10 videos and 30.2 s in total.
  const knownSeconds = videos.reduce((sum, s) => sum + (Number.isFinite(Number(s)) && s !== null ? Number(s) : 0), 0);
  if (videos.some((s) => s === null || s === undefined || !Number.isFinite(Number(s)))) {
    warnings.push(`A reference video of unknown length is attached; fal allows ${limits.maxTotalSeconds} s of reference video in all.`);
  }
  let total = knownSeconds;
  let videoCount = videos.length;
  let files = images + imageRefs.length + videos.length;
  const voices = [];
  const voiceRefs = [];
  for (const m of inShot) {
    if (m.kind !== "character" || !m.voice) continue;
    const bed = pickBed(m, register, warnings);
    const seconds = bed.seconds ?? VOICE_BED.maxSeconds;
    if (videoCount + 1 > limits.videos || files + 1 > limits.files) {
      warnings.push(`No room for ${m.name}'s voice: the model takes ${limits.videos} reference videos and ${limits.files} files in all.`);
      continue;
    }
    if (total + seconds > limits.maxTotalSeconds) {
      warnings.push(`${m.name}'s voice (${seconds} s) would take the reference videos over ${limits.maxTotalSeconds} s; it was left out. Use shorter voice beds.`);
      continue;
    }
    videoCount += 1;
    files += 1;
    total += seconds;
    const handle = `@Video${videoCount}`;
    voices.push({ name: m.name, handle, seconds: bed.seconds, register: bed.register ?? null });
    voiceRefs.push(bed);
  }
  const handleOf = new Map(voices.map((v) => [v.name, v.handle]));

  // Trust: stale BytePlus originals are worth a warning wherever they go,
  // and so is a BytePlus face that could not be sent at all.
  for (const p of picks) {
    for (const ref of p.refs) {
      if (ref.trust && ref.trust.state !== "fresh") warnings.push(`${p.member.name}: ${trustNote(ref.trust, now)}`);
    }
  }
  for (const m of inShot) {
    for (const trust of m.lostFaces || []) warnings.push(`${m.name}: ${trustNote(trust, now)} No Library copy either, so no picture goes.`);
  }

  // Prompt: tag the lines, then write each member's first mention.
  const tagged = tagVoiceLines(src, inShot.map((m) => ({ name: m.name, handle: handleOf.get(m.name) || null })));
  const label = (m) => {
    const w = where.get(m.id);
    const notes = notesOf(m);
    if (!w) return notes ? `${m.name} (${notes})` : m.name;
    return `${m.name} (the ${KIND_WORD[m.kind] || "subject"} in ${w}${notes ? `: ${notes}` : ""})`;
  };
  const body = rewrite(tagged, members, label);
  const intro = extra.map((m) => `${label(m)} is in the shot.`);
  const keep = picks.map(({ member: m }) => {
    if (m.kind === "character") return `${m.name}'s face, hair, build and clothing 100% match the reference.`;
    if (m.kind === "product") return `${m.name}'s shape, color, label and logo 100% match the reference.`;
    return `${m.name} looks as in the reference.`;
  });
  const fences = voices.map((v) => voiceFence(v.name, v.handle));
  const prompt = [intro.join(" "), body ? sentence(body) : "", keep.join(" "), fences.join(" ")].filter(Boolean).join("\n\n");
  return { prompt, imageRefs, voiceRefs, members: inShot, voices, warnings, mode: "refs" };
}

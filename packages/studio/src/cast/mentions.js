// Cast: characters, products and places saved once in the Library and
// @mentioned in any prompt. A Library image joins the cast when it has the tag
// "cast" and a title; the title is the name. An extra "cast:product" or
// "cast:place" tag sets the kind (default: character). Several images with the same title are one member with
// several reference pictures; the member's notes are the words that describe it.
//
// At submit a mention does up to two things: its words go into the prompt
// (first mention "Mara (notes)", later ones "Mara"), and when the model takes
// reference images, its pictures are added to images_list and the prompt says
// which image holds whom. Pure: the studios and the tests use the same code.
//
// A cast character may also have a voice: a Library video with the same title
// and the cast tag (the voice over a black screen, see ./voice.js). Pictures
// made on BytePlus keep their original link and its age (ref.trust), because
// only the original is a trusted face there. The reference-to-video request
// (pictures as @ImageN, voices as @VideoN, voice tags after each line) is
// built in ./reference.js.
//
// The mention matching (findMentions, mentioned, mentionQuery) and the picture
// allocation are adapted from OpenField by David Wexler / Strangeloop Studios
// (MIT, https://github.com/wexloops/openfield, src/mentions.ts and
// server/cast.ts at 96cf7c1). See THIRD-PARTY-NOTICES.md.

import { registerFromTags, trustOf } from "./voice.js";

export const CAST_TAG = "cast";
export const CAST_KINDS = ["character", "product", "place"];
/** Pictures one member may bring to a single request. */
export const MAX_REFS_PER_MEMBER = 3;
export const MAX_NAME = 40;

// Both the ASCII @ and the full-width ＠ start a mention.
const AT = /[@＠]/;
const isAt = (ch) => ch === "@" || ch === "＠";
const WORD = /[\p{L}\p{N}_]/u;

/** Names that would shadow the @Image1 / @Video1 handles reference models read. */
export const RESERVED_NAME = /^(image|video|audio)\s*\d*$/i;

/** Why a title can't be a cast name, or null when it can. */
export function castNameProblem(name) {
  const n = String(name || "").trim();
  if (!n) return "Give the item a title: the title is its @name.";
  if (n.length > MAX_NAME) return `Cast names are at most ${MAX_NAME} characters.`;
  if (/[@＠\n]/.test(n)) return "Cast names can't contain @ or line breaks.";
  if (!WORD.test(n[n.length - 1]) || !WORD.test(n[0])) return "Cast names start and end with a letter or digit.";
  if (RESERVED_NAME.test(n)) return `"${n}" is reserved for reference handles like @Image1.`;
  return null;
}

/** "cast:product" → "product"; plain "cast" → "character"; not a cast tag → null. */
export function castKindFromTags(tags = []) {
  let kind = null;
  for (const t of tags) {
    const tag = String(t).trim().toLowerCase();
    if (tag === CAST_TAG) kind = kind || "character";
    const m = /^cast:(character|product|place)$/.exec(tag);
    if (m) return m[1];
  }
  return kind;
}

/** Tags with the cast tags set for `kind` (null removes them). Other tags stay. */
export function withCastTag(tags = [], kind) {
  const rest = tags.filter((t) => castKindFromTags([t]) === null);
  if (!kind) return rest;
  return [...rest, CAST_TAG, ...(kind === "character" ? [] : [`cast:${kind}`])];
}

const FAL_HOST = /^(?:[a-z0-9-]+\.)*fal\.media$/i;

/** An https URL fal can fetch as-is: fal's own CDN (fal.media, *.fal.media). */
export function falFetchable(url) {
  try {
    const u = new URL(url);
    return u.protocol === "https:" && FAL_HOST.test(u.hostname);
  } catch {
    return false;
  }
}

/**
 * Cast members from Library items (as listLibrary returns them). Only images
 * and videos with a cast tag and a valid title count. Each picture ref is
 *   { itemId, url }        url: a fal CDN URL the model can fetch, or null
 *   { itemId, localUrl }   when only the local copy is left (BytePlus and
 *                          Replicate outputs expire), to re-upload first
 * plus `trust` ({ original, at, ageMs, state }, ./voice.js trustOf) when
 * BytePlus made the picture. A character's first cast video is its voice:
 *   member.voice = { itemId, url | null, localUrl, seconds | null }
 * (seconds from the voice-bed job's params). A character may have one bed per
 * register (tag "voice:calm", "voice:urgent"): member.voices lists them all,
 * each with `register` (null = untagged), and member.voice is the first.
 * Members keep the order their first item came in; refs too.
 */
export function castFromLibrary(items = [], { now = Date.now() } = {}) {
  const byName = new Map();
  for (const item of items) {
    if (!item || (item.kind !== "image" && item.kind !== "video")) continue;
    const kind = castKindFromTags(item.tags || []);
    if (!kind) continue;
    const name = String(item.title || "").trim();
    if (castNameProblem(name)) continue;
    const key = name.toLowerCase();
    let member = byName.get(key);
    if (!member) {
      member = { id: key, name, kind, notes: "", refs: [], voice: null, voices: [] };
      byName.set(key, member);
    }
    if (!member.notes && item.notes) member.notes = String(item.notes).trim();
    const remote = item.remoteUrl || item.url;
    if (item.kind === "video") {
      if (kind !== "character") continue;
      const register = registerFromTags(item.tags || []);
      if (member.voices.some((v) => v.register === register)) continue; // one bed per register
      const seconds = Number(item.params?.voice_seconds);
      const bed = {
        itemId: item.id,
        url: falFetchable(remote) ? remote : null,
        localUrl: item.localUrl || null,
        seconds: Number.isFinite(seconds) && seconds > 0 ? seconds : null,
        register,
      };
      member.voices.push(bed);
      if (!member.voice) member.voice = bed;
      continue;
    }
    const trust = trustOf(item, now);
    const extra = trust ? { trust } : {};
    if (falFetchable(remote)) member.refs.push({ itemId: item.id, url: remote, thumb: item.url || remote, ...extra });
    else if (item.localUrl) member.refs.push({ itemId: item.id, url: null, localUrl: item.localUrl, thumb: item.localUrl, ...extra });
    else if (trust?.state === "fresh") member.refs.push({ itemId: item.id, url: null, localUrl: null, thumb: trust.original, ...extra });
    // A BytePlus face whose link expired and has no Library copy: not usable, but worth a warning.
    else if (trust) (member.lostFaces ||= []).push(trust);
  }
  return [...byName.values()];
}

// ─── Mentions ───────────────────────────────────────────────────────────────

/**
 * Every @mention of a member in `text`: [{ member, start, end }]. Names may hold
 * spaces; at each @ the longest name that follows wins, case-insensitive, and
 * it must end at a word boundary, so @Mara does not match @Marabou. An @ right
 * after a letter (an email address) is not a mention.
 */
export function findMentions(text, members) {
  if (!text || !AT.test(text) || !members?.length) return [];
  const byLength = [...members].sort((a, b) => b.name.length - a.name.length);
  const out = [];
  for (let i = 0; i < text.length; i++) {
    if (!isAt(text[i])) continue;
    if (i > 0 && (WORD.test(text[i - 1]) || isAt(text[i - 1]))) continue;
    const rest = text.slice(i + 1);
    const m = byLength.find((x) => rest.slice(0, x.name.length).toLowerCase() === x.name.toLowerCase()
      && !WORD.test(rest[x.name.length] ?? ""));
    if (m) {
      out.push({ member: m, start: i, end: i + 1 + m.name.length });
      i += m.name.length;
    }
  }
  return out;
}

/** The distinct members mentioned, in order of first mention. */
export function mentioned(text, members) {
  const seen = new Map();
  for (const m of findMentions(text, members)) if (!seen.has(m.member.id)) seen.set(m.member.id, m.member);
  return [...seen.values()];
}

/**
 * The @query being typed at the caret, if any: "walks with @ma|" → { at, query: "ma" }.
 * A query may hold one space so two-word names stay findable while typing.
 */
export function mentionQuery(text, caret) {
  const before = String(text || "").slice(0, caret);
  let at = -1;
  for (let i = before.length - 1; i >= 0; i--) if (isAt(before[i])) { at = i; break; }
  if (at < 0) return null;
  if (at > 0 && (WORD.test(before[at - 1]) || isAt(before[at - 1]))) return null;
  const query = before.slice(at + 1);
  if (query.length > MAX_NAME || /[\n@＠]/.test(query) || (query.match(/ /g) || []).length > 1) return null;
  return { at, query };
}

/** Members for the autocomplete: name contains the query, prefix matches first. */
export function mentionMatches(query, members, limit = 6) {
  const s = String(query || "").toLowerCase();
  return members
    .filter((m) => m.name.toLowerCase().includes(s))
    .sort((a, b) => Number(!a.name.toLowerCase().startsWith(s)) - Number(!b.name.toLowerCase().startsWith(s)))
    .slice(0, limit);
}

/** Replace each mention: a member's first one with `first(member)`, later ones with its name. */
export function rewrite(text, members, first) {
  const ms = findMentions(text, members);
  if (!ms.length) return text;
  const done = new Set();
  let out = "";
  let at = 0;
  for (const m of ms) {
    out += text.slice(at, m.start);
    out += done.has(m.member.id) ? m.member.name : first(m.member);
    done.add(m.member.id);
    at = m.end;
  }
  return out + text.slice(at);
}

export const notesOf = (m) => String(m.notes || "").trim().replace(/[.\s]+$/, "");

/** Words only: "@Mara walks" → "Mara (a woman in her forties, ...) walks". */
export function plainText(text, members) {
  return rewrite(text, members, (m) => (notesOf(m) ? `${m.name} (${notesOf(m)})` : m.name));
}

// ─── Reference pictures ─────────────────────────────────────────────────────

/**
 * Share `slots` pictures between members: each gets one in order of mention
 * (characters first), then characters get their second and third.
 */
export function allocate(members, slots) {
  const order = [...members].sort((a, b) => Number(b.kind === "character") - Number(a.kind === "character"));
  const picks = order.map((member) => ({ member, refs: [] }));
  let left = Math.max(0, slots | 0);
  for (const p of picks) if (left > 0 && p.member.refs[0]) { p.refs.push(p.member.refs[0]); left--; }
  for (let round = 1; round < MAX_REFS_PER_MEMBER && left > 0; round++) {
    for (const p of picks) {
      if (left > 0 && p.member.kind === "character" && p.member.refs[round]) { p.refs.push(p.member.refs[round]); left--; }
    }
  }
  return picks.filter((p) => p.refs.length);
}

export const KIND_WORD = { character: "person", product: "product", place: "place" };

export function imagesPhrase(first, n, handles) {
  if (handles) return Array.from({ length: n }, (_, k) => `@Image${first + k}`).join(n === 2 ? " and " : ", ");
  if (n === 1) return `reference image ${first}`;
  if (n === 2) return `reference images ${first} and ${first + 1}`;
  return `reference images ${first} to ${first + n - 1}`;
}

/**
 * Resolve the cast in a prompt for one request.
 *   members  castFromLibrary(...)
 *   slots    how many more images the model takes (0 = words only)
 *   offset   images already in images_list ahead of the cast (the user's uploads)
 *   handles  write @ImageN (reference-to-video models) instead of "reference image N"
 * Returns { prompt, refs, mentioned, mode }:
 *   mode 'none'   no mention in the text: prompt unchanged
 *   mode 'words'  names and notes only (no slots, or no member has pictures)
 *   mode 'refs'   refs (in images_list order) to append after the user's images
 */
export function resolveCast(text, members, { slots = 0, offset = 0, handles = false } = {}) {
  const named = mentioned(text, members);
  if (!named.length) return { prompt: text, refs: [], mentioned: [], mode: "none" };
  const picks = slots > 0 ? allocate(named.filter((m) => m.refs.length), slots) : [];
  if (!picks.length) return { prompt: plainText(text, members), refs: [], mentioned: named, mode: "words" };

  let n = offset + 1;
  const where = new Map();
  const refs = [];
  for (const p of picks) {
    where.set(p.member.id, imagesPhrase(n, p.refs.length, handles));
    refs.push(...p.refs);
    n += p.refs.length;
  }
  const label = (m) => {
    const w = where.get(m.id);
    const notes = notesOf(m);
    if (!w) return notes ? `${m.name} (${notes})` : m.name;
    return `${m.name} (the ${KIND_WORD[m.kind] || "subject"} in ${w}${notes ? `: ${notes}` : ""})`;
  };
  const body = rewrite(text.trim(), members, label);
  const keep = picks.map(({ member: m }) => {
    if (m.kind === "character") return `${m.name}'s face, hair, build and clothing 100% match the reference.`;
    if (m.kind === "product") return `${m.name}'s shape, color, label and logo 100% match the reference.`;
    return `${m.name} looks as in the reference.`;
  });
  const prompt = [body.replace(/\s*$/, "").replace(/([^.!?])$/, "$1."), keep.join(" ")].join("\n\n");
  return { prompt, refs, mentioned: named, mode: "refs" };
}

/**
 * The URLs to send for resolved refs. Refs whose picture is only in the local
 * Library copy go through `upload(localUrl)` (browser: fetch the copy, put it in
 * fal storage) once; `cache` (a Map, itemId → url) remembers the result.
 * With `preferOriginal` (the request may run on BytePlus) a picture BytePlus
 * made under 24 h ago goes as its original link, the only form BytePlus trusts.
 */
export async function refUrls(refs, upload, cache = new Map(), { preferOriginal = false } = {}) {
  const out = [];
  for (const ref of refs) {
    if (preferOriginal && ref.trust?.state === "fresh" && ref.trust.original) { out.push(ref.trust.original); continue; }
    if (ref.url) { out.push(ref.url); continue; }
    // A fresh BytePlus picture not yet copied to the Library: its original link still works.
    if (!ref.localUrl && ref.trust?.state === "fresh" && ref.trust.original) { out.push(ref.trust.original); continue; }
    if (cache.has(ref.itemId)) { out.push(cache.get(ref.itemId)); continue; }
    if (!upload || !ref.localUrl) throw new Error("A cast picture is no longer on fal and has no Library copy to send.");
    const url = await upload(ref.localUrl);
    cache.set(ref.itemId, url);
    out.push(url);
  }
  return out;
}

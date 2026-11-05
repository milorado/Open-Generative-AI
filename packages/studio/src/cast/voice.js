// Cast voices and trusted faces: the rules both the browser and the server use.
//
// Voice reference ("voice bed"): a clean recording of the character's voice
// laid over a plain black screen and exported as an mp4. Seedance takes a
// voice from a reference VIDEO; an audio reference only carries tempo and
// energy (the owner's seedance-voice-lock skill: drift fell from 3.8 to 0.14
// semitones with the black-video method). The server makes the mp4 with
// ffmpeg (lib/media/tools.js voiceReference), following the skill's command:
//   ffmpeg -f lavfi -i color=c=black:s=854x480:r=24 -i bed.mp3 -shortest \
//          -c:v libx264 -pix_fmt yuv420p -c:a aac -b:a 192k VOICEREF.mp4
//
// Trusted faces (docs/seedance-faces.md): BytePlus trusts its own unedited
// outputs, under the same account, for 30 days, but only through the original
// link, which expires 24 h after generation. A Library copy is a re-hosted file
// and is not trusted. So a cast picture made on BytePlus keeps its original
// link and its age, and the studio warns once it is stale.

export const VOICE_BED = Object.freeze({
    /** Shorter clips are padded with silence to this length (Seedance rejects < ~2 s). */
    padToSeconds: 3,
    /** Below this a clip is too short to say anything about a voice. */
    minSourceSeconds: 1,
    /** Longer clips are cut here, so two voiced characters fit fal's 30.2 s total. */
    maxSeconds: 15,
    /** The skill's target length. */
    targetSeconds: [12, 15],
    width: 854,
    height: 480,
    fps: 24,
});

/**
 * Voice-bed registers. Keep one emotional register per bed (the skill: a bed
 * mixing calm and urgent reads rendered 2.6 semitones off), so a character may
 * have a calm and an urgent bed. A voice video's tag "voice:<register>" says
 * which; a bed with no such tag is the character's default.
 */
export const VOICE_REGISTERS = Object.freeze(['calm', 'urgent']);
const REGISTER_TAG = /^voice:([a-z][a-z0-9-]{0,19})$/;

/** "voice:urgent" in tags → "urgent"; none → null. */
export function registerFromTags(tags = []) {
    for (const t of tags) {
        const m = REGISTER_TAG.exec(String(t).trim().toLowerCase());
        if (m) return m[1];
    }
    return null;
}

/** Tags with the register tag set to `register` (null removes it). */
export function withRegisterTag(tags = [], register) {
    const rest = tags.filter((t) => !REGISTER_TAG.test(String(t).trim().toLowerCase()));
    const r = String(register || '').trim().toLowerCase();
    return REGISTER_TAG.test(`voice:${r}`) ? [...rest, `voice:${r}`] : rest;
}

const HOUR = 60 * 60 * 1000;
export const TRUST = Object.freeze({
    /** The original link stops working this long after generation. */
    linkMs: 24 * HOUR,
    /** BytePlus trusts the output this long. */
    trustMs: 30 * 24 * HOUR,
});

/** Library backends whose outputs BytePlus trusts as Seedance inputs. */
export const TRUSTED_BACKENDS = new Set(['byteplus']);

/**
 * How a BytePlus original stands at `now`:
 *   'fresh'        < 24 h: send the original link (BytePlus trusts it)
 *   'link-expired' 24 h to 30 days: the link is gone; the Library copy is not trusted
 *   'trust-ended'  > 30 days: make a fresh face
 */
export function trustState(at, now = Date.now()) {
    const age = now - Number(at);
    if (!Number.isFinite(age)) return 'trust-ended';
    if (age < TRUST.linkMs) return 'fresh';
    if (age < TRUST.trustMs) return 'link-expired';
    return 'trust-ended';
}

/** The trust record for a Library item, or null when BytePlus did not make it. */
export function trustOf(item, now = Date.now()) {
    if (!item || !TRUSTED_BACKENDS.has(item.backend)) return null;
    const original = item.remoteUrl || null;
    if (!original) return null;
    const at = Number(item.finishedAt || item.createdAt);
    return { original, at, ageMs: Math.max(0, now - at), state: trustState(at, now) };
}

/** "3 h", "2 days" — for the age badges. */
export function formatAge(ms) {
    const h = Math.floor(Math.max(0, ms) / HOUR);
    if (h < 1) return 'under an hour';
    if (h < 48) return `${h} h`;
    return `${Math.floor(h / 24)} days`;
}

/** One line on a trusted original, or null when there is nothing to say. */
export function trustNote(trust, now = Date.now()) {
    if (!trust) return null;
    const age = formatAge(now - trust.at);
    if (trust.state === 'fresh') {
        return `BytePlus original, ${age} old: trusted. The link expires ${formatAge(trust.at + TRUST.linkMs - now)} from now; requests using it run on BytePlus.`;
    }
    if (trust.state === 'link-expired') {
        return `BytePlus original, ${age} old: the original link has expired (24 h) and the Library copy is not trusted. Re-make the face on BytePlus, or chain from a fresh Seedance last frame.`;
    }
    return `BytePlus original, ${age} old: trust ended (30 days). Make a fresh face on BytePlus.`;
}

/** The voice-bed plan for a source clip of `seconds`: { seconds, padded, trimmed } or { error }. */
export function voiceBedPlan(seconds) {
    const s = Number(seconds);
    if (!Number.isFinite(s) || s <= 0) return { error: 'The voice clip has no length (is it audio?)' };
    if (s < VOICE_BED.minSourceSeconds) return { error: `The voice clip is ${s.toFixed(1)} s; record at least ${VOICE_BED.targetSeconds[0]} s of clean speech.` };
    const out = Math.min(VOICE_BED.maxSeconds, Math.max(VOICE_BED.padToSeconds, s));
    return { seconds: Math.round(out * 100) / 100, padded: s < VOICE_BED.padToSeconds, trimmed: s > VOICE_BED.maxSeconds };
}

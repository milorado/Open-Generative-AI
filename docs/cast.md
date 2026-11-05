# Cast: one face and one voice, locked across every shot

Seedance changes a character's voice on every generation unless the voice is
sent along as a reference. A face drifts too unless the same picture is sent
every time. The Cast keeps both: a **cast character** is a trusted face picture,
a voice reference, a name and a one-line description. You save it once in the
Library and pick it in Video Studio, Storyboard or Batch. The model is
**Seedance 2.5 Reference** (`seedance-2.5-reference`).

This is the workflow behind maxescu's documentary host (intake batch 14, T1–T2),
built on the owner's `seedance-voice-lock` skill.

## Making a cast character

All of it lives in the Library (`lib/library/db.js`). There is no extra table:
cast items are Library outputs with a title and the `cast` tag.

| Part | What it is | How to make it |
|---|---|---|
| Name | The item's title, used as `@Name` | Title the items the same. Names can't contain `@`, and names like `Image1`, `Video2` or `Audio` are reserved |
| Description | The picture's notes, one line ("a paramedic in her forties, short grey hair") | Library viewer → Cast → notes |
| Face | A Library **image** tagged `cast` (several images with the same title are one member) | Make it on BytePlus by text (Seedream 5, see [seedance-faces.md](seedance-faces.md)), then tag it |
| Voice | A Library **video** tagged `cast` with the same title: the voice over a black screen | Library viewer on an audio item (or a video with sound) → **Cast voice → Make voice** |

**Make voice** (`POST /api/tools/video { op: 'voiceref', url, name }`) runs the
skill's ffmpeg command on the server for free. It saves the result as a $0 job
titled with the name and tagged `cast`, and stores its length in the job params
(`voice_seconds`):

```bash
ffmpeg -f lavfi -i color=c=black:s=854x480:r=24 -i voice.mp3 \
       -map 0:v:0 -map 1:a:0 -af apad=whole_dur=3 -t 15 -shortest \
       -c:v libx264 -pix_fmt yuv420p -c:a aac -b:a 192k -movflags +faststart VOICEREF.mp4
```

- Use **12–15 s of clean speech in one emotional register** (the skill: a bed
  mixing calm and urgent reads came out 2.6 semitones off).
- Clips under 3 s are padded with silence (Seedance rejects < ~2 s). Clips over
  15 s are cut at 15 s, so two voiced characters fit fal's 30.2 s limit on
  reference video.
- **One emotional register per bed.** A character may have a default bed plus a
  **calm** and an **urgent** one. Pick the register in *Make voice*, or later in
  the viewer; it is stored as the tag `voice:calm` / `voice:urgent`. Each shot
  sends one register, chosen with *Voice* in Video Studio, *Voice bed* in
  Storyboard's Animate, or Batch's *Voice bed* / `voice_register` column. A
  character without that bed sends their default one, with a warning.
- **The voice goes as a video, never as `audio_urls`.** It reaches fal as
  `video_urls` and BytePlus as a `video_url` item with role `reference_video`.
  The model's `audio_urls` stays a manual option (T2); the Cast never uses it. An audio reference only
  carries tempo and energy. In the skill's tests an English source came back
  American.

## Using the cast

| Where | How you pick | What is sent |
|---|---|---|
| **Video Studio** | Choose *Seedance 2.5 Reference*, then `@Name` in the prompt | Your uploads first, then cast faces as `@Image…` and cast voices as `@Video…`. The chips under the prompt show "pictures + voice @Video1" or "words only", plus any warnings |
| **Storyboard** | Cast → *From the Library cast* (face, voice and the face's BytePlus original), then Animate with *Seedance 2.5 Reference* | The panel frame as `@Image1`, the panel characters' faces as `@Image2…`, their voices as `@Video1…`. Each dialogue line is tagged by its speaker |
| **Batch** | Reference presets only. Use a `cast` column (names, with `\|` or `,` between) or the *Cast in every row* chips | Voices after the preset's videos. If the preset already sends the on-screen person (`person: true`: UGC Testimonial's avatar, every first-aid presenter), the first cast character *is* that person: their name and description point at that image (`@Image2` in UGC), and **no second face is sent**, because two faces for one speaker is the "two Claras" failure. Presets without a person image get the cast faces after their own images |

In all three, the prompt gets the following (`packages/studio/src/cast/reference.js`):

1. **The first mention** becomes "Mara (the person in @Image2: a paramedic …)".
   A member picked without a mention gets "… is in the shot."
2. **After each of a voiced character's lines:** `(ensure the voice matches @Video1)`.
   A line (`"…"`, `“…”` or Seedance's `{…}`) belongs to the cast name written
   last before it, with or without the `@`. Names inside a line don't count. A
   line with no cast name before it gets no tag, except when the shot has only
   one cast member: then every line is theirs (a one-presenter preset whose
   template never names them).
3. **A lock line per face:** "Mara's face, hair, build and clothing 100% match the reference."
4. **A fence line per voice**, from the skill: "Use the audio from @Video1 as the
   voice reference for Mara: clone its timbre, accent and pitch … Treat @Video1
   as a voice reference only; take the picture, the room and the words from this
   prompt." Without it the black screen and its words leak into the shot.

Limits come from fal (checked 2026-11-04): up to 30 images, 10 videos and 50
files in all. Reference videos must total 30.2 s or less. A voice that would go
over is left out, with a warning. A reference video of unknown length (your own
upload) also warns, because its seconds can't be counted.

The skill's other advice still applies in the prompt you write: name the accent
as a place plus a speaker ("British English as spoken in southern England, the
accent of a London BBC broadcaster"), never just "English". Keep the voice's
identity words the same in every shot and vary only the delivery.

## Trusted faces (BytePlus)

Per [seedance-faces.md](seedance-faces.md), BytePlus trusts its own unedited
outputs for **30 days**, but only through the **original link**, which expires
**24 h** after generation. A Library copy is not trusted. So for every cast
picture made on BytePlus, the cast keeps the original link and when it was made
(`ref.trust`, `packages/studio/src/cast/voice.js`):

| Age | State | What happens |
|---|---|---|
| < 24 h | `fresh` | Video Studio, Storyboard and Batch send the **original link**. That pins the request to BytePlus (`requiresBytePlus`) |
| 24 h – 30 days | `link-expired` | The re-uploaded Library copy goes instead, with a warning that BytePlus doesn't trust it. Re-make the face, or chain from a fresh Seedance last frame |
| > 30 days | `trust-ended` | Warning: make a fresh face |

A stale face with no Library copy is not sent at all, and that also warns. The
Library viewer shows the age on every BytePlus picture.

## Seedance 2.5 Reference, the model entry (T2)

`packages/studio/src/models.js` was checked against fal's live schema with
`node scripts/check-catalog.mjs` (all models ✓, 2026-11-04):

- **Durations:** 4–30 s or `auto` (the model picks). The default stays 5 s.
  `auto` prices as 30 s, the most it can pick.
- **Resolution** 480p / 720p / 1080p. **`draft`** renders a 480p preview and
  returns a `draft_id` to finish at 1080p within 7 days; it prices at 480p. On
  BytePlus a draft is sent as `resolution: 480p` (Ark returns no `draft_id`, so
  finishing at 1080p is fal-only; that flow is T4, not built).
- **References:** images (`image_urls`), videos (`video_urls`) and **audio
  (`audio_urls`)**, sent as `audios_list` / `audio_files` from the studio and
  usable as preset media (`maps: 'audio_files'`).
- **Where it shows:** Video Studio's text-to-video picker (with a Draft
  toggle), Storyboard's animate models, Batch and Presets, and Marketing Studio.

## Open question (untested, no paid runs were made)

**Does Seedance 2.5 accept a start frame and a voice reference in one request?**
A source (mewcp_ai, batch 14) says a start frame plus an audio reference gets
rejected. The Cast avoids the question: the storyboard frame goes in as a
*reference image* (`@Image1`), not as `image_url` or a first frame, and the
voice goes as a *video*. Two things are still unknown until one cheap draft
settles them:

1. whether the reference-image frame holds the composition well enough for a
   storyboard cut, and
2. whether the i2v endpoint would take a voice video at all. It has no
   `video_urls` field on fal, so the Cast never sends one there.

Also untested: whether BytePlus honours trust for the original URL passed
straight back (see seedance-faces.md).

## Code map

| File | What |
|---|---|
| `packages/studio/src/cast/mentions.js` | Library → cast members (faces, `voice`, `trust`), `@mentions`, `refUrls` (`preferOriginal`) |
| `packages/studio/src/cast/reference.js` | `castReference()`: handles, line tags, fences, fal limits |
| `packages/studio/src/cast/voice.js` | Voice-bed rules, trust states and notes |
| `packages/studio/src/batch/cast.js`, `storyboard/client.js` (`buildReferenceAnimateParams`) | Batch and Storyboard hooks |
| `lib/media/tools.js` (`voiceRefArgs`, `voiceReference`), `app/api/tools/video` (`voiceref`) | The black-screen mp4 |
| `tests/cast.test.mjs`, `tests/seedance-reference.test.mjs` | Request builders, plus one local ffmpeg run |

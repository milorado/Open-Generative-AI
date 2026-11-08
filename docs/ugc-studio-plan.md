# UGC Ad Studio — plan

Drafted 26 October 2026. Phase 1 built 27 October 2026 (see the end).

## Goal

One tab that goes from a product brief to a set of finished, checked UGC-style
ads: a creator talking to camera about the product, product cutaways, burned-in
captions, a music bed, every placement size, and a cost per ad. It is the tool we
use to sell finished ads, so it is optimised for making many cheap variants and
promoting only the good ones.

The Marketing tab stays as it is: one prompt → one Seedance clip. The UGC tab
uses it (and the other tabs) as parts.

## What we already have

| Step | Existing piece | Price |
| --- | --- | --- |
| Script writing | Claude through `lib/anthropic.js` (Storyboard planner, Director) | cents per brief |
| Voice | ElevenLabs TTS v4 (`elevenlabs-tts-v4`) | $0.08 / 1k characters |
| Talking head from a still + voice | HeyGen Avatar IV (`heygen-avatar-iv`), Sync Lipsync v3 | $0.10/s; $0.13/s |
| Talking head with in-model acting and audio | Seedance 2.5 reference (Marketing tab); BytePlus trusted faces for AI characters (docs/seedance-faces.md) | $0.47/s |
| Product shots / B-roll | Marketing tab, Kling v4 / Seedance 2.0 fast i2v, Camera Stage frames | $0.24–0.47/s; frames < $0.05 |
| Captions | Scribe v2 word timings + house-style ASS (`lib/clipping/captions.js`) | $0.008/min |
| Edit | Assemble: cuts, titles, music ducking, -14 LUFS | free |
| A/B variants | Batch: one-variable variants, spend confirm, tracker CSV | — |
| Gate | QC: craft lint + Claude vision review + brand profiles (`lib/qc`) | ~cents per clip |
| Reframe | Clipping's 9:16 / 1:1 / 4:5 crop | free |
| Localise | HeyGen translate (`heygen-translate`) | $0.10/s |
| Alternative engine | Higgsfield Ads Studio / Marketing models (`hf-ads-studio`), needs a Higgsfield key | — |

**Missing:** the brief → scripts → shots chain; a saved creator cast (face +
voice); cutaways that play over the creator's audio (Assemble only plays parts one
after another); captions on an assembled ad; one view that tracks variants, QC
and delivery together.

## One ad, end to end

1. **Brief.** Product images and URL, what it does, the claims we are allowed to
   make, offer and CTA, audience and pain, brand profile (the QC brands:
   learnprompt, Life Safe, Sleep Ready, or none), placements, ad length (15/20/30 s).
2. **Scripts (Claude).** N scripts, each split into beats with target seconds:
   **hook** (0–3 s) · problem · demo · proof · CTA. About 2.5 spoken words a
   second. Every claim must come from the brief. Each script gets 3–5 alternative
   hooks; that is the A/B lever.
3. **Creator.** Pick from the cast: a face image, an ElevenLabs voice, a short
   persona note (how they talk and dress). The cast is saved and reused across ads,
   so a brand's "creator" stays the same person.
4. **A-roll.** TTS per beat → HeyGen Avatar IV (face + audio) → talking-head clips.
   The hook is a separate clip, so swapping hooks never regenerates the body.
5. **B-roll.** For demo and proof beats: product in hand / in use from the
   Marketing tab (Seedance reference with the product image), or i2v from a product
   still, or a Camera Stage frame animated. 3–5 s each.
6. **Edit (Assemble, extended).** Hook → body; B-roll as **cutaways over the
   A-roll's sound** (new); captions from Scribe on the voice track; music ducked
   under speech; CTA end card; AI-disclosure label where the brand profile asks.
7. **QC.** The existing gate on every variant: promote / hold / regen and the one
   variable to change.
8. **Deliver.** Promoted ads only: reframes for each placement, optional upscale,
   a manifest (ad × placement × URL) and the spend per ad.

## Cost per ad (20 s, estimates)

| Part | Cost |
| --- | --- |
| Scripts + hooks (Claude) | ~$0.02 |
| Voice, ~300 characters | ~$0.03 |
| A-roll, ~12 s of HeyGen | ~$1.20 |
| B-roll, 2 × 4 s Seedance 2.0 fast i2v | ~$1.95 |
| Captions + QC | ~$0.05 |
| **First variant** | **~$3.25** |
| **Each extra hook** (3 s HeyGen + voice) | **~$0.35** |

Five hooks on one body cost about $4.70 instead of five full ads at $16. Seedance
2.5 for in-model acting costs about 5× as much for the A-roll ($0.47/s against
$0.10/s); keep it for finals.

## Phases

1. **MVP (M): talking-head ads.** New Video tab **UGC Ads**. Brief → Claude
   scripts with hook variants (editable) → creator (face + voice) → TTS → HeyGen
   per beat → Assemble with captions and music → one 9:16 MP4 per hook. Pure
   modules (`packages/studio/src/ugc.js`: script schema, beat timing, cost,
   timeline) with tests; no paid calls in tests. One live run of ~$5.
2. **Cutaways (M).** Assemble learns overlay parts: a clip shown over another
   part's audio. UGC sends demo/proof B-roll as cutaways. B-roll from the
   Marketing tab, i2v or Camera Stage.
3. **Variants, gate, delivery (M).** Variant table (script × hook × creator),
   Batch-style spend confirm, QC on every variant, reframes, manifest and spend CSV.
4. **Cast and reach (S–M each).** Saved cast with BytePlus trusted faces for
   Seedance acting; HeyGen translate for French and other languages; Higgsfield
   Ads Studio as a second engine once a key is set.

## Decisions for you

- **Default A-roll engine:** HeyGen Avatar IV (cheap, reliable lip sync, still
  framing), or Seedance 2.5 (real acting and camera, about 5× the price, the
  face block on fal).
- **Honesty rules for AI creators:** scripts are demos and explainers by an AI
  presenter, not invented customer testimonials. Fake reviews and made-up results
  are deceptive advertising under Canada's Competition Act (and the FTC in the
  US), and Meta and TikTok want AI content labelled. The script writer refuses
  "I bought this and…" lines unless the brief supplies a real, quotable review.
  Not legal advice; worth a check before selling to clients.
- **Voices:** ElevenLabs stock voices only, or cloned voices with written consent.
- **Where the cast lives:** the Library (tagged items, server-side, shared
  between devices) rather than browser storage.

## Not in scope yet

Real-creator footage editing (that is Clipping), posting to ad accounts, and
measuring ad performance.

## Built: phase 1 (27 October 2026)

**UGC Ads** tab (Video group): `packages/studio/src/ugc.js` (brief, honesty
check, clip planning, cost, Assemble request), `components/UgcStudio.jsx`,
`lib/ugc/writer.js` + `app/api/ugc/scripts` (Claude, structured output, one
repair round), tests in `tests/ugc.test.mjs`.

- **Changed from the plan:** no ElevenLabs step. HeyGen Avatar IV speaks the
  script itself in one of its ~100 stock voices, so a clip is one call. The
  body is one clip per script (not one per beat); jump cuts come from the
  hook → body cut.
- **Honesty:** the system prompt forbids first-person use, invented numbers,
  reviews and endorsements; `honestyIssues()` re-checks every line (on the
  server, with one repair round, and in the browser on every edit). Fake
  testimonials, social proof without real reviews and placeholders block the
  clip; numbers and strong claims not in the brief are flagged to check.
- **Creator:** a photo (upload or Library, re-uploaded to fal because HeyGen
  can't reach `/api/media`), a HeyGen voice, expressive or stable delivery, and
  an optional **Hold it** edit (Nano Banana 2.1, about $0.04) that puts the
  product in the creator's hands. Saved in the tab, not yet in the Library.
- **Assemble** gained `captions: 'speech'` (Scribe on the finished cut, burned
  in house style in a third pass, about a cent a minute) and `badge` (the
  corner "AI-generated" label).
- **Reuse and resume:** clips are keyed by text + photo + voice + style, so a
  made hook or body is never paid for twice; clips running at a reload are
  picked up by request id.

Live test (made-up product "PanPal", one script, two hooks): scripts in one
call with no honesty issues; three HeyGen clips (2.8 s, 3.0 s, 15.0 s, about
$2.10) in about 3 minutes; two 19.8 s ads. The local dev server's ffmpeg has
no libass, so its cuts had no text; the same two ads re-assembled in the
production image came out with captions, label and end card, 1080×1920 at
-14.4 LUFS, no warnings.

Found in the test:
- The spend ledger commits HeyGen's estimate at 12 characters a second
  ($3.10 here); real billing follows the video length (~$2.10).
- Scribe heard "PanPal" as "Pan Pal" once; passing the product name as a
  key term would fix the captions.
- The creator photo sets the scene: a Library portrait of a first-aid
  instructor put a kitchen product in a classroom. Use a photo that fits the
  product, or **Hold it**.
- Not live-tested: **Hold it** and the music bed (both use paths that other
  tabs already exercise).

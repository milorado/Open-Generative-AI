# TomaClip

A self-hosted AI image, video and audio studio that runs every generation on
[fal.ai](https://fal.ai) through a small server-side gateway. One `FAL_KEY` on
the server, a password gate in front, and a set of studios for images, video,
lip sync, ads and batch work.

The name shown in the header and browser tab comes from
`NEXT_PUBLIC_STUDIO_NAME` (default "TomaClip"). The repo, the Docker image and
container, and the server paths still use the old working name `fal-studio`.

It is a fork of [Open-Generative-AI](https://github.com/Anil-matcha/Open-Generative-AI)
by Anil Matcha and contributors (MIT). The upstream project talks to MuAPI's
hosted API; this fork re-points the studios at our own fal gateway, drops the
studios that only worked against MuAPI's servers, and adds Presets and Batch.

---

## Setup

Requirements: Node.js 22.18+ (developed on 24) and npm. The app runs on
Next.js 16.

```bash
git clone <this repo> fal-studio && cd fal-studio

# Either the one-shot script (install + build of the studio workspace package)
npm run setup

# ...or the minimal version (the app compiles packages/studio from source)
npm install
```

Create `.env.local` in the repo root (see `.env.example`):

| Variable | Required | What it does |
| --- | --- | --- |
| `FAL_KEY` | yes | fal API key. Server-side only; never sent to the browser. Create one at fal.ai → Dashboard → Keys. |
| `STUDIO_PASSWORD` | in production | Password for the login page. With it set, every page and API route needs a session cookie. In production the server refuses API calls (503) if it is not set. Leave it empty in local dev to skip the login. Changing it logs everyone out. |
| `ANTHROPIC_API_KEY` | no | Powers the **Direct** button in Presets, which rewrites your prompt with Claude before it is sent. Without it the button is unavailable; everything else works. |
| `NEXT_PUBLIC_STUDIO_NAME` | no | Name shown in the header, login page and tab title. Defaults to "TomaClip". Baked in at build time. |

Run it:

```bash
npm run dev          # http://localhost:3000
```

---

## Studios

| Studio | What it does |
| --- | --- |
| **Image** | Text-to-image and image-to-image (reference images, Draw-to-edit). |
| **Cinema** | Image generation with camera, lens, focal-length and aperture controls that are compiled into the prompt. |
| **AI Influencer** | Point-and-click character builder (species, face, eyes, skin, body, style) that composes a prompt for an image model. |
| **Video** | Text-to-video, image-to-video (first/last frame) and video-to-video models. |
| **Clipping** | Long video → vertical short clips: transcription (ElevenLabs Scribe on fal), Claude-picked highlights, 9:16 / 1:1 / 4:5 crop, -14 LUFS, burned-in captions, .srt per clip. Needs ffmpeg with libass (the Docker image has it). |
| **Lip Sync** | Portrait image + audio (or a script, for HeyGen Avatar IV) → talking video, or video + audio → re-synced video. |
| **Body Swap** (Recast) | Drive a character image with the motion of a source video. |
| **Re-shoot** | The same clip from a new camera angle (re-angled first frame, then MiniMax H3). |
| **Assemble** | Clips, stills and title cards → one finished MP4: cuts, crossfades or dips to black, burned-in titles and captions, a music bed that ducks under speech, -14 LUFS. Free (ffmpeg on the server; text needs libass, which the Docker image has). Storyboard, Cinema and the Library send parts here. |
| **Marketing** | Product image (+ optional avatar, extra references and an optional reference clip you upload) → video ad via a reference-to-video model. |
| **Audio** | Music and speech models. |
| **Presets** | One-click recipes: pick a preset, fill its slots and media, run. |
| **Storyboard** | Plot or scenario-writer branch map → Claude-planned panels → line-art sketches → optional key frames → animated shots. |
| **Batch** | Run a preset over many rows, with A/B variants, a QC gate (promote / hold / regen) and tracker CSV export. |
| **Library** | Every output from every studio, copied to `DATA_DIR`, with search, favorites, tags, spend totals and **Send to HyperFrames** (a ready-to-render captioned project). |

Every model shown in the pickers comes from the catalog in
`packages/studio/src/models.js`; the pickers only list what the gateway can run.

### Presets

Recipes live in `packages/studio/src/presets/presets.js`. Each preset names a
catalog model, a prompt template with `{{slot}}` placeholders, the slots and
media inputs the user fills in, and any fixed settings (aspect ratio, duration,
resolution). `packages/studio/src/presets/runPreset.js` turns a preset plus the
user's inputs into a normal studio request and runs it.

Most presets are distilled from our production prompt-writing skills, and the
templates follow the same house rules (concrete visible action instead of mood
words, motion from the first frame, a stated final frame, pinned spoken lines,
physical camera moves). The comment block at the top of `presets.js` documents
the format and the rules. `node --test tests/presets.test.mjs` validates every
preset against the catalog.

### Director picks and @cast

Image and Video Studio have a **Director** button next to the model picker:
genre, camera, framing, light, film stock, look, grade and an era scrubber
(1960s–2020s), plus camera move and speed ramp in Video. Picking a genre sets
the axes that suit it; you can change them after. The picks are added after
your prompt, as their own paragraph, when you press Generate; the textarea
keeps what you wrote, and each studio remembers its picks in the browser. Speed
ramps are asked for in words only: the clip is not retimed afterwards.
Vocabulary and builders: `packages/studio/src/director/catalog.js`.

**Cast:** in the Library, open an image, give it a title and set **Cast** to
Character, Product or Place (this adds the `cast` tag; Product and Place add
`cast:product` / `cast:place`). Optional notes describe it in words. Then
type `@` in an Image or Video Studio prompt and pick it, e.g.
`@Mara holds @Glow Serum`. Images with the same title are one member with
several pictures. At Generate:

- every mention's first occurrence becomes "Mara (notes)" in the prompt;
- on an Image Studio edit model that takes several images, the cast's pictures
  are appended to the images you uploaded (one per member, characters first,
  then up to three per character while slots last) and the prompt says which
  reference image holds whom; the chips under the prompt show "pictures" or
  "words only";
- a picture whose backend URL has expired (BytePlus, Replicate) is re-uploaded
  from its Library copy to fal storage once per session.

Names like `Image1` or `Video2` are reserved so they can't shadow the
`@Image1` reference handles. Code: `packages/studio/src/cast/mentions.js`,
`components/CastPromptTextarea.jsx`, `components/DirectorControl.jsx`; tests:
`tests/director-catalog.test.mjs`. Both are adapted from OpenField (MIT, see
[THIRD-PARTY-NOTICES.md](THIRD-PARTY-NOTICES.md)).

### Batch

Batch runs one preset over many rows:

- **Rows from CSV**: import a CSV whose columns map to the preset's slots and
  media URLs, or edit rows in the table.
- **A/B variants**: pick one variable (a slot) and give it two or more values;
  each row is expanded into variants that differ in exactly that one variable,
  so results are comparable.
- **Concurrency**: jobs go through a queue with a configurable number in
  flight; failures stay in the table and can be retried.
- **Export**: download the tracker as CSV (inputs, variant, status, output URL)
  to review or feed into other tools.

The non-React logic is in `packages/studio/src/batch/` (CSV I/O, row mapping,
variants, queue, export) and is covered by `tests/batch.test.mjs`.

**QC gate**: "Run QC" / "QC all done rows" checks finished clips with a Node port
of the qc-gate `shorts_lint` checks (frame 0, static open, frozen screen, dead
tail, audio, loudness, true peak, loop seam — same thresholds) plus a Claude
vision review of the brand hard rules (`lib/qc/`, `POST /api/qc`). The verdict
and the qc-gate tracker columns go into the CSV export. Without
`ANTHROPIC_API_KEY` the review is skipped and rows hold rather than promote.

### Library and spend caps

Every gateway job is recorded in a SQLite database under `DATA_DIR` (default
`./data`), and finished outputs are copied from fal's CDN to `DATA_DIR/media`.
Before anything is sent to a backend the gateway prices it
(`packages/studio/src/pricing.js`, prices from fal's model pages; Higgsfield
jobs use its `/estimate` endpoint) and refuses with **402** when it would exceed
`MAX_REQUEST_USD` or the UTC-day `DAILY_SPEND_CAP_USD`. Failed jobs count $0.
Paid calls outside the gateway go in the same ledger and count against the same
caps (`lib/spend/metered.js`): every Claude call (Storyboard, Clipping, Director,
QC, the clip describer) is priced from its request, refused with 402 when it
would cross a cap, and settled at what the reply's usage cost; Clipping's fal
transcription is priced from the audio length. A Claude reply that broke off
mid-stream keeps its estimate (it may be billed). The Storyboard studio shows
the planning price on its Plan button before anything is sent.
See `.env.example` for the knobs.

### Uncertain submissions and retries

A timeout, lost response, or malformed successful response may mean the provider
accepted a paid job. The gateway returns **409** with `submission_uncertain`,
keeps the spend reservation and does not fall back to another provider. Check
the provider's task/billing dashboard before deliberately starting a new request.
Retries using the same endpoint and `Idempotency-Key` replay the ledger entry,
including after a server restart; a new Generate click is a new request.
Only a definitive provider refusal releases that key and refunds its estimate.
The ledger migrates existing databases to schema v5 on startup; back up `DATA_DIR`
before upgrading. Clipping now registers final MP4 outputs and SRT text in the
Library, and local-copy recovery drains all pending pages. Previously skipped
copies can be retried from the Library after upgrading.

### BytePlus backend for Seedance 2.5 (optional)

With `BYTEPLUS_API_KEY` set, the three Seedance 2.5 endpoints (text, image and
reference to video) run on BytePlus ModelArk, ByteDance's own API, at about half
fal's price (e.g. 10 s at 720p ≈ $2.31 vs $4.73). fal stays the automatic
fallback: when BytePlus already has `BYTEPLUS_MAX_CONCURRENCY` tasks running
(default 3, the individual-account limit), new tasks wait in BytePlus's own
queue (`BYTEPLUS_WHEN_BUSY=fal` sends them to fal instead); when BytePlus refuses
a submit, the request runs on fal. Tasks expire after 3 h; the library records
the tokens BytePlus actually billed. BytePlus deletes outputs after 24 h, so the server watches each
task until it finishes and the library copies the video. Its terms forbid
offering the API to outside users inside a creation tool, and real human faces
need BytePlus's verified-portrait process. Code: `lib/byteplus/`.

**Faces:** Seedance 2.5 refuses faces it takes for real people, AI characters
included. On BytePlus, faces made by Seedream 5 text-to-image or Seedance (incl.
the last frame each job now returns) on the same account are trusted for 30
days; preset digital characters and the private portrait library work via
`asset://` ids. Set `NEXT_PUBLIC_BYTEPLUS_MODELS=1` to show *Seedream 5 ·
trusted face (BytePlus)* in Image Studio. Requests with BytePlus-only inputs stay
on BytePlus, and face blocks aren't retried on fal. Full rules and workflow:
**[docs/seedance-faces.md](docs/seedance-faces.md)**.

**Cast with voices.** A cast character is a trusted face, a voice reference (the
voice over a black screen, made in the Library), a name and one line of
description. Pick it in Video Studio, Storyboard or Batch on *Seedance 2.5
Reference*: faces go as `@Image…` and voices as `@Video…`, and each of their
lines asks for that voice. BytePlus faces keep their original link and age, and
the studio warns once they go stale. See **[docs/cast.md](docs/cast.md)**.

### Replicate backend (optional)

With `REPLICATE_API_TOKEN` set, models whose official Replicate listing is
cheaper than fal run there: FLUX.3 image (50–74%), Kling 3 motion control
(29–44%), HeyGen translate (33%) and Nano Banana 2.1 (16%). LTX-2.5 fast runs on
fal since Replicate's LTX listing stopped working on 2026-10-26. Requests Replicate
can't run exactly as asked (an option it lacks) and any submit it refuses go to
fal; so does a job Replicate accepted and then failed because the model refused to
run (retired or removed), which was never billed. Any other failure is shown, not re-run. Replicate
deletes outputs an hour after a prediction, so the server watches each one and
the library copies it. Prices and the comparison: [docs/backend-pricing.md](docs/backend-pricing.md).
Code: `lib/replicate/`.

### 3D Studio and the Tripo backend (optional)

Sidebar → **3D**: image or text to a textured 3D model (GLB) with Tripo P2
(clean, game-ready topology) or H3.1 (more detail, cheaper), shown in an
in-browser three.js viewer (orbit, turntable, animation clips) and saved in the Library under **3D**.
With `TRIPO_API_KEY` set, the four endpoints run on Tripo's own API; fal's
Tripo listings are the fallback at the same price. Content-policy refusals
aren't retried on fal.

A finished model can be rigged and exported:
- **Rig check:** free.
- **Auto-rig:** $0.25. Bipeds can use Mixamo (default), Unity, Unreal, VRM or
  ActorCore bones. Meshy on fal is the $0.80 backup.
- **Animation presets:** $0.10 each, up to 5 per run, playable in the viewer.
- **Export:** to FBX, GLTF, USDZ, OBJ, STL or 3MF for $0.05.

**Camera Stage** (3D → Camera Stage, or **Set up a shot** on a finished model):
frame a GLB like a real camera, then turn the shot into a photoreal first
frame. Orbit, camera height, distance, lens (14–135 mm full-frame), aim, roll,
16:9 / 9:16 / 1:1 / 4:3 and a pose for animated models, in a free three.js stage.
**Keep the look** sends the lit snapshot to an image edit (Nano Banana 2.1 by
default, about $0.04); **Depth only** sends a depth map rendered from the model
to Z-Image Turbo ControlNet (under a cent) and takes the look from your words.
A frame goes on to the Video Studio as the first frame, or to Assemble as a still.

Plan and test notes: [docs/3d-tab-plan.md](docs/3d-tab-plan.md).
Code: `lib/tripo/`.

### Higgsfield backend (optional)

With `HIGGSFIELD_API_KEY` + `HIGGSFIELD_SECRET` set, the gateway also runs
Higgsfield-only models (Soul 2 / Cinema, Soul ID, Cinema Studio 4, Genjutsu,
Ads and Marketing Studio images; endpoints prefixed `hf-`). Set
`NEXT_PUBLIC_HIGGSFIELD_MODELS=1` at build time to list them in the pickers.
Details in `lib/higgsfield/README.md`.

---

## Architecture

```
browser (studios)
  │  POST /api/api/v1/<endpoint>         submit   → { request_id }
  │  GET  /api/api/v1/predictions/<id>/result     → { status, outputs }
  │  POST /api/api/v1/upload_url         signed fal storage URL
  ▼
Next.js route  app/api/api/v1/[[...path]]/route.js   (holds FAL_KEY)
  │  lib/falGateway.js: look up the catalog entry, map fields, submit
  ▼
fal queue  (fal.queue.submit / status / result)
```

- The studio client (`packages/studio/src/muapi.js`, name kept from upstream)
  still sends the request shapes the studios were written for:
  `{ prompt, aspect_ratio, images_list, image_url, video_files, ... }` to
  `/api/api/v1/<endpoint>`.
- `lib/falGateway.js` finds the catalog entry for `<endpoint>` in `models.js`.
  Each entry's `fal` block declares the fal endpoint id, the fields that
  endpoint accepts, and how studio fields map onto them (for example
  `images_list` → `image_urls`, durations sent as strings, default values).
  Fields the endpoint does not accept are dropped, so the studios can't send
  something fal will reject.
- Jobs run on fal's queue; the browser polls through the gateway. The request
  id handed to the browser encodes the endpoint so polling needs no state.
- **Uploads go straight to fal storage**: the browser asks the gateway for a
  signed upload URL (`lib/upload.js`), then PUTs the file to fal's CDN itself.
  File bytes never pass through our server. Generated media is served from
  fal's CDN (`*.fal.media`).
- `proxy.js` (Next.js 16's name for middleware) adds security headers and the password gate
  (`lib/session.js`, signed cookie, no server-side state), and blocks the
  upstream MuAPI-only routes.
- The app shell is `components/StandaloneShell.js`; studios are React
  components in `packages/studio/src/components/`.

### Adding a model

1. Find the model on fal and note its endpoint id (e.g. `fal-ai/flux/schnell`).
2. Read its input schema:
   `https://fal.ai/api/openapi/queue/openapi.json?endpoint_id=<endpoint id>`
   (look at `components.schemas.*Input` for field names, enums and defaults).
3. Add an entry to the right list in `packages/studio/src/models.js`
   (`t2iModels`, `i2iModels`, `t2vModels`, `i2vModels`, `v2vModels`,
   `lipsyncModels`, `audioModels`, `referenceModels`, ...): an `id`/`endpoint`,
   display `name`, `provider`/`provider_name`, the `inputs` the studio UI should
   offer, and a `fal` block with `id`, `fields` and any field mapping/defaults.
   Copy a similar existing entry; the comments in `models.js` explain each key.
4. Run `node --test tests/falGateway.test.mjs`. It checks that every input a
   catalog entry offers maps to a field its fal endpoint accepts.
   Then run `node scripts/check-catalog.mjs`, which compares every entry with
   fal's live schemas (field names, required inputs, allowed enum values).
   If the model takes a prompt in a new kind of studio, give it a profile in
   `lib/director/prompts.js` (`tests/director.test.mjs` enforces this).
5. If you removed models, bump `CATALOG_VERSION` in
   `components/StandaloneShell.js` so saved selections reset.

---

## Thumbnails and local media

The studios do not load images from anyone else's servers. Option tiles, preset
cards and the landing cards are files in `public/`, declared in
`packages/studio/src/components/localMedia.manifest.json`:

| Set | Folder | Used by |
| --- | --- | --- |
| `influencer` | `public/influencer/` | AI Influencer builder tiles (one per option id) |
| `marketing-formats` | `public/marketing/formats/` | Marketing format cards |
| `marketing-avatars` | `public/marketing/avatars/` | Marketing avatar presets (uploaded to fal storage when picked) |
| `hero` | `public/hero/` | The four floating cards above "START CREATING WITH ..." |

Each item has a prompt and a `file` that stays `null` until the image exists.
Anything without a file renders as a gradient placeholder tile with its label,
so a fresh checkout works without them. Provider marks in the model pickers are
local monograms (`ProviderBadge.jsx`), not logo files.

To generate the images with fal (costs a few cents with the default
`fal-ai/flux/schnell`):

```bash
node scripts/generate-influencer-thumbnails.mjs --dry-run   # list what is missing
node scripts/generate-influencer-thumbnails.mjs             # AI Influencer tiles
node scripts/generate-marketing-thumbnails.mjs              # Marketing cards, avatars, hero cards
node scripts/generate-thumbnails.mjs --only=hero            # any set(s), comma-separated
```

Options: `--dry-run`, `--only=<set,...>`, `--model=fal-ai/flux/schnell|fal-ai/nano-banana-pro`,
`--concurrency=N` (default 4), `--limit=N`. The scripts read `FAL_KEY` from the
environment or `.env.local`, skip images that already exist, and update the
manifest after each image. To redo one, delete its file (or edit its prompt and
delete the file) and run again. To add an AI Influencer option, add it to
`TABS_CONFIG` in `AiInfluencerStudio.jsx` and an item with the same id to the
manifest.

---

## Tests

```bash
npm test                     # same as: node --test tests/*.mjs
node --test tests/falGateway.test.mjs
```

Tests cover the gateway field mapping, presets, batch logic, sessions, the
upload signer, pricing, the library and spend caps, HyperFrames export, the
storyboard planner, clipping, QC, the Higgsfield adapter, and the Director
catalog and @cast resolution. They need no
network or API keys; the media tests use ffmpeg when it is installed.

---

## Not supported

- **The Electron desktop build** and its local-inference engines from upstream
  have been removed.
- **Workflows, Agents, Design Agent, Vibe Motion and Apps** ran on
  MuAPI's hosted backend. Their app routes have been removed (`proxy.js`
  answers their paths with a 404); the studio components are still in
  `packages/studio/src/components/` for reference but are not exported or
  mounted. The `packages/Vibe-Workflow`, `packages/Open-Poe-AI` and
  `packages/Open-AI-Design-Agent` submodules are no longer installed or used.

---

## Deployment notes

- Set `STUDIO_PASSWORD`. Without it, production builds refuse API calls.
- Set `FAL_KEY` as a server-side secret only. `NEXT_PUBLIC_STUDIO_NAME` is
  public and baked in at build time.
- Uploads go from the browser directly to fal storage, so the server's request
  body limit doesn't apply and the server needs no disk for media. The CSP in
  `proxy.js` allows `connect-src` to fal's storage hosts for this.
- Generated media is copied to `DATA_DIR/media` by the library; keep
  `DATA_DIR` on a persistent volume and back it up (`deploy/backup.sh`).
- Run the thumbnail scripts before deploying if you want real images instead
  of placeholder tiles; commit the generated files and the updated manifest.
- `npm run build && npm start`, or use the `Dockerfile` / `docker-compose.yml`.
  **[DEPLOY.md](DEPLOY.md)** is the step-by-step runbook for our VPS
  (CloudPanel reverse proxy, Let's Encrypt, `deploy/deploy.sh`).

---

## Credits and license

Based on [Open-Generative-AI](https://github.com/Anil-matcha/Open-Generative-AI)
by Anil Matcha and contributors, released under the MIT License. This fork keeps
that license: the `LICENSE` file must stay in the repository and its copyright
and permission notice must be included in all copies or substantial portions of
the software.

The Director vocabulary and @cast mentions are adapted from
[OpenField](https://github.com/wexloops/openfield) by David Wexler / Strangeloop
Studios (MIT). Its notice is in [THIRD-PARTY-NOTICES.md](THIRD-PARTY-NOTICES.md).

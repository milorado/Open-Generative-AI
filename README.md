# fal-studio

A self-hosted AI image, video and audio studio that runs every generation on
[fal.ai](https://fal.ai) through a small server-side gateway. One `FAL_KEY` on
the server, a password gate in front, and a set of studios for images, video,
lip sync, ads and batch work.

The name shown in the header and browser tab comes from
`NEXT_PUBLIC_STUDIO_NAME`; "fal-studio" is just the working name of this repo.

It is a fork of [Open-Generative-AI](https://github.com/Anil-matcha/Open-Generative-AI)
by Anil Matcha and contributors (MIT). The upstream project talks to MuAPI's
hosted API; this fork re-points the studios at our own fal gateway, drops the
studios that only worked against MuAPI's servers, and adds Presets and Batch.

---

## Setup

Requirements: Node.js 20+ (developed on 24) and npm.

```bash
git clone <this repo> fal-studio && cd fal-studio

# Either the one-shot script (submodules + install + build of workspace packages)
npm run setup

# ...or the minimal version
git submodule update --init --recursive && npm install
```

Create `.env.local` in the repo root (see `.env.example`):

| Variable | Required | What it does |
| --- | --- | --- |
| `FAL_KEY` | yes | fal API key. Server-side only; never sent to the browser. Create one at fal.ai → Dashboard → Keys. |
| `STUDIO_PASSWORD` | in production | Password for the login page. With it set, every page and API route needs a session cookie. In production the server refuses API calls (503) if it is not set. Leave it empty in local dev to skip the login. Changing it logs everyone out. |
| `ANTHROPIC_API_KEY` | no | Powers the **Direct** button in Presets, which rewrites your prompt with Claude before it is sent. Without it the button is unavailable; everything else works. |
| `NEXT_PUBLIC_STUDIO_NAME` | no | Name shown in the header and tab title. Defaults to "Studio". Baked in at build time. |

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
| **Lip Sync** | Portrait image + audio → talking video, or video + audio → re-synced video. |
| **Body Swap** (Recast) | Drive a character image with the motion of a source video. |
| **Marketing** | Product image (+ optional avatar, extra references and an optional reference clip you upload) → video ad via a reference-to-video model. |
| **Audio** | Music and speech models. |
| **Presets** | One-click recipes: pick a preset, fill its slots and media, run. |
| **Batch** | Run a preset over many rows, with A/B variants and CSV export. |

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
- `middleware.js` adds security headers and the password gate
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

Tests cover the gateway field mapping, presets, batch logic, sessions and the
upload signer. They need no network or API keys.

---

## Not supported

- **The Electron desktop build** (`electron/`, `npm run electron:*`) and its
  local-inference engines are left over from upstream and are not maintained
  here.
- **Workflows, Agents, Design Agent, Clipping, Vibe Motion and Apps** ran on
  MuAPI's hosted backend. Their components and routes are still in the tree
  for reference, but they are not mounted in the shell and `middleware.js`
  blocks their routes.

---

## Deployment notes

- Set `STUDIO_PASSWORD`. Without it, production builds refuse API calls.
- Set `FAL_KEY` as a server-side secret only. `NEXT_PUBLIC_STUDIO_NAME` is
  public and baked in at build time.
- Uploads go from the browser directly to fal storage, so the server's request
  body limit doesn't apply and the server needs no disk for media. The CSP in
  `middleware.js` allows `connect-src` to fal's storage hosts for this.
- Generated media lives on fal's CDN; download anything you want to keep.
- Run the thumbnail scripts before deploying if you want real images instead
  of placeholder tiles; commit the generated files and the updated manifest.
- `npm run build && npm start`, or use the `Dockerfile` / `docker-compose.yml`.

---

## Credits and license

Based on [Open-Generative-AI](https://github.com/Anil-matcha/Open-Generative-AI)
by Anil Matcha and contributors, released under the MIT License. This fork keeps
that license: the `LICENSE` file must stay in the repository and its copyright
and permission notice must be included in all copies or substantial portions of
the software.

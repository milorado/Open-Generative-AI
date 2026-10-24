# Plan: a 3D tab for fal-studio

Image or text to 3D model, then auto-rig and animate, with a 3D preview and the
Library. **Tripo's own API (V3) is the primary backend, with fal as the backup**,
following the same pattern as BytePlus and Replicate. Researched 2026-10-24 from
Tripo's V3 docs (developers.tripo3d.ai) and fal's model schemas and billing
data.

**Status: phase 1 built (2026-10-24).**
- **Code:**
  - `lib/tripo/`: client, request mapping and `tp_` request ids.
  - A `tripo` gateway backend ahead of fal.
  - Four catalog endpoints with fal fallbacks: `tripo-p2-text`,
    `tripo-p2-image`, `tripo-h31-text` and `tripo-h31-image`.
  - `model3d` pricing, in both `PRICES` and `TRIPO_PRICES`.
  - A Library `model` kind (GLB served as `model/gltf-binary`), with a 3D
    filter and viewer.
  - The **3D Studio** tab (sidebar → 3D), using `<model-viewer>` 4.4.0.
- **Tested:**
  - fal H3.1 bare ($0.10): a GLB plus a preview went into the Library and
    the viewer.
  - Tripo's live API with a fake key: the auth error was mapped correctly.
  - **A real Tripo task.** H3.1 text, bare, run through the 3D Studio:
    - Tripo finished it in 85 s and billed 10 credits ($0.10), matching the
      estimate.
    - The output came from `tripo-data.rg1.data.tripo3d.com`, which
      `*.tripo3d.com` covers. It was stored as `binary/octet-stream` and is
      served as `model/gltf-binary`.
- **Fixes from that test:**
  - Tripo's file host sends no CORS header, so the browser can't load its
    files from our page. The 3D Studio now shows the Library's local copy.
  - The viewer now loads at once. It used to wait until scrolled into view,
    so below the fold it never started.

**Status: phase 2 built (2026-10-24, uncommitted).**
- **New tool endpoints:** `tripo-rig-check`, `tripo-rig`, `tripo-animate` and
  `tripo-export`.
  - `tripo-rig` falls back to Meshy rigging on fal (`fal-ai/meshy/rigging`).
  - The other three run only on Tripo.
- **Source resolution:** each tool takes the `source_request_id` of an
  earlier job. `lib/tripo/source.js` turns it into Tripo's `input`:
  - a Tripo task id, for anything Tripo made;
  - a public URL (fal), which is also what Meshy is given;
  - an uploaded `file_token`, for local-only copies.
- **3D Studio:** a next-steps panel (`ThreeDNextSteps.jsx`).
  - **Rig:** the rig check, rig type, and bone naming (Mixamo by default;
    Unity, Unreal, VRM, ActorCore and Tripo one click away).
  - **Animate:** up to 5 presets, with an "in place" option.
  - **Export:** FBX, GLTF, USDZ, OBJ, STL or 3MF.
  - An **animation clip picker** in the viewer.
  - Non-GLB files show as downloads.
- **Prices:**
  - Tripo: check free, rig $0.25, $0.10 per animation, export $0.05.
  - Meshy backup rig: $0.80.
- **Shared options:** live in `packages/studio/src/threeD.js`. 310 tests pass.
- **Live test on Tripo (2026-10-24),** run in the studio, 70 credits ($0.70)
  in total:
  - **Model:** an H3.1 character.
  - **Rig check:** riggable, biped.
  - **Rig:** Mixamo bones, $0.25.
  - **Animate:** idle and walk, $0.20. Both clips play in the viewer.
  - **Export:** FBX with the `mixamorig` skeleton and 397 animation curve
    nodes, $0.05.
- **Found and fixed in that test:**
  - **Task ids:** Tripo's real task ids are UUIDs, not `task_…`, so the
    `task_` check was dropped.
  - **Lost animations on export:** converting an animated GLB **by URL**
    dropped its animation. Every Tripo-made source now goes **by task id**,
    which keeps it.
  - **Animation not starting:** autoplay didn't start the clip, so the viewer
    now starts the first clip itself.
  - **Collapsed viewer:** the viewer wrapper had lost the panel's absolute
    positioning, which collapsed it.
- **Not tested live:** the Meshy backup, which only runs when Tripo is down
  or not configured.

## Why this split

- **Generation costs the same either way** ($0.01 per Tripo credit on both), so
  fal is a free-of-charge backup for generation.
- **Rigging and animation only exist on Tripo's own API.** Tripo charges $0.25
  per rig and $0.10 per animation. fal's only rigging is Meshy at $0.80. Tripo
  also has extras fal doesn't offer: FBX/USDZ conversion, retopology, smart UV
  and part segmentation.
- **Hunyuan 3D and Trellis 2 are fal-only**, so they stay on fal as
  alternative generators.

## What you'd be able to do

1. **Make a model.** Text → 3D or image → 3D, where the image is an upload or
   anything from the Library (a Seedream character, a product shot). Options:
   texture quality, PBR, quad mesh (P2), polycount limit, real-world size in
   metres, seed.
2. **Look at it.** A 3D viewer in the browser: orbit, zoom, lighting and
   animation playback, using Google's `<model-viewer>` (Apache-2.0).
3. **Rig it.** Tripo's free rig check suggests a rig type (biped, quadruped,
   bird, snake, fish…), then one click rigs it. Bipeds can use **Mixamo**,
   **Unity Humanoid**, **Unreal** or **VRM** bone names. Unity is what Island
   Angler needs.
4. **Animate it.** Choose up to 5 presets per run (idle, walk, run, jump,
   slash, shoot, hurt, fall, climb, dive, turn; 90+ on the older biped rig),
   with an "in place" option for game loops.
5. **Export it.** GLB for the web, FBX for Unity, Unreal and Blender. All
   versions (raw, rigged, animated) are saved in the Library under a new
   **3D** filter, with the preview render as the thumbnail.

## Models and prices

| Model (picker label) | Primary | Backup | Price per model |
|---|---|---|---|
| **Tripo P2**: clean topology, quads, game-ready | Tripo `P2-20260801` | fal `tripo3d/p2/*` | $1.00 bare, $1.10 textured (+$0.10 to $0.20 for HD or 8K texture) |
| **Tripo H3.1**: most detail, cheapest | Tripo `v3.1-20260211` | fal `tripo3d/h3.1/*` | $0.20 bare, $0.30 textured (+$0.20 detailed geometry) |
| **Hunyuan 3D 3.1 Pro** | fal | none | $0.375 |
| **Trellis 2** | fal | none | $0.25 / $0.30 / $0.35 (512 / 1024 / 1536) |
| Rig check | Tripo | none | free |
| Auto-rig | Tripo `v3.0-20260909` | fal Meshy rigging (different skeleton, labelled as such) | $0.25 (Meshy $0.80) |
| Animations | Tripo | none (pinned to the Tripo rig) | $0.10 each |
| Convert to FBX / USDZ / OBJ | Tripo | none | $0.05 basic, $0.10 advanced |

**A typical game character:** P2 textured ($1.10) + rig ($0.25) + idle, walk
and run ($0.30) + FBX for Unity ($0.05) = **about $1.70**. On fal alone it's
$1.90 before Meshy's animation charge (not verified yet), and there's no Unity
bone naming.

## How it works under the hood

Follows the existing backend pattern (`lib/byteplus/`, `lib/replicate/`).

- **`lib/tripo/client.js`:** Bearer auth to `https://openapi.tripo3d.ai/v3`.
  It creates tasks, reads them (`GET /tasks/{id}`), uploads files
  (`POST /files`), and maps Tripo's error codes:
  - 2010 out of credits and 1000/1001 bad key → "account problem" (502).
  - 1007 and 2000 rate/concurrency → busy (429), which falls back to fal.
  - **2008 content policy / `banned` → no fallback**, the same rule as the
    Seedance face block.
- **`lib/tripo/models.js`:** our endpoints mapped to Tripo request bodies and
  to the fal equivalents. Request ids are prefixed `tp_`.
- **Chaining:** rig and animate take the *Tripo task id* of the previous step,
  so the Library keeps each Tripo task id. A model made on fal can still be
  rigged on Tripo by URL. Animation requests are pinned to Tripo, like
  BytePlus-only inputs.
- **Billing truth:** each finished Tripo task reports `credits_consumed`. The
  gateway records it as the billed amount, the same way it does for BytePlus.
- **Watching and copying:** every Tripo task is watched server-side and its
  outputs are copied into the Library. This reuses the shared `watchJob`.
  Tripo's output expiry isn't documented, so copy at once.
- **Concurrency (Tripo defaults per account):** P-series 5, H-series 10,
  animation 10. When full, Tripo returns 429 and the request goes to fal.
- **fal side:** `extractOutputs` learns fal's 3D output fields (`model_mesh`,
  `model_glb`, `model_urls`, `rigged_character_glb` / `_fbx`, `rendered_image`).
- **Library:** a new `model` kind with `glb` (`model/gltf-binary`) and `fbx`
  file types, a 3D filter, a size cap that allows Tripo's 150 MB maximum, and
  the preview image as thumbnail. FBX downloads only; it is never shown inline.
- **Spend caps:** Tripo and fal prices go in `pricing.js`, so caps and the
  Billed row work as they do for every other model.

## Phases

**Phase 1: make and view (M, about one session)**
- Tripo client and backend with fal fallback: text and image → 3D for P2 and
  H3.1.
- 3D tab: inputs, model picker, cost estimate, viewer, result history.
- Library `model` kind, GLB serving and thumbnails.
- Prices, tests, and a live check with a fake key, as for Replicate.

**Phase 2: rig, animate, export (M)**
- Rig check, then rig (skeleton choice), then animation presets (multi-select,
  in place), then FBX/GLB/USDZ export.
- Meshy rigging on fal as the backup rig.
- Animation clips playable in the viewer.

**Phase 3: optional extras (L, pick later)**
- Hunyuan 3D and Trellis 2 as alternative generators (fal only).
- Multiview → 3D from a Seedream character turnaround, for more accurate
  characters.
- **Previz to video:** record a turntable or an animation from the viewer as
  MP4 and send it to Seedance 2.5 as a reference video (BytePlus documents
  plain blockout videos as camera and motion guides). For example, a rigged
  CPR demonstration drives a Life Safe clip.
- Hand-off to Blender or Unity (Blender connection, Island Angler import).

## What you'd need to do

1. **Tripo API key:** go to [developers.tripo3d.ai](https://developers.tripo3d.ai/en)
   → *Get API key* (console). Add it to `.env.local` as `TRIPO_API_KEY=…`.
2. **Credits:** *Buy credits* on the same site. The minimum is $1, credits
   never expire, and there are no refunds. $10 covers about 6 full game
   characters or 30 H3.1 models. Check whether your account shows free
   starter credits first.
3. **One decision:** the default skeleton naming for rigs. I'd default to
   **Mixamo** (most portable; Unity retargets it) with **Unity** one click
   away.

## Unknowns the first live test settles (about $2)

- Tripo's real output host and how long its links last. The docs only show
  `cdn.tripo3d.ai` as an example.
- Task-id chaining from generate to rig to animate working as documented.
- `credits_consumed` matching the price table.
- fal's 3D output shape matching its schema.
- `<model-viewer>` playing Tripo's animated GLBs.

Sources: [Tripo pricing](https://developers.tripo3d.ai/en/pricing),
[Tripo V3 docs](https://developers.tripo3d.ai/llms.txt) (image-to-model P/H,
rig, retarget, rig-check, task lifecycle, rate limits, error handling), fal
model pages and OpenAPI schemas for `tripo3d/p2/*`, `tripo3d/h3.1/*`,
`fal-ai/hunyuan-3d/v3.1/pro/image-to-3d`, `fal-ai/trellis-2` and
`fal-ai/meshy/rigging*`.

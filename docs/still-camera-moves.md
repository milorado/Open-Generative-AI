# Camera moves on a still (plan, not built)

Intake batch 13 asked for Chucksi's "fly a camera through a still": push-in,
dolly zoom, arc, crane and so on rendered from one image in the browser, with
no paid model call. Free 2.5D motion for First Aid Town thumbnails and Life Safe
stills. This is the plan; the shot-designer half of the batch-13 port shipped as
Director axes (`packages/studio/src/director/catalog.js`).

## How Chucksi does it

Source: https://github.com/ChuckGPTX/massless at `1ce581b` (MIT), `public/js/`:

| File | Lines | What it does |
| --- | --- | --- |
| `depth.js` | 318 | Depth Anything V2 Small through Transformers.js (WebGPU, else WebAssembly), refined; `heuristicDepth()` fallback (ground plane + centred subject bulge, nudged by luminance) when the model can't load |
| `renderer.js` | 594 | WebGL2: the still and its depth map become a mesh whose vertices move along their own rest-camera rays (the rest frame matches the source exactly); pass 1 depth of field, pass 2 lens/film finish; triangles across depth cliffs are cut |
| `moves.js` | 451 | 28 moves as pure functions of t (0..1) → eye, target, fov, roll, focus, in units of the rest distance, so they behave the same at any resolution |
| `math.js` | 73 | mat4 / vec3 |
| `recorder.js` | 124 | WebCodecs H.264 + mp4-muxer, frame by frame (exact timing); MediaRecorder fallback |

Nothing in Tomaclip does any of this today: Camera Stage poses a 3D model and
sends a depth map to a paid ControlNet; it never renders motion itself.

## Why it is not in this branch

1. **The depth model's delivery is an owner decision.** Chucksi imports
   Transformers.js from jsDelivr at runtime. Our CSP (`proxy.js`) allows
   scripts from `'self'` only, and loading a third-party script into a page
   that holds the studio session is a risk we shouldn't take. The clean options:
   - **A. Bundle it:** `@huggingface/transformers` (Apache-2.0) as a client-only
     dynamic import. Adds onnxruntime-web's WebAssembly (tens of MB of static
     assets) to the image; the server bundle is unchanged.
   - **B. Weights:** fetch `onnx-community/depth-anything-v2-small` (~25 MB q8,
     Apache-2.0) from huggingface.co (one `connect-src` entry), or self-host it
     under `/public/models/` (no third party at run time, a bigger image).
   - **C. No model:** `heuristicDepth()` only. No network, no new dependency, but
     the parallax is generic (it assumes a subject in the middle on a floor), so
     moves on busy frames look like a flat card sliding.
2. **It needs eyes-on QA in a browser.** WebGL output can't be judged by unit
   tests; each move should be checked on a few real Life Safe stills (people,
   rooms, a close-up) before it ships.

## Plan

Phase 1, no network (option C), about one session:

- `packages/studio/src/stillMoves/`: port `math.js`, `renderer.js`,
  `moves.js` (start with 6: dolly in, dolly out, dolly zoom, arc left, arc right,
  crane up) and `recorder.js`, MIT header on each file, plus `heuristicDepth()`.
  `mp4-muxer` from npm (MIT) rather than Chucksi's vendored copy.
- UI: a "Move camera" action on an image in the Library and on Image Studio
  results: pick a move and a length (3–6 s), preview live, export MP4 into the
  Library as a video. No backend call, so no spend-ledger row and no cap
  involvement; the Library item notes "rendered in the browser, $0".
- Tests: the pure parts (move paths stay in range, rest frame at t = 0 equals the
  source framing, recorder frame count = round(duration × fps)).
- THIRD-PARTY-NOTICES: Chucksi (already listed; add the new files), mp4-muxer.

Phase 2, real depth (owner picks A + B): swap `heuristicDepth()` for the
Depth Anything V2 **Small** model, keeping the heuristic as the fallback.
Only the Small checkpoint: the Base and Large checkpoints are CC BY-NC 4.0 and
Life Safe's use is commercial.

## Owner decisions

1. Phase 1 only, or Phase 1 then Phase 2?
2. For Phase 2: bundle Transformers.js (A) and fetch the weights from
   huggingface.co or self-host them (B)?

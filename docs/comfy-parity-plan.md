# Comfy "Open Source Higgsfield" parity

Comfy's competition page (comfy.org/open-source-higgsfield, closes 30 October 2026)
shows three apps: Cinematic Studio, Re-shoot and Openjutsu. Their code is in
Comfy-Org/ComfyUI_frontend `apps/website` under GPL-3.0, so we take ideas only
and copy no code. Re-shoot and Openjutsu run on MiniMax H3, whose licence excludes
the US, the EU, the UK and South Korea, so we build the same results on models
we can use.

## Built (quick wins, 24 October 2026)

| Comfy feature | Ours | Where |
| --- | --- | --- |
| Topaz Starlight upscale | Topaz Starlight Fast 2 in the v2v catalog, priced per second | `models.js`, `pricing.js` |
| Openjutsu first-frame anchor | Body Swap puts the character into the video's first frame (Nano Banana 2.1 edit, about $0.04), then swaps from that frame. It is on by default; turn it off with "Anchor off". If the anchor fails, the swap uses the raw image. | `RecastStudio.jsx`, `videoParts.js` |
| Trim to part | When a clip is longer than the model takes, a chip offers a trim. The panel previews the part on a loop and cuts it on the server with ffmpeg, at no cost. | `TrimPanel.jsx`, `/api/tools/video` |
| Keep the source shape | "Match source shape" scales and crops a result back to the source video's width × height. The fitted copy is saved to the Library as a $0 job. | `/api/tools/video` `fit` |
| Before / after | A compare slider plays source and result in sync with a draggable divider, in Body Swap and in the v2v Video Studio. | `CompareSlider.jsx` |
| Cinematic Studio look controls | Look panel: shot size, light, film stock, genre look and colour grade. Each choice adds a few words to the prompt. | `cinema/look.js`, `CinemaLookPanel.jsx` |
| Palette as words | A colour palette sampled from a picture on this device is sent as colour names. The picture never leaves the browser. | `cinema/look.js` |
| Takes A–D | Shoot 1–4 takes in parallel. A failed take shows as a card you can retry. Each take has "Use as ref", "Animate" (opens Video Studio) and "Swap into video" (opens Body Swap). | `CinemaStudio.jsx`, `handoff.js` |
| Model choice in Cinema | Nano Banana Pro / 2.1, FLUX.3, Seedream 5 Pro, GPT Image 2. The aspect ratio snaps to the closest one the model supports. | `CINEMA_MODELS` |

Fixed along the way:

- Body Swap only sent `character_orientation` for an id that does not exist, so
  Kling motion control never got it. The flag is now read from the model's fields.
- Replicate deletes outputs after an hour, so finished Replicate outputs are now
  re-hosted on fal storage and studio links keep working.
- Estimates for upscalers and other per-second models now probe the real input
  length instead of assuming the maximum.

## Next, in order

1. **Leave guard and resume (S).** Body Swap's frame → anchor → swap chain runs in
   the page, so a reload mid-chain loses it. This happened in testing: the anchor
   was paid for and the swap never started. Fix: warn before leaving while a chain
   runs (`beforeunload`). Save the chain's stage and ids, then resume from the
   Library on load: an anchor already made is reused, not bought again.
2. **Capability-driven controls with cost ranges (M).** Build each studio's
   controls from the model's declared inputs, as Video Studio already does. Show a
   price range next to Generate, for example "$0.35–$0.70 depending on length".
3. **Original vs generated audio (S).** After a swap or upscale, offer "Keep
   original audio": ffmpeg remuxes the source audio onto the result for free,
   through a new `remux` op on `/api/tools/video`.
4. **Run reliability (M).**
   - Exponential backoff with jitter on 429 and 5xx polls.
   - Idempotency keys on submit. Higgsfield supports them already; for the others,
     key our own job table so a double click does not double-charge.
   - Cancel on leave where the backend can cancel (BytePlus, fal queue).
5. **Re-shoot (M first, L full).**
   - M: pick a new camera angle for the first frame with an image edit ("same
     scene, camera 30° to the left, low angle"), then animate it with Kling or
     Seedance using the source motion as reference.
   - L: Comfy's true version estimates depth (MoGe), warps the frame in WebGL for a
     preview, then runs a view-change model. Worth it only if an open view-change
     video model we can license appears.
6. **Mask-limited swap (L, low priority).** Swap one person in a group shot: use
   SAM masks from fal, swap inside the mask only, then composite. Kling and Wan
   already swap the main subject well enough for single-person clips.

## The Genjutsu question

There are two ways to get it, and both work in this stack.

- **Higgsfield's own Genjutsu** is already in the catalog: Restyle, Motion
  Transfer and Object Swap, through the Higgsfield backend. It needs a Higgsfield
  API key, and none is set yet. Restyle costs about $0.68 per source second at 720p.
- **Our open clone (Openjutsu-style)** is Body Swap as it now stands:
  1. trim the clip;
  2. anchor the first frame;
  3. swap with one of the following;
  4. match the source shape;
  5. compare.

  Swap models for step 3:

  | Model | Notes |
  | --- | --- |
  | Kling 3 motion control | Standard for drafts, Pro for finals |
  | Wan 2.2 Animate replace | Keeps the background |
  | Seedance 2.5 reference on BytePlus | Prompt "replace the person in Video 1 with Image 1"; trusted-face path for AI characters |

  The open clone costs about $0.07–0.30 per second, against Genjutsu's $0.32–1.63.
  We skip MiniMax H3 because of its licence.

# Comfy "Open Source Higgsfield" parity

Comfy's competition page (comfy.org/open-source-higgsfield, closes 30 October 2026)
shows three apps: Cinematic Studio, Re-shoot and Openjutsu. Their code is in
Comfy-Org/ComfyUI_frontend `apps/website` under GPL-3.0, so we take ideas only
and copy no code. Re-shoot and Openjutsu run on MiniMax H3. H3's open-weight
licence excludes running the weights in the US, the EU, the UK and South Korea.
That doesn't touch us: we are in Canada, and we call fal's hosted H3 API, which
fal's terms cover. (Correction: an earlier version of this doc said we skip H3
because of its licence.)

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

## Built (run reliability, 24 October 2026)

| Comfy feature | Ours | Where |
| --- | --- | --- |
| Leave guard | Body Swap and Video Studio warn before closing or reloading while a run is in flight. | `runGuard.js` `useLeaveGuard` |
| Resume | Body Swap saves its chain after each step: frame, anchor request, anchor image, swap request. After a reload, a swap already sent is picked up again with nothing new to pay. A chain cut off earlier shows a banner offering Resume, which reuses the anchor, or Discard. | `RecastStudio.jsx`, `runGuard.js` |
| Idempotent submits | Every submit carries an `Idempotency-Key`. The gateway answers a repeat of an accepted key with the first `request_id`, so retries and double clicks can't start a second paid job. Refused submits are forgotten so they can really retry. The cache is in memory for 30 minutes. | `lib/idempotency.js`, gateway `POST {endpoint}` |
| Backoff | Polls run every 2 s. After network errors, 429 or 5xx they back off: the wait doubles up to 20 s with jitter, or follows `Retry-After`. Submits retry on network errors and 429 "busy" with the same key. | `muapi.js`, `runGuard.js` `retryDelay` |
| Cancel | `POST predictions/{id}/cancel` cancels jobs still queued on fal, Replicate or BytePlus, recorded as failed at $0. A job that already started keeps running, and the answer says so. Body Swap shows Cancel while its swap is sent. | gateway, `cancelRequest` |
| Original vs generated audio | "Original audio" (Body Swap) and ♪ (Video Studio v2v results) put the source video's sound on a result. It's a free ffmpeg remux, saved to the Library as a $0 job. | `/api/tools/video` `remux` |
| Cost on the button | Swap Body and Generate show the price range across the backends that can run the request. Body Swap's price covers the swap on the measured length plus the anchor. "≤ $X" means a length had to be assumed. | `pricing.js` `costRange`, `formatCostRange` |

We cancel on request rather than when the user leaves. A job that has started is paid for either way, so it is better to finish it and resume than to throw it away.

## Next, in order

1. **Price labels in the other studios (S).** Image, Lip Sync, Audio and 3D still show
   no price (Cinema already does). Use the same `costRange` helper.
2. **Resume for the other multi-step flows (S–M).** Cinema takes and the 3D
   rig → animate → export chain, using the same saved-run helpers.
3. **Re-shoot (M first, L full).**
   - M: pick a new camera angle for the first frame with an image edit ("same
     scene, camera 30° to the left, low angle"), then animate it with Kling or
     Seedance using the source motion as reference.
   - L: Comfy's true version estimates depth (MoGe), warps the frame in WebGL for a
     preview, then runs a view-change model. Worth it only if an open view-change
     video model we can license appears.
4. **Mask-limited swap (L, low priority).** Swap one person in a group shot: use
   SAM masks from fal, swap inside the mask only, then composite. Kling and Wan
   already swap the main subject well enough for single-person clips.

Known gap: Replicate re-hosting is cached in memory. A dev reload or a server
restart while a result is still on Replicate makes a second fal copy. This is
harmless, but the Library could serve as the cache instead.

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
  | MiniMax H3 (reference swap) | Body Swap model `minimax-h3-swap`, the same model Openjutsu uses. Video 1 = source, Image 1 = the anchored frame; $0.06/s at 768p |
  | Seedance 2.5 reference on BytePlus | Prompt "replace the person in Video 1 with Image 1"; trusted-face path for AI characters |

  The open clone costs about $0.06–0.30 per second, against Genjutsu's $0.32–1.63.

### MiniMax H3 as a swap model (added 24 October 2026)

- fal endpoint `minimax/h3/reference-to-video`. There is no dedicated swap
  endpoint; the swap is a prompt over the reference inputs. `referenceSwapPrompt()`
  in `videoParts.js` writes it, naming the inputs the way H3 expects (Video 1,
  Image 1). Anything typed in Body Swap's prompt box is appended as "Also: …".
- Inputs: the source clip goes to `reference_video_urls` (2–15 s each, 15 s
  total). The character goes to `reference_image_urls`: the anchored first frame
  when Anchor is on, the raw image when it is off. Defaults: `768P`, `adaptive`
  aspect.
- Output length is the source length rounded up into H3's 5–15 s range
  (`referenceSwapDuration`). It is billed on that length: $0.05/s at 480p, $0.06 at
  768p, $0.13 at 2K, $0.16 at 4K. 2K and 4K are upscales of the 768p base, so
  768p plus our own upscaler is the better buy.
- Comfy's Openjutsu adds SAM masks so only the person changes. We send no mask.
- Live test, 24 October 2026: a 5 s CPR clip (1920×1080, no audio), with the
  anchored lifeguard frame from Cinema take A, at 768p. It cost $0.30 (the anchor
  was reused through Resume) and was done 43 s after submit. The output is 1344×768,
  5.2 s, 24 fps, and **with generated audio**. Against Kling 3 Standard motion
  control on the same inputs:
  - H3 kept the source's camera push-in, the patient on the floor and the
    interlocked CPR hands. Kling held a wide, static frame with no patient visible.
  - Identity held in both.
  - For full-scene swaps like this, H3 is the better first try; Kling is the backup.
  - After this test H3 became Body Swap's default model. A saved choice from
    before still wins until it is changed in the picker.
  - H3 replaces the sound, so use "Original audio" when the source has sound you
    want to keep.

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

## Built (Re-shoot, 24 October 2026)

A new **Re-shoot** tab (Video group) films a 2–15 s clip again from a new camera
angle. Code: `packages/studio/src/reshoot.js` and `ReshootStudio.jsx`. The steps:

1. **Pick an angle.** There are 11 presets: low, high, overhead, orbit left/right 30°,
   side profile, reverse, closer, wider, over the shoulder, dutch tilt. Optional
   direction text is appended as "Also: …".
2. **Re-angle the first frame (the anchor, on by default).** Nano Banana 2.1 edit
   re-draws the clip's first frame from the new angle (`reangleFramePrompt`), about
   $0.04. If it fails, the re-shoot goes ahead without it.
3. **Re-film with MiniMax H3.** The model is `minimax-h3-reshoot`, the same fal
   endpoint as the H3 swap. The source is Video 1 and the re-angled frame is Image 1.
   `reshootPrompt` keeps every action and its timing and changes only the camera.
   The output length follows the source (5–15 s), at $0.06/s at 768p.
4. **Finish the result.** It gets the same tools as Body Swap: Compare, Anchor
   preview, Original audio, Match source shape, Upscale. Results can also go to
   Body Swap ("Swap a character") or come back to Re-shoot ("Re-shoot again").
   Body Swap results have a "Re-shoot" button.

The run is saved and resumable, idempotent and cancellable while queued, like
Body Swap's. The price on the button includes the anchor. The Director has a
Re-shoot profile, so a prompt it writes only adds to the built-in instruction.

**Live tests, 24 October 2026.** All use the 5 s CPR clip (1920×1080, no audio),
the Low angle preset and the same re-angled first frame, at 768p.
- **First try (reference mode, first prompt).** $0.034 anchor + $0.30. The
  anchor was a convincing low angle, but H3 reproduced the source's camera
  almost exactly.
- **Fix (a): reference mode with a "motion reference only" prompt.** $0.30.
  Still copied the source's camera. H3's reference-to-video holds on to Video 1's
  viewpoint whatever the prompt says.
- **Fix (b): image-to-video from the anchor with the action in words.** $0.30.
  It held a real low angle for the whole shot, starting on the anchor and pushing
  in on the compressions with the patient on the floor. The downsides: the patient
  changed (grey shirt instead of a bare-chested manikin), and the push-in cropped
  the rescuer's head. The prompt now asks for a steady camera with the people fully
  in frame.

- **Head-crop test, New angle.** Low angle with "Keep his whole head and face in
  frame for the entire shot." in the direction box: $0.034 anchor + $0.30, approved
  in the anchor preview. His face stayed fully in frame at a low angle for the
  whole clip. The trade-off: his hands and the patient sit at the bottom edge,
  with the patient mostly out of frame. The New angle prompt now asks for every
  person's head, face and hands in frame by default. That wording extends the
  tested one (it adds hands) and has not been run itself.

**Decision.** Fix (b) is the default mode, "New angle"
(`minimax-h3-reshoot-i2v`, fal `minimax/h3/image-to-video`). Reference mode stays
as "Match motion", with fix (a)'s prompt, for when copying the motion exactly
matters more than the angle.

**"New angle" needs the action in words.** The new `describe` op in
`/api/tools/video` shows Claude 8 frames at medium effort, about a cent per clip
(`lib/media/describe.js`). It runs once when a clip is loaded in New angle mode,
and the result fills an editable "What happens" box before anything is paid for.
On this clip, the first low-effort, 6-frame version misread the CPR as a back
massage; the tuned version reads it correctly ("lying on their back… gives CPR
chest compressions"). Frames this ambiguous are why the box is editable. 

**End-to-end run of New angle in the studio.** The steps: the description
(Claude, about a cent) → a new low-angle anchor ($0.034, 18 s) → H3 image-to-video
($0.30, 64 s). The output is 1344×768, 5.2 s, with generated audio.
- The camera stayed low and steady for the whole shot, with no push-in this time.
- The rescuer kneels over a bare-chested patient lying on their back, arms out,
  and gives steady compressions. This matches the description, and it is closer
  to the source than fix (b)'s grey-shirted patient.
- Weak spot: from this low angle the rescuer's head is cut off at the top of the
  frame for most of the clip, even though the prompt asks to keep people fully in
  frame. Use "Wider", or add "keep his face in frame" in the direction box, when
  faces matter.

## Built (anchor preview, 24 October 2026)

Body Swap and Re-shoot stop once the anchor exists. With "Preview on" (the
default whenever the anchor is on), the saved run pauses and a panel shows the
source's first frame next to the anchor (`AnchorReview.jsx`):

- **Approve** sends the paid video. The button shows its price; the anchor is
  already paid for.
- **Redo** makes a new anchor, about $0.04. It keeps the extracted frame and uses
  a new idempotency key so the gateway really runs it again. Editing the direction
  in the panel disables Approve until the anchor is redone with the new words.
- **Discard** drops the run.

The paused run is saved, so a reload brings the panel back. Turn Preview off to
run straight through as before. Helpers: `anchorAwaitsReview` and `redoAnchorPatch`
in `videoParts.js`.

Checked live in Body Swap: one anchor ($0.034), the panel appeared, no swap was
sent, the panel survived a reload, the direction edit gated Approve, and Discard
cleared the run. Re-shoot's panel was checked with a saved paused run, which cost
nothing. Approve and Redo were not clicked live; their paths are covered by tests
and reuse the resume code that was tested earlier.

## Built (Assemble, 25 October 2026)

Not a Comfy app: the gap from the 10-tools list (MoviePy's job), done with the
ffmpeg already in the image. A new Video tab, **Assemble**, puts clips, stills
and title cards in order and renders one MP4 on the server
(`lib/media/assemble.js`, `app/api/tools/assemble`, `packages/studio/src/assemble.js`):

- Cuts, crossfades or dips to black (0.2–2 s, never more than half the shortest
  part). Clips can be trimmed and muted; stills and titles hold 1–15 s / 1–10 s.
- Title cards and per-part captions are burned in with one ASS file (Montserrat;
  captions on a scrim, raised on tall frames). Without libass they are left out
  with a warning; the Mac's Homebrew ffmpeg has none, the Docker image does.
- A music bed loops to the length, fades in and out, and ducks under the clips'
  own sound (sidechain compressor); the mix goes to -14 LUFS.
- Two passes keep memory flat: each part is rendered alone to one size, rate and
  sound format, then the parts are joined. Up to 20 parts and 10 minutes.
- Library media is read from the server's own copies; other links must be public
  https (the Clipping downloader's checks). The result goes to fal storage and is
  recorded in the Library as a $0 job (`tool-assemble`).
- Hand-offs: Storyboard's **Assemble** sends every panel's video (or frame as a
  still) with dialogue as captions and the title as a title card; Cinema takes and
  Library items have **Assemble** buttons (audio items become the music).

Checked: unit tests for the timeline, request checks and ffmpeg arguments, plus a
real render with the local ffmpeg. In the studio, a title and two Library clips
with crossfades rendered in 3.3 s (11.9 s, 1344×768) and were saved in the
Library. The same request in the production image burned in the title and both
captions. Music ducking was measured on test tones: the bed drops about 12 dB
under the clip's sound. No paid calls.

Not done: speech captions from a transcript (Scribe on fal, about a cent a
minute, as Clipping does). Captions are typed per part for now.

## Built (Camera Stage, 26 October 2026)

The answer to Higgsfield's Blender plugin without Blender: angle control from a
3D model, in the browser. A new 3D tab, **Camera Stage**
(`packages/studio/src/cameraStage.js`, `components/CameraStageStudio.jsx`),
loads a GLB from the 3D Studio (**Set up a shot**), the Library or an upload:

- The model is scaled to height 1 and stood on a grey floor, so every distance
  is in subject heights. **Turn model 90°** fixes generated models whose front
  isn't +z. Rigged models get a pose picker (clip and time).
- Camera: orbit, height, distance, full-frame lens, aim, roll, four frame sizes,
  eight presets and drag/scroll in the viewport. `describeShot` turns it into
  words ("a low-angle shot from the front, full shot, 50 mm lens") for every prompt.
- **Snapshot · free** renders the lit view and an inverse-depth map (white near,
  skinned meshes included) at the output size.
- **Keep the look**: the snapshot goes to Nano Banana 2.1 / Pro or Seedream 5
  Pro edit with "turn this render into a film still, keep the exact camera".
- **Depth only**: the depth map goes to `fal-ai/z-image/turbo/controlnet`
  (`z-image-depth`, $0.0065/MP, preprocess off). fal also has FLUX depth LoRA
  ($0.04/MP) and SDXL / SD 1.5 depth ControlNets; Z-Image was the cheapest
  photoreal one.
- Frames go to the Video Studio (first frame plus the camera as the motion
  prompt) or to Assemble as stills; **Reuse camera** puts the stage back.

Checked: unit tests for the camera maths, depth window, prompts and the fal
mapping. In the studio: a Tripo character turned to face the camera, a 1280×720
snapshot and depth map, a rigged model posed mid-walk, one depth frame
($0.0065) and one Nano Banana 2.1 frame ($0.044), both holding the stage's
framing, and the hand-off to the Video Studio. No video was generated.

Not done: textured GLBs (all local test models are untextured), several models
or props on one stage, and camera moves (a start and end camera for first/last
frame video).

## Next, in order

Done 24 October 2026:
- **Price labels everywhere.** Image Studio shows one image × the batch across
  backends. Lip Sync shows the price for the audio's measured length, or the
  per-second rate until there is audio. Audio prices its form fields. 3D already
  showed prices on Generate, Rig, Animate and Export.
- **Resume for Cinema takes.** A shot saves each take's idempotency key, request
  id and result as they land. After a reload, sent takes are polled again and
  unsent ones are re-sent with the same key, so none is paid twice. Checked live
  with a finished request: the take came back once.
- **The 3D chain** already picked up running jobs after a reload. The fix: its
  Library lookup scanned only the 24 newest items, so older jobs hung at "Saving"
  and fell back to Tripo's link, which the viewer can't load. The Library list now
  filters by `requestId`, and resumed models load from their local copy. Checked
  live.

1. **Re-shoot, full version (L).** Comfy's adds a depth-based preview (MoGe +
   WebGL warp) and a camera-angle LoRA for H3. fal's hosted H3 takes no LoRA, so
   only the preview is open to us; build it if the word-based angles prove too vague.
2. **Mask-limited swap (L, low priority).** Swap one person in a group shot: use
   SAM masks from fal, swap inside the mask only, then composite. Kling and Wan
   already swap the main subject well enough for single-person clips.

Fixed 24 October 2026: Replicate re-hosting now uses the Library as its cache.
A poll of a finished, recorded Replicate job is answered from the Library
(`lib/replicate/rehost.js`). Before, a restart meant uploading the same file to
fal again. Worse, a poll after Replicate's one-hour expiry reported the finished
job as failed ("Replicate finished without an output"). Checked live on two
older jobs, which returned their recorded fal copies.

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

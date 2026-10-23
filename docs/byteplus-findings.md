# BytePlus ModelArk: what the docs mean for fal-studio

Review of the full ModelArk documentation (339 pages, read 2026-10-23 by six
parallel reviewers: Seedance video, Seedream images, faces/rights/compliance,
pricing/limits/ops, API reference, other tools). Findings are checked against
our code in `lib/byteplus/` and the gateway route where they touch it.

Doc links: `https://ai.byteplus.com/ark/region:ap-southeast-1/docs/<slug>`
(legal terms: `https://docs.byteplus.com/en/docs/legal/<slug>`).
Confidence: **S** stated in the docs, **C** computed from documented prices,
**I** inferred, needs a test with a real key.

---

## 1. Fix in our BytePlus code (before the first real run)

| # | Issue | Why it matters | Fix | Effort |
|---|---|---|---|---|
| 1.1 | We never send `execution_expires_after` (default **48 h**). Our watcher gives up after 3 h and the slot frees after 1 h. | A task stuck in Ark's queue can finish a day later, bill us, and nobody copies the output (it expires 24 h after that). **S** | Send `execution_expires_after: 10800` (3 h, matches the watcher). Treat `expired` as terminal (already do). | S |
| 1.2 | We drop `usage.completion_tokens` from the finished task. | It is the billing truth; spend tracking only has our estimate. **S** | Store tokens on the job, compute actual $ from the token price, show estimate vs actual in Library. | S |
| 1.3 | Errors are classed by HTTP status only. | Every 429 is "retry"; every 403 is "bad key". Several need a human: `SetLimitExceeded` (Safe Experience Mode cap on the account), trial `QuotaExceeded`, `ModelNotOpen`/overdue codes (activate or top up), `InflightBatchsizeExceeded` (recharge for more concurrency). `Input*.PolicyViolation` is copyright/IP, not a face. `Output*SensitiveContentDetected` is not billed and worth 1–2 retries. **S** | Map by `error.code`; plain-English messages; only retry the retryable ones; don't fall back to fal on account problems that the owner must fix. | S |
| 1.4 | When our 3 slots are full we send the job to fal (~2× the price). | Ark **queues** over-limit tasks instead of rejecting them, and `priority` 0–9 orders that queue. **S** | Option: keep submitting to Ark when busy (with 1.1's expiry), `priority` 7 for studio clicks, 0 for Batch. Keep fal fallback for errors, not for "busy". Owner decision: speed vs cost. | S–M |
| 1.5 | No `safety_identifier`. | Lets BytePlus attribute a violation to one user instead of the whole account. **S** | Send a hashed user id (we have one login, so a fixed hash per studio user/session). | S |
| 1.6 | `arkDuration(-1)` clamps to 4. | Harmless today (fal's "auto" maps to -1 correctly), but edit/extend need -1. | Let -1 through. | S |
| 1.7 | Pricing assumes Ark quotes by our formula. | Correct formula: (input + output seconds) × W × H × 24 / 1024, **with a minimum-token floor when video is input** (tables live in an external Lark doc not yet read). **S/C** | Add the floor once confirmed; reconcile against 1.2. | S |
| 1.8 | Ark output URLs allow at most **100 downloads** and expire in 24 h; task records live 7 days. | We already copy to the library once. Never hot-link the Ark URL in the UI. **S** | Confirm UI serves our copy; optional nightly reconcile with the List endpoint (1 QPS). | S |

**Status (2026-10-23, uncommitted):**
- **Done:**
  - 1.1: tasks expire after 3 h; the watcher runs 30 min longer, then cancels the task if it's still queued.
  - 1.2: billed tokens and dollars are stored on the job and replace the estimate in the spend ledger. Library shows a "Billed" row.
  - 1.3: errors are mapped by code with plain-English messages. Account problems still fall back to fal, so the studio keeps working; the message says what to fix.
  - 1.4: when the slots are full, jobs queue on BytePlus by default. `BYTEPLUS_WHEN_BUSY=fal` brings back the old behaviour.
  - 1.5: `safety_identifier` is sent with every task.
  - 1.6: a duration of -1 now passes through.
  - 1.8: the Library serves our own copy. The studio preview loads Ark's link a few times, well under 100.
- **Not done:**
  - `priority`: needs a Batch-vs-studio flag passed through the client.
  - 1.7's minimum-token floor: the tables aren't public yet. The billed amount from 1.2 corrects the ledger anyway.

Already safe: first/last frames and reference inputs **can't be mixed in one
Ark call** ("mutually exclusive"); our three endpoints carry separate field
sets, so `toArkTask` never mixes them. Unsupported on Seedance 2.x and correctly
not sent: `seed`, `camera_fixed`, `frames`, `service_tier: flex` (strict
validation would 400).

## 2. Compliance must-dos (owner)

1. **Preset digital characters may be internal-use only.** The Asset Library
   terms say content made with them is "only for experiencing model performance
   and for internal use", which contradicts the portrait guide's "zero
   compliance risk". Don't publish anything built on preset `asset://` ids
   without written confirmation from BytePlus. Make Seedream-made faces or our
   own registered characters the default. (`/docs/2275639`, **S**)
2. **AI disclosure is our job.** We send `watermark: false`; the Acceptable Use
   Policy still requires an "AI generated" notice and bans passing AI off as
   human. UGC testimonials are the exposure — label them as dramatizations.
   Make disclosure a QC failure if missing. (**S**)
3. **Don't strip provenance.** C2PA is embedded by default (manifest names
   BytePlus ModelArk, no prompt/account data), but our ffmpeg re-encodes drop
   it, and the supported list names Seedance 2.0 variants, not 2.5. Keep the
   byte-identical original in the library next to any processed copy; test a
   2.5 output with `c2patool`. (`/docs/c2pa-content-credentials-guide`, **S/I**)
4. **Never set moderation to `Skip`** (endpoint or asset upload). Disabling
   safety features voids BytePlus's IP indemnity on output. If paediatric or
   injury first-aid scenes get blocked, rework prompts (manikins, stylised)
   before trying `Basic`. (Model Services terms s3.2, **S**)
5. **Liability is real money:** breaching IP/data/use rules costs 10% of orders
   or committed spend, and the liability cap doesn't apply. Reselling access
   costs 20% of minimum commitment. Keep generation staff-only (already our
   rule); any customer-facing generator needs BytePlus's platform agreement
   (end-user real-name checks, 5-minute incident response). (**S**)
6. **Stay out of data programmes.** Don't join the Data Collaboration Rewards
   Campaign (perpetual licence over inputs and outputs) or Quality Diagnostics
   (72 h log retention, possible PRC processing). By default BytePlus does no
   training. Check the console that no endpoint is enrolled. (**S**)
7. **Real actors:** signed talent release first, then the console QR flow (actor
   does liveness on their own BytePlus account; one group per person; the
   authorization period should match the release). **Virtual characters**
   uploaded to the private library need the signed Commitment Letter, a "not
   similar to any real person" warranty, and an evidence file per character
   (prompt, model, date, generation log). (**S**)
8. **Availability:** Canada is on the list; the US is not. Confirm Seedance 2.5
   isn't tagged "Restricted". Not legal advice: an hour with counsel on 2, 7
   and the data-processing paragraph for client contracts (regions Malaysia /
   Indonesia / EU, 180-day retention of filter-triggered content, output owned
   by us but not exclusive) is worth it. (**S**)

## 3. Cost levers

| Lever | Saving | Notes |
|---|---|---|
| **Cheaper Seedance tier for drafts, A/B and wrong-branch clips** — the biggest lever | 720p per second: 2.5 $0.231 · 2.0 $0.15 · 2.0 fast $0.12 · 2.0 mini $0.076. A 15 s node: $3.47 on 2.5 vs $1.13 on mini | All have text/image/first-last/reference-to-video, edit and extend. Mini and fast cap at 720p and 4–15 s; the look differs from 2.5, so keep 2.5 for hero clips. Needs these models priced and routed in the gateway. **S** (prices), **I** (quality) |
| **Enterprise verification** (owner) | 10 concurrent / 600 RPM instead of 3 / 180 | Organization real-name verification with a corporate registration certificate; then set `BYTEPLUS_MAX_CONCURRENCY=10`. Fewer jobs spill to fal. **S** |
| **Draft mode** (`draft: true`, 480p, then finish from the draft id at 1080p, no assets resent, id valid 7 days) | Only vs straight 1080p rerolls | The final is forced to 1080p: a 15 s clip is $1.54 + $8.53 = $10.07 via draft vs $3.47 straight at 720p. Use only when 1080p is the deliverable. Not on 2.0. **S/C** |
| **Not savings** | — | Resource packs deduct extra tokens so the effective price equals list (and expire in 90 days). `service_tier: flex` is unsupported on Seedance 2.x. AI Savings Plan rates aren't published — check the console before buying. Ark's Flex tier (50% off) does work for LLM calls such as a QC reviewer. **S** |
| **Short reference clips** | A reference video under ~⅔ of the output length is cheaper than none (video-input token rate is lower) | **C** |
| **Failures are free** | Only successful videos bill | Release the spend reservation on failure; retry output-moderation failures once or twice. **S** |
| **Seedream 5 Flash for character drafts** | $0.018 vs $0.045 (Pro; $0.09 above 1.5K) | Flash is on the trusted list; make it the default trusted-face model and finish the chosen face on Pro. Pro charges $0.003 per extra reference image (not yet in our estimate). **S** |
| **Seedream 5 lite batch** | up to 15 images per call at $0.035 each | Only 5.0 model with sequential generation; whether batch outputs count as trusted text-to-image is unverified. **S/I** |

## 4. Quick-win features (small builds)

1. **Last-frame chaining button.** "Continue from last frame" on every finished
   BytePlus clip: fills the i2v first frame with the returned `last_frame_url`
   (trusted 30 days, use the unmodified original). Workflow already documented;
   this makes it one click. **S**
2. **Trust clock.** Library shows "trusted until <date>" (30 days) on Ark
   originals and warns at day 25; marks processed copies as not trusted. **S**
3. **Reference audio on Seedance 2.5 reference-to-video.** Ark accepts
   `reference_audio` (up to 10, 30 s total; audio-only allowed); fal's endpoint
   doesn't, so BytePlus-only. Voice lock for Life Safe characters. **S**
4. **4:5 and "match image" ratios.** 2.5 takes any ratio from 0.4 to 2.5 via the
   input image (`adaptive`). Add a 4:5 feed preset. **S/I**
5. **Prompt helpers in the Seedance director:** asset-binding header ("Image 1 =
   …", by array position — asset ids can't appear in prompt text), 2.5
   timestamps ("0-3 seconds", gap-free, fixed duration), audio syntax (`()`
   music, `<>` SFX, `{}` dialogue), "no BGM" policy repeated at start and end
   with synonyms, "normal human eyes; no glowing eyes", anti-twin line, ≤4
   people in refs. Diff against BytePlus's own `sd25-pe` skill (Ark CLI). **S**
6. **Playback proxy.** 1080p output is 10-bit HEVC with mono audio; some
   browsers won't play it. Make an H.264 stereo proxy for preview, keep the
   original for chaining and archive. **S/I**
7. **Cancel queued jobs.** DELETE works only while `queued` (a running job is
   paid anyway). "Stop waiting" in Batch and when the watcher gives up. **S**
8. **Library: original vs processed.** Store the byte-identical Ark file and any
   processed copy separately (needed for trust, C2PA and disclosure). **S**
9. **Seedream layer decomposition** (`layer_decomposition: true`): base plus up
   to 16 PNG layers with boxes, $0.0225 each on Pro. Useful for ad
   compositing. **S**

## 5. Bigger builds

1. **Extend and edit modes for branching scenarios** (M). `omni_reference_task_type:
   "extend"` on the parent clip is the native way to build consequence clips
   after a decision node; `"edit"` changes part of a clip (A→B wording, "keep the
   rest unchanged", input 4–30 s, `ratio: adaptive`, `duration: -1`). Documented
   seams: trim 6 frames from the end of clip N and 1 from the start of N+1;
   limit chains to 2–3 extensions (faces degrade). Edit costs ~20% more than a
   fresh clip. Input of 8n+1 frames avoids the ~0.33 s shortfall. **S**
2. **Audio-aware QC with Seed 2.0 video understanding** (M). `seed-2-0-lite` /
   `seed-2-0-mini` hear the soundtrack: transcript with word timestamps,
   speakers and pace, ~$0.003–0.015 per 15 s clip. Checks that the spoken line
   matches the script and catches "B-L-S"/product-name slips Claude's frame
   review can't hear. **S**
3. **QC rubric from BytePlus's defect list** (S). The badcase API's Seedance
   defect enum (character drift, joint jumps, stray logos, …) is a ready
   checklist for `qc-gate`. Use the list, not the reporting API (that needs the
   Quality Diagnostics opt-in). **S**
4. **Private character library via the Assets API** (M). AK/SK-signed control
   plane (`CreateAssetGroup`, `CreateAsset` by URL, poll `GetAsset` until
   `Active`, `asset://<id>` in tasks). The free **Entry** tier may already
   include it: 50 assets / 50 groups, 3 uploads per minute; the $14k/year plan
   only matters past that. Possibly invite-gated — check the console first.
   One group per character: full-body front + neutral face close-up. **S**
5. **Billing reconcile** (M). With AK/SK: `GetInferenceTaskUsage` per task,
   `GetInferenceUsage` totals, or `arkcli billing list --split-dim apikey`.
   Compare with our spend ledger weekly. `EnableModelInferenceLimit` adds a
   provider-side cap behind our own. **S**
6. **Library search with multimodal embeddings** (M).
   `skylark-embedding-vision-251215`: $0.325/M image tokens, 500K free. Search
   images and videos by description. **S**
7. **Audio translation via edit** (M). Per-character target-language dialogue on
   a timeline; candidate for EN→FR. **French is not on Seedance's native list of
   11 languages** — test FR lines before promising them; HeyGen Translate stays
   the default for FR. **S/I**

## 6. Account setup (owner, in the BytePlus console)

- **TOS data subscription** (free apart from storage): auto-copies every
  Seedance 2.x and Seedream 5 output to our own bucket, so originals outlive the
  24 h link. Johor bucket only, role `TosSubscribeToArkRole`, no backfill. The
  docs recommend it for trusted originals but don't promise trust survives —
  test one.
- **API key hygiene:** one key per product (50-key quota), restricted to the
  Seedance/Seedream model ids, with an IP allowlist for the VPS.
- **Provider-side spend cap:** model/endpoint usage limits behind our own
  `DAILY_SPEND_CAP_USD`. Hitting it returns `SetLimitExceeded` (see 1.3).
- **Bill split by API key:** turn it on now; it only covers usage after it's
  enabled.
- **Endpoints:** keep `AllowDataCollected` and `DataDelivery` off; moderation
  on Default.
- Pin dated model ids (we do: `dreamina-seedance-2-5-260628`); past batches
  auto-replaced models and silently changed prices.

## 7. Test once there's a real key

- Is an original `*.volces.com` image/last-frame link passed straight back
  trusted? Is a byte-identical re-upload? Cheapest test: Seedream Flash →
  Seedance 480p, under $0.50.
- Do Seedream 5 lite batch outputs count as trusted text-to-image?
- Does a Seedance 2.5 mp4 carry C2PA?
- Which Advanced Creation Rights tier does the console show (Entry = free
  Assets API)?
- Is Safe Experience Mode on (it caps spend and returns `SetLimitExceeded`)?
- Minimum-token floor for video-input jobs.
- First/last frames with a different aspect: stretched or cropped (docs
  disagree).

## 8. Park or skip

- **Copyright (IP) templates** — Playground only, and the "no implied
  endorsement" rule rules out most ad use.
- **VideoPilot / PromptPilot** — Seedance 1.0 and LLM-prompt tools; nothing for 2.x.
- **Callbacks** — no signature; polling every 20 s is fine at our scale.
- **Flex / Batch inference** — chat models only; no media discount.
- **Artifact verification API** — enterprise only, $0.015 per call; low value.
- **Seedance 1.5 Pro** shuts down 2026-11-11 (no auto-migration). We don't use
  it; if any skill or preset names it, repoint to `dreamina-seedance-2-0-mini-260615`.

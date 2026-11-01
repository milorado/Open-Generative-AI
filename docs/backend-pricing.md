# Second backends: where they save real money

Prices checked 2026-10-23 on each provider's own pages: fal model pages and
their billing JSON, Replicate model pages and their billing config, Google AI
and Vertex pricing, Kling, BFL, Lightricks and HeyGen docs. Four reviewers
gathered the numbers, and the ones that drive a recommendation were re-read
directly (marked ✓). "Saving" is against what fal charges us today.

## Verdict

**One integration pays: Replicate as a second backend.** Its listings for these
models are the vendors' own (`is_official: true`). It is cheaper than fal on
six models we use, and the gateway already supports several backends in
preference order with fal as the fallback. Everything else is either the same
price as fal or a narrow case.

| Model (our endpoint) | fal | Cheapest verified | Saving | Notes |
|---|---|---|---|---|
| **LTX-2.5 fast** t2v / i2v | $0.09 / 0.13 / 0.19 / 0.30 per s (720p / 1080p / 1440p / 4K) | Replicate $0.03 / 0.06 / 0.12 / 0.24 (**off**: every prediction fails since 2026-10-26, "V1 video generation was retired") | 67% / 54% / 37% / 20% | Runs on fal. Re-enable in `lib/replicate/models.js` only after a cheap Replicate run succeeds. Lightricks direct costs the same as fal. |
| **FLUX.3 image** t2i / edit | $0.048 per MP: 1K $0.048, 2K ~$0.19, 4K ~$0.77 (billed per megapixel) | Replicate `flux-3-image` ✓ $0.024 / 0.05 / 0.30 per image | **50% / 74% / 60%** | "Early access preview" pricing may rise. BFL direct only wins at 2K+ ($0.10). |
| **Kling v3 motion control** std / pro | $0.126 / 0.168 per s | Replicate ✓ $0.07 / 0.12 | **44% / 29%** | Std is 720p and pro is 1080p. Max 10 s with an image orientation, 30 s with a video orientation. |
| **HeyGen Translate** precision | $0.10 per s | Replicate ✓ $0.0667 (speed mode $0.0333) | **33%** (67% in speed mode) | HeyGen direct may be cheaper still (see below). |
| **HeyGen Avatar IV** | $0.10 per s | Replicate ✓ $0.075 | **25%** | Replicate's version takes an `avatar_id` plus text, not our photo plus audio, so it isn't a drop-in. |
| **Seedream 5 Pro** t2i / edit | $0.0675 (≤1536²), $0.135 (≤2048²), +$0.0045 per extra input | Replicate ✓ / BytePlus $0.045, $0.09 | **33%** | We already have BytePlus at the same price. Route fal's Seedream 5 there, and it's the only path where faces are trusted for Seedance. |
| **Nano Banana 2.1** | $0.04 / 0.059 / 0.134 | Google direct and Replicate $0.0336 / 0.0504 / 0.113 | **16%** | Under the 20% bar on its own; it comes free with a Replicate backend. |

### Narrow cases

- **Nano Banana Pro and 2.1 in Batch mode, through the Gemini API (55–60% off).**
  Pro costs $0.067 instead of $0.15 per image, and 2.1 costs $0.017 instead of
  $0.04. Results can take up to 24 h, so this suits only the Batch studio. Without
  batch, Pro is 11% cheaper direct at 1K/2K and 20% cheaper at 4K. That needs
  its own Google backend: M effort for a Batch-only win.
- **HeyGen direct API.** The enterprise rate card is 0.1 credit per second at
  $0.50 per credit, which is $0.05/s and half of fal's price. That card applies
  only with an enterprise contract. The self-serve price appears only inside
  HeyGen's API dashboard. HeyGen's blog puts Avatar IV at $3–4 per minute
  ($0.05–0.067/s), which is 33–50% off, with a $5 prepaid wallet. Its own docs
  price filler-word removal at $0.01/s self-serve versus 0.01 credit
  enterprise, which hints that self-serve rates may equal the credit number in
  dollars. On that reading Avatar IV would cost $0.10/s, the same as fal.
  **Check `platform.heygen.com/pricing` once signed up before building it.**
- **Kling's trial pack:** about 30% off v3, but it's a one-time $490 maximum.
  Not worth an integration.

### Same price as fal or worse: keep fal

- **Kling v3 and v4 video.** fal charges exactly Kling's own list price. Going
  direct only helps with prepaid packs: 10% off from $3,780, with 180-day
  expiry. v4 isn't on sale direct yet. Replicate charges 2× fal for v3.
- **FLUX.2 pro, Kontext pro, schnell:** identical on fal, BFL and Replicate.
  **FLUX.2 klein:** fal is cheaper for text-to-image. Edits are 23% cheaper
  elsewhere, but they're pennies.
- **FLUX video upscale:** BFL direct is only 16–18% cheaper; Replicate costs more.
- **Lightricks' own LTX API:** same as fal, and polling only.
- **Veo** (not in our catalog): if we add it, Vertex is 20–33% cheaper for Veo
  3.1 *Fast* with audio, and Vertex-only Veo 3.1 *Lite* (preview) costs $0.05/s.
  Standard Veo 3.1 costs the same everywhere ($0.40/s with audio). The Gemini
  API's Veo previews were shut down on 2026-10-22.

## What a month looks like (illustrative volume)

| Work | fal | With Replicate | Saved |
|---|---|---|---|
| 300 LTX-2.5 fast clips × 10 s at 1080p | $390 | $180 | $210 |
| 500 FLUX.3 images at 2K | ~$96 | $25 | ~$71 |
| 100 motion-control recasts × 10 s, pro | $168 | $120 | $48 |
| 30 min of HeyGen precision translation | $180 | $120 | $60 |

It only adds up if those models are used heavily. The Library's spend panel
shows our actual mix once the studio is in use.

## Status

**Built 2026-10-23 (uncommitted):** `lib/replicate/`, a `replicate` backend in
the gateway ahead of fal for LTX-2.5 fast, FLUX.3 image, Kling 3 motion control,
HeyGen translate and Nano Banana 2.1 (nine endpoints), prices in
`REPLICATE_PRICES` (pricing.js). Off until `REPLICATE_API_TOKEN` is set. Tested
against Replicate's live API with a fake token (auth error, fallbacks); not yet
with a real one. HeyGen Avatar IV stays on fal. The notes below are what it does.

## How it works

- **Backend:** a `replicate` backend in the gateway, following the same pattern
  as BytePlus. It takes the endpoints above in preference order, falls back to
  fal on errors, and its `replicate.delivery` outputs are copied to the
  library. Replicate's predictions API supports polling and webhooks. Needs
  `REPLICATE_API_TOKEN`.
- **Inputs:** each model needs its own mapping from our fields to Replicate's.
  HeyGen Avatar IV's inputs differ (avatar id plus text), so leave it on fal.
- **Spend checks:** add the prices to `pricing.js` with source and checked date,
  like every other price, so the caps keep working.
- **Before switching traffic:** one paid test run per model, $1–2 each, to
  confirm actual billing (LTX and FLUX.3 above all).

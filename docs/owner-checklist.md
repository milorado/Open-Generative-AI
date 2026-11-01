# Owner checklist: keys, accounts, first test

Everything the studio still needs from you. Keys go in
`open-generative-ai/.env.local` on your Mac (copy `.env.example` to start).
Later, for the server, the same keys go in `/opt/fal-studio/.env`, per
`DEPLOY.md`. Never paste keys into chat or commit them.

## 1. Keys

| # | Key | Where to get it | What it unlocks |
|---|---|---|---|
| 1 | `FAL_KEY` | [fal.ai](https://fal.ai) → sign in → **Dashboard → Keys** → *Add key*. Add credit under **Billing** ($20 is plenty to start). | Everything: about 50 models, uploads, and the fallback for the other backends. **Required.** |
| 2 | `ANTHROPIC_API_KEY` | [console.anthropic.com](https://console.anthropic.com) → **Settings → API keys** → *Create key*. Add credit under **Billing**. | Prompt director, storyboard planner, Clipping framing, QC review. |
| 3 | `BYTEPLUS_API_KEY` | [console.byteplus.com](https://console.byteplus.com) → search **ModelArk** → region **ap-southeast-1 (Johor)** at bottom left → **API Key Management → Create API Key**, named `fal-studio`. Do the console steps in section 2 first. | Seedance 2.5 at about half fal's price, plus the trusted-face workflow. |
| 4 | `REPLICATE_API_TOKEN` | [replicate.com](https://replicate.com) → sign in (GitHub works) → **Account → Billing**: add a card → [replicate.com/account/api-tokens](https://replicate.com/account/api-tokens) → *Create token*, named `fal-studio`. | FLUX.3, motion control, HeyGen translate and Nano Banana 2.1 at 16–74% less than fal. |
| 5 | `STUDIO_PASSWORD` | Make one: `openssl rand -base64 32 \| tr -d '/+=' \| cut -c1-32` | The login. Only needed on the server, but you can set it locally too. |
| — | Optional: `HIGGSFIELD_API_KEY` and `HIGGSFIELD_SECRET` | Higgsfield cloud dashboard → API keys | SOUL, Soul ID and Cinema Studio models. |

Also add `NEXT_PUBLIC_BYTEPLUS_MODELS=1` to show the "Seedream 5 · trusted
face (BytePlus)" image models.

You don't need BytePlus's other key type (IAM access key / AK‑SK). It's only for
the private character library and billing reports, later.

## 2. BytePlus console (one-time, about 15 minutes)

1. **Top up at least $30.** Models can't be activated without credit.
2. **ModelArk → Model activation:** activate Seedance 2.5
   (`dreamina-seedance-2-5-260628`), Seedream 5.0 Pro and Seedream 5.0 Flash.
3. **Safe Experience Mode** (same page): decide whether to keep its spend limit.
   If it's on, jobs stop with a clear message once the limit is hit.
4. **API key permissions:** limit the key to those three models. Add the VPS IP
   (129.121.77.181) to the allowlist when we deploy, not before, so your Mac
   still works.
5. **Billing → bill split by API key:** turn it on now; it only counts from that
   day.
6. **Endpoints / data:** leave data collection off, and don't join the Data
   Collaboration Rewards programme.
7. **Tell me** which *Advanced Creation Rights* tier the console shows. If it's
   "Entry", the private character library is free up to 50 characters.
8. Optional: **TOS data subscription** (free apart from storage). It keeps
   originals past the 24-hour link.

## 3. One quick look

- **HeyGen:** after signing up at [platform.heygen.com](https://platform.heygen.com),
  open **API → Pricing** and tell me the self-serve price of *Avatar IV* and
  *Video Translate (precision)*. If it's under $0.07/s, going direct beats both
  fal and Replicate.

## 4. First test session (about $5, together)

Once the keys are in `.env.local`, restart the dev server (or ask me to). Then
we run:

1. **One cheap fal image** (FLUX schnell, under $0.01). Proves the fal key,
   uploads and Library.
2. **Seedream 5 Flash on BytePlus** ($0.018), then **Seedance 2.5 at 480p,
   5 s** from that image's original link (about $0.52). Proves the BytePlus key
   and the trusted-face path.
3. **FLUX.3 2K on Replicate** ($0.05). Confirms Replicate actually bills that
   price. (LTX-2.5 fast runs on fal now: Replicate's LTX listing has failed every
   prediction since 2026-10-26.)
4. **The "Billed" amount in the Library** against our estimate, for the
   BytePlus job.

## 5. Decisions still open

- **Spend caps:** $25 per day and $10 per request by default
  (`DAILY_SPEND_CAP_USD`, `MAX_REQUEST_USD`).
- **BytePlus when busy:** queue at BytePlus (default, cheaper) or send to fal
  (`BYTEPLUS_WHEN_BUSY=fal`, faster).
- **Tailwind 4 migration:** clears the last 7 build-tool advisories.
- **Deploy:** the Cloudflare `studio` A record (DNS only), the CloudPanel site,
  and `/opt/fal-studio/.env`. All in `DEPLOY.md`.
- **Commit:** none of today's work (BytePlus fixes, Replicate backend, pricing
  docs) is committed yet.

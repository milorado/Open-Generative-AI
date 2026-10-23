# Seedance 2.5 and faces: the trusted-character workflow

**Problem.** Seedance 2.5 and the Seedance 2.0 series refuse reference images
and videos that contain a face they take for a real person — and they regularly
take AI-generated characters for real people. On BytePlus the error is
`InputImageSensitiveContentDetected.PrivacyInformation` (or the `InputVideo…`
variant): "The input image may contain a real person."

**What BytePlus actually allows** (verified 2026-10-22 from its own guide,
[Create portrait videos with Dreamina Seedance models](https://ai.byteplus.com/ark/region:ap-southeast-1/docs/seedance-portrait-asset-guide),
updated the same day):

| Way | What it takes | Notes |
|---|---|---|
| **Trusted model outputs** | Original outputs made **on ModelArk, under the same account, in the last 30 days**: Seedream 5.0 lite/pro/flash **text-to-image** images, Seedance 2.5/2.0 videos, and those videos' **last frames** | Unedited originals only. No cross-platform or cross-account trust (faces made on fal, Higgsfield, Nano Banana etc. don't count). Compressing or forwarding the file can break trust, so pass the original link (it expires 24 h after generation) or save originals to BytePlus TOS via data subscription. Trust covers inputs only — the output can still be moderated. |
| **Preset digital characters** | Free library in the ModelArk Playground ("Digital Character Library" tab); each asset has an id used as `asset://<id>` | Agree to the library terms on first use. No custom faces. |
| **Private virtual portrait library** | Enterprise "Advanced Creation Rights" subscription, AK/SK keys, a signed authorization letter, then `CreateAssetGroup` / `CreateAsset` (async, status must be `Active`) → `asset://<id>` | Every upload gets a security review; the portrait must not resemble any real person. It does **not** skip moderation entirely, despite what some summaries claim. |
| **Authorized real people** | Real-person verification and consent (invited users only) → `asset://<id>` | For real presenters only. |

Seedance on fal or Higgsfield can't use any of these: trust is per ModelArk
account, and `asset://` ids only resolve on ModelArk.

## How fal-studio does it

Requires `BYTEPLUS_API_KEY` (see `.env.example`) and, to show the image models
in the picker, `NEXT_PUBLIC_BYTEPLUS_MODELS=1` at build time.

1. **Make the character on BytePlus, by text.** Image Studio → *Seedream 5 Pro ·
   trusted face (BytePlus)* (or *Flash* for $0.018 drafts). Describe the
   character in the prompt; don't upload a photo — edits of an uploaded image
   aren't on the trusted list. Endpoints `bp-seedream-5-pro` / `bp-seedream-5-flash`.
2. **Animate it on BytePlus within 24 hours**, using that image's **original
   link** (the URL the studio returns, on `*.volces.com`) as the first frame or
   reference in a Seedance 2.5 model. Library copies are re-hosted files and are
   not trusted — use them for archive, not as Seedance inputs. After 24 h the
   link is gone unless BytePlus TOS data subscription saves originals; after
   30 days the trust ends — make a fresh image.
3. **Chain shots with last frames.** Every Seedance job on BytePlus now also
   returns its last frame (second output). It's trusted for 30 days, so it's the
   start frame for the next shot — and for branching scenarios, the shared
   opening frame of every branch after a decision node.
4. **Durable cast:** for characters used across months, either pick a preset
   digital character (`asset://…` in any image or video field) or, with the
   enterprise add-on, upload the character sheet to the private virtual portrait
   library and use its `asset://` id.

Gateway behaviour (`app/api/api/v1`, `lib/byteplus/`):

- Requests containing `asset://…` or BytePlus storage links are **pinned to
  BytePlus**: they never fall back to fal (which can't read or trust them). If
  BytePlus is busy, they get a 429 instead; if it isn't configured, a 503.
- A face block from BytePlus is answered with an explanation of the options
  above and does **not** fall back to fal (same model, same moderation).
- Other BytePlus failures still fall back to fal as before.

Untested until there is a real key: whether BytePlus honours trust for the
original URL passed straight back (expected per the guide), and how often
trusted outputs are still blocked at the output stage.

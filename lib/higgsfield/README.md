# Higgsfield backend (optional)

A second generation backend for Higgsfield's official API
(<https://docs.higgsfield.ai/docs>), used for models fal does not host: SOUL /
SOUL V2 / SOUL Cinema, Soul ID characters, Cinema Studio 4.0, Genjutsu
(motion transfer, object swap, restyle), Marketing Studio Image, Ads Studio,
and Seedance 2.5 video edit/extend.

- `client.js`: server-only fetch client (submit, status, cancel, estimate, uploads, Soul ID, preset lists) and typed errors
- `gateway.js`: studio payload to Higgsfield input mapping, output extraction, `hf_` request ids, route helpers
- `packages/studio/src/higgsfieldModels.js`: catalog (`hf` blocks, endpoints prefixed `hf-`)

It is enabled only when **both** `HIGGSFIELD_API_KEY` (key id) and
`HIGGSFIELD_SECRET` are set. Credentials are read from env only and are sent as
`Authorization: Key {id}:{secret}`.

## API lifecycle

| Step | Call | Notes |
| - | - | - |
| Submit | `POST https://api.higgsfield.ai/{model path}` with the JSON params | Returns `{ status:'queued', request_id (uuid), status_url, cancel_url }`. The client sends an `Idempotency-Key` and retries 5xx and network errors with the same key. |
| Poll | `GET /requests/{request_id}/status` | `queued` and `in_progress` mean still running. `completed` carries the output (`images[]`, `video`, `audio`, `audios[]`, each `{url}`). `failed` (with `error`), `nsfw` and `canceled` are terminal and not charged. There is no separate result endpoint. |
| Cancel | `POST /requests/{id}/cancel` | Returns 202 while the request is still queued, and 400 once it has started. |
| Estimate | `POST /estimate/{model path}` | Returns `{ credits, usd }`. |
| Upload | `POST /files/generate-upload-url` `{content_type}`, then PUT the bytes with `upload_headers` | Optional. Models take public URLs, and our uploads are already on fal's public CDN. |
| Soul ID | `POST /v1/custom-references`, then poll `GET /v1/custom-references/{id}` | Statuses: `not_ready`, `queued`, `in_progress`, `completed`, `failed`. Pass the returned `id` as `custom_reference_id`. |

Sources: [requests](https://docs.higgsfield.ai/docs/concepts/requests), [errors](https://docs.higgsfield.ai/docs/concepts/errors), [auth](https://docs.higgsfield.ai/docs/authentication), [uploads](https://docs.higgsfield.ai/docs/concepts/file-uploads), [idempotency](https://docs.higgsfield.ai/docs/concepts/idempotency), [billing](https://docs.higgsfield.ai/docs/concepts/billing-and-retention), [Soul ID](https://docs.higgsfield.ai/docs/models/soul-id/create-character).

Output URLs are kept for at least 7 days. Copy anything that needs to last longer.

## Wiring into `app/api/api/v1/[[...path]]/route.js`

Dispatch on the endpoint for submits and on the id prefix for polls. Higgsfield
endpoints all start with `hf-`, and Higgsfield request ids start with `hf_`.
fal ids are base64url JSON (`eyJ…`), and each decoder rejects the other's ids.

```js
import { createHiggsfieldClient, isHiggsfieldConfigured, higgsfieldErrorResponse } from '@/lib/higgsfield/client';
import { isHiggsfieldEndpoint, isHiggsfieldRequestId, submitHiggsfield, pollHiggsfield } from '@/lib/higgsfield/gateway';

const hfUnavailable = () => NextResponse.json({ error: 'HIGGSFIELD_API_KEY / HIGGSFIELD_SECRET are not configured on the server' }, { status: 503 });
const hfError = (e) => { const { status, body } = higgsfieldErrorResponse(e); return NextResponse.json(body, { status }); };

// poll, before the fal decode:
if (isHiggsfieldRequestId(id)) {
    if (!isHiggsfieldConfigured()) return hfUnavailable();
    try { return NextResponse.json(await pollHiggsfield(createHiggsfieldClient(), id)); } catch (e) { return hfError(e); }
}

// submit, before getGatewayModel():
if (path.length === 1 && isHiggsfieldEndpoint(path[0])) {
    if (!isHiggsfieldConfigured()) return hfUnavailable();
    try { return NextResponse.json(await submitHiggsfield(createHiggsfieldClient(), path[0], await request.json())); } catch (e) { return hfError(e); }
}
// ...otherwise fall through to fal exactly as today.
```

The route currently returns `missingKey()` before dispatching when `FAL_KEY` is
unset. Move that check below the Higgsfield branch so a Higgsfield-only server
still works.

To list the models only when they are usable, have the studio show
`higgsfieldT2iModels` and the other arrays only if the server says Higgsfield is
configured (for example a flag in the existing session/config response). Never
ship the credentials to the browser.

### Error mapping (`HiggsfieldError.httpStatus`)

| Higgsfield | Class | Route answers |
| - | - | - |
| env missing | `HiggsfieldConfigError` | 503 |
| 401 bad credentials | `HiggsfieldAuthError` | 502 (our key, not the user's, as with fal) |
| 403 insufficient credits | `HiggsfieldCreditsError` | 402 |
| 400 / 422 validation, idempotency mismatch | `HiggsfieldValidationError` | 400 / 422 |
| 400 "Maximum number of concurrent requests", 429 | `HiggsfieldRateLimitError` | 429 |
| 404 unknown request or model | `HiggsfieldNotFoundError` | 404 |
| 423 blocked, 503 disabled | `HiggsfieldUnavailableError` | 503 |
| other 5xx, network | `HiggsfieldError` | 502 |

The API publishes no `Retry-After` or rate-limit headers. The limit is
per-account concurrency, which you can see in the Higgsfield Console.

## Studio-side caveats

- `generateImage()` in `muapi.js` only forwards `prompt`, `aspect_ratio`,
  `resolution`, `quality`, `seed` and images. For the Soul character controls
  (`custom_reference_id`, `custom_reference_strength`, `enhance_prompt`) and the
  Ads Studio fields to reach the gateway, it needs `withDeclaredInputs()` as
  `processV2V` already does. The same applies to Cinema Studio's creative
  controls in `generateVideo()`.
- The Soul ID poll answers `{ status:'completed', outputs:[thumbnail_url], custom_reference_id }`.
  Store `custom_reference_id` so it can be offered on the matching Soul model:
  `model_version` `v2` goes with Soul 2, `cinema` with Soul Cinema, `v1` with Soul.
- Genjutsu Restyle needs a `preset_id` from `client.listRestylePresets()`.
  Marketing Studio's `enhance_prompt` mode needs a `preset_id` from
  `client.listMarketingPresets()`. Soul styles come from `listSoulStyles()` /
  `listSoulV2Styles()`. None of these lists is proxied yet.

## Pricing

Higgsfield bills in account credits (credits expire after one year). Cost
depends on the model and parameters, and the docs give exact numbers only
through `POST /estimate/{path}`. Failed, NSFW and canceled-while-queued requests
are refunded. Prices the docs do state:

- Soul V2 estimate example: `1.500` credits, about $0.094. The docs mark this as illustrative.
- Ads Studio: about $0.084 per image, metered by tokens.
- Genjutsu Restyle, per source second: about $0.318 at 480p, $0.681 at 720p and $1.632 at 1080p.

## Not verified

No credentials are available here, so nothing has been called live.

- `/v1/*` auth. The docs show `Authorization: Key …`, but the MIT reference
  client (Hikhakk/higgsfield-mcp-unified) sends `hf-api-key`/`hf-secret` there.
  If `/v1/custom-references` refuses the Key scheme, set `HIGGSFIELD_V1_AUTH=split`.
- SOUL (v1) `resolution`. The docs page says `720p|1080p` while the published
  OpenAPI says `2K|4K`, so the field is omitted.
- The 403 to "insufficient credits" mapping follows the docs' status table, not an observed response.

# API

One endpoint. The Worker has no database and keeps nothing between requests.

```
POST /summarise
Content-Type: application/json
```

Any other path returns `404 not_found`; any other method returns `405 method_not_allowed`.

## Request

```json
{
  "periodStart": "2026-10-01",
  "periodEnd": "2026-10-14",
  "entries": [
    {
      "id": "a1b2c3",
      "date": "2026-10-01",
      "note": "Stiff in the morning, loosened up after the warm-up.",
      "painLevel": 7,
      "mobility": 3,
      "measurements": [{ "side": "right", "peakAngle": 72 }]
    }
  ],
  "previousSummary": {
    "periodStart": "2026-09-17",
    "periodEnd": "2026-09-30",
    "overview": "Pain was around 8 and mobility around 3.",
    "points": ["Pain averaged 8.", "Mobility averaged 3."]
  }
}
```

| Field | Rule |
|---|---|
| `periodStart`, `periodEnd` | `YYYY-MM-DD`, start not after end |
| `entries` | 1 to 62 items |
| `entries[].id` | Short string (at most 64 characters), unique within the request |
| `entries[].date` | `YYYY-MM-DD` |
| `entries[].note` | String of at most 4000 characters; may be empty |
| `entries[].painLevel`, `mobility` | Whole numbers from 0 to 10 |
| `entries[].measurements` | Optional, at most 10 per entry. `side` is `"left"` or `"right"`; `peakAngle` is a number from 0 to 180 and is rounded |
| `previousSummary` | Optional or `null`. Overview and up to 8 point strings, used for `changesSinceLast` |

The whole body must be at most 200,000 characters. Fields that are not listed are dropped before anything is sent to the model.

## Response

`200 OK`:

```json
{
  "overview": "Two or three sentences about the period, written to the patient as \"you\".",
  "points": [
    {
      "text": "One short sentence.",
      "sources": [
        { "entryId": "a1b2c3", "quote": "loosened up after the warm-up" }
      ]
    }
  ],
  "changesSinceLast": null
}
```

- `points` has 1 to 8 items. Each has 1 to 5 sources.
- `sources[].entryId` always names an entry that was in the request.
- `sources[].quote` is copied exactly from that entry's note. It is `""` when the point rests on the ratings or measurements, or when the model's quote was not found in the note.
- `changesSinceLast` is a string only when `previousSummary` was sent; otherwise it is `null`.

The model's answer is checked again before it is returned: points whose sources do not name a sent entry are dropped, and a quote that is not a substring of the cited note is emptied. A response with no valid point is refused with `502`.

## Errors

Every error has the same shape:

```json
{ "error": { "code": "rate_limited", "message": "Too many summaries were requested. Try again in a minute." } }
```

| Status | `code` | Meaning |
|---|---|---|
| 400 | `invalid_json` | The body is not valid JSON |
| 400 | `invalid_request` | A field breaks the rules above; the message names the field |
| 404 | `not_found` | Unknown path |
| 405 | `method_not_allowed` | Use POST |
| 413 | `too_large` | The body is over 200,000 characters |
| 429 | `rate_limited` | More than 10 requests a minute from one address |
| 500 | `not_configured` | The Worker has no `GEMINI_API_KEY` |
| 500 | `internal_error` | Unexpected failure |
| 502 | `invalid_model_output` | The model answered in a form that could not be used |
| 503 | `upstream_failed` | The model was busy or rate limited (including its quota) |
| 504 | `upstream_failed` | The model took too long to answer |

## Timing and retries

- Each model call has its own 20 second limit, and the whole request, retries included, has a 50 second budget.
- When the main model is busy, rate limited or too slow, the Worker makes up to three attempts within the 50 second budget: the main model, then the fallback model, then the main model again after a longer pause. Both models are set in `wrangler.toml` (`MODEL`, `FALLBACK_MODEL`).
- The calling app waits up to 60 seconds, so a `503` or `504` is returned before the app gives up.

## Rate limit

Ten requests per minute per caller address, using Cloudflare's rate limiting binding (`RATE_LIMITER` in `wrangler.toml`). The address of a deployed Worker ships inside the app and can be read out of it, so this limit is what stops it being used to spend the model quota.

## Example

```bash
curl -s -X POST http://127.0.0.1:8787/summarise \
  -H 'content-type: application/json' \
  -d '{
    "periodStart": "2026-10-01",
    "periodEnd": "2026-10-02",
    "entries": [
      { "id": "a", "date": "2026-10-01", "note": "Stiff in the morning.", "painLevel": 7, "mobility": 3 },
      { "id": "b", "date": "2026-10-02", "note": "Walked to the shops.", "painLevel": 5, "mobility": 5 }
    ]
  }'
```

`npm run dev:local` serves the Worker at that address with a stand-in model, so the call works without an API key (its text is not real model output).

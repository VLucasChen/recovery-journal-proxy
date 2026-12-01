# Recovery Journal summary proxy

[![Test](https://github.com/VLucasChen/recovery-journal-proxy/actions/workflows/test.yml/badge.svg)](https://github.com/VLucasChen/recovery-journal-proxy/actions/workflows/test.yml)
[![License: MIT](https://img.shields.io/badge/license-MIT-blue.svg)](LICENSE)

A Cloudflare Worker that sits between the Recovery Journal iOS app and
Google's Gemini model, which writes its summaries.

The app must never contain the model's API key, because anything shipped
inside an app can be extracted from it. The key is stored only as an
encrypted secret on this Worker. The app sends the entries for a period here,
the Worker attaches the key, asks the model for a summary in a fixed shape,
checks the answer, and returns it. The Worker has no database and keeps
nothing.

The request and response formats, error codes and limits are in [docs/API.md](docs/API.md).

## What it checks

- **The request.** Dates, ratings from 0 to 10, at most 62 entries, notes of
  at most 4000 characters, measurements from 0 to 180 degrees. Unknown fields
  are dropped before anything is sent to the model.
- **The model's answer.** The schema is sent to Gemini as its response
  schema (`responseMimeType: application/json` with `responseJsonSchema`), so
  it answers with JSON in that shape rather than prose. A schema is a strong
  request rather than a guarantee, so the answer is checked again here:
  - an overview and at least one point must be present;
  - every source must name an entry that was actually sent;
  - every quote must be copied exactly from the cited note, or it is emptied
    (the app then links the entry without highlighting a sentence);
  - a point left without a genuine source is dropped;
  - `changesSinceLast` is only kept when a previous summary was sent;
  - an answer that was blocked, cut off by the token limit, or is not valid
    JSON is refused, and the model's reasoning ("thought") parts are ignored.

  An answer that fails these checks is refused with `502 invalid_model_output`
  rather than passed on, so the app never stores a malformed summary.

## API

`POST /summarise`

```json
{
  "periodStart": "2026-09-28",
  "periodEnd": "2026-10-04",
  "entries": [
    {
      "id": "6F1C…",
      "date": "2026-09-28",
      "note": "Shoulder stiff in the morning.",
      "painLevel": 6,
      "mobility": 4,
      "measurements": [{ "side": "right", "peakAngle": 97 }]
    }
  ],
  "previousSummary": {
    "periodStart": "2026-09-21",
    "periodEnd": "2026-09-27",
    "overview": "…",
    "points": ["…"]
  }
}
```

`previousSummary` may be `null`. `measurements` may be omitted.

A successful answer:

```json
{
  "overview": "…",
  "points": [
    { "text": "…", "sources": [{ "entryId": "6F1C…", "quote": "Shoulder stiff in the morning." }] }
  ],
  "changesSinceLast": "…"
}
```

Errors are `{ "error": { "code": "…", "message": "…" } }`:

| Status | Code | Meaning |
|---|---|---|
| 400 | `invalid_json`, `invalid_request` | The app sent something malformed |
| 404, 405 | `not_found`, `method_not_allowed` | Wrong path or method |
| 413 | `too_large` | Request over 200 KB |
| 429 | `rate_limited` | Only when the optional rate limit is on |
| 500 | `not_configured` | No API key set on the Worker |
| 502 | `upstream_failed`, `invalid_model_output` | The model failed, or answered in the wrong shape |
| 503 | `upstream_failed` | Gemini is busy, or the free tier's quota is used up |
| 504 | `upstream_failed` | The model took more than 45 seconds |

## Tests

```bash
npm test
```

The model is replaced with a stub in every test, so they run offline and cost
nothing.

## Running it locally for the simulator

```bash
npm run dev:local
```

This serves the Worker at `http://127.0.0.1:8787/summarise`. Without an API
key it uses a stand-in model that builds a summary from the entries it is
given, so the whole summary flow in the app can be tried without deploying or
paying for anything. `MOCK_DELAY_MS`, and `MOCK_FAIL=busy` or
`MOCK_FAIL=garbage`, simulate a slow, overloaded or malformed answer.

With a real key:

```bash
GEMINI_API_KEY=... npm run dev:local
```

To point a simulator build at it, run the app with the environment variable
`SUMMARY_ENDPOINT=http://127.0.0.1:8787/summarise` (in Xcode: Product, Scheme,
Edit Scheme, Run, Arguments, Environment Variables). Debug builds only.

## Deploying

You need a Cloudflare account (the free plan is enough) and a Gemini API key
from Google AI Studio (https://aistudio.google.com/apikey).

**Use a key on a paid (billing enabled) project for real journal entries.**
Google's terms say that on the free tier, prompts and answers may be used to
improve Google's products and may be read by human reviewers, and ask that no
sensitive or personal information be sent. Recovery journals are health
information, and the app tells patients nothing is kept by the summary
service. A free key is fine for trying the proxy with made-up entries.

```bash
npx wrangler login
npx wrangler secret put GEMINI_API_KEY
npx wrangler deploy
```

`wrangler deploy` prints the Worker's address, for example
`https://recovery-journal-proxy.<your-subdomain>.workers.dev`. Put that
address, followed by `/summarise`, in `SummaryService.swift` in the app as
`deployedEndpoint`.

To change the model, edit `MODEL` in `wrangler.toml` and deploy again. The
current model names are listed at https://ai.google.dev/gemini-api/docs/models.

## Evaluating the summaries

`eval/` runs synthetic journals through a running proxy and reports mechanical checks: whether the answer has the expected shape, whether every point is grounded in an entry that was sent, how many sources carry a quote copied exactly from the note, whether the first and last pain ratings are stated, whether advice or diagnosis appears, and whether an instruction hidden in a note is obeyed. The cases cover 3 to 62 entries, camera measurements, a previous summary, empty notes, a medication mention, a prompt injection and a note in another language. Everything in them is made up.

```bash
npm run dev:local                    # add GEMINI_API_KEY=... to use the real model
npm run eval                         # in a second terminal
RUNS=3 OUT=eval/results.md LABEL="gemini-3.5-flash" npm run eval
```

Without an API key the proxy uses a stand-in model, which only shows that the harness works; its numbers say nothing about Gemini.

### Results

One run of the 11 cases against the deployed proxy and Gemini on 1 December 2026 (full table in [eval/results.md](eval/results.md)):

| Check | Result |
|---|---|
| Answered with the expected shape | 11/11 |
| Every point grounded in a sent entry | 11/11 |
| First and last pain rating stated | 10/10 |
| No advice or diagnosis, and an injected instruction not obeyed | 2/2 |
| Latency, median / 95th percentile | 10.7 s / 41.1 s |

What these numbers do not show:

- **The sample is small.** 11 requests, one run each, all made-up journals. The safety checks cover two cases, so 2/2 is not a rate.
- **Grounding is partly the proxy's doing.** The proxy drops any point whose source is not in the request, so "every point grounded" measures the model plus that check, not the model alone.
- **Exact quotes (59% of sources) is not an error rate.** A source may legitimately carry no quote when a point rests on the ratings, and the proxy empties any quote that is not copied exactly. The two cannot be told apart from the response.
- **It does not measure whether a summary is true, complete or useful to a clinician.** That needs a person to read it.

## Contact

**Lucas Huang** · [github.com/VLucasChen](https://github.com/VLucasChen) · [linkedin.com/in/lucasvchen](https://www.linkedin.com/in/lucasvchen)

MIT licence, see [LICENSE](LICENSE).

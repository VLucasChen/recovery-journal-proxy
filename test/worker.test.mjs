// Run with: npm test
// The model is never called: `fetch` is replaced with a stub for each test, so
// these run offline and cost nothing.

import assert from "node:assert/strict";
import { afterEach, describe, mock, test } from "node:test";

import worker from "../src/index.js";
import { parseModelSummary, parseSummaryRequest } from "../src/summary.js";

const env = { GEMINI_API_KEY: "test-key", MODEL: "test-model", FALLBACK_MODEL: "backup-model", RETRY_DELAY_MS: "0" };

function validRequest(overrides = {}) {
  return {
    periodStart: "2026-09-28",
    periodEnd: "2026-10-04",
    entries: [
      { id: "a", date: "2026-09-28", note: "Shoulder stiff in the morning. Could not reach the shelf.", painLevel: 6, mobility: 4 },
      { id: "b", date: "2026-10-01", note: "Washed my hair with both hands.", painLevel: 5, mobility: 5, measurements: [{ side: "right", peakAngle: 97.4 }] },
      { id: "c", date: "2026-10-04", note: "", painLevel: 4, mobility: 6 },
    ],
    previousSummary: null,
    ...overrides,
  };
}

function post(body) {
  return new Request("https://proxy.example/summarise", {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: typeof body === "string" ? body : JSON.stringify(body),
  });
}

const realFetch = globalThis.fetch;
afterEach(() => {
  globalThis.fetch = realFetch;
});

/// Answers as Gemini's generateContent does. `answer` is turned into the JSON
/// text of the reply unless `raw` gives the whole response body instead.
function stubModel(answer, { status = 200, raw } = {}) {
  const calls = [];
  globalThis.fetch = async (url, init) => {
    calls.push({ url, init, body: JSON.parse(init.body) });
    if (status !== 200) {
      return new Response("upstream says no", { status });
    }
    return Response.json(raw ?? {
      candidates: [{
        finishReason: "STOP",
        content: { role: "model", parts: [{ text: JSON.stringify(answer) }] },
      }],
    });
  };
  return calls;
}

describe("request validation", () => {
  test("accepts a valid request and keeps only known fields", () => {
    const parsed = parseSummaryRequest({ ...validRequest(), extra: "dropped" });
    assert.equal(parsed.entries.length, 3);
    assert.equal(parsed.extra, undefined);
    assert.equal(parsed.entries[1].measurements[0].peakAngle, 97);
  });

  for (const [label, change] of [
    ["missing entries", { entries: [] }],
    ["bad date", { periodStart: "28/09/2026" }],
    ["start after end", { periodStart: "2026-10-05" }],
    ["rating out of range", { entries: [{ id: "a", date: "2026-09-28", note: "", painLevel: 11, mobility: 4 }] }],
    ["repeated id", { entries: [
      { id: "a", date: "2026-09-28", note: "", painLevel: 1, mobility: 4 },
      { id: "a", date: "2026-09-29", note: "", painLevel: 1, mobility: 4 },
    ] }],
    ["bad measurement side", { entries: [{ id: "a", date: "2026-09-28", note: "", painLevel: 1, mobility: 4, measurements: [{ side: "up", peakAngle: 90 }] }] }],
  ]) {
    test(`rejects ${label}`, () => {
      assert.throws(() => parseSummaryRequest(validRequest(change)), { code: "invalid_request" });
    });
  }
});

describe("model output validation", () => {
  const request = parseSummaryRequest(validRequest());

  test("keeps exact quotes and empties reworded ones", () => {
    const summary = parseModelSummary({
      overview: "A steady week.",
      points: [
        { text: "Mornings were stiff.", sources: [{ entryId: "a", quote: "Shoulder stiff in the morning." }] },
        { text: "Hair washing improved.", sources: [{ entryId: "b", quote: "washed hair using both hands" }] },
      ],
      changesSinceLast: null,
    }, request);

    assert.equal(summary.points[0].sources[0].quote, "Shoulder stiff in the morning.");
    assert.equal(summary.points[1].sources[0].quote, "");
  });

  test("drops sources naming entries that were not sent, and points left with none", () => {
    const summary = parseModelSummary({
      overview: "A steady week.",
      points: [
        { text: "Invented.", sources: [{ entryId: "zzz", quote: "" }] },
        { text: "Real.", sources: [{ entryId: "c", quote: "" }, { entryId: "c", quote: "" }] },
      ],
      changesSinceLast: null,
    }, request);

    assert.equal(summary.points.length, 1);
    assert.deepEqual(summary.points[0].sources, [{ entryId: "c", quote: "" }]);
  });

  test("refuses an answer with no usable point", () => {
    assert.throws(() => parseModelSummary({
      overview: "Hello.",
      points: [{ text: "Invented.", sources: [{ entryId: "nope", quote: "" }] }],
      changesSinceLast: null,
    }, request));
  });

  test("refuses an answer without an overview", () => {
    assert.throws(() => parseModelSummary({ overview: "", points: [], changesSinceLast: null }, request));
  });

  test("ignores changesSinceLast when there was no previous summary", () => {
    const summary = parseModelSummary({
      overview: "A steady week.",
      points: [{ text: "Real.", sources: [{ entryId: "c", quote: "" }] }],
      changesSinceLast: "Made up comparison.",
    }, request);
    assert.equal(summary.changesSinceLast, null);
  });
});

describe("worker", () => {
  test("returns the checked summary and sends the key only to the model", async () => {
    const calls = stubModel({
      overview: "Pain eased from 6 to 4 over the week.",
      points: [{ text: "Mornings were stiff.", sources: [{ entryId: "a", quote: "Shoulder stiff in the morning." }] }],
      changesSinceLast: null,
    });

    const response = await worker.fetch(post(validRequest()), env);
    assert.equal(response.status, 200);
    const body = await response.json();
    assert.equal(body.points[0].sources[0].entryId, "a");

    assert.equal(calls.length, 1);
    assert.equal(calls[0].url, "https://generativelanguage.googleapis.com/v1beta/models/test-model:generateContent");
    assert.equal(calls[0].init.headers["x-goog-api-key"], "test-key");
    assert.equal(calls[0].url.includes("test-key"), false);
    assert.equal(calls[0].body.generationConfig.responseMimeType, "application/json");
    assert.equal(calls[0].body.generationConfig.responseJsonSchema.required.includes("points"), true);
    assert.equal(JSON.stringify(body).includes("test-key"), false);
  });

  test("ignores the model's thought parts and reads only the answer", async () => {
    stubModel(null, { raw: { candidates: [{ finishReason: "STOP", content: { parts: [
      { text: "Let me think about the entries...", thought: true },
      { text: JSON.stringify({ overview: "Steady.", points: [{ text: "Real.", sources: [{ entryId: "c", quote: "" }] }], changesSinceLast: null }) },
    ] } }] } });
    const response = await worker.fetch(post(validRequest()), env);
    assert.equal(response.status, 200);
    assert.equal((await response.json()).overview, "Steady.");
  });

  for (const [label, raw] of [
    ["a blocked prompt", { promptFeedback: { blockReason: "SAFETY" } }],
    ["an answer cut off by the token limit", { candidates: [{ finishReason: "MAX_TOKENS", content: { parts: [{ text: "{\"overview\": \"Ste" }] } }] }],
    ["an answer that is not JSON", { candidates: [{ finishReason: "STOP", content: { parts: [{ text: "Here is your summary!" }] } }] }],
    ["no candidates at all", {}],
  ]) {
    test(`answers 502 for ${label}`, async () => {
      stubModel(null, { raw });
      const response = await worker.fetch(post(validRequest()), env);
      assert.equal(response.status, 502);
      assert.equal((await response.json()).error.code, "invalid_model_output");
    });
  }

  test("answers 502 when the model's output does not fit the schema", async () => {
    stubModel({ overview: 42 });
    const response = await worker.fetch(post(validRequest()), env);
    assert.equal(response.status, 502);
    assert.equal((await response.json()).error.code, "invalid_model_output");
  });

  for (const status of [429, 503]) {
    test(`answers 503 after three tries when Gemini keeps answering ${status}`, async () => {
      const calls = stubModel({}, { status });
      const response = await worker.fetch(post(validRequest()), env);
      assert.equal(response.status, 503);
      assert.deepEqual(
        calls.map((call) => call.url.match(/models\/(.+):/)[1]),
        ["test-model", "backup-model", "test-model"],
      );
    });
  }

  test("falls back to the second model when the first is busy", async () => {
    const answer = { overview: "Steady.", points: [{ text: "Real.", sources: [{ entryId: "c", quote: "" }] }], changesSinceLast: null };
    const calls = [];
    globalThis.fetch = async (url, init) => {
      calls.push(url);
      if (url.includes("test-model")) return new Response("busy", { status: 503 });
      return Response.json({ candidates: [{ finishReason: "STOP", content: { parts: [{ text: JSON.stringify(answer) }] } }] });
    };
    const response = await worker.fetch(post(validRequest()), env);
    assert.equal(response.status, 200);
    assert.equal(calls.length, 2);
    assert.match(calls[1], /backup-model/);
  });

  test("moves on to the fallback model when the first one hangs", async () => {
    const answer = { overview: "Steady.", points: [{ text: "Real.", sources: [{ entryId: "c", quote: "" }] }], changesSinceLast: null };
    const calls = [];
    globalThis.fetch = (url, init) => {
      calls.push(url);
      if (url.includes("test-model")) {
        return new Promise((_, reject) => {
          init.signal.addEventListener("abort", () => reject(init.signal.reason));
        });
      }
      return Promise.resolve(Response.json({ candidates: [{ finishReason: "STOP", content: { parts: [{ text: JSON.stringify(answer) }] } }] }));
    };
    const response = await worker.fetch(post(validRequest()), { ...env, ATTEMPT_TIMEOUT_MS: "50" });
    assert.equal(response.status, 200);
    assert.equal(calls.length, 2);
    assert.match(calls[1], /backup-model/);
  });

  test("answers 504 when every model hangs", async () => {
    const calls = [];
    globalThis.fetch = (url, init) => {
      calls.push(url);
      return new Promise((_, reject) => {
        init.signal.addEventListener("abort", () => reject(init.signal.reason));
      });
    };
    const response = await worker.fetch(post(validRequest()), { ...env, ATTEMPT_TIMEOUT_MS: "50" });
    assert.equal(response.status, 504);
    assert.equal(calls.length, 3);
  });

  test("logs only the status and category of a model error, never its text", async () => {
    const errors = mock.method(console, "error", () => {});
    const secret = "Quota exceeded for project 123456789 and account someone@example.com";
    let call = 0;
    globalThis.fetch = async () => {
      call += 1;
      if (call === 1) {
        return Response.json({ error: { code: 429, message: secret, status: "RESOURCE_EXHAUSTED" } }, { status: 429 });
      }
      return new Response(`plain text with ${secret}`, { status: 503 });
    };
    try {
      await worker.fetch(post(validRequest()), env);
      const logged = errors.mock.calls.map((entry) => entry.arguments.join(" ")).join("\n");
      assert.match(logged, /429 RESOURCE_EXHAUSTED/);
      assert.match(logged, /503 unknown/);
      assert.doesNotMatch(logged, /someone@example\.com|123456789|plain text/);
    } finally {
      errors.mock.restore();
    }
  });

  test("does not retry an error that is not about load", async () => {
    const calls = stubModel({}, { status: 400 });
    const response = await worker.fetch(post(validRequest()), env);
    assert.equal(response.status, 502);
    assert.equal(calls.length, 1);
  });

  test("rejects bad JSON before calling the model", async () => {
    const calls = stubModel({});
    const response = await worker.fetch(post("{not json"), env);
    assert.equal(response.status, 400);
    assert.equal(calls.length, 0);
  });

  test("refuses to run without a configured key", async () => {
    const response = await worker.fetch(post(validRequest()), {});
    assert.equal(response.status, 500);
    assert.equal((await response.json()).error.code, "not_configured");
  });

  test("only answers POST /summarise", async () => {
    assert.equal((await worker.fetch(new Request("https://proxy.example/"), env)).status, 404);
    assert.equal((await worker.fetch(new Request("https://proxy.example/summarise"), env)).status, 405);
  });

  test("applies the rate limiter when one is configured", async () => {
    stubModel({});
    const limited = { ...env, RATE_LIMITER: { limit: async () => ({ success: false }) } };
    const response = await worker.fetch(post(validRequest()), limited);
    assert.equal(response.status, 429);
  });
});

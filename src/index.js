// Recovery Journal summary proxy.
//
// The app never holds the language model's API key. It sends the entries for
// a period here; this Worker attaches the key, which lives only in the
// Worker's encrypted secrets, asks Gemini for a summary in a fixed shape,
// checks the answer, and returns it. Nothing is stored: the Worker has no
// database and keeps no copy of the entries.

import {
  LIMITS,
  ModelOutputError,
  RequestError,
  SUMMARY_SCHEMA,
  SYSTEM_PROMPT,
  buildUserMessage,
  parseModelSummary,
  parseSummaryRequest,
} from "./summary.js";

const GEMINI_BASE_URL = "https://generativelanguage.googleapis.com/v1beta/models";
const DEFAULT_MODEL = "gemini-3.5-flash";
const DEFAULT_FALLBACK_MODEL = "gemini-3.8-flash";

/// The whole answer, retries included, must arrive within this, leaving room
/// inside the app's own 60 second wait.
const TOTAL_BUDGET_MS = 50_000;
const DEFAULT_RETRY_DELAY_MS = 1_000;

/// The longest one model call may take before the next attempt is tried. A
/// model that hangs rather than answering busy would otherwise use the whole
/// budget, and the fallback model would never get a turn.
const DEFAULT_ATTEMPT_TIMEOUT_MS = 20_000;

/// Thrown when Gemini says it is overloaded or rate limited. Kept apart from
/// other failures because only this one is worth trying again.
class BusyError extends Error {}

/// Thrown when one model call runs past its own time limit. Retried like a
/// busy answer, because a different model or a second try often answers.
class SlowError extends Error {}

function json(status, body) {
  return new Response(JSON.stringify(body), {
    status,
    headers: { "content-type": "application/json; charset=utf-8" },
  });
}

function errorResponse(status, code, message) {
  return json(status, { error: { code, message } });
}

async function readJsonBody(request) {
  const declaredLength = Number(request.headers.get("content-length") ?? 0);
  if (declaredLength > LIMITS.maxBodyBytes) {
    throw new RequestError(413, "too_large", "The request is too large.");
  }

  const text = await request.text();
  if (text.length > LIMITS.maxBodyBytes) {
    throw new RequestError(413, "too_large", "The request is too large.");
  }

  try {
    return JSON.parse(text);
  } catch {
    throw new RequestError(400, "invalid_json", "The request body is not valid JSON.");
  }
}

/// Asks Gemini, retrying when it is busy. A busy model usually answers 503 at
/// once, so retrying costs little time. The second try goes to a different
/// model, which runs on separate capacity and is often free when the first is
/// not; the third goes back to the main model after a longer pause.
async function askModel(summaryRequest, env) {
  const primary = env.MODEL || DEFAULT_MODEL;
  const fallback = env.FALLBACK_MODEL || DEFAULT_FALLBACK_MODEL;
  const delay = Number(env.RETRY_DELAY_MS ?? DEFAULT_RETRY_DELAY_MS);
  const attemptTimeout = Number(env.ATTEMPT_TIMEOUT_MS ?? DEFAULT_ATTEMPT_TIMEOUT_MS);
  const attempts = [
    { model: primary, waitBefore: 0 },
    { model: fallback, waitBefore: delay },
    { model: primary, waitBefore: delay * 2 },
  ];

  const deadline = Date.now() + TOTAL_BUDGET_MS;
  let lastFailure = null;

  for (const [index, attempt] of attempts.entries()) {
    if (attempt.waitBefore > 0) {
      await new Promise((resolve) => setTimeout(resolve, attempt.waitBefore));
    }

    const remaining = deadline - Date.now();
    if (remaining <= 0) break;

    try {
      return await askOnce(attempt.model, summaryRequest, env, Math.min(remaining, attemptTimeout));
    } catch (error) {
      const canRetry = error instanceof BusyError || error instanceof SlowError;
      if (!canRetry) throw error;

      lastFailure = error;
      if (index < attempts.length - 1) {
        console.warn(`${attempt.model} was ${error instanceof SlowError ? "too slow" : "busy"}, trying again.`);
      }
    }
  }

  throw lastFailure instanceof SlowError ? slowRequestError() : busyRequestError();
}

function slowRequestError() {
  return new RequestError(504, "upstream_failed", "The summary service took too long to answer.");
}

function busyRequestError() {
  return new RequestError(503, "upstream_failed", "The summary service is busy. Try again in a minute.");
}

/// Google's error answers carry a short upper-case category in `error.status`. Anything
/// else in the body, including the message, is dropped.
async function errorCategory(response) {
  try {
    const status = (await response.json())?.error?.status;
    return typeof status === "string" && /^[A-Z_]{3,40}$/.test(status) ? status : "unknown";
  } catch {
    return "unknown";
  }
}

async function askOnce(model, summaryRequest, env, timeoutMs) {
  let response;
  try {
    response = await fetch(`${GEMINI_BASE_URL}/${model}:generateContent`, {
      method: "POST",
      headers: {
        "content-type": "application/json",
        // Sent as a header rather than in the URL, so the key does not end up
        // in any log that records addresses.
        "x-goog-api-key": env.GEMINI_API_KEY,
      },
      body: JSON.stringify({
        systemInstruction: { parts: [{ text: SYSTEM_PROMPT }] },
        contents: [{ role: "user", parts: [{ text: buildUserMessage(summaryRequest) }] }],
        generationConfig: {
          // Makes the model answer with JSON in the schema's shape.
          responseMimeType: "application/json",
          responseJsonSchema: SUMMARY_SCHEMA,
          // A summary is a factual restatement, so variety is not wanted.
          temperature: 0.2,
          // Room for the model's reasoning as well as the answer; the answer
          // itself is well under 2000 tokens.
          maxOutputTokens: 8192,
        },
      }),
      signal: AbortSignal.timeout(timeoutMs),
    });
  } catch (error) {
    if (error?.name === "TimeoutError") {
      console.warn(`${model} did not answer within ${timeoutMs} ms.`);
      throw new SlowError();
    }
    throw new RequestError(502, "upstream_failed", "The summary service could not be reached.");
  }

  if (!response.ok) {
    // The model provider's error text can mention account details, so it is neither
    // returned to the app nor logged. Only the status code and Google's short error
    // category (for example RESOURCE_EXHAUSTED) are kept, which is enough to tell a quota
    // problem from a bad request.
    console.error(`${model} request failed`, response.status, await errorCategory(response));
    // 429 is also what the free tier answers once its per-minute quota is used.
    if (response.status === 429 || response.status === 503) {
      throw new BusyError();
    }
    throw new RequestError(502, "upstream_failed", "The summary service returned an error.");
  }

  const body = await response.json();

  if (body?.promptFeedback?.blockReason) {
    throw new ModelOutputError(`The request was blocked: ${body.promptFeedback.blockReason}.`);
  }

  const candidate = body?.candidates?.[0];
  if (candidate?.finishReason !== "STOP") {
    // MAX_TOKENS would leave the JSON cut off part way; SAFETY and the
    // others mean no usable answer was written.
    throw new ModelOutputError(`The model stopped early: ${candidate?.finishReason ?? "no answer"}.`);
  }

  // Parts marked as thoughts are the model's reasoning, not its answer.
  const text = (candidate.content?.parts ?? [])
    .filter((part) => typeof part?.text === "string" && part.thought !== true)
    .map((part) => part.text)
    .join("");

  try {
    return JSON.parse(text);
  } catch {
    throw new ModelOutputError("The answer was not valid JSON.");
  }
}

export default {
  async fetch(request, env) {
    const url = new URL(request.url);

    if (url.pathname !== "/summarise") {
      return errorResponse(404, "not_found", "Unknown path.");
    }
    if (request.method !== "POST") {
      return errorResponse(405, "method_not_allowed", "Use POST.");
    }
    if (!env.GEMINI_API_KEY) {
      return errorResponse(500, "not_configured", "The summary service has no API key configured.");
    }

    // Limits how often one address can ask, so the proxy address, which can
    // be read out of the app, cannot be used to spend the Gemini quota.
    if (env.RATE_LIMITER) {
      const address = request.headers.get("cf-connecting-ip") ?? "unknown";
      const { success } = await env.RATE_LIMITER.limit({ key: address });
      if (!success) {
        return errorResponse(429, "rate_limited", "Too many summaries were requested. Try again in a minute.");
      }
    }

    try {
      const body = await readJsonBody(request);
      const summaryRequest = parseSummaryRequest(body);
      const modelInput = await askModel(summaryRequest, env);
      const summary = parseModelSummary(modelInput, summaryRequest);
      return json(200, summary);
    } catch (error) {
      if (error instanceof RequestError) {
        return errorResponse(error.status, error.code, error.message);
      }
      if (error instanceof ModelOutputError) {
        console.error("Rejected model output:", error.message);
        return errorResponse(502, "invalid_model_output", "The summary came back in an unexpected form. Try again.");
      }
      console.error("Unexpected error", error);
      return errorResponse(500, "internal_error", "Something went wrong while making the summary.");
    }
  },
};

// Recovery Journal summary proxy.
//
// The app never holds the language model's API key. It sends the entries for
// a period here; this Worker attaches the key, which lives only in the
// Worker's encrypted secrets, asks the model for a summary in a fixed shape,
// checks the answer, and returns it. Nothing is stored: the Worker has no
// database and keeps no copy of the entries.

import {
  LIMITS,
  ModelOutputError,
  RequestError,
  SUMMARY_TOOL,
  SYSTEM_PROMPT,
  buildUserMessage,
  parseModelSummary,
  parseSummaryRequest,
} from "./summary.js";

const ANTHROPIC_URL = "https://api.anthropic.com/v1/messages";
const ANTHROPIC_VERSION = "2023-06-01";
const DEFAULT_MODEL = "claude-sonnet-5-5";
const MODEL_TIMEOUT_MS = 45_000;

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

async function askModel(summaryRequest, env) {
  let response;
  try {
    response = await fetch(ANTHROPIC_URL, {
      method: "POST",
      headers: {
        "content-type": "application/json",
        "x-api-key": env.ANTHROPIC_API_KEY,
        "anthropic-version": ANTHROPIC_VERSION,
      },
      body: JSON.stringify({
        model: env.MODEL || DEFAULT_MODEL,
        max_tokens: 2000,
        system: SYSTEM_PROMPT,
        tools: [SUMMARY_TOOL],
        tool_choice: { type: "tool", name: SUMMARY_TOOL.name },
        messages: [{ role: "user", content: buildUserMessage(summaryRequest) }],
      }),
      signal: AbortSignal.timeout(MODEL_TIMEOUT_MS),
    });
  } catch (error) {
    const timedOut = error?.name === "TimeoutError";
    throw new RequestError(
      timedOut ? 504 : 502,
      "upstream_failed",
      timedOut ? "The summary service took too long to answer." : "The summary service could not be reached.",
    );
  }

  if (!response.ok) {
    // The model provider's error body can mention account details, so it is
    // logged for the owner rather than passed back to the app.
    console.error("Model request failed", response.status, await response.text());
    const busy = response.status === 429 || response.status === 529;
    throw new RequestError(
      busy ? 503 : 502,
      "upstream_failed",
      busy ? "The summary service is busy. Try again in a minute." : "The summary service returned an error.",
    );
  }

  const message = await response.json();
  const toolUse = Array.isArray(message?.content)
    ? message.content.find((block) => block?.type === "tool_use" && block?.name === SUMMARY_TOOL.name)
    : undefined;

  if (!toolUse) {
    throw new ModelOutputError("The model did not answer with the summary tool.");
  }
  return toolUse.input;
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
    if (!env.ANTHROPIC_API_KEY) {
      return errorResponse(500, "not_configured", "The summary service has no API key configured.");
    }

    // Optional: limits how often one address can ask, so a leaked URL cannot
    // be used to run up the bill. Configured in wrangler.toml.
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

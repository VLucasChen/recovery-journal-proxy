// Runs the Worker on this computer at http://127.0.0.1:8787 for developing the
// app in the simulator, without deploying anything.
//
//   npm run dev:local                        uses a stand-in model (no key, no cost)
//   GEMINI_API_KEY=... npm run dev:local     uses the real model
//
// Optional settings for the stand-in model:
//   MOCK_DELAY_MS=3000   how long it takes to answer (to see the progress state)
//   MOCK_FAIL=busy       answer as an overloaded provider would
//   MOCK_FAIL=garbage    answer with output that breaks the schema
//
// The stand-in only exists here. The deployed Worker always calls the real
// model, and its answers go through exactly the same checks.

import { createServer } from "node:http";

import worker from "../src/index.js";

const PORT = Number(process.env.PORT ?? 8787);
const useRealModel = Boolean(process.env.GEMINI_API_KEY);
const env = {
  GEMINI_API_KEY: process.env.GEMINI_API_KEY ?? "local-stand-in",
  MODEL: process.env.MODEL,
  // Set FALLBACK_MODEL to the same value as MODEL to keep a run on one model, for example
  // when comparing models. Without it, a busy answer is retried on the default fallback.
  FALLBACK_MODEL: process.env.FALLBACK_MODEL,
  RETRY_DELAY_MS: process.env.RETRY_DELAY_MS,
  ATTEMPT_TIMEOUT_MS: process.env.ATTEMPT_TIMEOUT_MS,
};

function firstSentence(note) {
  const match = note.match(/^[^.!?]+[.!?]/);
  return (match ? match[0] : note).trim();
}

// Builds an answer from the request in the same shape the model is asked for.
function standInSummary(request) {
  const entries = request.entries;
  const first = entries[0];
  const last = entries[entries.length - 1];

  const points = [];
  for (const entry of entries.filter((item) => item.note.trim().length > 0).slice(0, 3)) {
    const quote = firstSentence(entry.note);
    points.push({
      text: `On ${entry.date} you noted: ${quote.charAt(0).toLowerCase()}${quote.slice(1)}`,
      sources: [{ entryId: entry.id, quote }],
    });
  }
  points.push({
    text: `Pain went from ${first.painLevel} to ${last.painLevel} and mobility from ${first.mobility} to ${last.mobility} across the period.`,
    sources: [{ entryId: first.id, quote: "" }, { entryId: last.id, quote: "" }],
  });

  const measured = entries.filter((entry) => entry.measurements.length > 0);
  if (measured.length > 0) {
    const peaks = measured.map((entry) => Math.max(...entry.measurements.map((m) => m.peakAngle)));
    points.push({
      text: `Measured shoulder abduction ranged from ${Math.min(...peaks)} to ${Math.max(...peaks)} degrees.`,
      sources: measured.slice(0, 5).map((entry) => ({ entryId: entry.id, quote: "" })),
    });
  }

  return {
    overview: `This summary covers ${entries.length} entries from ${request.periodStart} to ${request.periodEnd}. (Written by the local stand-in, not the real model.)`,
    points,
    changesSinceLast: request.previousSummary
      ? "Compared with your previous summary, this period has its own entries summarised above. (Stand-in text.)"
      : null,
  };
}

if (!useRealModel) {
  const realFetch = globalThis.fetch;
  globalThis.fetch = async (url, init) => {
    if (!String(url).startsWith("https://generativelanguage.googleapis.com/")) {
      return realFetch(url, init);
    }
    await new Promise((resolve) => setTimeout(resolve, Number(process.env.MOCK_DELAY_MS ?? 1500)));

    if (process.env.MOCK_FAIL === "busy") {
      return new Response("overloaded", { status: 503 });
    }

    const reply = (text) => Response.json({
      candidates: [{ finishReason: "STOP", content: { role: "model", parts: [{ text }] } }],
    });

    if (process.env.MOCK_FAIL === "garbage") {
      return reply(JSON.stringify({ overview: 7 }));
    }

    const body = JSON.parse(init.body);
    const journal = body.contents[0].parts[0].text.match(/<journal>\n([\s\S]*)\n<\/journal>/)[1];
    return reply(JSON.stringify(standInSummary(JSON.parse(journal))));
  };
}

createServer(async (incoming, outgoing) => {
  const chunks = [];
  for await (const chunk of incoming) {
    chunks.push(chunk);
  }

  const request = new Request(`http://${incoming.headers.host}${incoming.url}`, {
    method: incoming.method,
    headers: incoming.headers,
    body: ["GET", "HEAD"].includes(incoming.method) ? undefined : Buffer.concat(chunks),
  });

  const response = await worker.fetch(request, env);
  const text = await response.text();
  console.log(`${new Date().toISOString()} ${incoming.method} ${incoming.url} -> ${response.status}`);

  outgoing.writeHead(response.status, Object.fromEntries(response.headers));
  outgoing.end(text);
}).listen(PORT, "127.0.0.1", () => {
  console.log(`Summary proxy on http://127.0.0.1:${PORT}/summarise (${useRealModel ? "real model" : "stand-in model"})`);
});

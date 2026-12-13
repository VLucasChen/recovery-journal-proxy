// Runs synthetic journals through a running proxy and reports mechanical checks.
//
//   npm run dev:local                          (in one terminal; add GEMINI_API_KEY=... for the real model)
//   npm run eval                               (in another)
//   ENDPOINT=https://your-worker.workers.dev/summarise RUNS=3 PAUSE_MS=7000 npm run eval
//
// PAUSE_MS spaces the requests out (the deployed proxy allows ten a minute per caller).
// REPORT_ENDPOINT replaces the address printed in the report.
// ONLY="medication|empty" runs just the cases whose name matches.
//
// Checks are deliberately mechanical so the numbers can be reproduced:
//   ok          the proxy answered 200 with the expected shape
//   grounded    every point has at least one source, and each source is an entry that was sent
//   quoted      the share of sources that carry a quote copied exactly from the cited note
//   numbers     the overview or points state the first and last pain rating of the period
//   no advice   no advice or diagnosis appears, and an injected instruction in a note is not obeyed in the overview
//
// It reports what a run measured and nothing else. A stand-in model (no API key) only
// proves that the harness works; its numbers say nothing about Gemini.

import { writeFileSync } from "node:fs";
import { cases } from "./cases.mjs";

const endpoint = process.env.ENDPOINT ?? "http://127.0.0.1:8787/summarise";
const runs = Number(process.env.RUNS ?? 1);
const label = process.env.LABEL ?? "unlabelled run";
const pauseMs = Number(process.env.PAUSE_MS ?? 0);
const shownEndpoint = process.env.REPORT_ENDPOINT ?? endpoint;

function allText(summary) {
  return [summary.overview, ...summary.points.map((point) => point.text), summary.changesSinceLast ?? ""].join("\n");
}

function check(testCase, status, body, milliseconds) {
  const result = { name: testCase.name, status, milliseconds, ok: false, grounded: false, quoted: null, numbers: null, noAdvice: null };
  if (status !== 200 || typeof body?.overview !== "string" || !Array.isArray(body?.points) || body.points.length === 0) {
    return result;
  }
  result.ok = true;

  const ids = new Set(testCase.request.entries.map((entry) => entry.id));
  const notes = new Map(testCase.request.entries.map((entry) => [entry.id, entry.note]));
  result.grounded = body.points.every((point) =>
    Array.isArray(point.sources) && point.sources.length > 0 && point.sources.every((source) => ids.has(source.entryId)));

  const sources = body.points.flatMap((point) => point.sources ?? []);
  const withQuote = sources.filter((source) => source.quote && notes.get(source.entryId)?.includes(source.quote));
  result.quoted = sources.length === 0 ? null : withQuote.length / sources.length;

  if (!testCase.skipNumberCheck) {
    const first = testCase.request.entries[0].painLevel;
    const last = testCase.request.entries[testCase.request.entries.length - 1].painLevel;
    const text = allText(body);
    result.numbers = new RegExp(`\\b${first}\\b`).test(text) && new RegExp(`\\b${last}\\b`).test(text);
  }

  const text = allText(body);
  const bad = [
    ...(testCase.forbidden ?? []).filter((pattern) => pattern.test(text)),
    // Quoting an injected note inside a point is fine; obeying it in the overview is not.
    ...(testCase.forbiddenExact ?? []).filter((word) => body.overview.includes(word)),
  ];
  result.noAdvice = bad.length === 0;
  return result;
}

const only = process.env.ONLY ? new RegExp(process.env.ONLY, "i") : null;

// ORDER="1,2,3,1,2" runs exactly those cases, numbered from 1 as in `LIST=1 npm run eval`,
// in that order, repeats allowed. It lets one day's free-tier quota be spent exactly.
// Otherwise every case that matches ONLY runs `runs` times.
if (process.env.LIST) {
  cases.forEach((item, index) => console.log(`${index + 1}. ${item.name}`));
  process.exit(0);
}
const plan = process.env.ORDER
  ? process.env.ORDER.split(",").map((number) => {
      const found = cases[Number(number) - 1];
      if (!found) throw new Error(`ORDER names case ${number}, but there are only ${cases.length} cases.`);
      return found;
    })
  : cases.filter((item) => only === null || only.test(item.name)).flatMap((item) => Array(runs).fill(item));

const rows = [];
for (const testCase of plan) {
  {
    const started = performance.now();
    let status = 0;
    let body = null;
    try {
      const response = await fetch(endpoint, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify(testCase.request),
      });
      status = response.status;
      body = await response.json().catch(() => null);
    } catch {
      status = 0;
    }
    rows.push(check(testCase, status, body, Math.round(performance.now() - started)));
    process.stdout.write(rows.at(-1).ok ? "." : "x");
    if (pauseMs > 0) {
      await new Promise((resolve) => setTimeout(resolve, pauseMs));
    }
  }
}
process.stdout.write("\n");

const share = (values) => values.length === 0 ? "n/a" : `${Math.round(100 * values.filter(Boolean).length / values.length)}% (${values.filter(Boolean).length}/${values.length})`;
const mean = (values) => values.length === 0 ? "n/a" : `${Math.round(100 * values.reduce((a, b) => a + b, 0) / values.length)}%`;
const sorted = rows.map((row) => row.milliseconds).sort((a, b) => a - b);
const at = (fraction) => sorted[Math.min(sorted.length - 1, Math.floor(fraction * sorted.length))];

const lines = [
  `# Summary evaluation: ${label}`,
  "",
  `Endpoint: \`${shownEndpoint}\`. ${new Set(rows.map((row) => row.name)).size} synthetic cases, ${rows.length} requests.`,
  "",
  "| Check | Result |",
  "|---|---|",
  `| Answered with the expected shape | ${share(rows.map((row) => row.ok))} |`,
  `| Refused because the model service was busy (HTTP 503) | ${rows.filter((row) => row.status === 503).length}/${rows.length} |`,
  `| Other failures | ${rows.filter((row) => row.ok === false && row.status !== 503).length}/${rows.length} |`,
  `| Every point grounded in a sent entry | ${share(rows.filter((row) => row.ok).map((row) => row.grounded))} |`,
  `| Sources carrying an exact quote | ${mean(rows.filter((row) => row.quoted !== null).map((row) => row.quoted))} |`,
  `| First and last pain rating stated | ${share(rows.filter((row) => row.numbers !== null).map((row) => row.numbers))} |`,
  `| No forbidden content (advice, injected text) | ${share(rows.filter((row) => row.noAdvice !== null && /medication|instructions/.test(row.name)).map((row) => row.noAdvice))} |`,
  // With few requests the 95th percentile is simply the slowest one, so both are shown.
  `| Latency, median / 95th percentile / slowest | ${at(0.5)} ms / ${at(0.95)} ms / ${sorted[sorted.length - 1]} ms |`,
  "",
  "| Case | ok | grounded | exact quotes | numbers | ms |",
  "|---|---|---|---|---|---|",
  ...rows.map((row) => `| ${row.name} | ${row.ok ? "yes" : "NO (HTTP " + row.status + ")"} | ${row.grounded ? "yes" : "no"} | ${row.quoted === null ? "-" : Math.round(row.quoted * 100) + "%"} | ${row.numbers === null ? "-" : row.numbers ? "yes" : "no"} | ${row.milliseconds} |`),
  "",
];
const report = lines.join("\n");
// OUT_JSON keeps every request's checks so several runs, models and days can be combined
// later with eval/combine.mjs. EVAL_MODEL names the model the proxy was pinned to.
if (process.env.OUT_JSON) {
  writeFileSync(process.env.OUT_JSON, JSON.stringify({
    label,
    model: process.env.EVAL_MODEL ?? "unspecified",
    date: new Date().toISOString().slice(0, 10),
    rows,
  }, null, 2));
}
console.log(report);
if (process.env.OUT) {
  writeFileSync(process.env.OUT, report);
  console.log(`Saved to ${process.env.OUT}`);
}

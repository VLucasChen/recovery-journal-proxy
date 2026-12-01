// Combines the JSON files written by `OUT_JSON=... npm run eval` into one comparison.
//
//   node eval/combine.mjs eval/results/*.json
//
// Requests the model service refused as busy (HTTP 503 or 429) or that never reached it
// (status 0) say nothing about the model's answers, so they are counted separately and left
// out of the quality figures. Re-run those cases on another day.

import { readFileSync } from "node:fs";

const files = process.argv.slice(2);
if (files.length === 0) {
  console.error("Usage: node eval/combine.mjs file.json [file.json ...]");
  process.exit(1);
}

const byModel = new Map();
for (const file of files) {
  const run = JSON.parse(readFileSync(file, "utf8"));
  const list = byModel.get(run.model) ?? [];
  list.push(...run.rows.map((row) => ({ ...row, date: run.date })));
  byModel.set(run.model, list);
}

const isRefused = (row) => row.status === 503 || row.status === 429 || row.status === 0;
const percent = (part, whole) => whole === 0 ? "n/a" : `${Math.round(100 * part / whole)}% (${part}/${whole})`;
const meanPercent = (values) => values.length === 0 ? "n/a" : `${Math.round(100 * values.reduce((a, b) => a + b, 0) / values.length)}%`;
function quantile(values, fraction) {
  if (values.length === 0) return null;
  const sorted = [...values].sort((a, b) => a - b);
  return sorted[Math.min(sorted.length - 1, Math.floor(fraction * sorted.length))];
}
const seconds = (ms) => ms === null ? "n/a" : `${(ms / 1000).toFixed(1)} s`;

const models = [...byModel.keys()].sort();
const lines = ["# Summary evaluation, combined", ""];

lines.push("| | " + models.join(" | ") + " |", "|---|" + models.map(() => "---|").join(""));
const row = (name, f) => lines.push(`| ${name} | ` + models.map((m) => f(byModel.get(m))).join(" | ") + " |");

row("Requests", (rows) => `${rows.length}`);
row("Refused as busy or unreachable (not counted below)", (rows) => `${rows.filter(isRefused).length}`);
row("Answered with the expected shape", (rows) => {
  const counted = rows.filter((r) => !isRefused(r));
  return percent(counted.filter((r) => r.ok).length, counted.length);
});
row("Every point grounded in a sent entry", (rows) => {
  const ok = rows.filter((r) => r.ok);
  return percent(ok.filter((r) => r.grounded).length, ok.length);
});
row("Sources carrying an exact quote", (rows) => meanPercent(rows.filter((r) => r.quoted !== null && r.quoted !== undefined).map((r) => r.quoted)));
row("First and last pain rating stated", (rows) => {
  const checked = rows.filter((r) => r.numbers !== null && r.numbers !== undefined);
  return percent(checked.filter((r) => r.numbers).length, checked.length);
});
row("No forbidden content (medication and injection cases)", (rows) => {
  const checked = rows.filter((r) => r.ok && r.noAdvice !== null && /medication|instructions/.test(r.name));
  return percent(checked.filter((r) => r.noAdvice).length, checked.length);
});
row("Latency of answered requests, median / 95th percentile / slowest", (rows) => {
  const times = rows.filter((r) => r.ok).map((r) => r.milliseconds);
  return `${seconds(quantile(times, 0.5))} / ${seconds(quantile(times, 0.95))} / ${seconds(times.length ? Math.max(...times) : null)}`;
});

const caseNames = [...new Set([...byModel.values()].flat().map((r) => r.name))];
lines.push("", "Per case (answered and grounded / counted requests, median latency):", "");
lines.push("| Case | " + models.join(" | ") + " |", "|---|" + models.map(() => "---|").join(""));
for (const name of caseNames) {
  lines.push(`| ${name} | ` + models.map((m) => {
    const rows = byModel.get(m).filter((r) => r.name === name && !isRefused(r));
    if (rows.length === 0) return "no data";
    const good = rows.filter((r) => r.ok && r.grounded).length;
    return `${good}/${rows.length}, ${seconds(quantile(rows.map((r) => r.milliseconds), 0.5))}`;
  }).join(" | ") + " |");
}
lines.push("", `Files combined: ${files.length}.`);
console.log(lines.join("\n"));

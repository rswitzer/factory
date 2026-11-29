#!/usr/bin/env node
// Evals for the story linter's AI judge (#25). Runs the model over the labeled criteria in
// evals/lint/criteria.json and exits 1 when it catches fewer than 95% of the `vague` ones or rejects
// more than 10% of the `provable` ones.
//   node "$FACTORY_DIR"/scripts/eval-lint.mjs [criteria.json] [--markdown]
// ci runs it when the lint prompt or the `lint` model changes; the weekly canary runs it and posts the result.
import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { judgeCriteria, lintModel } from "./lint-judge.mjs";

export const MIN_CATCH = 0.95;
export const MAX_FALSE_REJECT = 0.1;
export const BATCH = 12;
export const DEFAULT_CASES = join(dirname(fileURLToPath(import.meta.url)), "..", "evals", "lint", "criteria.json");

/** Problems with the labeled cases; empty when valid. */
export function validateCases(cases) {
  if (!Array.isArray(cases)) return ["criteria.json must be a JSON array"];
  const problems = [];
  for (const [i, c] of cases.entries()) {
    if (!c || typeof c.text !== "string" || !c.text.trim()) problems.push(`case ${i + 1}: text must be a non-empty string`);
    if (!["vague", "provable"].includes(c?.label)) problems.push(`case ${i + 1}: label must be "vague" or "provable"`);
  }
  return problems;
}

/**
 * Judges every case (in batches, ids `c1`, `c2`, …) and scores it. `judge(criteria)` is injectable.
 * Returns the counts, the two rates, the cases the model got wrong and whether it passes.
 */
export async function runEval(cases, { judge = (criteria) => judgeCriteria(criteria), batch = BATCH } = {}) {
  const items = cases.map((c, i) => ({ ...c, id: `c${i + 1}` }));
  const verdicts = new Map();
  for (let i = 0; i < items.length; i += batch) {
    for (const v of await judge(items.slice(i, i + batch).map(({ id, text }) => ({ id, text })))) verdicts.set(v.id, v);
  }
  const vague = items.filter((c) => c.label === "vague");
  const provable = items.filter((c) => c.label === "provable");
  const missed = vague.filter((c) => verdicts.get(c.id)?.verdict !== "vague");
  const falseRejects = provable.filter((c) => verdicts.get(c.id)?.verdict !== "provable");
  const catchRate = vague.length ? (vague.length - missed.length) / vague.length : 1;
  const falseRejectRate = provable.length ? falseRejects.length / provable.length : 0;
  return {
    total: items.length,
    vague: vague.length,
    provable: provable.length,
    missed: missed.map((c) => c.text),
    falseRejects: falseRejects.map((c) => ({ text: c.text, reason: verdicts.get(c.id)?.reason || "" })),
    catchRate,
    falseRejectRate,
    pass: catchRate >= MIN_CATCH && falseRejectRate <= MAX_FALSE_REJECT,
  };
}

const pct = (x) => `${(x * 100).toFixed(1)}%`;

/** The result as text, for the log and (markdown) for the canary's comment on the pinned issue. */
export function report(r, { model = "", markdown = false } = {}) {
  const head = `Lint evals: ${r.pass ? "pass" : "FAIL"}${model ? ` (model \`${model}\`)` : ""}`;
  const lines = [
    markdown ? `**${head}**` : head,
    `- caught ${r.vague - r.missed.length} of ${r.vague} vague criteria (${pct(r.catchRate)}; need at least ${pct(MIN_CATCH)})`,
    `- rejected ${r.falseRejects.length} of ${r.provable} provable criteria (${pct(r.falseRejectRate)}; at most ${pct(MAX_FALSE_REJECT)})`,
    ...r.missed.map((t) => `- missed vague: "${t}"`),
    ...r.falseRejects.map((f) => `- rejected provable: "${f.text}"${f.reason ? ` (${f.reason})` : ""}`),
  ];
  return lines.join("\n");
}

if (import.meta.url === pathToFileURL(process.argv[1]).href) {
  const args = process.argv.slice(2);
  const file = args.find((a) => !a.startsWith("--")) || DEFAULT_CASES;
  const cases = JSON.parse(readFileSync(file, "utf8"));
  const bad = validateCases(cases);
  if (bad.length) {
    for (const p of bad) console.error(`::error::${p}`);
    process.exit(2);
  }
  let result;
  try {
    result = await runEval(cases);
  } catch (e) {
    console.error(`lint evals could not run: ${e.reason || e.message}`);
    console.log(`${args.includes("--markdown") ? "**Lint evals: FAIL**" : "Lint evals: FAIL"}\n- the judge failed: ${e.reason || e.message}`);
    process.exit(1);
  }
  console.log(report(result, { model: lintModel(), markdown: args.includes("--markdown") }));
  process.exit(result.pass ? 0 : 1);
}

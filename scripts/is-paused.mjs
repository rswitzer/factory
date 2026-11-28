#!/usr/bin/env node
// The factory's pause switch (S-59, #108). The repo variable FACTORY_PAUSED, set to `true` (any case),
// stops the factory from starting anything new. It's the first check in every factory and reconcile job.
//   FACTORY_PAUSED=true node "$FACTORY_DIR"/scripts/is-paused.mjs   -> prints "paused", exits 0
// Writes `paused=true|false` to GITHUB_OUTPUT, and a notice to the run summary when paused.
import { appendFileSync } from "node:fs";
import process from "node:process";
import { pathToFileURL } from "node:url";

/** Whether the switch is on. Only "true" (case-insensitive, trimmed) pauses. */
export function isPaused(value = process.env.FACTORY_PAUSED) {
  return String(value ?? "").trim().toLowerCase() === "true";
}

export const PAUSED_NOTICE =
  "**The factory is paused** (repo variable `FACTORY_PAUSED` is `true`), so this run did nothing. Delete the variable to resume: `gh variable delete FACTORY_PAUSED`. See `docs/runbook.md`.";

if (import.meta.url === pathToFileURL(process.argv[1]).href) {
  const paused = isPaused();
  if (process.env.GITHUB_OUTPUT) appendFileSync(process.env.GITHUB_OUTPUT, `paused=${paused}\n`);
  if (paused && process.env.GITHUB_STEP_SUMMARY) appendFileSync(process.env.GITHUB_STEP_SUMMARY, `${PAUSED_NOTICE}\n`);
  if (paused) console.log("::notice::The factory is paused (FACTORY_PAUSED=true); this run does nothing.");
  console.log(paused ? "paused" : "running");
}

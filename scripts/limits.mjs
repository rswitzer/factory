#!/usr/bin/env node
// Time limits, the turn limit (#34) and test ports for a phase run (#29), read from the project's
// factory.config.json.
// The route job runs this and passes the values to the phase job, whose `timeout-minutes` can only
// come from job outputs. An unreadable config falls back to the defaults (route reports the problem).
//   node "$FACTORY_DIR/scripts/limits.mjs"   -> appends claude_minutes, check_minutes, job_minutes,
//                                               stop_minutes, max_turns and test_ports to $GITHUB_OUTPUT
import { appendFileSync } from "node:fs";
import { pathToFileURL } from "node:url";
import { DEFAULTS, loadConfig } from "./config.mjs";

/** The Stop hook lets the agent stop this many minutes before Claude's limit, so its work is pushed. */
export const STOP_MARGIN_MINUTES = 5;

/** The output lines for a config (or the defaults when it can't be read). */
export function limitOutputs(load = loadConfig) {
  let config;
  let warning = "";
  try {
    config = load();
  } catch (e) {
    config = structuredClone(DEFAULTS);
    warning = `factory.config.json unreadable, using default limits: ${e.message}`;
  }
  const { claudeMinutes, checkMinutes, jobMinutes, maxTurns } = config.limits;
  return {
    warning,
    outputs: {
      claude_minutes: String(claudeMinutes),
      check_minutes: String(checkMinutes),
      job_minutes: String(jobMinutes),
      stop_minutes: String(Math.max(1, claudeMinutes - STOP_MARGIN_MINUTES)),
      max_turns: String(maxTurns),
      test_ports: config.testPorts.join(" "),
    },
  };
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const { warning, outputs } = limitOutputs();
  if (warning) console.log(`::warning::${warning}`);
  const lines = Object.entries(outputs).map(([k, v]) => `${k}=${v}`);
  console.log(lines.join("\n"));
  if (process.env.GITHUB_OUTPUT) appendFileSync(process.env.GITHUB_OUTPUT, `${lines.join("\n")}\n`);
}

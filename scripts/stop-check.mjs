#!/usr/bin/env node
// Stop hook for factory runs (S-62, #113): before the agent may stop, run the same checks that
// `phase.mjs verify` runs after the Claude step, on the local branch. Failures go back to the agent
// as the hook's reason, so it fixes them in the same session instead of costing a retry run.
//   node "$FACTORY_DIR"/scripts/stop-check.mjs <phase>      (registered in hooks/hooks.json)
// Only acts when FACTORY_RUN=1. Lets the stop through after MAX_SEND_BACKS send-backs, or once the
// Claude step has run LIMIT_MINUTES, so the after-run check and retry take over.
// Reads: ISSUE, SLICE, STORY_BASE (set by prepare, S-40) or BASE_BRANCH, RUNNER_TEMP, FACTORY_CLAUDE_START (epoch seconds),
// PHASE_START (#51: the commit this phase's run started at, from prepare; the scope rule counts from it),
// FACTORY_STOP_MINUTES (#29: Claude's limit minus a margin; LIMIT_MINUTES when unset).
// #29: `stopCheckpoint` in factory.config.json replaces the slice checkpoint here, so a slow UI suite
// runs once, in the check after the Claude step, instead of eating Claude's budget on every send-back.
import { execFileSync } from "node:child_process";
import { appendFileSync, existsSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import { checkPhase } from "./check-phase.mjs";
import { loadConfig } from "./config.mjs";
import { runCheck, scopedChangedFiles, sliceEvidence } from "./evidence.mjs";

export const MAX_SEND_BACKS = 3;
export const LIMIT_MINUTES = 25;

/**
 * Decide whether the agent may stop.
 * `git(args)` runs git in the story checkout; `run(name, cmd)` runs a check command; `read(path)`
 * returns a repo file or null. `state` is `{ sendBacks }` for this run. `now` and `startedAt` are
 * epoch seconds (startedAt may be missing).
 * Returns `{ allow: true, why }` or `{ allow: false, reason, why }`.
 */
export function decideStop({ phase, n, criteria, git, run, read, state, now, startedAt, slice, branch, base, start = "", limitMinutes = LIMIT_MINUTES, checkpointOverride = "" }) {
  const sendBacks = state?.sendBacks || 0;
  if (sendBacks >= MAX_SEND_BACKS) return { allow: true, why: `${sendBacks} send-backs already; the after-run check decides` };
  if (startedAt && now - startedAt > limitMinutes * 60) {
    return { allow: true, why: `more than ${limitMinutes} minutes into the Claude step; letting it end so its work is pushed` };
  }

  // Work that isn't committed and pushed is lost when the run ends, and the after-run check reads origin.
  const errors = [];
  const dirty = git(["status", "--porcelain"]).split("\n").filter(Boolean);
  if (dirty.length) errors.push(`uncommitted changes (commit them): ${dirty.map((l) => l.slice(3)).join(", ")}`);
  let remote;
  try {
    git(["fetch", "--quiet", "origin", branch]);
    remote = git(["rev-parse", `origin/${branch}`]);
  } catch {
    remote = "";
  }
  const head = git(["rev-parse", "HEAD"]);
  if (remote !== head) errors.push(`${branch} is not pushed (HEAD ${head.slice(0, 7)} is not on origin): run \`git push origin ${branch}\``);
  if (errors.length) return block(errors, sendBacks);

  const dir = `docs/qrspi/${n}`;
  let progress;
  try {
    progress = JSON.parse(read(`${dir}/progress.json`) || "null");
  } catch {
    progress = null;
  }
  const result = checkPhase({
    phase,
    issueNumber: n,
    criteria,
    read,
    // #51: the same two lists `phase.mjs verify` uses.
    changedFiles: scopedChangedFiles({ phase, n, base, git, start }),
    protectedFiles: scopedChangedFiles({ phase, n, base, git }),
    slice:
      phase === "implement"
        ? sliceEvidence({ n, dir, slice, progress, structureMd: read(`${dir}/structure.md`), git, run, install: false, checkpointOverride })
        : null,
  });
  if (result.needsRevision) return { allow: true, why: "needs-revision.md sends the story back to Design" };
  if (result.ok) return { allow: true, why: "all checks pass" };
  return block(result.errors, sendBacks);
}

function block(errors, sendBacks) {
  const reason = [
    `The factory's checks for this phase failed (send-back ${sendBacks + 1} of ${MAX_SEND_BACKS}). Fix exactly these, commit and push, then stop again:`,
    ...errors.map((e) => `- ${e}`),
  ].join("\n");
  return { allow: false, reason, why: `${errors.length} failed check(s)` };
}

const readJson = (path, fallback) => {
  try {
    return existsSync(path) ? JSON.parse(readFileSync(path, "utf8")) : fallback;
  } catch {
    return fallback;
  }
};

/** The hook entry point. Never throws: a broken hook must not trap a run. */
export function main({ argv = process.argv.slice(2), env = process.env, cwd = process.cwd(), now = Date.now() / 1000 } = {}) {
  if (env.FACTORY_RUN !== "1") return "";
  const phase = argv[0] || env.PHASE;
  const n = Number(env.ISSUE);
  const tmp = env.RUNNER_TEMP || "/tmp";
  const criteriaFile = join(tmp, `factory-criteria-${n}.json`);
  const stateFile = join(tmp, `factory-stop-${n}.json`);
  // The action's log doesn't show hook output, so decisions also go to a file the workflow prints.
  const logFile = join(tmp, `factory-stop-${n}.log`);
  const log = (msg) => {
    const line = `stop-check: ${new Date(now * 1000).toISOString()} ${phase || "?"}: ${msg}\n`;
    process.stderr.write(line);
    try {
      appendFileSync(logFile, line);
    } catch {
      // the log is a convenience; never let it trap a run
    }
  };
  // S-53: written before anything else, so "the hook never ran" and "the hook was cut off" look different.
  log(`started (issue ${n || "?"}, phase ${phase || "?"}, ${env.RUNNER_TEMP ? "RUNNER_TEMP set" : "RUNNER_TEMP not set; logging to /tmp"})`);
  try {
    if (!phase || !n) {
      log("no phase or issue; allowing the stop");
      return "";
    }
    const criteria = readJson(criteriaFile, null);
    if (!criteria) {
      log(`${criteriaFile} is missing; allowing the stop (the after-run check still runs)`);
      return "";
    }
    const git = (args) => execFileSync("git", args, { cwd, encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] }).trim();
    const state = readJson(stateFile, { sendBacks: 0 });
    let checkpointOverride = "";
    try {
      checkpointOverride = loadConfig({ cwd }).stopCheckpoint || "";
    } catch {
      checkpointOverride = "";
    }
    const decision = decideStop({
      phase,
      n,
      criteria,
      git,
      run: (name, command) => runCheck(name, command, { cwd }),
      read: (p) => (existsSync(join(cwd, p)) ? readFileSync(join(cwd, p), "utf8") : null),
      state,
      now,
      startedAt: Number(env.FACTORY_CLAUDE_START) || 0,
      limitMinutes: Number(env.FACTORY_STOP_MINUTES) || LIMIT_MINUTES,
      checkpointOverride,
      slice: env.SLICE,
      branch: git(["rev-parse", "--abbrev-ref", "HEAD"]),
      base: `origin/${env.STORY_BASE || env.BASE_BRANCH || "main"}`,
      start: env.PHASE_START || "",
    });
    log(`${decision.allow ? "allowing the stop" : "sending back"}: ${decision.why}`);
    if (!decision.allow) log(decision.reason.replaceAll("\n", "\n    "));
    if (decision.allow) return "";
    writeFileSync(stateFile, JSON.stringify({ sendBacks: (state.sendBacks || 0) + 1 }));
    return JSON.stringify({ decision: "block", reason: decision.reason });
  } catch (e) {
    log(`error, allowing the stop: ${e.message}`);
    return "";
  }
}

if (import.meta.url === pathToFileURL(process.argv[1]).href) {
  const out = main();
  if (out) process.stdout.write(`${out}\n`);
}

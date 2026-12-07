// Project settings for the factory (#100). Each project keeps `.github/factory.config.json` and
// `.claude/factory/project-context.md`. Both are read from the project's default branch (as the
// factory code once was, ADR-013), so a story can't change the rules it runs under.
import { execFileSync } from "node:child_process";
import { existsSync, readFileSync } from "node:fs";
import process from "node:process";
import { pathToFileURL } from "node:url";

export const CONFIG_PATH = ".github/factory.config.json";
export const CONTEXT_PATH = ".claude/factory/project-context.md";
export const GATE_NAMES = ["check", "lint", "build", "test"];

export const DEFAULTS = {
  baseBranch: "main",
  gates: Object.fromEntries(GATE_NAMES.map((g) => [g, `npm run ${g} --if-present`])),
  pagesGlob: "src/**",
  screenshots: { config: "", lib: "" },
  fileExtensions: [],
  buildDir: "dist",
  projectChecks: [],
  botLogin: "",
  canary: { dir: ".github/factory/canary", allowedHosts: [] },
  // #29: time limits for a phase run, in minutes. The job limit must cover Claude, the checks after
  // it and the screenshots, so a slow UI suite fails a step with a reason instead of cancelling the job.
  // #34: maxTurns is the Claude step's --max-turns. The Stop hook's send-backs and denied tool calls
  // count as turns, so a slice that is on track can need more than the 80 that used to be fixed.
  limits: { claudeMinutes: 45, checkMinutes: 20, jobMinutes: 75, maxTurns: 120 },
  // #29: the checkpoint the Stop hook runs inside Claude's budget. Blank means the slice's own
  // checkpoint. Projects with a slow UI suite leave it out here; the check after Claude still runs it.
  stopCheckpoint: "",
  // #29: ports the project's test servers listen on, freed after the Claude step so a server left
  // running by a timed-out session can't fail the checks with "port already in use".
  testPorts: [],
  // Commands that run only in ci on the PR (a slow UI suite, say). A slice's checkpoint and a plan
  // step's `Verify:` may not run one whole; ci runs it once, after Review, and a failure goes back to Implement.
  prOnlyChecks: [],
  // #26: how many times Review may send a story back to Implement before the owner is asked. Fewer
  // rounds are used when a round makes no progress; 1 is the single fix round there was before.
  reviewRounds: 3,
  // #30: the minutes check (minutes.mjs). The usage report has no quota in it, so the account's included
  // minutes are set here; 0 means no check. At minutesWarnPercent of them the owner is warned and the
  // picker starts no new story. minutesPauseSwitch also sets FACTORY_PAUSED, which needs a token that may.
  minutesWarnPercent: 80,
  minutesIncluded: 0,
  minutesPauseSwitch: false,
};

/** The smallest gap allowed between the job limit and the Claude limit (checks plus screenshots). */
export const JOB_HEADROOM_MINUTES = 25;
/** #34: the range `limits.maxTurns` may take. */
export const MIN_TURNS = 20;
export const MAX_TURNS = 500;

/** #26: the range `reviewRounds` may take. */
export const MAX_REVIEW_ROUNDS = 10;

/** A file from the project's default branch (falls back to the working tree outside a repo). */
export function readProjectFile(path, { branch = process.env.DEFAULT_BRANCH || "main", cwd = process.cwd() } = {}) {
  try {
    return execFileSync("git", ["show", `origin/${branch}:${path}`], { cwd, encoding: "utf8", stdio: ["ignore", "pipe", "ignore"] });
  } catch {
    const p = `${cwd}/${path}`;
    return existsSync(p) ? readFileSync(p, "utf8") : null;
  }
}

/** Problems with a parsed config; empty when valid. */
export function validateConfig(obj) {
  const errors = [];
  if (!obj || typeof obj !== "object" || Array.isArray(obj)) return [`${CONFIG_PATH} must be a JSON object`];
  const known = Object.keys(DEFAULTS);
  for (const k of Object.keys(obj)) if (k !== "$schema" && !known.includes(k)) errors.push(`unknown key "${k}"`);
  if ("baseBranch" in obj && !/^[\w./-]+$/.test(String(obj.baseBranch))) errors.push("baseBranch must be a branch name");
  if ("gates" in obj) {
    if (!obj.gates || typeof obj.gates !== "object") errors.push("gates must be an object");
    else for (const [k, v] of Object.entries(obj.gates)) {
      if (!GATE_NAMES.includes(k)) errors.push(`gates.${k}: only ${GATE_NAMES.join(", ")}`);
      else if (typeof v !== "string" || !v.trim()) errors.push(`gates.${k} must be a non-empty command`);
    }
  }
  for (const k of ["pagesGlob", "botLogin", "buildDir"]) if (k in obj && typeof obj[k] !== "string") errors.push(`${k} must be a string`);
  if ("projectChecks" in obj && (!Array.isArray(obj.projectChecks) || obj.projectChecks.some((c) => !c || typeof c.pattern !== "string" || typeof c.command !== "string"))) {
    errors.push("projectChecks must be a list of { pattern, command }");
  }
  if ("screenshots" in obj && (!obj.screenshots || typeof obj.screenshots !== "object" || ["config", "lib"].some((k) => k in obj.screenshots && typeof obj.screenshots[k] !== "string"))) errors.push("screenshots must be { config, lib } paths");
  if ("fileExtensions" in obj && (!Array.isArray(obj.fileExtensions) || obj.fileExtensions.some((x) => !/^[a-z0-9]+$/.test(x)))) errors.push("fileExtensions must be a list like [\"vue\"]");
  if ("canary" in obj) {
    const c = obj.canary;
    if (!c || typeof c !== "object") errors.push("canary must be an object");
    else {
      if ("dir" in c && typeof c.dir !== "string") errors.push("canary.dir must be a string");
      if ("allowedHosts" in c && (!Array.isArray(c.allowedHosts) || c.allowedHosts.some((h) => typeof h !== "string"))) errors.push("canary.allowedHosts must be a list of hostnames");
    }
  }
  if ("limits" in obj) {
    const l = obj.limits;
    if (!l || typeof l !== "object" || Array.isArray(l)) errors.push("limits must be an object");
    else {
      for (const k of Object.keys(l)) if (!(k in DEFAULTS.limits)) errors.push(`limits.${k}: only ${Object.keys(DEFAULTS.limits).join(", ")}`);
      for (const [k, v] of Object.entries(l)) {
        if (k === "maxTurns") {
          if (!Number.isInteger(v) || v < MIN_TURNS || v > MAX_TURNS) errors.push(`limits.maxTurns must be a whole number of turns from ${MIN_TURNS} to ${MAX_TURNS}`);
        } else if (k in DEFAULTS.limits && (!Number.isInteger(v) || v < 1 || v > 360)) errors.push(`limits.${k} must be a whole number of minutes from 1 to 360`);
      }
      const m = { ...DEFAULTS.limits, ...l };
      if (Number.isInteger(m.jobMinutes) && Number.isInteger(m.claudeMinutes) && m.jobMinutes < m.claudeMinutes + JOB_HEADROOM_MINUTES) {
        errors.push(`limits.jobMinutes (${m.jobMinutes}) must be at least limits.claudeMinutes + ${JOB_HEADROOM_MINUTES} (${m.claudeMinutes + JOB_HEADROOM_MINUTES})`);
      }
    }
  }
  if ("stopCheckpoint" in obj && typeof obj.stopCheckpoint !== "string") errors.push("stopCheckpoint must be a command string");
  if ("testPorts" in obj && (!Array.isArray(obj.testPorts) || obj.testPorts.some((p) => !Number.isInteger(p) || p < 1024 || p > 65535))) {
    errors.push("testPorts must be a list of port numbers from 1024 to 65535");
  }
  if ("prOnlyChecks" in obj) {
    if (!Array.isArray(obj.prOnlyChecks) || obj.prOnlyChecks.some((c) => typeof c !== "string" || !c.trim())) errors.push("prOnlyChecks must be a list of commands");
    else {
      // The full gate runs after the last slice; a gate that is also PR-only would contradict itself.
      const gates = Object.values({ ...DEFAULTS.gates, ...(obj.gates && typeof obj.gates === "object" ? obj.gates : {}) });
      for (const c of obj.prOnlyChecks) if (gates.includes(c.trim())) errors.push(`prOnlyChecks: \`${c.trim()}\` is also one of the gates; take it out of one of them`);
    }
  }
  if ("reviewRounds" in obj && (!Number.isInteger(obj.reviewRounds) || obj.reviewRounds < 1 || obj.reviewRounds > MAX_REVIEW_ROUNDS)) {
    errors.push(`reviewRounds must be a whole number of fix rounds from 1 to ${MAX_REVIEW_ROUNDS}`);
  }
  // #30
  if ("minutesWarnPercent" in obj && (!Number.isInteger(obj.minutesWarnPercent) || obj.minutesWarnPercent < 1 || obj.minutesWarnPercent > 100)) {
    errors.push("minutesWarnPercent must be a whole number from 1 to 100");
  }
  if ("minutesIncluded" in obj && (!Number.isInteger(obj.minutesIncluded) || obj.minutesIncluded < 0)) {
    errors.push("minutesIncluded must be a whole number of minutes, 0 or more (0 means no check)");
  }
  if ("minutesPauseSwitch" in obj && typeof obj.minutesPauseSwitch !== "boolean") errors.push("minutesPauseSwitch must be true or false");
  return errors;
}

/** The merged config. A missing file means the defaults; an invalid one throws with every problem. */
export function loadConfig(opts = {}) {
  const text = opts.text !== undefined ? opts.text : readProjectFile(CONFIG_PATH, opts);
  if (text == null) return structuredClone(DEFAULTS);
  let obj;
  try {
    obj = JSON.parse(text);
  } catch (e) {
    throw new Error(`${CONFIG_PATH} is not valid JSON: ${e.message}`, { cause: e });
  }
  const errors = validateConfig(obj);
  if (errors.length) throw new Error(`${CONFIG_PATH} is invalid: ${errors.join("; ")}`);
  return {
    ...structuredClone(DEFAULTS),
    ...obj,
    gates: { ...DEFAULTS.gates, ...(obj.gates || {}) },
    canary: { ...DEFAULTS.canary, ...(obj.canary || {}) },
    screenshots: { ...DEFAULTS.screenshots, ...(obj.screenshots || {}) },
    limits: { ...DEFAULTS.limits, ...(obj.limits || {}) },
  };
}

/** The full gate: every gate command, in order, joined with &&. */
export const fullGate = (config) => GATE_NAMES.map((g) => config.gates[g]).join(" && ");

/** Whether a path matches a simple glob (`**`, `*`). */
export function matchGlob(glob, path) {
  const re = glob
    .replace(/[.+^${}()|[\]\\]/g, "\\$&")
    .replace(/\*\*\/?/g, "\u0000")
    .replace(/\*/g, "[^/]*")
    // eslint-disable-next-line no-control-regex -- \u0000 is a placeholder that cannot appear in a path
    .replace(/\u0000/g, ".*");
  return new RegExp(`^${re}$`).test(path);
}

/** A value from the config by dotted path, e.g. `gates.build`. */
export const getPath = (config, path) => path.split(".").reduce((o, k) => (o == null ? undefined : o[k]), config);

// CLI: node "$FACTORY_DIR/scripts/config.mjs" get gates.build   -> prints the value (fails on an invalid config)
if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const [cmd, path] = process.argv.slice(2);
  if (cmd !== "get" || !path) {
    console.error("usage: config.mjs get <dotted.path>");
    process.exit(2);
  }
  const v = getPath(loadConfig(), path);
  if (v === undefined) {
    console.error(`no config value at ${path}`);
    process.exit(1);
  }
  console.log(typeof v === "string" ? v : JSON.stringify(v));
}

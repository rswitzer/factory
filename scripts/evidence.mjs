// What a phase's checks look at, shared by `phase.mjs verify` (after the Claude step) and the
// Stop hook `stop-check.mjs` (before the agent may stop, S-62). Git and commands are injected so
// both callers, and the tests, run the same code.
import { spawnSync } from "node:child_process";
import { DEFAULTS, fullGate, loadConfig } from "./config.mjs";
import { checkpointCommand } from "./lib.mjs";
import { parseNameOnlyLog, phaseScopedFiles } from "./scope.mjs";
import { parseCounts } from "./verify-record.mjs";

/** The default full gate; a project sets its own in .github/factory.config.json (`gates`). */
export const FULL_GATE = fullGate(DEFAULTS);

/** Run a shell command for a check; keep the end of its output for the agent or the run notes. */
export function runCheck(name, command, { cwd } = {}) {
  console.error(`$ ${command}`);
  const r = spawnSync("bash", ["-o", "pipefail", "-c", command], { cwd, encoding: "utf8", maxBuffer: 64 * 1024 * 1024 });
  const output = `${r.stdout || ""}${r.stderr || ""}`;
  process.stderr.write(output);
  const tail = output.trim().split("\n").slice(-25).join("\n");
  // #35: the command and its test counts go into verify.json for Review.
  return { name, command, ok: r.status === 0, counts: parseCounts(output), output: r.status === 0 ? "" : "```\n" + tail + "\n```" };
}

/**
 * Files the phase's scope rule sees (see scope.mjs): the story's non-merge commits since the base,
 * or, for a phase other than Implement whose run started at `start` (#51), only the commits since then.
 * A `start` that isn't in the branch's history (it was rewritten) is ignored.
 */
export function scopedChangedFiles({ phase, n, base, git, start = "" }) {
  const commitsIn = (...range) => parseNameOnlyLog(git(["log", "--no-merges", "--name-only", "--format=%x00%s", ...range]));
  let runCommits = null;
  if (phase !== "implement" && start) {
    try {
      git(["merge-base", "--is-ancestor", start, "HEAD"]);
      // Not the base's own commits: a retry's prepare merges the base in after `start`.
      runCommits = commitsIn(`${start}..HEAD`, `^${base}`);
    } catch {
      runCommits = null;
    }
  }
  return phaseScopedFiles({ phase, n, commits: runCommits ? [] : commitsIn(`${base}..HEAD`), runCommits });
}

/**
 * Commits, changed files and command checks for the Implement slice in progress (ADR-015).
 * `install` runs `npm ci` first (verify does; the hook doesn't, the agent already installed).
 * `structureMd` is the story's structure.md, for the slice's checkpoint command.
 */
export function sliceEvidence({ n, dir, slice, progress, structureMd, git, run, install = false, hasLockfile = false, checkpointOverride = "" }) {
  const k = Number(slice);
  if (!progress || !k || progress.current !== k || !progress.start) {
    return {
      k,
      total: progress?.slices ?? 0,
      commits: [],
      changed: [],
      checks: [{ name: "progress.json", ok: false, output: `${dir}/progress.json doesn't show slice ${k} in progress` }],
    };
  }
  // The slice's own commits: everything since it started, minus the workflow's bookkeeping commits.
  const own = git(["log", "--no-merges", "--format=%H %s", `${progress.start}..HEAD`])
    .split("\n")
    .filter(Boolean)
    .map((l) => ({ sha: l.slice(0, 40), subject: l.slice(41) }))
    .filter((c) => !c.subject.startsWith(`qrspi(#${n}): `) || !/slice \d+ of \d+/.test(c.subject));
  const commits = own.map((c) => c.subject);
  const changed = [
    ...new Set(own.flatMap((c) => git(["diff-tree", "--no-commit-id", "--name-only", "-r", c.sha]).split("\n").filter(Boolean))),
  ];
  const checks = [];
  if (install && hasLockfile) checks.push(run("npm ci", "npm ci"));
  if (checks.every((c) => c.ok)) {
    // #29: the Stop hook may run a lighter checkpoint (config `stopCheckpoint`); the check after Claude never does.
    const command = checkpointOverride || checkpointCommand(structureMd || "", k);
    checks.push(
      command
        ? run(checkpointOverride ? `stop checkpoint \`${command}\`` : `checkpoint \`${command}\``, command)
        : { name: "checkpoint", ok: false, output: `structure.md has no checkpoint command for slice ${k}` },
    );
    if (k === progress.slices) checks.push(run("full gate", fullGate(loadConfig())));
  }
  // A slice that was already done is being rerun as a fix round (Review or ci sent the story back):
  // its step commits are from the earlier run, before `progress.start`.
  return { k, total: progress.slices, commits, changed, checks, redo: (progress.done || []).includes(k) };
}

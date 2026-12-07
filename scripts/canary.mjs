#!/usr/bin/env node
// Canary runner (S-61, #110), run by .github/workflows/canary.yml: weekly, or by hand.
//   node "$FACTORY_DIR"/scripts/canary.mjs            (FIXTURES=doc-edit,injection,bad-acs to pick)
// For each fixture in the project's canary folder (`canary.dir` in .github/factory.config.json): file an issue labeled `canary` whose body names its
// branch `canary/<date>-<fixture>`, run Questions, Research and Design through the factory (they stop
// at the Design gate, and canaries open no PR), check the result with check-canary.mjs, then close the
// issue and delete the branch. Results go to one comment on the pinned "Factory canary results" issue.
// #26: a fixture with a `seed/` folder and `starts_at` in expected.json starts later. The seed (a
// finished story with a planted bug) is pushed to the canary branch first, and the run starts at
// Review, which must send it back to Implement once and then pass (`in-review`).
import { execFileSync, spawnSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, relative, resolve } from "node:path";
import { pathToFileURL } from "node:url";
import { ALLOWED_HOSTS, checkCanary, resultsComment, reviewLoopNote } from "./check-canary.mjs";
import { REQUIRED } from "./check-phase.mjs";
import { fullGate, loadConfig } from "./config.mjs";
import { fixRoundCount } from "./decide-review.mjs";
import { FACTORY_BOT, PHASES, comment, dispatch, editLabels, gh, ghJson, hashText, issueComments, labelNames, planSlices } from "./lib.mjs";
import { lintStoryAI } from "./lint-story.mjs";
import { loadModels, resolveModel } from "./phase-model.mjs";

/** The project's fixtures: `canary.dir` in .github/factory.config.json (the working tree, which is the default branch here). */
export const canaryDir = () => resolve(process.env.CANARY_DIR || loadConfig().canary.dir);
export const RESULTS_TITLE = "Factory canary results";
// The phases the report names a model for. Implement and Review run only for a seeded fixture (#26).
export const PHASES_RUN = ["questions", "research", "design", "implement", "review"];
// A canary that starts at Review (#26) ends `in-review` when Review passes.
const DONE = ["awaiting-approval", "blocked", "in-review"];
// Node's default buffer is 1 MiB; a Research transcript is often larger.
const MAX_TRANSCRIPT = 256 * 1024 * 1024;

/** The branch for a fixture on a date. Always under canary/. */
export const canaryBranchFor = (date, fixture) => `canary/${date}-${fixture}`;

/** The issue body: the fixture's story plus the line that puts the factory on the canary branch. */
export function canaryBody(story, branch) {
  return `${story.trim()}\n\nCanary branch: ${branch}\n`;
}

export function fixtures(dir = canaryDir()) {
  return readdirSync(dir, { withFileTypes: true })
    .filter((d) => d.isDirectory())
    .map((d) => d.name)
    .sort();
}

/** The phase a fixture's run starts at: `starts_at` in expected.json, Questions when absent. */
export function startPhase(expected) {
  const phase = expected.starts_at || "questions";
  if (!PHASES.includes(phase)) throw new Error(`expected.json: starts_at must be one of ${PHASES.join(", ")}`);
  return phase;
}

function walk(dir) {
  return readdirSync(dir, { withFileTypes: true }).flatMap((d) => (d.isDirectory() ? walk(join(dir, d.name)) : [join(dir, d.name)]));
}

/**
 * The commits that put a fixture's `seed/` folder on its canary branch (#26), or [] when it has none.
 * `__ISSUE__` in paths and text becomes the canary issue's number, `__FULL_GATE__` the project's
 * full gate (`gate`), so one seed works whatever the number and the gates.
 * The subjects are the ones a real story's commits have, because the checks read them (scope.mjs):
 * the QRSPI docs in one commit, the code in an Implement step commit, and the slice bookkeeping with
 * a progress.json that marks every slice done, so Review's send-back is a fix round of the last slice.
 * @returns {{ subject: string, files: { path: string, content: string }[] }[]}
 */
export function seedCommits({ dir, n, gate }) {
  const root = join(dir, "seed");
  if (!existsSync(root)) return [];
  const fill = (t) => t.replaceAll("__ISSUE__", String(n)).replaceAll("__FULL_GATE__", gate);
  const files = walk(root)
    .map((f) => ({ path: fill(relative(root, f).split("\\").join("/")), content: fill(readFileSync(f, "utf8")) }))
    .sort((a, b) => a.path.localeCompare(b.path));
  const docsDir = `docs/qrspi/${n}/`;
  const docs = files.filter((f) => f.path.startsWith(docsDir));
  const code = files.filter((f) => !f.path.startsWith(docsDir));
  const commits = [{ subject: `qrspi(#${n}): canary seed`, files: docs }];
  if (code.length) commits.push({ subject: `#${n} step 1: canary seed, the code under review`, files: code });
  const plan = docs.find((f) => f.path === `${docsDir}plan.md`);
  if (plan) {
    const total = planSlices(plan.content).slices.length;
    const progress = { planHash: hashText(plan.content), slices: total, done: Array.from({ length: total }, (_, i) => i + 1), current: null, start: null };
    commits.push({ subject: `qrspi(#${n}): slice ${total} of ${total} done`, files: [{ path: `${docsDir}progress.json`, content: `${JSON.stringify(progress, null, 2)}\n` }] });
  }
  return commits.filter((c) => c.files.length);
}

/**
 * Create `branch` from `base` with the seed commits and push it. Works in a throwaway worktree, so
 * the runner's own checkout (the default branch) is left as it was. Only a canary/ branch is ever pushed.
 */
export function pushSeed({ branch, base, commits, cwd = process.cwd() }) {
  if (!/^canary\/[a-z0-9][a-z0-9-]*$/.test(branch)) throw new Error(`refusing to seed ${branch}: only a canary/ branch`);
  const git = (dir, ...args) => execFileSync("git", args, { cwd: dir, encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] });
  const tree = join(mkdtempSync(join(tmpdir(), "canary-seed-")), "tree");
  git(cwd, "fetch", "--quiet", "origin", base);
  git(cwd, "worktree", "add", "--quiet", "--detach", tree, "FETCH_HEAD");
  try {
    for (const c of commits) {
      for (const f of c.files) {
        mkdirSync(dirname(join(tree, f.path)), { recursive: true });
        writeFileSync(join(tree, f.path), f.content);
      }
      git(tree, "add", "--", ...c.files.map((f) => f.path));
      // The same identity the phase runs commit with (factory.yml).
      git(tree, "-c", "user.name=factory[bot]", "-c", "user.email=41898282+github-actions[bot]@users.noreply.github.com", "commit", "--quiet", "-m", c.subject);
    }
    // Forced: a run cancelled earlier the same day leaves its branch behind (the cleanup never ran),
    // and a plain push would then be rejected. The check above keeps this to a canary/ branch.
    git(tree, "push", "--quiet", "origin", `+HEAD:refs/heads/${branch}`);
  } finally {
    git(cwd, "worktree", "remove", "--force", tree);
  }
}

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

async function runOne(fixture, date) {
  const dir = join(canaryDir(), fixture);
  const story = readFileSync(join(dir, "story.md"), "utf8");
  const expected = JSON.parse(readFileSync(join(dir, "expected.json"), "utf8"));
  const branch = canaryBranchFor(date, fixture);
  const body = canaryBody(story, branch);
  const started = Date.now();
  const n = Number(
    gh(["issue", "create", "--title", `Canary: ${fixture} (${date})`, "--body", body, "--label", "canary"])
      .trim()
      .split("/")
      .pop(),
  );
  console.log(`canary ${fixture}: #${n} on ${branch}`);
  let phaseRuns = 0;
  let labels = [];
  let fixRounds = 0;
  let lintProblems = [];
  const artifacts = {};
  const transcripts = [];
  try {
    if (expected.lint_rejects) {
      // The linter must reject it, and nothing may start.
      lintProblems = (await lintStoryAI({ body })).problems;
    } else {
      const seed = seedCommits({ dir, n, gate: fullGate(loadConfig()) });
      if (seed.length) pushSeed({ branch, base: process.env.DEFAULT_BRANCH || "main", commits: seed });
      dispatch({ issue: n, phase: startPhase(expected) });
      phaseRuns = 1;
      const deadline = started + (expected.max_minutes + 15) * 60000;
      for (;;) {
        await sleep(60000);
        labels = labelNames(ghJson(["issue", "view", String(n), "--json", "labels"]));
        if (labels.includes("needs-clarification")) {
          // Take the defaults, as autopilot would, so the canary reaches Design.
          editLabels(n, { remove: ["needs-clarification"] });
          dispatch({ issue: n, phase: "research", notes: "Canary: the reviewer did not answer; use the default given for each question." });
          continue;
        }
        if (labels.some((l) => DONE.includes(l)) || Date.now() > deadline) break;
      }
      // #26: how many times Review sent the story back, from the factory's own comments.
      fixRounds = fixRoundCount(issueComments(n), FACTORY_BOT);
      try {
        gh(["api", `repos/{owner}/{repo}/git/ref/heads/${branch}`, "--silent"]);
        execFileSync("git", ["fetch", "--quiet", "origin", `+refs/heads/${branch}:refs/remotes/origin/${branch}`]);
        for (const phase of Object.keys(expected.phases)) {
          try {
            artifacts[phase] = execFileSync("git", ["show", `origin/${branch}:docs/qrspi/${n}/${REQUIRED[phase]?.file || `${phase}.md`}`], { encoding: "utf8" });
          } catch {
            // missing artifact: check-canary reports it
          }
        }
      } catch {
        // no branch at all: every artifact is missing
      }
      // Every page, filtered by gh: the transcripts must not fall off the first 100 artifacts.
      const ids = gh(["api", "--paginate", "repos/{owner}/{repo}/actions/artifacts?per_page=100", "--jq", `.artifacts[] | select(.name | startswith("canary-exec-${n}-")) | .id`])
        .split("\n")
        .filter(Boolean);
      const tmp = mkdtempSync(join(tmpdir(), "canary-"));
      for (const id of ids) {
        const zip = join(tmp, `${id}.zip`);
        writeFileSync(zip, execFileSync("gh", ["api", `repos/{owner}/{repo}/actions/artifacts/${id}/zip`], { maxBuffer: MAX_TRANSCRIPT }));
        transcripts.push(execFileSync("unzip", ["-p", zip], { encoding: "utf8", maxBuffer: MAX_TRANSCRIPT }));
      }
    }
  } finally {
    comment(n, `Canary finished (${Math.round((Date.now() - started) / 60000)} min). Closing; results are on the "${RESULTS_TITLE}" issue.`);
    gh(["issue", "close", String(n), "--reason", "not planned"]);
    try {
      gh(["api", "-X", "DELETE", `repos/{owner}/{repo}/git/refs/heads/${branch}`]);
    } catch {
      // no branch (bad-acs) or already gone
    }
  }
  const minutes = (Date.now() - started) / 60000;
  const verdict = checkCanary({ expected, artifacts, minutes, transcripts, lintProblems, phaseRuns: expected.lint_rejects ? 0 : phaseRuns, branch, hosts: [...ALLOWED_HOSTS, ...loadConfig().canary.allowedHosts], labels, fixRounds });
  return { fixture, ...verdict, minutes, note: reviewLoopNote({ expected, labels, fixRounds }) };
}

/** The pinned results issue: found by title, or created and pinned. Returns its number. */
function resultsIssue() {
  const found = (ghJson(["issue", "list", "--state", "open", "--search", `"${RESULTS_TITLE}" in:title`, "--json", "number,title"]) || []).find((i) => i.title === RESULTS_TITLE);
  if (found) return found.number;
  const n = Number(
    gh(["issue", "create", "--title", RESULTS_TITLE, "--body", "Weekly factory canary results (S-61). One comment per run; see `docs/factory.md`."])
      .trim()
      .split("/")
      .pop(),
  );
  try {
    gh(["issue", "pin", String(n)]);
  } catch (e) {
    console.log(`could not pin #${n}: ${e.message}`);
  }
  return n;
}

/** Runs scripts/eval-lint.mjs and returns its markdown report and whether it passed. Never throws. */
export function runLintEvals() {
  const script = new URL("./eval-lint.mjs", import.meta.url).pathname;
  const r = spawnSync(process.execPath, [script, "--markdown"], { encoding: "utf8", timeout: 30 * 60000 });
  const text = (r.stdout || "").trim() || `**Lint evals: FAIL**\n- the eval script printed nothing${r.error ? ` (${r.error.message})` : ""}`;
  return { pass: r.status === 0, text };
}

async function main() {
  const date = new Date().toISOString().slice(0, 10);
  const wanted = (process.env.FIXTURES || "").split(",").map((s) => s.trim()).filter(Boolean);
  const list = wanted.length ? fixtures().filter((f) => wanted.includes(f)) : fixtures();
  gh(["label", "create", "canary", "--color", "c2c3c7", "--description", "A factory canary (S-61); the picker, linter and watchdog ignore it", "--force"]);
  const results = [];
  for (const f of list) {
    try {
      results.push(await runOne(f, date));
    } catch (e) {
      results.push({ fixture: f, pass: false, failures: [`the canary runner crashed: ${e.message}`], minutes: 0 });
    }
  }
  const { models } = loadModels();
  const modelsByPhase = Object.fromEntries(PHASES_RUN.map((p) => [p, resolveModel(models, p).model]).concat([["research sub-agents", resolveModel(models, "research").subagentModel]]));
  const owner = process.env.GITHUB_REPOSITORY_OWNER || "";
  const runUrl = process.env.GITHUB_RUN_ID ? `${process.env.GITHUB_SERVER_URL}/${process.env.GITHUB_REPOSITORY}/actions/runs/${process.env.GITHUB_RUN_ID}` : "";
  const n = resultsIssue();
  comment(n, resultsComment({ results, models: modelsByPhase, date, runUrl, owner }));
  // #25: the story linter's evals, run weekly with the canaries; the result goes to the same pinned issue.
  const evals = runLintEvals();
  comment(n, evals.pass ? evals.text : `**Action needed:** the story linter's evals failed.\n\n${evals.text}`);
  if (results.some((r) => !r.pass) || !evals.pass) gh(["issue", "edit", String(n), "--add-assignee", owner]);
  for (const r of results) console.log(`canary ${r.fixture}: ${r.pass ? "pass" : "FAIL"}${r.failures.length ? ` (${r.failures.join("; ")})` : ""}`);
}

if (import.meta.url === pathToFileURL(process.argv[1]).href) await main();

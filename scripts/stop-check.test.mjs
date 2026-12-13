// node --test "scripts/**/*.test.mjs"  (S-62, #113: the Stop hook)
import "./test-env.mjs";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { test } from "node:test";
import { parseCriteria } from "./lib.mjs";
import { decideStop, main, MAX_SEND_BACKS } from "./stop-check.mjs";

const criteria = parseCriteria(
  "### Acceptance criteria\n\n- [auto] `npm run build` exits 0\n- [human] The home page renders (screenshot)\n- [auto] `npm run check` reports 0 errors\n\n### Blocked by\n\nnone\n",
);
const dir = "docs/qrspi/7";
const docs = {
  [`${dir}/questions.md`]: "# Q\n## Research questions\n- What is in package.json?\n## Questions for the reviewer\nNone\n",
  [`${dir}/research.md`]: "## Findings\n- Vite is not installed (`package.json`)\n## Constraints\n- ADR-003\n## Open points\nNone\n",
  [`${dir}/design.md`]:
    "## Current state\nx\n## Desired end state\ny\n## Patterns to follow\n- z\n## Design decisions\n- Use npm (ADR-001)\n## Risks\nNone\n",
  [`${dir}/structure.md`]:
    "## Slices\n1. Bare app\n   Checkpoint: `npm run build`\n2. Strict TS\n   Checkpoint: `npm run check`\n" +
    "## Files\n- package.json\n## Interfaces\nnone\n## Proving the criteria\n- AC-1: build\n- AC-3: check\n",
  [`${dir}/plan.md`]:
    "# Plan\n### Slice 1: Bare app\n1. Scaffold (AC-1, AC-2)\n   Verify: `npm run build`\n" +
    "### Slice 2: Strict TS\n2. Turn on strict (AC-3)\n   Verify: `npm run check`\n" +
    "### Final\n3. Full gate (AC-3)\n   Verify: `npm run check && npm run lint --if-present && npm run build && npm run test --if-present`\n",
};
const impl =
  "## What changed\n### Slice 1\nScaffolded.\n" +
  "## How to review\n- AC-1: `npm run build` exits 0\n- AC-2 (human): look at the home page screenshot\n- AC-3: `npm run check`, 0 errors\n" +
  "## Deviations\nNone\n";

/** A story repo on slice 1 of 2 of Implement, with a bare origin. Returns helpers bound to it. */
function fixture({ stepSubject = "#7 step 1: scaffold", implementation = impl, push = true } = {}) {
  const root = mkdtempSync(join(tmpdir(), "stop-check-"));
  const origin = join(root, "origin.git");
  const work = join(root, "work");
  const git = (args, cwd = work) => execFileSync("git", args, { cwd, encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] }).trim();
  git(["init", "--quiet", "--bare", origin], root);
  git(["init", "--quiet", "-b", "main", work], root);
  git(["config", "user.email", "t@example.com"]);
  git(["config", "user.name", "t"]);
  git(["remote", "add", "origin", origin]);
  const write = (path, text) => {
    mkdirSync(dirname(join(work, path)), { recursive: true });
    writeFileSync(join(work, path), text);
  };
  const commit = (msg) => {
    git(["add", "-A"]);
    git(["commit", "--quiet", "-m", msg]);
  };
  write("README.md", "x\n");
  commit("base");
  git(["push", "--quiet", "origin", "main"]);
  git(["checkout", "--quiet", "-b", "story/7-x"]);
  for (const [p, t] of Object.entries(docs)) write(p, t);
  commit("qrspi(#7): plan");
  const start = git(["rev-parse", "HEAD"]);
  write(`${dir}/progress.json`, JSON.stringify({ planHash: "h", slices: 2, done: [], current: 1, start }));
  commit("qrspi(#7): implement slice 1 of 2");
  write("src/a.ts", "export const a = 1;\n");
  commit(stepSubject);
  write(`${dir}/implementation.md`, implementation);
  commit("qrspi(#7): implementation notes");
  if (push) git(["push", "--quiet", "-u", "origin", "story/7-x"]);
  git(["fetch", "--quiet", "origin", "main"]);
  const read = (p) => (existsSync(join(work, p)) ? readFileSync(join(work, p), "utf8") : null);
  return { root, work, git, write, commit, read };
}

const ran = [];
const passing = (name) => (ran.push(name), { name, ok: true, output: "" });
const failing = (name) => (ran.push(name), { name, ok: false, output: "```\nerror TS2322\n```" });
const NOW = 1_800_000_000;

function decide(f, overrides = {}) {
  return decideStop({
    phase: "implement",
    n: 7,
    criteria,
    git: (args) => f.git(args),
    run: passing,
    read: f.read,
    state: { sendBacks: 0 },
    now: NOW,
    startedAt: NOW - 5 * 60,
    slice: "1",
    branch: "story/7-x",
    base: "origin/main",
    ...overrides,
  });
}

test("stop-check: a complete, pushed slice may stop", () => {
  ran.length = 0;
  const d = decide(fixture());
  assert.equal(d.allow, true, d.reason);
  assert.deepEqual(ran, ["checkpoint `npm run build`"]); // no npm ci in the hook; not the last slice, so no full gate
});

test("stop-check: a missing step commit is sent back", () => {
  const d = decide(fixture({ stepSubject: "scaffold the app" }));
  assert.equal(d.allow, false);
  assert.match(d.reason, /no commit "#7 step 1: …" for plan step 1/);
  assert.match(d.reason, /send-back 1 of 3/);
});

test("stop-check: a missing slice entry is sent back", () => {
  const d = decide(fixture({ implementation: impl.replace("### Slice 1\n", "") }));
  assert.equal(d.allow, false);
  assert.match(d.reason, /implementation\.md has no "### Slice 1" entry/);
});

test("stop-check: a failing checkpoint is sent back with its output", () => {
  const d = decide(fixture(), { run: failing });
  assert.equal(d.allow, false);
  assert.match(d.reason, /checkpoint `npm run build` failed/);
  assert.match(d.reason, /error TS2322/);
});

test("stop-check: unpushed or uncommitted work is sent back before any command runs", () => {
  ran.length = 0;
  const unpushed = decide(fixture({ push: false }));
  assert.equal(unpushed.allow, false);
  assert.match(unpushed.reason, /story\/7-x is not pushed/);
  const f = fixture();
  f.write("src/b.ts", "export const b = 2;\n");
  const dirty = decide(f);
  assert.equal(dirty.allow, false);
  assert.match(dirty.reason, /uncommitted changes \(commit them\): src\/b\.ts/);
  assert.deepEqual(ran, []);
});

test("stop-check: other phases use the same checks as verify", () => {
  const f = fixture();
  assert.equal(decide(f, { phase: "plan", slice: "" }).allow, true);
  f.write(`${dir}/research.md`, docs[`${dir}/research.md`].replace("(`package.json`)", "somewhere"));
  f.commit("qrspi(#7): research");
  f.git(["push", "--quiet", "origin", "story/7-x"]);
  const d = decide(f, { phase: "research", slice: "" });
  assert.equal(d.allow, false);
  assert.match(d.reason, /finding has no file path or doc reference/);
});

test("stop-check: needs-revision.md lets the stop through", () => {
  const f = fixture({ implementation: impl.replace("### Slice 1\n", "") });
  f.write(`${dir}/needs-revision.md`, "The design misses X.\n");
  f.commit("qrspi(#7): needs revision");
  f.git(["push", "--quiet", "origin", "story/7-x"]);
  assert.equal(decide(f).allow, true);
});

test("stop-check: past 25 minutes of the Claude step the stop is allowed", () => {
  const f = fixture({ stepSubject: "no step prefix" });
  assert.equal(decide(f, { startedAt: NOW - 24 * 60 }).allow, false);
  const late = decide(f, { startedAt: NOW - 26 * 60 });
  assert.equal(late.allow, true);
  assert.match(late.why, /25 minutes/);
});

test("stop-check: the cutoff follows FACTORY_STOP_MINUTES (#29)", () => {
  const f = fixture({ stepSubject: "no step prefix" });
  assert.equal(decide(f, { startedAt: NOW - 30 * 60, limitMinutes: 40 }).allow, false);
  const late = decide(f, { startedAt: NOW - 41 * 60, limitMinutes: 40 });
  assert.equal(late.allow, true);
  assert.match(late.why, /40 minutes/);
});

test("stop-check: stopCheckpoint replaces the slice checkpoint in the hook (#29)", () => {
  ran.length = 0;
  const d = decide(fixture(), { checkpointOverride: "npm run check" });
  assert.equal(d.allow, true, d.reason);
  assert.deepEqual(ran, ["stop checkpoint `npm run check`"]);
  const failed = decide(fixture(), { checkpointOverride: "npm run check", run: failing });
  assert.match(failed.reason, /stop checkpoint `npm run check` failed/);
});

test("stop-check: at most 3 send-backs per run; the 4th stop is allowed (counter file)", () => {
  const f = fixture({ stepSubject: "no step prefix" });
  const tmp = mkdtempSync(join(tmpdir(), "runner-temp-"));
  writeFileSync(join(tmp, "factory-criteria-7.json"), JSON.stringify(criteria));
  const env = { FACTORY_RUN: "1", ISSUE: "7", SLICE: "1", BASE_BRANCH: "main", RUNNER_TEMP: tmp, FACTORY_CLAUDE_START: String(NOW - 60) };
  const outs = [];
  for (let i = 0; i < MAX_SEND_BACKS + 1; i++) outs.push(main({ argv: ["implement"], env, cwd: f.work, now: NOW }));
  for (const out of outs.slice(0, MAX_SEND_BACKS)) assert.equal(JSON.parse(out).decision, "block");
  assert.match(JSON.parse(outs[2]).reason, /send-back 3 of 3/);
  assert.equal(outs[MAX_SEND_BACKS], "");
  assert.deepEqual(JSON.parse(readFileSync(join(tmp, "factory-stop-7.json"), "utf8")), { sendBacks: MAX_SEND_BACKS });
  // Every decision is logged to a file the workflow prints after the Claude step.
  const logged = readFileSync(join(tmp, "factory-stop-7.log"), "utf8");
  assert.equal((logged.match(/: sending back: /g) || []).length, MAX_SEND_BACKS);
  assert.match(logged, /implement: allowing the stop: 3 send-backs already/);
  assert.match(logged, /no commit "#7 step 1: …"/);
});

test("stop-check: does nothing without FACTORY_RUN=1, and allows when it can't judge", () => {
  const f = fixture({ stepSubject: "no step prefix" });
  const tmp = mkdtempSync(join(tmpdir(), "runner-temp-"));
  const env = { ISSUE: "7", SLICE: "1", RUNNER_TEMP: tmp };
  assert.equal(main({ argv: ["implement"], env, cwd: f.work, now: NOW }), "");
  // No criteria file: allow, so the after-run check decides.
  assert.equal(main({ argv: ["implement"], env: { ...env, FACTORY_RUN: "1" }, cwd: f.work, now: NOW }), "");
  // Not a git repo: the error is caught and the stop allowed.
  writeFileSync(join(tmp, "factory-criteria-7.json"), JSON.stringify(criteria));
  assert.equal(main({ argv: ["implement"], env: { ...env, FACTORY_RUN: "1" }, cwd: tmp, now: NOW }), "");
});

test("settings: the Stop hook runs only with FACTORY_RUN=1", () => {
  // S-53: the Stop check ships in the factory's hooks/hooks.json; the workflow swaps in $FACTORY_DIR.
  const settings = JSON.parse(readFileSync(new URL("../hooks/hooks.json", import.meta.url), "utf8"));
  const hooks = settings.hooks.Stop.flatMap((h) => h.hooks);
  assert.equal(hooks.length, 1);
  const { timeout } = hooks[0];
  const command = hooks[0].command.replaceAll("${CLAUDE_PLUGIN_ROOT}", "$FACTORY_DIR");
  assert.match(command, /stop-check\.mjs/);
  assert.ok(timeout >= 600);
  // Stub the script under a fake FACTORY_DIR and record whether it ran.
  const factoryDir = mkdtempSync(join(tmpdir(), "factory-dir-"));
  const marker = join(factoryDir, "ran");
  mkdirSync(join(factoryDir, "scripts"), { recursive: true });
  writeFileSync(
    join(factoryDir, "scripts/stop-check.mjs"),
    `import { writeFileSync } from "node:fs";\nwriteFileSync(${JSON.stringify(marker)}, process.argv[2] || "");\n`,
  );
  const runHook = (extra) =>
    // No stdin: the guard exits before reading it, and writing to a closed pipe fails with EPIPE (flaky in ci).
    execFileSync("bash", ["-c", command], { env: { PATH: process.env.PATH, FACTORY_DIR: factoryDir, PHASE: "plan", ...extra }, stdio: ["ignore", "pipe", "pipe"], encoding: "utf8" });
  runHook({});
  assert.equal(existsSync(marker), false, "ran in an interactive session");
  runHook({ FACTORY_RUN: "0" });
  assert.equal(existsSync(marker), false);
  runHook({ FACTORY_RUN: "1" });
  assert.equal(readFileSync(marker, "utf8"), "plan");
});

// ---- #51: the Stop check uses the same scope rule as `phase.mjs verify` ----

const reviewMd = "# Review: #7\n\n## Findings\nNone\n\n## Acceptance criteria\n- AC-1: met: `npm run build` exits 0.\n- AC-2: met: the screenshot shows the home page.\n- AC-3: met: `npm run check` reports 0 errors.\n";

/** The story after Implement, a fix the owner committed by hand, and the Review run that follows it. */
function reviewFixture({ extra = null } = {}) {
  const f = fixture();
  f.write("src/a.ts", "export const a = 2;\n");
  f.commit("fix the null check by hand");
  const start = f.git(["rev-parse", "HEAD"]); // prepare's phase_start
  f.write(`${dir}/review.md`, reviewMd);
  f.commit("qrspi(#7): review");
  if (extra) {
    f.write(extra, "x\n");
    f.commit("qrspi(#7): review");
  }
  f.git(["push", "--quiet", "origin", "story/7-x"]);
  return { f, start };
}

test("#51 stop-check: Review may stop after the owner's own fix commit on the branch", () => {
  const { f, start } = reviewFixture();
  const d = decide(f, { phase: "review", slice: "", start });
  assert.equal(d.allow, true, d.reason);
  // Without the run's start (the rule before #51) the owner's file was blamed on Review.
  const old = decide(f, { phase: "review", slice: "" });
  assert.match(old.reason, /phase review may only change docs\/qrspi\/7\/, but changed: src\/a\.ts/);
});

test("#51 stop-check: a file the Review run itself changes outside docs/qrspi/<n>/ is still sent back", () => {
  const { f, start } = reviewFixture({ extra: "src/b.ts" });
  const d = decide(f, { phase: "review", slice: "", start });
  assert.equal(d.allow, false);
  assert.match(d.reason, /phase review may only change docs\/qrspi\/7\/, but changed: src\/b\.ts(\n|$)/);
});

test("#51 stop-check: main() reads the start from PHASE_START", () => {
  const src = readFileSync(new URL("./stop-check.mjs", import.meta.url), "utf8");
  assert.match(src, /start: env\.PHASE_START \|\| ""/);
});

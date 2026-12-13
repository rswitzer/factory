// node --test scripts/factory/scope.test.mjs
import "./test-env.mjs";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { test } from "node:test";
import { checkPhase } from "./check-phase.mjs";
import { scopedChangedFiles } from "./evidence.mjs";
import { RESET_SUBJECT, isImplementCommit, parseNameOnlyLog, phaseScopedFiles, phaseStart, redesignReset } from "./scope.mjs";

const commits = [
  { subject: "qrspi(#51): design", files: ["docs/qrspi/51/design.md"] },
  { subject: "qrspi(#51): implement slice 1 of 5", files: ["docs/qrspi/51/progress.json"] },
  { subject: "#51 step 2: site constants test and SocialLinks", files: ["src/lib/site.ts", "tests/site.test.ts"] },
  { subject: "#51 step 5: slice 1 checkpoint", files: ["docs/qrspi/51/needs-revision.md"] },
  { subject: "qrspi(#51): design", files: ["docs/qrspi/51/design.md", "docs/qrspi/51/needs-revision.md"] },
];

test("Design re-run after an Implement send-back ignores Implement's code commits", () => {
  assert.deepEqual(phaseScopedFiles({ phase: "design", n: 51, commits }), [
    "docs/qrspi/51/design.md",
    "docs/qrspi/51/needs-revision.md",
  ]);
});

test("Design editing code itself is still caught", () => {
  const bad = [...commits, { subject: "qrspi(#51): design", files: ["src/pages/index.tsx"] }];
  assert.ok(phaseScopedFiles({ phase: "design", n: 51, commits: bad }).includes("src/pages/index.tsx"));
});

test("Implement sees every file", () => {
  assert.ok(phaseScopedFiles({ phase: "implement", n: 51, commits }).includes("src/lib/site.ts"));
});

test("only this story's step commits are excluded", () => {
  assert.equal(isImplementCommit("#51 step 3: x", 51), true);
  assert.equal(isImplementCommit("#5 step 3: x", 51), false);
  assert.equal(isImplementCommit("qrspi(#51): slice 2 of 5 done", 51), true);
  assert.equal(isImplementCommit("qrspi(#51): plan", 51), false);
});

test("parses git log --name-only with NUL-separated subjects", () => {
  const out = "\0qrspi(#51): design\n\ndocs/qrspi/51/design.md\n\0#51 step 2: x\n\nsrc/lib/site.ts\ntests/site.test.ts\n";
  assert.deepEqual(parseNameOnlyLog(out), [
    { subject: "qrspi(#51): design", files: ["docs/qrspi/51/design.md"] },
    { subject: "#51 step 2: x", files: ["src/lib/site.ts", "tests/site.test.ts"] },
  ]);
});

const dir = "docs/qrspi/51";
const base = new Set(["src/components/Footer.tsx", "src/pages/index.tsx"]);

test("redesign reset restores changed code, deletes new code and Implement's docs", () => {
  const changed = [
    `${dir}/design.md`, `${dir}/plan.md`, `${dir}/progress.json`, `${dir}/implementation.md`, `${dir}/needs-revision.md`,
    "src/components/Footer.tsx", "src/components/SocialLinks.tsx", "src/pages/index.tsx", "tests/site.test.ts",
  ];
  assert.deepEqual(redesignReset({ dir, changed, inBase: (f) => base.has(f) }), {
    restore: ["src/components/Footer.tsx", "src/pages/index.tsx"],
    remove: [`${dir}/implementation.md`, `${dir}/progress.json`, "src/components/SocialLinks.tsx", "tests/site.test.ts"],
  });
});

test("redesign reset does nothing before Implement has built anything", () => {
  const changed = [`${dir}/design.md`, `${dir}/research.md`, `${dir}/needs-revision.md`];
  assert.deepEqual(redesignReset({ dir, changed, inBase: () => false }), { restore: [], remove: [] });
});

test("redesign reset never touches .github/", () => {
  const r = redesignReset({ dir, changed: [".github/workflows/ci.yml", "src/x.ts"], inBase: () => true });
  assert.deepEqual(r, { restore: ["src/x.ts"], remove: [] });
});

test("the reset commit doesn't count against Design's scope", () => {
  const files = phaseScopedFiles({
    phase: "design", n: 51,
    commits: [
      { subject: RESET_SUBJECT(51), files: ["src/components/Footer.tsx", `${dir}/progress.json`] },
      { subject: "qrspi(#51): design", files: [`${dir}/design.md`] },
    ],
  });
  assert.deepEqual(files, [`${dir}/design.md`]);
});

// ---- #51: the scope rule counts only the commits made since the phase's run started ----

/** A real story branch for #12 on top of `main`. `commit(subject, path)` returns the new head. */
function story() {
  const work = mkdtempSync(join(tmpdir(), "scope-"));
  const git = (args) => execFileSync("git", args, { cwd: work, encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] }).trim();
  git(["init", "--quiet", "-b", "main"]);
  git(["config", "user.email", "t@example.com"]);
  git(["config", "user.name", "t"]);
  let i = 0;
  const commit = (subject, path) => {
    mkdirSync(dirname(join(work, path)), { recursive: true });
    writeFileSync(join(work, path), `${subject} ${i++}\n`);
    git(["add", "-A"]);
    git(["commit", "--quiet", "-m", subject]);
    return git(["rev-parse", "HEAD"]);
  };
  commit("base", "README.md");
  git(["checkout", "--quiet", "-b", "story/12-x"]);
  const files = (phase, start) => scopedChangedFiles({ phase, n: 12, base: "main", git, start });
  return { git, commit, files };
}

/** The scope error checkPhase reports for these files, or "". */
const scopeError = (phase, changedFiles) =>
  checkPhase({ phase, issueNumber: 12, criteria: [], read: () => null, changedFiles, prOnlyChecks: [] }).errors.find((e) => /may only change/.test(e)) ?? "";

test("#51: the owner's own fix commit doesn't count against the Review that runs after it", () => {
  const s = story();
  s.commit("#12 step 1: add a", "src/a.ts");
  const start = s.commit("fix the null check by hand", "src/a.ts"); // prepare records the head here
  s.commit("qrspi(#12): review", "docs/qrspi/12/review.md");
  assert.deepEqual(s.files("review", start), ["docs/qrspi/12/review.md"]);
  assert.equal(scopeError("review", s.files("review", start)), "");
  // The rule before #51 (no start known) blamed the owner's file on Review.
  assert.deepEqual(s.files("review", ""), ["docs/qrspi/12/review.md", "src/a.ts"]);
  // Implement still sees every file.
  assert.deepEqual(s.files("implement", start), ["docs/qrspi/12/review.md", "src/a.ts"]);
});

for (const phase of ["review", "design"]) {
  test(`#51: a commit the ${phase} run makes outside docs/qrspi/<n>/ still fails the rule`, () => {
    const s = story();
    s.commit("#12 step 1: add a", "src/a.ts");
    const start = s.commit("fix the null check by hand", "src/a.ts");
    s.commit(`qrspi(#12): ${phase}`, `docs/qrspi/12/${phase}.md`);
    s.commit(`qrspi(#12): ${phase}`, "src/b.ts");
    assert.deepEqual(s.files(phase, start), [`docs/qrspi/12/${phase}.md`, "src/b.ts"]);
    assert.equal(scopeError(phase, s.files(phase, start)), `phase ${phase} may only change docs/qrspi/12/, but changed: src/b.ts`);
  });
}

test("#51: a planning phase can't hide a change by naming its commit like a step commit", () => {
  const s = story();
  const start = s.commit("qrspi(#12): research", "docs/qrspi/12/research.md");
  s.commit("qrspi(#12): design", "docs/qrspi/12/design.md");
  s.commit("#12 step 1: not Implement's", "src/c.ts");
  s.commit("qrspi(#12): implement slice 1 of 2", "src/d.ts");
  assert.deepEqual(s.files("design", start), ["docs/qrspi/12/design.md", "src/c.ts", "src/d.ts"]);
  assert.match(scopeError("design", s.files("design", start)), /but changed: src\/c\.ts, src\/d\.ts$/);
});

test("#51: a retry counts from the first attempt's start, so it can't drop that attempt's commits", () => {
  const s = story();
  const start = s.commit("#12 step 1: add a", "src/a.ts");
  s.commit("qrspi(#12): review", "src/b.ts"); // attempt 1 broke the rule and was retried
  const head = s.commit("qrspi(#12): review", "docs/qrspi/12/review.md");
  // Attempt 1 starts at the head; its retry gets the same start from the dispatch record.
  assert.equal(phaseStart({ phase: "review", attempt: 1, head: start }), start);
  const retry = phaseStart({ phase: "review", attempt: 2, head, record: { phase: "review", attempt: 2, start } });
  assert.equal(retry, start);
  assert.deepEqual(s.files("review", retry), ["docs/qrspi/12/review.md", "src/b.ts"]);
});

test("#51: commits a retry's sync merges in from the base aren't the phase's", () => {
  const s = story();
  const start = s.commit("#12 step 1: add a", "src/a.ts");
  s.commit("qrspi(#12): review", "docs/qrspi/12/review.md"); // attempt 1
  // The base moves (another story merged), and the retry's prepare merges it into the story branch.
  s.git(["checkout", "--quiet", "main"]);
  s.commit("another story's work", "src/other.ts");
  s.git(["checkout", "--quiet", "story/12-x"]);
  s.git(["merge", "--quiet", "--no-edit", "main"]);
  assert.deepEqual(s.files("review", start), ["docs/qrspi/12/review.md"]);
});

test("#51: without a usable start the older rule applies", () => {
  const sha = "a".repeat(40);
  // A retry whose record is missing, is for another phase or attempt, or carries no commit.
  assert.equal(phaseStart({ phase: "review", attempt: 2, head: sha, record: null }), "");
  assert.equal(phaseStart({ phase: "review", attempt: 2, head: sha, record: { phase: "design", attempt: 2, start: sha } }), "");
  assert.equal(phaseStart({ phase: "review", attempt: 3, head: sha, record: { phase: "review", attempt: 2, start: sha } }), "");
  assert.equal(phaseStart({ phase: "review", attempt: 2, head: sha, record: { phase: "review", attempt: 2, start: "main; rm -rf" } }), "");
  assert.equal(phaseStart({ phase: "review", attempt: 1, head: "" }), "");
  // Implement's rule has no window: its slices have their own start in progress.json.
  assert.equal(phaseStart({ phase: "implement", attempt: 1, head: sha }), "");
  // A start that isn't in the branch's history (it was rewritten) is ignored, not trusted.
  const s = story();
  s.commit("#12 step 1: add a", "src/a.ts");
  s.commit("fix the null check by hand", "src/a.ts");
  s.commit("qrspi(#12): review", "docs/qrspi/12/review.md");
  assert.deepEqual(s.files("review", sha), ["docs/qrspi/12/review.md", "src/a.ts"]);
});

test("#51: the protected-path rule still sees the whole branch", () => {
  const args = { phase: "review", issueNumber: 12, criteria: [], read: () => null, prOnlyChecks: [] };
  const errors = checkPhase({ ...args, changedFiles: ["docs/qrspi/12/review.md"], protectedFiles: [".github/workflows/ci.yml", "docs/qrspi/12/review.md"] }).errors;
  assert.ok(errors.includes("the factory must not change .github/: .github/workflows/ci.yml"));
  assert.ok(!errors.some((e) => /may only change/.test(e)));
});

test("#51: the workflow hands prepare's phase_start to the Stop hook, verify and advance", () => {
  const wf = readFileSync(new URL("../.github/workflows/factory.yml", import.meta.url), "utf8");
  assert.equal(wf.match(/^ {10}PHASE_START: \$\{\{ steps\.prep\.outputs\.phase_start \}\}$/gm)?.length, 3);
  const phase = readFileSync(new URL("./phase.mjs", import.meta.url), "utf8");
  assert.match(phase, /setOutput\("phase_start", phaseStart\(/);
  // The retry's dispatch records it, and verify reads it.
  assert.equal(phase.match(/start: process\.env\.PHASE_START \|\| ""/g)?.length, 2);
});

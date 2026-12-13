// node --test "scripts/**/*.test.mjs"
import "./test-env.mjs";
import assert from "node:assert/strict";
import { test } from "node:test";
import { checkPhase } from "./check-phase.mjs";
import { LABELS, parseBlockedBy, parseCriteria, slugify, issueFromBranch } from "./lib.mjs";
import { pickNext } from "./next-story.mjs";

const body = (blocked = "none") => `### User story

As the site owner, I want X.

### Acceptance criteria

- [auto] \`npm run build\` exits 0
- [human] The home page renders (screenshot)
- [auto] \`npm run check\` reports 0 errors

### Blocked by

${blocked}

### Files likely touched

package.json

### Out of scope

styling`;

const issue = (number, labels, blocked) => ({ number, title: `S-0${number}: x`, body: body(blocked), labels: labels.map((name) => ({ name })) });

test("parses criteria and blockers from an issue form body", () => {
  const c = parseCriteria(body());
  assert.deepEqual(c.map((x) => [x.id, x.kind]), [["AC-1", "auto"], ["AC-2", "human"], ["AC-3", "auto"]]);
  assert.deepEqual(parseBlockedBy(body("#3, #4")), [3, 4]);
  assert.deepEqual(parseBlockedBy(body("none")), []);
});

test("slugs and branch parsing", () => {
  assert.equal(slugify("S-01: Scaffold Vite with strict TypeScript"), "scaffold-vite-with-strict-typescript");
  assert.equal(issueFromBranch("story/12-scaffold-vite"), 12);
  assert.equal(issueFromBranch("main"), null);
});

test("picker: lowest unblocked ready story, and the serial lock", () => {
  const closed = new Set([1]);
  const isClosed = (n) => closed.has(n);
  const open = [issue(3, ["ready"], "#2"), issue(2, ["ready"], "#1"), issue(4, ["ready"], "none")];
  assert.equal(pickNext(open, isClosed).issue, 2);
  assert.equal(pickNext([issue(3, ["ready"], "#2"), issue(5, ["ready", "manual"], "none")], isClosed).issue, null);
  assert.equal(pickNext([...open, issue(9, ["in-progress", "phase:plan"], "none")], isClosed).issue, null);
});

const criteria = parseCriteria(body());
const run = (phase, files, changed = Object.keys(files)) =>
  checkPhase({ phase, issueNumber: 7, criteria, read: (p) => files[p] ?? null, changedFiles: changed });
const Q = "docs/qrspi/7/questions.md";
const R = "docs/qrspi/7/research.md";
const D = "docs/qrspi/7/design.md";
const S = "docs/qrspi/7/structure.md";
const P = "docs/qrspi/7/plan.md";
const questions = "# Q\n## Research questions\n- What is in package.json?\n## Questions for the reviewer\nNone\n";
const research = "## Findings\n- Vite is not installed (`package.json`)\n- ADR-001 says Vite\n## Constraints\n- ADR-003\n## Open points\nNone\n";
const design =
  "## Current state\nJekyll only.\n## Desired end state\nVite builds.\n## Patterns to follow\n- vite/tsconfigs/strict\n" +
  "## Design decisions\n- Use npm, not pnpm (ADR-001)\n## Risks\nNone\n";
const structure =
  "## Slices\n1. Bare Vite app builds\n   Checkpoint: `npm run build`\n2. Strict TS\n   Checkpoint: `npm run check`\n" +
  "## Files\n- package.json\n## Interfaces\nnone\n## Proving the criteria\n- AC-1: build\n- AC-3: check\n";
const plan =
  "# Plan\n### Slice 1: Bare app\n1. Scaffold (AC-1, AC-2)\n   Verify: `npm run build`\n" +
  "### Slice 2: Strict TS\n2. Turn on strict (AC-3)\n   Verify: `npm run check`\n" +
  "### Final\n3. Full gate (AC-3)\n   Verify: `npm run check && npm run lint --if-present && npm run build && npm run test --if-present`\n";
const I = "docs/qrspi/7/implementation.md";
const impl =
  "## What changed\n### Slice 1\nx\n### Slice 2\ny\n" +
  "## How to review\n- AC-1: `npm run build` exits 0\n- AC-2 (human): look at the home page screenshot\n- AC-3: `npm run check`, 0 errors\n" +
  "## Deviations\nNone\n";
const all = { [Q]: questions, [R]: research, [D]: design, [S]: structure, [P]: plan, [I]: impl };

test("questions: headings, research items, and questions for the reviewer", () => {
  assert.equal(run("questions", { [Q]: questions }).ok, true);
  assert.equal(run("questions", { [Q]: questions }).questionsForReviewer, "");
  const asks = run("questions", { [Q]: questions.replace("None", "- Which Node version?") });
  assert.equal(asks.ok, true);
  assert.match(asks.questionsForReviewer, /Node version/);
  assert.equal(run("questions", { [Q]: "## Research questions\n" }).ok, false);
  assert.equal(run("questions", { [Q]: questions.replace("- What is in package.json?", "") }).ok, false);
});

test("guardrails: no .github edits, early phases stay in their folder", () => {
  const r = run("questions", { [Q]: questions }, [Q, ".github/workflows/x.yml", "src/a.ts"]);
  assert.equal(r.ok, false);
  assert.equal(r.errors.length, 2);
  assert.equal(run("implement", all, [P, I, "src/a.ts"]).ok, true);
  const { [I]: _, ...noImpl } = all;
  assert.equal(run("implement", noImpl, [P, "src/a.ts"]).ok, false);
});

test("research: every finding needs a reference", () => {
  assert.equal(run("research", { [Q]: questions, [R]: research }).ok, true);
  assert.equal(run("research", { [Q]: questions, [R]: research.replace("ADR-001 says Vite", "Vite is good") }).ok, false);
});

test("design: required sections, decisions, and length", () => {
  const files = { [Q]: questions, [R]: research, [D]: design };
  assert.equal(run("design", files).ok, true);
  assert.equal(run("design", { ...files, [D]: design.replace("- Use npm, not pnpm (ADR-001)", "") }).ok, false);
  assert.equal(run("design", { ...files, [D]: design + "x\n".repeat(300) }).ok, false);
});

test("structure: checkpoints per slice, and every [auto] criterion proved", () => {
  const files = { [Q]: questions, [R]: research, [D]: design, [S]: structure };
  assert.equal(run("structure", files).ok, true);
  const missing = run("structure", { ...files, [S]: structure.replace("- AC-3: check\n", "") });
  assert.equal(missing.ok, false);
  assert.match(missing.errors[0], /AC-3/);
  assert.equal(run("structure", { ...files, [S]: structure.replace("   Checkpoint: `npm run check`\n", "") }).ok, false);
});

test("plan: Verify lines, every criterion referenced, full gate last", () => {
  assert.equal(run("plan", all).ok, true);
  assert.equal(run("plan", { ...all, [P]: plan.replace("(AC-1, AC-2)", "(AC-1)") }).ok, false);
  assert.equal(run("plan", { ...all, [P]: plan.replace("   Verify: `npm run build`\n", "") }).ok, false);
  assert.equal(run("plan", { ...all, [P]: plan.replace(/### Final[\s\S]*$/, "") }).ok, false);
});

test("plan: steps sit under slice headings that match structure.md", () => {
  const loose = run("plan", { ...all, [P]: plan.replace("### Slice 1: Bare app\n", "") });
  assert.equal(loose.ok, false);
  assert.match(loose.errors.join("\n"), /steps 1 are not under/);
  const extra = plan.replace("### Final", "### Slice 3: Extra\n4. More (AC-1)\n   Verify: `x`\n### Final");
  assert.match(run("plan", { ...all, [P]: extra }).errors.join("\n"), /must match structure\.md's slices \(1, 2\)/);
});

test("slices: reading plan.md and structure.md", async () => {
  const { planSlices, structureSliceNumbers, checkpointCommand } = await import("./lib.mjs");
  const { slices, loose } = planSlices(plan);
  // Final steps belong to the last slice, so its run also runs the full gate.
  assert.deepEqual(slices.map((s) => [s.n, s.name, s.steps.map((x) => x.n)]), [[1, "Bare app", [1]], [2, "Strict TS", [2, 3]]]);
  assert.deepEqual(loose, []);
  assert.match(slices[0].steps[0].text, /Verify: `npm run build`/);
  assert.deepEqual(structureSliceNumbers(structure), [1, 2]);
  assert.equal(checkpointCommand(structure, 2), "npm run check");
  assert.equal(checkpointCommand(structure, 3), null);
  const two = run("structure", { [Q]: questions, [R]: research, [D]: design, [S]: structure.replace("`npm run check`", "`a` then `b`") });
  assert.equal(two.ok, true); // first backticked command is the one that runs
  const bare = run("structure", { [Q]: questions, [R]: research, [D]: design, [S]: structure.replace("`npm run check`", "npm run check") });
  assert.match(bare.errors.join("\n"), /one command in backticks/);
});

test("slices: progress routing, retry, and hand-off after the last slice", async () => {
  const { startSlice, finishSlice, nextSlice } = await import("./lib.mjs");
  // First run: no progress yet, so slice 1 starts at the current commit.
  let { progress, slice, changed } = startSlice(null, { planHash: "p1", total: 3, head: "aaa", slice: "" });
  assert.deepEqual([slice, changed, progress.start, progress.current], [1, true, "aaa", 1]);
  // A retry of slice 1 keeps its start commit, so the earlier attempt's commits still count.
  ({ progress, slice, changed } = startSlice(progress, { planHash: "p1", total: 3, head: "bbb", slice: "1" }));
  assert.deepEqual([slice, changed, progress.start], [1, false, "aaa"]);
  progress = finishSlice(progress, 1);
  assert.equal(nextSlice(progress), 2);
  ({ progress, slice } = startSlice(progress, { planHash: "p1", total: 3, head: "ccc", slice: "" }));
  assert.deepEqual([slice, progress.start, progress.done], [2, "ccc", [1]]);
  progress = finishSlice(finishSlice(progress, 2), 3);
  // After the last slice nothing is next: advance runs the Implement finish instead.
  assert.equal(nextSlice(progress), null);
  // #50: with no slice named (a `/revise`), the rerun is the last slice as a fix round, not a crash.
  const again = startSlice(progress, { planHash: "p1", total: 3, head: "ddd", slice: "" });
  assert.deepEqual([again.slice, again.changed, again.progress.current, again.progress.start, again.progress.done], [3, true, 3, "ddd", [1, 2, 3]]);
  // A slice number outside the plan is still refused.
  assert.throws(() => startSlice(progress, { planHash: "p1", total: 3, head: "ddd", slice: "4" }), /no slice to run/);
  // A new plan (after a design revision) starts the count over.
  ({ progress, slice } = startSlice(progress, { planHash: "p2", total: 2, head: "eee", slice: "" }));
  assert.deepEqual([slice, progress.done, progress.slices], [1, [], 2]);
});

test("implement: per-slice checks", () => {
  const ok = { k: 2, total: 2, commits: ["#7 step 3: gate", "#7 step 2: strict"], changed: ["tsconfig.json"], checks: [{ name: "checkpoint", ok: true }] };
  const slice = (over) => checkPhase({ phase: "implement", issueNumber: 7, criteria, read: (p) => all[p] ?? null, changedFiles: [P, I], slice: { ...ok, ...over } });
  assert.equal(slice({}).ok, true);
  assert.match(slice({ commits: ["#7 step 2: strict"] }).errors.join("\n"), /no commit "#7 step 3/);
  assert.match(slice({ checks: [{ name: "checkpoint `npm run check`", ok: false, output: "1 error" }] }).errors.join("\n"), /slice 2 of 2: checkpoint `npm run check` failed:\n1 error/);
  assert.match(slice({ changed: ["docs/qrspi/7/progress.json"] }).errors.join("\n"), /written by the workflow/);
  const noEntry = checkPhase({ phase: "implement", issueNumber: 7, criteria, read: (p) => (p === I ? impl.replace("### Slice 2\ny\n", "") : all[p] ?? null), changedFiles: [P, I], slice: ok });
  assert.match(noEntry.errors.join("\n"), /no "### Slice 2" entry/);
  // A slice that finds the design wrong still sends the story back.
  const back = checkPhase({ phase: "implement", issueNumber: 7, criteria, read: (p) => ({ ...all, "docs/qrspi/7/needs-revision.md": "X is wrong" })[p] ?? null, changedFiles: [], slice: { ...ok, commits: [] } });
  assert.equal(back.ok, true);
  assert.equal(back.needsRevision, "X is wrong");
});

test("needs-revision sends later phases back, and must be cleared in design", () => {
  const files = { ...all, "docs/qrspi/7/needs-revision.md": "Vite 6 drops X" };
  for (const phase of ["structure", "plan", "implement"]) {
    const r = run(phase, files);
    assert.equal(r.ok, true);
    assert.equal(r.needsRevision, "Vite 6 drops X");
  }
  assert.equal(run("design", files).ok, false);
});

test("autopilot label and ci verdicts", async () => {
  const { isAutopilot, ciVerdict } = await import("./lib.mjs");
  assert.equal(isAutopilot({ labels: [{ name: "ready" }, { name: "autopilot" }] }), true);
  assert.equal(isAutopilot({ labels: [{ name: "ready" }] }), false);
  const run = (headSha, status, conclusion = null) => ({ headSha, status, conclusion });
  assert.equal(ciVerdict([], "a"), "pending");
  assert.equal(ciVerdict([run("a", "in_progress")], "a"), "pending");
  assert.equal(ciVerdict([run("a", "completed", "failure")], "a"), "failure");
  assert.equal(ciVerdict([run("a", "completed", "failure"), run("a", "completed", "success")], "a"), "success");
  // A green run on an older commit doesn't count.
  assert.equal(ciVerdict([run("old", "completed", "success")], "a"), "pending");
  // S-39: a draft's skipped run, or a cancelled one, is not a failure; the ready_for_review run decides.
  assert.equal(ciVerdict([run("a", "completed", "skipped")], "a"), "pending");
  assert.equal(ciVerdict([run("a", "completed", "cancelled")], "a"), "pending");
  assert.equal(ciVerdict([run("a", "completed", "skipped"), run("a", "completed", "success")], "a"), "success");
  assert.equal(ciVerdict([run("a", "completed", "skipped"), run("a", "completed", "failure")], "a"), "failure");
});

// ---- S-31: autopilot refuses to merge unmet acceptance criteria ----

test("unmet criteria: all proved allows the merge; NOT DONE or a missing AC blocks it", async () => {
  const { unmetCriteria } = await import("./check-phase.mjs");
  assert.deepEqual(unmetCriteria(impl, criteria), []);
  // Case-insensitive, and Deviations count too.
  const notDone = unmetCriteria(impl.replace("`npm run check`, 0 errors", "NOT DONE (sandbox)"), criteria);
  assert.deepEqual(notDone.map((u) => u.id), ["AC-3"]);
  assert.match(notDone[0].reason, /marked unfinished: "- AC-3: NOT DONE/);
  const inDeviations = unmetCriteria(impl.replace("## Deviations\nNone", "## Deviations\nStep 7 failed,\nso AC-1 is only partly met."), criteria);
  assert.deepEqual(inDeviations.map((u) => u.id), ["AC-1"]);
  const missing = unmetCriteria(impl.replace("- AC-3: `npm run check`, 0 errors\n", ""), criteria);
  assert.deepEqual(missing.map((u) => u.id), ["AC-3"]);
  assert.match(missing[0].reason, /not accounted for/);
  // A [human] AC must be mentioned, but "not proved yet" is its normal state.
  assert.deepEqual(unmetCriteria(impl.replace("look at the home page screenshot", "not proved before deploy"), criteria), []);
  assert.deepEqual(unmetCriteria(impl.replace("- AC-2 (human): look at the home page screenshot\n", ""), criteria).map((u) => u.id), ["AC-2"]);
  // AC-1 doesn't match AC-10.
  assert.deepEqual(unmetCriteria(impl.replace("- AC-1:", "- AC-10:"), criteria).map((u) => u.id), ["AC-1"]);
  assert.deepEqual(unmetCriteria(null, criteria).map((u) => u.id), ["AC-1", "AC-2", "AC-3"]);
});

test("unmet criteria: every phrase in the one list is caught", async () => {
  const { unmetCriteria, UNMET_PHRASES } = await import("./check-phase.mjs");
  const phrases = ["not done", "Not Met", "not yet proved", "not proven", "not implemented", "skipped", "partial", "partially", "partly", "unmet", "incomplete", "TODO"];
  for (const p of phrases) {
    assert.ok(UNMET_PHRASES.some((re) => re.test(p)), `"${p}" is in UNMET_PHRASES`);
    assert.deepEqual(unmetCriteria(impl.replace("`npm run build` exits 0", p), criteria).map((u) => u.id), ["AC-1"], p);
  }
  for (const fine of ["done", "proved by `x.test.ts`", "partition", "the skip link works"]) {
    assert.equal(UNMET_PHRASES.some((re) => re.test(fine)), false, `"${fine}" is not a hit`);
  }
  // Quoted test names and code spans are citations, not verdicts; the prose around them still counts.
  const cited = (text) => unmetCriteria(impl.replace("`npm run build` exits 0", text), criteria).map((u) => u.id);
  assert.deepEqual(cited('test "rejects a NOT DONE line" passes'), []);
  assert.deepEqual(cited("`skippedCount` is 0"), []);
  assert.deepEqual(cited('test "parses" passes, but the mdx half is not done'), ["AC-1"]);
});

test("implement: the last slice fails on unmet criteria, earlier slices don't", () => {
  const unfinished = impl.replace("`npm run check`, 0 errors", "skipped: no time");
  const read = (p) => (p === I ? unfinished : all[p] ?? null);
  const slice = (k) => ({ k, total: 2, commits: ["#7 step 1: a", "#7 step 2: b", "#7 step 3: c"], changed: [], checks: [] });
  const check = (s) => checkPhase({ phase: "implement", issueNumber: 7, criteria, read, changedFiles: [P, I], slice: s });
  assert.equal(check(slice(1)).ok, true);
  const last = check(slice(2));
  assert.equal(last.ok, false);
  assert.match(last.errors.join("\n"), /implementation\.md: AC-3 is marked unfinished/);
  assert.equal(check(null).ok, false); // a whole-phase check counts as the last slice
});

test("needs-revision present: sent back, not failed, even without the phase's own artifact", () => {
  const files = { ...all, "docs/qrspi/7/needs-revision.md": "Vite 6 drops X" };
  const { [I]: _i, ...noImpl } = files;
  const back = run("implement", noImpl);
  assert.equal(back.ok, true);
  assert.equal(back.needsRevision, "Vite 6 drops X");
  const { [S]: _s, [P]: _p, [I]: _i2, ...noStructure } = files;
  assert.equal(run("structure", noStructure).needsRevision, "Vite 6 drops X");
  // Earlier artifacts are still required.
  const { [D]: _d, ...noDesign } = noImpl;
  assert.equal(run("implement", noDesign).ok, false);
  // Without needs-revision.md, a missing implementation.md still fails.
  const { [I]: _i3, ...plain } = all;
  assert.equal(run("implement", plain).ok, false);
});

test("autopilot comments: unmet criteria, and [human] criteria not reviewed before going live", async () => {
  const { mergeComment, unmetComment } = await import("./lib.mjs");
  const merged = mergeComment({ prUrl: "https://x/pull/9", base: "main", criteria });
  assert.match(merged, /Autopilot merged https:\/\/x\/pull\/9 into `main`/);
  assert.match(merged, /Not reviewed before going live/);
  assert.match(merged, /- AC-2: The home page renders \(screenshot\)/);
  assert.doesNotMatch(merged, /AC-1/);
  assert.doesNotMatch(mergeComment({ prUrl: "u", base: "main", criteria: criteria.filter((c) => c.kind === "auto") }), /Not reviewed/);
  const blocked = unmetComment({ prUrl: "u", sha: "abcdef123", unmet: [{ id: "AC-3", reason: "is marked unfinished" }], issue: 7 });
  assert.match(blocked, /did not merge u.*\(abcdef1\).*`blocked`/s);
  assert.match(blocked, /- AC-3 is marked unfinished/);
});

test("gh retries only idempotent calls that failed with a transient error", async () => {
  const { isRetryable } = await import("./lib.mjs");
  const bad = "non-200 OK status code: 502 Bad Gateway";
  assert.equal(isRetryable(["issue", "edit", "67", "--add-label", "x"], bad), true);
  assert.equal(isRetryable(["pr", "list", "--head", "b"], "HTTP 503: Service Unavailable"), true);
  assert.equal(isRetryable(["api", "repos/{owner}/{repo}/contents/a?ref=b"], bad), true);
  assert.equal(isRetryable(["issue", "edit", "67"], "HTTP 422: Validation Failed"), false);
  for (const create of [["issue", "comment", "1", "--body", "x"], ["workflow", "run", "factory.yml"], ["pr", "merge", "1"], ["pr", "create"], ["api", "-X", "PATCH", "x"], ["api", "x", "-f", "a=b"]]) {
    assert.equal(isRetryable(create, bad), false, create.join(" "));
  }
});

// ---- S-39: the factory App's own events are ignored, except workflow_dispatch ----

test("isOwnEvent: the App's labels, merges and comments are ignored; its dispatches and people's events are not", async () => {
  const { isOwnEvent } = await import("./lib.mjs");
  const by = (login) => ({ sender: { login } });
  const bot = "test-factory[bot]";
  assert.equal(isOwnEvent("issues", by(bot), bot), true);
  assert.equal(isOwnEvent("pull_request", by(bot), bot), true);
  assert.equal(isOwnEvent("issue_comment", by(bot), bot), true);
  assert.equal(isOwnEvent("issues", by("Test-Factory[bot]"), bot), true);
  // Phase chaining is the App's workflow_dispatch, so it must still run.
  assert.equal(isOwnEvent("workflow_dispatch", by(bot), bot), false);
  assert.equal(isOwnEvent("issues", by("the-owner"), bot), false);
  assert.equal(isOwnEvent("pull_request", by("github-actions[bot]"), bot), false);
  assert.equal(isOwnEvent("issues", {}, bot), false);
});

test("route: an event made by the App starts nothing and makes no gh call", async () => {
  const { mkdtempSync, writeFileSync, readFileSync, existsSync, chmodSync } = await import("node:fs");
  const { join } = await import("node:path");
  const { tmpdir } = await import("node:os");
  const { execFileSync } = await import("node:child_process");
  const dir = mkdtempSync(join(tmpdir(), "route-"));
  const marker = join(dir, "gh-called");
  writeFileSync(join(dir, "gh"), `#!/bin/sh\ntouch "${marker}"\nexit 1\n`);
  chmodSync(join(dir, "gh"), 0o755);
  const eventPath = join(dir, "event.json");
  writeFileSync(eventPath, JSON.stringify({ label: { name: "ready" }, issue: { number: 5 }, sender: { login: "test-factory[bot]" } }));
  const output = join(dir, "out");
  writeFileSync(output, "");
  execFileSync(process.execPath, [new URL("./route.mjs", import.meta.url).pathname], {
    env: { PATH: dir, GITHUB_REPOSITORY_OWNER: "the-owner", GITHUB_EVENT_NAME: "issues", GITHUB_EVENT_PATH: eventPath, GITHUB_OUTPUT: output, FACTORY_BOT: "test-factory[bot]" },
    stdio: "pipe",
  });
  assert.equal(existsSync(marker), false);
  assert.match(readFileSync(output, "utf8"), /issue(<<|=)/);
  assert.doesNotMatch(readFileSync(output, "utf8"), /issue=\d/);
});

test("every label fits GitHub's limits (name 50 characters, description 100), or ensureLabels fails with HTTP 422", () => {
  for (const [name, [color, description]] of Object.entries(LABELS)) {
    assert.ok(name.length <= 50, `label "${name}" is ${name.length} characters; GitHub allows 50`);
    assert.ok(description.length <= 100, `label "${name}" description is ${description.length} characters; GitHub allows 100`);
    assert.match(color, /^[0-9a-f]{6}$/, `label "${name}" color must be six hex digits`);
  }
});

test("a fix round (Review or ci sent the story back) needs a fix commit, not every step of the slice again", async () => {
  const { startSlice, finishSlice } = await import("./lib.mjs");
  const { sliceEvidence } = await import("./evidence.mjs");
  const { checkSlice } = await import("./check-phase.mjs");
  const plan = "### Slice 1: a\n1. One\n   Verify: `true`\n### Slice 2: b\n2. Two\n   Verify: `true`\n3. Three\n   Verify: `true`\n";
  const docs = { plan, implement: "### Slice 1\n### Slice 2\n" };
  const structureMd = "## Slices\n1. a\n   Checkpoint: `true`\n2. b\n   Checkpoint: `true`\n";
  // Both slices are done; the fix round reruns the last one from the current head.
  let progress = finishSlice(finishSlice({ planHash: "p", slices: 2, done: [], current: null, start: null }, 1), 2);
  ({ progress } = startSlice(progress, { planHash: "p", total: 2, head: "c".repeat(40), slice: "2" }));
  const evidence = (subjects) =>
    sliceEvidence({
      n: 7,
      dir: "docs/qrspi/7",
      slice: "2",
      progress,
      structureMd,
      git: (args) => (args[0] === "log" ? subjects.map((s, i) => `${String(i).repeat(40)} ${s}`).join("\n") : ""),
      run: (name, command) => ({ name, command, ok: true, output: "" }),
    });
  const check = (slice) => {
    const errors = [];
    checkSlice({ slice, issueNumber: 7, dir: "docs/qrspi/7", docs, errors });
    return errors;
  };
  const fixed = evidence(["#7 step 3: fix the layout spec"]);
  assert.equal(fixed.redo, true);
  assert.deepEqual(check(fixed), []);
  // A fix round that committed no fix still fails.
  assert.match(check(evidence(["qrspi(#7): implement slice 2 of 2"])).join("\n"), /no fix commit "#7 step <k>: fix …"/);
  // A first run of the slice still needs every step.
  assert.match(check({ ...fixed, redo: false }).join("\n"), /no commit "#7 step 2: …" for plan step 2/);
});

test("#50: /revise after a failed fix round reruns the last slice as a fix round", async () => {
  const { startSlice, fixRoundBrief } = await import("./lib.mjs");
  const { sliceEvidence } = await import("./evidence.mjs");
  const { checkSlice } = await import("./check-phase.mjs");
  const plan = "### Slice 1: a\n1. One\n   Verify: `true`\n### Slice 2: b\n2. Two\n   Verify: `true`\n### Slice 3: c\n3. Three\n   Verify: `true`\n4. Four\n   Verify: `true`\n";
  const docs = { plan, implement: "### Slice 1\n### Slice 2\n### Slice 3\n" };
  const structureMd = "## Slices\n1. a\n   Checkpoint: `true`\n2. b\n   Checkpoint: `true`\n3. c\n   Checkpoint: `true`\n";
  const head = "c".repeat(40);
  // The state the issue reproduces: every slice done, nothing current, and `/revise` sends no slice.
  const { progress, slice, changed } = startSlice({ planHash: "h", slices: 3, done: [1, 2, 3], current: null, start: null }, { planHash: "h", total: 3, head, slice: "" });
  assert.deepEqual([slice, changed, progress.current, progress.start], [3, true, 3, head]);
  // prepare hands that slice number to verify (the workflow's SLICE), which reads it as a fix round.
  const evidence = (subjects) =>
    sliceEvidence({
      n: 7,
      dir: "docs/qrspi/7",
      slice: String(slice),
      progress,
      structureMd,
      git: (args) => (args[0] === "log" ? subjects.map((s, i) => `${String(i).repeat(40)} ${s}`).join("\n") : ""),
      run: (name, command) => ({ name, command, ok: true, output: "" }),
    });
  const check = (ev) => {
    const errors = [];
    checkSlice({ slice: ev, issueNumber: 7, dir: "docs/qrspi/7", docs, errors });
    return errors;
  };
  const fixed = evidence(["#7 step 4: fix the null check"]);
  assert.equal(fixed.redo, true);
  // One fix commit is enough: step 3 isn't asked for again.
  assert.deepEqual(check(fixed), []);
  assert.match(check(evidence(["qrspi(#7): implement slice 3 of 3"])).join("\n"), /no fix commit "#7 step <k>: fix …"/);
  // The prompt says so too: a `/revise` carries only the owner's notes, not Review's "don't redo them".
  assert.match(fixRoundBrief(7, slice), /Slice 3 was already done: this run is a fix round.*don't redo them.*"#7 step <k>: fix <summary>"/);
});

test("a retry keeps the notes the phase started with, and doesn't nest them on the next retry", async () => {
  const { retryNotes } = await import("./lib.mjs");
  assert.equal(retryNotes("- a check failed", ""), "The previous attempt failed these checks. Fix them:\n- a check failed");
  const second = retryNotes("- a check failed", "`ci` failed on the PR. Fix exactly what failed.\nFailed steps: ci / UI tests");
  assert.match(second, /^The previous attempt failed these checks\. Fix them:\n- a check failed\n\nThe notes this phase started with:\n`ci` failed on the PR\./);
  const third = retryNotes("- another check failed", second);
  assert.equal(third.match(/The notes this phase started with:/g).length, 1);
  assert.match(third, /- another check failed\n\nThe notes this phase started with:\n`ci` failed on the PR\. Fix exactly what failed\.\nFailed steps: ci \/ UI tests$/);
  assert.doesNotMatch(third, /- a check failed/);
  const src = (await import("node:fs")).readFileSync(new URL("./phase.mjs", import.meta.url), "utf8");
  assert.match(src, /notes: retryNotes\(list, process\.env\.FACTORY_NOTES\)/);
  const wf = (await import("node:fs")).readFileSync(new URL("../.github/workflows/factory.yml", import.meta.url), "utf8");
  assert.match(wf.slice(wf.indexOf("- name: Advance the story")), /FACTORY_NOTES: \$\{\{ needs\.route\.outputs\.notes \}\}/);
});

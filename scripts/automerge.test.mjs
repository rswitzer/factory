// node --test "scripts/**/*.test.mjs"  (the wait for ci on a story's PR: merge or hand over, and send a failure back)
import "./test-env.mjs";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { chmodSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { CI_MARKER, ciBackNotes, decideAfterCi, failedLogTail, isMissingWorkflow } from "./lib.mjs";
import { MARK, isWaiting, planReconcile } from "./reconcile.mjs";

test("decideAfterCi: success merges or hands over; one failure goes back, the next blocks; no verdict times out", () => {
  assert.equal(decideAfterCi({ verdict: "success", autopilot: true }), "merge");
  assert.equal(decideAfterCi({ verdict: "success", autopilot: false }), "ready");
  for (const autopilot of [true, false]) {
    assert.equal(decideAfterCi({ verdict: "failure", autopilot, priorFailures: 0 }), "back");
    assert.equal(decideAfterCi({ verdict: "failure", autopilot, priorFailures: 1 }), "blocked");
    assert.equal(decideAfterCi({ verdict: "pending", autopilot }), "timeout");
  }
});

test("failedLogTail: drops the job, step and timestamp prefix and colour codes, and keeps the end", () => {
  const log = [
    "ci\tUI tests\t2026-11-30T15:40:01.1234567Z Running 1225 tests using 2 workers",
    "ci\tUI tests\t2026-11-30T15:52:10.0000000Z   \u001b[31m1) [w390] explorer.spec.ts:40 sheet closes\u001b[39m",
    "ci\tUI tests\t2026-11-30T15:52:10.1000000Z ",
    "ci\tUI tests\t2026-11-30T15:52:11.0000000Z   1 failed",
  ].join("\n");
  assert.equal(failedLogTail(log), "Running 1225 tests using 2 workers\n  1) [w390] explorer.spec.ts:40 sheet closes\n  1 failed");
  assert.equal(failedLogTail(log, { lines: 1 }), "  1 failed");
  assert.ok(failedLogTail("x".repeat(9000)).length <= 4000);
  assert.equal(failedLogTail(""), "");
});

test("ciBackNotes: says what failed and to fix only that", () => {
  const notes = ciBackNotes({ failedSteps: ["ci / UI tests"], tail: "1 failed", runUrl: "https://x/runs/9" });
  assert.match(notes, /^`ci` failed on the PR \(https:\/\/x\/runs\/9\)\. Fix exactly what failed/);
  assert.match(notes, /Failed steps: ci \/ UI tests\nThe end of the failed log:\n1 failed$/);
  assert.match(ciBackNotes({}), /^`ci` failed on the PR\. /);
});

test("watchdog: a story waiting for ci (in-progress and in-review) is not at a gate, so a dead wait is a stall", () => {
  assert.equal(isWaiting(["in-progress", "in-review"]), false);
  assert.equal(isWaiting(["in-review"]), true);
  assert.equal(isWaiting(["in-progress", "in-review", "blocked"]), true);
  assert.equal(isWaiting(["in-progress", "awaiting-approval"]), true);
  assert.equal(isWaiting(["in-progress", "phase:plan"]), false);
});

// ---- End to end with a fake gh on PATH ----

function fakeGh(responses) {
  const dir = mkdtempSync(join(tmpdir(), "gh-"));
  const log = join(dir, "gh.log");
  // The wait re-reads the PR when it ends; it is still open unless a test says otherwise.
  writeFileSync(join(dir, "responses.json"), JSON.stringify({ ...responses, "pr view 30 --json state": responses["pr view 30 --json state"] || { state: "OPEN" } }));
  writeFileSync(
    join(dir, "gh"),
    `#!/usr/bin/env node
const fs = require("node:fs");
const args = process.argv.slice(2);
fs.appendFileSync(${JSON.stringify(log)}, JSON.stringify(args) + "\\n");
const responses = JSON.parse(fs.readFileSync(${JSON.stringify(join(dir, "responses.json"))}, "utf8"));
const key = Object.keys(responses).find((k) => args.join(" ").startsWith(k));
if (key) process.stdout.write(typeof responses[key] === "string" ? responses[key] : JSON.stringify(responses[key]));
`,
  );
  chmodSync(join(dir, "gh"), 0o755);
  return { dir, calls: () => readFileSync(log, "utf8").trim().split("\n").filter(Boolean).map((l) => JSON.parse(l)) };
}

const body = (target) =>
  "### Acceptance criteria\n\n- [auto] `npm run lint` exits 0\n- [human] Looks right\n\n### Blocked by\n\nnone\n\n" + (target ? `### Target branch\n\n${target}\n\n` : "");
const story = (n, labels, target) => ({ number: n, title: `S-0${n}: x`, body: body(target), labels: labels.map((name) => ({ name })), state: "OPEN" });
const pr = (base) => [{ number: 30, url: "https://x/pull/30", headRefOid: "f00d", baseRefName: base, isDraft: false }];
const ciRun = (conclusion) => [{ databaseId: 9, url: "https://x/runs/9", headSha: "f00d", status: "completed", conclusion }];
const impl = "## What changed\n### Slice 1\nx\n## How to review\n- AC-1: `npm run lint` exits 0\n- AC-2 (human): screenshots\n## Deviations\nNone\n";
const wait = (gh, n) => {
  execFileSync(process.execPath, [new URL("./automerge.mjs", import.meta.url).pathname, String(n)], {
    env: { PATH: `${gh.dir}:${process.env.PATH}`, DEFAULT_BRANCH: "main", GITHUB_REPOSITORY_OWNER: "the-owner", AUTOMERGE_WAIT_MINUTES: "0" },
    stdio: "pipe",
  });
  return gh.calls().map((a) => a.join(" "));
};

test("guided, ci passes: the story is handed to the reviewer, the lock is released, the next story starts, nothing merges", () => {
  const gh = fakeGh({ "issue view 21": story(21, ["in-progress", "in-review"]), "pr list --head": pr("main"), "run list": ciRun("success") });
  const calls = wait(gh, 21);
  assert.ok(calls.includes("issue edit 21 --remove-label in-progress"), calls.join("\n"));
  assert.ok(calls.some((c) => /^issue comment 21 --body \*\*`ci` passed\. Ready for review:\*\* https:\/\/x\/pull\/30/.test(c)), calls.join("\n"));
  assert.ok(calls.some((c) => c.startsWith("workflow run factory.yml") && c.includes("-f issue= -f phase= ")), "the picker was not started");
  assert.ok(!calls.some((c) => c.startsWith("pr merge")), "a guided story was merged");
});

for (const [mode, labels, target] of [["guided", ["in-progress", "in-review"], null], ["autopilot", ["in-progress", "in-review", "autopilot"], "feature/batch"]]) {
  test(`${mode}, ci fails: the PR goes back to draft and Implement reruns the last slice with the failure as notes`, () => {
    const gh = fakeGh({
      [`issue view 22 --json comments`]: { comments: [{ body: "Implement: slice 3 of 3 done" }] },
      "issue view 22": story(22, labels, target),
      "pr list --head": pr(target || "main"),
      "api -H Accept: application/vnd.github.raw repos/{owner}/{repo}/contents/docs/qrspi/22/progress.json": { slices: 3, done: [1, 2, 3] },
      "api -H Accept: application/vnd.github.raw": impl,
      "run list": ciRun("failure"),
      "run view 9 --json jobs": { jobs: [{ name: "ci", steps: [{ name: "Test", conclusion: "success" }, { name: "UI tests", conclusion: "failure" }] }] },
      "run view 9 --log-failed": "ci\tUI tests\t2026-11-30T15:52:11.0000000Z   1 failed\n",
    });
    const calls = wait(gh, 22);
    assert.ok(calls.includes("pr ready 30 --undo"), calls.join("\n"));
    assert.ok(calls.includes("pr edit 30 --title [WIP] S-022: x"), "the draft PR's title doesn't say it is in progress");
    assert.ok(calls.includes("issue edit 22 --remove-label in-review"), "in-review stayed, or the lock was dropped");
    const said = gh.calls().find((a) => a[0] === "issue" && a[1] === "comment");
    assert.ok(said[4].startsWith(CI_MARKER));
    assert.match(said[4], /\[`ci` failed\]\(https:\/\/x\/runs\/9\) on https:\/\/x\/pull\/30\*\*; Implement fixes it once:\n- ci \/ UI tests/);
    const run = calls.find((c) => c.startsWith("workflow run factory.yml"));
    assert.match(run, /-f issue=22 -f phase=implement -f attempt=1 -f notes=`ci` failed on the PR/);
    assert.match(run, /Failed steps: ci \/ UI tests\nThe end of the failed log:\n {2}1 failed -f slice=3 /);
    assert.ok(!calls.some((c) => c.startsWith("pr merge")));
  });
}

test("guided, ci fails a second time: blocked, assigned to the owner, the lock released and the queue moves on", () => {
  const gh = fakeGh({
    "issue view 23 --json comments": { comments: [{ body: `${CI_MARKER}**ci failed**` }] },
    "issue view 23": story(23, ["in-progress", "in-review"]),
    "pr list --head": pr("main"),
    "run list": ciRun("failure"),
  });
  const calls = wait(gh, 23);
  assert.ok(calls.includes("issue edit 23 --add-label blocked --remove-label in-progress"), calls.join("\n"));
  assert.ok(calls.includes("issue edit 23 --add-assignee the-owner"));
  assert.ok(calls.some((c) => /^issue comment 23 --body .*Action needed: @the-owner, \*\*`ci` failed again/.test(c)));
  assert.ok(!calls.includes("pr ready 30 --undo"));
  assert.ok(!calls.some((c) => c.includes("phase=implement")));
  assert.ok(calls.some((c) => c.startsWith("workflow run factory.yml") && c.includes("-f issue= ")));
});

test("guided, ci never finishes: the reviewer is told to check ci, and the lock is released", () => {
  const gh = fakeGh({ "issue view 24": story(24, ["in-progress", "in-review"]), "pr list --head": pr("main"), "run list": [] });
  const calls = wait(gh, 24);
  assert.ok(calls.includes("issue edit 24 --remove-label in-progress"), calls.join("\n"));
  assert.ok(calls.some((c) => /Ready for review:.*had not finished after 0 minutes/s.test(c)));
});

test("guided, the owner already merged the PR: nothing to wait for, nothing changed", () => {
  const gh = fakeGh({ "issue view 25": story(25, ["in-progress", "in-review"]), "pr list --head": [] });
  const calls = wait(gh, 25);
  assert.ok(!calls.some((c) => /^(issue edit|issue comment|workflow run|pr merge)/.test(c)), calls.join("\n"));
});

test("Review hands both kinds of story to the ci wait and keeps the lock; the router never merges a guided story", () => {
  const phase = readFileSync(new URL("./phase.mjs", import.meta.url), "utf8");
  assert.match(phase, /editLabels\(n, \{ add: \["in-review"\], remove: \[`phase:\$\{phase\}`\] \}\);/);
  assert.match(phase, /dispatch\(\{ issue: n, phase: "ci" \}\)/);
  assert.match(phase, /dispatch\(\{ issue: n, phase: "merge" \}\)/);
  const route = readFileSync(new URL("./route.mjs", import.meta.url), "utf8");
  assert.match(route, /i\.phase === "merge" && !isAutopilot\(/);
});

test("decideAfterCi: a project with no ci workflow is not a timeout", () => {
  assert.equal(decideAfterCi({ verdict: "none", autopilot: false }), "no-ci");
  assert.equal(decideAfterCi({ verdict: "none", autopilot: true }), "no-ci");
  assert.equal(isMissingWorkflow("could not find any workflows named ci.yml"), true);
  assert.equal(isMissingWorkflow("HTTP 502: Bad Gateway"), false);
});

// A gh that fails `run list` the way gh does when the workflow file doesn't exist.
function noCiGh(responses) {
  const gh = fakeGh(responses);
  const real = readFileSync(join(gh.dir, "gh"), "utf8");
  writeFileSync(join(gh.dir, "gh"), real.replace("const responses", 'if (args[0] === "run" && args[1] === "list") { fs.appendFileSync(' + JSON.stringify(join(gh.dir, "gh.log")) + ', ""); process.stderr.write("could not find any workflows named ci.yml\\n"); process.exit(1); }\nconst responses'));
  return gh;
}

test("guided, the project has no ci.yml: the reviewer gets the PR at once and the lock is released", () => {
  const gh = noCiGh({ "issue view 26": story(26, ["in-progress", "in-review"]), "pr list --head": pr("main") });
  const calls = wait(gh, 26);
  assert.ok(calls.includes("issue edit 26 --remove-label in-progress"), calls.join("\n"));
  assert.ok(calls.some((c) => /Ready for review:.*no `ci\.yml` workflow/s.test(c)), calls.join("\n"));
  assert.ok(calls.some((c) => c.startsWith("workflow run factory.yml") && c.includes("-f issue= ")), "the picker was not started");
});

test("autopilot, the project has no ci.yml: nothing merges and the story says why", () => {
  const gh = noCiGh({ "issue view 27": story(27, ["in-progress", "in-review", "autopilot"], "feature/batch"), "pr list --head": pr("feature/batch"), "api -H Accept: application/vnd.github.raw": impl });
  const calls = wait(gh, 27);
  assert.ok(!calls.some((c) => c.startsWith("pr merge")), "merged with no ci");
  assert.ok(calls.some((c) => /Autopilot did not merge.*no `ci\.yml` workflow/s.test(c)), calls.join("\n"));
});

test("the owner merged the PR during the wait: the finished story is left alone, even when ci failed", () => {
  const closed = { ...story(28, ["done"]), state: "CLOSED" };
  const gh = fakeGh({ "issue view 28": story(28, ["in-progress", "in-review"]), "pr list --head": pr("main"), "run list": ciRun("failure") });
  // The first read (before the wait) sees it open; every later one sees it closed.
  const script = readFileSync(join(gh.dir, "gh"), "utf8");
  writeFileSync(join(gh.dir, "gh"), script.replace("const key =", `if (args.join(" ").startsWith("issue view 28") && fs.readFileSync(${JSON.stringify(join(gh.dir, "gh.log"))}, "utf8").split("\\n").filter((l) => l.includes('"view","28"')).length > 1) { process.stdout.write(${JSON.stringify(JSON.stringify(closed))}); process.exit(0); }\nconst key =`));
  const calls = wait(gh, 28);
  assert.ok(!calls.some((c) => /^(issue edit|issue comment|workflow run|pr ready|pr merge)/.test(c)), calls.join("\n"));
});

test("the owner merged the PR during the wait, before the story closed: still nothing to do", () => {
  const gh = fakeGh({ "issue view 29": story(29, ["in-progress", "in-review"]), "pr list --head": pr("main"), "run list": ciRun("success"), "pr view 30 --json state": { state: "MERGED" } });
  const calls = wait(gh, 29);
  assert.ok(!calls.some((c) => /^(issue edit|issue comment|workflow run)/.test(c)), calls.join("\n"));
});

test("#52: the owner merged an autopilot story's PR during the wait: the job ends quietly, the router finishes the story", () => {
  const responses = { "issue view 33": story(33, ["in-progress", "in-review", "autopilot"], "feature/batch"), "pr list --head": pr("feature/batch"), "api -H Accept: application/vnd.github.raw": impl, "run list": ciRun("success") };
  const calls = wait(fakeGh({ ...responses, "pr view 30 --json state": { state: "MERGED" } }), 33);
  assert.ok(!calls.some((c) => /^(issue edit|issue comment|issue close|workflow run|pr merge)/.test(c)), calls.join("\n"));
  // A PR closed without merging leaves an open autopilot story with nothing to merge: still an error.
  assert.throws(() => wait(fakeGh({ ...responses, "pr view 30 --json state": { state: "CLOSED" } }), 33), /PR #30 was closed during the wait, but #33 is still open/);
});

test("rerun after the watchdog blocked a dead wait: blocked comes off", () => {
  const gh = fakeGh({ "issue view 32": story(32, ["in-progress", "in-review", "blocked"]), "pr list --head": pr("main"), "run list": ciRun("success") });
  const calls = wait(gh, 32);
  assert.ok(calls.includes("issue edit 32 --remove-label blocked"), calls.join("\n"));
  assert.ok(calls.includes("issue edit 32 --remove-label in-progress"));
});

test("watchdog: a dead ci wait is told to rerun the wait, not to /revise (the story has no phase label)", () => {
  const args = (labels) => ({ issues: [{ number: 7, body: "", labels: labels.map((name) => ({ name })) }], activeRuns: 0, lastRunEndedAt: 0, now: Date.now(), owner: "o", comments: () => [], isClosed: () => true });
  const guided = planReconcile(args(["in-progress", "in-review"])).find((a) => a.op === "comment").body;
  assert.match(guided, /phase `ci` to wait again/);
  assert.doesNotMatch(guided, /\/revise/);
  assert.ok(guided.includes(MARK("ci-stall")));
  assert.match(planReconcile(args(["in-progress", "in-review", "autopilot"])).find((a) => a.op === "comment").body, /phase `merge` to wait again/);
  assert.match(planReconcile(args(["in-progress", "phase:plan"])).find((a) => a.op === "comment").body, /\/revise/);
});

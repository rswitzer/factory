// node --test "scripts/**/*.test.mjs"  (the wait for ci on a story's PR: merge or hand over, and send a failure back)
import "./test-env.mjs";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { chmodSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { CI_MARKER, ciBackNotes, decideAfterCi, failedLogTail } from "./lib.mjs";
import { isWaiting } from "./reconcile.mjs";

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
  writeFileSync(join(dir, "responses.json"), JSON.stringify(responses));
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

// node --test "scripts/**/*.test.mjs"  (S-40, #89: autopilot merges into a feature branch)
import "./test-env.mjs";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { chmodSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { autopilotAddedRefusal, baseMismatchComment, ensureTargetBranch, mergeComment, parseCriteria, parseTargetBranch, retargetPr, storyBase, targetError } from "./lib.mjs";
import { pickNext } from "./next-story.mjs";

const body = (target = null, blocked = "none") =>
  "### User story\n\nAs the site owner, I want X.\n\n### Acceptance criteria\n\n- [auto] `npm run lint` exits 0\n- [human] Looks right\n\n" +
  `### Blocked by\n\n${blocked}\n\n` +
  (target === null ? "" : `### Target branch\n\n${target}\n\n`) +
  "### Files likely touched\n\nx\n";
const issue = (number, labels, target, blocked) => ({ number, title: `S-0${number}: x`, body: body(target, blocked), labels: labels.map((name) => ({ name })), state: "OPEN" });

test("parseTargetBranch: the form field or a 'Target branch:' line; main when absent", () => {
  assert.equal(parseTargetBranch(body("feature/ui-batch")), "feature/ui-batch");
  assert.equal(parseTargetBranch("Some text\nTarget branch: feature/x-2\nmore"), "feature/x-2");
  assert.equal(parseTargetBranch("Target branch: `feature/x`"), "feature/x");
  assert.equal(parseTargetBranch(body()), "main");
  assert.equal(parseTargetBranch(body("_No response_")), "main");
  assert.equal(parseTargetBranch(body("main")), "main");
});

test("targetError: only feature/<lowercase-dashes> is valid", () => {
  assert.equal(targetError("feature/ui-batch"), null);
  assert.equal(targetError("feature/a1"), null);
  assert.match(targetError("main"), /never merges into `main`/);
  for (const bad of ["feature/UI", "feature/ui batch", "feature/../main", "/feature/x", "feature/", "feature/-x", "fix/x", "feature/a/b"]) {
    assert.match(targetError(bad) || "", /isn't a valid target/, bad);
  }
});

test("storyBase: the feature branch for autopilot, main for everything else", () => {
  assert.equal(storyBase(issue(5, ["ready", "autopilot"], "feature/b")), "feature/b");
  assert.equal(storyBase(issue(5, ["ready"], "feature/b")), "main");
  assert.throws(() => storyBase(issue(5, ["autopilot"], null)), /never merges into `main`/);
});

test("picker: autopilot without a valid feature target is refused and skipped", () => {
  const isClosed = () => true;
  const open = [issue(3, ["ready", "autopilot"], null), issue(4, ["ready", "autopilot"], "feature/Bad"), issue(5, ["ready", "autopilot"], "feature/ok"), issue(6, ["ready"], null)];
  const r = pickNext(open, isClosed);
  assert.equal(r.issue, 5);
  assert.deepEqual(r.refused.map((x) => x.number), [3, 4]);
  // A plain story needs no target.
  assert.equal(pickNext([issue(6, ["ready"], null)], isClosed).issue, 6);
  const none = pickNext([issue(3, ["ready", "autopilot"], "main")], isClosed);
  assert.equal(none.issue, null);
  assert.equal(none.reason, "every ready story was refused");
});

test("picker: a story merged into a feature branch (closed, done) unblocks the next one", () => {
  const closed = new Set();
  const open = [issue(8, ["ready", "autopilot"], "feature/x", "#7")];
  assert.equal(pickNext(open, (n) => closed.has(n)).issue, null);
  closed.add(7); // completeStory closed #7 after the autopilot merge into feature/x
  assert.equal(pickNext(open, (n) => closed.has(n)).issue, 8);
});

test("ensureTargetBranch: creates a missing branch from main's head once; an existing one is left alone", () => {
  const calls = [];
  const missing = (args) => {
    calls.push(args.join(" "));
    if (args[0].endsWith("/heads/feature/new") && args.length === 2) throw Object.assign(new Error("HTTP 404"), { stderr: "Not Found (HTTP 404)" });
    if (args.includes(".object.sha")) return "abc123\n";
    return "";
  };
  assert.equal(ensureTargetBranch("feature/new", missing), "created");
  const creates = calls.filter((c) => c.startsWith("-X POST"));
  assert.deepEqual(creates, ["-X POST repos/{owner}/{repo}/git/refs -f ref=refs/heads/feature/new -f sha=abc123"]);

  calls.length = 0;
  assert.equal(ensureTargetBranch("feature/new", (args) => (calls.push(args.join(" ")), "")), "exists");
  assert.equal(calls.filter((c) => c.startsWith("-X POST")).length, 0);
  // Other errors aren't taken for "missing".
  assert.throws(() => ensureTargetBranch("feature/new", () => { throw new Error("HTTP 500"); }), /500/);
  assert.equal(ensureTargetBranch("main", () => assert.fail("no call for main")), "exists");
});

test("mergeComment: a feature-branch merge says nothing is live yet", () => {
  const criteria = parseCriteria(body("feature/x"));
  const text = mergeComment({ prUrl: "u", base: "feature/x", criteria });
  assert.match(text, /merged u into `feature\/x`\.\*\* Nothing is live yet: it deploys when you merge `feature\/x` into `main`/);
  assert.doesNotMatch(text, /started the deploy/);
  assert.match(text, /check them before merging `feature\/x`/);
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

// Started by a picker dispatch (e.g. after a merge): on `ready` the story linter (S-45) catches it first.
test("route: an autopilot story targeting main is labeled blocked with a comment naming the problem (stubbed gh)", () => {
  const gh = fakeGh({ "label list": [], "issue list": [issue(12, ["ready", "autopilot"], null)] });
  const event = join(gh.dir, "event.json");
  writeFileSync(event, JSON.stringify({ inputs: {}, sender: { login: "the-owner" } }));
  writeFileSync(join(gh.dir, "out"), "");
  execFileSync(process.execPath, [new URL("./route.mjs", import.meta.url).pathname], {
    env: { PATH: `${gh.dir}:${process.env.PATH}`, GITHUB_REPOSITORY_OWNER: "the-owner", FACTORY_BOT: "test-factory[bot]", GITHUB_EVENT_NAME: "workflow_dispatch", GITHUB_EVENT_PATH: event, GITHUB_OUTPUT: join(gh.dir, "out") },
    stdio: "pipe",
  });
  const calls = gh.calls();
  assert.ok(calls.some((a) => a.join(" ") === "issue edit 12 --add-label blocked"), JSON.stringify(calls));
  const c = calls.find((a) => a[0] === "issue" && a[1] === "comment" && a[2] === "12");
  assert.match(c?.[4] || "", /Autopilot refused:.*never merges into `main`.*Target branch: feature\/<name>/s);
  assert.doesNotMatch(readFileSync(join(gh.dir, "out"), "utf8"), /issue=12/);
});

test("automerge: merges into the feature branch and starts no deploy (stubbed gh)", () => {
  const story = issue(14, ["in-review", "autopilot"], "feature/batch");
  const impl = "## What changed\n### Slice 1\nx\n## How to review\n- AC-1: `npm run lint` exits 0\n- AC-2 (human): screenshots\n## Deviations\nNone\n";
  const gh = fakeGh({
    "issue view 14": story,
    "pr list --head": [{ number: 30, url: "https://x/pull/30", headRefOid: "f00d", baseRefName: "feature/batch", isDraft: false }],
    "pr view 30 --json state": { state: "OPEN" },
    "api -H Accept: application/vnd.github.raw": impl,
    "run list": [{ headSha: "f00d", status: "completed", conclusion: "success" }],
  });
  execFileSync(process.execPath, [new URL("./automerge.mjs", import.meta.url).pathname, "14"], {
    env: { PATH: `${gh.dir}:${process.env.PATH}`, DEFAULT_BRANCH: "main" },
    stdio: "pipe",
  });
  const calls = gh.calls().map((a) => a.join(" "));
  assert.ok(calls.some((c) => c.startsWith("pr merge 30 --merge --match-head-commit f00d")), calls.join("\n"));
  assert.ok(!calls.some((c) => /deploy\.yml/.test(c)), "deploy.yml was dispatched");
  assert.ok(calls.some((c) => c.startsWith("issue close 14")), "story not closed");
  assert.ok(calls.some((c) => c.startsWith("issue edit 14 --add-label done")), "story not labeled done");
  const merged = gh.calls().find((a) => a[0] === "issue" && a[1] === "comment" && /Autopilot merged/.test(a[4] || ""));
  assert.match(merged[4], /Nothing is live yet/);
});

// #53: this used to assert that the job threw. It now stops the story with a comment instead; it still never merges.
test("automerge: refuses a PR whose base isn't the story's feature branch, and says so on the story", () => {
  const gh = fakeGh({
    "issue view 15": issue(15, ["in-progress", "in-review", "autopilot"], "feature/batch"),
    "pr list --head": [{ number: 31, url: "https://x/pull/31", headRefOid: "beef", baseRefName: "main", isDraft: false }],
  });
  execFileSync(process.execPath, [new URL("./automerge.mjs", import.meta.url).pathname, "15"], { env: { PATH: `${gh.dir}:${process.env.PATH}`, GITHUB_REPOSITORY_OWNER: "the-owner" }, stdio: "pipe" });
  const calls = gh.calls().map((a) => a.join(" "));
  assert.ok(!calls.some((c) => c.startsWith("pr merge")), calls.join("\n"));
  assert.ok(calls.includes("issue edit 15 --add-label blocked --remove-label in-progress"), calls.join("\n"));
  assert.ok(calls.includes("issue edit 15 --add-assignee the-owner"), calls.join("\n"));
  const said = calls.find((c) => c.startsWith("issue comment 15 --body "));
  assert.match(said || "", /Action needed: @the-owner, \*\*https:\/\/x\/pull\/31 targets `main`, but this story's base is `feature\/batch`\*\*, so the factory did not merge it/);
  assert.match(said, /gh pr edit 31 --base feature\/batch.*phase `merge`/);
  // An autopilot story keeps the queue: the picker isn't started and ci is never polled.
  assert.ok(!calls.some((c) => c.startsWith("workflow run") || c.startsWith("run list")), calls.join("\n"));
});

test("#53 automerge: a guided story whose PR is on another base is blocked too, and the queue moves on", () => {
  const gh = fakeGh({
    "issue view 16": issue(16, ["in-progress", "in-review"], "feature/batch"),
    "pr list --head": [{ number: 32, url: "https://x/pull/32", headRefOid: "beef", baseRefName: "feature/batch", isDraft: false }],
  });
  execFileSync(process.execPath, [new URL("./automerge.mjs", import.meta.url).pathname, "16"], { env: { PATH: `${gh.dir}:${process.env.PATH}`, GITHUB_REPOSITORY_OWNER: "the-owner", DEFAULT_BRANCH: "main" }, stdio: "pipe" });
  const calls = gh.calls().map((a) => a.join(" "));
  assert.ok(calls.includes("issue edit 16 --add-label blocked --remove-label in-progress"), calls.join("\n"));
  assert.match(calls.find((c) => c.startsWith("issue comment 16 --body ")) || "", /targets `feature\/batch`, but this story's base is `main`\*\*, so the factory did not go on.*phase `ci`/);
  assert.ok(calls.some((c) => c.startsWith("workflow run factory.yml") && c.includes("-f issue= -f phase= ")), "the picker was not started");
});

test("#53: baseMismatchComment names both branches and the way out", () => {
  const text = baseMismatchComment({ pr: { number: 31, url: "u", baseRefName: "main" }, base: "feature/x", auto: true, n: 15, owner: "o" });
  assert.match(text, /^Action needed: @o, \*\*u targets `main`, but this story's base is `feature\/x`\*\*/);
  assert.match(text, /Or remove `autopilot` and merge the PR into `main` yourself\.$/);
});

// ---- #53: autopilot added to a story that already has a PR ----

test("#53: prepare moves an autopilot story's PR onto the story's base", () => {
  const calls = [];
  const exec = (args) => calls.push(args.join(" "));
  // Opened against main while the story was guided; the label came later.
  assert.equal(retargetPr({ pr: { number: 31, baseRefName: "main" }, base: "feature/batch", autopilot: true }, exec), "main");
  assert.deepEqual(calls, ["pr edit 31 --base feature/batch"]);
  // Already there, no PR yet, or a canary's stand-in PR: nothing to do.
  calls.length = 0;
  assert.equal(retargetPr({ pr: { number: 31, baseRefName: "feature/batch" }, base: "feature/batch", autopilot: true }, exec), null);
  assert.equal(retargetPr({ pr: null, base: "feature/batch", autopilot: true }, exec), null);
  assert.equal(retargetPr({ pr: { number: null, url: "(canary: no PR)" }, base: "feature/batch", autopilot: true }, exec), null);
  // A guided story's PR is never moved (out of scope: it would carry the batch into main).
  assert.equal(retargetPr({ pr: { number: 31, baseRefName: "feature/batch" }, base: "main", autopilot: false }, exec), null);
  assert.deepEqual(calls, []);
});

test("#53: prepare reads the PR's base and moves it once the feature branch exists, before the sync", () => {
  const src = readFileSync(new URL("./phase.mjs", import.meta.url), "utf8");
  assert.match(src, /"--json", "number,url,labels,baseRefName"/);
  const prepare = src.slice(src.indexOf("function prepare()"), src.indexOf("const IMAGES_DIR"));
  const at = (text) => {
    const i = prepare.indexOf(text);
    assert.ok(i > 0, `prepare has no ${text}`);
    return i;
  };
  assert.ok(at("ensureTargetBranch(base)") < at("retargetPr({ pr: open, base, autopilot: isAutopilot(issue) })"));
  assert.ok(at("retargetPr({ pr: open") < at("syncWithBase()"));
});

test("#53: autopilot added to a story in QRSPI with no valid target is refused with the picker's reason", () => {
  const inPhase = (labels, target) => issue(12, labels, target);
  for (const [target, reason] of [[null, /never merges into `main`/], ["main", /never merges into `main`/], ["feature/Bad Name", /isn't a valid target/]]) {
    const text = autopilotAddedRefusal(inPhase(["autopilot", "in-progress", "phase:plan"], target));
    assert.match(text, /^\*\*Autopilot refused:\*\* /);
    assert.match(text, reason);
    assert.ok(text.includes(targetError(target ?? "main")), "the reason is targetError's");
  }
  // What restarts the story depends on where it stopped.
  assert.match(autopilotAddedRefusal(inPhase(["autopilot", "in-progress", "phase:plan"], null)), /Then comment `\/revise continue`\./);
  assert.match(autopilotAddedRefusal(inPhase(["autopilot", "in-progress", "phase:design", "awaiting-approval"], null)), /Then remove `blocked`, then remove `autopilot` and add it again\./);
  assert.match(autopilotAddedRefusal(inPhase(["autopilot", "in-progress", "in-review"], null)), /Then run the factory workflow with issue `12` and phase `merge`\./);
  assert.match(autopilotAddedRefusal(inPhase(["autopilot", "in-progress"], null)), /Then remove `blocked`, then remove `autopilot` and add it again\./); // picked, no phase yet
  // A valid target is fine, and a story that hasn't started is the picker's to refuse.
  assert.equal(autopilotAddedRefusal(inPhase(["autopilot", "in-progress", "phase:plan"], "feature/ok")), null);
  assert.equal(autopilotAddedRefusal(inPhase(["autopilot", "ready"], null)), null);
  assert.equal(autopilotAddedRefusal(inPhase(["autopilot"], null)), null);
});

/** Run route.mjs for an `autopilot` label added to story 12. Returns the gh calls and the outputs. */
function labelAutopilot(story) {
  const gh = fakeGh({ "label list": [], "issue view 12": story, "issue list": [] });
  const event = join(gh.dir, "event.json");
  writeFileSync(event, JSON.stringify({ action: "labeled", label: { name: "autopilot" }, issue: story, sender: { login: "the-owner" }, repository: { owner: { login: "the-owner" }, default_branch: "main" } }));
  writeFileSync(join(gh.dir, "out"), "");
  execFileSync(process.execPath, [new URL("./route.mjs", import.meta.url).pathname], {
    env: { PATH: `${gh.dir}:${process.env.PATH}`, GITHUB_REPOSITORY: "o/r", GITHUB_REPOSITORY_OWNER: "the-owner", FACTORY_BOT: "test-factory[bot]", GITHUB_EVENT_NAME: "issues", GITHUB_EVENT_PATH: event, GITHUB_OUTPUT: join(gh.dir, "out") },
    stdio: "pipe",
  });
  return { calls: gh.calls().map((a) => a.join(" ")), out: readFileSync(join(gh.dir, "out"), "utf8") };
}

for (const [where, labels] of [["mid-phase", ["autopilot", "in-progress", "phase:plan"]], ["at the design gate", ["autopilot", "in-progress", "phase:design", "awaiting-approval"]], ["in review", ["autopilot", "in-progress", "in-review"]]]) {
  test(`#53 route: autopilot added ${where} with no target is blocked with a comment, and no phase starts`, () => {
    const { calls, out } = labelAutopilot(issue(12, labels, null));
    const edits = calls.filter((c) => c.startsWith("issue edit 12"));
    assert.deepEqual(edits, ["issue edit 12 --add-label blocked"], calls.join("\n")); // nothing else comes off
    assert.match(calls.find((c) => c.startsWith("issue comment 12 --body ")) || "", /\*\*Autopilot refused:\*\* autopilot never merges into `main`: add `Target branch: feature\/<name>` to the issue\./);
    assert.match(out, /^issue=$/m);
    assert.match(out, /^phase=$/m);
    assert.ok(!calls.some((c) => c.startsWith("issue list")), "the picker ran");
  });
}

test("#53 route: autopilot added at the questions gate with a valid target still takes the defaults", () => {
  const { calls, out } = labelAutopilot(issue(12, ["autopilot", "in-progress", "phase:questions", "needs-clarification"], "feature/ok"));
  assert.ok(!calls.includes("issue edit 12 --add-label blocked"), calls.join("\n"));
  assert.ok(calls.includes("issue edit 12 --remove-label needs-clarification"), calls.join("\n"));
  assert.match(out, /^issue=12$/m);
  assert.match(out, /^phase=research$/m);
});

// node --test "scripts/**/*.test.mjs"  (S-40, #89: autopilot merges into a feature branch)
import "./test-env.mjs";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { chmodSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { ensureTargetBranch, mergeComment, parseCriteria, parseTargetBranch, storyBase, targetError } from "./lib.mjs";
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

test("automerge: refuses a PR whose base isn't the story's feature branch", () => {
  const gh = fakeGh({
    "issue view 15": issue(15, ["in-review", "autopilot"], "feature/batch"),
    "pr list --head": [{ number: 31, url: "u", headRefOid: "beef", baseRefName: "main", isDraft: false }],
  });
  assert.throws(() =>
    execFileSync(process.execPath, [new URL("./automerge.mjs", import.meta.url).pathname, "15"], { env: { PATH: `${gh.dir}:${process.env.PATH}` }, stdio: "pipe" }),
  );
  assert.ok(!gh.calls().some((a) => a[0] === "pr" && a[1] === "merge"));
});

test("workflows: nothing in the factory dispatches deploy.yml; the story template has Target branch", () => {
  // The project tests that its own ci runs on PRs into every branch (draft and ready groups apart).
  const factory = readFileSync(new URL("../.github/workflows/factory.yml", import.meta.url), "utf8");
  assert.doesNotMatch(factory, /workflow run deploy\.yml|deploy\.yml.*dispatch/);
  for (const f of ["automerge.mjs", "phase.mjs", "route.mjs", "lib.mjs"]) {
    const src = readFileSync(new URL(`./${f}`, import.meta.url), "utf8");
    assert.doesNotMatch(src, /"workflow", "run", "deploy\.yml"/, f);
  }
  const template = readFileSync(new URL("../templates/ISSUE_TEMPLATE/story.yml", import.meta.url), "utf8");
  assert.match(template, /id: target_branch[\s\S]*?label: Target branch[\s\S]*?value: main[\s\S]*?required: false/);
});

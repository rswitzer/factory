// node --test "scripts/**/*.test.mjs"  (#52: a story PR merged by hand into a branch that isn't the default one)
import "./test-env.mjs";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { chmodSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { featureMergeAction, finishHandMerge } from "./lib.mjs";

const event = JSON.parse(readFileSync(new URL("./fixtures/route/pr-merged-into-feature.json", import.meta.url), "utf8"));
const body = (target) => "### Acceptance criteria\n\n- [auto] `npm run lint` exits 0\n\n### Blocked by\n\nnone\n\n" + (target ? `### Target branch\n\n${target}\n\n` : "");
const story = (labels, target = "feature/batch", state = "OPEN") => ({ number: 14, title: "S-014: x", body: body(target), labels: labels.map((name) => ({ name })), state });

test("#52: an autopilot story PR merged by hand into its target branch completes the story", () => {
  // The states the factory's own "or merge it yourself" comments leave a story in.
  assert.equal(featureMergeAction(event, story(["autopilot", "in-review"])).action, "complete"); // ci timed out or there is no ci.yml
  assert.equal(featureMergeAction(event, story(["autopilot", "in-review", "blocked"])).action, "complete"); // unmet criteria, or ci failed twice
  assert.equal(featureMergeAction(event, story(["autopilot", "in-review", "in-progress"])).action, "complete"); // merged during the wait
});

test("#52: a story that is not on autopilot, or targets another branch, stays open (S-46)", () => {
  const guided = featureMergeAction(event, story(["in-review"]));
  assert.deepEqual([guided.action, guided.why], ["open", "the story is not on autopilot"]);
  const elsewhere = featureMergeAction(event, story(["autopilot", "in-review"], "feature/other"));
  assert.deepEqual([elsewhere.action, elsewhere.why], ["open", "the story's target branch is feature/other"]);
  // An autopilot story with no target at all (it reads as main).
  assert.equal(featureMergeAction(event, story(["autopilot", "in-review"], null)).action, "open");
  assert.equal(featureMergeAction(event, story(["autopilot", "in-review"], "feature/batch", "CLOSED")).action, "open");
  assert.equal(featureMergeAction(event, null).action, "open");
});

test("#52: merged before in-review, the story is not completed", () => {
  assert.equal(featureMergeAction(event, story(["autopilot", "in-progress", "phase:implement"])).action, "early");
});

test("#52: finishing a hand merge closes the story, writes the usage summary, syncs the batch PR and runs the picker", () => {
  const calls = [];
  const deps = {
    complete: (n, pr) => calls.push(["complete", n, pr]),
    summary: (n) => calls.push(["summary", n]),
    syncBatch: (branch) => (calls.push(["syncBatch", branch]), "created"),
    pick: (why) => calls.push(["pick", why]),
    log: () => {},
  };
  finishHandMerge({ n: 14, prNumber: 30, base: "feature/batch" }, deps);
  assert.deepEqual(calls, [
    ["complete", 14, 30],
    ["summary", 14],
    ["syncBatch", "feature/batch"],
    ["pick", "autopilot story #14's PR #30 was merged by hand into feature/batch"],
  ]);
  // A summary or a batch PR that can't be written doesn't hold the queue.
  calls.length = 0;
  const boom = () => {
    throw new Error("502");
  };
  finishHandMerge({ n: 14, prNumber: 30, base: "feature/batch" }, { ...deps, summary: boom, syncBatch: boom });
  assert.deepEqual(calls.map((c) => c[0]), ["complete", "pick"]);
});

// ---- End to end: route.mjs on the fixture event, with a fake gh on PATH ----

function fakeGh(responses) {
  const dir = mkdtempSync(join(tmpdir(), "gh-"));
  const log = join(dir, "gh.log");
  writeFileSync(log, "");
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
  return { dir, calls: () => readFileSync(log, "utf8").trim().split("\n").filter(Boolean).map((l) => JSON.parse(l).join(" ")) };
}

function route(issue) {
  const gh = fakeGh({ "issue view 14": issue, "issue list": [], "pr list": [] });
  const eventPath = join(gh.dir, "event.json");
  writeFileSync(eventPath, JSON.stringify(event));
  writeFileSync(join(gh.dir, "out"), "");
  const stdout = execFileSync(process.execPath, [new URL("./route.mjs", import.meta.url).pathname], {
    env: { PATH: `${gh.dir}:${process.env.PATH}`, GITHUB_REPOSITORY_OWNER: "the-owner", FACTORY_BOT: "test-factory[bot]", GITHUB_EVENT_NAME: "pull_request", GITHUB_EVENT_PATH: eventPath, GITHUB_OUTPUT: join(gh.dir, "out"), DEFAULT_BRANCH: "main" },
    encoding: "utf8",
    stdio: "pipe",
  });
  return { calls: gh.calls(), stdout, out: readFileSync(join(gh.dir, "out"), "utf8") };
}

test("#52 route: the owner's merge into the feature branch closes the story, opens the batch PR and runs the picker", () => {
  const { calls, stdout } = route(story(["autopilot", "in-review", "blocked"]));
  const edit = calls.find((c) => c.startsWith("issue edit 14 "));
  assert.equal(edit, "issue edit 14 --add-label done --remove-label in-review --remove-label blocked", calls.join("\n"));
  assert.ok(calls.includes("issue close 14 --comment Merged in #30."), calls.join("\n"));
  // The usage summary: finishLog looks for the story's log comment.
  assert.ok(calls.some((c) => c.startsWith("api repos/{owner}/{repo}/issues/14/comments")), calls.join("\n"));
  // The batch PR for the branch: no story still targets it, so the draft is opened.
  assert.ok(calls.some((c) => c.startsWith("pr create --draft --base main --head feature/batch --title Batch: feature/batch")), calls.join("\n"));
  // The picker ran (it lists the open stories), after the story was closed.
  const picker = calls.findIndex((c) => c.startsWith("issue list --state open --limit 200"));
  assert.ok(picker > calls.indexOf("issue close 14 --comment Merged in #30."), calls.join("\n"));
  assert.match(stdout, /route: autopilot story #14's PR #30 was merged by hand into feature\/batch; picker:/);
});

for (const [name, issue, why] of [
  ["a story that is not on autopilot", story(["in-review"]), "the story is not on autopilot"],
  ["an autopilot story with another target", story(["autopilot", "in-review"], "feature/other"), "the story's target branch is feature/other"],
]) {
  test(`#52 route: ${name} is left open`, () => {
    const { calls, stdout } = route(issue);
    assert.ok(!calls.some((c) => /^(issue edit 14|issue close|issue comment|pr create|issue list)/.test(c)), calls.join("\n"));
    assert.match(stdout, new RegExp(`PR #30 merged into feature/batch, not main; #14 stays open \\(${why}\\)`));
  });
}

test("#52 route: merged before in-review, the story stays open and says why", () => {
  const { calls } = route(story(["autopilot", "in-progress", "phase:implement"]));
  assert.ok(calls.some((c) => c.startsWith("issue comment 14 --body PR #30 was merged before this story reached `in-review`")), calls.join("\n"));
  assert.ok(!calls.some((c) => /^(issue edit 14|issue close|pr create)/.test(c)), calls.join("\n"));
});

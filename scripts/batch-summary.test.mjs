// node --test "scripts/**/*.test.mjs"  (S-48, #97: feature-branch review summary and draft PR)
import "./test-env.mjs";
import assert from "node:assert/strict";
import { test } from "node:test";
import { batchStillRunning, batchSummary, batchTitle, collectBatch, syncBatchPr } from "./batch-summary.mjs";
import { parseCriteria } from "./lib.mjs";
import { MARKER as SHOTS } from "./screenshot-pr.mjs";

const issueBody = (target, human = ["The tags page looks right next to the mockup"]) =>
  "### Acceptance criteria\n\n- [auto] `npm run lint` exits 0\n" + human.map((h) => `- [human] ${h}\n`).join("") + `\n### Blocked by\n\nnone\n\n### Target branch\n\n${target}\n`;

/** A fake gh: JSON answers by command prefix, plus a log of every call. */
function fakeGh(state) {
  const calls = [];
  const run = (args) => {
    calls.push(args.join(" "));
    const a = args.join(" ");
    if (a.startsWith("issue list")) return state.open;
    if (a.startsWith(`pr list --base ${state.branch} --state merged`)) return state.merged;
    if (a.startsWith(`pr list --head ${state.branch}`)) return state.batchPr ? [state.batchPr] : [];
    if (a.startsWith("issue view")) return { body: state.bodies[Number(args[2])] || "" };
    if (a.startsWith("api repos/{owner}/{repo}/issues/")) return state.comments[Number(a.match(/issues\/(\d+)\//)[1])] || [];
    return null;
  };
  const exec = (args) => {
    calls.push(args.join(" "));
    if (args[0] === "pr" && args[1] === "create") state.batchPr = { number: 99 };
    return "";
  };
  return { run, exec, calls };
}

const fixture = () => ({
  branch: "feature/tags",
  open: [],
  merged: [
    { number: 31, title: "S-71: Tag counts", url: "https://x/pull/31", headRefName: "story/71-tag-counts", mergedAt: "2026-11-28T02:00:00Z" },
    { number: 30, title: "[WIP] S-70: Tag grid", url: "https://x/pull/30", headRefName: "story/70-tag-grid", mergedAt: "2026-11-28T01:00:00Z" },
    { number: 29, title: "Not a story", url: "https://x/pull/29", headRefName: "fix/thing", mergedAt: "2026-11-28T00:30:00Z" },
  ],
  bodies: { 70: issueBody("feature/tags", ["Grid looks right at 1280px", "Tiles align"]), 71: issueBody("feature/tags", []) },
  comments: { 30: [{ body: `${SHOTS}\n## Screenshots`, html_url: "https://x/pull/30#issuecomment-5" }], 31: [] },
  batchPr: null,
});

test("summary: every merged story PR with its issue, title, link, [human] ACs as checkboxes, and screenshots", () => {
  const gh = fakeGh(fixture());
  const prs = collectBatch("feature/tags", gh.run);
  assert.deepEqual(prs.map((p) => p.issue), [70, 71]); // merge order; non-story PRs left out
  const md = batchSummary({ branch: "feature/tags", prs });
  assert.match(md, /^<!-- factory-batch:feature\/tags -->\n## Batch: `feature\/tags`/);
  assert.match(md, /### #70: S-70: Tag grid\n\nPR: https:\/\/x\/pull\/30 · \[screenshots\]\(https:\/\/x\/pull\/30#issuecomment-5\)/);
  assert.match(md, /- \[ \] AC-2: Grid looks right at 1280px\n- \[ \] AC-3: Tiles align/);
  assert.match(md, /### #71: S-71: Tag counts\n\nPR: https:\/\/x\/pull\/31\n\n- No `\[human\]` criteria\./);
  assert.doesNotMatch(md, /AC-1/); // [auto] ACs aren't listed
});

test("batch still running while a story targeting the branch is ready or in progress", () => {
  const story = (labels, target = "feature/tags") => ({ number: 1, body: issueBody(target), labels: labels.map((name) => ({ name })) });
  assert.equal(batchStillRunning([story(["ready", "autopilot"])], "feature/tags"), true);
  assert.equal(batchStillRunning([story(["in-progress", "autopilot"])], "feature/tags"), true);
  assert.equal(batchStillRunning([story(["ready", "autopilot"], "feature/other")], "feature/tags"), false);
  assert.equal(batchStillRunning([story(["blocked", "autopilot"])], "feature/tags"), false);
  assert.equal(batchStillRunning([story(["ready"])], "feature/tags"), false); // not autopilot
});

test("sync: waits while the batch runs, then opens one draft PR titled 'Batch: <branch>' into main", () => {
  const state = fixture();
  state.open = [{ number: 72, body: issueBody("feature/tags"), labels: [{ name: "ready" }, { name: "autopilot" }] }];
  const gh = fakeGh(state);
  assert.equal(syncBatchPr({ branch: "feature/tags", base: "main", run: gh.run, exec: gh.exec }), "running");
  assert.ok(!gh.calls.some((c) => c.startsWith("pr create")));
  state.open = [];
  assert.equal(syncBatchPr({ branch: "feature/tags", base: "main", run: gh.run, exec: gh.exec }), "created");
  const create = gh.calls.find((c) => c.startsWith("pr create"));
  assert.match(create, /^pr create --draft --base main --head feature\/tags --title Batch: feature\/tags --body <!-- factory-batch:feature\/tags -->/);
  assert.equal(batchTitle("feature/tags"), "Batch: feature/tags");
});

test("sync: a later merge updates the PR body in place; no second PR; never ready or merged", () => {
  const state = fixture();
  const gh = fakeGh(state);
  syncBatchPr({ branch: "feature/tags", base: "main", run: gh.run, exec: gh.exec });
  state.merged.push({ number: 32, title: "S-72: Tag colors", url: "https://x/pull/32", headRefName: "story/72-tag-colors", mergedAt: "2026-11-28T03:00:00Z" });
  state.bodies[72] = issueBody("feature/tags", ["Colors pass contrast"]);
  assert.equal(syncBatchPr({ branch: "feature/tags", base: "main", run: gh.run, exec: gh.exec }), "updated");
  assert.equal(gh.calls.filter((c) => c.startsWith("pr create")).length, 1);
  const edit = gh.calls.find((c) => c.startsWith("pr edit 99 --body"));
  assert.match(edit, /### #72: S-72: Tag colors/);
  assert.ok(!gh.calls.some((c) => /^pr (ready|merge)\b/.test(c)), gh.calls.join("\n"));
});

test("sync is wired into the autopilot merge path after the story completes", async () => {
  const { readFileSync } = await import("node:fs");
  const src = readFileSync(new URL("./automerge.mjs", import.meta.url), "utf8");
  assert.ok(src.indexOf("syncBatchPr({ branch: base })") > src.indexOf("completeStory(n, pr.number)"));
  assert.ok(parseCriteria(issueBody("feature/x")).length === 2);
});

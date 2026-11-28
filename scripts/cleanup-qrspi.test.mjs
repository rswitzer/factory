// node --test "scripts/**/*.test.mjs"  (S-50, #99: QRSPI docs cleanup after merge)
import "./test-env.mjs";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { CLEANUP_PREFIX, CLEANUP_TITLE, filesUnder, openCleanupPr, qrspiDirs, removable } from "./cleanup-qrspi.mjs";

const states = {
  3: { state: "CLOSED", labels: ["done"] }, // merged
  7: { state: "CLOSED", labels: ["done", "manual"] }, // merged
  8: { state: "OPEN", labels: ["in-progress", "phase:plan"] }, // in flight
  9: { state: "OPEN", labels: ["in-review"] }, // PR open, not merged
  10: { state: "CLOSED", labels: ["autopilot"] }, // closed without merging (no done)
};

test("only closed, merged (done) stories' folders are removed; open, in-progress and unmerged stay", () => {
  assert.deepEqual(removable([10, 9, 8, 7, 3, 42], (n) => states[n] || null), [3, 7]);
});

function checkout() {
  const root = mkdtempSync(join(tmpdir(), "qrspi-"));
  for (const n of [3, 7, 8]) {
    mkdirSync(join(root, `docs/qrspi/${n}`), { recursive: true });
    writeFileSync(join(root, `docs/qrspi/${n}/questions.md`), `# ${n}`);
  }
  writeFileSync(join(root, "docs/qrspi/7/implementation.md"), "# impl");
  mkdirSync(join(root, "docs/qrspi/notes"), { recursive: true });
  return root;
}

test("the folders and files come from the checkout", () => {
  const root = checkout();
  assert.deepEqual(qrspiDirs(root).sort((a, b) => a - b), [3, 7, 8]);
  assert.deepEqual(filesUnder(root, [3, 7]), ["docs/qrspi/3/questions.md", "docs/qrspi/7/implementation.md", "docs/qrspi/7/questions.md"]);
});

function fakeApi({ openPrs = [] } = {}) {
  const calls = [];
  const api = (args, input) => {
    calls.push({ args: args.join(" "), input });
    const a = args.join(" ");
    if (a.startsWith("repos/{owner}/{repo}/pulls?state=open")) return openPrs;
    if (a.startsWith("repos/{owner}/{repo}/git/ref/heads/")) return { object: { sha: "head0" } };
    if (a.startsWith("repos/{owner}/{repo}/git/commits/head0")) return { tree: { sha: "tree0" } };
    if (a.includes("git/trees")) return { sha: "tree1" };
    if (a.includes("git/commits")) return { sha: "commit1" };
    if (a.includes("/pulls")) return { html_url: "https://x/pull/200" };
    return {};
  };
  return { api, calls };
}

test("one cleanup PR per target branch, touching only docs/qrspi/, on a non-story branch (stubbed gh)", () => {
  const { api, calls } = fakeApi();
  const files = ["docs/qrspi/3/questions.md", "docs/qrspi/7/questions.md"];
  const url = openCleanupPr({ numbers: [3, 7], files, api, base: "main", today: "2026-11-28" });
  assert.equal(url, "https://x/pull/200");
  const tree = calls.find((c) => c.args.includes("git/trees")).input;
  assert.equal(tree.base_tree, "tree0");
  assert.deepEqual(tree.tree.map((t) => [t.path, t.sha]), files.map((f) => [f, null])); // deletions only
  const ref = calls.find((c) => c.args.includes("git/refs")).args;
  assert.match(ref, new RegExp(`ref=refs/heads/${CLEANUP_PREFIX}-2026-11-28`));
  assert.doesNotMatch(ref, /refs\/heads\/story\//);
  const pr = calls.find((c) => c.args.startsWith("-X POST repos/{owner}/{repo}/pulls")).args;
  assert.match(pr, new RegExp(`title=${CLEANUP_TITLE}`));
  assert.match(pr, /base=main/);
  // A second pass while that PR is open opens nothing.
  const again = fakeApi({ openPrs: [{ title: CLEANUP_TITLE, head: { ref: `${CLEANUP_PREFIX}-2026-11-28` } }] });
  assert.equal(openCleanupPr({ numbers: [3, 7], files, api: again.api }), "open-already");
  assert.equal(again.calls.length, 1);
  assert.throws(() => openCleanupPr({ numbers: [3], files: ["src/pages/index.tsx"], api: fakeApi().api }), /only touch docs\/qrspi/);
  assert.equal(openCleanupPr({ numbers: [], files: [], api: fakeApi().api }), "nothing");
});

test("removed files stay in git history", () => {
  const repo = mkdtempSync(join(tmpdir(), "qrspi-hist-"));
  const git = (args) => execFileSync("git", args, { cwd: repo, encoding: "utf8" }).trim();
  git(["init", "-q", "-b", "main"]);
  git(["config", "user.email", "t@t"]);
  git(["config", "user.name", "t"]);
  mkdirSync(join(repo, "docs/qrspi/7"), { recursive: true });
  writeFileSync(join(repo, "docs/qrspi/7/implementation.md"), "# impl");
  git(["add", "-A"]);
  git(["commit", "-qm", "qrspi(#7): implementation"]);
  rmSync(join(repo, "docs/qrspi/7"), { recursive: true });
  git(["add", "-A"]);
  git(["commit", "-qm", CLEANUP_TITLE]);
  const log = git(["log", "--format=%s", "--", "docs/qrspi/7/"]);
  assert.deepEqual(log.split("\n"), [CLEANUP_TITLE, "qrspi(#7): implementation"]);
  assert.equal(git(["show", "HEAD~1:docs/qrspi/7/implementation.md"]), "# impl");
});

test("reconcile runs the repair on scheduled and manual passes, with a token that can open the PR", () => {
  const src = readFileSync(new URL("./reconcile.mjs", import.meta.url), "utf8");
  assert.match(src, /\["schedule", "workflow_dispatch"\]\.includes\(process\.env\.GITHUB_EVENT_NAME\)[\s\S]*cleanupRepair\(\)/);
  const yml = readFileSync(new URL("../.github/workflows/reconcile.yml", import.meta.url), "utf8");
  assert.match(yml, /permission-contents: write/);
  assert.match(yml, /permission-pull-requests: write/);
});

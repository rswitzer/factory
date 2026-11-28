// node --test "scripts/**/*.test.mjs"  (S-52f: every action pinned to a commit)
import "./test-env.mjs";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { test } from "node:test";
import { findUnpinned, pinProblem } from "./check-pins.mjs";

const fx = (name) => new URL(`./fixtures/pins/${name}`, import.meta.url).pathname;

test("pinProblem: SHA with a version comment, local actions and digests pass; tags, bare SHAs and Docker tags fail", () => {
  assert.equal(pinProblem("actions/checkout@11d5960a326750d5838078e36cf38b85af677262 # v4.4.0"), null);
  assert.equal(pinProblem("./.github/actions/x"), null);
  assert.equal(pinProblem("actions/checkout@v4"), "not a full 40-character commit SHA");
  assert.equal(pinProblem("actions/checkout@11d5960a326750d5838078e36cf38b85af677262"), "SHA without a `# vX.Y.Z` version comment");
  assert.equal(pinProblem("docker://rhysd/actionlint:1.7.7"), "Docker image without an @sha256 digest");
});

test("findUnpinned: the pinned fixture is clean; the unpinned one lists every bad reference, not comments", () => {
  assert.deepEqual(findUnpinned(fx("pinned")), []);
  const bad = findUnpinned(fx("unpinned"));
  assert.equal(bad.length, 5, bad.join("\n"));
  assert.ok(bad.some((b) => b.startsWith(".github/actions/local/action.yml:5:")));
  assert.ok(bad.every((b) => !b.includes("actions/cache")));
});

test("the factory's own workflows are pinned, and its ci runs the check", () => {
  assert.deepEqual(findUnpinned(new URL("..", import.meta.url).pathname), []);
  const ci = execFileSync("cat", [new URL("../.github/workflows/ci.yml", import.meta.url).pathname], { encoding: "utf8" });
  assert.match(ci, /node scripts\/check-pins\.mjs/);
  assert.match(ci, /sha256sum -c/);
});

test("CLI exits 1 on the unpinned fixture and 0 on the pinned one", () => {
  const cli = new URL("./check-pins.mjs", import.meta.url).pathname;
  assert.doesNotThrow(() => execFileSync(process.execPath, [cli, fx("pinned")], { stdio: "pipe" }));
  assert.throws(() => execFileSync(process.execPath, [cli, fx("unpinned")], { stdio: "pipe" }), (e) => e.status === 1);
});

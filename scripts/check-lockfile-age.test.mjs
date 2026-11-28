// node --test "scripts/**/*.test.mjs"  (S-52f: exact versions, 7-day cooldown, registry only)
import "./test-env.mjs";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { test } from "node:test";
import { allowFresh, checkProject, inexactDeps, lockedPackages, registryLookup } from "./check-lockfile-age.mjs";

const lock = JSON.parse(readFileSync(new URL("./fixtures/lockfile/package-lock.json", import.meta.url), "utf8"));
const NOW = Date.parse("2026-11-28T12:00:00Z");
const daysAgo = (d) => new Date(NOW - d * 86400000);
const times = { "old-pkg@1.0.0": daysAgo(30), "@scope/new-pkg@2.1.0": daysAgo(2) };
const publishedAt = async (n, v) => times[`${n}@${v}`] ?? null;

test("inexactDeps: ranges, tags and git specs fail; exact versions pass", () => {
  assert.deepEqual(inexactDeps({ dependencies: { a: "1.2.3", b: "^1.2.3" }, devDependencies: { c: "~2.0.0", d: "latest", e: "1.0.0-beta.1" } }), [
    'dependencies.b: "^1.2.3" is not an exact version',
    'devDependencies.c: "~2.0.0" is not an exact version',
    'devDependencies.d: "latest" is not an exact version',
  ]);
});

test("lockedPackages: scoped names, links skipped, non-registry sources flagged", () => {
  const { pkgs, problems } = lockedPackages(lock);
  assert.deepEqual(pkgs.map((p) => `${p.name}@${p.version}`), ["old-pkg@1.0.0", "@scope/new-pkg@2.1.0"]);
  assert.deepEqual(problems, ["from-git@0.1.0: resolved from git+ssh://git@github.com/x/from-git.git#abc, not the npm registry"]);
});

test("checkProject: a version under 7 days fails; the allow-fresh bypass lets it through but not a git source", async () => {
  const pkg = { dependencies: { "old-pkg": "1.0.0" } };
  const strict = await checkProject({ pkg, lock, publishedAt, now: NOW });
  assert.ok(strict.includes("@scope/new-pkg@2.1.0: published 2.0 days ago (minimum 7)"), strict.join("\n"));
  assert.ok(strict.some((p) => p.startsWith("from-git@0.1.0")));
  const bypass = await checkProject({ pkg, lock, publishedAt, now: NOW, fresh: true });
  assert.ok(!bypass.some((p) => p.includes("days ago")));
  assert.ok(bypass.some((p) => p.startsWith("from-git@0.1.0")));
  assert.deepEqual(await checkProject({ pkg: { dependencies: { x: "1.0.0" } }, lock: null, publishedAt, now: NOW }), []);
});

test("allowFresh: only a Dependabot PR with the allow-fresh label", () => {
  assert.equal(allowFresh({ author: "dependabot[bot]", labels: "dependencies, allow-fresh" }), true);
  assert.equal(allowFresh({ author: "dependabot[bot]", labels: "dependencies" }), false);
  assert.equal(allowFresh({ author: "someone", labels: "allow-fresh" }), false);
});

test("registryLookup: one request per package name, scoped names encoded", async () => {
  const urls = [];
  const lookup = registryLookup(async (url) => (urls.push(url), { time: { "2.1.0": "2026-11-26T12:00:00Z", "2.0.0": "2026-01-01T00:00:00Z" } }));
  assert.equal((await lookup("@scope/new-pkg", "2.1.0")).toISOString(), "2026-11-26T12:00:00.000Z");
  assert.ok(await lookup("@scope/new-pkg", "2.0.0"));
  assert.equal(await lookup("@scope/new-pkg", "9.9.9"), null);
  assert.deepEqual(urls, ["https://registry.npmjs.org/@scope%2Fnew-pkg"]);
});

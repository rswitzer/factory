// node --test "scripts/**/*.test.mjs"  (S-52f: Dependabot, .npmrc and the documented standard)
import "./test-env.mjs";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { test } from "node:test";
import { parseYaml } from "./yaml-lite.mjs";

const read = (p) => readFileSync(new URL(`../${p}`, import.meta.url), "utf8");

test("yaml-lite reads nested maps, lists of maps and flow lists", () => {
  assert.deepEqual(parseYaml("a: 1\nb:\n  - x: y\n    z: [p, q]\n  - w\nc: true # note\n"), { a: 1, b: [{ x: "y", z: ["p", "q"] }, "w"], c: true });
});

test("dependabot.yml: github-actions, weekly, 7-day cooldown, minor and patch grouped", () => {
  const d = parseYaml(read(".github/dependabot.yml"));
  assert.equal(d.version, 2);
  assert.equal(d.updates.length, 1);
  const u = d.updates[0];
  assert.equal(u["package-ecosystem"], "github-actions");
  assert.equal(u.directory, "/");
  assert.equal(u.schedule.interval, "weekly");
  assert.equal(u.cooldown["default-days"], 7);
  assert.deepEqual(u.groups["minor-and-patch"]["update-types"], ["minor", "patch"]);
});

test(".npmrc: exact saves and a 7-day release age", () => {
  const npmrc = read(".npmrc");
  assert.match(npmrc, /^save-exact=true$/m);
  assert.match(npmrc, /^min-release-age=7$/m);
});

test("README documents the supply-chain standard", () => {
  const readme = read("README.md");
  assert.match(readme, /## Supply chain/);
  for (const s of ["save-exact=true", "min-release-age=7", "check-pins.mjs", "check-lockfile-age.mjs", "allow-fresh", "cooldown"]) assert.ok(readme.includes(s), s);
});

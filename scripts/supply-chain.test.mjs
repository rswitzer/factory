// node --test "scripts/**/*.test.mjs"  (S-52f: Dependabot, .npmrc and the documented standard)
import "./test-env.mjs";
import assert from "node:assert/strict";
import { readdirSync, readFileSync } from "node:fs";
import { test } from "node:test";
import { parseYaml } from "./yaml-lite.mjs";

const read = (p) => readFileSync(new URL(`../${p}`, import.meta.url), "utf8");

test("yaml-lite reads nested maps, lists of maps and flow lists", () => {
  assert.deepEqual(parseYaml("a: 1\nb:\n  - x: y\n    z: [p, q]\n  - w\nc: true # note\n"), { a: 1, b: [{ x: "y", z: ["p", "q"] }, "w"], c: true });
});

test("dependabot.yml: npm and github-actions, weekly, 7-day cooldown, minor and patch grouped", () => {
  const d = parseYaml(read(".github/dependabot.yml"));
  assert.equal(d.version, 2);
  assert.deepEqual(d.updates.map((u) => u["package-ecosystem"]), ["npm", "github-actions"]);
  for (const u of d.updates) {
    assert.equal(u.directory, "/");
    assert.equal(u.schedule.interval, "weekly");
    assert.equal(u.cooldown["default-days"], 7);
    assert.deepEqual(u.groups["minor-and-patch"]["update-types"], ["minor", "patch"]);
  }
});

// The scripts and hooks run from a bare checkout of the factory in a project's job: nothing installs
// packages there, so they may import only Node's built-ins. Dev tools (the linter) are the exception.
test("the factory has no runtime dependencies, and its code imports only node: built-ins and its own files", () => {
  const pkg = JSON.parse(read("package.json"));
  assert.deepEqual(Object.keys(pkg.dependencies || {}), []);
  for (const dir of ["scripts", "hooks"]) {
    for (const f of readdirSync(new URL(`../${dir}`, import.meta.url)).filter((n) => n.endsWith(".mjs"))) {
      const specs = [...read(`${dir}/${f}`).matchAll(/^\s*(?:import|export)\b[^"'\n]*?\bfrom\s+["']([^"']+)["']|^\s*import\s+["']([^"']+)["']/gm)].map((m) => m[1] || m[2]);
      for (const s of specs) assert.ok(s.startsWith("node:") || s.startsWith("."), `${dir}/${f} imports "${s}"`);
    }
  }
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

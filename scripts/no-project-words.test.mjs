// node --test "scripts/**/*.test.mjs"  (#100, AC-2: the factory names no project)
// Project details belong in each project's .github/factory.config.json and project-context.md.
// README.md and docs/ may mention the first project as an example.
import "./test-env.mjs";
import assert from "node:assert/strict";
import { readdirSync, readFileSync, statSync } from "node:fs";
import { join, relative } from "node:path";
import { test } from "node:test";

const ROOT = new URL("..", import.meta.url).pathname;
// The factory's own repo name (`rswitzer/factory`, for callers /factory-init writes) is allowed.
const WORDS = /rswitzer(?!\/factory\b)|astro|phosphor|pico-8/i;
const SKIP = new Set([".git", "node_modules", "docs", "README.md", "no-project-words.test.mjs"]);

function files(dir) {
  return readdirSync(dir).flatMap((name) => {
    if (SKIP.has(name)) return [];
    const p = join(dir, name);
    return statSync(p).isDirectory() ? files(p) : [p];
  });
}

test("no project names outside README.md and docs/", () => {
  const hits = [];
  for (const f of files(ROOT)) {
    readFileSync(f, "utf8").split("\n").forEach((line, i) => {
      if (WORDS.test(line)) hits.push(`${relative(ROOT, f)}:${i + 1}: ${line.trim().slice(0, 100)}`);
    });
  }
  assert.deepEqual(hits, []);
});

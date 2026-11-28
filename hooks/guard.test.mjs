// node --test hooks/*.test.mjs  (S-53: the PreToolUse guard, hooks 1 to 6)
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { check, decide } from "./guard.mjs";

const fixtures = JSON.parse(readFileSync(new URL("./fixtures/guard.json", import.meta.url), "utf8"));
// A project with a lockfile that has prettier but not cowsay (the npx rule).
const cwd = mkdtempSync(join(tmpdir(), "guard-"));
writeFileSync(join(cwd, "package-lock.json"), JSON.stringify({ packages: { "": {}, "node_modules/prettier": { version: "3.0.0" } } }));

test("AC-1: every hook has at least one blocked and one allowed fixture", () => {
  for (const rule of ["protected-paths", "phase-scope", "git-safety", "supply-chain", "secrets", "risky-shell", "network"]) {
    for (const expect of ["block", "allow"]) assert.ok(fixtures.some((f) => f.rule === rule && f.expect === expect), `${rule} ${expect}`);
  }
});

for (const f of fixtures) {
  test(`${f.rule} ${f.expect}: ${f.tool} ${JSON.stringify(f.input).slice(0, 70)}`, () => {
    const hit = check({ tool: f.tool, input: f.input, env: f.env, cwd });
    if (f.expect === "allow") assert.equal(hit, null, hit && hit.reason);
    else assert.equal(hit?.rule, f.rule, hit ? hit.reason : "allowed");
  });
}

test("AC-11: the same fixtures deny with FACTORY_RUN=1 and ask otherwise", () => {
  for (const f of fixtures.filter((x) => x.expect === "block")) {
    const input = { tool_name: f.tool, tool_input: f.input };
    assert.equal(decide(input, { ...f.env, FACTORY_RUN: "1" }, cwd).hookSpecificOutput.permissionDecision, "deny", f.rule);
    assert.equal(decide(input, { ...f.env }, cwd).hookSpecificOutput.permissionDecision, "ask", f.rule);
  }
  assert.equal(decide({ tool_name: "Read", tool_input: { file_path: "README.md" } }, { FACTORY_RUN: "1" }, cwd), null);
});

test("the hook reads stdin and prints the decision; a broken input never blocks", () => {
  const hook = new URL("./guard.mjs", import.meta.url).pathname;
  const out = execFileSync(process.execPath, [hook], { input: JSON.stringify({ tool_name: "Bash", tool_input: { command: "sudo ls" } }), env: { PATH: process.env.PATH, FACTORY_RUN: "1" }, encoding: "utf8" });
  assert.equal(JSON.parse(out).hookSpecificOutput.permissionDecision, "deny");
  assert.equal(execFileSync(process.execPath, [hook], { input: "not json", env: { PATH: process.env.PATH }, encoding: "utf8" }), "");
});

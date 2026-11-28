// node --test hooks/*.test.mjs  (S-53: hooks 7 and 8 fix and report, never block)
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { test } from "node:test";
import { afterEdit, hookOutput } from "./post-edit.mjs";

const fake = (results = {}) => {
  const calls = [];
  return {
    calls,
    run: (cmd, args) => {
      calls.push([cmd.split("/").pop(), ...args].join(" "));
      const key = Object.keys(results).find((k) => `${cmd} ${args.join(" ")}`.includes(k));
      return key ? results[key] : { status: 0, output: "" };
    },
  };
};
const tools = () => true;
const cfg = { projectChecks: [{ pattern: "src/**/*.css", command: "node scripts/palette.mjs $FILE" }] };

test("AC-8 allowed: a clean edit is formatted and linted, with nothing to report", () => {
  const f = fake();
  const notes = afterEdit({ file: "src/a.ts", cwd: "/p", run: f.run, has: tools, config: cfg });
  assert.deepEqual(notes, []);
  assert.deepEqual(f.calls, ["prettier --write --ignore-unknown src/a.ts", "eslint --fix --no-warn-ignored src/a.ts"]);
  assert.equal(hookOutput(notes), null);
});

test("AC-8 reported: lint left-overs and a failing project rule come back as context, never a block", () => {
  const f = fake({ eslint: { status: 1, output: "src/styles/x.css 3:1 error" }, palette: { status: 1, output: "#ff00aa isn't a token; use var(--accent)" } });
  const notes = afterEdit({ file: "src/styles/x.css", cwd: "/p", run: f.run, has: tools, config: cfg });
  assert.equal(notes.length, 1, notes.join("\n"));
  assert.match(notes[0], /Project rule `node scripts\/palette\.mjs \$FILE` fails for src\/styles\/x\.css[\s\S]*use var\(--accent\)/);
  const out = hookOutput(notes);
  assert.equal(out.hookSpecificOutput.hookEventName, "PostToolUse");
  assert.equal("decision" in out, false);
  assert.equal("permissionDecision" in out.hookSpecificOutput, false);
});

test("a project's own extensions (fileExtensions) are formatted and linted too", () => {
  const f = fake();
  afterEdit({ file: "src/pages/index.vue", cwd: "/p", run: f.run, has: tools, config: { projectChecks: [], fileExtensions: ["vue"] } });
  assert.deepEqual(f.calls, ["prettier --write --ignore-unknown src/pages/index.vue", "eslint --fix --no-warn-ignored src/pages/index.vue"]);
  const g = fake();
  afterEdit({ file: "src/pages/index.vue", cwd: "/p", run: g.run, has: tools, config: { projectChecks: [] } });
  assert.deepEqual(g.calls, []);
});

test("no tools, no config rules, files outside the project: nothing runs", () => {
  const f = fake();
  assert.deepEqual(afterEdit({ file: "src/a.ts", cwd: "/p", run: f.run, has: () => false, config: { projectChecks: [] } }), []);
  assert.deepEqual(afterEdit({ file: "../elsewhere.ts", cwd: "/p", run: f.run, has: tools, config: cfg }), []);
  assert.deepEqual(f.calls, []);
});

test("the hook always exits 0", () => {
  const hook = new URL("./post-edit.mjs", import.meta.url).pathname;
  assert.doesNotThrow(() => execFileSync(process.execPath, [hook], { input: "garbage", stdio: ["pipe", "pipe", "pipe"] }));
});

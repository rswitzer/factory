// node --test "scripts/**/*.test.mjs"  (S-63, #114: Structure proves numeric acceptance criteria)
import "./test-env.mjs";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { chmodSync, existsSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { checkArithmetic, checkPhase, contradictionComment, evalArithmetic, numericCriteria, parseArithmeticLines } from "./check-phase.mjs";
import { parseCriteria } from "./lib.mjs";

const fixture = (name) => readFileSync(new URL(`./fixtures/structure/${name}`, import.meta.url), "utf8");
const issueBody = (columns) =>
  "### Acceptance criteria\n\n" +
  `- [auto] \`/tags/\`: tag tiles in a grid of \`repeat(auto-fill, minmax(150px, 1fr))\` (${columns} columns at 1280px, 2 at 390px)\n` +
  "- [auto] `npm run lint` exits 0\n" +
  "- [human] Screenshots at 390, 1280 and 1920px look like the mockups\n\n### Blocked by\n\nnone\n";
const s37 = parseCriteria(issueBody(5));
const s37fixed = parseCriteria(issueBody(6));

const dir = "docs/qrspi/82";
const earlier = {
  [`${dir}/questions.md`]: "# Q\n## Research questions\n- How wide is the content column?\n## Questions for the reviewer\nNone\n",
  [`${dir}/research.md`]: "## Findings\n- Content column is 1072px (`src/styles/tokens.css`)\n## Constraints\n- ADR-016\n## Open points\nNone\n",
  [`${dir}/design.md`]: "## Current state\nx\n## Desired end state\ny\n## Patterns to follow\n- z\n## Design decisions\n- Grid (ADR-016)\n## Risks\nNone\n",
};
const structureCheck = (structure, criteria) =>
  checkPhase({
    phase: "structure",
    issueNumber: 82,
    criteria,
    read: (p) => ({ ...earlier, [`${dir}/structure.md`]: structure })[p] ?? null,
    changedFiles: [`${dir}/structure.md`],
  });
// The fixtures prove AC-1; the lint AC needs its own line too.
const withLint = (md) => md.replace("## Proving the criteria\n", "## Proving the criteria\n- AC-2: `npm run lint`, slice 1.\n");

test("numeric ACs: a number with a unit (px, rem, %, columns, ms, s) needs arithmetic; [human] ACs don't", () => {
  assert.deepEqual(numericCriteria(s37).map((c) => c.id), ["AC-1"]);
  const more = parseCriteria("### Acceptance criteria\n\n- [auto] fades in 300ms\n- [auto] width 40%\n- [auto] 1.5rem gap\n- [auto] exits 0\n- [auto] 2 s timeout\n\n### Blocked by\n\nnone\n");
  assert.deepEqual(numericCriteria(more).map((c) => c.id), ["AC-1", "AC-2", "AC-3", "AC-5"]);
});

test("evalArithmetic: sums with units and floor/ceil/round/min/max; nothing else runs", () => {
  assert.equal(evalArithmetic("floor((1072 + 12) / (150 + 12))"), 6);
  assert.equal(evalArithmetic("1072px - 2 * 12px"), 1048);
  assert.equal(evalArithmetic("max(2, min(10, 3)) + -1"), 2);
  assert.equal(evalArithmetic("round(2.5) + ceil(0.1)"), 4);
  for (const bad of ["process.exit(1)", "1 / 0", "2 +", "floor(3", "x * 2", "1; 2"]) assert.throws(() => evalArithmetic(bad), undefined, bad);
});

test("structure: S-37's AC-2 (5 columns of minmax(150px, 1fr) in 1072px with a 12px gap) contradicts; 6 columns holds", () => {
  const bad = structureCheck(withLint(fixture("s37-contradicts.md")), s37);
  assert.equal(bad.ok, true, bad.errors.join("\n")); // a correct proof, so no retry...
  assert.deepEqual(bad.contradictions.map((c) => [c.id, c.value, c.claim]), [["AC-1", 6, 5]]); // ...but the story stops
  const good = structureCheck(withLint(fixture("s37-holds.md")), s37fixed);
  assert.equal(good.ok, true, good.errors.join("\n"));
  assert.equal(good.contradictions, undefined);
});

test("structure: a numeric AC with no arithmetic line fails the check", () => {
  const missing = structureCheck(withLint(fixture("s37-holds.md")).replace(/^- AC-1 arithmetic:.*\n/m, ""), s37fixed);
  assert.equal(missing.ok, false);
  assert.match(missing.errors.join("\n"), /AC-1 has a number with a unit, so ## Proving the criteria needs a line `AC-n arithmetic:/);
});

test("arithmetic lines: wrong sums, wrong verdicts, bad format and unknown ACs fail", () => {
  const run = (line, criteria = s37fixed) => checkArithmetic(`- AC-1: test\n${line}\n`, criteria);
  assert.match(run("- AC-1 arithmetic: floor((1072 + 12) / (150 + 12)) = 5; AC says 5; verdict: holds").errors.join(), /is 6, not 5/);
  assert.match(run("- AC-1 arithmetic: floor((1072 + 12) / (150 + 12)) = 6; AC says 5; verdict: holds", s37).errors.join(), /contradicts, but the line says "holds"/);
  assert.match(run("- AC-1 arithmetic: floor((1072 + 12) / (150 + 12)) = 6; AC says 6; verdict: contradicts").errors.join(), /holds, but the line says "contradicts"/);
  assert.match(run("- AC-1 arithmetic: 6 columns, looks fine").errors.join(), /doesn't match/);
  assert.match(run("- AC-1 arithmetic: foo(3) = 3; AC says 3; verdict: holds").errors.join(), /can't be evaluated/);
  const extra = run("- AC-1 arithmetic: 6 = 6; AC says 6; verdict: holds\n- AC-9 arithmetic: 1 = 1; AC says 1; verdict: holds");
  assert.match(extra.errors.join(), /names AC-9, which the issue doesn't have/);
  // Bounds: "under 150 lines" style claims.
  assert.deepEqual(run("- AC-1 arithmetic: 120 + 20 = 140; AC says <= 150; verdict: holds").errors, []);
  assert.deepEqual(parseArithmeticLines("- AC-3 arithmetic: 2*3 = 6; AC says >= 4; verdict: holds").map((l) => [l.id, l.op, l.claim]), [["AC-3", ">=", 4]]);
});

test("advance: a contradiction labels the story blocked with an Action needed comment and doesn't start Plan (stubbed gh)", () => {
  const tmp = mkdtempSync(join(tmpdir(), "advance-"));
  const log = join(tmp, "gh.log");
  const issue = { number: 82, title: "S-37: Archive, tags, search match the mockups", body: issueBody(5), labels: [{ name: "in-progress" }, { name: "phase:structure" }], state: "OPEN" };
  writeFileSync(join(tmp, "issue.json"), JSON.stringify(issue));
  writeFileSync(
    join(tmp, "gh"),
    `#!/usr/bin/env node
const fs = require("node:fs");
const args = process.argv.slice(2);
fs.appendFileSync(${JSON.stringify(log)}, JSON.stringify(args) + "\\n");
if (args[0] === "issue" && args[1] === "view") process.stdout.write(fs.readFileSync(${JSON.stringify(join(tmp, "issue.json"))}, "utf8"));
`,
  );
  chmodSync(join(tmp, "gh"), 0o755);
  const result = structureCheck(withLint(fixture("s37-contradicts.md")), s37);
  writeFileSync(join(tmp, "factory-check-82.json"), JSON.stringify(result));
  execFileSync(process.execPath, [new URL("./phase.mjs", import.meta.url).pathname, "advance", "82", "structure", "1"], {
    cwd: tmp,
    env: { PATH: `${tmp}:${process.env.PATH}`, RUNNER_TEMP: tmp, MODEL: "opus", GITHUB_REPOSITORY: "o/r", GITHUB_SERVER_URL: "https://github.com", GITHUB_RUN_ID: "1" },
    stdio: "pipe",
  });
  const calls = readFileSync(log, "utf8").trim().split("\n").map((l) => JSON.parse(l));
  assert.ok(calls.some((a) => a.join(" ") === "issue edit 82 --add-label blocked"), JSON.stringify(calls));
  const body = calls.find((a) => a[0] === "issue" && a[1] === "comment")?.[4] || "";
  assert.match(body, /^\*\*Action needed:\*\*/);
  assert.match(body, /AC-1: `floor\(\(1072 \+ 12\) \/ \(150 \+ 12\)\)` = 6, but the AC says 5/);
  assert.match(body, /Model: `opus`/);
  assert.ok(!calls.some((a) => a[0] === "workflow"), "a phase was dispatched");
  assert.ok(!calls.some((a) => a[0] === "pr"), "the PR was touched");
  assert.ok(existsSync(log));
});

test("contradictionComment names each AC and its numbers", () => {
  const text = contradictionComment([{ id: "AC-2", expr: "floor(1084 / 162)", value: 6, op: "=", claim: 5, text: "5 columns at 1280px" }]);
  assert.match(text, /Action needed:/);
  assert.match(text, /- AC-2: `floor\(1084 \/ 162\)` = 6, but the AC says 5\. \(5 columns at 1280px\)/);
  assert.match(text, /\/revise <notes>/);
});

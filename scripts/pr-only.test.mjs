// node --test "scripts/**/*.test.mjs"  (PR-only checks: a slow suite runs once, in ci on the PR, not in every slice)
import "./test-env.mjs";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { test } from "node:test";
import { checkPhase } from "./check-phase.mjs";
import { loadConfig, validateConfig } from "./config.mjs";
import { parseCriteria, prOnlyHits, prOnlyNote } from "./lib.mjs";

const UI = ["npm run test:ui"];

test("prOnlyHits: the command with no arguments is a hit, also after !, env vars, brackets and in a chain", () => {
  assert.deepEqual(prOnlyHits("npm run test:ui", UI), UI);
  assert.deepEqual(prOnlyHits("npm run check && npm run build && npx playwright install chromium && npm run test:ui", UI), UI);
  assert.deepEqual(prOnlyHits("! UI_FIXTURE=1 npm run test:ui", UI), UI);
  assert.deepEqual(prOnlyHits("npm run check; (npm  run   test:ui) || true", UI), UI);
  assert.deepEqual(prOnlyHits("npm run test:ui && npm run test:ui", UI), UI);
  assert.deepEqual(prOnlyHits("npm run test:ui | tee out.log", UI), UI);
});

test("prOnlyHits: redirections and a bare `--` narrow nothing, so the run is still whole", () => {
  assert.deepEqual(prOnlyHits("npm run test:ui 2>&1 | tail -40", UI), UI);
  assert.deepEqual(prOnlyHits("npm run build && npm run test:ui > ui.log 2>&1", UI), UI);
  assert.deepEqual(prOnlyHits("npm run test:ui 2>/dev/null", UI), UI);
  assert.deepEqual(prOnlyHits("(npm run test:ui >>out.txt)", UI), UI);
  assert.deepEqual(prOnlyHits("npm run test:ui --", UI), UI);
  assert.deepEqual(prOnlyHits("npm run test:ui -- tests/ui/a.spec.ts 2>&1 | tail -40", UI), []);
});

test("prOnlyHits: a targeted run, another command, and an empty list are not hits", () => {
  assert.deepEqual(prOnlyHits("npm run check && npm run test:ui -- tests/ui/explorer.spec.ts", UI), []);
  assert.deepEqual(prOnlyHits("npm run test:ui -- tests/ui/explorer.spec.ts -g \"files view\"", UI), []);
  assert.deepEqual(prOnlyHits("npm run test && npm run test:uix", UI), []);
  assert.deepEqual(prOnlyHits("npm run test:ui", []), []);
  assert.deepEqual(prOnlyHits(null, UI), []);
});

test("config: prOnlyChecks is a list of commands, off by default, and never also a gate", () => {
  assert.deepEqual(loadConfig({ text: "{}" }).prOnlyChecks, []);
  assert.deepEqual(loadConfig({ text: JSON.stringify({ prOnlyChecks: UI }) }).prOnlyChecks, UI);
  assert.match(validateConfig({ prOnlyChecks: "npm run test:ui" }).join(), /prOnlyChecks must be a list of commands/);
  assert.match(validateConfig({ prOnlyChecks: [""] }).join(), /prOnlyChecks must be a list of commands/);
  assert.match(validateConfig({ prOnlyChecks: ["npm run test --if-present"] }).join(), /also one of the gates/);
  assert.match(validateConfig({ gates: { test: "npm run test:ui" }, prOnlyChecks: UI }).join(), /also one of the gates/);
});

const body = "### Acceptance criteria\n\n- [auto] The explorer opens\n- [auto] `npm run check` exits 0\n\n### Blocked by\n\nnone\n";
const criteria = parseCriteria(body);
const dir = "docs/qrspi/7";
const earlier = {
  [`${dir}/questions.md`]: "# Q\n## Research questions\n- What is in package.json?\n## Questions for the reviewer\nNone\n",
  [`${dir}/research.md`]: "## Findings\n- Playwright is installed (`package.json`)\n## Constraints\n- ADR-003\n## Open points\nNone\n",
  [`${dir}/design.md`]: "## Current state\nx\n## Desired end state\ny\n## Patterns to follow\n- z\n## Design decisions\n- One island (ADR-001)\n## Risks\nNone\n",
};
const structure = (checkpoint2) =>
  `## Slices\n1. Island renders\n   Checkpoint: \`npm run check\`\n2. Explorer opens\n   Checkpoint: \`${checkpoint2}\`\n` +
  "## Files\n- src/x.ts\n## Interfaces\nnone\n## Proving the criteria\n- AC-1: explorer.spec.ts\n- AC-2: check\n";
const plan = (verify2) =>
  "# Plan\n### Slice 1: Island\n1. Island (AC-2)\n   Verify: `npm run check`\n" +
  `### Slice 2: Explorer\n2. Open it (AC-1)\n   Verify: \`${verify2}\`\n` +
  "### Final\n3. Full gate (AC-2)\n   Verify: `npm run check --if-present && npm run lint --if-present && npm run build --if-present && npm run test --if-present`\n";
const check = (phase, files, prOnlyChecks) =>
  checkPhase({ phase, issueNumber: 7, criteria, read: (p) => ({ ...earlier, ...files })[p] ?? null, changedFiles: Object.keys(files), prOnlyChecks });

test("structure: a checkpoint that runs a PR-only check whole fails; a targeted run passes", () => {
  const S = `${dir}/structure.md`;
  const whole = check("structure", { [S]: structure("npm run check && npm run build && npm run test:ui") }, UI);
  assert.equal(whole.ok, false);
  assert.match(whole.errors.join("\n"), /structure\.md: slice 2's checkpoint runs `npm run test:ui` whole, but it is a PR-only check/);
  assert.equal(check("structure", { [S]: structure("npm run check && npm run test:ui -- tests/ui/explorer.spec.ts") }, UI).ok, true);
  // A project that lists none keeps today's behaviour.
  assert.equal(check("structure", { [S]: structure("npm run check && npm run build && npm run test:ui") }, []).ok, true);
});

test("plan: a Verify that runs a PR-only check whole fails at Plan; Implement doesn't re-judge an old plan", () => {
  const S = `${dir}/structure.md`;
  const P = `${dir}/plan.md`;
  const ok = structure("npm run test:ui -- tests/ui/explorer.spec.ts");
  const whole = check("plan", { [S]: ok, [P]: plan("npm run test:ui") }, UI);
  assert.equal(whole.ok, false);
  assert.match(whole.errors.join("\n"), /plan\.md step 2's Verify runs `npm run test:ui` whole/);
  assert.equal(check("plan", { [S]: ok, [P]: plan("npm run test:ui -- tests/ui/explorer.spec.ts") }, UI).ok, true);
  const I = `${dir}/implementation.md`;
  const impl = "## What changed\n### Slice 1\nx\n## How to review\n- AC-1: spec\n- AC-2: check\n## Deviations\nNone\n";
  const old = check("implement", { [S]: ok, [P]: plan("npm run test:ui"), [I]: impl }, UI);
  assert.doesNotMatch(old.errors.join("\n"), /PR-only/);
});

test("the prompt note names the checks, and says nothing when the project has none", () => {
  assert.equal(prOnlyNote([]), "");
  const note = prOnlyNote(UI);
  assert.match(note, /PR-only checks.*`npm run test:ui`.*in `ci` on the PR/);
  assert.match(note, /targeted run is fine/);
  // The four phases that plan, run or judge the checks get the note in their run header.
  assert.match(readFileSync(new URL("./phase.mjs", import.meta.url), "utf8"), /\["structure", "plan", "implement", "review"\]\.includes\(phase\) \? prOnlyNote\(/);
  for (const p of ["structure", "plan", "implement", "review"]) {
    assert.match(readFileSync(new URL(`../phases/${p}.md`, import.meta.url), "utf8"), /PR-only check/, p);
  }
});

test("workflow: screenshots only after the last slice; the ci wait runs for merge and ci, never as a phase", () => {
  const wf = readFileSync(new URL("../.github/workflows/factory.yml", import.meta.url), "utf8");
  const shots = /- name: Screenshots\n\s+if: (.*)\n/.exec(wf)[1];
  assert.match(shots, /steps\.prep\.outputs\.last_slice == 'true'/);
  assert.match(wf, /needs\.route\.outputs\.phase != 'merge' && needs\.route\.outputs\.phase != 'ci'/);
  assert.match(wf, /needs\.route\.outputs\.phase == 'merge' \|\| needs\.route\.outputs\.phase == 'ci'/);
});

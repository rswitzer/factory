// node --test "scripts/**/*.test.mjs"  (S-55: run-ahead while the lock holder waits)
import "./test-env.mjs";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { test } from "node:test";
import { holderWaits, laneFor, pickNext } from "./next-story.mjs";

const story = (number, labels, body = "### Blocked by\n\nnone\n") => ({ number, body, labels: labels.map((name) => ({ name })) });
const none = () => true;
const read = (p) => readFileSync(new URL(p, import.meta.url), "utf8");

test("AC-1: a holder at awaiting-approval or needs-clarification lets the next story run Questions and Research only", () => {
  for (const wait of ["awaiting-approval", "needs-clarification"]) {
    const r = pickNext([story(10, ["in-progress", "phase:design", wait]), story(11, ["ready"])], none);
    assert.equal(r.issue, 11, wait);
    assert.equal(r.runAhead, true);
    assert.equal(r.phase, "questions");
    assert.match(r.reason, /Questions and Research only/);
  }
  // A busy holder keeps the lock to itself.
  assert.equal(pickNext([story(10, ["in-progress", "phase:plan"]), story(11, ["ready"])], none).issue, null);
});

test("AC-7: an autopilot holder in phase:implement allows run-ahead; a non-autopilot one doesn't", () => {
  assert.equal(pickNext([story(10, ["in-progress", "phase:implement", "autopilot"]), story(11, ["ready"])], none).runAhead, true);
  assert.equal(pickNext([story(10, ["in-progress", "phase:implement"]), story(11, ["ready"])], none).issue, null);
  assert.equal(holderWaits(story(1, ["in-progress", "phase:structure", "autopilot"])), false);
});

test("one story runs ahead at a time; blockers still apply; a run-ahead story never holds the lock", () => {
  const holder = story(10, ["in-progress", "awaiting-approval", "phase:design"]);
  assert.equal(pickNext([holder, story(11, ["run-ahead", "phase:research"]), story(12, ["ready"])], none).issue, null);
  const blocked = story(13, ["ready"], "### Blocked by\n\n#10\n");
  assert.equal(pickNext([holder, blocked], (n) => n !== 10).issue, null);
  // While 11 runs ahead and 10 finishes (no lock), 11 isn't picked until its own phase ends.
  assert.equal(pickNext([story(11, ["run-ahead", "phase:research"])], none).issue, null);
});

test("AC-2: when the holder finishes, the run-ahead story is picked first and resumes at Design", () => {
  const r = pickNext([story(9, ["ready"]), story(11, ["ready", "run-ahead"])], none);
  assert.deepEqual([r.issue, r.resume, r.phase], [11, true, "design"]);
  const normal = pickNext([story(9, ["ready"])], none);
  assert.deepEqual([normal.issue, normal.phase, normal.runAhead ?? false], [9, "questions", false]);
});

test("AC-3: Implement never gets the run-ahead lane, so two Implement runs can't overlap", () => {
  for (const phase of ["design", "structure", "plan", "implement", "merge"]) assert.equal(laneFor({ phase, runAhead: true }), "main", phase);
  assert.equal(laneFor({ phase: "questions", runAhead: true }), "ahead");
  assert.equal(laneFor({ phase: "research", runAhead: false }), "main");
  const yml = read("../.github/workflows/factory.yml");
  assert.match(yml, /group: \$\{\{ needs\.route\.outputs\.lane == 'ahead' && 'factory-ahead' \|\| 'factory' \}\}/);
  assert.match(yml, /lane: \$\{\{ steps\.route\.outputs\.lane \}\}/);
  // prepare refuses anything past Research for a story that's still running ahead.
  assert.match(read("./phase.mjs"), /only Questions and Research may run until the lock frees/);
});

test("wiring: advance logs every run and asks for a run-ahead pick at the gates; merges add the summary", () => {
  const phase = read("./phase.mjs");
  // #34: the row is built once, then logged and read for the denial line.
  assert.match(phase, /const row = rowFromEnv\(process\.env/);
  assert.match(phase, /logRun\(n, row\)/);
  assert.match(phase, /add: \["awaiting-approval"\] \}\);\n\s+dispatch\(\{\}\);/);
  assert.match(read("../.github/workflows/factory.yml"), /EXECUTION_FILE: \$\{\{ steps\.claude\.outputs\.execution_file \}\}/);
  assert.match(read("./automerge.mjs"), /finishLog\(n\)/);
  assert.match(read("./route.mjs"), /finishLog\(n\)/);
});

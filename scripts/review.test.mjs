// node --test "scripts/**/*.test.mjs"  (S-54: the Review phase)
import "./test-env.mjs";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { test } from "node:test";
import { checkPhase, REQUIRED } from "./check-phase.mjs";
import { backNotes, decideReview } from "./decide-review.mjs";
import { PHASES } from "./lib.mjs";
import { MODEL_KEYS, loadModels, resolveModel } from "./phase-model.mjs";

const fx = (f) => readFileSync(new URL(`./fixtures/review/${f}.md`, import.meta.url), "utf8");
const read = (p) => readFileSync(new URL(p, import.meta.url), "utf8");
const criteria = [{ id: "AC-1", kind: "auto", text: "counts" }, { id: "AC-2", kind: "auto", text: "grid" }];
const earlier = {
  "docs/qrspi/7/questions.md": "## Research questions\n- a\n## Questions for the reviewer\nNone\n",
  "docs/qrspi/7/research.md": "## Findings\n- a (`x.md`)\n## Constraints\n- c\n## Open points\nNone\n",
};
// Earlier artifacts with their required headings, so the check reaches review.md.
const stub = (p) => Object.values(REQUIRED).find((r) => p.endsWith(`/${r.file}`))?.headings.map((h) => `## ${h}\n- x (\`a.md\`)\n`).join("") ?? null;
const check = (review) =>
  checkPhase({ phase: "review", issueNumber: 7, criteria, changedFiles: ["docs/qrspi/7/review.md"], read: (p) => (p === "docs/qrspi/7/review.md" ? review : earlier[p] ?? stub(p)) });

test("AC-1: review is a phase after Implement, with its prompt, label and the strongest model at high effort", () => {
  assert.equal(PHASES.at(-1), "review");
  assert.equal(PHASES.indexOf("review"), PHASES.indexOf("implement") + 1);
  assert.match(read("../phases/review.md"), /<!-- untrusted-input-rule -->/);
  assert.match(read("./lib.mjs"), /"phase:review"/);
  assert.ok(MODEL_KEYS.includes("review"));
  assert.deepEqual(resolveModel(loadModels().models, "review"), { model: "opus", effort: "high", subagentModel: "", defaultModel: "sonnet" });
});

test("AC-2: review.md must tag every finding and mark every AC met or unmet with evidence", () => {
  assert.deepEqual(REQUIRED.review.headings, ["Findings", "Acceptance criteria"]);
  const ok = check(fx("clean"));
  assert.ok(!ok.errors.some((e) => e.startsWith("review.md")), ok.errors.join("\n"));
  const bad = check("## Findings\n- the tags page is slow\n- **blocking**: no reference here\n## Acceptance criteria\n- AC-1: met\n");
  const errs = bad.errors.filter((e) => e.startsWith("review.md")).join("\n");
  assert.match(errs, /isn't tagged \*\*blocking\*\* or \*\*non-blocking\*\*/);
  assert.match(errs, /finding has no file reference/);
  assert.match(errs, /AC-1 needs evidence/);
  assert.match(errs, /AC-2 isn't marked met or unmet/);
});

test("AC-4: clean goes ready; blocking goes back once; blocking again or serious stops the story", () => {
  assert.equal(decideReview({ reviewMd: fx("clean") }).action, "ready");
  const back = decideReview({ reviewMd: fx("blocking") });
  assert.equal(back.action, "back");
  assert.equal(back.problems.length, 2); // the blocking finding and the unmet AC-1
  assert.match(backNotes(back.problems), /Fix exactly these[\s\S]*src\/lib\/tags\.ts:30[\s\S]*AC-1 unmet/);
  assert.match(backNotes(back.problems), /don't redo them, run its checkpoint once/); // #29
  assert.equal(decideReview({ reviewMd: fx("blocking"), priorBlocking: 1 }).action, "blocked");
  assert.equal(decideReview({ reviewMd: fx("serious") }).action, "blocked");
});

test("AC-3: the prompt runs the built-in bug pass and a story pass for scope and weakened tests", () => {
  const prompt = read("../phases/review.md");
  assert.match(prompt, /\/code-review high \{\{PR\}\} --comment/);
  assert.match(prompt, /scope/i);
  assert.match(prompt, /weaken/i);
  assert.match(prompt, /## Blocking means/);
  const phase = read("./phase.mjs");
  assert.match(phase, /decideReview\(/);
  assert.match(phase, /dispatch\(\{ issue: n, phase: "review" \}\)/);
});

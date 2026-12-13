// node --test "scripts/**/*.test.mjs"  (S-54: the Review phase)
import "./test-env.mjs";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { test } from "node:test";
import { checkPhase, REQUIRED } from "./check-phase.mjs";
import { backComment, backMarker, backNotes, blockedComment, decideReview, DEFAULT_REVIEW_ROUNDS, readReview, reviewHistory, STOPPED_MARKER } from "./decide-review.mjs";
import { loadConfig, validateConfig } from "./config.mjs";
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

test("AC-4: clean goes ready; blocking goes back; a stop rule or a serious finding stops the story", () => {
  assert.equal(decideReview({ reviewMd: fx("clean") }).action, "ready");
  const back = decideReview({ reviewMd: fx("blocking") });
  assert.equal(back.action, "back");
  assert.equal(back.problems.length, 2); // the blocking finding and the unmet AC-1
  assert.match(backNotes(back.problems), /Fix exactly these[\s\S]*src\/lib\/tags\.ts:30[\s\S]*AC-1 unmet/);
  assert.match(backNotes(back.problems), /don't redo them, run its checkpoint once/); // #29
  // #26: "blocking again" now means a stop rule fired; with reviewRounds 1 that is the old one-round rule.
  assert.equal(decideReview({ reviewMd: fx("blocking"), history: [{ count: 2, problems: [] }], maxRounds: 1 }).action, "blocked");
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

// ---- #26: Review self-corrects until it stops making progress ----

/** A review.md with `n` blocking findings (and every AC met), plus any extra finding lines. */
const reviewWith = (n, extra = []) =>
  `# Review: #7\n\n## Findings\n${[...Array.from({ length: n }, (_, i) => `- **blocking** (\`src/a.ts:${i + 1}\`): bug ${i + 1}.`), ...extra].join("\n") || "None"}\n\n## Acceptance criteria\n- AC-1: met: test "counts".\n- AC-2: met: test "grid".\n`;

/** Run Review over a list of reviews, the way phase.mjs does: each "back" leaves its marker comment. */
function loop(reviews, maxRounds) {
  const comments = [];
  const verdicts = [];
  for (const md of reviews) {
    const v = decideReview({ reviewMd: md, history: reviewHistory(comments), maxRounds });
    verdicts.push(v);
    if (v.action === "back") comments.push({ body: backComment(v, "[review.md](x)") });
    else break;
  }
  return verdicts;
}

test("review self-corrects up to 3 rounds", () => {
  assert.equal(DEFAULT_REVIEW_ROUNDS, 3);
  // Fewer problems every round: back three times, then the fourth blocking review stops.
  const v = loop([reviewWith(4), reviewWith(3), reviewWith(2), reviewWith(1)]);
  assert.deepEqual(v.map((x) => x.action), ["back", "back", "back", "blocked"]);
  assert.deepEqual(v.map((x) => x.round), [1, 2, 3, 3]);
  assert.equal(v[3].rule, "max rounds");
  // A clean review after two fixes passes.
  assert.deepEqual(loop([reviewWith(2), reviewWith(1), reviewWith(0)]).map((x) => x.action), ["back", "back", "ready"]);
});

test("reviewRounds sets the maximum: missing means 3, 1 is the old one-round rule", () => {
  assert.equal(loadConfig({ text: null }).reviewRounds, 3);
  assert.equal(loadConfig({ text: JSON.stringify({ reviewRounds: 1 }) }).reviewRounds, 1);
  for (const bad of [0, 11, 2.5, "3"]) assert.deepEqual(validateConfig({ reviewRounds: bad }), ["reviewRounds must be a whole number from 1 to 10"], String(bad));
  assert.deepEqual(loop([reviewWith(2), reviewWith(1)], 1).map((x) => [x.action, x.rule]), [["back", ""], ["blocked", "max rounds"]]);
});

test("no progress stops the loop", () => {
  const same = loop([reviewWith(2), reviewWith(2)]);
  assert.deepEqual(same.map((x) => [x.action, x.rule]), [["back", ""], ["blocked", "no progress"]]);
  assert.deepEqual(loop([reviewWith(1), reviewWith(3)]).at(-1).rule, "no progress");
  // Unmet ACs count as problems too.
  const unmet = reviewWith(1).replace('- AC-2: met: test "grid".', "- AC-2: unmet: no grid test (`tests/grid.test.ts:1`).");
  assert.equal(decideReview({ reviewMd: unmet, history: [{ count: 2, problems: [] }] }).rule, "no progress");
});

test("a serious finding still stops the story on its first review", () => {
  const v = decideReview({ reviewMd: fx("serious") });
  assert.deepEqual([v.action, v.rule, v.round], ["blocked", "serious", 0]);
});

test("needs-owner stops immediately", () => {
  const md = reviewWith(1, ["- **blocking, needs-owner** (`docs/qrspi/7/design.md:12`): AC-2 asks for 6 columns, the approved design says 4."]);
  assert.deepEqual(readReview(md).needsOwner.length, 1);
  const v = decideReview({ reviewMd: md });
  assert.deepEqual([v.action, v.rule], ["blocked", "needs-owner"]);
  // check-phase accepts the tag; the prompt defines it.
  const ok = check(md);
  assert.ok(!ok.errors.some((e) => e.startsWith("review.md")), ok.errors.join("\n"));
  const prompt = read("../phases/review.md");
  assert.match(prompt, /\*\*blocking, needs-owner\*\*/);
  assert.match(prompt, /contradicts another/);
  assert.match(prompt, /outside the story's scope/);
  assert.match(prompt, /product decision/);
});

test("every back-to-Implement comment states round k of N and the problem count before and after", () => {
  const [first, second] = loop([reviewWith(3), reviewWith(1), reviewWith(0)]);
  const c1 = backComment(first, "[review.md](x)");
  assert.match(c1, /round 1 of 3, 3 blocking problems \(the first review\)/);
  const c2 = backComment(second, "[review.md](x)");
  assert.match(c2, /round 2 of 3, blocking problems 3 at the last review, 1 now/);
  assert.match(c2, /src\/a\.ts:1/);
});

test("notes carry earlier rounds", () => {
  const comments = [];
  for (const md of [reviewWith(3), reviewWith(2)]) {
    const v = decideReview({ reviewMd: md, history: reviewHistory(comments) });
    comments.push({ body: backComment(v, "x") });
  }
  const history = reviewHistory(comments);
  assert.deepEqual(history.map((r) => r.count), [3, 2]);
  const v = decideReview({ reviewMd: reviewWith(1), history });
  const notes = backNotes(v.problems, history.map((r) => r.problems));
  assert.match(notes, /Fix exactly these:?[\s\S]*bug 1/);
  // Round 1 found 3 problems and round 2 found 2; both lists reach round 3's Implement run.
  const earlier = notes.slice(notes.indexOf("Earlier review rounds"));
  assert.match(earlier, /keep them fixed/);
  assert.match(earlier, /Round 1:\n(- [^\n]*\n){2}- \*\*blocking\*\* \(`src\/a\.ts:3`\): bug 3\.\nRound 2:\n(- [^\n]*\n)- \*\*blocking\*\* \(`src\/a\.ts:2`\): bug 2\.$/);
  // The first round has no earlier rounds to carry.
  assert.doesNotMatch(backNotes(v.problems), /Earlier review rounds/);
});

test("the blocked comment names the stop rule that fired (one test per rule), needs-owner first", () => {
  const link = "[review.md](x)";
  const serious = blockedComment(decideReview({ reviewMd: fx("serious") }), link, "owner");
  assert.match(serious, /^<!-- factory-review:stopped -->Action needed: @owner, \*\*Review stopped this story\*\*/);
  assert.match(serious, /Stop rule: `serious`/);
  const owner = reviewWith(1, ["- **blocking, needs-owner** (`docs/qrspi/7/design.md:12`): AC-2 contradicts the design."]);
  const no = blockedComment(decideReview({ reviewMd: owner }), link, "owner");
  assert.match(no, /Stop rule: `needs-owner`/);
  assert.ok(no.indexOf("Needs your decision:") < no.indexOf("Other blocking problems:"));
  assert.ok(no.indexOf("AC-2 contradicts") < no.indexOf("bug 1"));
  assert.match(no, /comment `\/revise <your decision>`/);
  const max = loop([reviewWith(2), reviewWith(1)], 1).at(-1);
  assert.match(blockedComment(max, link, "owner"), /Stop rule: `max rounds`, Implement has had 1 fix round and blocking problems remain/);
  const stuck = loop([reviewWith(2), reviewWith(2)]).at(-1);
  assert.match(blockedComment(stuck, link, "owner"), /Stop rule: `no progress`, the last fix round didn't help: 2 blocking problems at the review before, 2 now/);
});

test("revise resets the round budget", () => {
  const back = (count) => ({ body: backMarker(count, [`- **blocking** (\`a.ts:${count}\`): x`]) });
  assert.equal(reviewHistory([back(3), back(2), back(1)]).length, 3);
  // After a stop and the owner's /revise, the count starts again.
  assert.deepEqual(reviewHistory([back(3), back(2), back(1), { body: `${STOPPED_MARKER}Action needed` }, { body: "/revise use the shared helper" }]), []);
  assert.deepEqual(reviewHistory([back(3), { body: "/revise try again" }, back(2)]).map((r) => r.count), [2]);
  const v = decideReview({ reviewMd: reviewWith(1), history: reviewHistory([back(3), back(2), back(1), { body: "/revise x" }]) });
  assert.deepEqual([v.action, v.round], ["back", 1]);
  // Comments from before #26 still count as rounds; their stop comment resets.
  const legacyBack = { body: "<!-- factory-review:blocking -->**Review found blocking problems**" };
  const legacyStop = { body: "<!-- factory-review:blocking -->Action needed: @o, **Review stopped this story**" };
  assert.deepEqual(reviewHistory([legacyBack]), [{ count: null, problems: [] }]);
  assert.deepEqual(reviewHistory([legacyBack, legacyStop]), []);
  // A legacy round has no count, so it can't trip "no progress".
  assert.equal(decideReview({ reviewMd: reviewWith(2), history: [{ count: null, problems: [] }] }).action, "back");
});

test("phase.mjs reads the rounds from the story and the limit from the config", () => {
  const phase = read("./phase.mjs");
  assert.match(phase, /reviewHistory\(comments\)/);
  assert.match(phase, /maxRounds: loadConfig\(\)\.reviewRounds/);
  assert.match(phase, /backNotes\(verdict\.problems, history\.map\(\(r\) => r\.problems\)\)/);
  assert.match(phase, /blockedComment\(verdict/);
});

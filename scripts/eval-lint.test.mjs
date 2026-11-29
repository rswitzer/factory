// node --test "scripts/**/*.test.mjs"  (#25: the story linter's AI judge, its evals and their CI wiring)
import "./test-env.mjs";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { readFileSync } from "node:fs";
import { test } from "node:test";
import { MAX_FALSE_REJECT, MIN_CATCH, DEFAULT_CASES, report, runEval, validateCases } from "./eval-lint.mjs";
import { evalsNeeded, lintEntry } from "./lint-eval-needed.mjs";
import { validateModels } from "./phase-model.mjs";

const cases = JSON.parse(readFileSync(DEFAULT_CASES, "utf8"));
const read = (rel) => readFileSync(new URL(rel, import.meta.url), "utf8");

/** A model that gets a chosen number of vague cases and provable cases wrong. */
function modelWith({ missVague = 0, rejectProvable = 0 }) {
  const wrong = new Set([...cases.filter((c) => c.label === "vague").slice(0, missVague), ...cases.filter((c) => c.label === "provable").slice(0, rejectProvable)].map((c) => c.text));
  return async (criteria) =>
    criteria.map((c) => {
      const label = cases.find((x) => x.text === c.text).label;
      const verdict = wrong.has(c.text) ? (label === "vague" ? "provable" : "vague") : label;
      return { id: c.id, verdict, reason: "r", suggestion: verdict === "vague" ? "s" : "" };
    });
}

test("evals/lint: at least 40 labeled criteria, both labels, some real ones from past stories", () => {
  assert.deepEqual(validateCases(cases), []);
  assert.ok(cases.length >= 40, `${cases.length} cases`);
  assert.ok(cases.filter((c) => c.label === "vague").length >= 20);
  assert.ok(cases.filter((c) => c.label === "provable").length >= 20);
  assert.ok(cases.filter((c) => c.source.startsWith("real")).length >= 10, "needs real criteria from past stories");
  assert.equal(new Set(cases.map((c) => c.text)).size, cases.length, "duplicate criteria");
  assert.ok(validateCases([{ text: "x", label: "maybe" }]).length);
});

test("eval script: a perfect model passes; thresholds are 95% of vague caught and at most 10% of provable rejected", async () => {
  assert.equal(MIN_CATCH, 0.95);
  assert.equal(MAX_FALSE_REJECT, 0.1);
  const perfect = await runEval(cases, { judge: modelWith({}), batch: 7 });
  assert.equal(perfect.pass, true);
  assert.equal(perfect.total, cases.length);
  assert.equal(perfect.catchRate, 1);
  assert.match(report(perfect), /Lint evals: pass/);
});

test("eval script: fails below 95% caught, and above 10% false rejects", async () => {
  const vague = cases.filter((c) => c.label === "vague").length;
  const provable = cases.filter((c) => c.label === "provable").length;
  const missOne = await runEval(cases, { judge: modelWith({ missVague: 1 }) });
  assert.equal(missOne.pass, (vague - 1) / vague >= 0.95, "one miss in 22 is 95.5%");
  const missTwo = await runEval(cases, { judge: modelWith({ missVague: 2 }) });
  assert.equal(missTwo.pass, false);
  assert.match(report(missTwo, { markdown: true }), /\*\*Lint evals: FAIL\*\*[\s\S]*missed vague:/);
  const rejectOk = await runEval(cases, { judge: modelWith({ rejectProvable: Math.floor(provable * 0.1) }) });
  assert.equal(rejectOk.pass, true);
  const rejectTooMany = await runEval(cases, { judge: modelWith({ rejectProvable: Math.floor(provable * 0.1) + 1 }) });
  assert.equal(rejectTooMany.pass, false);
  assert.match(report(rejectTooMany), /rejected provable:/);
});

test("eval script CLI exits 1 when the model can't be reached", () => {
  const r = spawnSync(process.execPath, [new URL("./eval-lint.mjs", import.meta.url).pathname], { env: { ...process.env, PATH: "/nonexistent" }, encoding: "utf8" });
  assert.equal(r.status, 1);
  assert.match(r.stdout, /Lint evals: FAIL/);
});

test("ci runs the evals when the lint prompt or the `lint` model changes, and not otherwise", () => {
  const models = (lint) => JSON.stringify({ default: { model: "sonnet" }, ...(lint ? { lint } : {}) });
  assert.equal(evalsNeeded({ changed: ["scripts/lint-prompt.md"], baseModels: models({ model: "haiku" }), headModels: models({ model: "haiku" }) }), true);
  assert.equal(evalsNeeded({ changed: ["scripts/models.json"], baseModels: models({ model: "haiku" }), headModels: models({ model: "sonnet" }) }), true);
  assert.equal(evalsNeeded({ changed: ["evals/lint/criteria.json"], baseModels: models({ model: "haiku" }), headModels: models({ model: "haiku" }) }), true);
  // Another phase's model changing doesn't matter.
  assert.equal(evalsNeeded({ changed: ["scripts/models.json"], baseModels: JSON.stringify({ default: { model: "sonnet" }, plan: { model: "sonnet" }, lint: { model: "haiku" } }), headModels: JSON.stringify({ default: { model: "sonnet" }, plan: { model: "opus" }, lint: { model: "haiku" } }) }), false);
  assert.equal(evalsNeeded({ changed: ["docs/factory.md", "scripts/route.mjs"], baseModels: models({ model: "haiku" }), headModels: models({ model: "haiku" }) }), false);
  assert.equal(lintEntry("{ bad"), "");
  assert.equal(lintEntry(models({ model: "haiku" })), '{"model":"haiku"}');
});

test("workflows: ci runs the evals on that trigger, canary posts them to the pinned issue, route and canary have the CLI and token", () => {
  const ci = read("../.github/workflows/ci.yml");
  assert.match(ci, /node scripts\/lint-eval-needed\.mjs/);
  assert.match(ci, /if: steps\.lint-evals\.outputs\.needed == 'true'[\s\S]*node scripts\/eval-lint\.mjs/);
  const canary = read("canary.mjs");
  assert.match(canary, /runLintEvals\(\)/);
  assert.match(canary, /comment\(n, evals\.pass/, "the eval result goes to the pinned results issue");
  for (const f of ["factory.yml", "canary.yml"]) {
    const yml = read(`../.github/workflows/${f}`);
    assert.match(yml, /npm install --global --no-audit --no-fund @anthropic-ai\/claude-code@\d+\.\d+\.\d+\n/, `${f}: exact CLI version`);
    assert.match(yml, /CLAUDE_CODE_OAUTH_TOKEN: \$\{\{ secrets\.CLAUDE_CODE_OAUTH_TOKEN \}\}/, f);
  }
  assert.match(read("../.github/workflows/factory.yml"), /Install the Claude CLI for the story linter[\s\S]*- id: route/);
});

test("models.json: the `lint` key is valid, an alias, and the smallest tier", () => {
  const models = JSON.parse(read("./models.json"));
  assert.deepEqual(validateModels(models), []);
  assert.equal(models.lint.model, "haiku");
});

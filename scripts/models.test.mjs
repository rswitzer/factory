// node --test "scripts/**/*.test.mjs"  (S-41, #90: per-phase models)
import "./test-env.mjs";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { fallbackModel, modelLine } from "./lib.mjs";
import { BUILT_IN, DEFAULT_PATH, loadModels, resolveModel, validateModels } from "./phase-model.mjs";

const CLI = new URL("./phase-model.mjs", import.meta.url).pathname;
const shipped = JSON.parse(readFileSync(DEFAULT_PATH, "utf8"));

test("models.json: the shipped config is valid and as decided", () => {
  assert.deepEqual(validateModels(shipped), []);
  const model = (k) => shipped[k].model;
  assert.equal(model("default"), "sonnet");
  for (const k of ["questions", "research", "plan", "implement"]) assert.equal(model(k), "sonnet", k);
  for (const k of ["design", "structure", "review"]) assert.equal(model(k), "opus", k);
  assert.equal(shipped.review.effort, "high");
  assert.equal(model("research_subagent"), "haiku");
  // Aliases only, so the file doesn't go stale with version changes.
  for (const [k, v] of Object.entries(shipped)) assert.match(v.model, /^(opus|sonnet|haiku|fable)$/, k);
});

test("validateModels: unknown phase, missing default, non-string model fail", () => {
  assert.match(validateModels({ ...shipped, deploy: { model: "opus" } }).join(), /unknown key "deploy"/);
  const { default: _, ...noDefault } = shipped;
  assert.match(validateModels(noDefault).join(), /needs a "default" entry/);
  assert.match(validateModels({ ...shipped, plan: { model: 4 } }).join(), /"plan"\.model must be a non-empty string/);
  assert.match(validateModels({ ...shipped, plan: "sonnet" }).join(), /"plan" must be an object/);
  assert.match(validateModels({ ...shipped, plan: { model: "opus", effort: "huge" } }).join(), /effort must be one of/);
  assert.match(validateModels([]).join(), /must be a JSON object/);
});

test("resolveModel: every phase, and an unknown phase falls back to default", () => {
  const expect = { questions: "sonnet", research: "sonnet", design: "opus", structure: "opus", plan: "sonnet", implement: "sonnet", review: "opus" };
  for (const [phase, model] of Object.entries(expect)) assert.equal(resolveModel(shipped, phase).model, model, phase);
  assert.equal(resolveModel(shipped, "review").effort, "high");
  assert.equal(resolveModel(shipped, "plan").effort, "");
  assert.equal(resolveModel(shipped, "nope").model, "sonnet");
  assert.equal(resolveModel(shipped, "research_subagent").model, "sonnet"); // not a phase
  assert.equal(resolveModel({ default: { model: "haiku" } }, "structure").model, "haiku");
  assert.equal(execFileSync(process.execPath, [CLI, "plan"], { encoding: "utf8" }).trim(), "sonnet");
  assert.equal(execFileSync(process.execPath, [CLI, "structure"], { encoding: "utf8" }).trim(), "opus");
});

test("resolveModel: research gets the sub-agent model, other phases don't", () => {
  assert.equal(resolveModel(shipped, "research").subagentModel, "haiku");
  assert.equal(resolveModel(shipped, "implement").subagentModel, "");
  const cli = JSON.parse(execFileSync(process.execPath, [CLI, "research", "--json"], { encoding: "utf8" }));
  assert.deepEqual(cli, { model: "sonnet", effort: "", subagentModel: "haiku", defaultModel: "sonnet" });
});

test("loadModels: missing or malformed file gives the built-in default and a warning, exit 0", () => {
  const dir = mkdtempSync(join(tmpdir(), "models-"));
  const missing = loadModels(join(dir, "none.json"));
  assert.equal(missing.models, BUILT_IN);
  assert.match(missing.warning, /not found/);
  writeFileSync(join(dir, "bad.json"), "{ not json");
  assert.match(loadModels(join(dir, "bad.json")).warning, /could not be read/);
  writeFileSync(join(dir, "invalid.json"), JSON.stringify({ plan: { model: "opus" } }));
  assert.match(loadModels(join(dir, "invalid.json")).warning, /is invalid/);
  const out = execFileSync(process.execPath, [CLI, "structure", "--config", join(dir, "bad.json")], { encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] });
  assert.equal(out.trim(), BUILT_IN.default.model);
});

test("modelLine: the line every factory comment ends with", () => {
  assert.equal(modelLine({ model: "opus", effort: "high" }), "Model: `opus` (effort `high`)");
  assert.equal(modelLine({ model: "sonnet" }), "Model: `sonnet`");
  assert.equal(modelLine({}), "");
});

test("fallbackModel: only a failed Claude step on a non-default model retries on the default", () => {
  assert.equal(fallbackModel({ outcome: "failure", model: "opus", defaultModel: "sonnet" }), "sonnet");
  assert.equal(fallbackModel({ outcome: "success", model: "opus", defaultModel: "sonnet" }), "");
  assert.equal(fallbackModel({ outcome: "failure", model: "sonnet", defaultModel: "sonnet" }), "");
  assert.equal(fallbackModel({ outcome: "", model: "opus", defaultModel: "sonnet" }), "");
});

test("factory.yml: every Claude action step passes --model (and --effort), and Research's sub-agent model", () => {
  const yml = readFileSync(new URL("../.github/workflows/factory.yml", import.meta.url), "utf8");
  // Split into steps at "- name:" / "- uses:" lines and keep the Claude action steps.
  const steps = yml.split(/\n(?=\s+- (?:name|uses):)/).filter((s) => /uses:\s*anthropics\/claude-code-action@/.test(s));
  assert.ok(steps.length >= 1, "no Claude action step found");
  for (const step of steps) {
    assert.match(step, /claude_args:[\s\S]*--model \$\{\{ steps\.prep\.outputs\.model \}\}/, step.split("\n")[0]);
    assert.match(step, /steps\.prep\.outputs\.effort/, "effort is not passed");
    assert.match(step, /CLAUDE_CODE_SUBAGENT_MODEL: \$\{\{ steps\.prep\.outputs\.subagent_model \}\}/);
    assert.match(step, /CLAUDE_CODE_SUBAGENT_MODEL_FORCE:/);
  }
});

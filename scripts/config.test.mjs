// node --test scripts/config.test.mjs  (#100: project settings)
import "./test-env.mjs";
import assert from "node:assert/strict";
import { test } from "node:test";
import { DEFAULTS, fullGate, loadConfig, matchGlob, validateConfig } from "./config.mjs";

test("config: a missing file means the defaults (npm gates, src/** as pages)", () => {
  const c = loadConfig({ text: null });
  assert.deepEqual(c, DEFAULTS);
  assert.equal(fullGate(c), "npm run check --if-present && npm run lint --if-present && npm run build --if-present && npm run test --if-present");
});

test("config: values merge over the defaults; gates merge one by one", () => {
  const c = loadConfig({ text: JSON.stringify({ gates: { test: "npm test" }, pagesGlob: "app/**", canary: { allowedHosts: ["docs.example.dev"] } }) });
  assert.equal(c.gates.test, "npm test");
  assert.equal(c.gates.build, "npm run build --if-present");
  assert.equal(c.pagesGlob, "app/**");
  assert.deepEqual(c.canary, { dir: ".github/factory/canary", allowedHosts: ["docs.example.dev"] });
});

test("config: an invalid file throws with every problem", () => {
  assert.throws(() => loadConfig({ text: "{" }), /not valid JSON/);
  const errs = validateConfig({ gates: { deploy: "x", build: "" }, colour: 1, projectChecks: [{ pattern: "*.css" }] });
  assert.deepEqual(errs, ['unknown key "colour"', "gates.deploy: only check, lint, build, test", "gates.build must be a non-empty command", "projectChecks must be a list of { pattern, command }"]);
  assert.throws(() => loadConfig({ text: JSON.stringify({ baseBranch: "a b" }) }), /baseBranch must be a branch name/);
});

test("matchGlob: ** spans folders, * doesn't", () => {
  assert.equal(matchGlob("src/**", "src/pages/index.html"), true);
  assert.equal(matchGlob("src/**", "docs/x.md"), false);
  assert.equal(matchGlob("src/*.ts", "src/a/b.ts"), false);
  assert.equal(matchGlob("**/*.css", "src/styles/tokens.css"), true);
});

test("config: reviewRounds is 3 when the key is missing, and a whole number from 1 to 10 when set (#26)", () => {
  assert.equal(loadConfig({ text: null }).reviewRounds, 3);
  assert.equal(loadConfig({ text: "{}" }).reviewRounds, 3);
  assert.equal(loadConfig({ text: JSON.stringify({ pagesGlob: "app/**" }) }).reviewRounds, 3);
  assert.equal(loadConfig({ text: JSON.stringify({ reviewRounds: 1 }) }).reviewRounds, 1);
  assert.equal(loadConfig({ text: JSON.stringify({ reviewRounds: 10 }) }).reviewRounds, 10);
  for (const bad of [0, 11, -1, 2.5, "3", null, true]) {
    assert.deepEqual(validateConfig({ reviewRounds: bad }), ["reviewRounds must be a whole number of fix rounds from 1 to 10"], JSON.stringify(bad));
  }
  assert.throws(() => loadConfig({ text: JSON.stringify({ reviewRounds: 0 }) }), /reviewRounds must be a whole number/);
});

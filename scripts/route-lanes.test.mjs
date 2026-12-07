// node --test "scripts/**/*.test.mjs"  (#37: which concurrency group a route job waits in)
// GitHub keeps one waiting run per group and cancels the older one. A run about one story must not
// share a group with events on other issues, and the picker's runs must still take turns (S-46).
import "./test-env.mjs";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { test } from "node:test";

const yml = readFileSync(new URL("../.github/workflows/factory.yml", import.meta.url), "utf8");

/** The route job's `concurrency.group` expression, without the `${{ }}`. */
function routeGroupExpression() {
  const route = yml.slice(yml.indexOf("\n  route:\n"), yml.indexOf("\n  phase:\n"));
  const m = /\n {4}concurrency:\n {6}group: >-\n((?: {8}.*\n)+) {6}cancel-in-progress: false\n/.exec(route);
  assert.ok(m, "the route job has no folded concurrency.group");
  const text = m[1].replace(/\s+/g, " ").trim();
  assert.match(text, /^\$\{\{ .* \}\}$/, "the group is one expression");
  return text.slice(3, -2).trim();
}

/**
 * Work the expression out for an event. It uses only ==, &&, ||, property reads and format() with one
 * {0}, which mean the same in JavaScript once a missing property reads as "" (as it does on GitHub).
 */
function groupFor(github) {
  const expr = routeGroupExpression();
  assert.doesNotMatch(expr, /[^\w\s.'(){}|&=,-]/, "the group expression uses something this test can't work out");
  const lenient = (o) => new Proxy(o, { get: (t, k) => (t[k] && typeof t[k] === "object" ? lenient(t[k]) : (t[k] ?? "")) });
  const format = (pattern, value) => pattern.replace("{0}", String(value));
  return new Function("github", "format", `return (${expr.replace(/==/g, "===")});`)(lenient({ event: {}, ...github }), format);
}

test("a phase dispatch waits in its own story's group, so events on other issues can't cancel it", () => {
  assert.equal(groupFor({ event_name: "workflow_dispatch", event: { inputs: { issue: "188", phase: "structure" } } }), "factory-route-188");
  assert.equal(groupFor({ event_name: "workflow_dispatch", event: { inputs: { issue: "189", phase: "plan" } } }), "factory-route-189");
});

test("the owner's /approve or /revise waits in the group of the issue it is on", () => {
  assert.equal(groupFor({ event_name: "issue_comment", event: { issue: { number: 188 }, comment: { body: "/approve" } } }), "factory-route-188");
});

test("every run that can pick a story still shares one group, so two can't pick at once", () => {
  // Labels, a merged PR and a dispatch with no issue all reach the picker (scripts/route.mjs).
  assert.equal(groupFor({ event_name: "issues", event: { issue: { number: 191 }, label: { name: "ready" } } }), "factory-route");
  assert.equal(groupFor({ event_name: "issues", event: { issue: { number: 192 }, label: { name: "autopilot" } } }), "factory-route");
  assert.equal(groupFor({ event_name: "pull_request", event: { pull_request: { number: 200, merged: true } } }), "factory-route");
  assert.equal(groupFor({ event_name: "workflow_dispatch", event: { inputs: { issue: "", phase: "" } } }), "factory-route");
  assert.equal(groupFor({ event_name: "workflow_dispatch", event: {} }), "factory-route");
});

test("the groups that leave the picker's lane never pick a story", () => {
  // If route.mjs ever picks on a dispatch that names an issue, or on a comment, the lanes above stop being safe.
  const src = readFileSync(new URL("./route.mjs", import.meta.url), "utf8");
  const comment = src.slice(src.indexOf('} else if (name === "issue_comment") {'));
  assert.ok(comment.length > 100 && !/\bpick\(/.test(comment), "the issue_comment branch calls the picker");
  assert.match(src, /else if \(i\.issue && i\.phase\) emit\(/);
  assert.match(src, /else pick\("dispatch without an issue"\);/);
});

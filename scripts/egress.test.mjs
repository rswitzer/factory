// node --test "scripts/**/*.test.mjs"  (S-58, prepared: the allow list and the audit check)
import "./test-env.mjs";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { test } from "node:test";
import { allowList, reportEndpoints, uncovered } from "./egress.mjs";

const audit = JSON.parse(readFileSync(new URL("./fixtures/egress/audit.json", import.meta.url), "utf8"));

test("AC-2: the allow list has the required hosts", () => {
  const list = allowList();
  for (const h of ["registry.npmjs.org", "github.com", "api.github.com", "api.anthropic.com", "playwright.azureedge.net"]) assert.ok(list.includes(`${h}:443`), h);
  assert.ok(list.every((e) => /^[\w*.-]+:\d+$/.test(e)));
});

test("AC-2: the audit check lists every endpoint the allow list misses", () => {
  assert.deepEqual(reportEndpoints(audit), ["api.anthropic.com:443", "github.com:443", "registry.npmjs.org:443", "telemetry.example.net:443"]);
  assert.deepEqual(uncovered(audit), ["telemetry.example.net:443"]);
  assert.deepEqual(uncovered(audit, [...allowList(), "*.example.net:443"]), []);
});

test("not yet: block mode waits for the audit (every job is still audit)", () => {
  for (const f of ["factory.yml", "reconcile.yml", "canary.yml", "ci.yml"]) {
    const yml = readFileSync(new URL(`../.github/workflows/${f}`, import.meta.url), "utf8");
    assert.doesNotMatch(yml, /egress-policy: block/, f);
  }
  assert.match(readFileSync(new URL("../docs/hooks.md", import.meta.url), "utf8"), /allow:workflows/);
});

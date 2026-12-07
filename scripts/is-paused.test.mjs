// node --test "scripts/**/*.test.mjs"  (S-59, #108: pause switch and runbook)
import "./test-env.mjs";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { chmodSync, existsSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { isPaused } from "./is-paused.mjs";

const CLI = new URL("./is-paused.mjs", import.meta.url).pathname;
const run = (value) => {
  const dir = mkdtempSync(join(tmpdir(), "pause-"));
  const out = join(dir, "out");
  const summary = join(dir, "summary");
  writeFileSync(out, "");
  const env = { PATH: process.env.PATH, GITHUB_OUTPUT: out, GITHUB_STEP_SUMMARY: summary };
  if (value !== undefined) env.FACTORY_PAUSED = value;
  const stdout = execFileSync(process.execPath, [CLI], { env, encoding: "utf8" });
  return { stdout, output: readFileSync(out, "utf8"), summary: existsSync(summary) ? readFileSync(summary, "utf8") : "" };
};

test("is-paused: `true` in any case pauses; anything else or unset runs; always exit 0", () => {
  for (const v of ["true", "TRUE", "True", " true "]) {
    const r = run(v);
    assert.match(r.stdout, /^paused$/m, v);
    assert.match(r.output, /paused=true/);
    assert.match(r.summary, /The factory is paused/);
  }
  for (const v of [undefined, "", "false", "yes", "1", "paused"]) {
    const r = run(v);
    assert.match(r.stdout, /^running$/m, String(v));
    assert.match(r.output, /paused=false/);
    assert.equal(r.summary, "");
  }
  assert.equal(isPaused("TrUe"), true);
  assert.equal(isPaused(undefined), false);
});

test("workflows: every job sets up the factory's Node, checks out the factory, runs the pause switch, and guards every later step", () => {
  for (const file of ["factory.yml", "reconcile.yml", "canary.yml"]) {
    const yml = readFileSync(new URL(`../.github/workflows/${file}`, import.meta.url), "utf8");
    const jobs = yml.split("\njobs:\n")[1].split(/\n(?=  [a-z][\w-]*:\n)/);
    assert.ok(jobs.length >= 1, file);
    for (const job of jobs) {
      const name = job.match(/^\s*([a-z][\w-]*):/)[1];
      const all = job.split(/\n(?=      - )/).slice(1);
      // S-53: Harden-Runner (egress audit) comes first, with no secret and no condition.
      assert.match(all[0], /name: Harden the runner\n\s+uses: step-security\/harden-runner@[0-9a-f]{40} # v\d+\.\d+\.\d+\n\s+with:\n\s+egress-policy: audit/, `${file} ${name}: Harden-Runner first`);
      // The factory's Node comes next, before any step runs node, with no condition and no secret.
      assert.match(all[1], /name: Set up the factory's Node\n\s+uses: actions\/setup-node@[0-9a-f]{40} # v\d+\.\d+\.\d+\n\s+with:\n\s+node-version: \d+\n?$/, `${file} ${name}: the factory's Node second`);
      const steps = all.slice(2);
      // #100: then it checks out this repo at the caller's pinned commit (OIDC), and does nothing else but note the factory's Node.
      assert.match(steps[0], /name: Check out the factory\n\s+run: \|[\s\S]*job_workflow_sha[\s\S]*FACTORY_DIR=\$dir[\s\S]*FACTORY_NODE=\$\(node -p process\.execPath\)/, `${file} ${name}: checkout step`);
      assert.doesNotMatch(steps[0], /\n\s+(uses|env):/, `${file} ${name}: checkout step uses no action or secret`);
      assert.match(steps[1], /name: Pause switch\n\s+id: pause[\s\S]*FACTORY_PAUSED: \$\{\{ inputs\.paused \}\}[\s\S]*"\$FACTORY_NODE" "\$FACTORY_DIR\/scripts\/is-paused\.mjs"/, `${file} ${name}: pause step`);
      for (const step of steps.slice(2)) assert.match(step, /\n\s+if: steps\.pause\.outputs\.paused != 'true'/, `${file} ${name}: unguarded step ${step.split("\n")[0]}`);
    }
  }
});

function fakeGh() {
  const dir = mkdtempSync(join(tmpdir(), "gh-paused-"));
  const log = join(dir, "gh.log");
  writeFileSync(join(dir, "gh"), `#!/bin/sh\necho "$*" >> "${log}"\necho '[]'\n`);
  chmodSync(join(dir, "gh"), 0o755);
  return { dir, calls: () => (existsSync(log) ? readFileSync(log, "utf8").trim().split("\n").filter(Boolean) : []) };
}

test("paused: the picker starts nothing and makes no gh call (stubbed gh)", () => {
  const gh = fakeGh();
  const event = join(gh.dir, "event.json");
  writeFileSync(event, JSON.stringify({ label: { name: "ready" }, issue: { number: 5, body: "", labels: [] }, sender: { login: "the-owner" } }));
  const out = join(gh.dir, "out");
  writeFileSync(out, "");
  execFileSync(process.execPath, [new URL("./route.mjs", import.meta.url).pathname], {
    env: { PATH: `${gh.dir}:${process.env.PATH}`, FACTORY_PAUSED: "true", GITHUB_REPOSITORY_OWNER: "the-owner", FACTORY_BOT: "test-factory[bot]", GITHUB_EVENT_NAME: "issues", GITHUB_EVENT_PATH: event, GITHUB_OUTPUT: out },
    stdio: "pipe",
  });
  assert.deepEqual(gh.calls(), []);
  assert.doesNotMatch(readFileSync(out, "utf8"), /issue=\d/);
});

test("paused: reconcile makes no label, comment or assignment change (stubbed gh)", () => {
  const gh = fakeGh();
  const stdout = execFileSync(process.execPath, [new URL("./reconcile.mjs", import.meta.url).pathname], {
    env: { PATH: `${gh.dir}:${process.env.PATH}`, FACTORY_PAUSED: "TRUE" },
    encoding: "utf8",
  });
  assert.match(stdout, /paused/);
  assert.deepEqual(gh.calls(), []);
});

test("runbook: the five sections and their commands", () => {
  const md = readFileSync(new URL("../docs/runbook.md", import.meta.url), "utf8");
  for (const h of ["## Pause and resume the factory", "## Roll back the site", "## Recover a stuck story", "## Rotate CLAUDE_CODE_OAUTH_TOKEN and the App key", "## Revert a bad merge"]) {
    assert.ok(md.includes(h), h);
  }
  for (const cmd of [
    "gh variable set FACTORY_PAUSED --body true",
    "gh variable delete FACTORY_PAUSED",
    "gh run cancel <run-id>",
    "gh workflow run deploy.yml -f ref=<sha>",
    "gh workflow run factory.yml -f issue=<n> -f phase=",
    "claude setup-token",
    "gh secret set CLAUDE_CODE_OAUTH_TOKEN",
    "gh secret set FACTORY_APP_PRIVATE_KEY",
    "git revert -m 1 <merge-sha>",
  ]) {
    assert.ok(md.includes(cmd), cmd);
  }
  assert.match(md, /A run that's already going is \*\*not\*\* cancelled/);
});

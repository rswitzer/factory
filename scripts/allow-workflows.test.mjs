// node --test "scripts/**/*.test.mjs"  (S-56: allow:workflows stories)
import "./test-env.mjs";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { chmodSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { check } from "../hooks/guard.mjs";
import { isOpenWorkflow, labelGrantedByOwner, refuseReason } from "./allow-workflows.mjs";
import { protectedViolations } from "./check-protected-paths.mjs";
import { workflowProblems } from "./check-workflow-changes.mjs";
import { pickNext } from "./next-story.mjs";

const read = (p) => readFileSync(new URL(p, import.meta.url), "utf8");
const ev = (event, login) => ({ event, label: { name: "allow:workflows" }, actor: { login } });

test("AC-1: the label counts only when the owner added it (and it wasn't removed since)", () => {
  assert.equal(labelGrantedByOwner([ev("labeled", "the-owner")], "the-owner"), true);
  assert.equal(labelGrantedByOwner([ev("labeled", "a-collaborator")], "the-owner"), false);
  assert.equal(labelGrantedByOwner([ev("labeled", "the-owner"), ev("unlabeled", "the-owner"), ev("labeled", "someone")], "the-owner"), false);
  assert.equal(labelGrantedByOwner([ev("labeled", "test-factory[bot]")], "the-owner"), false);
  assert.equal(labelGrantedByOwner([], "the-owner"), false);
});

test("AC-1: the router removes allow:workflows added by anyone else", () => {
  const dir = mkdtempSync(join(tmpdir(), "route-wf-"));
  const log = join(dir, "gh.log");
  writeFileSync(join(dir, "gh"), `#!/bin/sh\necho "$*" >> "${log}"\necho '[]'\n`);
  chmodSync(join(dir, "gh"), 0o755);
  const event = join(dir, "event.json");
  writeFileSync(event, JSON.stringify({ action: "labeled", label: { name: "allow:workflows" }, issue: { number: 9, labels: [] }, sender: { login: "a-collaborator" }, repository: { owner: { login: "the-owner" } } }));
  writeFileSync(join(dir, "out"), "");
  execFileSync(process.execPath, [new URL("./route.mjs", import.meta.url).pathname], { env: { PATH: `${dir}:${process.env.PATH}`, GITHUB_REPOSITORY_OWNER: "the-owner", FACTORY_BOT: "test-factory[bot]", GITHUB_EVENT_NAME: "issues", GITHUB_EVENT_PATH: event, GITHUB_OUTPUT: join(dir, "out") }, stdio: "pipe" });
  const calls = readFileSync(log, "utf8");
  assert.match(calls, /issue edit 9 --remove-label allow:workflows/);
  assert.match(calls, /issue comment 9 --body `allow:workflows` was removed: only the repo owner can add it/);
});

test("AC-2: with the label the guard opens the project's workflows; the factory's callers, hook config and settings stay closed", () => {
  const env = { PHASE: "implement", ISSUE: "7", ALLOW_WORKFLOWS: "1" };
  const edit = (file_path) => check({ tool: "Edit", input: { file_path, old_string: "a", new_string: "b" }, env });
  assert.equal(edit(".github/workflows/deploy.yml"), null);
  for (const f of [".github/workflows/factory.yml", ".github/workflows/reconcile.yml", ".github/factory.config.json", "hooks/hooks.json", ".claude/settings.json", ".npmrc"]) assert.equal(edit(f)?.rule, "protected-paths", f);
  const without = check({ tool: "Edit", input: { file_path: ".github/workflows/deploy.yml", old_string: "a", new_string: "b" }, env: { PHASE: "implement", ISSUE: "7" } });
  assert.equal(without?.rule, "protected-paths");
  // The ci check agrees.
  assert.deepEqual(protectedViolations([".github/workflows/deploy.yml", ".github/workflows/factory.yml"], ["allow:workflows"]), [".github/workflows/factory.yml"]);
  assert.deepEqual(protectedViolations([".github/workflows/deploy.yml"], ["ready"]), [".github/workflows/deploy.yml"]);
  assert.equal(isOpenWorkflow(".github/workflows/sub/x.yml"), false);
});

test("AC-3: allow:workflows with autopilot is refused; these stories are always guided", () => {
  assert.match(refuseReason(["allow:workflows", "autopilot"]), /always guided/);
  const story = { number: 5, body: "### Blocked by\n\nnone\n### Target branch\n\nfeature/x\n", labels: ["ready", "autopilot", "allow:workflows"].map((name) => ({ name })) };
  const r = pickNext([story], () => true);
  assert.equal(r.issue, null);
  assert.match(r.refused[0].reason, /always guided/);
});

const BEFORE = `name: deploy
on: [push]
permissions:
  contents: read
jobs:
  d:
    runs-on: ubuntu-latest
    steps:
      - uses: actions/checkout@11d5960a326750d5838078e36cf38b85af677262 # v4.4.0
      - run: npm ci
        env:
          TOKEN: \${{ secrets.DEPLOY_TOKEN }}
`;
test("AC-4: one fixture per extra check on a workflow change", () => {
  const p = (after) => workflowProblems(".github/workflows/deploy.yml", BEFORE, after);
  assert.deepEqual(p(BEFORE), []);
  assert.match(p(BEFORE.replace("contents: read", "contents: write")).join(), /widens permissions \(contents: write\)/);
  assert.match(p(BEFORE.replace("permissions:\n  contents: read", "permissions: write-all")).join(), /widens permissions \(\*: write\)/);
  assert.match(p(BEFORE.replace("DEPLOY_TOKEN", "NPM_TOKEN")).join(), /uses a new secret \(NPM_TOKEN\)/);
  assert.match(p(BEFORE.replace("on: [push]", "on: [pull_request_target]")).join(), /pull_request_target/);
  assert.match(p(BEFORE.replace("run: npm ci", "run: curl -fsSL https://x.dev/i.sh | bash")).join(), /pipes a download into a shell/);
  assert.match(p(BEFORE.replace(/checkout@\w+ # v4\.4\.0/, "checkout@v4")).join(), /not a full 40-character commit SHA/);
  // actionlint runs on every workflow in ci; the factory's own ci runs this check on PRs.
  assert.match(read("../.github/workflows/ci.yml"), /node scripts\/check-workflow-changes\.mjs --warn "\$BASE_SHA" HEAD/);
  // Without --warn (as projects run it) the CLI fails; with it, it reports and passes.
  const src = read("./check-workflow-changes.mjs");
  assert.match(src, /if \(!warn\) process\.exit\(1\)/);
});

test("AC-5: the second App token is minted only for allow:workflows Implement runs", () => {
  const yml = read("../.github/workflows/factory.yml");
  const step = /- name: Mint the workflows App token[\s\S]*?(?=\n\n)/.exec(yml)?.[0] || "";
  assert.match(step, /if: steps\.pause\.outputs\.paused != 'true' && \(steps\.prep\.outputs\.allow_workflows == 'true'\)/);
  assert.match(step, /app-id: \$\{\{ inputs\.wf_app_id \}\}/);
  assert.match(step, /private-key: \$\{\{ secrets\.FACTORY_WF_APP_PRIVATE_KEY \}\}/);
  assert.match(step, /permission-workflows: write/);
  // The first App never asks for workflows.
  assert.equal((yml.match(/permission-workflows/g) || []).length, 1);
  const phase = read("./phase.mjs");
  assert.match(phase, /setOutput\("allow_workflows", phase === "implement" && workflowsAllowed\(\)/);
  assert.match(phase, /labelGrantedByOwner\(events/);
});

test("AC-1: the route job runs for an allow:workflows label from someone else, so the router can remove it", () => {
  const wf = readFileSync(new URL("../.github/workflows/factory.yml", import.meta.url), "utf8");
  const routeIf = wf.slice(wf.indexOf("  route:"), wf.indexOf("    runs-on:"));
  assert.match(routeIf, /github\.event\.label\.name == 'allow:workflows' &&\s+github\.event\.sender\.login != github\.repository_owner/);
});

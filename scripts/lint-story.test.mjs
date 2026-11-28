// node --test "scripts/**/*.test.mjs"  (S-45, #94: story linter, protected paths, escaped defects)
import "./test-env.mjs";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { chmodSync, mkdirSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { LABELS } from "./lib.mjs";
import { isMeasurable, lintStory } from "./lint-story.mjs";
import { isProtected, protectedViolations } from "./check-protected-paths.mjs";

const fixture = (name) => readFileSync(new URL(`./fixtures/lint/${name}`, import.meta.url), "utf8");
const exists = (n) => n !== 99999;
const lint = (name, autopilot = false) => lintStory({ body: fixture(name), autopilot, issueExists: exists });

test("linter: the passing fixture passes, on autopilot or not", () => {
  assert.deepEqual(lint("pass.md"), []);
  assert.deepEqual(lint("pass.md", true), []);
});

test("linter: one failing fixture per rule, each with its reason", () => {
  const expect = {
    "fail-unmeasurable.md": [/AC-3 is \[auto\] but names no backticked command, number, selector or test name: "The page is fast"/],
    "fail-vague.md": [/AC-3 is \[auto\] but says "matches the mockup"/],
    "fail-blocked-by.md": [/Blocked by: "the" isn't an issue number/],
    "fail-blocked-missing.md": [/Blocked by: #99999 doesn't exist/],
    "fail-files.md": [/Files likely touched: empty/],
    "fail-target-malformed.md": [/Target branch: `Feature\/Tags Batch` isn't a valid target/],
  };
  for (const [name, patterns] of Object.entries(expect)) {
    const problems = lint(name);
    assert.ok(problems.length >= 1, name);
    for (const re of patterns) assert.ok(problems.some((p) => re.test(p)), `${name}: ${problems.join(" | ")}`);
  }
  // main or no target is only a problem on autopilot.
  assert.deepEqual(lint("fail-autopilot-main.md"), []);
  assert.match(lint("fail-autopilot-main.md", true).join(), /autopilot never merges into `main`/);
});

test("linter: measurable means a `command`, a number or a \"test name\"; [human] ACs may be judgements", () => {
  assert.equal(isMeasurable("`npm run build` exits 0"), true);
  assert.equal(isMeasurable("6 columns at 1280px"), true);
  assert.equal(isMeasurable('test "tags page lists counts" passes'), true);
  assert.equal(isMeasurable("The page is fast"), false);
  assert.match(lintStory({ body: fixture("pass.md").replace("- [auto] `npm run lint` exits 0", "- [auto] It looks good") }).join(), /says "looks good"/);
  // "looks right" in a [human] AC is fine: that's what human ACs are for.
  assert.deepEqual(lintStory({ body: fixture("pass.md"), issueExists: exists }), []);
});

test("lint-story.mjs CLI exits 0 for the passing fixture and 1 with the reasons otherwise", () => {
  const cli = new URL("./lint-story.mjs", import.meta.url).pathname;
  const dir = mkdtempSync(join(tmpdir(), "lint-"));
  const gh = join(dir, "gh");
  writeFileSync(gh, '#!/bin/sh\ncase "$*" in *99999*) exit 1;; *) echo \'{"number":1}\';; esac\n');
  chmodSync(gh, 0o755);
  const env = { ...process.env, PATH: `${dir}:${process.env.PATH}` };
  const run = (name) => {
    try {
      return { code: 0, out: execFileSync(process.execPath, [cli, new URL(`./fixtures/lint/${name}`, import.meta.url).pathname], { env, encoding: "utf8" }) };
    } catch (e) {
      return { code: e.status, out: e.stdout };
    }
  };
  assert.equal(run("pass.md").code, 0);
  const bad = run("fail-files.md");
  assert.equal(bad.code, 1);
  assert.match(bad.out, /- Files likely touched: empty/);
  assert.match(run("fail-blocked-missing.md").out, /#99999 doesn't exist/);
});

function routeWith(issue) {
  const dir = mkdtempSync(join(tmpdir(), "route-lint-"));
  const log = join(dir, "gh.log");
  writeFileSync(
    join(dir, "gh"),
    `#!/usr/bin/env node
const fs = require("node:fs");
const args = process.argv.slice(2);
fs.appendFileSync(${JSON.stringify(log)}, JSON.stringify(args) + "\\n");
const a = args.join(" ");
if (a.includes("99999")) process.exit(1);
if (a.startsWith("label list")) process.stdout.write("[]");
else if (a.startsWith("issue list")) process.stdout.write(JSON.stringify([${JSON.stringify(issue)}]));
else if (a.startsWith("issue view")) process.stdout.write(JSON.stringify({ number: 1, state: "CLOSED" }));
`,
  );
  chmodSync(join(dir, "gh"), 0o755);
  const event = join(dir, "event.json");
  writeFileSync(event, JSON.stringify({ label: { name: "ready" }, issue, sender: { login: "the-owner" } }));
  writeFileSync(join(dir, "out"), "");
  execFileSync(process.execPath, [new URL("./route.mjs", import.meta.url).pathname], {
    env: { PATH: `${dir}:${process.env.PATH}`, GITHUB_REPOSITORY_OWNER: "the-owner", FACTORY_BOT: "test-factory[bot]", GITHUB_EVENT_NAME: "issues", GITHUB_EVENT_PATH: event, GITHUB_OUTPUT: join(dir, "out") },
    stdio: "pipe",
  });
  return { calls: readFileSync(log, "utf8").trim().split("\n").map((l) => JSON.parse(l)), out: readFileSync(join(dir, "out"), "utf8") };
}

test("router: ready on a failing story removes ready, adds needs-clarification, comments, and starts nothing (stubbed gh)", () => {
  const issue = { number: 40, title: "S-90: x", body: fixture("fail-vague.md"), labels: [{ name: "ready" }], state: "OPEN" };
  const { calls, out } = routeWith(issue);
  assert.ok(calls.some((a) => a.join(" ") === "issue edit 40 --add-label needs-clarification --remove-label ready"), JSON.stringify(calls));
  const comment = calls.find((a) => a[0] === "issue" && a[1] === "comment")?.[4] || "";
  assert.match(comment, /story linter sent this back/);
  assert.match(comment, /says "matches the mockup"/);
  assert.doesNotMatch(out, /issue=\d/);
  assert.ok(!calls.some((a) => a[0] === "issue" && a[1] === "list"), "the picker ran");
});

test("router: ready on a passing story goes to the picker as before", () => {
  const issue = { number: 41, title: "S-91: x", body: fixture("pass.md"), labels: [{ name: "ready" }], state: "OPEN" };
  const { calls, out } = routeWith(issue);
  assert.ok(!calls.some((a) => a.includes("needs-clarification") && a[1] === "edit"), JSON.stringify(calls));
  // S-46: the router claims the story it picks.
  assert.ok(calls.some((a) => a.join(" ") === "issue edit 41 --add-label in-progress"), JSON.stringify(calls));
  assert.match(out, /issue(<<\S+\n)?=?41|issue=41/);
});

test("protected paths: touching, not touching, and manual-labeled stories", () => {
  for (const f of [".github/workflows/ci.yml", ".claude/factory/project-context.md", ".claude/settings.json", ".npmrc"]) assert.equal(isProtected(f), true, f);
  for (const f of ["src/pages/index.tsx", "docs/factory.md", "scripts/smoke-check.mjs", ".npmrc.bak", "x/.claude/y"]) assert.equal(isProtected(f), false, f);
  assert.deepEqual(protectedViolations(["src/a.ts", ".claude/factory/project-context.md"], ["ready", "autopilot"]), [".claude/factory/project-context.md"]);
  assert.deepEqual(protectedViolations(["src/a.ts"], ["ready"]), []);
  assert.deepEqual(protectedViolations([".claude/factory/project-context.md", ".github/x.yml"], ["manual"]), []);
});

test("check-protected-paths.mjs CLI on a real git diff", () => {
  const repo = mkdtempSync(join(tmpdir(), "pp-"));
  const git = (args) => execFileSync("git", args, { cwd: repo, encoding: "utf8" }).trim();
  git(["init", "-q", "-b", "main"]);
  git(["config", "user.email", "t@t"]);
  git(["config", "user.name", "t"]);
  writeFileSync(join(repo, "README.md"), "x");
  git(["add", "-A"]);
  git(["commit", "-qm", "base"]);
  const base = git(["rev-parse", "HEAD"]);
  mkdirSync(join(repo, ".claude/factory"), { recursive: true });
  writeFileSync(join(repo, ".claude/factory/project-context.md"), "x");
  git(["add", "-A"]);
  git(["commit", "-qm", "touch the factory"]);
  const head = git(["rev-parse", "HEAD"]);
  const cli = new URL("./check-protected-paths.mjs", import.meta.url).pathname;
  const run = (labels) => {
    try {
      execFileSync(process.execPath, [cli, base, head, labels], { cwd: repo, stdio: "pipe" });
      return 0;
    } catch (e) {
      return e.status;
    }
  };
  assert.equal(run("ready,autopilot"), 1);
  assert.equal(run("manual,ready"), 0);
});

test("escaped defects: the template has its fields and applies the label; the label is managed", () => {
  const t = readFileSync(new URL("../templates/ISSUE_TEMPLATE/escaped-defect.yml", import.meta.url), "utf8");
  assert.match(t, /labels: \["escaped-defect"\]/);
  for (const id of ["found", "story", "phase"]) assert.match(t, new RegExp(`id: ${id}\\b`));
  for (const p of ["questions", "research", "structure", "plan", "implement", "review", "unknowable"]) assert.match(t, new RegExp(`- ${p}\\n`));
  assert.ok(LABELS["escaped-defect"]);
  // The project's ci runs check-protected-paths.mjs; the project tests that wiring.
});

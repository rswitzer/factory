// node --test "scripts/**/*.test.mjs"  (S-57: the plugin and /factory-init)
import "./test-env.mjs";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdtempSync, readdirSync, readFileSync, statSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, relative } from "node:path";
import { test } from "node:test";
import { findUnpinned } from "./check-pins.mjs";
import { loadConfig } from "./config.mjs";
import { init, labelCommands, MANUAL_STEPS } from "./factory-init.mjs";
import { LABELS } from "./lib.mjs";
import { parseYaml } from "./yaml-lite.mjs";

const SHA = "6c9a7be898d45fc4f4b9c56814df2e5d0f10eab4";
const read = (p) => readFileSync(new URL(p, import.meta.url), "utf8");
const tree = (dir) => {
  const out = {};
  const walk = (d) => readdirSync(d).forEach((f) => (statSync(join(d, f)).isDirectory() ? walk(join(d, f)) : (out[relative(dir, join(d, f))] = readFileSync(join(d, f), "utf8"))));
  walk(dir);
  return out;
};

test("AC-1: .claude-plugin/plugin.json bundles the hooks and the /factory-init command", () => {
  const plugin = JSON.parse(read("../.claude-plugin/plugin.json"));
  assert.equal(plugin.name, "factory");
  assert.equal(plugin.hooks, "./hooks/hooks.json");
  assert.equal(plugin.commands, "./commands");
  assert.match(read("../commands/factory-init.md"), /node "\$\{CLAUDE_PLUGIN_ROOT\}\/scripts\/factory-init\.mjs" \$ARGUMENTS/);
  assert.ok(JSON.parse(read("../hooks/hooks.json")).hooks.PreToolUse.length);
});

test("AC-2: on an empty repo it writes every file, the labels as commands, and the manual steps", () => {
  const dir = mkdtempSync(join(tmpdir(), "init-"));
  const r = init({ dir, sha: SHA, version: "v0.2.0", bot: "demo-factory[bot]" });
  assert.deepEqual(r.created.sort(), [
    ".claude/factory/project-context.md",
    ".github/ISSUE_TEMPLATE/escaped-defect.yml",
    ".github/ISSUE_TEMPLATE/story.yml",
    ".github/dependabot.yml",
    ".github/factory.config.json",
    ".github/workflows/factory.yml",
    ".github/workflows/reconcile.yml",
    ".npmrc",
  ]);
  const files = tree(dir);
  // The caller is thin and SHA-pinned; check-pins agrees.
  assert.match(files[".github/workflows/factory.yml"], new RegExp(`uses: rswitzer/factory/\\.github/workflows/factory\\.yml@${SHA} # v0\\.2\\.0`));
  assert.match(files[".github/workflows/factory.yml"], /id-token: write/);
  assert.deepEqual(findUnpinned(dir), []);
  // The config is valid; Dependabot has the cooldown; .npmrc has the standard.
  assert.equal(loadConfig({ text: files[".github/factory.config.json"] }).botLogin, "demo-factory[bot]");
  assert.equal(parseYaml(files[".github/dependabot.yml"]).updates[0].cooldown["default-days"], 7);
  assert.equal(files[".npmrc"], "save-exact=true\nmin-release-age=7\n");
  // Every status and phase label, as a gh command.
  assert.equal(r.labels.length, Object.keys(LABELS).length);
  for (const l of ["ready", "in-progress", "phase:questions", "phase:review", "run-ahead", "allow:workflows"]) assert.ok(r.labels.some((c) => c.startsWith(`gh label create "${l}"`)), l);
  assert.ok(r.labels.every((c) => c.endsWith("--force")));
  assert.equal(r.manual, MANUAL_STEPS);
  assert.ok(MANUAL_STEPS.some((s) => /FACTORY_APP_PRIVATE_KEY/.test(s)) && MANUAL_STEPS.some((s) => /CLAUDE_CODE_OAUTH_TOKEN/.test(s)));
});

test("AC-3: a second run changes nothing, and existing files are never overwritten", () => {
  const dir = mkdtempSync(join(tmpdir(), "init-"));
  init({ dir, sha: SHA, version: "v0.2.0", bot: "demo-factory[bot]" });
  const before = tree(dir);
  const again = init({ dir, sha: "0".repeat(40), version: "v9.9.9", bot: "other[bot]" });
  assert.deepEqual(again.created, []);
  assert.deepEqual(tree(dir), before);
});

test("the CLI's dry run writes nothing and prints what it would do", () => {
  const dir = mkdtempSync(join(tmpdir(), "init-"));
  const out = execFileSync(process.execPath, [new URL("./factory-init.mjs", import.meta.url).pathname, "--dir", dir, "--dry-run", "--sha", SHA, "--version", "v0.2.0"], { encoding: "utf8" });
  assert.match(out, /Would create:[\s\S]*\.github\/workflows\/factory\.yml/);
  assert.match(out, /gh label create "ready"/);
  assert.match(out, /Manual steps:\n1\. Create a GitHub App/);
  assert.deepEqual(readdirSync(dir), []);
  assert.equal(labelCommands().length, Object.keys(LABELS).length);
});

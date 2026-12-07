// node --test "scripts/**/*.test.mjs"  (the factory's own Node: one version, set up before any node
// call, and kept for the factory's scripts and hooks whatever Node a project's .nvmrc puts on PATH)
import "./test-env.mjs";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { chmodSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { hookSettings } from "./hook-settings.mjs";

const read = (p) => readFileSync(new URL(`../${p}`, import.meta.url), "utf8");
const REUSABLE = ["factory.yml", "reconcile.yml", "canary.yml"];
const NODE = read(".nvmrc").trim();

const jobsOf = (yml) =>
  yml
    .split("\njobs:\n")[1]
    .split(/\n(?=  [a-z][\w-]*:\n)/)
    .map((job) => ({ name: job.match(/^\s*([a-z][\w-]*):/)[1], steps: job.split(/\n(?=      - )/).slice(1) }));

test(".nvmrc, package.json engines and every workflow's node-version name the same Node major", () => {
  assert.match(NODE, /^\d+$/, ".nvmrc holds a major version");
  assert.equal(JSON.parse(read("package.json")).engines.node, `>=${NODE}`);
  for (const file of [...REUSABLE, "ci.yml"]) {
    const yml = read(`.github/workflows/${file}`);
    for (const [, v] of yml.matchAll(/node-version: (\S+)/g)) assert.equal(v, NODE, `${file}: node-version ${v}`);
  }
  assert.match(read(".github/workflows/ci.yml"), /node-version-file: \.nvmrc/, "ci reads .nvmrc");
});

test("reusable workflows: every factory script runs on FACTORY_NODE, never the node on PATH", () => {
  for (const file of REUSABLE) {
    const yml = read(`.github/workflows/${file}`);
    const calls = [...yml.matchAll(/(\S+) "\$FACTORY_DIR\/(?:scripts|hooks)\/[\w-]+\.mjs"/g)].map((m) => m[1]);
    assert.ok(calls.length > 0, file);
    for (const c of calls) assert.ok(c === '"$FACTORY_NODE"' || c.endsWith('$("$FACTORY_NODE"'), `${file}: ${c} "$FACTORY_DIR/…"`);
    assert.doesNotMatch(yml, /\$\{CLAUDE_PLUGIN_ROOT\}/, `${file}: hook settings come from hook-settings.mjs`);
  }
});

test("reusable workflows: the only other setup-node is the phase job's, for the project's .nvmrc", () => {
  for (const file of REUSABLE) {
    for (const { name, steps } of jobsOf(read(`.github/workflows/${file}`))) {
      const others = steps.slice(2).filter((s) => s.includes("actions/setup-node@"));
      if (file === "factory.yml" && name === "phase") {
        assert.equal(others.length, 1, `${file} ${name}`);
        assert.match(others[0], /name: Use the project's Node version\n\s+if: steps\.pause\.outputs\.paused != 'true' && \(hashFiles\('\.nvmrc'\) != ''\)[\s\S]*node-version-file: \.nvmrc/);
        // Everything that runs the project's own code comes after it, so it gets the project's Node.
        const at = (re) => steps.findIndex((s) => re.test(s));
        const project = at(/name: Use the project's Node version/);
        for (const re of [/run: npm ci/, /name: Build the base branch/, /name: Claude works the phase/, /name: Check the phase artifacts/, /name: Screenshots\n/]) {
          assert.ok(at(re) > project, `${re} after the project's Node`);
        }
      } else {
        assert.equal(others.length, 0, `${file} ${name}: a second setup-node`);
      }
    }
  }
});

test("hook-settings: every hook command runs on the given Node from the factory checkout", () => {
  const hooks = JSON.parse(read("hooks/hooks.json"));
  const out = hookSettings(hooks, "/runner/factory", "/toolcache/node/24/bin/node");
  const commands = Object.values(out.hooks).flatMap((groups) => groups.flatMap((g) => g.hooks.map((h) => h.command)));
  assert.equal(commands.length, 3);
  for (const c of commands) {
    assert.match(c, /"\/toolcache\/node\/24\/bin\/node" "\/runner\/factory\/(hooks|scripts)\/[\w-]+\.mjs"/, c);
    assert.doesNotMatch(c, /\$\{CLAUDE_PLUGIN_ROOT\}|(^|[;&|]\s*)node /, c);
  }
  // The plugin's own hooks.json is unchanged: a plugin install still runs `node` from PATH.
  assert.deepEqual(JSON.parse(read("hooks/hooks.json")), hooks);
  // Matchers and timeouts come through as they are.
  assert.deepEqual(
    Object.values(out.hooks).flatMap((groups) => groups.map((g) => [g.matcher, g.hooks[0].timeout])),
    Object.values(hooks.hooks).flatMap((groups) => groups.map((g) => [g.matcher, g.hooks[0].timeout])),
  );
});

test("hook-settings: the written guard hook still runs when the node on PATH is a different (broken) one", () => {
  const dir = mkdtempSync(join(tmpdir(), "hook-settings-"));
  const settings = join(dir, "settings.json");
  execFileSync(process.execPath, [new URL("./hook-settings.mjs", import.meta.url).pathname, settings], { encoding: "utf8" });
  const guard = JSON.parse(readFileSync(settings, "utf8")).hooks.PreToolUse[0].hooks[0].command;
  assert.ok(guard.startsWith(`"${process.execPath}" `), guard);
  // A project's .nvmrc Node stand-in that fails if anything calls it.
  const bin = join(dir, "bin");
  execFileSync("mkdir", [bin]);
  writeFileSync(join(bin, "node"), "#!/bin/sh\necho 'wrong node' >&2\nexit 99\n");
  chmodSync(join(bin, "node"), 0o755);
  const run = (tool) =>
    execFileSync("bash", ["-c", guard], {
      input: JSON.stringify(tool),
      env: { PATH: `${bin}:/usr/bin:/bin`, FACTORY_RUN: "1" },
      encoding: "utf8",
    });
  assert.equal(run({ tool_name: "Read", tool_input: { file_path: "README.md" } }).trim(), "");
  assert.match(run({ tool_name: "Bash", tool_input: { command: "git push origin main" } }), /"permissionDecision":\s*"deny"/);
});

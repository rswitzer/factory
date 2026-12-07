// node --test scripts/time-limits.test.mjs  (#29: phase time limits fit the work)
import "./test-env.mjs";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { test } from "node:test";
import { DEFAULTS, JOB_HEADROOM_MINUTES, loadConfig, validateConfig } from "./config.mjs";
import { claudeOutcomeError, denialsLine, noCheckResultError, turnLimitHit } from "./lib.mjs";
import { limitOutputs, STOP_MARGIN_MINUTES } from "./limits.mjs";

const logFixture = (f) => readFileSync(new URL(`./fixtures/log/${f}`, import.meta.url), "utf8");
const yml = readFileSync(new URL("../.github/workflows/factory.yml", import.meta.url), "utf8");

/** The lines of the named step in factory.yml, up to the next step. */
function step(name) {
  const lines = yml.split("\n");
  const i = lines.findIndex((l) => l.trim() === `- name: ${name}`);
  assert.notEqual(i, -1, `step "${name}" not found`);
  const indent = lines[i].indexOf("-");
  const out = [lines[i]];
  for (const l of lines.slice(i + 1)) {
    if (l.trim() && l.indexOf(l.trim()) <= indent) break;
    out.push(l);
  }
  return out.join("\n");
}

/** The phase job's header, up to its steps. */
const phaseJob = () => yml.slice(yml.indexOf("\n  phase:\n"), yml.indexOf("steps:", yml.indexOf("\n  phase:\n")));

test("limits: defaults are Claude 45, checks 20, job 75, and they fit together", () => {
  assert.deepEqual(DEFAULTS.limits, { claudeMinutes: 45, checkMinutes: 20, jobMinutes: 75, maxTurns: 120 });
  assert.ok(DEFAULTS.limits.jobMinutes >= DEFAULTS.limits.claudeMinutes + JOB_HEADROOM_MINUTES);
  assert.ok(DEFAULTS.limits.jobMinutes >= DEFAULTS.limits.claudeMinutes + DEFAULTS.limits.checkMinutes);
  assert.equal(DEFAULTS.stopCheckpoint, "");
  assert.deepEqual(DEFAULTS.testPorts, []);
});

test("limits: config values merge over the defaults one by one", () => {
  const c = loadConfig({ text: JSON.stringify({ limits: { claudeMinutes: 50, jobMinutes: 80 }, stopCheckpoint: "npm test", testPorts: [4399] }) });
  assert.deepEqual(c.limits, { claudeMinutes: 50, checkMinutes: 20, jobMinutes: 80, maxTurns: 120 });
  assert.equal(c.stopCheckpoint, "npm test");
  assert.deepEqual(c.testPorts, [4399]);
});

test("limits: a job limit under Claude's limit plus 25 is rejected, as are bad values", () => {
  assert.deepEqual(validateConfig({ limits: { claudeMinutes: 60 } }), [
    `limits.jobMinutes (75) must be at least limits.claudeMinutes + ${JOB_HEADROOM_MINUTES} (85)`,
  ]);
  assert.deepEqual(validateConfig({ limits: { checkMinutes: 0, nap: 5 } }), [
    "limits.nap: only claudeMinutes, checkMinutes, jobMinutes, maxTurns",
    "limits.checkMinutes must be a whole number of minutes from 1 to 360",
  ]);
  assert.deepEqual(validateConfig({ stopCheckpoint: 1, testPorts: [80, "4399"] }), [
    "stopCheckpoint must be a command string",
    "testPorts must be a list of port numbers from 1024 to 65535",
  ]);
});

test("limits: limits.mjs outputs the config's limits, the Stop hook's cutoff and the ports", () => {
  const { warning, outputs } = limitOutputs(() => loadConfig({ text: JSON.stringify({ limits: { claudeMinutes: 50, jobMinutes: 80 }, testPorts: [4399, 4400] }) }));
  assert.equal(warning, "");
  assert.deepEqual(outputs, {
    claude_minutes: "50",
    check_minutes: "20",
    job_minutes: "80",
    stop_minutes: String(50 - STOP_MARGIN_MINUTES),
    max_turns: "120",
    test_ports: "4399 4400",
  });
});

test("limits: an unreadable config falls back to the defaults with a warning", () => {
  const { warning, outputs } = limitOutputs(() => {
    throw new Error("bad json");
  });
  assert.match(warning, /bad json/);
  assert.equal(outputs.job_minutes, "75");
  assert.equal(outputs.claude_minutes, "45");
  assert.equal(outputs.max_turns, "120");
});

test("limits: maxTurns comes from the config, from 20 to 500 (#34)", () => {
  const load = (maxTurns) => loadConfig({ text: JSON.stringify({ limits: { maxTurns } }) });
  assert.equal(load(200).limits.maxTurns, 200);
  assert.equal(limitOutputs(() => load(200)).outputs.max_turns, "200");
  assert.deepEqual(validateConfig({ limits: { maxTurns: 20 } }), []);
  assert.deepEqual(validateConfig({ limits: { maxTurns: 500 } }), []);
  for (const bad of [19, 501, 80.5, "80", null]) {
    assert.deepEqual(validateConfig({ limits: { maxTurns: bad } }), ["limits.maxTurns must be a whole number of turns from 20 to 500"], String(bad));
  }
});

test("workflow: --max-turns comes from the route job, never a literal number (#34)", () => {
  const claude = step("Claude works the phase");
  const flags = [...yml.matchAll(/--max-turns\s+(\S+)/g)].map((m) => m[1]);
  assert.ok(flags.length >= 1, "--max-turns not found in factory.yml");
  for (const f of flags) assert.doesNotMatch(f, /^["']?\d/, `--max-turns is a literal: ${f}`);
  assert.match(claude, /--max-turns \$\{\{ needs\.route\.outputs\.max_turns \|\| '120' \}\}/);
  assert.match(yml, /max_turns: \$\{\{ steps\.limits\.outputs\.max_turns \}\}/);
  // The fallback in the workflow is the config's default.
  assert.equal(DEFAULTS.limits.maxTurns, 120);
  // verify names the limit from the same output and the execution file.
  const verify = step("Check the phase artifacts");
  assert.match(verify, /FACTORY_MAX_TURNS: \$\{\{ needs\.route\.outputs\.max_turns \|\| '120' \}\}/);
  assert.match(verify, /EXECUTION_FILE: \$\{\{ steps\.claude\.outputs\.execution_file \}\}/);
  const phase = readFileSync(new URL("./phase.mjs", import.meta.url), "utf8");
  assert.match(phase, /maxTurns: Number\(process\.env\.FACTORY_MAX_TURNS\)/);
  assert.match(phase, /denialsLine\(usageFrom\(executionText\(\)\)\?\.denials\)/);
});

test("messages: a Claude step that went over its turn limit says so, from the execution file or the action's error (#34)", () => {
  const transcript = logFixture("turn-limit.json"); // success after 87 turns
  const logText = logFixture("turn-limit-error.txt"); // the action's error, limit 80
  const said = "the Claude step went over its 80-turn limit (Claude itself reported success)";
  const fromFile = claudeOutcomeError({ outcome: "failure", transcript, maxTurns: 80 });
  assert.ok(fromFile.startsWith(said), fromFile);
  assert.match(fromFile, /raise `limits\.maxTurns`/);
  assert.doesNotMatch(fromFile, /ended with "failure"/);
  // The action's error text alone names the limit, whatever the caller thinks it is.
  assert.ok(claudeOutcomeError({ outcome: "failure", logText }).startsWith(said));
  assert.deepEqual(turnLimitHit({ logText, maxTurns: 120 }), { limit: 80, reportedSuccess: true });
  // Under the limit, or with no file, the outcome is reported as before.
  assert.equal(claudeOutcomeError({ outcome: "failure", transcript, maxTurns: 120 }), 'the Claude step ended with "failure"');
  assert.equal(claudeOutcomeError({ outcome: "failure", transcript: "", maxTurns: 80 }), 'the Claude step ended with "failure"');
  assert.equal(claudeOutcomeError({ outcome: "failure", transcript: "not json", maxTurns: 80 }), 'the Claude step ended with "failure"');
  assert.equal(claudeOutcomeError({ outcome: "failure", transcript: logFixture("action-result.json"), maxTurns: 80 }), 'the Claude step ended with "failure"');
  // A step that succeeded has no error, whatever its turns.
  assert.equal(claudeOutcomeError({ outcome: "success", transcript, maxTurns: 80 }), "");
  // Claude's own "ran out of turns" result is the limit too, without the "reported success" part.
  const stopped = JSON.stringify([{ type: "result", subtype: "error_max_turns", num_turns: 80 }]);
  assert.match(claudeOutcomeError({ outcome: "failure", transcript: stopped, maxTurns: 80 }), /^the Claude step went over its 80-turn limit; raise/);
  // The action fails for turns only when Claude's result is a clean success; a run that errored past
  // the limit keeps its own failure, so the real error isn't reported as a turn overrun.
  for (const r of [{ subtype: "error_during_execution", is_error: true, num_turns: 125 }, { subtype: "success", is_error: true, num_turns: 125 }]) {
    const errored = JSON.stringify([{ type: "result", ...r }]);
    assert.equal(turnLimitHit({ transcript: errored, maxTurns: 120 }), null, r.subtype);
    assert.equal(claudeOutcomeError({ outcome: "failure", transcript: errored, maxTurns: 120 }), 'the Claude step ended with "failure"');
  }
  // A transcript that only quotes the action's sentence is not a turn-limit failure.
  const quoted = JSON.stringify([{ type: "assistant", text: logText }, { type: "result", subtype: "success", num_turns: 5 }]);
  assert.equal(turnLimitHit({ transcript: quoted, maxTurns: 80 }), null);
});

test("messages: 10 or more denied tool calls get a line that points at allowedTools (#34)", () => {
  assert.equal(denialsLine(15), "Claude was denied 15 tool calls; check `allowedTools`.");
  assert.equal(denialsLine(10), "Claude was denied 10 tool calls; check `allowedTools`.");
  for (const few of [9, 0, null, undefined]) assert.equal(denialsLine(few), "", String(few));
});

test("workflow: the job, Claude and check limits come from the route job, with defaults that match", () => {
  assert.match(phaseJob(), /timeout-minutes: \$\{\{ fromJSON\(needs\.route\.outputs\.job_minutes \|\| '75'\) \}\}/);
  assert.match(step("Claude works the phase"), /timeout-minutes: \$\{\{ fromJSON\(needs\.route\.outputs\.claude_minutes \|\| '45'\) \}\}/);
  assert.match(step("Check the phase artifacts"), /timeout-minutes: \$\{\{ fromJSON\(needs\.route\.outputs\.check_minutes \|\| '20'\) \}\}/);
  assert.match(step("Read the time limits"), /scripts\/limits\.mjs/);
  for (const k of ["claude_minutes", "check_minutes", "job_minutes", "stop_minutes", "max_turns", "test_ports"]) {
    assert.match(yml, new RegExp(`${k}: \\$\\{\\{ steps\\.limits\\.outputs\\.${k} \\}\\}`), k);
  }
  assert.doesNotMatch(phaseJob(), /timeout-minutes: 40\b/);
});

test("workflow: the test ports are freed after the Claude step, even when it failed or timed out", () => {
  const free = step("Free the test ports");
  assert.match(free, /always\(\)/);
  assert.match(free, /lsof -t -iTCP:"\$port" -sTCP:LISTEN/);
  assert.ok(yml.indexOf("- name: Free the test ports") > yml.indexOf("- name: Claude works the phase"));
  assert.ok(yml.indexOf("- name: Free the test ports") < yml.indexOf("- name: Check the phase artifacts"));
});

test("workflow: the Stop hook gets its cutoff, and the scripts get the limits for their messages", () => {
  assert.match(step("Claude works the phase"), /FACTORY_STOP_MINUTES: \$\{\{ needs\.route\.outputs\.stop_minutes \}\}/);
  assert.match(step("Check the phase artifacts"), /FACTORY_CLAUDE_MINUTES: \$\{\{ needs\.route\.outputs\.claude_minutes \}\}/);
  assert.match(step("Advance the story"), /FACTORY_CHECK_MINUTES: \$\{\{ needs\.route\.outputs\.check_minutes \}\}/);
  assert.match(step("Advance the story"), /always\(\)/);
});

test("messages: a Claude step that used its whole limit says so; other failures keep their outcome", () => {
  const now = 1_800_000_000;
  assert.match(claudeOutcomeError({ outcome: "failure", startedAt: now - 45 * 60, now, limitMinutes: 45 }), /hit its 45-minute limit/);
  assert.equal(claudeOutcomeError({ outcome: "failure", startedAt: now - 10 * 60, now, limitMinutes: 45 }), 'the Claude step ended with "failure"');
  assert.equal(claudeOutcomeError({ outcome: "failure" }), 'the Claude step ended with "failure"');
  assert.equal(claudeOutcomeError({ outcome: "success", startedAt: now - 45 * 60, now, limitMinutes: 45 }), "");
});

test("messages: missing check results name the check limit instead of 'no check result'", () => {
  assert.match(noCheckResultError(20), /hit their 20-minute limit or were cancelled/);
  assert.equal(noCheckResultError(0), "no check result");
});

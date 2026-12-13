// node --test scripts/time-limits.test.mjs  (#29: phase time limits fit the work)
import "./test-env.mjs";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { test } from "node:test";
import { DEFAULTS, JOB_HEADROOM_MINUTES, loadConfig, MAX_TURNS_RANGE, validateConfig } from "./config.mjs";
import { claudeOutcomeError, noCheckResultError, resultFrom, turnLimitHit } from "./lib.mjs";
import { limitOutputs, STOP_MARGIN_MINUTES } from "./limits.mjs";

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

test("limits: defaults are Claude 45, checks 20, job 75, 120 turns, and they fit together", () => {
  // #34: maxTurns joined the limits (default 120, replacing the workflow's fixed 80).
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

const turnFixture = () => readFileSync(new URL("./fixtures/log/turn-limit.json", import.meta.url), "utf8");

test("#34: limits.maxTurns is read from the config, from 20 to 500 turns", () => {
  assert.deepEqual(MAX_TURNS_RANGE, { min: 20, max: 500 });
  assert.equal(loadConfig({ text: JSON.stringify({ limits: { maxTurns: 200 } }) }).limits.maxTurns, 200);
  assert.equal(limitOutputs(() => loadConfig({ text: JSON.stringify({ limits: { maxTurns: 200 } }) })).outputs.max_turns, "200");
  for (const bad of [19, 501, 120.5, "120"]) {
    assert.deepEqual(validateConfig({ limits: { maxTurns: bad } }), ["limits.maxTurns must be a whole number of turns from 20 to 500"], String(bad));
  }
  assert.deepEqual(validateConfig({ limits: { maxTurns: 20 } }), []);
  assert.deepEqual(validateConfig({ limits: { maxTurns: 500 } }), []);
});

test("#34 workflow: --max-turns comes from the route job, never a literal number", () => {
  const claude = step("Claude works the phase");
  assert.match(claude, /--max-turns \$\{\{ needs\.route\.outputs\.max_turns \|\| '120' \}\}/);
  assert.doesNotMatch(yml, /--max-turns\s+\d/);
  assert.match(step("Check the phase artifacts"), /FACTORY_MAX_TURNS: \$\{\{ needs\.route\.outputs\.max_turns \}\}/);
  assert.match(step("Check the phase artifacts"), /EXECUTION_FILE: \$\{\{ steps\.claude\.outputs\.execution_file \}\}/);
});

test("#34 messages: a run that did its work but went over its turns says so, not 'ended with failure'", () => {
  // The shape of blog #177, slice 2, attempt 1: success after 87 turns with a limit of 80.
  const result = resultFrom(turnFixture());
  assert.deepEqual(turnLimitHit({ result, maxTurns: 80 }), { limit: 80, turns: 87, reportedSuccess: true });
  const msg = claudeOutcomeError({ outcome: "failure", result, maxTurns: 80 });
  assert.match(msg, /^the Claude step went over its 80-turn limit \(Claude itself reported success\), after 87 turns/);
  assert.match(msg, /limits\.maxTurns/);
  assert.doesNotMatch(msg, /ended with/);
  // The same from the action's own error text, when that is all there is.
  const text = "Claude reported a successful result after 87 turns, exceeding the configured maximum of 80";
  assert.match(claudeOutcomeError({ outcome: "failure", errorText: text }), /^the Claude step went over its 80-turn limit \(Claude itself reported success\)/);
  // A run Claude itself stopped at the limit doesn't claim success.
  assert.equal(claudeOutcomeError({ outcome: "failure", result: { type: "result", subtype: "error_max_turns", num_turns: 120 }, maxTurns: 120 }).startsWith("the Claude step went over its 120-turn limit, after 120 turns"), true);
  // Under the limit, or a step that succeeded, changes nothing.
  assert.equal(claudeOutcomeError({ outcome: "failure", result, maxTurns: 120 }), 'the Claude step ended with "failure"');
  assert.equal(claudeOutcomeError({ outcome: "success", result, maxTurns: 80 }), "");
  assert.equal(turnLimitHit({}), null);
});

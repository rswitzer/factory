// node --test "scripts/**/*.test.mjs"  (S-55: one log comment per story; usage summary at merge)
import "./test-env.mjs";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { test } from "node:test";
import { actionsMinutes, finishLog, LOG_MARKER, logRun, parseLog, renderLog, rowFromEnv, runMinutes, summarize, usageFrom } from "./log-comment.mjs";

const fixture = (f) => new URL(`./fixtures/log/${f}`, import.meta.url).pathname;
const row = (over = {}) => ({ phase: "questions", slice: "", attempt: 1, ok: true, minutes: 3.2, model: "sonnet", usage: { turns: 10, input: 5000, output: 900 }, runUrl: "https://x/runs/1", ...over });

/** A fake comments API: one issue's comments, with every write recorded. */
function fakeApi(initial = []) {
  const comments = initial.map((c, i) => ({ id: i + 1, ...c }));
  const writes = [];
  return {
    comments,
    writes,
    api: () => comments,
    run: (args) => {
      const body = args.find((a) => a.startsWith("body=")).slice(5);
      writes.push({ method: args[2], path: args[3] });
      if (args[2] === "PATCH") comments.find((c) => args[3].endsWith(`/${c.id}`)).body = body;
      else comments.push({ id: comments.length + 1, body });
    },
  };
}

test("usageFrom: turns and tokens (cache reads count as input) from the result message; null when not reported", () => {
  assert.deepEqual(usageFrom(readFileSync(fixture("transcript.json"), "utf8")), { turns: 23, input: 90200, output: 15400, cost: null, denials: null });
  // The shape the Claude Code action actually reports: turns and cost, no token counts (a real Plan run, 2026-11-28).
  assert.deepEqual(usageFrom(readFileSync(fixture("action-result.json"), "utf8")), { turns: 7, input: null, output: null, cost: 0.0998879, denials: 2 });
  assert.equal(usageFrom(readFileSync(fixture("no-usage.json"), "utf8")), null);
  assert.equal(usageFrom("not json"), null);
});

test("AC-4: the first run posts one comment with the marker; the second edits it, not a new comment", () => {
  const f = fakeApi([{ body: "someone else's comment" }]);
  logRun(7, row(), f);
  logRun(7, row({ phase: "research", minutes: 6, model: "sonnet" }), f);
  assert.deepEqual(f.writes.map((w) => w.method), ["POST", "PATCH"]);
  const logs = f.comments.filter((c) => c.body.startsWith(LOG_MARKER));
  assert.equal(logs.length, 1);
  const body = logs[0].body;
  assert.match(body, /\| 1 \| questions \| 1 \| ok \| 3 \| `sonnet` \| 10 \| 5\.0k \/ 900 \| not reported \| \[run\]\(https:\/\/x\/runs\/1\) \|/);
  assert.match(body, /\| 2 \| research \|/);
  assert.equal(parseLog(body).rows.length, 2);
});

test("AC-5: at merge the comment gains a usage summary; phases without usage say not reported", () => {
  const f = fakeApi();
  logRun(7, row(), f);
  logRun(7, row({ phase: "implement", slice: "1", minutes: 12.6, model: "opus", usage: { turns: 40, input: 120000, output: 30000 } }), f);
  logRun(7, row({ phase: "implement", slice: "2", attempt: 2, ok: false, minutes: 9, usage: null }), f);
  logRun(7, row({ phase: "plan", usage: null, minutes: 2 }), f);
  logRun(7, row({ phase: "review", usage: { turns: 7, input: null, output: null, cost: 0.0998879 }, minutes: 0.3 }), f);
  finishLog(7, f);
  const body = f.comments[0].body;
  assert.match(body, /### Usage at merge/);
  assert.match(body, /5 runs, 27 minutes in all\./);
  assert.match(body, /\| implement \| 2 \| 22 \| 40 \| 120\.0k \/ 30\.0k \| not reported \|/);
  assert.match(body, /\| plan \| 1 \| 2 \| not reported \| not reported \| not reported \|/);
  assert.match(body, /\| review \| 1 \| 0 \| 7 \| not reported \| \$0\.10 \|/);
  assert.match(body, /\| 3 \| implement \(slice 2\) \| 2 \| failed \|[^\n]*not reported/);
  assert.deepEqual(summarize([]), { runs: 0, minutes: 0, perPhase: {} });
});

test("finishLog does nothing when a story has no log; rowFromEnv reads the workflow's environment", () => {
  const f = fakeApi();
  finishLog(9, f);
  assert.deepEqual(f.writes, []);
  const r = rowFromEnv(
    { FACTORY_CLAUDE_START: "1000", EXECUTION_FILE: fixture("transcript.json"), MODEL: "opus", SLICE: "2", GITHUB_SERVER_URL: "https://github.com", GITHUB_REPOSITORY: "o/r", GITHUB_RUN_ID: "5" },
    { phase: "implement", attempt: 1, ok: true, now: 1000_000 + 6 * 60000 },
  );
  assert.deepEqual(r, { phase: "implement", slice: "2", attempt: 1, ok: true, minutes: 6, model: "opus", usage: { turns: 23, input: 90200, output: 15400, cost: null, denials: null }, runUrl: "https://github.com/o/r/actions/runs/5" });
  assert.match(renderLog({ rows: [], summary: null }), /^<!-- factory-log -->\n## Factory log/);
});

test("the log row records the run's turns and denied tool calls from the execution file (#34)", () => {
  assert.deepEqual(usageFrom(readFileSync(fixture("turn-limit.json"), "utf8")), { turns: 87, input: null, output: null, cost: 4.12, denials: 15 });
  // The action's execution file lists the denials instead of counting them.
  assert.equal(usageFrom({ type: "result", num_turns: 3, permission_denials: [{}, {}] }).denials, 2);
  const env = { FACTORY_CLAUDE_START: "1000", EXECUTION_FILE: fixture("turn-limit.json"), MODEL: "opus", SLICE: "2", GITHUB_SERVER_URL: "https://github.com", GITHUB_REPOSITORY: "o/r", GITHUB_RUN_ID: "5" };
  const r = rowFromEnv(env, { phase: "implement", attempt: 1, ok: false, now: 1000_000 + 18 * 60000 });
  assert.equal(r.usage.turns, 87);
  assert.equal(r.usage.denials, 15);
  // The row survives the round trip through the comment.
  const f = fakeApi();
  logRun(9, r, f);
  const stored = parseLog(f.comments[0].body).rows[0];
  assert.equal(stored.usage.turns, 87);
  assert.equal(stored.usage.denials, 15);
  assert.match(f.comments[0].body, /\| failed \| 18 \| `opus` \| 87 \|/);
});

// ---- #30: the Actions minutes the story's runs used, in the usage summary ----

const timingFixture = () => JSON.parse(readFileSync(fixture("timing.json"), "utf8"));
const runRow = (id, over = {}) => row({ runUrl: `https://github.com/o/r/actions/runs/${id}`, ...over });

test("runMinutes: each job of a run is rounded up to a whole minute, as it is billed (#30)", () => {
  // 70 s and 41 min: 2 + 41.
  assert.equal(runMinutes(timingFixture()), 43);
  assert.equal(runMinutes({ billable: { UBUNTU: { total_ms: 61000, jobs: 1 }, WINDOWS: { total_ms: 1000 } } }), 3);
  // A public repo's runs are not billed.
  assert.equal(runMinutes({ billable: {}, run_duration_ms: 5000 }), 0);
  for (const bad of [null, undefined, "", {}, { billable: null }, { billable: "x" }, { message: "Not Found" }, { billable: { UBUNTU: { total_ms: "many" } } }]) assert.equal(runMinutes(bad), null, JSON.stringify(bad));
});

test("the usage summary at merge has the Actions minutes of the story's runs, from the run timing API (#30)", () => {
  const f = fakeApi();
  logRun(7, runRow(101), f);
  logRun(7, runRow(102, { phase: "implement", slice: "1" }), f);
  // A second attempt in the same run is asked about once.
  logRun(7, runRow(102, { phase: "implement", slice: "1", attempt: 2 }), f);
  const asked = [];
  finishLog(7, { ...f, timing: (id) => (asked.push(id), timingFixture()) });
  assert.deepEqual(asked, ["101", "102"]);
  const body = f.comments[0].body;
  assert.match(body, /3 runs, 10 minutes in all\./);
  assert.match(body, /Actions minutes billed for these runs: 86\./);
  assert.deepEqual(parseLog(body).summary.actions, { minutes: 86, runs: 2, of: 2 });
});

test("run timings that can't be read don't stop the summary; it says what is missing (#30)", () => {
  const f = fakeApi();
  for (const id of [1, 2, 3, 4]) logRun(7, runRow(id), f);
  const asked = [];
  // One run's timing fails: the rest are counted, and the summary says so.
  finishLog(7, { ...f, timing: (id) => { asked.push(id); if (id === "2") throw new Error("HTTP 502"); return timingFixture(); } });
  assert.deepEqual(asked, ["1", "2", "3", "4"]);
  assert.match(f.comments[0].body, /Actions minutes billed for these runs: 129, from 3 of 4 runs \(the timing of the rest could not be read\)\./);
  // A token that may not read timings: it stops asking after two refusals, and the summary is still written.
  const g = fakeApi();
  for (const id of [1, 2, 3, 4]) logRun(8, runRow(id), g);
  let calls = 0;
  finishLog(8, { ...g, timing: () => { calls += 1; throw new Error("HTTP 403"); } });
  assert.equal(calls, 2);
  assert.match(g.comments[0].body, /### Usage at merge/);
  assert.match(g.comments[0].body, /Actions minutes billed for these runs: not reported\./);
  // No run links at all: nothing is asked.
  assert.equal(actionsMinutes([row()], () => assert.fail("asked")), null);
  // A summary stored before #30 has no Actions line.
  assert.doesNotMatch(renderLog({ rows: [row()], summary: summarize([row()]) }), /Actions minutes billed/);
});

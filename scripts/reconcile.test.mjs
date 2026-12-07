// node --test "scripts/**/*.test.mjs"  (S-46, #95: reconcile watchdog)
import "./test-env.mjs";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { chmodSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { isClosedState } from "./lib.mjs";
import { pickNext } from "./next-story.mjs";
import { classifyFailure, findDroppedDispatch, issueFromLog, MARK, planReconcile } from "./reconcile.mjs";

const NOW = Date.parse("2026-11-28T08:00:00Z");
const min = (m) => NOW - m * 60000;
const issue = (number, labels, blocked = "none") => ({ number, body: `### Blocked by\n\n${blocked}\n`, labels: labels.map((name) => ({ name })) });

/** Apply actions to issues and comments, as the CLI would, for the idempotence test. */
function apply(actions, issues, comments) {
  for (const a of actions) {
    const i = issues.find((x) => x.number === a.n);
    if (a.op === "edit" && i) {
      const names = new Set(i.labels.map((l) => l.name));
      a.add.forEach((l) => names.add(l));
      a.remove.forEach((l) => names.delete(l));
      i.labels = [...names].map((name) => ({ name }));
    }
    if (a.op === "comment") (comments[a.n] ||= []).push({ body: a.body });
  }
}

const base = (issues, extra = {}) => {
  const comments = {};
  return {
    issues,
    comments,
    args: { issues, activeRuns: 0, lastRunEndedAt: min(50), now: NOW, owner: "the-owner", comments: (n) => comments[n] || [], isClosed: () => true, ...extra },
  };
};

test("stall: in-progress with no run for 45+ minutes is blocked, assigned and told why", () => {
  const { args } = base([issue(7, ["in-progress", "phase:plan"])]);
  const actions = planReconcile(args);
  assert.deepEqual(actions.find((a) => a.op === "edit" && a.n === 7), { op: "edit", n: 7, add: ["blocked"], remove: [], assignee: "the-owner" });
  const c = actions.find((a) => a.op === "comment");
  assert.match(c.body, /^Action needed: this story is `in-progress`, but no factory run has been going for 45 minutes/);
  assert.match(c.body, new RegExp(MARK("stall").replace(/[.*+?^${}()|[\]\\]/g, "\\$&")));
});

test("stall: not while a run is going, not before the limit, not at a gate", () => {
  assert.deepEqual(planReconcile(base([issue(7, ["in-progress"])], { activeRuns: 1 }).args).filter((a) => a.op === "comment"), []);
  assert.deepEqual(planReconcile(base([issue(7, ["in-progress"])], { lastRunEndedAt: min(30) }).args).filter((a) => a.op === "comment"), []);
  for (const gate of ["awaiting-approval", "needs-clarification", "blocked"]) {
    assert.deepEqual(planReconcile(base([issue(7, ["in-progress", gate])]).args).filter((a) => a.op === "comment"), [], gate);
  }
  // `in-review` is a gate only once the lock is released: with `in-progress` it is the wait for ci, a factory job.
  assert.deepEqual(planReconcile(base([issue(7, ["in-review"])]).args).filter((a) => a.op === "comment"), []);
  assert.equal(planReconcile(base([issue(7, ["in-progress", "in-review"])]).args).filter((a) => a.op === "comment").length, 1);
  // Configurable limit.
  assert.equal(planReconcile(base([issue(7, ["in-progress"])], { lastRunEndedAt: min(20), stallMinutes: 15 }).args).filter((a) => a.op === "comment").length, 1);
});

test("auth failures: expired subscription token and App token, from fixture log text", () => {
  const claudeLog = [
    "2026-11-28T07:00:01Z ##[group]Run anthropics/claude-code-action@v1",
    "2026-11-28T07:00:01Z env:",
    "2026-11-28T07:00:01Z   ISSUE: 42",
    '2026-11-28T07:00:30Z Failed to authenticate. API Error: 401 {"type":"error","error":{"type":"authentication_error","message":"OAuth token has expired. Please obtain a new token or refresh your existing token."}}',
    "2026-11-28T07:00:31Z ##[group]Run node \"$FACTORY_DIR/scripts/phase.mjs\" verify 42 plan 1",
  ].join("\n");
  assert.equal(classifyFailure({ log: claudeLog }), "claude-auth");
  assert.equal(issueFromLog(claudeLog), 42);
  assert.equal(classifyFailure({ failedSteps: ["Mint the factory App token"], log: "" }), "app-token");
  // The same words in a test run inside the verify step are not an auth failure.
  const testOutput = "##[group]Run anthropics/claude-code-action@v1\nall good\n##[group]Run node \"$FACTORY_DIR/scripts/phase.mjs\" verify 42 plan 1\n✔ OAuth token has expired fixture\n";
  assert.equal(classifyFailure({ log: testOutput }), null);
  // The verify step as the workflow writes it now, on the factory's Node.
  const factoryNode = '##[group]Run anthropics/claude-code-action@v1\nall good\n##[group]Run "$FACTORY_NODE" "$FACTORY_DIR/scripts/phase.mjs" verify "$ISSUE" "$PHASE" "$ATTEMPT"\n✔ OAuth token has expired fixture\n';
  assert.equal(classifyFailure({ log: factoryNode }), null);
  const wf = readFileSync(new URL("../.github/workflows/factory.yml", import.meta.url), "utf8");
  const verifyRun = wf.match(/name: Check the phase artifacts[\s\S]*?\n\s+run: \|\n\s+(.*)/)[1];
  assert.ok(factoryNode.includes(`##[group]Run ${verifyRun}\n`), `the fixture's verify header matches factory.yml: ${verifyRun}`);

  const { args } = base([issue(42, ["in-progress", "phase:plan"])], { failures: [{ issue: 42, kind: "claude-auth" }], lastRunEndedAt: min(1) });
  const c = planReconcile(args).find((a) => a.op === "comment");
  assert.match(c.body, /Action needed: subscription token expired, run claude setup-token and update CLAUDE_CODE_OAUTH_TOKEN/);
  const app = planReconcile(base([issue(43, ["in-progress"])], { failures: [{ issue: 43, kind: "app-token" }], lastRunEndedAt: min(1) }).args).find((a) => a.op === "comment");
  assert.match(app.body, /Action needed:.*FACTORY_APP_PRIVATE_KEY/s);
});

test("idempotent: a second pass on the same state changes nothing", () => {
  const { issues, comments, args } = base([issue(7, ["in-progress"]), issue(8, ["manual"], "#1"), issue(9, ["manual", "next-up"], "#2")], { isClosed: (n) => n === 1 });
  const first = planReconcile(args);
  assert.ok(first.length >= 3);
  apply(first, issues, comments);
  assert.deepEqual(planReconcile(args), []);
  // Same for an auth failure reported twice.
  const f = base([issue(42, ["in-progress"])], { failures: [{ issue: 42, kind: "claude-auth" }], lastRunEndedAt: min(1) });
  apply(planReconcile(f.args), f.issues, f.comments);
  assert.deepEqual(planReconcile(f.args), []);
});

test("next-up: on open manual stories with closed blockers; off blocked, unblocked-by-open, non-manual and closed ones", () => {
  const issues = [
    issue(10, ["manual"], "#1"), // startable -> add
    issue(11, ["manual", "next-up"], "#2"), // blocker open -> remove
    issue(12, ["manual", "next-up", "blocked"], "none"), // blocked -> remove
    issue(13, ["ready", "next-up"], "none"), // not manual -> remove
    issue(14, ["manual", "next-up"], "#1"), // already right -> nothing
  ];
  const { args } = base(issues, { isClosed: (n) => n === 1, closedNextUp: [{ number: 15, labels: [{ name: "next-up" }] }], activeRuns: 1 });
  const edits = planReconcile(args).filter((a) => a.op === "edit").map((a) => `${a.n}${a.add.map((l) => `+${l}`).join("")}${a.remove.map((l) => `-${l}`).join("")}`);
  assert.deepEqual(edits.sort(), ["10+next-up", "11-next-up", "12-next-up", "13-next-up", "15-next-up"]);
});

test("picker: a blocker whose PR state is MERGED counts as closed", () => {
  assert.equal(isClosedState("MERGED"), true);
  assert.equal(isClosedState("CLOSED"), true);
  assert.equal(isClosedState("OPEN"), false);
  const states = { 62: "MERGED" };
  const open = [{ number: 64, body: "### Blocked by\n\n#62\n", labels: [{ name: "ready" }] }];
  assert.equal(pickNext(open, (n) => isClosedState(states[n])).issue, 64);
});

// ---- route.mjs end to end, with a fake gh that keeps issue state in a file ----

function fakeRepo(issues) {
  const dir = mkdtempSync(join(tmpdir(), "route46-"));
  const state = join(dir, "state.json");
  const log = join(dir, "gh.log");
  writeFileSync(state, JSON.stringify(issues));
  writeFileSync(
    join(dir, "gh"),
    `#!/usr/bin/env node
const fs = require("node:fs");
const args = process.argv.slice(2);
fs.appendFileSync(${JSON.stringify(log)}, JSON.stringify(args) + "\\n");
const issues = JSON.parse(fs.readFileSync(${JSON.stringify(state)}, "utf8"));
const out = (x) => process.stdout.write(JSON.stringify(x));
if (args[0] === "label") out([]);
else if (args[0] === "issue" && args[1] === "list") out(issues.filter((i) => i.state === "OPEN"));
else if (args[0] === "issue" && args[1] === "view") { const i = issues.find((x) => x.number === Number(args[2])); out(i || { state: "CLOSED" }); }
else if (args[0] === "issue" && (args[1] === "edit" || args[1] === "close")) {
  const i = issues.find((x) => x.number === Number(args[2]));
  for (let k = 3; k < args.length; k++) {
    if (args[k] === "--add-label") i.labels.push({ name: args[++k] });
    else if (args[k] === "--remove-label") { const l = args[++k]; i.labels = i.labels.filter((x) => x.name !== l); }
  }
  if (args[1] === "close") i.state = "CLOSED";
  fs.writeFileSync(${JSON.stringify(state)}, JSON.stringify(issues));
}
`,
  );
  chmodSync(join(dir, "gh"), 0o755);
  const route = (name, event) => {
    const ev = join(dir, `event-${Math.random()}.json`);
    const out = join(dir, `out-${Math.random()}`);
    writeFileSync(ev, JSON.stringify(event));
    writeFileSync(out, "");
    execFileSync(process.execPath, [new URL("./route.mjs", import.meta.url).pathname], {
      env: { PATH: `${dir}:${process.env.PATH}`, GITHUB_REPOSITORY_OWNER: "the-owner", FACTORY_BOT: "test-factory[bot]", GITHUB_EVENT_NAME: name, GITHUB_EVENT_PATH: ev, GITHUB_OUTPUT: out },
      stdio: "pipe",
    });
    return readFileSync(out, "utf8");
  };
  return { route, calls: () => readFileSync(log, "utf8").trim().split("\n").map((l) => JSON.parse(l)), state: () => JSON.parse(readFileSync(state, "utf8")) };
}

const story = (number, labels) => ({ number, title: `S-${number}: x`, state: "OPEN", labels: labels.map((name) => ({ name })), body: "### Acceptance criteria\n\n- [auto] `npm run lint` exits 0\n\n### Blocked by\n\nnone\n\n### Files likely touched\n\nx\n" });
const picked = (out) => (/issue=(\d+)/.exec(out) || /issue<<\S+\n(\d+)/.exec(out) || [])[1] || "";

test("race: two picker runs back to back pick at most one story (the first claims it)", () => {
  const repo = fakeRepo([story(50, ["ready"]), story(51, ["ready"])]);
  const dispatch = { inputs: {}, sender: { login: "the-owner" } };
  const first = picked(repo.route("workflow_dispatch", dispatch));
  const second = picked(repo.route("workflow_dispatch", dispatch));
  assert.equal(first, "50");
  assert.equal(second, "");
  assert.ok(repo.state().find((i) => i.number === 50).labels.some((l) => l.name === "in-progress"));
});

test("route: merging a manual story's PR into main completes it and starts the picker, with no 'merged early' comment", () => {
  const repo = fakeRepo([story(60, ["manual", "next-up"]), story(61, ["ready"])]);
  const out = repo.route("pull_request", {
    pull_request: { number: 70, merged: true, head: { ref: "story/60-x" }, base: { ref: "main" } },
    repository: { default_branch: "main", owner: { login: "the-owner" } },
    sender: { login: "the-owner" },
  });
  const calls = repo.calls().map((a) => a.join(" "));
  assert.ok(!calls.some((c) => /merged before this story reached/.test(c)), "merged-early comment");
  assert.ok(calls.some((c) => c.startsWith("issue edit 60 --add-label done")), calls.join("\n"));
  assert.ok(calls.some((c) => c.startsWith("issue close 60")));
  assert.equal(picked(out), "61");
});

test("route: a story PR merged into a feature branch leaves the story alone", () => {
  const repo = fakeRepo([story(62, ["manual"])]);
  repo.route("pull_request", {
    pull_request: { number: 71, merged: true, head: { ref: "story/62-x" }, base: { ref: "feature/overnight" } },
    repository: { default_branch: "main", owner: { login: "the-owner" } },
    sender: { login: "the-owner" },
  });
  const calls = repo.calls().map((a) => a.join(" "));
  assert.ok(!calls.some((c) => c.startsWith("issue comment") || c.startsWith("issue close") || c.startsWith("issue edit")), calls.join("\n"));
});

test("reconcile.yml: reusable, one at a time", () => {
  const yml = readFileSync(new URL("../.github/workflows/reconcile.yml", import.meta.url), "utf8");
  // The schedule, dispatch and after-each-factory-run triggers live in the project's caller.
  assert.match(yml, /on:\n {2}workflow_call:/);
  assert.match(yml, /concurrency:\n\s+group: reconcile/);
  assert.match(yml, /"\$FACTORY_NODE" "\$FACTORY_DIR\/scripts\/reconcile\.mjs"/);
  // The route job's own groups are tested in route-lanes.test.mjs (#37).
});

// ---- #37: a phase dispatch dropped while it waited for a lane ----

const fixture = (name) => JSON.parse(readFileSync(new URL(`./fixtures/reconcile/${name}`, import.meta.url), "utf8"));

test("dropped dispatch: the newest dispatch, cancelled before any phase step ran, is found", () => {
  const { runs, jobs } = fixture("dropped-dispatch.json");
  const jobsOf = (id) => jobs[id] || [];
  // Six label events arrived after the dispatch; they don't hide it.
  assert.deepEqual(findDroppedDispatch({ runs, jobsOf }), { endedAt: Date.parse("2026-11-30T03:38:41Z"), url: "https://github.com/o/r/actions/runs/46348382299" });
  // A newer dispatch exists: the story moved on.
  const newer = { databaseId: 9, event: "workflow_dispatch", status: "completed", conclusion: "success", createdAt: "2026-11-30T03:50:00Z", updatedAt: "2026-11-30T03:55:00Z" };
  assert.equal(findDroppedDispatch({ runs: [...runs, newer], jobsOf }), null);
  // Still waiting, or it finished: not dropped.
  for (const change of [{ status: "pending", conclusion: null }, { conclusion: "failure" }, { conclusion: "success" }]) {
    assert.equal(findDroppedDispatch({ runs: runs.map((r) => (r.databaseId === 46348382299 ? { ...r, ...change } : r)), jobsOf }), null, JSON.stringify(change));
  }
  // Cancelled while the phase was working (a time limit, or the owner): the phase did start.
  const worked = [{ name: "factory / route", steps: [{ conclusion: "success" }] }, { name: "factory / phase", steps: [{ conclusion: "success" }, { conclusion: "cancelled" }] }];
  assert.equal(findDroppedDispatch({ runs, jobsOf: () => worked }), null);
  // Route ran, then the phase job was cancelled while it waited for its own lane: dropped too.
  const waited = [{ name: "factory / route", steps: [{ conclusion: "success" }] }, { name: "factory / phase", steps: [] }];
  assert.ok(findDroppedDispatch({ runs, jobsOf: () => waited }));
  assert.equal(findDroppedDispatch({ runs: [], jobsOf }), null);
});

test("dropped dispatch: after 10 minutes the phase is dispatched again, once, then the story is blocked", () => {
  const dropped = { endedAt: min(12), url: "https://github.com/o/r/actions/runs/1" };
  const { args, comments } = base([issue(188, ["in-progress", "phase:structure"]), issue(191, ["ready", "autopilot"])], { lastRunEndedAt: min(11), dropped });
  const actions = planReconcile(args);
  assert.deepEqual(actions.find((a) => a.op === "dispatch"), { op: "dispatch", n: 188, phase: "structure" });
  const note = actions.find((a) => a.op === "comment" && a.n === 188);
  assert.match(note.body, /`structure` was cancelled before it did anything \(https:\/\/github\.com\/o\/r\/actions\/runs\/1\), so the watchdog has started it again/);
  assert.ok(!actions.some((a) => a.op === "edit" && a.n === 188), "not blocked on the first drop");

  // The new dispatch is dropped as well: no third try.
  apply(actions, args.issues, comments);
  const again = planReconcile({ ...args, dropped: { endedAt: min(10), url: "" } });
  assert.ok(!again.some((a) => a.op === "dispatch"));
  assert.deepEqual(again.find((a) => a.op === "edit" && a.n === 188), { op: "edit", n: 188, add: ["blocked"], remove: [], assignee: "the-owner" });
  assert.match(again.find((a) => a.op === "comment").body, /^Action needed: the factory run for `structure` was cancelled before it did anything, for the second time/);

  // A later phase gets its own one try.
  const later = base([issue(188, ["in-progress", "phase:plan"])], { dropped });
  later.comments[188] = [{ body: MARK("redispatch:structure") }];
  assert.deepEqual(planReconcile(later.args).find((a) => a.op === "dispatch"), { op: "dispatch", n: 188, phase: "plan" });
});

test("dropped dispatch: not before 10 minutes, not while a run is going, not at a gate, not without one clear story", () => {
  const dropped = { endedAt: min(12), url: "" };
  const story = () => issue(188, ["in-progress", "phase:structure"]);
  const none = (issues, extra) => assert.deepEqual(planReconcile(base(issues, { lastRunEndedAt: min(11), dropped, ...extra }).args).filter((a) => a.op !== "edit" || a.add.includes("blocked")), []);
  none([story()], { dropped: { endedAt: min(9), url: "" } });
  none([story()], { activeRuns: 1 });
  none([story()], { dropped: null });
  none([issue(188, ["in-progress", "phase:design", "awaiting-approval"])]);
  none([issue(188, ["in-progress", "phase:structure", "blocked"])]);
  // Two stories hold the lock (drift): the cancelled run doesn't say which it was for, so the stall rule decides.
  none([story(), issue(189, ["in-progress", "phase:plan"])]);
  // Just picked, no phase label yet: nothing to dispatch.
  none([issue(188, ["in-progress"])]);
  // A canary is canary.yml's.
  none([issue(188, ["in-progress", "phase:structure", "canary"])]);
  // The wait for ci has no phase label; its dispatch is `ci` (the router turns that into `merge` on autopilot).
  const wait = planReconcile(base([issue(188, ["in-progress", "in-review", "autopilot"])], { lastRunEndedAt: min(11), dropped }).args);
  assert.deepEqual(wait.find((a) => a.op === "dispatch"), { op: "dispatch", n: 188, phase: "ci" });
});

test("dropped dispatch: reconcile.yml's token can start a run, and the CLI dispatches", () => {
  assert.match(readFileSync(new URL("../.github/workflows/reconcile.yml", import.meta.url), "utf8"), /permission-actions: write/);
  const src = readFileSync(new URL("./reconcile.mjs", import.meta.url), "utf8");
  assert.match(src, /dispatch\(\{ issue: a\.n, phase: a\.phase \}\)/);
});

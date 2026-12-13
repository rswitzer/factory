#!/usr/bin/env node
// Reconcile watchdog (S-46, #95): repairs factory state drift and tells the owner when it needs them.
//   node "$FACTORY_DIR"/scripts/reconcile.mjs
// Runs every 15 minutes, by hand, and after each factory run (.github/workflows/reconcile.yml).
// Every action is computed from the current state and carries a marker, so a second run on the same
// state changes nothing.
//   1. Stall: an in-progress story with no factory run going for STALL_MINUTES (default 45) and
//      not waiting at a gate -> blocked, assigned to the owner, "Action needed:" comment.
//   2. Auth failure in the factory run that just finished (expired subscription token in the Claude
//      step, or the App token step failing) -> blocked, assigned, "Action needed:" comment.
//   3. Dropped dispatch (#37): the run for a story's last recorded dispatch was cancelled before it did
//      anything and nothing has run for REDISPATCH_MINUTES (default 10) -> the same dispatch is sent again, once.
//   4. next-up: on every open manual story whose blockers are all closed; off everything else.
import { readFileSync } from "node:fs";
import { pathToFileURL } from "node:url";
import { cleanupRepair } from "./cleanup-qrspi.mjs";
import { isPaused } from "./is-paused.mjs";
import { comment, dispatch, editLabels, FACTORY_BOT, findDispatchRecord, gh, ghJson, isCanary, isClosedState, issueComments, labelNames, parseBlockedBy } from "./lib.mjs";

export const STALL_MINUTES = 45;
// #37: how long a story sits after its dispatch was cancelled before the watchdog starts the phase again.
export const REDISPATCH_MINUTES = 10;
// Labels that mean the story is waiting for someone, not stalled.
export const WAITING = ["awaiting-approval", "needs-clarification", "in-review", "blocked"];
/**
 * Whether a story is waiting on a person, so no run is expected. `in-review` with `in-progress` is
 * not: that is the wait for ci on the PR, held by a factory job. If that job dies, the story has stalled.
 */
export const isWaiting = (labels) => labels.some((l) => WAITING.includes(l) && !(l === "in-review" && labels.includes("in-progress")));
export const ACTIVE_RUN = new Set(["queued", "in_progress", "waiting", "requested", "pending"]);
export const MARK = (kind) => `<!-- reconcile:${kind} -->`;

// The Claude action's failure when CLAUDE_CODE_OAUTH_TOKEN has expired or been revoked. In -p and SDK
// mode Claude Code prints "Failed to authenticate. API Error: 401 … OAuth token has expired".
export const CLAUDE_AUTH = /Failed to authenticate\. API Error: 401|"type":\s*"authentication_error"|OAuth token (?:has expired|revoked)|Could not resolve authentication credentials/;
export const APP_TOKEN_STEP = "Mint the factory App token";

// The two dispatches that wait for ci on a finished story's PR (`merge` on autopilot).
const WAITS = ["ci", "merge"];

export const MESSAGES = {
  stall: (minutes) =>
    `Action needed: this story is \`in-progress\`, but no factory run has been going for ${minutes} minutes and it isn't waiting at a gate, so the factory has stalled (a script crash, a cancelled run, or a run that never started). It's \`blocked\` now. Look at the last factory run, then comment \`/revise <notes>\` to rerun the phase, or remove \`in-progress\` and \`blocked\` to release it.`,
  // The wait for ci has no phase label, so `/revise` can't rerun it; the dispatch can.
  "ci-stall": (minutes, phase = "ci") =>
    `Action needed: this story's PR is ready and the factory was waiting for \`ci\` on it, but no factory run has been going for ${minutes} minutes, so the wait has stalled (a cancelled or crashed run). It's \`blocked\` now. Look at the last factory run, then run the factory workflow with this issue's number and phase \`${phase}\` to wait again, or check \`ci\` on the PR and merge it yourself.`,
  // #37: a note, not an "Action needed:": the watchdog has already started the phase again.
  redispatch: (phase, url) =>
    `The factory run that should have started ${WAITS.includes(phase) ? "the wait for `ci`" : `\`${phase}\``} was cancelled before it did anything${url ? ` (${url})` : ""}, so the watchdog has started it again. It does this once; if it happens again the story is \`blocked\` for you.`,
  "dropped-again": (phase) =>
    `Action needed: the factory run for ${WAITS.includes(phase) ? "the wait for `ci`" : `\`${phase}\``} was cancelled before it did anything, for the second time; the watchdog had already started it again once. It's \`blocked\` now. Look at the cancelled runs in Actions, then ${WAITS.includes(phase) ? "run the factory workflow with this issue's number and phase `ci` to wait again" : "comment `/revise continue` to rerun the phase"}.`,
  "claude-auth": () =>
    "Action needed: subscription token expired, run claude setup-token and update CLAUDE_CODE_OAUTH_TOKEN. The Claude step failed to authenticate (401). After updating the secret, comment `/revise continue` to rerun the phase.",
  "app-token": () =>
    "Action needed: the factory App token couldn't be minted, so check the `FACTORY_APP_PRIVATE_KEY` secret and the `FACTORY_APP_ID` variable (generate a new private key in the App's settings if needed) and that the App is still installed on this repo. Then comment `/revise continue` to rerun the phase.",
};

/** The part of a phase job's log that the Claude step wrote (between its start and the verify step). */
export function claudeStepLog(log) {
  const start = log.search(/##\[group\]Run anthropics\/claude-code-action/);
  if (start < 0) return "";
  const rest = log.slice(start);
  // The verify step runs on the factory's Node: `"$FACTORY_NODE" "$FACTORY_DIR/…"` (older pins: `node "$FACTORY_DIR/…"`).
  const end = rest.search(/##\[group\]Run (?:node|"?\$FACTORY_NODE"?) "?\$FACTORY_DIR"?\/scripts\/phase\.mjs"? verify/);
  return end < 0 ? rest : rest.slice(0, end);
}

/** The story a phase job was working, from the env it prints (`ISSUE: 127`). */
export function issueFromLog(log) {
  const m = /^\S*\s+ISSUE: (\d+)\s*$/m.exec(log) || /\bISSUE: (\d+)\b/.exec(log);
  return m ? Number(m[1]) : null;
}

/** "claude-auth", "app-token" or null, from a finished job's failed step names and log. */
export function classifyFailure({ failedSteps = [], log = "" }) {
  if (failedSteps.includes(APP_TOKEN_STEP)) return "app-token";
  if (CLAUDE_AUTH.test(claudeStepLog(log))) return "claude-auth";
  return null;
}

/** Whether a job got as far as running a step. A job cancelled while it waited for its lane has none. */
const jobRan = (job) => (job.steps || []).some((s) => s.conclusion === "success" || s.conclusion === "failure");

// How far a run's start may be from its record: the record is written just before the run is asked for.
const RECORD_SLACK_MS = 5000;
const RECORD_WINDOW_MS = 2 * 60000;

/**
 * Whether the run a dispatch record started was dropped (#37): { endedAt, url } or null. GitHub cancels
 * a run that is waiting for a concurrency group when a newer one arrives, so a dispatch can be lost
 * before any job starts. `record`: the story's dispatch record (lib.mjs); `runs`: recent factory runs
 * [{ databaseId, event, status, conclusion, createdAt, updatedAt, url }], any order; `jobsOf(id)`: a run's jobs.
 * The record's run is the first dispatched run created after the record was written.
 */
export function findDroppedDispatch({ record, runs, jobsOf }) {
  const at = Date.parse(record?.at);
  if (Number.isNaN(at) || !runs.length) return null;
  // The list must reach back past the record, or the first run after it may be someone else's.
  if (Math.min(...runs.map((r) => Date.parse(r.createdAt))) > at - RECORD_SLACK_MS) return null;
  const run = runs
    .filter((r) => r.event === "workflow_dispatch" && Date.parse(r.createdAt) >= at - RECORD_SLACK_MS)
    .sort((a, b) => Date.parse(a.createdAt) - Date.parse(b.createdAt))[0];
  if (!run || Date.parse(run.createdAt) > at + RECORD_WINDOW_MS) return null; // the dispatch call itself failed
  if (ACTIVE_RUN.has(run.status) || run.conclusion !== "cancelled") return null;
  // A run cancelled while its phase was working is not a dropped dispatch: the phase started.
  if (jobsOf(run.databaseId).some((j) => !/(^|\/ )route$/.test(j.name || "") && jobRan(j))) return null;
  return { endedAt: Date.parse(run.updatedAt), url: run.url || "" };
}

const hasMark = (comments, kind) => (comments || []).some((c) => (c.body || "").includes(MARK(kind)));

/**
 * The actions for one reconcile pass.
 * `issues`: open issues [{ number, body, labels }]; `closedNextUp`: closed issues still labeled next-up;
 * `activeRuns`: number of factory runs queued or running; `lastRunEndedAt`, `now`: ms since epoch;
 * `comments(n)`: the issue's comments; `failures`: [{ issue, kind }] from the run that just finished;
 * `isClosed(n)`: whether a blocker is closed; `droppedFor(issue)`: { record, endedAt, url } when the run
 * for the story's last recorded dispatch was dropped, else null (#37).
 * Returns [{ op: "edit", n, add, remove, assignee } | { op: "comment", n, body } | { op: "dispatch", n, inputs }].
 */
export function planReconcile({ issues: allIssues, closedNextUp = [], activeRuns, lastRunEndedAt, now, stallMinutes = STALL_MINUTES, redispatchMinutes = REDISPATCH_MINUTES, owner, comments, failures = [], isClosed, droppedFor = () => null }) {
  const actions = [];
  // S-61: canaries are factory evals; canary.yml owns their state, so the watchdog leaves them alone.
  const issues = allIssues.filter((i) => !isCanary(i));
  const byNumber = new Map(issues.map((i) => [i.number, i]));
  const blockedNow = new Set();
  const flag = (n, kind, body) => {
    const issue = byNumber.get(n);
    if (!issue || blockedNow.has(n)) return;
    const labels = labelNames(issue);
    if (labels.includes("blocked") && hasMark(comments(n), kind)) return; // already done
    blockedNow.add(n);
    actions.push({ op: "edit", n, add: labels.includes("blocked") ? [] : ["blocked"], remove: [], assignee: owner });
    if (!hasMark(comments(n), kind)) actions.push({ op: "comment", n, body: `${body}\n\n${MARK(kind)}` });
  };

  for (const f of failures) if (f.issue && f.kind) flag(f.issue, f.kind, MESSAGES[f.kind]());

  // #37: a dropped dispatch is sent again, once, long before the stall limit. The wait counts from the
  // last factory run of any kind: this pass runs right after one, when its next dispatch may not be listed yet.
  const redispatched = new Set();
  if (activeRuns === 0) {
    for (const i of issues) {
      const labels = labelNames(i);
      if (!labels.includes("in-progress") || isWaiting(labels) || blockedNow.has(i.number)) continue;
      const dropped = droppedFor(i);
      if (!dropped || (now - Math.max(dropped.endedAt, lastRunEndedAt || 0)) / 60000 < redispatchMinutes) continue;
      redispatched.add(i.number); // handled this pass, either way; the stall rule below leaves it alone
      const { phase, attempt = 1, notes = "", slice = "", model = "", at, start = "" } = dropped.record;
      const kind = `redispatch:${at}`;
      // Already sent again once: either this is that second run, or its record couldn't be written.
      if (dropped.record.replayed || hasMark(comments(i.number), kind)) flag(i.number, "dropped-again", MESSAGES["dropped-again"](phase));
      else {
        // Dispatch first: if the comment then fails, the next pass sees the new record and run.
        // #51: a retry's replay keeps the phase's start, or its scope rule would fall back to the older one.
        actions.push({ op: "dispatch", n: i.number, inputs: { phase, attempt, notes, slice, model, ...(start ? { start } : {}) } });
        actions.push({ op: "comment", n: i.number, body: `${MESSAGES.redispatch(phase, dropped.url)}\n\n${MARK(kind)}` });
      }
    }
  }

  const idleMinutes = lastRunEndedAt ? (now - lastRunEndedAt) / 60000 : Infinity;
  if (activeRuns === 0 && idleMinutes > stallMinutes) {
    for (const i of issues) {
      const labels = labelNames(i);
      if (!labels.includes("in-progress") || isWaiting(labels) || redispatched.has(i.number)) continue;
      if (labels.includes("in-review")) flag(i.number, "ci-stall", MESSAGES["ci-stall"](stallMinutes, labels.includes("autopilot") ? "merge" : "ci"));
      else flag(i.number, "stall", MESSAGES.stall(stallMinutes));
    }
  }

  for (const i of issues) {
    const labels = labelNames(i);
    const startable = labels.includes("manual") && !labels.includes("blocked") && !blockedNow.has(i.number) && parseBlockedBy(i.body).every((n) => isClosed(n));
    if (startable && !labels.includes("next-up")) actions.push({ op: "edit", n: i.number, add: ["next-up"], remove: [] });
    if (!startable && labels.includes("next-up")) actions.push({ op: "edit", n: i.number, add: [], remove: ["next-up"] });
  }
  for (const i of closedNextUp) actions.push({ op: "edit", n: i.number, add: [], remove: ["next-up"] });
  return actions;
}

/** Failures in the factory run a workflow_run event is about. */
function failuresFromRun(runId) {
  const jobs = ghJson(["api", `repos/{owner}/{repo}/actions/runs/${runId}/jobs`]).jobs || [];
  const out = [];
  for (const job of jobs) {
    if (job.conclusion === "skipped") continue;
    const failedSteps = (job.steps || []).filter((s) => s.conclusion === "failure").map((s) => s.name);
    let log;
    try {
      log = gh(["api", `repos/{owner}/{repo}/actions/jobs/${job.id}/logs`]);
    } catch {
      log = "";
    }
    const kind = classifyFailure({ failedSteps, log });
    if (kind) out.push({ issue: issueFromLog(log), kind, job: job.name });
  }
  return out;
}

/** Carry out planReconcile's actions, in order. The stand-ins are for the tests. */
export function applyActions(actions, { edit = editLabels, assign = (n, who) => gh(["issue", "edit", String(n), "--add-assignee", who]), say = comment, start = dispatch, log = console.log } = {}) {
  for (const a of actions) {
    if (a.op === "dispatch") {
      start({ issue: a.n, ...a.inputs, replayed: true });
      log(`reconcile: #${a.n} dispatched ${a.inputs.phase} again`);
    } else if (a.op === "edit") {
      edit(a.n, { add: a.add, remove: a.remove });
      if (a.assignee) assign(a.n, a.assignee);
      log(`reconcile: #${a.n} edit${a.add?.length ? ` +${a.add.join(",+")}` : ""}${a.remove?.length ? ` -${a.remove.join(",-")}` : ""}${a.assignee ? ` @${a.assignee}` : ""}`);
    } else {
      say(a.n, a.body);
      log(`reconcile: #${a.n} comment`);
    }
  }
}

function main() {
  if (isPaused()) {
    // S-59: no label, comment or assignment changes while the factory is paused.
    console.log("reconcile: paused (FACTORY_PAUSED is true); changing nothing");
    return;
  }
  const owner = process.env.GITHUB_REPOSITORY_OWNER || "";
  const stallMinutes = Number(process.env.STALL_MINUTES || STALL_MINUTES);
  const issues = ghJson(["issue", "list", "--state", "open", "--limit", "300", "--json", "number,title,body,labels"]) || [];
  const closedNextUp = ghJson(["issue", "list", "--state", "closed", "--label", "next-up", "--limit", "100", "--json", "number,labels"]) || [];
  const runs = ghJson(["run", "list", "--workflow", "factory.yml", "--limit", "50", "--json", "databaseId,event,status,conclusion,createdAt,updatedAt,url"]) || [];
  const activeRuns = runs.filter((r) => ACTIVE_RUN.has(r.status)).length;
  const lastRunEndedAt = Math.max(0, ...runs.filter((r) => !ACTIVE_RUN.has(r.status)).map((r) => Date.parse(r.updatedAt)));

  let failures = [];
  if (process.env.GITHUB_EVENT_NAME === "workflow_run" && process.env.GITHUB_EVENT_PATH) {
    const event = JSON.parse(readFileSync(process.env.GITHUB_EVENT_PATH, "utf8"));
    if (event.workflow_run?.id) failures = failuresFromRun(event.workflow_run.id);
  }

  const commentCache = new Map();
  const comments = (n) => {
    if (!commentCache.has(n)) commentCache.set(n, ghJson(["issue", "view", String(n), "--json", "comments"]).comments || []);
    return commentCache.get(n);
  };
  const stateCache = new Map();
  const isClosed = (n) => {
    if (!stateCache.has(n)) {
      try {
        stateCache.set(n, isClosedState(ghJson(["issue", "view", String(n), "--json", "state"]).state));
      } catch {
        stateCache.set(n, false);
      }
    }
    return stateCache.get(n);
  };

  // #37: only read for a story that looks stuck, so a normal pass makes no extra calls.
  const droppedFor = (issue) => {
    try {
      const found = findDispatchRecord(issueComments(issue.number), FACTORY_BOT);
      if (!found) return null;
      const dropped = findDroppedDispatch({ record: found.record, runs, jobsOf: (id) => ghJson(["api", `repos/{owner}/{repo}/actions/runs/${id}/jobs`]).jobs || [] });
      return dropped && { ...dropped, record: found.record };
    } catch (e) {
      console.log(`reconcile: couldn't check #${issue.number}'s last dispatch: ${e.message}`);
      return null;
    }
  };

  const actions = planReconcile({ issues, closedNextUp, activeRuns, lastRunEndedAt, now: Date.now(), stallMinutes, owner, comments, failures, isClosed, droppedFor });
  applyActions(actions);
  console.log(`reconcile: ${actions.length} action(s); ${activeRuns} factory run(s) active; ${failures.length} failure(s) found`);

  // S-50: on scheduled and manual passes (not after every factory run), clean up merged stories' notes.
  if (["schedule", "workflow_dispatch"].includes(process.env.GITHUB_EVENT_NAME)) {
    try {
      const { numbers, result } = cleanupRepair();
      console.log(`reconcile: QRSPI cleanup for ${numbers.length} merged stor${numbers.length === 1 ? "y" : "ies"}: ${result}`);
    } catch (e) {
      console.log(`reconcile: QRSPI cleanup skipped: ${e.message}`);
    }
  }
}

if (import.meta.url === pathToFileURL(process.argv[1]).href) main();

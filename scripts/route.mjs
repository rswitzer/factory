#!/usr/bin/env node
// Decides what a factory run should do, from the GitHub event that started it.
// Outputs: issue, phase, attempt, notes, slice (issue is empty when there is nothing to do).
import { readFileSync } from "node:fs";
import { isPaused } from "./is-paused.mjs";
import { lintStoryAI } from "./lint-story.mjs";
import { laneFor, pickNext } from "./next-story.mjs";
import { finishLog } from "./log-comment.mjs";
import { syncBatchPr } from "./batch-summary.mjs";
import { holdsPicker } from "./minutes.mjs";
import {
  autopilotAddedRefusal,
  comment,
  completeStory,
  currentPhase,
  editLabels,
  ensureLabels,
  featureMergeAction,
  finishHandMerge,
  getIssue,
  gh,
  ghJson,
  isAutopilot,
  isAllowedSender,
  isCanary,
  isClosedState,
  isOwnEvent,
  issueFromBranch,
  labelNames,
  setOutput,
  storyBranch,
} from "./lib.mjs";

const name = process.env.GITHUB_EVENT_NAME;
const event = JSON.parse(readFileSync(process.env.GITHUB_EVENT_PATH, "utf8"));

function emit({ issue = "", phase = "", attempt = 1, notes = "", slice = "", model = "", lane = "main" }, why) {
  console.log(`route: ${why}${issue ? ` -> #${issue} ${phase}${slice ? ` slice ${slice}` : ""} (attempt ${attempt}${lane === "ahead" ? ", running ahead" : ""})` : ""}`);
  // S-55: run-ahead runs (Questions, Research) use their own concurrency lane; everything else is serial.
  setOutput("lane", lane);
  setOutput("issue", issue);
  setOutput("phase", phase);
  setOutput("attempt", attempt);
  setOutput("notes", notes);
  setOutput("slice", slice);
  setOutput("model", model);
}

/** The lane for an explicit phase run: "ahead" only for Questions or Research of a run-ahead story. */
function laneOf(n, phase) {
  if (phase !== "questions" && phase !== "research") return "main";
  try {
    return laneFor({ phase, runAhead: labelNames(getIssue(Number(n))).includes("run-ahead") });
  } catch {
    return "main";
  }
}

/** True when a later phase sent the story back with docs/qrspi/<n>/needs-revision.md. */
function hasRevisionFile(n) {
  const issue = getIssue(n);
  try {
    gh(["api", `repos/${process.env.GITHUB_REPOSITORY}/contents/docs/qrspi/${n}/needs-revision.md?ref=${storyBranch(issue)}`, "--silent"]);
    return true;
  } catch {
    return false;
  }
}

const lintCache = new Map();
/** The linter's result for an issue from the event payload (S-45; the AI judge is #25): { problems, error }. Cached per run. */
async function lintResult(issue) {
  if (!lintCache.has(issue.number)) {
    const exists = (n) => {
      try {
        ghJson(["issue", "view", String(n), "--json", "number"]);
        return true;
      } catch {
        return false;
      }
    };
    lintCache.set(issue.number, await lintStoryAI({ body: issue.body || "", autopilot: labelNames(issue).includes("autopilot"), issueExists: exists }));
  }
  return lintCache.get(issue.number);
}

function pick(why) {
  if (holdsPicker()) {
    // #30: the account's Actions minutes are nearly used up. Stories in progress carry on (their
    // dispatches name an issue and never come here); no new one starts, a parked run-ahead story
    // waits (it continues through here), and nothing is labeled.
    emit({}, `${why}; Actions minutes are at the warning level (see the "Actions minutes" issue), so no new story is picked`);
    return;
  }
  const open = ghJson(["issue", "list", "--state", "open", "--limit", "200", "--json", "number,title,body,labels"]);
  const cache = new Map();
  const isClosed = (n) => {
    if (!cache.has(n)) cache.set(n, isClosedState(ghJson(["issue", "view", String(n), "--json", "state"]).state));
    return cache.get(n);
  };
  const { issue, reason, refused = [], runAhead = false, resume = false, phase = "questions" } = pickNext(open, isClosed);
  for (const r of refused) {
    // S-40: autopilot needs a feature branch to merge into. Refuse, once (blocked stories aren't candidates).
    editLabels(r.number, { add: ["blocked"] });
    comment(r.number, `**Autopilot refused:** ${r.reason}. Then remove \`blocked\`.`);
  }
  // S-46: claim the story before emitting it. Route runs are serialized (concurrency: factory-route),
  // so the next one sees the in-progress lock and picks nothing.
  // S-55: a run-ahead story is labeled run-ahead, not in-progress, so it never holds the lock; when
  // the lock frees it takes the lock and resumes at Design.
  if (issue && runAhead) editLabels(issue, { add: ["run-ahead"] });
  else if (issue && resume) editLabels(issue, { add: ["in-progress"], remove: ["run-ahead"] });
  else if (issue) editLabels(issue, { add: ["in-progress"] });
  emit(issue ? { issue, phase, lane: laneFor({ phase, runAhead }) } : {}, `${why}; picker: ${reason}`);
}

if (isPaused()) {
  // S-59: the workflow skips this step when paused; this is the backstop. Start nothing, touch nothing.
  emit({}, "paused: FACTORY_PAUSED is true; starting nothing");
  process.exit(0);
}
if (name === "issues" && event.action !== "unlabeled" && event.label?.name === "allow:workflows" && !isOwnEvent(name, event) && (event.sender?.login || "").toLowerCase() !== (event.repository?.owner?.login || process.env.GITHUB_REPOSITORY_OWNER || "").toLowerCase()) {
  // S-56: only the owner may open a story's workflows. Anyone else's label comes straight off.
  editLabels(event.issue.number, { remove: ["allow:workflows"] });
  comment(event.issue.number, `\`allow:workflows\` was removed: only the repo owner can add it (S-56).`);
  emit({}, `removed allow:workflows added by ${event.sender?.login || "unknown"}`);
  process.exit(0);
}
if (!isAllowedSender(name, event)) {
  // S-60: only the owner (and the factory App) can steer the factory with labels and comments.
  emit({}, `ignored: ${name} from ${event.sender?.login || "unknown"}, who isn't on the allow-list`);
  process.exit(0);
}
if ((name === "issues" || name === "issue_comment") && isCanary(event.issue)) {
  // S-61: canary.yml drives canaries by dispatch; labels and comments on them start nothing (no linter, no picker).
  emit({}, `ignored: #${event.issue.number} is a canary`);
  process.exit(0);
}
if (isOwnEvent(name, event)) {
  // The workflow's `if` already skips these; this is the backstop. The App's merges, labels and
  // comments are follow-ups of a run that already did the work (S-39).
  emit({}, `ignored: ${name} made by the factory (${event.sender.login})`);
  process.exit(0);
}
ensureLabels();

// `ready` runs the story linter first (S-45): a deterministic pass, then a model judges each [auto] criterion (#25).
const lint = name === "issues" && event.label?.name === "ready" ? await lintResult(event.issue) : null;

if (name === "workflow_dispatch") {
  const i = event.inputs || {};
  if (i.issue && i.phase === "merge" && !isAutopilot(getIssue(Number(i.issue)))) emit({}, `#${i.issue} is not on autopilot; not merging`);
  // `ci` waits for ci on a guided story's PR and never merges; an autopilot story's wait is `merge`.
  else if (i.issue && i.phase === "ci" && isAutopilot(getIssue(Number(i.issue)))) emit({ issue: i.issue, phase: "merge" }, "dispatch: an autopilot story's ci wait is its merge");
  else if (i.issue && i.phase) emit({ issue: i.issue, phase: i.phase, attempt: Number(i.attempt || 1), notes: i.notes || "", slice: i.slice || "", model: i.model || "", lane: laneOf(i.issue, i.phase) }, "dispatch");
  else pick("dispatch without an issue");
} else if (name === "issues" && event.label?.name === "autopilot") {
  // Autopilot added to a story that is parked at a gate: take the defaults and carry on.
  const n = event.issue.number;
  const issue = getIssue(n);
  const phase = currentPhase(issue);
  const labels = labelNames(issue);
  const refusal = issue.state === "OPEN" ? autopilotAddedRefusal(issue) : null;
  if (issue.state !== "OPEN") emit({}, `#${n} is closed`);
  else if (refusal) {
    // #53: the story is already in QRSPI and has no feature branch to merge into. Say so now; its
    // next phase would crash on it without a comment. Nothing else comes off, and no phase starts.
    editLabels(n, { add: ["blocked"] });
    comment(n, refusal);
    emit({}, `autopilot refused on #${n}: no valid target branch`);
  } else if (labels.includes("needs-clarification") && phase === "questions") {
    editLabels(n, { remove: ["needs-clarification"] });
    comment(n, "**Autopilot:** going ahead with the default answers in questions.md.");
    emit({ issue: n, phase: "research", notes: "Autopilot: the reviewer did not answer; use the default given for each question." }, "autopilot took the question defaults");
  } else if (labels.includes("awaiting-approval") && phase === "design" && !hasRevisionFile(n)) {
    editLabels(n, { remove: ["awaiting-approval"] });
    comment(n, "**Autopilot:** design approved automatically.");
    emit({ issue: n, phase: "structure" }, "autopilot approved the design");
  } else if (labels.includes("in-review")) {
    emit({ issue: n, phase: "merge" }, "autopilot merges a story already in review");
  } else {
    pick(`label "autopilot" added to #${n}`);
  }
} else if (lint?.error) {
  // #25: the model gave no valid answer after the retry. That is the linter's failure, not the story's:
  // park the story as blocked with the reason, and don't send it back as needs-clarification.
  const n = event.issue.number;
  editLabels(n, { add: ["blocked"], remove: ["ready"] });
  comment(n, [
    "**Action needed:** the story linter couldn't judge this story, so the factory didn't start it.",
    "",
    `Failure reason: ${lint.error}`,
    ...(lint.problems.length ? ["", "Problems found by the fixed rules:", ...lint.problems.map((p) => `- ${p}`)] : []),
    "",
    "Nothing is wrong with the story that the linter could see. Remove `blocked` and add `ready` to try again.",
  ].join("\n"));
  emit({}, `#${n} blocked: the lint model failed (${lint.error})`);
} else if (lint?.problems.length) {
  // S-45: a story the factory can't prove goes back before it starts.
  const n = event.issue.number;
  const problems = lint.problems;
  editLabels(n, { add: ["needs-clarification"], remove: ["ready"] });
  comment(n, [
    "**The story linter sent this back** before the factory started it:",
    "",
    ...problems.map((p) => `- ${p}`),
    "",
    "Edit the issue, remove `needs-clarification`, and add `ready` again. The rules are in `docs/factory.md` (\"The story linter\").",
  ].join("\n"));
  emit({}, `#${n} failed the story linter (${problems.length} problem(s))`);
} else if (name === "issues") {
  pick(`label "${event.label?.name}" added to #${event.issue.number}`);
} else if (name === "pull_request") {
  // Close the story here too: "Closes #n" may already have closed it, and completeStory handles both.
  const n = issueFromBranch(event.pull_request.head.ref);
  const intoDefault = event.pull_request.base.ref === event.repository.default_branch;
  const story = n ? getIssue(n) : null;
  const labels = story ? labelNames(story) : [];
  const early = n && !labels.includes("in-review");
  const EARLY = `PR #${event.pull_request.number} was merged before this story reached \`in-review\`, so only its planning notes landed. The story stays open and continues where it was. Merge story PRs only after the issue says **Ready for review**.`;
  if (n && !intoDefault) {
    // #52: an autopilot story's PR that the owner merged into its feature branch finishes the story
    // (the factory's comments say "or merge it yourself"). The factory's own merge never comes here.
    const { action, why } = featureMergeAction(event, story);
    const base = event.pull_request.base.ref;
    if (action === "complete") {
      finishHandMerge({ n, prNumber: event.pull_request.number, base }, { complete: completeStory, summary: finishLog, syncBatch: (branch) => syncBatchPr({ branch }), pick });
    } else if (action === "early") {
      comment(n, EARLY);
      emit({}, `PR #${event.pull_request.number} merged early into ${base}; #${n} stays open`);
    } else {
      // S-46: merged into some other branch. The story finishes when its own PR reaches its base.
      emit({}, `PR #${event.pull_request.number} merged into ${base}, not ${event.repository.default_branch}; #${n} stays open (${why})`);
    }
  } else if (n && labels.includes("manual")) {
    // S-46: manual stories never reach in-review; merging their PR into main completes them.
    completeStory(n, event.pull_request.number);
    pick(`manual story #${n}'s PR #${event.pull_request.number} merged`);
  } else if (early) {
    // Merged before Implement finished: only QRSPI notes landed. Keep the story open and in place.
    comment(n, EARLY);
    emit({}, `PR #${event.pull_request.number} merged early; #${n} stays open`);
  } else if (n) {
    completeStory(n, event.pull_request.number);
    try {
      finishLog(n); // S-55: the usage summary
    } catch (e) {
      console.log(`log summary for #${n} not written: ${e.message}`);
    }
    pick(`PR #${event.pull_request.number} merged`);
  } else {
    pick(`PR #${event.pull_request.number} merged`);
  }
} else if (name === "issue_comment") {
  const body = event.comment.body.trim();
  if (event.comment.user.login !== event.repository.owner.login) {
    emit({}, "comment is not from the repo owner");
  } else {
    let n = event.issue.number;
    if (event.issue.pull_request) {
      const pr = ghJson(["pr", "view", String(n), "--json", "headRefName"]);
      n = issueFromBranch(pr.headRefName);
    }
    const issue = n ? getIssue(n) : null;
    const phase = issue && currentPhase(issue);
    const labels = issue ? labelNames(issue) : [];
    if (!issue || !phase) {
      emit({}, "comment is not on a story that is in QRSPI");
    } else if (/^\/approve\b/.test(body)) {
      if (labels.includes("needs-clarification") && phase === "questions") {
        editLabels(n, { remove: ["needs-clarification"] });
        emit({ issue: n, phase: "research", lane: laneFor({ phase: "research", runAhead: labels.includes("run-ahead") }) }, "questions answered");
      } else if (labels.includes("awaiting-approval") && phase === "design" && !hasRevisionFile(n)) {
        editLabels(n, { remove: ["awaiting-approval"] });
        emit({ issue: n, phase: "structure" }, "design approved");
      } else {
        comment(n, "Nothing on this story is waiting for `/approve` right now.");
        emit({}, "nothing to approve");
      }
    } else if (/^\/revise\b/.test(body)) {
      const notes = body.replace(/^\/revise\b/, "").trim();
      if (!notes) {
        comment(n, "Usage: `/revise <what to change>`. The current phase reruns with your notes.");
        emit({}, "revise without notes");
      } else {
        editLabels(n, { remove: labels.filter((l) => ["needs-clarification", "awaiting-approval", "blocked"].includes(l)) });
        emit({ issue: n, phase, notes: `The reviewer asked for a revision: ${notes}` }, "revise");
      }
    } else {
      emit({}, "not a factory command");
    }
  }
} else {
  emit({}, `ignored event ${name}`);
}

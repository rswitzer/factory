#!/usr/bin/env node
// The wait for ci on a finished story's PR. Review marks the PR ready, which starts its one ci run;
// this job waits for it, so checks that only run there (config `prOnlyChecks`, e.g. a slow UI suite)
// are proved before anyone is told the story is done.
//   ci passes   -> autopilot (ADR-014): merge into the story's feature branch (never main, S-40), close
//                  the story, start the next one. Guided: say "Ready for review" and release the lock.
//   ci fails    -> the failed steps and the end of the log go back to Implement, once. A second
//                  failure stops the story for the owner.
//   no verdict  -> say so; guided stories go to the reviewer anyway. A project with no ci.yml
//                  gets that at once instead of a wait.
// Autopilot refuses to merge when the PR head's implementation.md leaves an acceptance criterion unmet (S-31).
// The story holds `in-progress` through the wait (phase.mjs keeps it), so nothing else starts in between.
//   node "$FACTORY_DIR"/scripts/automerge.mjs <issue>
import { pathToFileURL } from "node:url";
import { finishLog } from "./log-comment.mjs";
import { syncBatchPr } from "./batch-summary.mjs";
import { unmetCriteria } from "./check-phase.mjs";
import {
  baseMismatchComment,
  CI_MARKER,
  ciBackNotes,
  ciVerdict,
  comment,
  completeStory,
  decideAfterCi,
  dispatch,
  editLabels,
  failedLogTail,
  getIssue,
  gh,
  ghJson,
  isAutopilot,
  isMissingWorkflow,
  labelNames,
  mergeComment,
  parseCriteria,
  storyBase,
  storyBranch,
  unmetComment,
} from "./lib.mjs";

const POLL_SECONDS = 30;
const sleep = (s) => new Promise((r) => setTimeout(r, s * 1000));

/** The failed ci run for `sha`: its link, the steps that failed and the end of its log. Never throws. */
function failureDetail(runs, sha) {
  const run = (runs || []).find((r) => r.headSha === sha && r.status === "completed" && r.conclusion === "failure");
  if (!run?.databaseId) return { failedSteps: [], tail: "", runUrl: run?.url || "" };
  let failedSteps = [];
  let tail = "";
  try {
    const { jobs = [] } = ghJson(["run", "view", String(run.databaseId), "--json", "jobs"]) || {};
    failedSteps = jobs.flatMap((j) => (j.steps || []).filter((s) => s.conclusion === "failure").map((s) => `${j.name} / ${s.name}`));
  } catch (e) {
    console.log(`failed steps of run ${run.databaseId} not read: ${e.message}`);
  }
  try {
    tail = failedLogTail(gh(["run", "view", String(run.databaseId), "--log-failed"], { maxBuffer: 256 * 1024 * 1024 }));
  } catch (e) {
    console.log(`failed log of run ${run.databaseId} not read: ${e.message}`);
  }
  return { failedSteps, tail, runUrl: run.url || "" };
}

async function main(n, { waitMinutes = Number(process.env.AUTOMERGE_WAIT_MINUTES || 25) } = {}) {
  const issue = getIssue(n);
  if (issue.state !== "OPEN") throw new Error(`#${n} is closed`);
  const auto = isAutopilot(issue);

  const branch = storyBranch(issue);
  const base = storyBase(issue); // throws when an autopilot story doesn't name a valid feature branch
  const prs = ghJson(["pr", "list", "--head", branch, "--state", "open", "--json", "number,url,headRefOid,baseRefName,isDraft"]) || [];
  if (!prs.length && !auto) {
    // The owner merged or closed it during the wait; the router's pull_request run finishes the story.
    console.log(`no open PR for ${branch}; nothing to wait for`);
    return;
  }
  if (!prs.length) throw new Error(`no open PR for ${branch}`);
  const pr = prs[0];
  if (pr.baseRefName !== base) {
    // #53: stop for the owner with the reason, instead of a failed job and a stall comment that says to rerun it.
    const owner = process.env.GITHUB_REPOSITORY_OWNER || "";
    editLabels(n, { add: ["blocked"], remove: ["in-progress"] });
    gh(["issue", "edit", String(n), "--add-assignee", owner]);
    comment(n, baseMismatchComment({ pr, base, auto, n, owner }));
    if (!auto) dispatch({}); // as after a second ci failure: a guided story's PR is the owner's now
    console.log(`PR #${pr.number} targets ${pr.baseRefName}, not ${base}; #${n} is blocked`);
    return;
  }
  if (pr.isDraft) throw new Error(`PR #${pr.number} is still a draft; Review has not passed`);

  // The owner reran the wait after the watchdog (or a failed ci) stopped the story: it is running again.
  if (labelNames(issue).includes("blocked")) editLabels(n, { remove: ["blocked"] });

  const criteria = parseCriteria(issue.body);
  if (auto) {
    // Re-run Implement's acceptance-criteria check on the exact commit that would merge.
    const implPath = `docs/qrspi/${n}/implementation.md`;
    let impl;
    try {
      impl = gh(["api", "-H", "Accept: application/vnd.github.raw", `repos/{owner}/{repo}/contents/${implPath}?ref=${pr.headRefOid}`]);
    } catch {
      impl = null;
    }
    const unmet = impl == null ? [{ id: "implementation.md", reason: `is missing on ${pr.headRefOid.slice(0, 7)}` }] : unmetCriteria(impl, criteria);
    if (unmet.length) {
      editLabels(n, { add: ["blocked"], remove: ["in-progress"] });
      comment(n, unmetComment({ prUrl: pr.url, sha: pr.headRefOid, unmet, issue: n }));
      console.log(`not merging #${pr.number}: ${unmet.map((u) => u.id).join(", ")} unmet`);
      return;
    }
  }

  const deadline = Date.now() + waitMinutes * 60_000;
  let verdict;
  let runs;
  for (;;) {
    try {
      runs = ghJson(["run", "list", "--workflow", "ci.yml", "--branch", branch, "--limit", "20", "--json", "databaseId,url,headSha,status,conclusion"]);
    } catch (e) {
      // A project with no ci.yml has nothing to wait for; crashing here would hold the lock until the watchdog.
      if (!isMissingWorkflow(`${e.stderr || ""} ${e.message}`)) throw e;
      verdict = "none";
      console.log("this project has no ci.yml workflow; nothing to wait for");
      break;
    }
    verdict = ciVerdict(runs, pr.headRefOid);
    console.log(`ci on ${pr.headRefOid.slice(0, 7)}: ${verdict}`);
    if (verdict !== "pending" || Date.now() >= deadline) break;
    await sleep(POLL_SECONDS);
  }

  // The wait is long. If the owner merged or closed the PR meanwhile, the router's pull_request run
  // finished the story (or the owner took it over): don't comment on it, relabel it or send it back.
  if (getIssue(n).state !== "OPEN") {
    console.log(`#${n} was closed during the wait; nothing to do`);
    return;
  }
  const prState = ghJson(["pr", "view", String(pr.number), "--json", "state"])?.state;
  if (prState !== "OPEN") {
    // #52: the owner merged an autopilot story's PR by hand; the router's pull_request run finishes
    // the story (it may not have got there yet). A PR closed without merging is still an error.
    if (auto && prState !== "MERGED") throw new Error(`PR #${pr.number} was closed during the wait, but #${n} is still open`);
    console.log(`PR #${pr.number} was merged or closed during the wait; nothing to do`);
    return;
  }

  const priorFailures = verdict === "failure" ? (ghJson(["issue", "view", String(n), "--json", "comments"])?.comments || []).filter((c) => (c.body || "").includes(CI_MARKER)).length : 0;
  const action = decideAfterCi({ verdict, autopilot: auto, priorFailures });
  console.log(`#${n}: ${action}`);

  if (action === "merge") {
    gh(["pr", "merge", String(pr.number), "--merge", "--match-head-commit", pr.headRefOid]);
    // On record: what went live, and which [human] criteria nobody looked at first.
    comment(n, mergeComment({ prUrl: pr.url, base, criteria }));
    // The router ignores the App's own pull_request event (S-39), so this is the one place the story finishes.
    completeStory(n, pr.number);
    try {
      finishLog(n); // S-55: the usage summary in the story's log comment
    } catch (e) {
      console.log(`log summary for #${n} not written: ${e.message}`);
    }
    // S-48: once the batch's last queued story is in, open (or refresh) the draft batch PR into main.
    try {
      if (base !== (process.env.DEFAULT_BRANCH || "main")) console.log(`batch PR for ${base}: ${syncBatchPr({ branch: base })}`);
    } catch (e) {
      console.log(`batch PR for ${base} not updated: ${e.message}`);
    }
    dispatch({});
    console.log(`merged #${pr.number} into ${base}; closed #${n}`);
  } else if (action === "ready") {
    editLabels(n, { remove: ["in-progress"] });
    comment(n, `**\`ci\` passed. Ready for review:** ${pr.url}`);
    dispatch({}); // start the next story, if one is ready and unblocked
  } else if (action === "back") {
    const detail = failureDetail(runs, pr.headRefOid);
    // Back to a draft, so the fix's pushes start no ci run until Review passes again (S-39).
    gh(["pr", "ready", String(pr.number), "--undo"]);
    try {
      gh(["pr", "edit", String(pr.number), "--title", `[WIP] ${issue.title}`]); // in progress again, as before Review passed
    } catch (e) {
      console.log(`PR #${pr.number} title not changed: ${e.message}`);
    }
    editLabels(n, { remove: ["in-review"] });
    const where = detail.runUrl ? `[\`ci\` failed](${detail.runUrl})` : "`ci` failed";
    const steps = detail.failedSteps.length ? `:\n${detail.failedSteps.map((s) => `- ${s}`).join("\n")}` : ".";
    comment(n, `${CI_MARKER}**${where} on ${pr.url}**; Implement fixes it once${steps}`);
    dispatch({ issue: n, phase: "implement", slice: String(lastSlice(n, branch)), notes: ciBackNotes(detail) });
  } else if (action === "blocked") {
    editLabels(n, { add: ["blocked"], remove: ["in-progress"] });
    gh(["issue", "edit", String(n), "--add-assignee", process.env.GITHUB_REPOSITORY_OWNER || ""]);
    comment(n, `${CI_MARKER}Action needed: @${process.env.GITHUB_REPOSITORY_OWNER}, **\`ci\` failed again on ${pr.url}** after one fix. Fix it on the branch in a session (each push runs \`ci\`), then merge the PR yourself${auto ? ` or rerun the factory with issue \`${n}\` and phase \`merge\`` : ""}.`);
    if (!auto) dispatch({}); // a guided story's PR is the owner's now; the queue moves on
  } else if (auto) {
    editLabels(n, { remove: ["in-progress"] });
    const why = action === "no-ci" ? "this project has no `ci.yml` workflow, and autopilot merges only after `ci` passes. Add one, then run" : `\`ci\` had not finished after ${waitMinutes} minutes. Run`;
    comment(n, `**Autopilot did not merge ${pr.url}:** ${why} the factory workflow with issue \`${n}\` and phase \`merge\` to try again, or merge it yourself.`);
  } else {
    editLabels(n, { remove: ["in-progress"] });
    const why =
      action === "no-ci"
        ? "This project has no `ci.yml` workflow, so nothing ran on the PR: the slice checkpoints and the full gate are the only proof."
        : `\`ci\` had not finished after ${waitMinutes} minutes, so check it on the PR before you merge. To have the factory wait again, run the factory workflow with issue \`${n}\` and phase \`ci\`.`;
    comment(n, `**Ready for review:** ${pr.url}\n\n${why}`);
    dispatch({});
  }
}

/** The story's last slice, from progress.json on its branch (Implement's fix round reruns it). */
function lastSlice(n, branch) {
  try {
    return JSON.parse(gh(["api", "-H", "Accept: application/vnd.github.raw", `repos/{owner}/{repo}/contents/docs/qrspi/${n}/progress.json?ref=${branch}`])).slices || 1;
  } catch {
    return 1;
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) await main(Number(process.argv[2]));

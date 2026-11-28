#!/usr/bin/env node
// Autopilot merge (ADR-014): wait for ci on the story PR's head commit, merge it into the base branch,
// close the story and start the next one. Autopilot merges only into the story's feature branch (S-40):
// nothing deploys until the owner merges that branch into main. It never starts deploy.yml.
// Refuses to merge when the PR head's implementation.md leaves an acceptance criterion unmet (S-31).
//   node "$FACTORY_DIR"/scripts/automerge.mjs <issue>
import { finishLog } from "./log-comment.mjs";
import { syncBatchPr } from "./batch-summary.mjs";
import { unmetCriteria } from "./check-phase.mjs";
import {
  ciVerdict,
  comment,
  completeStory,
  dispatch,
  editLabels,
  getIssue,
  gh,
  ghJson,
  isAutopilot,
  mergeComment,
  parseCriteria,
  storyBase,
  storyBranch,
  unmetComment,
} from "./lib.mjs";

const n = Number(process.argv[2]);
const WAIT_MINUTES = Number(process.env.AUTOMERGE_WAIT_MINUTES || 25);
const POLL_SECONDS = 30;

const issue = getIssue(n);
if (issue.state !== "OPEN") throw new Error(`#${n} is closed`);
if (!isAutopilot(issue)) throw new Error(`#${n} is not on autopilot`);

const branch = storyBranch(issue);
const base = storyBase(issue); // throws unless the story names a valid feature branch
const prs = ghJson(["pr", "list", "--head", branch, "--state", "open", "--json", "number,url,headRefOid,baseRefName,isDraft"]) || [];
if (!prs.length) throw new Error(`no open PR for ${branch}`);
const pr = prs[0];
if (pr.baseRefName !== base) throw new Error(`PR #${pr.number} targets ${pr.baseRefName}, not ${base}; refusing to merge`);
if (pr.isDraft) throw new Error(`PR #${pr.number} is still a draft; Implement has not finished`);

// Re-run Implement's acceptance-criteria check on the exact commit that would merge.
const criteria = parseCriteria(issue.body);
const implPath = `docs/qrspi/${n}/implementation.md`;
let impl = null;
try {
  impl = gh(["api", "-H", "Accept: application/vnd.github.raw", `repos/{owner}/{repo}/contents/${implPath}?ref=${pr.headRefOid}`]);
} catch {
  impl = null;
}
const unmet = impl == null ? [{ id: "implementation.md", reason: `is missing on ${pr.headRefOid.slice(0, 7)}` }] : unmetCriteria(impl, criteria);
if (unmet.length) {
  editLabels(n, { add: ["blocked"] });
  comment(n, unmetComment({ prUrl: pr.url, sha: pr.headRefOid, unmet, issue: n }));
  console.log(`not merging #${pr.number}: ${unmet.map((u) => u.id).join(", ")} unmet`);
  process.exit(0);
}

const sleep = (s) => new Promise((r) => setTimeout(r, s * 1000));
const deadline = Date.now() + WAIT_MINUTES * 60_000;
let verdict = "pending";
while (Date.now() < deadline) {
  const runs = ghJson(["run", "list", "--workflow", "ci.yml", "--branch", branch, "--limit", "20", "--json", "headSha,status,conclusion"]);
  verdict = ciVerdict(runs, pr.headRefOid);
  console.log(`ci on ${pr.headRefOid.slice(0, 7)}: ${verdict}`);
  if (verdict !== "pending") break;
  await sleep(POLL_SECONDS);
}

if (verdict === "success") {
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
} else if (verdict === "failure") {
  editLabels(n, { add: ["blocked"] });
  comment(n, `**Autopilot did not merge ${pr.url}:** \`ci\` failed on its last commit. Fix it in a session, then merge it yourself or rerun the factory with issue \`${n}\` and phase \`merge\`.`);
} else {
  comment(n, `**Autopilot did not merge ${pr.url}:** \`ci\` had not finished after ${WAIT_MINUTES} minutes. Run the factory workflow with issue \`${n}\` and phase \`merge\` to try again, or merge it yourself.`);
}

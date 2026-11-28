#!/usr/bin/env node
// Batch review (S-48, #97): one draft PR per finished feature branch, with every [human] check listed.
//   node "$FACTORY_DIR"/scripts/batch-summary.mjs feature/<name>   -> prints the summary markdown
// The merge job calls syncBatchPr after each autopilot merge into a feature branch: once no open story
// targeting the branch is `ready` or `in-progress`, it opens a draft PR `Batch: <branch>` into the
// default branch, or edits the open one's body. It never marks the PR ready and never merges it.
import { pathToFileURL } from "node:url";
import { BASE_BRANCH, gh, ghJson, isAutopilot, issueFromBranch, labelNames, parseCriteria, parseTargetBranch } from "./lib.mjs";
import { MARKER as SHOTS_MARKER } from "./screenshot-pr.mjs";

export const batchTitle = (branch) => `Batch: ${branch}`;

/**
 * The batch PR body. `prs`: [{ number, title, url, issue, criteria, shotsUrl }] in merge order, where
 * `criteria` comes from parseCriteria(issue body) and `shotsUrl` is the screenshots comment, if any.
 */
export function batchSummary({ branch, base = BASE_BRANCH, prs }) {
  const lines = [
    `<!-- factory-batch:${branch} -->`,
    `## Batch: \`${branch}\``,
    "",
    `${prs.length} autopilot ${prs.length === 1 ? "story" : "stories"} merged into \`${branch}\`. Nothing here is live until you merge this PR into \`${base}\`. The factory opened it as a draft and never merges it.`,
    "",
    "Check each `[human]` criterion below, then mark the PR ready and merge it.",
    "",
  ];
  for (const pr of prs) {
    lines.push(`### #${pr.issue}: ${pr.title.replace(/^\[WIP\]\s*/, "")}`, "", `PR: ${pr.url}${pr.shotsUrl ? ` · [screenshots](${pr.shotsUrl})` : ""}`, "");
    const human = (pr.criteria || []).filter((c) => c.kind === "human");
    if (human.length) lines.push(...human.map((c) => `- [ ] ${c.id}: ${c.text}`));
    else lines.push("- No `[human]` criteria.");
    lines.push("");
  }
  if (!prs.length) lines.push("No story PRs have merged into this branch yet.");
  return lines.join("\n").trimEnd() + "\n";
}

/** Whether any open story still targets the branch and is waiting to run or running. */
export function batchStillRunning(openIssues, branch) {
  return openIssues.some((i) => {
    const labels = labelNames(i);
    return isAutopilot(i) && parseTargetBranch(i.body) === branch && (labels.includes("ready") || labels.includes("in-progress"));
  });
}

/** Gather the merged story PRs for a branch, with their issues' criteria and screenshot links. */
export function collectBatch(branch, run = ghJson) {
  const merged = (run(["pr", "list", "--base", branch, "--state", "merged", "--limit", "100", "--json", "number,title,url,headRefName,mergedAt"]) || [])
    .filter((p) => issueFromBranch(p.headRefName))
    .sort((a, b) => String(a.mergedAt).localeCompare(String(b.mergedAt)));
  return merged.map((p) => {
    const issue = issueFromBranch(p.headRefName);
    const body = run(["issue", "view", String(issue), "--json", "body"])?.body || "";
    const comments = run(["api", `repos/{owner}/{repo}/issues/${p.number}/comments`]) || [];
    const shots = comments.find((c) => (c.body || "").includes(SHOTS_MARKER));
    return { number: p.number, title: p.title, url: p.url, issue, criteria: parseCriteria(body), shotsUrl: shots?.html_url || "" };
  });
}

/**
 * Open or update the batch PR for `branch`. `run(args)` returns parsed JSON for JSON calls; `exec(args)`
 * runs a gh command. Returns "running" (stories still queued), "created" or "updated".
 */
export function syncBatchPr({ branch, base = BASE_BRANCH, run = ghJson, exec = gh }) {
  const open = run(["issue", "list", "--state", "open", "--limit", "300", "--json", "number,body,labels"]) || [];
  if (batchStillRunning(open, branch)) return "running";
  const body = batchSummary({ branch, base, prs: collectBatch(branch, run) });
  const existing = (run(["pr", "list", "--head", branch, "--base", base, "--state", "open", "--json", "number"]) || [])[0];
  if (existing) {
    exec(["pr", "edit", String(existing.number), "--body", body]);
    return "updated";
  }
  exec(["pr", "create", "--draft", "--base", base, "--head", branch, "--title", batchTitle(branch), "--body", body]);
  return "created";
}

if (import.meta.url === pathToFileURL(process.argv[1]).href) {
  const branch = process.argv[2];
  if (!branch) {
    console.error("usage: node $FACTORY_DIR/scripts/batch-summary.mjs feature/<name>");
    process.exit(2);
  }
  process.stdout.write(batchSummary({ branch, prs: collectBatch(branch) }));
}

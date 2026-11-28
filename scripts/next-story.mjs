#!/usr/bin/env node
// Deterministic picker (ADR-010). Prints the issue number of the next story to start, or nothing.
//
// Rules:
// - If any open issue has `in-progress`, a story holds the serial lock: pick nothing.
// - Candidates are open issues labeled `ready` with no phase:* label and none of
//   in-progress, in-review, blocked, manual, done.
// - Take the lowest-numbered candidate whose `Blocked by` issues are all closed.
// - An autopilot candidate without a valid `Target branch: feature/<name>` is refused (S-40):
//   returned in `refused` for route.mjs to label `blocked`, and skipped.
import { pathToFileURL } from "node:url";
import { ghJson, isAutopilot, isClosedState, labelNames, parseBlockedBy, parseTargetBranch, setOutput, targetError } from "./lib.mjs";

// `canary`: factory evals (S-61) are started by canary.yml, never by the picker.
const EXCLUDE = new Set(["in-progress", "in-review", "blocked", "manual", "done", "canary"]);

export function pickNext(openIssues, isClosed) {
  // A canary in progress doesn't hold the story lock; the factory's concurrency group serializes runs.
  const lockedBy = openIssues.find((i) => labelNames(i).includes("in-progress") && !labelNames(i).includes("canary"));
  if (lockedBy) return { issue: null, reason: `#${lockedBy.number} holds the lock (in-progress)` };

  const candidates = openIssues
    .filter((i) => {
      const labels = labelNames(i);
      return labels.includes("ready") && !labels.some((l) => EXCLUDE.has(l) || l.startsWith("phase:"));
    })
    .sort((a, b) => a.number - b.number);

  const refused = [];
  for (const c of candidates) {
    if (isAutopilot(c)) {
      const err = targetError(parseTargetBranch(c.body));
      if (err) {
        refused.push({ number: c.number, reason: err });
        continue;
      }
    }
    const open = parseBlockedBy(c.body).filter((n) => !isClosed(n));
    if (open.length === 0) return { issue: c.number, reason: `#${c.number} is ready and unblocked`, refused };
  }
  const reason = candidates.length > refused.length ? "every ready story is blocked" : candidates.length ? "every ready story was refused" : "no ready stories";
  return { issue: null, reason, refused };
}

if (import.meta.url === pathToFileURL(process.argv[1]).href) {
  const open = ghJson(["issue", "list", "--state", "open", "--limit", "200", "--json", "number,title,body,labels"]);
  const cache = new Map();
  const isClosed = (n) => {
    if (!cache.has(n)) cache.set(n, isClosedState(ghJson(["issue", "view", String(n), "--json", "state"]).state));
    return cache.get(n);
  };
  const { issue, reason } = pickNext(open, isClosed);
  console.error(`picker: ${reason}`);
  if (issue) console.log(issue);
  setOutput("issue", issue ?? "");
}

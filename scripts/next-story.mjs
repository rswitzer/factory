#!/usr/bin/env node
// Deterministic picker (ADR-010). Prints the issue number of the next story to start, or nothing.
//
// Rules:
// - If any open issue has `in-progress`, a story holds the serial lock: pick nothing.
// - Candidates are open issues labeled `ready` with no phase:* label and none of
//   in-progress, in-review, blocked, manual, done.
// - Take the lowest-numbered candidate whose `Blocked by` issues are all closed. A story that ran
//   ahead (label `run-ahead`, its Research done) goes first, and resumes at Design.
// - Run-ahead (S-55): while the lock holder waits on the reviewer (awaiting-approval,
//   needs-clarification) or is an autopilot story in phase:implement, the next candidate may run
//   Questions and Research only, labeled `run-ahead`. One run-ahead story at a time.
// - An autopilot candidate without a valid `Target branch: feature/<name>` is refused (S-40):
//   returned in `refused` for route.mjs to label `blocked`, and skipped.
import { pathToFileURL } from "node:url";
import { refuseReason } from "./allow-workflows.mjs";
import { ghJson, isAutopilot, isClosedState, labelNames, parseBlockedBy, parseTargetBranch, setOutput, targetError } from "./lib.mjs";

// `canary`: factory evals (S-61) are started by canary.yml, never by the picker.
// `factory-minutes`: the factory's own Actions minutes warning (#30) is not a story, whatever else it is labeled.
const EXCLUDE = new Set(["in-progress", "in-review", "blocked", "manual", "done", "canary", "factory-minutes"]);

/** Whether the lock holder is waiting, so the next story may run ahead (Questions and Research only). */
export function holderWaits(issue) {
  const l = labelNames(issue);
  return l.includes("awaiting-approval") || l.includes("needs-clarification") || (l.includes("autopilot") && l.includes("phase:implement"));
}

/** The phase lane a run uses: run-ahead runs (Questions, Research) get their own; Implement never does. */
export function laneFor({ phase, runAhead }) {
  return runAhead && (phase === "questions" || phase === "research") ? "ahead" : "main";
}

function firstCandidate(openIssues, isClosed, skip) {
  const candidates = openIssues
    .filter((i) => {
      const labels = labelNames(i);
      return i.number !== skip && labels.includes("ready") && !labels.some((l) => EXCLUDE.has(l) || l.startsWith("phase:"));
    })
    // A story that already ran ahead goes first; then lowest number.
    .sort((a, b) => Number(labelNames(b).includes("run-ahead")) - Number(labelNames(a).includes("run-ahead")) || a.number - b.number);
  const refused = [];
  for (const c of candidates) {
    const wf = refuseReason(labelNames(c));
    if (wf) {
      refused.push({ number: c.number, reason: wf });
      continue;
    }
    if (isAutopilot(c)) {
      const err = targetError(parseTargetBranch(c.body));
      if (err) {
        refused.push({ number: c.number, reason: err });
        continue;
      }
    }
    const open = parseBlockedBy(c.body).filter((n) => !isClosed(n));
    if (open.length === 0) return { found: c, refused };
  }
  const reason = candidates.length > refused.length ? "every ready story is blocked" : candidates.length ? "every ready story was refused" : "no ready stories";
  return { found: null, refused, reason };
}

export function pickNext(openIssues, isClosed) {
  // A canary in progress doesn't hold the story lock; the factory's concurrency group serializes runs.
  const lockedBy = openIssues.find((i) => labelNames(i).includes("in-progress") && !labelNames(i).includes("canary"));
  if (lockedBy) {
    if (!holderWaits(lockedBy)) return { issue: null, reason: `#${lockedBy.number} holds the lock (in-progress)` };
    const ahead = openIssues.find((i) => labelNames(i).includes("run-ahead"));
    if (ahead) return { issue: null, reason: `#${lockedBy.number} holds the lock; #${ahead.number} is already running ahead` };
    const { found, refused, reason } = firstCandidate(openIssues, isClosed, lockedBy.number);
    if (!found) return { issue: null, reason: `#${lockedBy.number} holds the lock; nothing to run ahead (${reason})`, refused };
    return { issue: found.number, runAhead: true, phase: "questions", reason: `#${lockedBy.number} is waiting, so #${found.number} runs ahead (Questions and Research only)`, refused };
  }
  const { found, refused, reason } = firstCandidate(openIssues, isClosed);
  if (!found) return { issue: null, reason, refused };
  if (labelNames(found).includes("run-ahead")) return { issue: found.number, resume: true, phase: "design", reason: `#${found.number} ran ahead; it continues at Design`, refused };
  return { issue: found.number, phase: "questions", reason: `#${found.number} is ready and unblocked`, refused };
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

// The Review phase's verdict (S-54, #26), read from review.md. Deterministic: the agent writes
// findings, this script decides what happens next.
//   nothing blocking (and every AC met)  -> "ready": the PR goes ready for the reviewer
//   blocking, and the loop may go on      -> "back": Implement fixes them, then Review again
//   blocking, and a stop rule fires       -> "blocked": Action needed, assigned to the owner
// #26: the stop rules, checked in this order:
//   serious      a **blocking, serious** finding: it can't wait for another Implement run
//   needs-owner  a **blocking, needs-owner** finding: only the owner can settle it
//   max rounds   Implement has had `reviewRounds` fix rounds (config, default 3) since the last reset
//   no progress  this review's blocking problems aren't fewer than the previous review's
// "Blocking" (the prompt defines it for the agent): correctness bugs, unmet acceptance criteria,
// weakened tests or checks, changes outside the story's scope. Style and cleanup are non-blocking.
import { AC_LINE, FINDING, h2Sections } from "./check-phase.mjs";

export const REVIEW_MARKER = (k) => `<!-- factory-review:${k} -->`;
/** #26: the default number of fix rounds Review may send back to Implement (`reviewRounds`). */
export const DEFAULT_REVIEW_ROUNDS = 3;

const strip = (p) => p.replace(/^[-*]\s+/, "");
const list = (problems) => problems.map((p) => `- ${strip(p)}`).join("\n");

/** Blocking findings, serious and needs-owner ones, and unmet ACs from review.md. */
export function readReview(md) {
  const s = h2Sections(md || "");
  const findings = (s.get("Findings") || "").split("\n").filter((l) => FINDING.test(l));
  const blocking = findings.filter((l) => /^\s*[-*]\s+\*\*blocking/i.test(l)).map((l) => l.trim());
  const serious = blocking.filter((l) => /,\s*serious\*\*/i.test(l));
  const needsOwner = blocking.filter((l) => /,\s*needs-owner\*\*/i.test(l));
  const unmet = (s.get("Acceptance criteria") || "")
    .split("\n")
    .map((l) => AC_LINE.exec(l))
    .filter((m) => m && m[2].toLowerCase() === "unmet")
    .map((m) => `${m[1]} unmet: ${m[3].trim()}`);
  return { blocking, serious, needsOwner, unmet };
}

// ---- #26: the rounds so far, from the markers on the story's comments ----

/** The marker on a back-to-Implement comment: the round's problem count and problems, for later rounds. */
export const backMarker = (count, problems) => REVIEW_MARKER(`back:${Buffer.from(JSON.stringify({ count, problems })).toString("base64")}`);
/** The marker on a stop comment. A `/revise` after it starts a new budget of rounds. */
export const STOPPED_MARKER = REVIEW_MARKER("stopped");
const BACK = /<!-- factory-review:back:([A-Za-z0-9+/=]*) -->/;
// Before #26 both the back comment and the stop comment carried this one marker.
const LEGACY = REVIEW_MARKER("blocking");

/**
 * The fix rounds since the last reset, oldest first: [{ count, problems }]. A stop comment or a
 * `/revise` comment resets the budget, so a story the owner sends back gets a fresh set of rounds.
 * `comments`: the issue's comments in order ({ body }).
 */
export function reviewHistory(comments = []) {
  let rounds = [];
  for (const { body = "" } of comments) {
    if (body.includes(STOPPED_MARKER) || /^\/revise\b/.test(body.trim()) || (body.includes(LEGACY) && body.includes("Review stopped this story"))) {
      rounds = [];
      continue;
    }
    const m = BACK.exec(body);
    if (m) {
      try {
        const { count, problems } = JSON.parse(Buffer.from(m[1], "base64").toString("utf8"));
        rounds.push({ count: Number.isInteger(count) ? count : null, problems: Array.isArray(problems) ? problems : [] });
      } catch {
        rounds.push({ count: null, problems: [] });
      }
    } else if (body.includes(LEGACY)) {
      rounds.push({ count: null, problems: [] }); // a round from before #26: counted, nothing to compare
    }
  }
  return rounds;
}

/**
 * What happens next. `history`: the earlier rounds (reviewHistory); `maxRounds`: `reviewRounds`.
 * Returns { action, problems, serious, needsOwner, rule, round, maxRounds, before }; `round` is the
 * fix round this verdict starts ("back") or the rounds used so far; `before` the previous count.
 */
export function decideReview({ reviewMd, history = [], maxRounds = DEFAULT_REVIEW_ROUNDS }) {
  const { blocking, serious, needsOwner, unmet } = readReview(reviewMd);
  const problems = [...blocking, ...unmet];
  const before = history.length ? history.at(-1).count : null;
  const base = { problems, serious, needsOwner, maxRounds, before };
  if (!problems.length) return { action: "ready", ...base, rule: "", round: history.length };
  const stop = (rule) => ({ action: "blocked", ...base, rule, round: history.length });
  if (serious.length) return stop("serious");
  if (needsOwner.length) return stop("needs-owner");
  if (history.length >= maxRounds) return stop("max rounds");
  if (before != null && problems.length >= before) return stop("no progress");
  return { action: "back", ...base, rule: "", round: history.length + 1 };
}

/** The notes Implement gets when Review sends the story back. #26: every earlier round's findings too. */
export function backNotes(problems, earlier = []) {
  const lines = [
    `Review found blocking problems. Fix exactly these, add a step commit for each fix, and update implementation.md. The slice's other steps are done: don't redo them, run its checkpoint once, then push and stop:\n${list(problems)}`,
  ];
  const rounds = earlier.map((ps, i) => ({ k: i + 1, ps })).filter((r) => r.ps.length);
  if (rounds.length) {
    lines.push(
      `Earlier review rounds found these. Any not in the list above were fixed: keep them fixed, and don't undo one of those fixes to make a new one:\n${rounds.map((r) => `Round ${r.k}:\n${list(r.ps)}`).join("\n")}`,
    );
  }
  return lines.join("\n\n");
}

const plural = (n) => `${n} blocking problem${n === 1 ? "" : "s"}`;

/** The comment for a "back" verdict: round k of N and the problem count before and after. */
export function backComment(verdict, link) {
  const count = verdict.problems.length;
  const trend = verdict.before == null ? `${plural(count)} (the first review)` : `blocking problems ${verdict.before} at the last review, ${count} now`;
  return `${backMarker(count, verdict.problems)}**Review found blocking problems** (${link}). Implement fixes them: round ${verdict.round} of ${verdict.maxRounds}, ${trend}:\n${list(verdict.problems)}`;
}

const WHY = {
  serious: () => "a serious finding: it can't wait for another Implement run.",
  "needs-owner": () => "a finding only you can settle: an AC that contradicts another AC or the approved design, a fix outside the story's scope, or a product decision.",
  "max rounds": (v) => `Implement has had ${v.maxRounds} fix round${v.maxRounds === 1 ? "" : "s"} and blocking problems remain.`,
  "no progress": (v) => `the last fix round didn't help: ${v.before} blocking problem${v.before === 1 ? "" : "s"} at the review before, ${v.problems.length} now.`,
};
const NEXT = {
  serious: "Fix it on the branch, then comment `/revise <notes>`. Or close the story.",
  "needs-owner": "Decide, then comment `/revise <your decision>` (or edit the story's ACs first if one is wrong). Or close the story.",
  "max rounds": "Fix what's left on the branch, or comment `/revise <notes>` with what Implement keeps missing. Or close the story.",
  "no progress": "Read the findings: they usually point at one problem the fixes keep circling. Fix it on the branch or comment `/revise <notes>` with the approach. Or close the story.",
};

/** The comment for a "blocked" verdict: the stop rule that fired, needs-owner findings first. */
export function blockedComment(verdict, link, owner) {
  const first = verdict.needsOwner;
  const rest = verdict.problems.filter((p) => !first.includes(p));
  const parts = [`${STOPPED_MARKER}Action needed: @${owner}, **Review stopped this story** (${link}). Stop rule: \`${verdict.rule}\`, ${WHY[verdict.rule](verdict)}`];
  if (first.length) parts.push(`Needs your decision:\n${list(first)}`);
  if (rest.length) parts.push(`${first.length ? "Other blocking problems" : "Blocking problems"}:\n${list(rest)}`);
  parts.push(`${NEXT[verdict.rule]} A \`/revise\` starts a new budget of ${verdict.maxRounds} fix round${verdict.maxRounds === 1 ? "" : "s"}.`);
  return parts.join("\n\n");
}

// The Review phase's verdict (S-54), read from review.md. Deterministic: the agent writes findings,
// this script decides what happens next.
//   nothing blocking (and every AC met)        -> "ready": the PR goes ready for the reviewer
//   blocking, first time                        -> "back": Implement once more, findings as notes
//   blocking again, or any serious finding      -> "blocked": Action needed, assigned to the owner
// "Blocking" (the prompt defines it for the agent): correctness bugs, unmet acceptance criteria,
// weakened tests or checks, changes outside the story's scope. Style and cleanup are non-blocking.
import { AC_LINE, FINDING, h2Sections } from "./check-phase.mjs";

export const REVIEW_MARKER = (k) => `<!-- factory-review:${k} -->`;

/** Blocking findings, serious ones and unmet ACs from review.md. */
export function readReview(md) {
  const s = h2Sections(md || "");
  const findings = (s.get("Findings") || "").split("\n").filter((l) => FINDING.test(l));
  const blocking = findings.filter((l) => /^\s*[-*]\s+\*\*blocking/i.test(l)).map((l) => l.trim());
  const serious = findings.filter((l) => /,\s*serious\*\*/i.test(l)).map((l) => l.trim());
  const unmet = (s.get("Acceptance criteria") || "")
    .split("\n")
    .map((l) => AC_LINE.exec(l))
    .filter((m) => m && m[2].toLowerCase() === "unmet")
    .map((m) => `${m[1]} unmet: ${m[3].trim()}`);
  return { blocking, serious, unmet };
}

/** What happens next. `priorBlocking`: how many earlier reviews of this story were blocking. */
export function decideReview({ reviewMd, priorBlocking = 0 }) {
  const { blocking, serious, unmet } = readReview(reviewMd);
  const problems = [...blocking, ...unmet];
  if (!problems.length) return { action: "ready", problems };
  if (serious.length || priorBlocking >= 1) return { action: "blocked", problems, serious };
  return { action: "back", problems };
}

/** The notes Implement gets when Review sends the story back. */
export const backNotes = (problems) =>
  `Review found blocking problems. Fix exactly these, add a step commit for each fix, and update implementation.md. The slice's other steps are done: don't redo them, run its checkpoint once, then push and stop:\n${problems.map((p) => `- ${p.replace(/^[-*]\s+/, "")}`).join("\n")}`;

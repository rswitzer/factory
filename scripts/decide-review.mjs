// The Review phase's verdict (S-54, #26), read from review.md. Deterministic: the agent writes
// findings, this script decides what happens next.
//   nothing blocking (and every AC met)  -> "ready": the PR goes ready for the reviewer
//   blocking, and the loop may go on     -> "back": Implement fixes the findings, then Review again
//   a stop rule fired                    -> "blocked": Action needed, assigned to the owner
// The stop rules (#26), in the order they are checked:
//   serious      a `**blocking, serious**` finding: it can't wait for another Implement run
//   needs-owner  a `**blocking, needs-owner**` finding: Implement can't fix it inside this story
//   no progress  this review has as many blocking problems as the one before it, or more
//   max rounds   every fix round (config `reviewRounds`) is used and problems remain
// "Blocking" (the prompt defines it for the agent): correctness bugs, unmet acceptance criteria,
// weakened tests or checks, changes outside the story's scope. Style and cleanup are non-blocking.
//
// The loop's state is the story's comments. Each send-back, stop and pass carries a marker; the
// rounds of the current budget are the send-backs since the last stop or pass. So a `/revise` after
// a stop, or the fix round after a failed `ci`, starts a new budget.
import { AC_LINE, FINDING, h2Sections } from "./check-phase.mjs";
import { DEFAULTS } from "./config.mjs";

export const REVIEW_MARKER = (k) => `<!-- factory-review:${k} -->`;
export const PASS_MARKER = REVIEW_MARKER("passed");
/** The default for the config's `reviewRounds`: how many times one budget sends a story back to Implement. */
export const REVIEW_ROUNDS = DEFAULTS.reviewRounds;
export const STOP_RULES = ["serious", "needs-owner", "no progress", "max rounds"];

// Before #26 one marker was on both the send-back and the stop comment.
const LEGACY = REVIEW_MARKER("blocking");
const LEGACY_STOP = /Review stopped this story/;
// A marker counts only as the first thing in a comment, where the factory writes it. The rest of a
// send-back or stop comment is the review's findings (the model's text), and a finding that quoted
// a pass or stop marker would otherwise end the budget on every review: a loop with no limit.
const BACK = /^<!-- factory-review:back:([A-Za-z0-9+/=]*) -->/;
const STOPPED = /^<!-- factory-review:stopped:[a-z-]+ -->/;
const stopMarker = (rule) => REVIEW_MARKER(`stopped:${rule.replace(/\s+/g, "-")}`);
const backMarker = (data) => REVIEW_MARKER(`back:${Buffer.from(JSON.stringify(data)).toString("base64")}`);

const item = (p) => String(p).replace(/^\s*[-*]\s+/, "").trim();
const bullets = (list) => list.map((p) => `- ${item(p)}`).join("\n");
const plural = (k, word) => `${k} ${word}${k === 1 ? "" : "s"}`;
// Cut text says so: a finding that just stops can read as its opposite ("must not" cut to "must").
const cut = (text, max) => (text.length > max ? `${text.slice(0, max - 1)}…` : text);

/** Blocking findings, serious and needs-owner ones, and unmet ACs from review.md. */
export function readReview(md) {
  const s = h2Sections(md || "");
  const findings = (s.get("Findings") || "").split("\n").filter((l) => FINDING.test(l));
  const tagged = (l, tag) => new RegExp(`,\\s*${tag}\\b`, "i").test(FINDING.exec(l)[2] || "");
  const blocking = findings.filter((l) => /^\s*[-*]\s+\*\*blocking/i.test(l)).map((l) => l.trim());
  const serious = findings.filter((l) => tagged(l, "serious")).map((l) => l.trim());
  const needsOwner = blocking.filter((l) => tagged(l, "needs-owner"));
  const unmet = (s.get("Acceptance criteria") || "")
    .split("\n")
    .map((l) => AC_LINE.exec(l))
    .filter((m) => m && m[2].toLowerCase() === "unmet")
    .map((m) => `${m[1]} unmet: ${m[3].trim()}`);
  return { blocking, serious, needsOwner, unmet };
}

/**
 * The fix rounds of the story's current budget, oldest first: `[{ count, problems }]`, where `count`
 * is that review's blocking problem count (null when unknown) and `problems` its findings.
 * `comments` are the issue's comments from the REST API, oldest first.
 *
 * Only the factory App's comments (`bot`) can end a budget or supply counts and findings: anyone can
 * comment on a public repo's issue, the findings go into Implement's prompt, and a forged "stopped"
 * would buy more rounds. A send-back marker from anyone else still uses up a round, so a wrong
 * `bot` can only stop a story sooner: decideReview compares with the last count it knows, so a
 * round with no count can't hide a round that made no progress.
 */
export function reviewRounds(comments, bot = "") {
  let rounds = [];
  for (const c of comments || []) {
    const body = c.body || "";
    const trusted = !!bot && (c.user?.login || "").toLowerCase() === bot.toLowerCase();
    const legacy = body.startsWith(LEGACY);
    if (trusted && (STOPPED.test(body) || body.startsWith(PASS_MARKER) || (legacy && LEGACY_STOP.test(body)))) {
      rounds = [];
      continue;
    }
    const back = BACK.exec(body);
    if (!back && !legacy) continue;
    let data = null;
    try {
      if (trusted && back) data = JSON.parse(Buffer.from(back[1], "base64").toString("utf8"));
    } catch {
      // an unreadable marker is still a round
    }
    if (data && Number.isInteger(data.count) && Array.isArray(data.problems)) rounds.push({ count: data.count, problems: data.problems.map(String) });
    else if (trusted && legacy) rounds.push({ count: null, problems: body.split("\n").filter((l) => /^- /.test(l)).map(item) });
    else rounds.push({ count: null, problems: [] });
  }
  return rounds;
}

/** How many times Review sent the story back to Implement, over the whole story (for the canary report). */
export const fixRoundCount = (comments, bot = "") =>
  (comments || []).filter((c) => bot && (c.user?.login || "").toLowerCase() === bot.toLowerCase() && BACK.test(c.body || "")).length;

/**
 * What happens next. `rounds`: the current budget's fix rounds (reviewRounds); `maxRounds`: the
 * config's `reviewRounds`. Returns the action, the problems, and for the comments and notes:
 * `round` (the fix round a "back" starts) of `of`, `count` now and `before`: the last count the
 * budget knows (null on a first review, or when every round so far is forged or from before #26).
 */
export function decideReview({ reviewMd, rounds = [], maxRounds = REVIEW_ROUNDS }) {
  const { blocking, serious, needsOwner, unmet } = readReview(reviewMd);
  const problems = [...blocking, ...unmet];
  const count = problems.length;
  const before = rounds.map((r) => r.count).filter((c) => c != null).at(-1) ?? null;
  const verdict = { problems, serious, needsOwner, count, before, used: rounds.length, of: maxRounds, earlier: rounds };
  if (!count) return { action: "ready", ...verdict };
  const stop = (rule) => ({ action: "blocked", rule, ...verdict });
  if (serious.length) return stop("serious");
  if (needsOwner.length) return stop("needs-owner");
  if (before != null && count >= before) return stop("no progress");
  if (rounds.length >= maxRounds) return stop("max rounds");
  return { action: "back", round: rounds.length + 1, ...verdict };
}

const counts = ({ count, before, used }) =>
  before == null ? `${plural(count, "blocking problem")} (${used ? "the count before is not known" : "first review"})` : `Blocking problems: ${before} before, ${count} now`;

/** The story comment when Review sends the story back to Implement. Its marker is the loop's memory. */
export function backComment(verdict, { link = "review.md" } = {}) {
  const { round, of, count, problems } = verdict;
  // The marker keeps a cut copy for later rounds' notes (the comment and this round's notes carry the
  // findings whole), small enough that the comment always fits GitHub's size limit.
  const kept = problems.slice(0, 25).map((p) => cut(item(p), 300));
  if (problems.length > kept.length) kept.push(`(${plural(problems.length - kept.length, "more finding")}, not kept here)`);
  const marker = backMarker({ round, of, count, problems: kept });
  return `${marker}**Review found blocking problems** (${link}); Implement fixes them in fix round ${round} of ${of}. ${counts(verdict)}.\n${bullets(problems)}`;
}

const WHY = {
  serious: () => "A finding is tagged **serious**: a security problem, data loss, or a test or check weakened to hide a failure. That can't wait for another Implement run.",
  "needs-owner": () =>
    "A finding is tagged **needs-owner**: it needs your decision, because Implement can't fix it inside this story (a criterion contradicts another or the approved design, or the fix needs a change outside the story's scope or a product decision).",
  "no progress": () => "The last fix round didn't lower the number of blocking problems, so another round is unlikely to help.",
  "max rounds": ({ of, earlier, count }) => {
    const known = earlier.map((r) => r.count).filter((c) => c != null);
    return `${of === 1 ? "The 1 fix round is" : `All ${of} fix rounds are`} used and blocking problems remain${known.length ? ` (${known.join(", ")}, then ${count} now)` : ""}.`;
  },
};
const NEXT = {
  serious: "Look at it yourself. Fix it on the branch, then comment `/revise <notes>`: Review runs again with a new set of fix rounds. Or close the story.",
  "needs-owner":
    "Decide the findings marked **needs-owner** above: edit the acceptance criteria in the issue, or make the change on the branch. Then comment `/revise <your decision>`: Review runs again with your notes and a new set of fix rounds. Or close the story.",
  "no progress": "Fix the problems above on the branch (or change the story if they can't be fixed as it is written), then comment `/revise <notes>`: Review runs again with a new set of fix rounds. Or close the story.",
  // "Each round made progress" only when the counts show it: a forged or pre-#26 round has none.
  "max rounds": ({ earlier }) =>
    `${earlier.every((r) => r.count != null) ? "Each round made progress, so more" : "More rounds"} may finish it: comment \`/revise continue\` for a new set of fix rounds (raise \`reviewRounds\` in the project's factory.config.json to allow more every time). Or fix the problems above on the branch first, then comment \`/revise <notes>\`.`,
};

/** The story comment when a stop rule fires: which rule, what it means, the findings, what to do next. */
export function stopComment(verdict, { link = "review.md", owner = "" } = {}) {
  const { rule, problems, needsOwner, used, of } = verdict;
  // The owner's decisions first: they are what only the owner can do.
  const first = new Set(needsOwner);
  const list = [...problems.filter((p) => first.has(p)), ...problems.filter((p) => !first.has(p))];
  return [
    `${stopMarker(rule)}Action needed: @${owner}, **Review stopped this story: ${rule}** (${link}).`,
    "",
    `${WHY[rule](verdict)} ${used} of ${plural(of, "fix round")} used. ${counts(verdict)}.`,
    "",
    bullets(list),
    "",
    `**What to do:** ${typeof NEXT[rule] === "function" ? NEXT[rule](verdict) : NEXT[rule]}`,
  ].join("\n");
}

// retryNotes keeps the first 6000 characters of a phase's notes; staying under it keeps a retry whole.
const NOTES_LIMIT = 5500;

/**
 * The notes Implement gets when Review sends the story back: this review's findings, then every
 * earlier round's (#26), so a fix can't quietly undo an earlier one. `earlier` is the budget's
 * rounds (reviewRounds). The notes are complete text, so a retry and the watchdog's replay of the
 * dispatch record carry them unchanged. When they'd be too long, the oldest findings go first.
 */
export function backNotes(problems, { round = 1, of = REVIEW_ROUNDS, earlier = [] } = {}) {
  const notes = `Review found blocking problems (fix round ${round} of ${of}). Fix exactly these, add a step commit for each fix, and update implementation.md. The slice's other steps are done: don't redo them, run its checkpoint once, then push and stop:\n${bullets(problems)}`;
  const past = earlier.map((r, i) => ({ k: i + 1, problems: r.problems })).filter((r) => r.problems.length);
  if (!past.length) return notes;
  const CUT = "\n(earlier findings left out: the notes were too long)";
  // Not "those are fixed": a round only has to lower the count, so this review may list one again.
  let out = `${notes}\n\nEarlier fix rounds were sent back for the findings below. One that is not listed again above is fixed: don't undo those fixes. If a fix above can't be made without undoing one, don't pick a side: say so under \`## Deviations\` in implementation.md and commit that note as this round's step commit.`;
  if (out.length + CUT.length > NOTES_LIMIT) return notes;
  // Newest first, so what gets cut is the oldest.
  for (const line of past.reverse().flatMap((r) => [`Round ${r.k}:`, ...r.problems.map((p) => `- ${item(p)}`)])) {
    if (out.length + 1 + line.length + CUT.length > NOTES_LIMIT) return `${out}${CUT}`;
    out += `\n${line}`;
  }
  return out;
}

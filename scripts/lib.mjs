// Shared helpers for the factory scripts. No dependencies beyond Node and the gh CLI.
import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { appendFileSync } from "node:fs";

// Stories branch from and merge into the default branch, which is the live site (ADR-014).
export const BASE_BRANCH = process.env.BASE_BRANCH || "main";
export const PHASES = ["questions", "research", "design", "structure", "plan", "implement", "review"];
export const MAX_ATTEMPTS = 3;
export const STATUS_LABELS = [
  "ready",
  "in-progress",
  "in-review",
  "needs-clarification",
  "awaiting-approval",
  "blocked",
  "manual",
  "done",
];

export const LABELS = {
  ready: ["00e436", "Approved; the factory may start it once its blockers are closed"],
  "in-progress": ["29adff", "The factory is working through QRSPI"],
  "in-review": ["ff77a8", "PR ready, CI started, waiting on the reviewer"],
  "needs-clarification": ["ffec27", "Questions for the reviewer; answer, then comment /approve"],
  "awaiting-approval": ["ffa300", "Design written; comment /approve or /revise <notes>"],
  blocked: ["ff004d", "3 failed attempts or an external blocker; needs the reviewer"],
  manual: ["83769c", "Touches workflows or settings; done in an interactive session"],
  done: ["5f574f", "Merged"],
  "allow:workflows": ["d93f0b", "May change .github/workflows/; only when the owner adds it; never on autopilot (S-56)"],
  "run-ahead": ["bfdadc", "Questions and Research ran while another story waited (S-55); it continues when the lock frees"],
  canary: ["c2c3c7", "A factory canary (S-61); the picker, linter and watchdog ignore it"],
  "escaped-defect": ["ff004d", "A problem that got past the factory's checks (S-45); see the template"],
  "do-not-merge": ["ff004d", "Story PR still in QRSPI; review the notes, but don't merge yet"],
  "ready-to-merge": ["00e436", "Implement finished; review, approve and merge"],
  "factory-minutes": ["ffa300", "The factory's Actions minutes warning (#30); not a story"],
  autopilot: ["ff77a8", "Skip the reviewer gates and merge into the story's feature branch (never main) after ci passes"],
  "phase:questions": ["c2c3c7", "QRSPI: Questions"],
  "phase:research": ["c2c3c7", "QRSPI: Research"],
  "phase:design": ["c2c3c7", "QRSPI: Design discussion"],
  "phase:structure": ["c2c3c7", "QRSPI: Structure outline"],
  "phase:plan": ["c2c3c7", "QRSPI: Plan"],
  "phase:review": ["c2c3c7", "Review after Implement (S-54)"],
  "phase:implement": ["c2c3c7", "QRSPI: Implement"],
};

/** Create or update every factory label. Idempotent. */
export function ensureLabels() {
  const existing = new Map(
    (ghJson(["label", "list", "--limit", "200", "--json", "name,color,description"]) || []).map((l) => [l.name, l]),
  );
  for (const [name, [color, description]] of Object.entries(LABELS)) {
    const l = existing.get(name);
    if (l && l.color.toLowerCase() === color && l.description === description) continue;
    gh(["label", "create", name, "--color", color, "--description", description, "--force"]);
  }
}

export function sh(cmd, args, opts = {}) {
  return execFileSync(cmd, args, { encoding: "utf8", stdio: ["pipe", "pipe", "inherit"], ...opts }).trim();
}

// GitHub sometimes answers 5xx for a moment. A crash there stalls the story with no retry and no label
// (S-23, 2026-11-26), so idempotent calls are retried. Calls that create things (comments, PRs, merges,
// workflow runs) are never retried: a 502 can still have succeeded, and a repeat would duplicate it.
const TRANSIENT = /\b(?:502|503|504)\b|Bad Gateway|Service Unavailable|Gateway Time-?out|connection reset|ECONNRESET|TLS handshake timeout/i;
const IDEMPOTENT = new Set(["issue view", "issue edit", "issue list", "pr list", "pr view", "pr ready", "pr edit", "run list", "label list", "label create"]);
const WRITE_FLAGS = new Set(["-X", "--method", "-f", "-F", "--field", "--raw-field", "--input"]);

/** Whether a failed `gh` call may be repeated: an idempotent command that failed with a transient error. */
export function isRetryable(args, stderr) {
  if (!TRANSIENT.test(stderr || "")) return false;
  if (args[0] === "api") return !args.some((a) => WRITE_FLAGS.has(a));
  return IDEMPOTENT.has(`${args[0]} ${args[1]}`);
}

const pause = (ms) => Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms);

export function gh(args, opts = {}) {
  for (let attempt = 1; ; attempt++) {
    try {
      return sh("gh", args, { stdio: ["pipe", "pipe", "pipe"], ...opts });
    } catch (e) {
      const stderr = String(e.stderr || "");
      if (stderr) process.stderr.write(stderr);
      if (attempt >= 3 || !isRetryable(args, stderr)) throw e;
      console.log(`gh ${args.slice(0, 2).join(" ")}: transient error, retrying (${attempt} of 2)`);
      pause(attempt * 5000);
    }
  }
}

export function ghJson(args) {
  const out = gh(args);
  return out ? JSON.parse(out) : null;
}

export function setOutput(name, value) {
  const file = process.env.GITHUB_OUTPUT;
  const v = String(value ?? "");
  if (!file) {
    console.log(`[output] ${name}=${v}`);
    return;
  }
  if (v.includes("\n")) {
    const delim = `EOF_${Math.random().toString(36).slice(2)}`;
    appendFileSync(file, `${name}<<${delim}\n${v}\n${delim}\n`);
  } else {
    appendFileSync(file, `${name}=${v}\n`);
  }
}

/** Issue forms render each field as "### Label\n\nvalue". Returns the value or "". */
export function section(body, label) {
  const lines = (body || "").replace(/\r\n/g, "\n").split("\n");
  const start = lines.findIndex((l) => l.trim().toLowerCase() === `### ${label}`.toLowerCase());
  if (start === -1) return "";
  const out = [];
  for (let i = start + 1; i < lines.length; i++) {
    if (/^###\s/.test(lines[i])) break;
    out.push(lines[i]);
  }
  const text = out.join("\n").trim();
  return text === "_No response_" ? "" : text;
}

/** "#3, #4" -> [3, 4]; "none" -> [] */
export function parseBlockedBy(body) {
  const raw = section(body, "Blocked by");
  return [...raw.matchAll(/#(\d+)/g)].map((m) => Number(m[1]));
}

/**
 * Acceptance criteria, numbered AC-1..AC-n in the order they appear.
 * Each line must start with "- [auto]" or "- [human]".
 */
export function parseCriteria(body) {
  const raw = section(body, "Acceptance criteria");
  const out = [];
  for (const line of raw.split("\n")) {
    const m = line.match(/^\s*[-*]\s*\[(auto|human)\]\s*(.+)$/i);
    if (m) out.push({ id: `AC-${out.length + 1}`, kind: m[1].toLowerCase(), text: m[2].trim() });
  }
  return out;
}

export function slugify(title) {
  return (
    title
      .replace(/^S-\d+:\s*/i, "")
      .toLowerCase()
      .replace(/[^a-z0-9]+/g, "-")
      .replace(/^-|-$/g, "")
      .slice(0, 40)
      .replace(/-$/, "") || "story"
  );
}

export function storyBranch(issue) {
  // S-61: a canary runs on its own canary/<date>-<fixture> branch, named in its body.
  const canary = isCanary(issue) ? canaryBranch(issue.body) : null;
  if (canary) return canary;
  return `story/${issue.number}-${slugify(issue.title)}`;
}

/** Canary stories (S-61) are factory evals: the picker, linter and watchdog ignore them. */
export function isCanary(issue) {
  return labelNames(issue || {}).includes("canary");
}

/** The `Canary branch: canary/<date>-<fixture>` line, or null. Never main or a feature/ branch. */
export function canaryBranch(body) {
  const m = /^Canary branch:\s*(canary\/[a-z0-9][a-z0-9-]*)\s*$/m.exec(body || "");
  return m ? m[1] : null;
}

export function issueFromBranch(ref) {
  const m = /^story\/(\d+)-/.exec(ref || "");
  return m ? Number(m[1]) : null;
}

export function labelNames(issue) {
  return (issue.labels || []).map((l) => (typeof l === "string" ? l : l.name));
}

// The factory App's bot login (S-39). Its own events are ignored, except workflow_dispatch (phase chaining).
export const FACTORY_BOT = process.env.FACTORY_BOT || "factory[bot]";

/**
 * S-60: who may steer the factory. Label and comment events count only from the repo owner or the
 * factory App; anyone else's are ignored. Other events (dispatch, merges) are allowed here.
 */
export function isAllowedSender(eventName, event, { owner = event?.repository?.owner?.login || process.env.GITHUB_REPOSITORY_OWNER || "", bot = FACTORY_BOT } = {}) {
  if (eventName !== "issues" && eventName !== "issue_comment") return true;
  const who = (event?.sender?.login || "").toLowerCase();
  return who === owner.toLowerCase() || who === bot.toLowerCase();
}

/**
 * S-60: wrap text that came from an issue, a comment or the web before it goes into a prompt, so
 * the model reads it as data. Delimiters inside the text are escaped so it can't close the block.
 */
export function wrapUntrusted(text, label = "") {
  const safe = String(text ?? "").replace(/<(\/?)(untrusted-input)/gi, "&lt;$1$2");
  return `<untrusted-input${label ? ` source="${label}"` : ""}>\n${safe}\n</untrusted-input>`;
}

/** True when the factory App made this event itself, so the router must not act on it (S-39). */
export function isOwnEvent(eventName, event, bot = FACTORY_BOT) {
  if (eventName === "workflow_dispatch") return false;
  return (event?.sender?.login || "").toLowerCase() === bot.toLowerCase();
}

/** The line every factory comment ends with, naming the model the phase ran on (S-41). */
export function modelLine({ model = "", effort = "" } = {}) {
  if (!model) return "";
  return `Model: \`${model}\`${effort ? ` (effort \`${effort}\`)` : ""}`;
}

/**
 * The model to retry on (S-41): when the Claude step itself failed (not just its checks) on a model
 * other than the default, retry on the default. Returns "" when the retry keeps the same model.
 */
export function fallbackModel({ outcome = "", model = "", defaultModel = "" } = {}) {
  if (!outcome || outcome === "success" || !model || !defaultModel || model === defaultModel) return "";
  return defaultModel;
}

// ---- #29: say which time limit a run hit ----

/** The last `result` message in a Claude transcript (the action's execution file), or null. */
export function resultFrom(transcript) {
  let data;
  try {
    data = typeof transcript === "string" ? JSON.parse(transcript) : transcript;
  } catch {
    return null;
  }
  return (Array.isArray(data) ? data : [data]).filter((m) => m && m.type === "result").pop() || null;
}

// The action's error when Claude finished but used too many turns (blog #177, run 46311867512):
// "Claude reported a successful result after 87 turns, exceeding the configured maximum of 80".
const TURN_LIMIT_TEXT = /after (\d+) turns, exceeding the configured maximum of (\d+)/i;

/**
 * #34: whether a run went over its turn limit, from the transcript's result message or the action's
 * error text. Returns { limit, turns, reportedSuccess } or null. The Stop hook's send-backs and
 * denied tool calls count as turns, so a run can do its work and still go over.
 */
export function turnLimitHit({ result = null, maxTurns = 0, errorText = "" } = {}) {
  const m = TURN_LIMIT_TEXT.exec(errorText || "");
  if (m) return { limit: Number(m[2]), turns: Number(m[1]), reportedSuccess: /successful result/i.test(errorText) };
  if (!result) return null;
  const turns = Number(result.num_turns) || 0;
  if (result.subtype === "error_max_turns") return { limit: maxTurns || turns, turns, reportedSuccess: false };
  if (result.subtype === "success" && maxTurns && turns > maxTurns) return { limit: maxTurns, turns, reportedSuccess: true };
  return null;
}

/**
 * The first error line for a Claude step that didn't succeed. `startedAt` and `now` are epoch
 * seconds; a run that used (nearly) all of `limitMinutes` hit the limit rather than failing.
 * #34: `result`, `maxTurns` and `errorText` name a run that went over its turn limit instead.
 */
export function claudeOutcomeError({ outcome = "", startedAt = 0, now = Date.now() / 1000, limitMinutes = 0, result = null, maxTurns = 0, errorText = "" } = {}) {
  if (!outcome || outcome === "success") return "";
  const turns = turnLimitHit({ result, maxTurns, errorText });
  if (turns) {
    const why = turns.reportedSuccess ? " (Claude itself reported success)" : "";
    return `the Claude step went over its ${turns.limit}-turn limit${why}, after ${turns.turns} turns; raise \`limits.maxTurns\` in factory.config.json if this keeps happening`;
  }
  if (limitMinutes && startedAt && now - startedAt >= limitMinutes * 60 - 60) {
    return `the Claude step hit its ${limitMinutes}-minute limit before it finished (raise \`limits.claudeMinutes\` in factory.config.json if this keeps happening)`;
  }
  return `the Claude step ended with "${outcome}"`;
}

/** The error when the artifact checks wrote no result: they hit their limit or were cancelled. */
export const noCheckResultError = (checkMinutes) =>
  checkMinutes
    ? `the artifact checks didn't finish: they hit their ${checkMinutes}-minute limit or were cancelled (raise \`limits.checkMinutes\` in factory.config.json if this keeps happening)`
    : "no check result";

// ---- S-40: autopilot merges into a feature branch, never into main ----

export const FEATURE_BRANCH = /^feature\/[a-z0-9][a-z0-9-]*$/;

/** The story's `Target branch:` line (or the form's "### Target branch" field); `main` when absent. */
export function parseTargetBranch(body) {
  const text = body || "";
  const line = /^\s*Target branch:\s*(.*?)\s*$/im.exec(text);
  const value = line ? line[1] : section(text, "Target branch").split("\n")[0];
  const v = (value || "").replace(/^`|`$/g, "").trim();
  return !v || v === "_No response_" ? "main" : v;
}

/** Why a target can't take an autopilot merge, or null when it's a valid feature branch. */
export function targetError(name) {
  if (name === "main" || name === (process.env.DEFAULT_BRANCH || "main")) {
    return `autopilot never merges into \`main\`: add \`Target branch: feature/<name>\` to the issue`;
  }
  if (FEATURE_BRANCH.test(name)) return null;
  return `\`${name}\` isn't a valid target: use \`feature/<name>\` with lowercase letters, digits and dashes (no spaces, uppercase, \`..\` or leading slash)`;
}

/** The branch a story starts from, syncs with and opens its PR into. */
export function storyBase(issue) {
  if (!isAutopilot(issue)) return BASE_BRANCH;
  const target = parseTargetBranch(issue.body);
  const err = targetError(target);
  if (err) throw new Error(`#${issue.number}: ${err}`);
  return target;
}

// ---- #53: `autopilot` added to a story that is already in QRSPI ----

/**
 * Move an autopilot story's open PR onto the story's base. The draft PR is opened after Questions,
 * against the base the story had then: the default branch if `autopilot` was added later. Every
 * later phase syncs with the feature branch, and the merge job refuses a PR on another base.
 * Only autopilot stories are moved: a guided story's PR on a feature branch (the label came off)
 * would carry the whole batch into the default branch, so that case is the owner's.
 * `pr`: { number, baseRefName } or null. `exec(args)` runs gh. Returns the old base, or null when nothing moved.
 */
export function retargetPr({ pr, base, autopilot }, exec = gh) {
  if (!autopilot || !pr?.number || !pr.baseRefName || pr.baseRefName === base) return null;
  exec(["pr", "edit", String(pr.number), "--base", base]);
  return pr.baseRefName;
}

/**
 * The comment when `autopilot` is added to a story already in QRSPI whose `Target branch` can't
 * take an autopilot merge (missing, the default branch or malformed), or null when the label is fine.
 * A story that hasn't started is the picker's to refuse (route.mjs `pick`); this one would otherwise
 * crash in `storyBase` at its next phase with no comment. The reason is the picker's (`targetError`).
 */
export function autopilotAddedRefusal(issue) {
  const labels = labelNames(issue);
  const phase = currentPhase(issue);
  if (!phase && !labels.includes("in-progress") && !labels.includes("in-review")) return null;
  const err = targetError(parseTargetBranch(issue.body));
  if (!err) return null;
  // What starts the story again depends on where it stopped.
  const atGate = labels.includes("needs-clarification") || labels.includes("awaiting-approval");
  const next =
    phase && !atGate
      ? "comment `/revise continue`" // reruns the phase the story is in and takes `blocked` off
      : !phase && labels.includes("in-review")
        ? `run the factory workflow with issue \`${issue.number}\` and phase \`merge\`` // the wait for ci has no phase label
        : "remove `blocked`, then remove `autopilot` and add it again"; // at a gate (or picked a moment ago): the label event moves it on
  return `**Autopilot refused:** ${err}. Then ${next}. Or remove \`autopilot\` and \`blocked\` to carry on without it.`;
}

/**
 * The merge job's comment when the story's PR is on another base than the story's. `prepare` moves an
 * autopilot story's PR (retargetPr), so this is a label added once the story was already `in-review`,
 * or one taken off: the PR passed `ci` against the other branch, so the owner decides, not the factory.
 */
export function baseMismatchComment({ pr, base, auto, n, owner }) {
  const fix = auto
    ? `Change the PR's base to \`${base}\` (\`gh pr edit ${pr.number} --base ${base}\`), let \`ci\` pass on it, then run the factory workflow with issue \`${n}\` and phase \`merge\`. Or remove \`autopilot\` and merge the PR into \`${pr.baseRefName}\` yourself.`
    : `Change the PR's base to \`${base}\` (\`gh pr edit ${pr.number} --base ${base}\`), then run the factory workflow with issue \`${n}\` and phase \`ci\`.`;
  return `Action needed: @${owner}, **${pr.url} targets \`${pr.baseRefName}\`, but this story's base is \`${base}\`**, so the factory did not ${auto ? "merge it" : "go on"} and the story is \`blocked\`. ${fix}`;
}

/**
 * Create the feature branch from the head of the default branch if it doesn't exist (S-40).
 * `api(args)` runs `gh api` and returns its output; a missing ref throws (404).
 * Returns "exists" or "created".
 */
export function ensureTargetBranch(name, api = (args) => gh(["api", ...args])) {
  if (name === BASE_BRANCH) return "exists";
  try {
    api([`repos/{owner}/{repo}/git/ref/heads/${name}`, "--silent"]);
    return "exists";
  } catch (e) {
    if (!/404|Not Found/i.test(`${e.message} ${e.stderr || ""}`)) throw e;
  }
  const sha = api([`repos/{owner}/{repo}/git/ref/heads/${BASE_BRANCH}`, "--jq", ".object.sha"]).trim();
  api(["-X", "POST", "repos/{owner}/{repo}/git/refs", "-f", `ref=refs/heads/${name}`, "-f", `sha=${sha}`]);
  return "created";
}

/** Autopilot stories skip the reviewer gates and merge themselves into the base branch (ADR-014). */
export function isAutopilot(issue) {
  return labelNames(issue).includes("autopilot");
}

/**
 * The ci verdict for a commit, from `gh run list --json headSha,status,conclusion`.
 * Returns "success", "failure" or "pending" (no finished run for that commit yet).
 * Skipped runs (the PR was still a draft) and cancelled ones (superseded) don't count (S-39).
 */
export function ciVerdict(runs, sha) {
  const mine = (runs || []).filter((r) => r.headSha === sha && !["skipped", "cancelled"].includes(r.conclusion));
  if (mine.some((r) => r.status === "completed" && r.conclusion === "success")) return "success";
  if (mine.some((r) => r.status !== "completed")) return "pending";
  if (mine.some((r) => r.status === "completed")) return "failure";
  return "pending";
}

/** The autopilot merge comment: what went live, and the [human] criteria nobody reviewed first (S-31). */
export function mergeComment({ prUrl, base, criteria }) {
  const human = criteria.filter((c) => c.kind === "human");
  const live = base === BASE_BRANCH;
  const lines = [
    live
      ? `**Autopilot merged ${prUrl} into \`${base}\`** and started the deploy.`
      : `**Autopilot merged ${prUrl} into \`${base}\`.** Nothing is live yet: it deploys when you merge \`${base}\` into \`${BASE_BRANCH}\`.`,
  ];
  if (human.length) {
    const heading = live ? "Not reviewed before going live (`[human]` criteria):" : `Not reviewed yet (\`[human]\` criteria); check them before merging \`${base}\`:`;
    lines.push("", heading, ...human.map((c) => `- ${c.id}: ${c.text}`));
  }
  return lines.join("\n");
}

/** The comment when autopilot refuses to merge because implementation.md leaves criteria unmet (S-31). */
export function unmetComment({ prUrl, sha, unmet, issue }) {
  return [
    `**Autopilot did not merge ${prUrl}:** \`implementation.md\` on its last commit (${sha.slice(0, 7)}) leaves acceptance criteria unmet, so the story is \`blocked\`:`,
    "",
    ...unmet.map((u) => `- ${u.id} ${u.reason}`),
    "",
    `Finish them in a session, then merge the PR yourself or rerun the factory with issue \`${issue}\` and phase \`merge\`. Or remove \`autopilot\` and review the PR like any other.`,
  ].join("\n");
}

/** Whether an issue or PR state counts as closed for `Blocked by`: a merged PR reports MERGED (S-46). */
export function isClosedState(state) {
  return state === "CLOSED" || state === "MERGED";
}

/** Mark a merged story done and close it. Used by route.mjs (owner merges) and automerge.mjs. */
export function completeStory(n, prNumber) {
  const issue = getIssue(n);
  const remove = labelNames(issue).filter(
    (l) => l.startsWith("phase:") || ["in-review", "in-progress", "ready", "awaiting-approval", "needs-clarification", "blocked"].includes(l),
  );
  editLabels(n, { add: ["done"], remove });
  if (issue.state === "OPEN") gh(["issue", "close", String(n), "--comment", `Merged in #${prNumber}.`]);
}

/**
 * #52: what the router does when someone other than the factory merges a story PR into a branch
 * that isn't the default one. `event` is the pull_request event; `issue` is the story (or null).
 *   "complete": an open autopilot story whose `Target branch` is that branch, already `in-review`.
 *               The factory's own comments tell the owner they may merge such a PR by hand, and
 *               nothing else would ever close the story: the batch PR's merge has no story branch.
 *   "early":    the same story before it reached `in-review`: only part of it landed.
 *   "open":     any other story (S-46): it is not on autopilot, or its target is another branch.
 * Returns { action, why }.
 */
export function featureMergeAction(event, issue) {
  const base = event?.pull_request?.base?.ref || "";
  if (!issue || issue.state !== "OPEN") return { action: "open", why: "the story is not open" };
  if (!isAutopilot(issue)) return { action: "open", why: "the story is not on autopilot" };
  const target = parseTargetBranch(issue.body);
  if (target !== base) return { action: "open", why: `the story's target branch is ${target}` };
  if (!labelNames(issue).includes("in-review")) return { action: "early", why: "the story had not reached in-review" };
  return { action: "complete", why: `an autopilot story's PR merged by hand into its target branch` };
}

/**
 * #52: finish a story whose PR someone merged into its feature branch, the way automerge.mjs does
 * after its own merge: close the story, write the usage summary, sync the batch PR, run the picker.
 * The steps are passed in (route.mjs gives the real ones). A failed summary or batch sync is logged
 * and doesn't stop the rest: the story is closed by then, and the queue must still move.
 */
export function finishHandMerge({ n, prNumber, base }, { complete, summary, syncBatch, pick, log = console.log }) {
  complete(n, prNumber);
  try {
    summary(n);
  } catch (e) {
    log(`log summary for #${n} not written: ${e.message}`);
  }
  try {
    log(`batch PR for ${base}: ${syncBatch(base)}`);
  } catch (e) {
    log(`batch PR for ${base} not updated: ${e.message}`);
  }
  pick(`autopilot story #${n}'s PR #${prNumber} was merged by hand into ${base}`);
}

export function currentPhase(issue) {
  const p = labelNames(issue).find((l) => l.startsWith("phase:"));
  return p ? p.slice("phase:".length) : null;
}

export function getIssue(n) {
  return ghJson(["issue", "view", String(n), "--json", "number,title,body,labels,state"]);
}

export function editLabels(n, { add = [], remove = [] }) {
  const args = ["issue", "edit", String(n)];
  for (const l of add) args.push("--add-label", l);
  for (const l of remove) args.push("--remove-label", l);
  if (add.length || remove.length) gh(args);
}

export function comment(n, body) {
  gh(["issue", "comment", String(n), "--body", body]);
}

// ---- The dispatch record (#37) ----
// A run's inputs can't be read back from GitHub, and a run can be cancelled before any job starts.
// So each dispatch for a story is also written to one comment on the story, edited in place. The
// watchdog (reconcile.mjs) reads it to start exactly that dispatch again.

export const DISPATCH_MARKER = "<!-- factory-dispatch -->";
const DISPATCH_DATA = /<!-- factory-dispatch-data:([A-Za-z0-9+/=]*) -->/;

export function renderDispatchRecord(record) {
  const what = `\`${record.phase}\`${record.slice ? ` slice ${record.slice}` : ""}${Number(record.attempt) > 1 ? ` (attempt ${record.attempt})` : ""}`;
  return [
    DISPATCH_MARKER,
    `Last phase start: ${what} at ${record.at}. The watchdog uses this to start the phase again if GitHub cancels its run before it begins.`,
    `<!-- factory-dispatch-data:${Buffer.from(JSON.stringify(record)).toString("base64")} -->`,
  ].join("\n");
}

/** The record in a comment body, or null. */
export function parseDispatchRecord(body = "") {
  if (!body.startsWith(DISPATCH_MARKER)) return null;
  const m = DISPATCH_DATA.exec(body);
  if (!m) return null;
  try {
    const r = JSON.parse(Buffer.from(m[1], "base64").toString("utf8"));
    return r && typeof r.phase === "string" && r.phase && !Number.isNaN(Date.parse(r.at)) ? r : null;
  } catch {
    return null;
  }
}

/** Every comment on an issue, from the REST API (so `user.login` is the bot's full login). */
export function issueComments(n, api = ghJson) {
  const all = [];
  for (let page = 1; page <= 10; page++) {
    const batch = api(["api", `repos/{owner}/{repo}/issues/${n}/comments?per_page=100&page=${page}`]) || [];
    all.push(...batch);
    if (batch.length < 100) break;
  }
  return all;
}

/**
 * The story's dispatch record ({ id, record }), or null. Only a comment the factory App wrote counts:
 * the record's notes go into a phase prompt, and anyone can comment on a public repo's issue.
 */
export function findDispatchRecord(comments, bot = FACTORY_BOT) {
  if (!bot) return null;
  for (const c of [...(comments || [])].reverse()) {
    if ((c.user?.login || "").toLowerCase() !== bot.toLowerCase()) continue;
    const record = parseDispatchRecord(c.body || "");
    if (record) return { id: c.id, record };
  }
  return null;
}

/** Write the record before the run is started. A failure here must not stop the dispatch. */
export function recordDispatch(n, record, { api = ghJson, run = gh, bot = FACTORY_BOT } = {}) {
  try {
    const existing = findDispatchRecord(issueComments(n, api), bot);
    const body = renderDispatchRecord(record);
    if (existing) run(["api", "-X", "PATCH", `repos/{owner}/{repo}/issues/comments/${existing.id}`, "-f", `body=${body}`]);
    else run(["api", "-X", "POST", `repos/{owner}/{repo}/issues/${n}/comments`, "-f", `body=${body}`]);
  } catch (e) {
    console.log(`dispatch record for #${n} not written: ${e.message}`);
  }
}

/**
 * Start a factory run. With no issue, the run picks the next story. `slice` is for Implement only.
 * `replayed`: the watchdog is starting a dropped dispatch again (#37); kept in the record, not sent to the run.
 * `start`: the commit the phase's first attempt started at (#51), for a retry's scope rule; record only.
 */
export function dispatch({ issue = "", phase = "", attempt = 1, notes = "", slice = "", model = "", replayed = false, start = "" } = {}) {
  if (issue && phase) recordDispatch(issue, { phase, attempt, notes, slice, model, at: new Date().toISOString(), ...(replayed ? { replayed: true } : {}), ...(start ? { start } : {}) });
  gh([
    "workflow", "run", "factory.yml",
    "--ref", process.env.DEFAULT_BRANCH || "main",
    "-f", `issue=${issue}`,
    "-f", `phase=${phase}`,
    "-f", `attempt=${attempt}`,
    "-f", `notes=${notes}`,
    "-f", `slice=${slice}`,
    "-f", `model=${model}`,
  ]);
}

// ---- Implement slices (ADR-015) ----

/**
 * Plan steps grouped by their `### Slice n: name` heading. Steps under `### Final` belong to the last
 * slice, so the last slice's run also runs the full gate. Steps outside any heading go in `loose`.
 * @returns {{ slices: { n: number, name: string, steps: { n: number, text: string }[] }[], loose: number[] }}
 */
export function planSlices(planMd) {
  const slices = [];
  const loose = [];
  let current = null;
  let step = null;
  for (const line of (planMd || "").replace(/\r\n/g, "\n").split("\n")) {
    const heading = /^###\s+(.+?)\s*$/.exec(line);
    if (heading) {
      const m = /^Slice\s+(\d+)\s*:?\s*(.*)$/i.exec(heading[1]);
      if (m) {
        current = { n: Number(m[1]), name: m[2].trim(), steps: [] };
        slices.push(current);
      } else if (/^final\b/i.test(heading[1])) {
        current = slices[slices.length - 1] ?? null;
      } else {
        current = null;
      }
      step = null;
      continue;
    }
    const s = /^(\d+)\.\s+(.*)$/.exec(line);
    if (s) {
      step = { n: Number(s[1]), text: s[2] };
      if (current) current.steps.push(step);
      else loose.push(step.n);
    } else if (step && !/^#/.test(line)) {
      step.text += `\n${line}`;
    }
  }
  return { slices, loose };
}

/** The single backticked command on slice k's `Checkpoint:` line in structure.md, or null. */
export function checkpointCommand(structureMd, k) {
  const body = slicesSection(structureMd);
  const items = [];
  for (const line of body.split("\n")) {
    const m = /^(\d+)\.\s+(.*)$/.exec(line);
    if (m) items.push({ n: Number(m[1]), text: m[2] });
    else if (items.length) items[items.length - 1].text += `\n${line}`;
  }
  const item = items.find((i) => i.n === k);
  if (!item) return null;
  const m = /Checkpoint:\s*`([^`]+)`/i.exec(item.text);
  return m ? m[1].trim() : null;
}

/**
 * The `prOnly` commands that `command` runs whole. A PR-only check (config `prOnlyChecks`, e.g. a
 * slow UI suite) runs once, in ci on the PR, so a checkpoint or `Verify:` may not run it with no
 * arguments. A targeted run (`npm run test:ui -- tests/ui/x.spec.ts`) is a different command and passes.
 */
export function prOnlyHits(command, prOnly = []) {
  const norm = (s) => String(s).trim().replace(/\s+/g, " ");
  const segments = String(command || "")
    .split(/&&|\|\||[;|\n]/)
    // `! UI=1 npm run x`, `(npm run x)`, `npm run x 2>&1`, `npm run x > out.txt` and `npm run x --`
    // still run x whole: redirections and a bare `--` narrow nothing.
    .map((s) =>
      norm(s)
        .replace(/\s*(?:\d*|&)>{1,2}&?\s*[^\s)]+/g, "")
        .replace(/^[!(\s]+/, "")
        .replace(/^(?:\w+=\S*\s+)+/, "")
        .replace(/[)\s]+$/, "")
        .replace(/\s+--$/, ""),
    );
  return [...new Set(prOnly.map(norm).filter((p) => p && segments.includes(p)))];
}

/** The prompt note that tells Structure, Plan, Implement and Review about the project's PR-only checks. */
export function prOnlyNote(prOnly = []) {
  if (!prOnly.length) return "";
  const list = prOnly.map((c) => `\`${c}\``).join(", ");
  return [
    `PR-only checks (the project's \`prOnlyChecks\`): ${list}. Each runs once, in \`ci\` on the PR after Review, not in a slice.`,
    "Never put one whole in a checkpoint or a `Verify:` line (the workflow rejects it), and never run one whole in your session.",
    "A targeted run is fine: the same command with arguments that narrow it to what the slice touches, such as `<command> -- <test files>`.",
    "If `ci` fails on the PR, the factory sends the failure back to Implement.",
  ].join(" ");
}

/** How many times `ci` on a story's PR may fail and go back to Implement before the owner is asked. */
export const MAX_CI_SEND_BACKS = 1;
export const CI_MARKER = "<!-- factory-ci:failed -->";

/**
 * What the ci wait does next. `verdict` is ciVerdict's; `priorFailures` counts earlier ci send-backs.
 *   success -> "merge" (autopilot) or "ready" (guided: tell the reviewer)
 *   failure -> "back" (Implement fixes it once), then "blocked"
 *   pending -> "timeout": ci didn't finish in the wait
 *   none    -> "no-ci": the project has no ci workflow, so there is nothing to wait for
 */
export function decideAfterCi({ verdict, autopilot, priorFailures = 0 }) {
  if (verdict === "success") return autopilot ? "merge" : "ready";
  if (verdict === "failure") return priorFailures < MAX_CI_SEND_BACKS ? "back" : "blocked";
  if (verdict === "none") return "no-ci";
  return "timeout";
}

/** Whether a failed `gh run list --workflow <file>` failed because the project has no such workflow. */
export const isMissingWorkflow = (text) => /could not find any workflows? named/i.test(String(text || ""));

const RETRY_PREFIX = "The previous attempt failed these checks. Fix them:";
const STARTED_WITH = "The notes this phase started with:";

/**
 * The notes for a retry: the failed checks, then the notes the phase first started with (the
 * reviewer's `/revise`, Review's findings, the failed ci log). Without them the retry only knows
 * which checks failed, not what it was asked to do. `original` is this run's own notes, which on a
 * second retry already carry the first run's.
 */
export function retryNotes(list, original = "") {
  const o = String(original || "").trim();
  const at = o.indexOf(STARTED_WITH);
  const first = at >= 0 ? o.slice(at + STARTED_WITH.length).trim() : o.startsWith(RETRY_PREFIX) ? "" : o;
  return `${RETRY_PREFIX}\n${list}${first ? `\n\n${STARTED_WITH}\n${first.slice(0, 6000)}` : ""}`;
}

/** The end of a failed run's log, without timestamps and colour codes, short enough for a dispatch input. */
export function failedLogTail(log, { lines = 40, chars = 4000 } = {}) {
  const clean = String(log || "")
    .split("\n")
    // `gh run view --log-failed` prefixes each line with "job\tstep\ttimestamp ".
    // eslint-disable-next-line no-control-regex -- \u001b starts the terminal colour codes being stripped
    .map((l) => l.replace(/^.*?\t.*?\t/, "").replace(/^\uFEFF?\d{4}-\d\d-\d\dT[\d:.]+Z\s?/, "").replace(/\u001b\[[0-9;]*m/g, "").trimEnd())
    .filter(Boolean);
  return clean.slice(-lines).join("\n").slice(-chars);
}

/** The notes Implement gets when ci fails on the story's PR. */
export const ciBackNotes = ({ failedSteps = [], tail = "", runUrl = "" }) =>
  [
    `\`ci\` failed on the PR${runUrl ? ` (${runUrl})` : ""}. Fix exactly what failed, add a step commit for each fix, and update implementation.md. The slice's other steps are done: don't redo them. Run only the failing tests to check your fix, run the slice's checkpoint once, then push and stop.`,
    failedSteps.length ? `Failed steps: ${failedSteps.join("; ")}` : "",
    tail ? `The end of the failed log:\n${tail}` : "",
  ].filter(Boolean).join("\n");

/** Numbers of the slices listed under `## Slices` in structure.md. */
export function structureSliceNumbers(structureMd) {
  return [...slicesSection(structureMd).matchAll(/^(\d+)\.\s+/gm)].map((m) => Number(m[1]));
}

function slicesSection(md) {
  const m = /^##\s+Slices\s*$([\s\S]*?)(?=^##\s|(?![\s\S]))/m.exec((md || "").replace(/\r\n/g, "\n"));
  return m ? m[1] : "";
}

export function hashText(text) {
  return createHash("sha256").update(text || "").digest("hex").slice(0, 16);
}

/**
 * Implement progress, kept in docs/qrspi/<n>/progress.json and written only by the workflow.
 * Returns the progress to use for this run and whether it changed (so the caller commits it).
 *   planHash: plan.md it was made for (a new plan starts over); slices: total;
 *   done: finished slice numbers; current: the slice being worked; start: commit the current slice began at.
 * With no `slice`, the run is the lowest slice not done, or the last slice (a fix round) when all are done.
 */
export function startSlice(progress, { planHash, total, head, slice }) {
  let p = progress;
  let changed = false;
  if (!p || p.planHash !== planHash || p.slices !== total) {
    p = { planHash, slices: total, done: [], current: null, start: null };
    changed = true;
  }
  // #50: `/revise` names no slice. With every slice done the story is in a fix round (Review or ci
  // sent it back), so the rerun is the last slice again, as the send-back's own dispatch asks for.
  const k = slice ? Number(slice) : (nextSlice(p) ?? total);
  if (!k || k < 1 || k > total) throw new Error(`no slice to run (requested ${slice || "next"}, ${p.done.length} of ${total} done)`);
  if (p.current !== k) {
    p = { ...p, current: k, start: head };
    changed = true;
  }
  return { progress: p, slice: k, changed };
}

/**
 * #50: the line Implement's prompt gets when the slice in this run was already done (a fix round).
 * Review's and ci's send-backs say this in their notes; a `/revise` carries only the owner's words.
 */
export const fixRoundBrief = (n, k) =>
  `Slice ${k} was already done: this run is a fix round. Its steps below are committed, so don't redo them. Fix what the notes for this run say, commit each fix as "#${n} step <k>: fix <summary>" (the step it belongs to), update the slice's entry in implementation.md, run the checkpoint once, then push and stop.`;

/** The lowest slice not yet done, or null when all are done. */
export function nextSlice(progress) {
  for (let k = 1; k <= progress.slices; k++) if (!progress.done.includes(k)) return k;
  return null;
}

/** Mark slice k done. */
export function finishSlice(progress, k) {
  const done = [...new Set([...progress.done, k])].sort((a, b) => a - b);
  return { ...progress, done, current: null, start: null };
}

#!/usr/bin/env node
// Story linter (S-45, #94; AI vagueness judge #25): rejects stories the factory can't prove, before they run.
//   node "$FACTORY_DIR"/scripts/lint-story.mjs <issue-number | body-file> [--autopilot]
// Deterministic rules run first; a model then judges whether each [auto] criterion can be proven (lint-judge.mjs).
// Prints each problem and exits 1, or exits 0 when the story is fine. The router runs the same
// rules when `ready` is added (route.mjs), and sends a failing story back as needs-clarification.
import { existsSync, readFileSync } from "node:fs";
import { pathToFileURL } from "node:url";
import { ghJson, labelNames, parseCriteria, parseTargetBranch, section, targetError } from "./lib.mjs";
import { JudgeError, judgeCriteria } from "./lint-judge.mjs";

/**
 * The deterministic problems with a story, as strings. `issueExists(n)` says whether #n exists (for
 * Blocked by). `autopilot` says whether the story is (or will be) on autopilot. No model is called here.
 */
export function lintStory({ body, autopilot = false, issueExists = () => true }) {
  const problems = [];
  const criteria = parseCriteria(body);
  if (!criteria.length) problems.push("Acceptance criteria: none tagged `[auto]` or `[human]`");
  // Whether each [auto] criterion can be proven is judged by a model (lintStoryAI); this function is the deterministic part.

  const blocked = section(body, "Blocked by").trim();
  if (!blocked) problems.push("Blocked by: empty (write `none` if nothing blocks it)");
  else if (!/^none\.?$/i.test(blocked)) {
    for (const entry of blocked.split(/[,\s]+/).filter(Boolean)) {
      const m = /^#(\d+)$/.exec(entry);
      if (!m) problems.push(`Blocked by: "${entry}" isn't an issue number like #12 (or \`none\`)`);
      else if (!issueExists(Number(m[1]))) problems.push(`Blocked by: #${m[1]} doesn't exist`);
    }
  }

  if (!section(body, "Files likely touched").trim()) problems.push("Files likely touched: empty");

  const target = parseTargetBranch(body);
  const err = targetError(target);
  if (autopilot && err) problems.push(`Target branch: ${err}`);
  else if (!autopilot && target !== "main" && err) problems.push(`Target branch: ${err}`);
  return problems;
}

/** A `vague` verdict as a problem: the criterion's id, then its reason and suggestion under it. */
export function judgedProblem(criterion, verdict) {
  return `${criterion.id} is [auto] but too vague to prove: "${criterion.text.slice(0, 80)}"\n  - reason: ${verdict.reason}\n  - suggestion: ${verdict.suggestion}`;
}

/**
 * The deterministic problems plus the model's `vague` verdicts. The model can add rejections, never
 * remove one: its verdicts are appended to the deterministic list. `error` is set (and no verdicts are
 * added) when the model gave no valid answer after the retry; the caller decides what that means.
 * `judge(criteria, { body })` is injectable.
 */
export async function lintStoryAI({ body, autopilot = false, issueExists = () => true, judge = judgeCriteria }) {
  const problems = lintStory({ body, autopilot, issueExists });
  const auto = parseCriteria(body).filter((c) => c.kind === "auto");
  if (!auto.length) return { problems, error: "" };
  try {
    const verdicts = await judge(auto, { body });
    for (const c of auto) {
      const v = verdicts.find((x) => x.id === c.id);
      if (v?.verdict === "vague") problems.push(judgedProblem(c, v));
    }
    return { problems, error: "" };
  } catch (e) {
    if (!(e instanceof JudgeError)) throw e;
    return { problems, error: e.reason };
  }
}

if (import.meta.url === pathToFileURL(process.argv[1]).href) {
  const args = process.argv.slice(2);
  const ref = args.find((a) => !a.startsWith("--"));
  if (!ref) {
    console.error("usage: node $FACTORY_DIR/scripts/lint-story.mjs <issue-number | body-file> [--autopilot]");
    process.exit(2);
  }
  let body;
  let autopilot = args.includes("--autopilot");
  if (/^#?\d+$/.test(ref) && !existsSync(ref)) {
    const issue = ghJson(["issue", "view", ref.replace("#", ""), "--json", "body,labels"]);
    body = issue.body;
    autopilot ||= labelNames(issue).includes("autopilot");
  } else {
    body = readFileSync(ref, "utf8");
  }
  const issueExists = (n) => {
    try {
      ghJson(["issue", "view", String(n), "--json", "number"]);
      return true;
    } catch {
      return false;
    }
  };
  const { problems, error } = await lintStoryAI({ body, autopilot, issueExists });
  for (const p of problems) console.log(`- ${p}`);
  if (error) console.log(`- The lint model could not judge the [auto] criteria: ${error}`);
  const count = problems.length + (error ? 1 : 0);
  console.log(count ? `${count} problem(s)` : "story is fine");
  process.exit(count ? 1 : 0);
}

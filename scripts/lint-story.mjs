#!/usr/bin/env node
// Story linter (S-45, #94): rejects stories the factory can't prove, before they run.
//   node "$FACTORY_DIR"/scripts/lint-story.mjs <issue-number | body-file> [--autopilot]
// Prints each problem and exits 1, or exits 0 when the story is fine. The router runs the same
// rules when `ready` is added (route.mjs), and sends a failing story back as needs-clarification.
import { existsSync, readFileSync } from "node:fs";
import { pathToFileURL } from "node:url";
import { ghJson, labelNames, parseCriteria, parseTargetBranch, section, targetError } from "./lib.mjs";

// Phrases nobody can prove with a command. An [auto] AC needs something measurable instead.
export const VAGUE = [/matches the mockups?/i, /looks good/i, /looks right/i];

/** Whether an [auto] AC names something a check can run or compare: a `command`, a number, a "test name". */
export function isMeasurable(text) {
  return /`[^`]+`/.test(text) || /\d/.test(text) || /"[^"]{3,}"/.test(text);
}

/**
 * Problems with a story, as strings. `issueExists(n)` says whether #n exists (for Blocked by).
 * `autopilot` says whether the story is (or will be) on autopilot.
 */
export function lintStory({ body, autopilot = false, issueExists = () => true }) {
  const problems = [];
  const criteria = parseCriteria(body);
  if (!criteria.length) problems.push("Acceptance criteria: none tagged `[auto]` or `[human]`");
  for (const c of criteria.filter((x) => x.kind === "auto")) {
    if (!isMeasurable(c.text)) problems.push(`${c.id} is [auto] but names no backticked command, number, selector or test name: "${c.text.slice(0, 80)}"`);
    const vague = VAGUE.find((re) => re.test(c.text));
    if (vague) problems.push(`${c.id} is [auto] but says "${c.text.match(vague)[0]}", which no check can prove: name the measurement, or make it [human]`);
  }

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
  const problems = lintStory({ body, autopilot, issueExists });
  for (const p of problems) console.log(`- ${p}`);
  console.log(problems.length ? `${problems.length} problem(s)` : "story is fine");
  process.exit(problems.length ? 1 : 0);
}

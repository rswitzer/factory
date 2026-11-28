#!/usr/bin/env node
// Protected paths (S-45, #94): a factory story may not change the factory's own rules.
//   node "$FACTORY_DIR"/scripts/check-protected-paths.mjs <base> <head> <issue-labels>
// <issue-labels> is a comma-separated list (empty for a branch that isn't a story). Exits 1 when the
// diff touches a protected path and the story isn't labeled `manual`. ci runs it on story PRs.
import { execFileSync } from "node:child_process";
import { pathToFileURL } from "node:url";
import { isOpenWorkflow, LABEL } from "./allow-workflows.mjs";

export const PROTECTED = [".github/", ".claude/", ".npmrc"];

export const isProtected = (file) => PROTECTED.some((p) => (p.endsWith("/") ? file.startsWith(p) : file === p));

/**
 * The protected files in `files`, or [] when the story may touch them (labeled `manual`). An
 * `allow:workflows` story may change the project's own workflows, not the factory's callers (S-56).
 */
export function protectedViolations(files, labels) {
  if (labels.includes("manual")) return [];
  const open = labels.includes(LABEL) ? isOpenWorkflow : () => false;
  return files.filter((f) => isProtected(f) && !open(f));
}

if (import.meta.url === pathToFileURL(process.argv[1]).href) {
  const [base, head, labelArg = ""] = process.argv.slice(2);
  if (!base || !head) {
    console.error("usage: node $FACTORY_DIR/scripts/check-protected-paths.mjs <base> <head> <issue-labels>");
    process.exit(2);
  }
  const files = execFileSync("git", ["diff", "--name-only", `${base}...${head}`], { encoding: "utf8" }).split("\n").filter(Boolean);
  const labels = labelArg.split(",").map((l) => l.trim()).filter(Boolean);
  const bad = protectedViolations(files, labels);
  if (bad.length) {
    console.error(`::error::This story isn't labeled \`manual\`, so it may not change the factory's protected paths (${PROTECTED.join(", ")}):`);
    for (const f of bad) console.error(`  ${f}`);
    process.exit(1);
  }
  console.log(`protected paths: ok (${files.length} file(s) changed${labels.includes("manual") ? ", story is manual" : ""})`);
}

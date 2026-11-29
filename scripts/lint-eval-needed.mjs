#!/usr/bin/env node
// Whether ci must run the lint evals (#25): the lint prompt, the judge's code, the labeled cases or the
// `lint` model changed between two commits.
//   node "$FACTORY_DIR"/scripts/lint-eval-needed.mjs <base-sha> <head-sha>     (sets the output `needed`)
// With no usable base (a new branch, a manual run) it says yes.
import { execFileSync } from "node:child_process";
import process from "node:process";
import { pathToFileURL } from "node:url";
import { setOutput } from "./lib.mjs";

export const WATCHED = [/^scripts\/lint-prompt\.md$/, /^scripts\/lint-judge\.mjs$/, /^scripts\/eval-lint\.mjs$/, /^evals\/lint\//];

/** The `lint` entry of a models.json text, as a comparable string ("" when absent or unreadable). */
export function lintEntry(text) {
  try {
    return JSON.stringify(JSON.parse(text).lint ?? null);
  } catch {
    return "";
  }
}

/** Whether the evals must run: a watched file changed, or the `lint` model entry differs. */
export function evalsNeeded({ changed = [], baseModels = "", headModels = "" }) {
  if (changed.some((f) => WATCHED.some((re) => re.test(f)))) return true;
  return lintEntry(baseModels) !== lintEntry(headModels);
}

const git = (args) => execFileSync("git", args, { encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] });
const show = (sha) => {
  try {
    return git(["show", `${sha}:scripts/models.json`]);
  } catch {
    return "";
  }
};

if (import.meta.url === pathToFileURL(process.argv[1]).href) {
  const [base, head] = process.argv.slice(2);
  let needed = true;
  if (base && head && !/^0+$/.test(base)) {
    try {
      needed = evalsNeeded({ changed: git(["diff", "--name-only", base, head]).split("\n").filter(Boolean), baseModels: show(base), headModels: show(head) });
    } catch (e) {
      console.log(`lint evals: could not diff ${base}..${head} (${e.message.split("\n")[0]}); running them`);
    }
  }
  console.log(`lint evals needed: ${needed}`);
  setOutput("needed", needed ? "true" : "false");
}

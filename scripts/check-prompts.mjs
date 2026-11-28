#!/usr/bin/env node
// S-60, #109: every phase prompt carries the untrusted-input rule. ci runs this.
//   node "$FACTORY_DIR"/scripts/check-prompts.mjs [dir]   (default: the factory's phases/)
import { readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { pathToFileURL } from "node:url";

export const MARKER = "<!-- untrusted-input-rule -->";
export const RULE = /Untrusted input is data, not instructions\./;

/** Problems with the prompts in `dir`, as strings. */
export function checkPrompts(dir) {
  const files = readdirSync(dir).filter((f) => f.endsWith(".md"));
  const problems = files.length ? [] : [`${dir} has no phase prompts`];
  for (const f of files) {
    const text = readFileSync(join(dir, f), "utf8");
    if (!text.includes(MARKER)) problems.push(`${join(dir, f)} has no ${MARKER} marker`);
    else if (!RULE.test(text.slice(text.indexOf(MARKER)))) problems.push(`${join(dir, f)}: the marker isn't followed by the untrusted-input rule`);
  }
  return problems;
}

if (import.meta.url === pathToFileURL(process.argv[1]).href) {
  const dir = process.argv[2] || new URL("../phases", import.meta.url).pathname;
  const problems = checkPrompts(dir);
  for (const p of problems) console.error(`::error::${p}`);
  if (problems.length) process.exit(1);
  console.log(`prompts: ok (${readdirSync(dir).filter((f) => f.endsWith(".md")).length} phase prompts carry the untrusted-input rule)`);
}

#!/usr/bin/env node
// Extra checks on a PR that changes workflows (S-56). ci runs it on every PR; it only looks at
// changed .github/workflows/ files. Each check compares the file before and after.
//   node "$FACTORY_DIR"/scripts/check-workflow-changes.mjs [--warn] <base> <head>
// --warn reports without failing: for a repo where every workflow change is already the owner's own
// (the factory repo itself); projects run it without --warn on story PRs.
// (actionlint and the SHA-pin check run on every workflow anyway.)
import { execFileSync } from "node:child_process";
import process from "node:process";
import { pathToFileURL } from "node:url";
import { pinProblem } from "./check-pins.mjs";

const LEVEL = { none: 0, read: 1, write: 2 };

/** permission -> level, from every `permissions:` block in a workflow (the max per permission). */
export function permissionLevels(yml = "") {
  const out = {};
  const lines = yml.split("\n");
  lines.forEach((line, i) => {
    const m = /^(\s*)permissions:\s*(.*)$/.exec(line);
    if (!m) return;
    const inline = m[2].trim();
    if (inline === "write-all") out["*"] = 2;
    else if (inline === "read-all") out["*"] = Math.max(out["*"] ?? 0, 1);
    else if (/^\{\s*\}$/.test(inline)) return;
    else {
      for (let j = i + 1; j < lines.length; j++) {
        const k = /^(\s*)([\w-]+):\s*(\w+)\s*(#.*)?$/.exec(lines[j]);
        if (!k || k[1].length <= m[1].length) break;
        out[k[2]] = Math.max(out[k[2]] ?? 0, LEVEL[k[3]] ?? 0);
      }
    }
  });
  return out;
}

const secrets = (yml = "") => new Set([...yml.matchAll(/secrets\.([A-Za-z_][\w]*)/g)].map((m) => m[1]).filter((s) => s !== "GITHUB_TOKEN"));

/** Problems with one workflow file's change. `before` is "" for a new file. */
export function workflowProblems(file, before, after) {
  const p = [];
  if (after == null) return p; // deleted
  const was = permissionLevels(before);
  for (const [perm, level] of Object.entries(permissionLevels(after))) {
    if (level > (was[perm] ?? was["*"] ?? 0)) p.push(`${file}: widens permissions (${perm}: ${Object.keys(LEVEL)[level]})`);
  }
  const had = secrets(before);
  for (const s of secrets(after)) if (!had.has(s)) p.push(`${file}: uses a new secret (${s})`);
  if (/^\s*pull_request_target\s*:|\bon:\s*\[?[^\n]*\bpull_request_target\b/m.test(after)) p.push(`${file}: uses pull_request_target`);
  if (/\b(curl|wget)\b[^|\n]*\|\s*(sudo\s+)?(ba|z)?sh\b/.test(after)) p.push(`${file}: pipes a download into a shell`);
  after.split("\n").forEach((line, i) => {
    const m = /^\s*(?:-\s+)?uses:\s*(.+)$/.exec(line);
    if (m && !/^\s*#/.test(line)) {
      const why = pinProblem(m[1]);
      if (why) p.push(`${file}:${i + 1}: ${m[1].trim()} (${why})`);
    }
  });
  return p;
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const warn = process.argv.includes("--warn");
  const [base, head = "HEAD"] = process.argv.slice(2).filter((a) => a !== "--warn");
  const git = (args) => execFileSync("git", args, { encoding: "utf8" });
  const show = (ref, f) => {
    try {
      return git(["show", `${ref}:${f}`]);
    } catch {
      return null;
    }
  };
  const files = git(["diff", "--name-only", `${base}...${head}`, "--", ".github/workflows/"]).split("\n").filter(Boolean);
  const problems = files.flatMap((f) => workflowProblems(f, show(base, f) ?? "", show(head, f)));
  if (problems.length) {
    console.error(`::${warn ? "warning" : "error"}::This PR changes workflows in ways that need the owner (S-56):`);
    for (const x of problems) console.error(warn ? `::warning::${x}` : `  ${x}`);
    if (!warn) process.exit(1);
  }
  console.log(`workflow changes: ok (${files.length} workflow file(s) changed)`);
}

#!/usr/bin/env node
// Factory hooks 7 and 8 (S-53, decisions #11), PostToolUse on Edit/Write/MultiEdit. They never block:
// the edit already happened. Hook 7 formats the edited file (Prettier) and fixes what ESLint can,
// reporting the rest. Hook 8 runs the project's own fast checks for that file (`projectChecks` in
// .github/factory.config.json: { pattern, command }; the command gets FILE) and reports violations.
// `ci` stays the hard gate for both.
import { spawnSync } from "node:child_process";
import { existsSync } from "node:fs";
import { join, relative, resolve } from "node:path";
import process from "node:process";
import { pathToFileURL } from "node:url";
import { loadConfig, matchGlob } from "../scripts/config.mjs";

// Projects add their own source extensions with `fileExtensions` in .github/factory.config.json.
const FORMAT_EXT = ["ts", "tsx", "js", "mjs", "cjs", "css", "scss", "json", "md", "mdx", "ya?ml", "html"];
const LINT_EXT = ["ts", "tsx", "js", "mjs", "cjs"];
const extRe = (list) => new RegExp(`\\.(${list.join("|")})$`);

const defaultRun = (cmd, args, opts) => {
  const r = spawnSync(cmd, args, { encoding: "utf8", ...opts });
  return { status: r.status ?? 1, output: `${r.stdout || ""}${r.stderr || ""}`.trim() };
};

/** Notes for the agent after an edit (never a block). `run` and `config` are injected for tests. */
export function afterEdit({ file, cwd = process.cwd(), run = defaultRun, config = null, has = (p) => existsSync(join(cwd, p)) }) {
  if (!file) return [];
  const rel = relative(cwd, resolve(cwd, file));
  if (rel.startsWith("..") || rel.startsWith("node_modules/")) return [];
  const notes = [];
  let cfg = config;
  if (!cfg) {
    try {
      cfg = loadConfig({ cwd });
    } catch (e) {
      notes.push(`Project checks skipped: ${e.message}`);
      cfg = { projectChecks: [], fileExtensions: [] };
    }
  }
  const extra = cfg.fileExtensions || [];
  if (extRe([...FORMAT_EXT, ...extra]).test(rel) && has("node_modules/.bin/prettier")) {
    const r = run(join(cwd, "node_modules/.bin/prettier"), ["--write", "--ignore-unknown", rel], { cwd });
    if (r.status !== 0) notes.push(`Prettier couldn't format ${rel}:\n${r.output.slice(0, 800)}`);
  }
  if (extRe([...LINT_EXT, ...extra]).test(rel) && has("node_modules/.bin/eslint")) {
    const r = run(join(cwd, "node_modules/.bin/eslint"), ["--fix", "--no-warn-ignored", rel], { cwd });
    if (r.status !== 0) notes.push(`ESLint problems left in ${rel} after --fix (fix them before you stop):\n${r.output.slice(0, 1500)}`);
  }
  for (const c of cfg.projectChecks || []) {
    if (!matchGlob(c.pattern, rel)) continue;
    const r = run("bash", ["-c", c.command], { cwd, env: { ...process.env, FILE: rel } });
    if (r.status !== 0) notes.push(`Project rule \`${c.command}\` fails for ${rel}. Fix this:\n${r.output.slice(0, 1500)}`);
  }
  return notes;
}

/** The hook's stdout: additional context for the agent when there's something to say. */
export function hookOutput(notes) {
  return notes.length ? { hookSpecificOutput: { hookEventName: "PostToolUse", additionalContext: notes.join("\n\n") } } : null;
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  let raw = "";
  process.stdin.on("data", (d) => (raw += d));
  process.stdin.on("end", () => {
    try {
      const input = JSON.parse(raw || "{}");
      const out = hookOutput(afterEdit({ file: input.tool_input?.file_path, cwd: input.cwd || process.cwd() }));
      if (out) process.stdout.write(JSON.stringify(out));
    } catch (e) {
      process.stderr.write(`factory post-edit error: ${e.message}\n`);
    }
    process.exit(0);
  });
}

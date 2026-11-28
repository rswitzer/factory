#!/usr/bin/env node
// Screenshots in the PR (S-47, #96). After Implement's last slice, the workflow:
//   node "$FACTORY_DIR"/scripts/screenshot-pr.mjs changed <base-ref>   -> prints true|false (any src/ change)
//   node "$FACTORY_DIR"/scripts/screenshot-pr.mjs publish <issue> <pr>  -> pushes captures, upserts the comment
// Captures go to an orphan branch `screenshots/issue-<n>` (never the story branch): `after/` from
// screenshots/ and `before/` from screenshots-base/ (the base branch's build in .base-dist/).
// The PR gets one comment, found by its marker and edited in place on reruns.
import { execFileSync } from "node:child_process";
import { cpSync, existsSync, mkdirSync, readdirSync, rmSync } from "node:fs";
import { join, resolve } from "node:path";
import { pathToFileURL } from "node:url";
import { loadConfig, matchGlob } from "./config.mjs";

export const MARKER = "<!-- factory-screenshots -->";
export const shotsBranch = (n) => `screenshots/issue-${n}`;
export const shotsRef = (n) => `refs/heads/${shotsBranch(n)}`;

/** Whether a story changes pages: any changed file matching the project's `pagesGlob` (default `src/**`). */
export function changesPages(files, glob = loadConfig().pagesGlob) {
  return files.some((f) => matchGlob(glob, f));
}

/**
 * The PR comment: one section per route, one row per width, before and after side by side, or
 * "after only (no baseline)" when there's no before shot. `url(dir, file)` makes an image link;
 * `has(dir, file)` says whether that capture exists.
 */
export function commentBody({ routes, widths, fileName, url, has, runUrl = "" }) {
  const lines = [MARKER, "## Screenshots", ""];
  lines.push("Before is the base branch; after is this PR. Captured by the workflow after Implement" + (runUrl ? ` ([run](${runUrl}))` : "") + ".", "");
  for (const route of routes) {
    lines.push(`### \`${route}\``, "", "| Width | Before | After |", "|---|---|---|");
    for (const width of widths) {
      const file = fileName(route, width);
      const after = has("after", file) ? `![after ${route} ${width}](${url("after", file)})` : "(not captured)";
      const before = has("before", file) ? `![before ${route} ${width}](${url("before", file)})` : "after only (no baseline)";
      lines.push(`| ${width}px | ${before} | ${after} |`);
    }
    lines.push("");
  }
  return lines.join("\n");
}

const git = (args, opts = {}) => execFileSync("git", args, { encoding: "utf8", stdio: ["ignore", "pipe", "pipe"], ...opts }).trim();

/**
 * Commit `after/` and `before/` as a parentless commit and force-push it to screenshots/issue-<n>,
 * using the story checkout's credentials but a separate index, so the story branch is untouched.
 * Returns the commit SHA.
 */
export function pushShots({ n, afterDir, beforeDir, cwd = process.cwd(), remote = "origin" }) {
  const stage = resolve(cwd, ".shots");
  rmSync(stage, { recursive: true, force: true });
  mkdirSync(join(stage, "after"), { recursive: true });
  mkdirSync(join(stage, "before"), { recursive: true });
  if (existsSync(afterDir)) cpSync(afterDir, join(stage, "after"), { recursive: true });
  if (beforeDir && existsSync(beforeDir)) cpSync(beforeDir, join(stage, "before"), { recursive: true });
  const env = { ...process.env, GIT_INDEX_FILE: resolve(cwd, ".git/shots-index") };
  rmSync(env.GIT_INDEX_FILE, { force: true });
  git(["--work-tree", stage, "add", "-A", "-f", "."], { cwd, env });
  const tree = git(["write-tree"], { cwd, env });
  const sha = git(["commit-tree", tree, "-m", `screenshots for #${n}`], { cwd, env });
  git(["push", "--force", remote, `${sha}:${shotsRef(n)}`], { cwd });
  rmSync(env.GIT_INDEX_FILE, { force: true });
  rmSync(stage, { recursive: true, force: true });
  return sha;
}

/** Create or edit (by marker) the one screenshots comment on the PR. `gh(args)` returns stdout. */
export function upsertComment({ pr, body, gh, marker = MARKER }) {
  const comments = JSON.parse(gh(["api", `repos/{owner}/{repo}/issues/${pr}/comments`, "--paginate"]) || "[]");
  const mine = comments.find((c) => (c.body || "").includes(marker));
  if (mine) gh(["api", "-X", "PATCH", `repos/{owner}/{repo}/issues/comments/${mine.id}`, "-f", `body=${body}`]);
  else gh(["api", "-X", "POST", `repos/{owner}/{repo}/issues/${pr}/comments`, "-f", `body=${body}`]);
  return mine ? "edited" : "created";
}

async function main() {
  const [cmd, a, b] = process.argv.slice(2);
  const ghCli = (args) => execFileSync("gh", args, { encoding: "utf8" });
  if (cmd === "changed") {
    const files = git(["diff", "--name-only", `${a}...HEAD`]).split("\n").filter(Boolean);
    process.stdout.write(`${changesPages(files)}\n`);
    return;
  }
  if (cmd === "publish") {
    const n = Number(a);
    const branch = git(["rev-parse", "--abbrev-ref", "HEAD"]);
    const pr = Number(b) || JSON.parse(ghCli(["pr", "list", "--head", branch, "--state", "open", "--json", "number"]) || "[]")[0]?.number;
    if (!pr) throw new Error(`no open PR for ${branch}`);
    const shots = loadConfig().screenshots;
    if (!shots.config || !shots.lib) throw new Error("screenshots: set screenshots.config and screenshots.lib in .github/factory.config.json");
    const { routes, widths } = await import(pathToFileURL(resolve(shots.config)).href);
    const { screenshotFileName } = await import(pathToFileURL(resolve(shots.lib)).href);
    const sha = pushShots({ n, afterDir: resolve("screenshots"), beforeDir: resolve("screenshots-base") });
    const files = { after: new Set(existsSync("screenshots") ? readdirSync("screenshots") : []), before: new Set(existsSync("screenshots-base") ? readdirSync("screenshots-base") : []) };
    const repo = process.env.GITHUB_REPOSITORY;
    const runUrl = process.env.GITHUB_RUN_ID ? `${process.env.GITHUB_SERVER_URL}/${repo}/actions/runs/${process.env.GITHUB_RUN_ID}` : "";
    const body = commentBody({
      routes,
      widths,
      fileName: screenshotFileName,
      url: (dir, file) => `https://github.com/${repo}/blob/${sha}/${dir}/${file}?raw=true`,
      has: (dir, file) => files[dir].has(file),
      runUrl,
    });
    console.log(`screenshots: pushed ${sha.slice(0, 7)} to ${shotsBranch(n)}; comment ${upsertComment({ pr, body, gh: ghCli })} on #${pr}`);
    return;
  }
  console.error("usage: screenshot-pr.mjs changed <base-ref> | publish <issue> <pr>");
  process.exit(2);
}

if (import.meta.url === pathToFileURL(process.argv[1]).href) await main();

// node --test "scripts/**/*.test.mjs"  (S-47, #96: screenshots in the PR)
import "./test-env.mjs";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { changesPages, commentBody, MARKER, pushShots, shotsBranch, upsertComment } from "./screenshot-pr.mjs";
// A project's screenshot config and file naming (`screenshots` in .github/factory.config.json); stand-ins here.
const routes = ["/", "/about/", "/posts/first/"];
const widths = [390, 1280];
const screenshotFileName = (route, width) => `${route.replace(/^\/|\/$/g, "").replace(/\//g, "-") || "home"}-${width}.png`;

const url = (dir, file) => `https://x/blob/abc/${dir}/${file}?raw=true`;

test("comment: one image per route and width, grouped by route, before and after side by side", () => {
  const body = commentBody({ routes, widths, fileName: screenshotFileName, url, has: () => true });
  assert.ok(body.startsWith(MARKER));
  assert.equal((body.match(/!\[after /g) || []).length, routes.length * widths.length);
  assert.equal((body.match(/!\[before /g) || []).length, routes.length * widths.length);
  for (const r of routes) assert.equal(body.split(`### \`${r}\``).length, 2, r);
  assert.match(body, /\| 390px \| !\[before \/ 390\]\(https:\/\/x\/blob\/abc\/before\/home-390\.png\?raw=true\) \| !\[after \/ 390\]/);
});

test("comment: 'after only (no baseline)' when there's no before shot", () => {
  const body = commentBody({ routes: ["/new-page/"], widths: [390, 1280], fileName: screenshotFileName, url, has: (dir) => dir === "after" });
  assert.equal((body.match(/after only \(no baseline\)/g) || []).length, 2);
  assert.doesNotMatch(body, /!\[before/);
});

test("only stories that change files matching pagesGlob get the comment (default src/**)", () => {
  assert.equal(changesPages(["app/routes/a.tsx"], "app/**"), true);
  assert.equal(changesPages(["src/a.ts"], "app/**"), false);
  assert.equal(changesPages(["src/pages/index.html", "docs/x.md"]), true);
  assert.equal(changesPages(["docs/factory.md", "scripts/factory/lib.mjs"]), false);
});

test("pushShots: captures go to the orphan screenshots/issue-<n> branch, never the story branch", () => {
  const root = mkdtempSync(join(tmpdir(), "shots-"));
  const origin = join(root, "origin.git");
  const work = join(root, "work");
  const g = (args, cwd = work) => execFileSync("git", args, { cwd, encoding: "utf8" }).trim();
  g(["init", "-q", "--bare", origin], root);
  g(["init", "-q", "-b", "story/7-x", work], root);
  g(["config", "user.email", "t@t"]);
  g(["config", "user.name", "t"]);
  g(["remote", "add", "origin", origin]);
  writeFileSync(join(work, "README.md"), "x");
  g(["add", "-A"]);
  g(["commit", "-qm", "story work"]);
  g(["push", "-q", "origin", "story/7-x"]);
  const storyHead = g(["rev-parse", "HEAD"]);
  for (const [dir, file] of [["screenshots", "home-390.png"], ["screenshots-base", "home-390.png"]]) {
    mkdirSync(join(work, dir), { recursive: true });
    writeFileSync(join(work, dir, file), "png");
  }
  const sha = pushShots({ n: 7, afterDir: join(work, "screenshots"), beforeDir: join(work, "screenshots-base"), cwd: work });
  // The shots branch has the PNGs in after/ and before/, and no parent (orphan).
  assert.equal(g(["ls-tree", "-r", "--name-only", sha]), "after/home-390.png\nbefore/home-390.png");
  assert.equal(g(["rev-list", "--count", sha]), "1");
  assert.equal(g(["rev-parse", shotsBranch(7)], origin), sha);
  // The story branch is untouched, locally and on the remote, and holds no PNG.
  assert.equal(g(["rev-parse", "HEAD"]), storyHead);
  assert.equal(g(["rev-parse", "story/7-x"], origin), storyHead);
  assert.doesNotMatch(g(["ls-tree", "-r", "--name-only", "story/7-x"], origin), /\.png/);
  // A rerun replaces the branch (force-push) rather than stacking commits.
  writeFileSync(join(work, "screenshots", "home-1280.png"), "png");
  const again = pushShots({ n: 7, afterDir: join(work, "screenshots"), beforeDir: null, cwd: work });
  assert.equal(g(["rev-list", "--count", again], origin), "1");
  assert.match(g(["ls-tree", "-r", "--name-only", again], origin), /after\/home-1280\.png/);
});

test("upsertComment: one comment, edited in place on reruns", () => {
  const calls = [];
  let existing = [];
  const gh = (args) => {
    calls.push(args.join(" "));
    if (args[1].endsWith("/comments") && args.length === 3) return JSON.stringify(existing);
    return "";
  };
  assert.equal(upsertComment({ pr: 9, body: `${MARKER}\nfirst`, gh }), "created");
  assert.ok(calls.some((c) => c.startsWith("api -X POST repos/{owner}/{repo}/issues/9/comments")));
  existing = [{ id: 55, body: "unrelated" }, { id: 77, body: `${MARKER}\nfirst` }];
  assert.equal(upsertComment({ pr: 9, body: `${MARKER}\nsecond`, gh }), "edited");
  assert.ok(calls.some((c) => c.startsWith("api -X PATCH repos/{owner}/{repo}/issues/comments/77")));
});

test("workflow: base build before Claude, baseline and post after the last slice, cleanup on close", () => {
  const yml = readFileSync(new URL("../.github/workflows/factory.yml", import.meta.url), "utf8");
  const at = (name) => yml.indexOf(`- name: ${name}`);
  assert.ok(at("Build the base branch into .base-dist") > 0 && at("Build the base branch into .base-dist") < at("Claude works the phase"), "base build before Claude");
  // The build command and its output folder come from the project config (gates.build, buildDir).
  assert.match(yml, /git worktree add --detach \.base-src[\s\S]*?config\.mjs" get gates\.build[\s\S]*?config\.mjs" get buildDir[\s\S]*?mv "\.base-src\/\$out" \.base-dist/);
  assert.ok(at("Baseline screenshots from .base-dist") > at("Check the phase artifacts"));
  assert.match(yml, /SCREENSHOT_DIST: \.base-dist/);
  assert.match(yml, /screenshot-pr\.mjs" publish "\$ISSUE"/);
  assert.match(yml, /steps\.prep\.outputs\.last_slice == 'true'/);
  assert.match(yml, /screenshots-cleanup:[\s\S]*gh api -X DELETE "repos\/\$GH_REPO\/git\/refs\/heads\/screenshots\/issue-\$n"/);
  const prompt = readFileSync(new URL("../phases/implement.md", import.meta.url), "utf8");
  assert.match(prompt, /\.base-dist\//);
});

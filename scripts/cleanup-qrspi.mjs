#!/usr/bin/env node
// QRSPI docs cleanup (S-50, #99): one of the watchdog's repairs. Once a story is closed and merged
// (`done`), its working notes in docs/qrspi/<n>/ have served their purpose: ci and the autopilot merge
// guard read them only while the PR is open. This opens at most one PR into the default branch,
// `chore: remove merged QRSPI docs`, deleting those folders. History keeps every file.
//   node "$FACTORY_DIR"/scripts/cleanup-qrspi.mjs [--dry-run]   (reconcile runs it on scheduled passes)
import { readdirSync, statSync } from "node:fs";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import { BASE_BRANCH, gh, ghJson, labelNames } from "./lib.mjs";

export const CLEANUP_TITLE = "chore: remove merged QRSPI docs";
export const CLEANUP_PREFIX = "chore/qrspi-cleanup";

/** Story numbers whose folders may go: closed and labeled `done`. Anything else stays. */
export function removable(dirs, stateOf) {
  return dirs
    .filter((n) => {
      const s = stateOf(n);
      return s && s.state === "CLOSED" && s.labels.includes("done") && !s.labels.includes("in-progress");
    })
    .sort((a, b) => a - b);
}

/** The numbered folders in docs/qrspi/ of a checkout. */
export function qrspiDirs(root = ".") {
  const base = join(root, "docs/qrspi");
  try {
    return readdirSync(base)
      .filter((d) => /^\d+$/.test(d) && statSync(join(base, d)).isDirectory())
      .map(Number);
  } catch {
    return [];
  }
}

/** Every file under the folders to remove (repo-relative paths). */
export function filesUnder(root, numbers) {
  const out = [];
  const walk = (rel) => {
    for (const name of readdirSync(join(root, rel))) {
      const p = `${rel}/${name}`;
      if (statSync(join(root, p)).isDirectory()) walk(p);
      else out.push(p);
    }
  };
  for (const n of numbers) walk(`docs/qrspi/${n}`);
  return out.sort();
}

/**
 * Open the cleanup PR through the REST API: a tree that deletes `files` on top of the default branch,
 * a commit, a `chore/qrspi-cleanup-<date>` branch and a PR. Skips when a cleanup PR is already open.
 * `api(args)` runs `gh api` and returns parsed JSON. Returns "open-already" | "nothing" | the PR URL.
 */
export function openCleanupPr({ numbers, files, api, base = BASE_BRANCH, today = new Date().toISOString().slice(0, 10) }) {
  const open = api(["repos/{owner}/{repo}/pulls?state=open&per_page=100"]) || [];
  if (open.some((p) => p.title === CLEANUP_TITLE || String(p.head?.ref || "").startsWith(CLEANUP_PREFIX))) return "open-already";
  if (!numbers.length || !files.length) return "nothing";
  if (files.some((f) => !f.startsWith("docs/qrspi/"))) throw new Error("cleanup may only touch docs/qrspi/");
  const head = api([`repos/{owner}/{repo}/git/ref/heads/${base}`]).object.sha;
  const baseTree = api([`repos/{owner}/{repo}/git/commits/${head}`]).tree.sha;
  const tree = api(["-X", "POST", "repos/{owner}/{repo}/git/trees", "--input", "-"], {
    base_tree: baseTree,
    tree: files.map((path) => ({ path, mode: "100644", type: "blob", sha: null })),
  }).sha;
  const message = `${CLEANUP_TITLE}\n\nRemoves docs/qrspi/ for merged stories: ${numbers.map((n) => `#${n}`).join(", ")}. The files stay in git history.`;
  const commit = api(["-X", "POST", "repos/{owner}/{repo}/git/commits", "--input", "-"], { message, tree, parents: [head] }).sha;
  const branch = `${CLEANUP_PREFIX}-${today}`;
  api(["-X", "POST", "repos/{owner}/{repo}/git/refs", "-f", `ref=refs/heads/${branch}`, "-f", `sha=${commit}`]);
  const body = [
    `Removes the QRSPI working notes of ${numbers.length} merged ${numbers.length === 1 ? "story" : "stories"}: ${numbers.map((n) => `#${n}`).join(", ")}.`,
    "",
    "Only `docs/qrspi/` changes. Everything stays in git history (`git log -- docs/qrspi/<n>/`). Opened by the watchdog (S-50); review and merge it when you like.",
  ].join("\n");
  const pr = api(["-X", "POST", "repos/{owner}/{repo}/pulls", "-f", `title=${CLEANUP_TITLE}`, "-f", `head=${branch}`, "-f", `base=${base}`, "-f", `body=${body}`]);
  return pr.html_url;
}

/** The repair as reconcile runs it, against a checkout of the default branch. */
export function cleanupRepair({ root = ".", dryRun = false } = {}) {
  const cache = new Map();
  const stateOf = (n) => {
    if (!cache.has(n)) {
      try {
        const i = ghJson(["issue", "view", String(n), "--json", "state,labels"]);
        cache.set(n, { state: i.state, labels: labelNames(i) });
      } catch {
        cache.set(n, null);
      }
    }
    return cache.get(n);
  };
  const numbers = removable(qrspiDirs(root), stateOf);
  const files = filesUnder(root, numbers);
  if (dryRun) return { numbers, files: files.length };
  const api = (args, input) => {
    const out = gh(["api", ...args], input ? { input: JSON.stringify(input) } : {});
    return out ? JSON.parse(out) : null;
  };
  return { numbers, result: openCleanupPr({ numbers, files, api }) };
}

if (import.meta.url === pathToFileURL(process.argv[1]).href) {
  console.log(JSON.stringify(cleanupRepair({ dryRun: process.argv.includes("--dry-run") })));
}

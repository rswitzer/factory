#!/usr/bin/env node
// /factory-init (S-57): set up the factory in a project. Idempotent: it writes only files that don't
// exist yet, so a second run changes nothing. Labels come out as `gh label create … --force`
// commands (run by the /factory-init command; printed only with --dry-run).
//   node scripts/factory-init.mjs --dir <project> [--dry-run] [--bot <login>] [--sha <40 hex>] [--version vX.Y.Z]
import { execFileSync } from "node:child_process";
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import process from "node:process";
import { pathToFileURL } from "node:url";
import { DEFAULTS } from "./config.mjs";
import { LABELS } from "./lib.mjs";

const ROOT = new URL("..", import.meta.url).pathname;
const FACTORY_REPO = "rswitzer/factory";

const caller = ({ name, sha, version, bot, triggers, inputs = "", extraWith = "" }) => `# ${name === "factory" ? "Software factory" : name === "reconcile" ? "Factory watchdog" : name}: runs ${FACTORY_REPO}'s ${name}.yml, pinned to one commit.
# Move the SHA and the version comment together (Dependabot does it after its cooldown).
name: ${name}

on:
${triggers}${inputs}
permissions:
  contents: read
  id-token: write

jobs:
  ${name}:
    uses: ${FACTORY_REPO}/.github/workflows/${name}.yml@${sha} # ${version}
    with:
      app_id: \${{ vars.FACTORY_APP_ID }}
      paused: \${{ vars.FACTORY_PAUSED }}
      bot_login: ${bot}${extraWith}
    secrets: inherit
`;

/** The files /factory-init writes: { path: content }. */
export function plannedFiles({ sha, version, bot }) {
  const t = (f) => readFileSync(join(ROOT, "templates/ISSUE_TEMPLATE", f), "utf8");
  return {
    ".github/ISSUE_TEMPLATE/story.yml": t("story.yml"),
    ".github/ISSUE_TEMPLATE/escaped-defect.yml": t("escaped-defect.yml"),
    ".github/factory.config.json": `${JSON.stringify({ ...DEFAULTS, botLogin: bot }, null, 2)}\n`,
    ".claude/factory/project-context.md": `# Project context

Every factory phase reads this file (from the default branch). Keep it short and factual.

## Stack
<!-- Framework, language and version, package manager, where the code lives. -->

## Rules every change follows
<!-- Design system, accessibility bar, what's forbidden (e.g. client-side JavaScript without a reason). -->

## For every phase
- **Where to look:** <!-- config files, content, components, tests, CI -->
- **Tools and their docs (cite the version in use):** <!-- e.g. Vite (vite.dev) -->
- **Quality gates:** set in \`.github/factory.config.json\` (\`gates\`).

## Adding dependencies
Every new dependency is a design decision: name it, say why, pin an exact version at least 7 days old.
`,
    ".github/workflows/factory.yml": caller({
      name: "factory",
      sha,
      version,
      bot,
      triggers: `  issues:
    types: [labeled]
  issue_comment:
    types: [created]
  pull_request:
    types: [closed]
  workflow_dispatch:
    inputs:
${["issue", "phase", "attempt", "notes", "slice", "model"].map((i) => `      ${i}:\n        required: false\n        default: "${i === "attempt" ? "1" : ""}"`).join("\n")}
`,
      extraWith: "\n      wf_app_id: ${{ vars.FACTORY_WF_APP_ID }}",
    }),
    ".github/workflows/reconcile.yml": caller({
      name: "reconcile",
      sha,
      version,
      bot,
      triggers: `  schedule:
    - cron: "*/15 * * * *"
  workflow_dispatch:
  workflow_run:
    workflows: [factory]
    types: [completed]
`,
    }),
    ".github/dependabot.yml": `# Supply chain: weekly updates after a 7-day cooldown (matches .npmrc's min-release-age).
version: 2
updates:
${["npm", "github-actions"].map((e) => `  - package-ecosystem: ${e}
    directory: /
    schedule:
      interval: weekly
    cooldown:
      default-days: 7
    groups:
      minor-and-patch:
        update-types: [minor, patch]`).join("\n")}
`,
    ".npmrc": "save-exact=true\nmin-release-age=7\n",
  };
}

export const labelCommands = () =>
  Object.entries(LABELS).map(([name, [color, description]]) => `gh label create ${JSON.stringify(name)} --color ${color} --description ${JSON.stringify(description)} --force`);

export const MANUAL_STEPS = [
  "Create a GitHub App for the factory (contents, issues, pull requests and actions: write; no workflows), install it on this repo, and set the repo variable FACTORY_APP_ID and the secret FACTORY_APP_PRIVATE_KEY.",
  "Set the secret CLAUDE_CODE_OAUTH_TOKEN (`claude setup-token`).",
  "Optional, for allow:workflows stories: a second App with workflows: write; set FACTORY_WF_APP_ID and FACTORY_WF_APP_PRIVATE_KEY.",
  "Optional, to be warned before the account runs out of Actions minutes: set minutesIncluded in .github/factory.config.json and the secret FACTORY_BILLING_TOKEN (see the factory README).",
  "Fill in .claude/factory/project-context.md and check the gates in .github/factory.config.json.",
  "Settings: require the `ci` status check on the default branch (no bypass); turn on Dependabot alerts and security updates; Actions → \"Require actions to be pinned to a full-length commit SHA\".",
  "Run the factory's checks in your ci from the pinned factory: check-protected-paths, check-workflow-changes, check-pins and check-lockfile-age (see the factory README).",
];

/** Write what's missing. Returns { created, skipped, labels, manual }. */
export function init({ dir, sha, version, bot }) {
  const created = [];
  const skipped = [];
  for (const [path, content] of Object.entries(plannedFiles({ sha, version, bot }))) {
    const p = join(dir, path);
    if (existsSync(p)) {
      skipped.push(path);
      continue;
    }
    mkdirSync(dirname(p), { recursive: true });
    writeFileSync(p, content);
    created.push(path);
  }
  return { created, skipped, labels: labelCommands(), manual: MANUAL_STEPS };
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const args = process.argv.slice(2);
  const opt = (k, d = "") => (args.includes(k) ? args[args.indexOf(k) + 1] : d);
  const dir = opt("--dir", process.cwd());
  const sha = opt("--sha") || execFileSync("git", ["-C", ROOT, "rev-parse", "HEAD"], { encoding: "utf8" }).trim();
  const version = opt("--version") || `v${JSON.parse(readFileSync(join(ROOT, ".claude-plugin/plugin.json"), "utf8")).version}`;
  const bot = opt("--bot", "my-factory[bot]");
  if (!/^[0-9a-f]{40}$/.test(sha)) throw new Error(`--sha must be a 40-character commit SHA, got ${sha}`);
  const dry = args.includes("--dry-run");
  const r = dry ? { created: [], skipped: [], labels: labelCommands(), manual: MANUAL_STEPS, plan: Object.keys(plannedFiles({ sha, version, bot })).filter((p) => !existsSync(join(dir, p))) } : init({ dir, sha, version, bot });
  if (dry) console.log(`Would create:\n${r.plan.map((p) => `  ${p}`).join("\n") || "  (nothing: every file exists)"}`);
  else console.log(`Created:\n${r.created.map((p) => `  ${p}`).join("\n") || "  (nothing: every file already exists)"}${r.skipped.length ? `\nLeft as they are:\n${r.skipped.map((p) => `  ${p}`).join("\n")}` : ""}`);
  console.log(`\nLabels:\n${r.labels.join("\n")}`);
  console.log(`\nManual steps:\n${r.manual.map((s, i) => `${i + 1}. ${s}`).join("\n")}`);
}

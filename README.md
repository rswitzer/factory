# factory

A software factory: Claude Code works a project's user stories in GitHub Actions, one QRSPI phase per run (Questions, Research, Design, Structure, Plan, Implement, then a Review run before the owner sees the PR), with the owner as the reviewer at the gates. Extracted from [rswitzer.github.io](https://github.com/rswitzer/rswitzer.github.io), its first project (issue #100 there).

## What's here
- `.github/workflows/factory.yml`, `reconcile.yml`, `canary.yml`: reusable workflows (`on: workflow_call`).
- `scripts/`: the router, picker, phase runner and checks (`npm test` runs `node --test "scripts/**/*.test.mjs" "hooks/*.test.mjs"`; `npm run lint` runs ESLint); `scripts/models.json` picks each phase's model.
- `phases/`: the seven phase prompts (the six QRSPI phases and Review).
- `evals/lint/`: the labeled criteria the story linter's model is tested against.
- `hooks/`: the factory's Claude Code hooks (`hooks.json`): the PreToolUse guard, format and lint plus project rules after edits, and the Stop check. Every factory run loads them.
- `commands/` and `.claude-plugin/`: the Claude Code plugin (`/factory-init` and the hooks).
- `templates/`: files a project copies (the issue templates).
- `CLAUDE.md`: the standards for working on the factory itself (code, tests, workflows, docs, releases).
- `egress-allowlist.json`: the hosts block mode will allow (`docs/hooks.md`).
- `docs/`: how the factory works (`factory.md`), the runbook, the security notes and the egress notes (`hooks.md`). They use the first project as the example.

## Using it in a project
**Quick start:** install this repo as a Claude Code plugin (`.claude-plugin/plugin.json`: the hooks and `/factory-init`), then run `/factory-init` in the project. It writes the issue templates, `.github/factory.config.json`, a `project-context.md` stub, the pinned `factory.yml` and `reconcile.yml` callers, `dependabot.yml` and `.npmrc` (only files that don't exist yet, so a second run changes nothing), creates the labels, and lists the manual steps below. `--dry-run` shows what it would do.

1. Install the factory GitHub App on the project repo. Set the repo variable `FACTORY_APP_ID` and the secrets `FACTORY_APP_PRIVATE_KEY` and `CLAUDE_CODE_OAUTH_TOKEN`.
2. Add a caller, pinned to a commit with its version in a comment:

   ```yaml
   # .github/workflows/factory.yml
   name: factory
   on:
     issues: { types: [labeled] }
     issue_comment: { types: [created] }
     pull_request: { types: [closed] }
     workflow_dispatch:
       inputs: { issue: {}, phase: {}, attempt: { default: "1" }, notes: {}, slice: {}, model: {} }
   permissions:
     contents: read
     id-token: write
   jobs:
     factory:
       uses: rswitzer/factory/.github/workflows/factory.yml@<40-character SHA> # v0.4.0
       with:
         app_id: ${{ vars.FACTORY_APP_ID }}
         paused: ${{ vars.FACTORY_PAUSED }}
         bot_login: my-factory[bot]
         wf_app_id: ${{ vars.FACTORY_WF_APP_ID }} # optional: the second App for allow:workflows stories
       secrets: inherit
   ```

   `id-token: write` lets each job read its own commit from the OIDC token and check out the factory at exactly the pinned version. `reconcile.yml` and `canary.yml` are called the same way from the project's own schedules.
3. Add `.github/factory.config.json` (every key is optional):

   | Key | Default | Meaning |
   |---|---|---|
   | `baseBranch` | `main` | Where stories land |
   | `gates` | `npm run <check\|lint\|build\|test> --if-present` | The four gate commands; the full gate runs them in order |
   | `buildDir` | `dist` | The build output (the base build for before/after screenshots) |
   | `pagesGlob` | `src/**` | Changed files that mean "this story changes pages" |
   | `screenshots` | none | `{ "config": "…", "lib": "…" }`: modules exporting `routes`, `widths` and `screenshotFileName` |
   | `fileExtensions` | none | Extra file extensions Research may cite and the after-edit hook formats and lints, e.g. `["vue"]` |
   | `canary` | `{ "dir": ".github/factory/canary", "allowedHosts": [] }` | Canary fixtures, and extra doc hosts a phase may fetch |
   | `projectChecks` | none | `{ pattern, command }` checks the after-edit hook runs on an edited file that matches `pattern` (the command gets `FILE`) |
   | `botLogin` | none | The App's bot login (`/factory-init` records it; the workflows take it from the caller's `bot_login`) |
   | `limits` | `{ "claudeMinutes": 45, "checkMinutes": 20, "jobMinutes": 75, "maxTurns": 120 }` | Limits for a phase run: minutes for the Claude step, the checks after it, and the whole job (at least `claudeMinutes` + 25), and `maxTurns`, Claude's turn limit (20 to 500; the Stop hook's send-backs and denied tool calls count as turns) |
   | `stopCheckpoint` | none | A lighter checkpoint for the Stop hook inside Claude's budget, e.g. one that leaves out a slow UI suite; the check after Claude still runs the slice's own checkpoint. To keep the suite out of the slices altogether, use `prOnlyChecks` |
   | `prOnlyChecks` | none | Commands that run only in `ci` on the PR, e.g. `["npm run test:ui"]` for a slow UI suite. A slice checkpoint or a plan `Verify:` may not run one whole (a targeted run with arguments is fine); `ci` runs it once after Review, and a failure goes back to Implement. The project's `ci` must run it, from a workflow file named `ci.yml`: that is the run the factory waits for after Review. With no `ci.yml`, a guided story goes straight to the reviewer and an autopilot story doesn't merge |
   | `reviewRounds` | `3` | How many times Review may send a story back to Implement (1 to 10). It stops earlier on a serious or needs-owner finding, or when a round doesn't reduce the blocking problems. `1` is the old one-fix-round rule |
   | `testPorts` | none | Ports the project's test servers use, freed after the Claude step so a leftover server can't fail the checks |
   | `minutesIncluded` | `0` | The Actions minutes the account's plan includes each month (look it up under Settings → Billing and licensing). `0` turns the minutes check off |
   | `minutesWarnPercent` | `80` | From 1 to 100. When the account has used this percent of `minutesIncluded`, the factory writes to an "Actions minutes" issue and picks no new story; stories in progress carry on. Needs the `FACTORY_BILLING_TOKEN` secret (below) |
   | `minutesPauseSwitch` | `false` | `true` also sets `FACTORY_PAUSED` at the warning level (from a route run, never from the canary), which stops every factory job until you delete the variable. The token then also needs "Variables": write |

   An invalid file stops the run with every problem listed.
   **Optional: the minutes check.** To be warned before the account runs out of Actions minutes, set `minutesIncluded` and add the secret `FACTORY_BILLING_TOKEN`: a fine-grained personal access token with the account permission "Plan": read (for an organization, the organization permission "Administration": read). A caller with `secrets: inherit` passes it on; a caller that lists its secrets adds `FACTORY_BILLING_TOKEN: ${{ secrets.FACTORY_BILLING_TOKEN }}` to the `factory.yml` and `canary.yml` jobs. Without the secret nothing changes. `docs/factory.md` ("The minutes check") says what it does and `docs/security.md` what the token can reach.
4. Add `.claude/factory/project-context.md`: the stack, the design rules, the paths and the doc sites that every phase prompt should know. The factory reads it, and the config, from the project's default branch, so a story can't change its own rules.
5. Copy the issue templates to `.github/ISSUE_TEMPLATE/`. The hooks (the guard, format and lint, project rules, the Stop check) come with every factory run from `hooks/hooks.json`; a project needs no hook settings of its own. Projects upgrading from v0.1.0 remove the Stop hook from their `.claude/settings.json`, or it runs twice.

## Node versions
The factory runs on one Node version, the one in its `.nvmrc` (Node 24). Its `ci` tests on that version, and `package.json` `engines`, `.nvmrc` and every workflow's `node-version` must agree (`scripts/node-version.test.mjs`).
- **The factory's own code always runs on it.** Every job sets up that Node before its first step that runs `node`, and records it as `FACTORY_NODE`. Every factory script and hook (the guard, format and lint, the Stop check) runs on `FACTORY_NODE`, not on the runner image's default Node or the project's.
- **A project's `.nvmrc` sets the Node for the project's own work.** If the project has one, the phase job puts that version on `PATH` for `npm ci`, the base build, the gates, the tests and the screenshots, including the commands the hooks start. With no `.nvmrc`, the project's work runs on the factory's Node.

## Supply chain
The factory holds itself to this, and projects get the checks:
- **Exact versions and a cooldown.** `.npmrc` has `save-exact=true` and `min-release-age=7`. `scripts/check-lockfile-age.mjs` fails when a dependency isn't an exact version, a locked package doesn't come from the npm registry, or a version is under 7 days old. The only bypass is a Dependabot PR the owner labeled `allow-fresh` (pass `PR_AUTHOR` and `PR_LABELS`).
- **Pinned actions.** `scripts/check-pins.mjs` fails on any `uses:` that isn't a full commit SHA with a `# vX.Y.Z` comment, or a Docker image without an `@sha256` digest. Tools fetched in a step are checked against their published SHA-256 (see actionlint in `ci.yml`).
- **No runtime dependencies.** The scripts and hooks import only Node's built-ins, because they run from a bare checkout in a project's job. The linter is the only package, a dev dependency (`scripts/supply-chain.test.mjs`).
- **Dependabot** (`.github/dependabot.yml`): npm and GitHub Actions, weekly, `cooldown.default-days: 7`, minor and patch grouped. In a project, it also moves the factory pin forward.
- Projects run both checks from the pinned factory in their `ci`, the same way as the protected-paths check. Turn on Settings → Actions → "Require actions to be pinned to a full-length commit SHA".

## Versions
Semver tags. Projects pin the commit SHA of a tag and move it forward on purpose.

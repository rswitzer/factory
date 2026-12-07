# Working on the factory

This repo is the factory itself: reusable workflows, the scripts and hooks they run, and the phase prompts. Projects pin a commit of it and run it in their own GitHub Actions jobs. `README.md` says what's here; `docs/factory.md` says how it works.

## Before you finish
Run both, and fix what they report. `ci` runs the same two and fails the PR otherwise.

```sh
npm test       # node --test, about 10 seconds, no network
npm run lint   # ESLint on scripts/ and hooks/ (needs `npm ci` once)
```

A change is not done until the tests and the linter pass and the docs match it.

## Standards
`ci` enforces the rules marked (checked). The rest are conventions: follow them and keep them true.

### Code
- **Node built-ins only (checked).** Scripts and hooks run from a bare checkout inside a project's job, where nothing installs packages. Import only `node:` modules and this repo's own files. `package.json` has no `dependencies`; dev tools go in `devDependencies`.
- **ES modules in `.mjs` files**, on the Node version in `.nvmrc`. `package.json` `engines`, `.nvmrc` and every workflow's `node-version` agree (checked).
- **Keep decisions separate from side effects.** Put the logic in an exported function that takes its inputs (and stand-ins for `gh`, `git` and the model) as arguments. The command-line part at the bottom of the file does the real calls. That is what makes the logic testable.
- **Say why, not what, in comments**, and name the story or issue a rule came from (`S-53`, `#29`) the way the existing code does.
- **Lint clean (checked).** Don't turn a rule off for a file. If one line needs an exception, disable that rule on that line with the reason.

### Tests
- **A test sits beside the file it tests:** `scripts/foo.mjs` has `scripts/foo.test.mjs`. A test of the whole repo (workflows, docs, versions agreeing) is named for the rule it guards, e.g. `node-version.test.mjs`.
- **Every behaviour change comes with a test.** For a bug fix, write the test that fails first.
- **No network, no GitHub, no model calls in tests.** Pass stand-in functions. Sample files go in `scripts/fixtures/<area>/`.
- **Never weaken a test to make it pass.** Don't skip, delete or loosen one without saying so and why.
- Model behaviour is tested by the lint evals (`evals/lint/`, `scripts/eval-lint.mjs`), not by unit tests. Add a labeled case there when the linter gets one wrong.

### Workflows and supply chain
- **Every `uses:` is a full commit SHA with a `# vX.Y.Z` comment (checked).** Tools fetched in a step are checked against a SHA-256.
- **Exact dependency versions, at least 7 days old, from the npm registry (checked).** Never override the cooldown.
- **Every job starts with Harden-Runner.** In the reusable workflows it then sets up the factory's Node and checks the pause switch before doing anything else. Factory scripts run with `"$FACTORY_NODE"`.
- **No secrets in code, logs, fixtures or docs.** Workflows keep `permissions` as narrow as the job needs.

### Docs
- **Update the docs in the same change as the code.** `README.md` for setup and config keys, `docs/factory.md` for behaviour, `docs/runbook.md` for what the owner does when something breaks, `docs/security.md` for who can steer the factory and what each phase can reach.
- **Paths in docs are this repo's** (`scripts/…`, `hooks/…`, `phases/…`). Say so when something belongs to a project and not the factory.
- **Plain, short sentences.** Say what happens and what the reader does next.
- Every phase prompt in `phases/` keeps the untrusted-input rule at the top (checked).

### Changes and releases
- **Commit messages:** `feat:`, `fix:`, `docs:` or `chore:`, then what changed in plain words, with the issue number when there is one (`fix: phase time limits fit the work (#29)`).
- **Work on a branch and open a PR.** `main` is what projects pin, so it always passes `ci`.
- **Releases are semver tags.** A release bumps `version` in `.claude-plugin/plugin.json` in its own `chore: plugin version X.Y.Z` commit. A change that makes projects edit their caller or config is a breaking change: say so in the commit and the README.
- **Stay in scope.** Don't reorganize files, rename things or reformat code a change doesn't need.

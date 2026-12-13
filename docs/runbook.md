# Factory runbook

What to do when the factory or the site needs you. Commands use the `gh` CLI in a clone of the project (the first project, `rswitzer/rswitzer.github.io`, is the example). More on how the factory works: `docs/factory.md`. The site sections (rolling back, `deploy.yml`, `docs/deploy.md`) are the first project's own; the factory has no deploy.

## Pause and resume the factory
Stop the factory from starting anything new:

```sh
gh variable set FACTORY_PAUSED --body true
```

Every factory and reconcile job checks the switch first and does nothing while it's set. Each run's summary says it's paused. The picker starts no story, and the watchdog changes no labels, comments or assignees. The site deploy is not paused, so you can still deploy and roll back.

A run that's already going is **not** cancelled. To stop it too:

```sh
gh run list --workflow factory.yml --status in_progress
gh run cancel <run-id>
```

Resume by deleting the variable:

```sh
gh variable delete FACTORY_PAUSED
```

Then nudge the queue: Actions → factory → Run workflow (inputs blank), or `gh workflow run factory.yml`.

## Roll back the site
Redeploy the last good commit (the newest Deploy site run whose `smoke` job passed shows it):

```sh
gh workflow run deploy.yml -f ref=<sha>
```

`main` doesn't change, so fix it next (see "Revert a bad merge"), or the next push to `main` redeploys the bad version. Details: `docs/deploy.md`.

## Recover a stuck story
A story's state is its labels: `in-progress` is the lock, one `phase:*` label says where it is, and `blocked`, `needs-clarification`, `awaiting-approval` or `in-review` say who it's waiting for.
- **`blocked` after 3 failed attempts, by the watchdog, or by Review:** read the linked run and the `Action needed:` comment, fix the cause, then comment `/revise <notes>` on the issue. That reruns the current phase and removes `blocked`.
- **`blocked` by Review (#26):** the comment names the stop rule. `serious`: fix it on the branch, then `/revise`. `needs-owner`: the findings listed first need your decision; decide (or fix the story's ACs) and comment `/revise <your decision>`. `max rounds`: Implement kept missing something; say what in `/revise <notes>`, or fix it yourself. `no progress`: the fixes are circling one problem; read the findings for it and give Implement the approach in `/revise <notes>`. Every `/revise` starts a new budget of `reviewRounds` fix rounds.
- **`in-progress` but nothing is running:** if the run that should have started the phase was cancelled before it did anything (Actions shows it cancelled with no job run), the watchdog starts the phase again after 10 quiet minutes, once, with the same notes and slice, and comments on the story. Otherwise the watchdog labels it `blocked` after 45 minutes. To act sooner, comment `/revise continue` to rerun the phase, or rerun one phase by hand:

```sh
gh workflow run factory.yml -f issue=<n> -f phase=<questions|research|design|structure|plan|implement|review> -f attempt=1
```

- **`ci` failed on a story's PR:** the first failure goes back to Implement by itself. After the second the story is `blocked` and the PR is yours: fix it on the branch (each push runs `ci`), then merge it.
- **`in-progress` and `in-review` but nothing is running:** the job that waits for `ci` died. Start it again: `gh workflow run factory.yml -f issue=<n> -f phase=ci`. The watchdog's `Action needed:` comment says the same, and the rerun takes `blocked` off. `/revise` does nothing here: the story has no phase label.
- **Release the lock entirely** (give up on the story for now): remove `in-progress`, `blocked` and the `phase:*` label, then `gh workflow run factory.yml` to let the next story start.

## A phase ran out of time
A phase run has three time limits and a turn limit, set in the project's `.github/factory.config.json` under `limits` (#29, #34):

| Limit | Default | What the story comment says when it's hit |
|---|---|---|
| `claudeMinutes`: the Claude step | 45 | "the Claude step hit its N-minute limit before it finished" |
| `checkMinutes`: the artifact checks after Claude | 20 | "the artifact checks didn't finish: they hit their N-minute limit or were cancelled" |
| `jobMinutes`: the whole job (at least `claudeMinutes` + 25) | 75 | nothing: the job is cancelled, "Advance the story" doesn't run, and the watchdog marks the story `blocked` |
| `maxTurns`: Claude's turns (20 to 500) | 120 | "the Claude step went over its N-turn limit (Claude itself reported success)" when Claude finished but used too many turns |

The Stop hook stops sending work back 5 minutes before `claudeMinutes`, so the agent's work is pushed before the step is killed. Each failure is retried like any other, up to 3 attempts.

- **Slow UI tests use up Claude's time.** Set `stopCheckpoint` to the checkpoint without the UI suite. The hook runs that; the check after Claude still runs the full checkpoint.
- **The checks after Claude take 15 minutes on every slice.** The slice checkpoints run the whole UI suite. List its command in `prOnlyChecks` (`["npm run test:ui"]`). New stories then run only targeted specs in their slices, and the whole suite runs once, in `ci` on the PR. Stories already past Plan keep their old checkpoints.
- **"went over its N-turn limit".** The Stop hook's send-backs and denied tool calls count as turns, so a slice sent back once or twice can go over while on track. The story's log comment shows the turns of each run, with denied calls beside them. If the comment also says "Claude was denied N tool calls; check `allowedTools`", the agent is wasting turns on tools it can't use: fix that first. Otherwise raise `maxTurns`.
- **"port … is already used" in the checks.** A session killed at its limit left a test server running. List the port in `testPorts` and the workflow frees it before the checks.
- **Code is green but the story is `blocked`.** Run `ci` on the story branch by hand (`gh workflow run ci.yml --ref story/<n>-…`). If it passes, the failures were the limits: rerun the phase with notes saying the work is done, e.g. `gh workflow run factory.yml -f issue=<n> -f phase=implement -f slice=<k> -f attempt=1 -f notes="…"`.

## Rotate CLAUDE_CODE_OAUTH_TOKEN and the App key
**Subscription token** (the watchdog says "subscription token expired"):

```sh
claude setup-token
gh secret set CLAUDE_CODE_OAUTH_TOKEN
```

Paste the new token when asked, then comment `/revise continue` on the blocked story.

**GitHub App key** (the "Mint the factory App token" step fails): in GitHub → Settings → Developer settings → GitHub Apps → rswitzer-factory → Private keys, generate a new key and delete the old one, then:

```sh
gh secret set FACTORY_APP_PRIVATE_KEY < rswitzer-factory.private-key.pem
gh variable list   # FACTORY_APP_ID must still be the App's ID
```

## Revert a bad merge
Find the merge commit on `main` and revert it with a PR, so `ci` checks the revert:

```sh
git switch main && git pull
git switch -c revert-<sha>
git revert -m 1 <merge-sha>
git push -u origin revert-<sha>
gh pr create --base main --title "Revert <what>" --body "Reverts <merge-sha>"
```

Merging the revert deploys it. If the site is broken right now, roll back first (above), then revert.

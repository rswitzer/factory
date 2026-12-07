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
- **`in-progress` but nothing is running:** if the run that should have started the phase was cancelled before it did anything (Actions shows it cancelled with no job run), the watchdog starts the phase again after 10 quiet minutes, once, with the same notes and slice, and comments on the story. Otherwise the watchdog labels it `blocked` after 45 minutes. To act sooner, comment `/revise continue` to rerun the phase, or rerun one phase by hand:

```sh
gh workflow run factory.yml -f issue=<n> -f phase=<questions|research|design|structure|plan|implement|review> -f attempt=1
```

- **Review stopped the story:** see "Review stopped a story" below.
- **`ci` failed on a story's PR:** the first failure goes back to Implement by itself. After the second the story is `blocked` and the PR is yours: fix it on the branch (each push runs `ci`), then merge it.
- **`in-progress` and `in-review` but nothing is running:** the job that waits for `ci` died. Start it again: `gh workflow run factory.yml -f issue=<n> -f phase=ci`. The watchdog's `Action needed:` comment says the same, and the rerun takes `blocked` off. `/revise` does nothing here: the story has no phase label.
- **Release the lock entirely** (give up on the story for now): remove `in-progress`, `blocked` and the `phase:*` label, then `gh workflow run factory.yml` to let the next story start.

## Review stopped a story
After Implement, Review sends a story back to Implement while each fix round lowers the number of blocking problems, up to `reviewRounds` times (the project's `.github/factory.config.json`, default 3). When it stops instead, the story is `blocked`, assigned to you, and keeps `phase:review`. The `Action needed:` comment starts with **Review stopped this story:** and one of four rules, then lists the findings, with the ones that need your decision first.

| The comment says | What happened | What you do |
|---|---|---|
| `serious` | A finding can't wait for another Implement run: a security problem, data loss, or a test or check weakened to hide a failure. | Look at it yourself and fix it on the branch. Then `/revise <notes>`. |
| `needs-owner` | A finding needs your decision: a criterion contradicts another or the approved design, or the fix needs a change outside the story's scope or a product decision. | Decide. Edit the acceptance criteria in the issue, or make the change on the branch. Then `/revise <your decision>`. |
| `no progress` | The last fix round didn't lower the number of blocking problems. The comment gives both counts. | Read the findings: Implement can't fix them as the story is written. Fix them on the branch or change the story. Then `/revise <notes>`. |
| `max rounds` | Every fix round is used and problems remain, though each round with a known count fixed some. The comment gives the counts round by round. | `/revise continue` gives it a new set of rounds. If stories often end here, raise `reviewRounds`. |

`/revise` runs Review again with your notes and a new budget of fix rounds. Or close the story. The findings are in `docs/qrspi/<n>/review.md` on the story branch, and the earlier rounds' findings are in the earlier "Review found blocking problems" comments.

## A phase ran out of time
A phase run has three time limits, set in the project's `.github/factory.config.json` under `limits` (#29):

| Limit | Default | What the story comment says when it's hit |
|---|---|---|
| `claudeMinutes`: the Claude step | 45 | "the Claude step hit its N-minute limit before it finished" |
| `checkMinutes`: the artifact checks after Claude | 20 | "the artifact checks didn't finish: they hit their N-minute limit or were cancelled" |
| `jobMinutes`: the whole job (at least `claudeMinutes` + 25) | 75 | nothing: the job is cancelled, "Advance the story" doesn't run, and the watchdog marks the story `blocked` |

The Stop hook stops sending work back 5 minutes before `claudeMinutes`, so the agent's work is pushed before the step is killed. Each failure is retried like any other, up to 3 attempts.

The Claude step also has a turn limit, `limits.maxTurns` (default 120, from 20 to 500) (#34). When a run goes over it, the story comment says "the Claude step went over its N-turn limit". "(Claude itself reported success)" after it means Claude finished its work and the action failed the step only for the turn count. The Stop hook's send-backs and denied tool calls count as turns, so a slice that is on track can go over.

- **The step went over its turn limit.** Check the branch: the work is often pushed, and the retry picks it up. If it keeps happening, raise `limits.maxTurns`.
- **"Claude was denied N tool calls; check `allowedTools`".** The comment adds this line when a run had 10 or more denied tool calls. Each one costs a turn. The run's Claude step shows only the count, not which commands were denied. The allowed tools for each phase are in the factory's `scripts/phase.mjs`; compare them with the commands the project's checks and the slice's checkpoint run, and if one is missing, open a factory issue.

- **Slow UI tests use up Claude's time.** Set `stopCheckpoint` to the checkpoint without the UI suite. The hook runs that; the check after Claude still runs the full checkpoint.
- **The checks after Claude take 15 minutes on every slice.** The slice checkpoints run the whole UI suite. List its command in `prOnlyChecks` (`["npm run test:ui"]`). New stories then run only targeted specs in their slices, and the whole suite runs once, in `ci` on the PR. Stories already past Plan keep their old checkpoints.
- **"port … is already used" in the checks.** A session killed at its limit left a test server running. List the port in `testPorts` and the workflow frees it before the checks.
- **Code is green but the story is `blocked`.** Run `ci` on the story branch by hand (`gh workflow run ci.yml --ref story/<n>-…`). If it passes, the failures were the limits: rerun the phase with notes saying the work is done, e.g. `gh workflow run factory.yml -f issue=<n> -f phase=implement -f slice=<k> -f attempt=1 -f notes="…"`.

## Jobs aren't starting
Every job fails within seconds and runs no step. This goes for the factory, the watchdog and `ci`. The run page shows this annotation (#30):

> The job was not started because recent account payments have failed or your spending limit needs to be increased.

The account has used its included Actions minutes and its budget for more is zero or spent, or a payment failed. A private repo's runs use the minutes; a public repo's don't. No job runs, so the factory can't report it: a story sits `in-progress` with no run going, and the watchdog can't run either.

1. **Confirm it.** `gh run list --limit 5`, then open a failed run in Actions and read the annotation.
2. **Fix the billing.** In GitHub, click your picture → Settings → Billing and licensing. The overview shows the Actions minutes used this month. Raise the spending limit for Actions under "Budgets and alerts", and fix a failed payment under "Payment information". For an organization, use the organization's Settings → Billing and licensing. GitHub has moved these pages before; look for the Actions budget. The included minutes start again each month.
3. **Check that jobs start again:** `gh workflow run reconcile.yml`, then `gh run list --limit 3`.
4. **Resume the story.** The watchdog starts a phase again only when its run was cancelled. A run that was refused for billing failed, so nothing starts it again, and after 45 minutes the watchdog labels the story `blocked`. The story's "Last phase start" comment says which phase, slice and attempt was started last and never ran. Start that one again by hand:

```sh
gh workflow run factory.yml -f issue=<n> -f phase=<phase> -f slice=<k> -f attempt=<next attempt>
```

`<next attempt>` is the attempt in the "Last phase start" comment: one more than the last attempt in the story's log comment when it was a retry that never started. Leave `-f slice` out for every phase but Implement. The run takes `blocked` off. If the notes of the lost run matter, add `-f notes="…"`, or comment `/revise <notes>` instead, which reruns the phase from attempt 1.

**The warning before it happens.** The factory can warn you first. See "The minutes check" in `docs/factory.md`: it needs `minutesIncluded` in the project's `.github/factory.config.json` and the `FACTORY_BILLING_TOKEN` secret. At the warning level it writes to an issue named "Actions minutes" and stops picking new stories; stories in progress carry on. It picks again at the first factory run after usage is back under the level or after you raise `minutesWarnPercent`. If stories sit `ready` and nothing starts a run, run the factory workflow by hand with no inputs. If you set `minutesPauseSwitch`, it also set `FACTORY_PAUSED`: resume as in "Pause and resume the factory".

- **The warning never comes.** Open a route run's "Check Actions minutes" step. It prints one line: what it read, or why it couldn't (`minutesIncluded` not set, no `FACTORY_BILLING_TOKEN`, or GitHub's refusal, which means the token lacks a permission listed in `docs/security.md`).
- **The warning is wrong and the factory picks nothing.** Set `minutesIncluded` to `0` in the config on the default branch. That turns the check off.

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

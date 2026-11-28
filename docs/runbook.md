# Factory runbook

What to do when the factory or the site needs you. Commands use the `gh` CLI in a clone of `rswitzer/rswitzer.github.io`. More on how the factory works: `docs/factory.md`. Deploys and the smoke check: `docs/deploy.md`.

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
- **`blocked` after 3 failed attempts, or by the watchdog:** read the linked run and the `Action needed:` comment, fix the cause, then comment `/revise <notes>` on the issue. That reruns the current phase and removes `blocked`.
- **`in-progress` but nothing is running:** the watchdog labels it `blocked` after 45 minutes. To act sooner, comment `/revise continue` to rerun the phase, or rerun one phase by hand:

```sh
gh workflow run factory.yml -f issue=<n> -f phase=<questions|research|design|structure|plan|implement> -f attempt=1
```

- **Release the lock entirely** (give up on the story for now): remove `in-progress`, `blocked` and the `phase:*` label, then `gh workflow run factory.yml` to let the next story start.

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

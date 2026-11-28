---
description: Set up the factory in this project (labels, issue templates, config, caller workflows, supply-chain files). Safe to run twice.
argument-hint: "[--dry-run] [--bot <app>[bot]] [--sha <factory commit>] [--version vX.Y.Z]"
allowed-tools: Bash(node:*), Bash(gh label create:*), Bash(git status:*), Bash(git diff:*)
---

Set up the factory in the current repository.

1. Run `node "${CLAUDE_PLUGIN_ROOT}/scripts/factory-init.mjs" $ARGUMENTS --dir "$(pwd)"`. It writes only files that don't exist yet, so running it again changes nothing. Show its output.
2. Unless `--dry-run` was given, run the `gh label create … --force` commands it printed, one by one.
3. Show `git status` so the user sees the new files. Don't commit: the user reviews and commits them (the caller workflows need a `manual` change anyway).
4. List the manual steps the script printed (the GitHub App, secrets and variables, repo settings), in order.

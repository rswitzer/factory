# Questions: rswitzer/factory#4 (S-53)

`manual` + `autopilot`: built unattended on `feature/batch-2026-11-28` (Rachel, 2026-11-28 11:17 CT).

## Unattended defaults (no reviewer available)
- **How runs load the hooks:** the plugin doesn't exist yet (S-57), so the workflow passes `hooks/hooks.json` to Claude with `--settings`, with `${CLAUDE_PLUGIN_ROOT}` swapped for `$FACTORY_DIR`. The decisions doc names `--settings` as the fallback. The file sits where a plugin keeps it, so S-57 can ship it unchanged.
- **The Stop hook moves into the factory.** `templates/claude-settings.json` is gone. Projects upgrading from v0.1.0 remove the Stop hook from `.claude/settings.json`, or it runs twice. The blog does this when it moves its pin (rswitzer/rswitzer.github.io#101).
- **Phase rules** (phase scope, network, label and comment edits) apply whenever `PHASE` is set, which factory runs always do. The same fixtures then deny in factory runs and ask in the owner's sessions.
- **The `allow:workflows` exception** is S-56's (#7), not here; `.github/` stays protected for every story.
- **Shell write detection** is a pattern check (write verbs or redirects that name a protected path, and redirects outside `docs/qrspi/<n>/` or `/tmp/` in planning phases). `ci`'s protected-paths and scope checks stay the backstop.
- **Hook 12** (cited findings) stays Rachel's call; not built.
- **Harden-Runner:** v2.23.0 (the newest at least 7 days old), first step of every job in the factory's workflows and its `ci`, audit mode.

## Questions for the reviewer
None.

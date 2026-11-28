# Questions: rswitzer/factory#8 (S-57)

`manual` + `autopilot`: built unattended on `feature/batch-2026-11-28` (Rachel, 2026-11-28 11:17 CT).

## Unattended defaults (no reviewer available)
- **Story intake stays out.** It's still tabled (decisions #7), so the plugin has the hooks and `/factory-init` only.
- **Plugin layout:** `.claude-plugin/plugin.json` at the repo root points at `hooks/hooks.json` and `commands/`, so the repo is the plugin. Version `0.2.0`, the version this batch will be tagged.
- **What `/factory-init` writes:** only files that don't exist; it never overwrites, so the second run changes nothing (AC-3). It writes the `factory.yml` and `reconcile.yml` callers (the watchdog matters from day one), not `canary.yml`, whose fixtures are project-specific.
- **Labels:** printed as `gh label create … --force` commands; the slash command runs them unless `--dry-run`.
- **The pin:** `--sha` defaults to the plugin checkout's own commit, and `--version` to `plugin.json`'s version.
- The guard test now allows `rswitzer/factory` (the factory's own name, used in the callers it writes); other project names stay forbidden.

## Questions for the reviewer
None.

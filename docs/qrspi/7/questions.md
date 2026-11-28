# Questions: rswitzer/factory#7 (S-56)

`manual` + `autopilot`: built unattended on `feature/batch-2026-11-28` (Rachel, 2026-11-28 11:17 CT).

## Unattended defaults (no reviewer available)
- **"The factory's own workflow"** means the project's callers: `factory.yml`, `reconcile.yml` and `canary.yml`. They stay closed even with the label, as do `.github/` outside `workflows/`, `.claude/`, `.npmrc` and the hook config.
- **The owner check runs twice:** the router strips a label anyone else adds (on the event), and `prepare` checks the issue's events before opening workflows. `ci`'s protected-paths check trusts the label, because the router has already removed it if someone else added it.
- **The second App is optional.** `wf_app_id` and `FACTORY_WF_APP_PRIVATE_KEY` are optional inputs. Without them, a labeled story's token step fails, and the story stops instead of running with too little.
- **Workflow checks** run in the factory's own `ci` now. The blog runs them from the pinned factory when it moves its pin (rswitzer/rswitzer.github.io#101).
- **"Widened permissions":** any permission whose level (none < read < write) goes up, including `write-all`.

## Questions for the reviewer
None.

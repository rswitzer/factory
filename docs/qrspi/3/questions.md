# Questions: rswitzer/factory#3 (S-52f)

`manual` + `autopilot`: built unattended on `feature/batch-2026-11-28` (Rachel, 2026-11-28 11:17 CT).

## Unattended defaults (no reviewer available)
- **Action versions:** the latest release in each action's current major that is at least 7 days old: checkout v4.4.0, setup-node v4.4.0, upload-artifact v4.6.2, claude-code-action v1.0.286 (v1.0.287 to v1.0.290 were under 7 days old), create-github-app-token v3.4.0 (already pinned).
- **actionlint:** the Docker image had no digest we could resolve from the session, so ci downloads the v1.7.7 release binary and checks its published SHA-256 instead. That's a pin by content, like a digest.
- **"Not exact":** a `package.json` spec that isn't `x.y.z` (with optional pre-release); lockfile entries not resolved from `registry.npmjs.org` fail too.
- **The bypass:** PR author `dependabot[bot]` and the `allow-fresh` label. Only people with triage rights can add labels, so the label stands for the owner's approval.
- **Dependabot:** `github-actions` only for now; the factory has no npm dependencies and no Docker images.
- **YAML parse test:** a small reader (`scripts/yaml-lite.mjs`), so the factory stays dependency-free.

## Questions for the reviewer
None.

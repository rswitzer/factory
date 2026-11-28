# Implementation: rswitzer/factory#9 (S-58), prepared, not finished

`manual` + `autopilot`, built unattended (Rachel, 2026-11-28 11:17 CT). Block mode needs at least 7 days of audit data from real runs and the owner's approval of the allow list (AC-1), so this PR prepares it and **leaves every job in audit mode**. The story stays open.

## Done
- `egress-allowlist.json`: the required hosts (npm registry, GitHub, the GitHub API, Anthropic's API, Playwright's download hosts, Node's dist), as `host:port`.
- `scripts/egress.mjs check <report>` lists every audited endpoint the list misses; `endpoints` prints the list for `allowed-endpoints`. Tests with a fixture report.
- `docs/hooks.md`: the steps to block mode, and that exceptions come only through an `allow:workflows` story (AC-5).

## Waiting
- AC-1 [human]: after 7 days of audit runs (Harden-Runner went in with S-53 in this batch, so the clock starts when the blog moves its pin), Rachel reviews the audit and approves the list.
- AC-2: add the audited hosts (`egress.mjs check` shows which).
- AC-3: `egress-policy: block` with `allowed-endpoints` in every job.
- AC-4: a throwaway story and a `ci` run in block mode, plus a failing run to an unlisted host.

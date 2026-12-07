# Hooks and egress

The hooks are described in `factory.md` ("Hooks (S-53)"). This page covers the network side.

## Egress (Harden-Runner)
Every factory, reconcile, canary and `ci` job starts with Harden-Runner. Today it runs in **audit** mode: it records every outbound connection and blocks nothing.

**Block mode (S-58)** comes after at least 7 days of audit-mode runs on real stories:
1. Download the audit (Harden-Runner insights for the factory's runs) as JSON and run `node scripts/egress.mjs check <report.json>`. It lists every endpoint that `egress-allowlist.json` doesn't cover.
2. The owner reviews that list and approves which hosts go on the allow list.
3. A `manual` story sets `egress-policy: block` with `allowed-endpoints` from `node scripts/egress.mjs endpoints` in every job, then proves a throwaway story and a `ci` run pass, and a run that reaches an unlisted host fails.

## Exceptions
A new host goes on the allow list only through a story labeled `allow:workflows` (S-56), which the owner adds and reviews. No factory run can widen its own egress.

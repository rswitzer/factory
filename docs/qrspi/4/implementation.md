# Implementation: rswitzer/factory#4 (S-53)

## How each criterion was proved
- AC-1: `hooks/hooks.json`; `hooks/guard.test.mjs` "AC-1" checks every hook has a blocked and an allowed fixture (`hooks/fixtures/guard.json`, 42 fixtures); `node --test hooks/*.test.mjs` runs in `ci`.
- AC-2 to AC-7: the fixtures for protected paths, phase scope, git safety, supply chain, secrets, risky shell and network.
- AC-8: `hooks/post-edit.test.mjs` (format and lint run, left-over problems and failing project rules come back as context, no decision field, the hook always exits 0).
- AC-9: the Stop check runs from `hooks/hooks.json` unchanged; its tests (`scripts/stop-check.test.mjs`) now read the command from there.
- AC-10, partly: the `started` line is in (`scripts/stop-check.mjs`). The Plan run with no decision (rswitzer.github.io run 46098995475): its Claude step took 37 s, the session 7 turns in 18 s with 2 permission denials, and `$RUNNER_TEMP/factory-stop-120.log` didn't exist afterwards. The log file is written on every path through the hook, including early exits, so either the hook didn't start or it couldn't write to `$RUNNER_TEMP`. The `started` line (which also says whether `RUNNER_TEMP` was set) tells these apart. **Not done:** the live run with a decision in every phase. That needs the next factory story after the blog moves its pin to this version.
- AC-11: guard test "AC-11" (every blocked fixture: `deny` with `FACTORY_RUN=1`, `ask` without).
- AC-12: Harden-Runner, SHA-pinned with `egress-policy: audit`, is the first step of every job in `factory.yml`, `reconcile.yml`, `canary.yml` and `ci.yml` (`is-paused.test.mjs` checks the factory workflows).
- AC-13 [human]: a throwaway factory run shows a blocked attempt in its log.

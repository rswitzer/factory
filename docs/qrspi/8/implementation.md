# Implementation: rswitzer/factory#8 (S-57)

## How each criterion was proved
- AC-1: `factory-init.test.mjs` "AC-1" (`plugin.json` bundles `hooks/hooks.json` and `commands/`; `/factory-init` runs the script).
- AC-2: "AC-2" (on an empty directory: both issue templates, a valid config, the context stub, the SHA-pinned `factory.yml` and `reconcile.yml` that pass `check-pins`, `dependabot.yml` with the cooldown, `.npmrc`; every label as a `gh label create … --force` command; the manual steps) and the dry-run CLI test (writes nothing).
- AC-3: "AC-3" (a second run, even with other arguments, creates nothing and leaves every file byte-for-byte the same).
- AC-4 [human]: Rachel runs it on a scratch repo, and the result passes `ci`.

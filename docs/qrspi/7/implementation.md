# Implementation: rswitzer/factory#7 (S-56)

## How each criterion was proved
- AC-1: `allow-workflows.test.mjs` "AC-1" (events from other actors, removal, the bot) and the router test (a collaborator's label is removed with a comment).
- AC-2: "AC-2" (the guard opens `deploy.yml` only with `ALLOW_WORKFLOWS=1`; callers, `.github/factory.config.json`, hook config, settings and `.npmrc` stay blocked; `ci`'s protected-paths check agrees).
- AC-3: "AC-3" (the picker refuses `allow:workflows` + `autopilot`).
- AC-4: "AC-4" (a fixture per check: widened permissions, `write-all`, a new secret, `pull_request_target`, `curl | bash`, an unpinned action; the factory's `ci` runs the check).
- AC-5: "AC-5" (the second token's step, its condition and inputs; the only `permission-workflows` in the factory; `prepare` checks the events).
- AC-6 [human]: Rachel creates the second App with `workflows: write`, installs it, sets `FACTORY_WF_APP_ID` and `FACTORY_WF_APP_PRIVATE_KEY`, and passes `wf_app_id` in the blog's caller.
- AC-7 [human]: Rachel merges the PR.

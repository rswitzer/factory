# Questions: rswitzer/factory#6 (S-55)

`manual` + `autopilot`: built unattended on `feature/batch-2026-11-28` (Rachel, 2026-11-28 11:17 CT).

## Unattended defaults (no reviewer available)
- **AC-1 vs AC-2:** AC-1 allows Questions and Research only; AC-2 says the story "continues from Structure". Default: follow AC-1 (Design waits too), and resume at **Design**, the next phase not yet run.
- **`in-review`** isn't a waiting state here: the holder drops `in-progress` at `in-review` already, so the next story starts normally (no run-ahead needed).
- **Concurrency:** run-ahead runs use their own group (`factory-ahead`). In the single `factory` group a third run would cancel the pending one, so a shared group isn't safe.
- **Triggers:** `advance` asks for a pick (`dispatch({})`) when a story reaches the Design gate or a reviewer question, and `prepare` does when an autopilot story starts Implement. The picker decides; extra picks do nothing.
- **Usage:** turns and tokens from the `result` message of the action's execution file. Cache reads and writes count as input tokens. Runs without one say `not reported`.
- **Minutes:** from the start of the Claude step to the end of `advance`, so checks are included.

## Questions for the reviewer
None.

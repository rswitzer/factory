# Questions: rswitzer/factory#5 (S-54)

`manual` + `autopilot`: built unattended on `feature/batch-2026-11-28` (Rachel, 2026-11-28 11:17 CT).

## Unattended defaults (no reviewer available)
- **Format of `review.md`:** each finding is `- **blocking**` or `- **non-blocking**` (optionally `, serious`), then a file reference; each AC is `- AC-n: met|unmet: <evidence>`.
- **"Serious"** = can't wait for one more Implement run: a security problem, data loss, or a test or check weakened to hide a failure. Rachel approves the definition (AC-7).
- **"Back to Implement"** reruns the last slice with the findings as notes; its checkpoint (and the full gate) runs again. Then Review runs again. Blocking reviews are counted by a marker in the issue comments, so there's exactly one fix round.
- **Unmet ACs count as blocking.** An AC marked `unmet` without a blocking finding still sends the story back.
- **Tools:** Review gets `SlashCommand` (for `/code-review`), `gh pr view/diff/comment`, `gh api` and sub-agents. The guard lets Review comment on the PR, and blocks merges, labels and every file but `review.md`.
- **Screenshots** still come from the last Implement run; the "Ready for review" comment says so.

## Questions for the reviewer
None.

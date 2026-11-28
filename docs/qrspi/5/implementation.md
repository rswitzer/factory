# Implementation: rswitzer/factory#5 (S-54)

## How each criterion was proved
- AC-1: `review.test.mjs` "AC-1" (`review` is the phase after Implement; prompt with the untrusted-input rule; `phase:review` label; opus at effort high from `models.json`).
- AC-2: "AC-2" (`check-phase.mjs` rejects untagged findings, findings without a reference, ACs without evidence, missing ACs; accepts the clean fixture).
- AC-3: "AC-3" (the prompt has `/code-review high {{PR}} --comment`, the scope and weakened-test checks, and the "Blocking means" section; `phase.mjs` dispatches review and calls `decideReview`).
- AC-4: "AC-4" (clean: ready; blocking: back, with notes; blocking again: blocked; serious: blocked). The blocked path labels `blocked`, assigns the owner and comments "Action needed:" (`phase.mjs`).
- AC-5: guard fixtures: Review writing `src/a.ts` or `implementation.md` is blocked, `review.md` allowed; `gh pr comment` allowed, `gh pr merge` blocked.
- AC-6: `node --test` passes here (210 tests). **Not done:** the blog's `ci` on a throwaway story through Review needs the blog's pin on this version.
- AC-7 [human]: Rachel approves "Blocking means" in `phases/review.md`.

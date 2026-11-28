# Review: #7

## Findings
- **blocking** (`src/lib/tags.ts:30`): counts include draft posts, so production shows wrong numbers.
- **non-blocking** (`src/pages/tags.html:12`): the heading could reuse the shared component.

## Acceptance criteria
- AC-1: unmet: drafts are counted (`src/lib/tags.ts:30`), so the count test passes only on fixtures without drafts.
- AC-2: met: the grid test asserts 6 columns at 1280px.

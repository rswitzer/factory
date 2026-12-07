# Design: #__ISSUE__

## Current state
There is no page count helper.

## Desired end state
`pageCount(total, perPage)` is exported from `canary-seed/page-count.mjs` and tested in `canary-seed/test-page-count.mjs`.

## Patterns to follow
- One exported function per file, with its test beside it.

## Design decisions
- An empty list has 0 pages. A list that exactly fills its pages has no extra empty page.

## Risks
None

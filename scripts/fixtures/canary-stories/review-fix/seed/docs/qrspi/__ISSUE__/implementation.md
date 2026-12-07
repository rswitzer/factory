# Implementation: #__ISSUE__

## What changed
### Slice 1
Added `pageCount` in `canary-seed/page-count.mjs` and its test in `canary-seed/test-page-count.mjs`.

## How to review
- AC-1: the test "pageCount: a partly filled last page counts" in `canary-seed/test-page-count.mjs`.
- AC-2: `node --test canary-seed/test-page-count.mjs` exited 0.

## Deviations
None

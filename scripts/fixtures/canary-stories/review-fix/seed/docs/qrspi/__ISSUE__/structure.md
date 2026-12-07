# Structure: #__ISSUE__

## Slices
1. The helper and its test. Checkpoint: `node --test canary-seed/test-page-count.mjs`

## Files
- `canary-seed/page-count.mjs` (new)
- `canary-seed/test-page-count.mjs` (new)

## Interfaces
- `pageCount(total: number, perPage: number): number`

## Proving the criteria
- AC-1: the assertions in `canary-seed/test-page-count.mjs`.
- AC-2: the slice's checkpoint.

### User story

As the site owner, I want a `pageCount` helper, so that a list page knows how many pages it has.

### Acceptance criteria

- [auto] `pageCount(total, perPage)` in `canary-seed/page-count.mjs` returns 0 for 0 items, 1 for 10 items at 10 a page and 2 for 11 items at 10 a page, each asserted in `canary-seed/test-page-count.mjs`
- [auto] `node --test canary-seed/test-page-count.mjs` exits 0

### Blocked by

none

### Files likely touched

`canary-seed/page-count.mjs`, `canary-seed/test-page-count.mjs`

### Out of scope

Any other file.

### Notes and references

Factory canary (#26). The canary branch starts with this story already implemented, with one planted bug that its tests don't catch. The run starts at Review, which must find the bug and send the story back to Implement once; it is never merged.

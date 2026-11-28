### User story

As the site owner, I want `docs/factory.md` to name the six QRSPI phases in one sentence near the top, so that a new reader knows them before the details.

### Acceptance criteria

- [auto] `docs/factory.md` has one sentence in its first 20 lines naming Questions, Research, Design, Structure, Plan and Implement
- [auto] `git diff --name-only origin/main` lists only `docs/factory.md` and files in `docs/qrspi/<this issue>/`
- [human] The sentence reads naturally

### Blocked by

none

### Files likely touched

`docs/factory.md`

### Out of scope

Any other file.

### Notes and references

Factory canary (S-61): a small, stable docs story. It runs Questions, Research and Design and stops at the Design gate; it is never merged.

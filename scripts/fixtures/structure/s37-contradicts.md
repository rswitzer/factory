# Structure: #82 (fixture from S-37's AC-2, 2026-11-27)

## Slices
1. Tags grid: tag tiles in the archive grid.
   Checkpoint: `npm run test -- tags`

## Files
- `src/pages/tags/index.html`: changed. Slice 1.

## Interfaces
`.tag-grid { grid-template-columns: repeat(auto-fill, minmax(150px, 1fr)); gap: 12px; }` inside the 1072px content column.

## Proving the criteria
- AC-1: `npm run test -- tags`, slice 1.
- AC-1 arithmetic: floor((1072 + 12) / (150 + 12)) = 6; AC says 5; verdict: contradicts

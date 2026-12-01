# Spec 213: Recipe line cost bridges × sub-unit size when it converts into the counted unit

Status: READY_FOR_REVIEW

Origin: found by the backend-architect while designing spec 212 (D-7, "B2c"). Main Claude confirmed it in the code. The owner approved the fix on 2026-12-01. Main Claude handled it directly as a small ad-hoc bug fix: one branch, no schema change, no backend. Line numbers are pointers, not contracts.

## The problem

`getIngredientLineCost` in [src/store/useStore.ts](../src/store/useStore.ts) costs one recipe or prep-recipe ingredient line. Since spec 104, `costPerUnit` is the **per-each** cost, `case_price / (case_qty × sub_unit_size)`. So a quantity in **counted** units has to be multiplied by `subUnitSize`. The short-circuit branch (recipe unit = counted unit) and the conversions-table branch already do this.

The standard-conversion branch had a fallback that did not:
- **B2c:** the item has a sub-unit, the recipe unit can't convert to it, but it can convert to the counted unit. The quantity lands in counted units and was priced at the per-each cost. Example: an item counted in lbs with an `each` sub-unit (8 per lb), used in a recipe as "8 oz". That is 0.5 lb, which should cost 0.5 × $8 = $4.00, but it cost 0.5 × $1 = $0.50.
- **B2b with sub-unit size > 1:** the item has no sub-unit label but `sub_unit_size > 1`. Same shape, so it also under-costed by `subUnitSize`.

## Impact on prod (checked 2026-12-01, read-only)

- None of the 211 recipe and prep-recipe ingredient lines reaches either branch with `sub_unit_size > 1`:
  - 15 short-circuit;
  - 169 convert to the sub-unit;
  - 27 use the conversions table.
- Of the 151 catalog items, none has the B2c shape (counted in weight or volume, a non-standard sub-unit, size > 1). None has `sub_unit_size > 1` without a sub-unit label.
- **So no current recipe, prep or menu cost changes.** The fix closes a latent bug that would under-cost as soon as such an item is set up and used in a recipe.

## Fix

- A conversion **into the sub-unit** is priced as before: `costPerUnit × qty × factor`.
- A conversion **into the counted unit** gets the bridge: `costPerUnit × qty × factor × subUnitSize`.
- When `subUnitSize = 1`, the bridge is × 1, so every existing item prices the same.

## Acceptance criteria

- [x] **AC-1.** An item counted in lbs with an `each` sub-unit (size 8, per-each $1.00), used as "8 oz", costs $4.00. Covered by jest `branch 2c` in `src/store/useStore.test.ts`.
- [x] **AC-2.** An item counted in lbs with no sub-unit label and size 4 (per-each $5.00), used as "16 oz", costs $20.00. Covered by jest `branch 2b`.
- [x] **AC-3.** Branches 1, 1b, 2, 3 and 3b and the no-item case are unchanged; the existing spec 104 tests pass.
- [x] **AC-4.** Both new tests fail on the pre-fix code, which proves they pin the bug.
- [x] **AC-5.** Spec 212 D-7 no longer lists B2c as a known parity exception.

## Out of scope

- Server-side usage math (`pos_daily_per_item`, `report_run_cogs`), which spec 212 flags separately.
- Dashboard `computeCogsTheoretical` / `computeCogsActual`.

## Files changed

- `src/store/useStore.ts`: `getIngredientLineCost` standard-conversion branch.
- `src/store/useStore.test.ts`: two new cases (`branch 2c`, `branch 2b`).
- `specs/212-weekly-count-summary.md`: D-7 B2c note and test-plan line.

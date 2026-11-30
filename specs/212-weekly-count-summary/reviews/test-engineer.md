## Test report for spec 212 (Phase 1 only)

Scope: P1 ACs only (A1-A6, P1-1..P1-12). P2 (AC-P2-*) and P3 (AC-P3-*) are DEFERRED, not missing. No source files were modified.

### Acceptance criteria status
Paths: pgTAP = `supabase/tests/`; math = `src/screens/cmd/sections/weeklySummary/__tests__/weeklySummaryMath.spec212.test.tsx`; comp = `.../__tests__/WeeklyCountSummary.spec212.test.tsx`; store = `src/store/useStore.weeklySummary.spec212.test.ts`.

- AC-A1 (summary.tsx tab after weekly.tsx, opens on latest, picker, history-detail link) -> NOT TESTED (partial). Covered: picker selection and "newest = latest (null)" (comp::"picking an older count selects its id..."), null count id -> latest weekly (report_weekly_count_summary.test.sql 6-11). Not covered: tab placement/order in `InventoryCountSection`, and the `VIEW SUMMARY →` link on weekly history rows (no InventoryCountSection test touches `summary.tsx`).
- AC-A2 ("All stores"/no store -> prompt, no RPC) -> PASS (jest only) - comp::"AC-A2 pick-a-store prompt" (`__all__`, `''`, null; asserts summary/lowstock/reorder mocks not called) plus store::"guards". Not reachable in the live UI because `setCurrentStore` redirects `__all__`.
- AC-A3 (header dates + window days; first-count state, "—", no toast) -> PASS for P1 content - comp::"first weekly count -> no comparison...", comp::"renders the window..." (`→ ... · 7 days`); pgTAP summary 21-22 (previous/window NULL on first count). "Override inputs hidden" is P2, deferred.
- AC-A4 (reads write nothing; `current_stock` unchanged) -> PASS for P1 RPCs - report_weekly_count_summary.test.sql (24) and report_weekly_count_lowstock.test.sql (18) assert `current_stock` byte-equal before/after. Override-write exception is P2, deferred.
- AC-A5 (one-line basis caption on every figure) -> NOT TESTED. No test asserts the captions ("valued at today's catalog cost", usage-rate caption, etc.).
- AC-A6 (one shared component, single-column stack at `useIsPhone`, phone reach) -> NOT TESTED. No test renders under the phone breakpoint, and none covers the `Σ SUMMARY` chip / `← BACK TO COUNT` in `PhoneWeeklyCount` / `InventoryCountSection`. Component does call `useIsPhone()`.
- AC-P1-1 (value on hand, sub-unit bridge) -> PASS - math::"lineValue / unitCost — the sub-unit bridge", math::"valueOnHand ... sums every valued entry"; comp "$266.00" (salt 25 × $1 × subUnit 10).
- AC-P1-2 (change vs last week, both-counted only, "N items left out" note, omitted at N=0) -> PASS - math::"changeVsLast" (5 tests incl. prevQty null != 0, counted zero compared, N=0); comp "−$8.00" and the "counted in only one week: 1 ($12.00)" note. pgTAP `previous_only` (summary 20).
- AC-P1-3 (no-cost items excluded and noted, not $0) -> PASS - math::"returns null (never $0)...", math::"lists no-cost and unresolved entries in the can't-value note", math::"drops no-cost items from both sides".
- AC-P1-4 (unresolved item excluded, no crash) -> PASS - same math tests (unresolved case).
- AC-P1-5 (category breakdown, $ desc, '' -> Uncategorized) -> PASS - math::"breaks down by current category, $ descending, blank -> Uncategorized".
- AC-P1-6 (urgent rule on counted on-hand) -> PASS - report_weekly_count_lowstock.test.sql 11 (LOW/ZERO low, OK not) + parity 6-7 vs `report_weekly_lowstock`; math::"classifyUrgent ... urgent iff par > 0, onHand < par and low_stock", plus the below-par-not-low and low-but-above-par cases.
- AC-P1-7 (on-hand = counted qty; as-of count date; existing low-stock output unchanged) -> PASS - lowstock pgTAP 6-10, 16-17 (as-of = count's local date and instant, not `now()`); `report_weekly_lowstock.test.sql` passes unedited (9/9).
- AC-P1-8 (urgent row content + sort) -> NOT TESTED (partial). Covered: days left (0.5 d) and vendor shown (comp), sort by days left then name (math), counted on-hand display (math::"counted on-hand shows cases + loose..."), suggestion call args (comp `mockReorder` called with `{rice: 2}`, '2026-11-30'). Not covered: the rendered suggested order quantity (the reorder mock resolves `{}`, so the value is never asserted), the rendered next delivery date, and the "no usage data" text for rate 0.
- AC-P1-9 (no vendor link / no par never urgent) -> PASS - lowstock pgTAP rows 9-10 (NOLINK, UNCOUNTED, NULLROW absent); math::"an item with no RPC row ... can never be urgent", par > 0 gate.
- AC-P1-10 (overstock > 2× par, multiple, $ above par) -> PASS - math::"classifyOverstock" (2× exact excluded, 20.01 vs 10 included); comp "2.5× par", "$150.00".
- AC-P1-11 (not moving, 3 weekly counts, "needs 3 weekly counts") -> PASS - math::"classifyNotMoving" (chainDepth < 3, streak ≥ 3 and qty > 0); pgTAP summary 12-19 (`unchanged_streak` breaks on changed/absent entries); comp "3 weeks unchanged" and "Needs 3 weekly counts (this store has 1 so far)".
- AC-P1-12 (item may appear in both lists; both sorted by $ desc) -> PASS - comp (Salt in overstock and not-moving), math sort assertions.
- Section G, P1 items (jest helpers; "All stores" component test; pgTAP gate/revoke/read-only/previous-count/urgent-on-counted-on-hand; existing low-stock suite green; permissive and per-row lints green) -> PASS. Gate/anon/previous-count resolution is in all three pgTAP files; `permissive_policy_lint` and `rls_per_row_helper_lint` pass (the migration adds no table or policy).

DEFERRED (not counted as missing): AC-P2-1..P2-15, AC-P3-1..P3-5, the override-input parts of A3/A4, and the section G items for P2/P3 (de-dup fixture, override RPC/RLS, band edges, used $ fixture, theoreticalUsage, override component tests).

Tally (P1 scope, 18 ACs): 14 PASS, 0 FAIL, 4 NOT TESTED (A1, A5, A6, P1-8, each partially covered as above). All 4 are test gaps, not observed failures.

### Test run
- `npx jest` (full): Test Suites 332 passed / 332; Tests 4319 passed / 4319; Snapshots 17 passed. Exit 0. This includes the 25 + 8 weeklySummary tests and the 16 store tests for spec 212.
- `npm run typecheck:test`: exit 0, no errors.
- `npm run typecheck`: exit 2. 24 errors, all TS2688 (duplicate `node_modules/@types/* 2` type libraries, e.g. 'babel__core 2', 'yargs-parser 2'). Zero errors of any other code, so there is no spec 212 type error.
- `bash scripts/test-db.sh` (local stack): 119/119 DB test files passed, exit 0.
  - weekly_count_chain.test.sql 21 passed (plan 21).
  - report_weekly_count_summary.test.sql 24 passed (plan 24).
  - report_weekly_count_lowstock.test.sql 18 passed (plan 18).
  - Unchanged and green: report_weekly_lowstock (9), submit_weekly_count (10), weekly_count_status (8), permissive_policy_lint (5), rls_per_row_helper_lint (3).

### Notes
- No new framework introduced. No shell smoke is required (no edge function).
- The pgTAP summary/lowstock suites run as the `manager@local.test` and seed admin JWTs. The chain suite also checks RLS clipping (non-member sees zero rows).
- Gaps for the dev to close before release (suggested, none is a FAIL):
  1. A test of `InventoryCountSection` that the `summary.tsx` tab exists after `weekly.tsx`, and that a weekly history row shows `VIEW SUMMARY →` while non-weekly rows do not (A1).
  2. A phone-breakpoint render of `WeeklyCountSummary` and a `PhoneWeeklyCount` test for the `Σ SUMMARY` chip, which renders only when `onOpenSummary` is provided (A6).
  3. Assert the basis-caption strings (A5).
  4. In the full-summary component test, make `mockReorder` return a quantity for `rice` and assert it renders, and assert the next delivery date and "no usage data" (P1-8).
- Accepted limitation per the task: AC-A2 is jest-only because `setCurrentStore` redirects `__all__`.
- The 24 TS2688 errors are pre-existing environment noise (duplicate `* 2` folders in `node_modules/@types`), not caused by this spec.
- Coverage of weekly-count prod-shape fixtures follows the D-12 facts (Kenyon 3 counts, Towson 1, others 0), as the pgTAP headers say.

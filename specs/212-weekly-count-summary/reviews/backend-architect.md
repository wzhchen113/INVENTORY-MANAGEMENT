# Spec 212, Phase 1: backend-architect post-implementation drift review

Reviewer: backend-architect, 2026-11-30. Scope: P1 only (D-1, D-2, D-3, the P1
parts of D-8 and D-9, D-10, the P1 part of D-11). P2 and P3 are not built and
are not reviewed.

Files read: `supabase/migrations/20261201120000_weekly_count_summary.sql`,
`supabase/migrations/20260630000300_report_weekly_lowstock.sql` (diff base),
`supabase/tests/report_weekly_count_lowstock.test.sql`,
`supabase/tests/weekly_count_chain.test.sql` (assertion list),
`src/lib/db.ts` (Spec 212 block, 4980-5116), `src/types/index.ts` (1191-1282),
`src/store/useStore.ts` (imports 50-55, 287-304, 1795-1887, 3909-4030),
`src/screens/cmd/sections/weeklySummary/WeeklyCountSummary.tsx`,
`src/screens/cmd/sections/weeklySummary/weeklySummaryMath.ts`,
`src/screens/cmd/sections/InventoryCountSection.tsx` (140-304, 488-505,
1355-1565), `src/screens/cmd/sections/phone/PhoneWeeklyCount.tsx` (68-79,
209-224).

**Verdict:** no Critical findings. The SQL contract matches D-1, D-2 and D-3.
The sibling body is a faithful copy with the four documented deltas. RLS, the
grants and the read-only guarantee all hold. Nothing calls `supabase`
outside `db.ts`. There are two Should-fix items, both on the client side of
the urgent-restock panel and both about client inventory not being loaded
yet. Everything else is Minor or a design amendment I accept.

| Severity | Count |
|---|---|
| Critical | 0 |
| Should-fix | 2 |
| Minor | 7 |

---

## Critical

None.

---

## Should-fix

### SF-1. The suggestion set depends on client `inventory` being loaded when `lowStock` lands, and a miss is silent and sticky

`src/store/useStore.ts:4009-4014`:

```ts
const items = buildItemIndex(get().inventory, storeId);
const onHand = urgentOnHandMap(classifyUrgent(lowStock, base.entries, items));
if (Object.keys(onHand).length === 0) {
  set({ weeklySummary: { ...get().weeklySummary, suggestions: {} } });
  return;
}
```

The loader picks the spec 105 suggestion set from the `inventory` slice at
the moment the low-stock RPC resolves. The summary tab's effect fires a load
as soon as `sid` changes (`WeeklyCountSummary.tsx:93-99`). On a store switch,
that runs in parallel with `loadFromSupabase`. Two RPCs can finish before the
new store's inventory arrives. In that case `buildItemIndex(…, storeId)` is
empty and the urgent set is empty. The slice then records `suggestions: {}`,
which means "nothing to suggest".

Once inventory lands, the component's `useMemo` re-derives the urgent rows
correctly. Every row then shows "—" for the suggested quantity. Nothing
re-fetches until the next picker change, `refreshTick` or remount. The "—"
looks the same as a real "no suggestion", so the user can't tell that the
data is missing (US-6).

This also adds the store's first and only import from `src/screens/`
(`useStore.ts:50-55` imports `weeklySummaryMath`). The store layer now
depends on a section module.

**Fix (design amendment to D-3, "Suggested order quantity"):** pick the fetch
set from the RPC rows alone:
`row.lowStock && row.parLevel > 0 && row.onHand < row.parLevel`.
`report_weekly_count_lowstock.par_level` is `inventory_items.par_level` read
at query time, so it is today's par from the same source. Display
classification stays on the `inventory` slice as designed. If a par edit
lands between the load and the render, the two can disagree by one row until
the next load, and that row shows "—". I accept that. This change removes the
inventory race and the store→screens import together. The jest case "skipped
when nothing is urgent" in `useStore.weeklySummary.spec212.test.ts` must be
re-pinned against RPC par.

### SF-2. P1 panels value against an inventory that may not belong to the summary's store yet

`WeeklyCountSummary.tsx:102-121` builds `items` from whatever `inventory` holds
and renders as soon as `base` matches the tags. In the same window as SF-1,
every entry is unresolved. The page then shows a value on hand of $0.00,
"N items have no cost" for every counted item, and empty overstock and
not-moving lists. These are confident, wrong statements until the inventory
lands. D-13 already called for this guard for P3: "Assert `inventory`
belongs to the summary's `storeId` before computing, and otherwise show the
loading state". P1 has the same exposure.

The spec 111 store-switch overlay may hide most of this window. However,
that overlay belongs to `loadFromSupabase`, not to this tab, and it does not
cover a cold boot straight into the tab.

**Fix:** render the existing loading state while the active store's
inventory is not loaded. Reuse whatever store-loaded or `switching` signal
`loadFromSupabase` already exposes. Do not use `items.size === 0` as a
proxy. Add one component test.

---

## Minor

### M-1. `schedule_known` definition (question 1): I accept the developer's version and amend D-3

Migration lines 624-633 define it as
`bool_or(vdo.days_offset is not null)` over the item's vendors. This is spec
105's definition: at least one parseable `order_schedule.delivery_day` for
this store. D-3 D4 said "has an `order_schedule` row". The two differ only for
a row whose `delivery_day` is null or unparseable, for example an
order-day-only row.

The developer's version is the right one. In that case `next_delivery_date`
is the A5 7-day fallback, and "schedule known = true" would claim a schedule
the date never used. **D-3 D4 should read:** "`schedule_known` = true iff ≥1
of the item's vendors has a parseable `order_schedule.delivery_day` for this
store (spec 105's `days_offset is not null`)". Test (15) covers the no-row
case. The null-`delivery_day` case is untested. It is optional to add.

Follow-on: the UI does not read `scheduleKnown` anywhere
(`WeeklyCountSummary.tsx:582-584`). An unscheduled vendor's guessed +7 date
therefore renders as a fact in the urgent row. I recommend an "(est.)" marker
when `!scheduleKnown`, per US-6. This is cheap and can land with SF-1.

### M-2. Sibling lowstock body diff (question 1): faithful, but the header overstates "byte-for-byte"

I diffed the sibling against `20260630000300_report_weekly_lowstock.sql:61-327`:
- `direct_ri`, `recursive_prep`, `prep_leaves`, `all_ri`,
  `pos_daily_per_item`, `vendor_delivery_offsets`, `vendor_delivery`,
  `item_next_delivery`, the `rows_out` formulae and the output order are
  identical.
- D1 (count-entry on-hand, inner join to the store's items, ≥1 vendor link),
  D2 (`v_as_of_date` / `v_today_time` from `counted_at`), D3 (gate order,
  `22023`) and D4 (additions) match the design.

Two further differences are harmless but undocumented:
- The sibling declares `stable`. The original has no volatility clause, so
  it is volatile. The design asked for `stable`.
- The sibling uses `revoke all` where the original uses `revoke execute`.

The header comment (lines 373-377) says everything else is "byte-for-byte
identical". Add the volatility note, so a future mirror edit does not
"correct" the sibling back to volatile, or the original to stable. The
parity arm (tests 6-7, with a denominator check) is the drift guard D-3
asked for. Tests 16-17 pin the as-of-instant anchor. Good.

### M-3. D-1 / D-2 match. Notes only

- `weekly_count_chain`:
  - the local-midnight bound is sargable;
  - `distinct on (local_date)` keeps the latest by `(counted_at desc, id desc)`;
  - the eligibility filter is applied at depth 0 and on the walk;
  - it is invoker and RLS-clipped (test 20).
- The suite covers every D-11 case: same-day pair (13-15), back-dated
  re-derivation (18-19), tie-break (15), and the NY-vs-UTC date (16-17).
- `report_weekly_count_summary`:
  - gate order is correct;
  - the empty envelope is right;
  - the streak via `min(depth) filter (where no equal-qty entry)` is correct
    because chain depths are contiguous;
  - the `least(…, 52)` cap is fine;
  - `prev_qty` stays null.
- The developer's note that `chain_depth` can reach 53 is correct and
  harmless. `needsMoreCounts` only compares against 3.

### M-4. D-9 store-switch handling (question 2): I accept tag-and-match and amend D-9

D-9 listed `clearWeeklySummary()` as "called on store switch". The build
tags the slice with `storeId` / `countId`. The component renders
only when the tags match (`WeeklyCountSummary.tsx:108-114`), and the section
tags its picker selection with the store (`InventoryCountSection.tsx:183-187,
285-286`). This is sound, and it is better than a reset in the
`loadFromSupabase` switch block. That block is already crowded, and this way
a load that is still in flight can't land under the wrong store's header.

The stale guard uses only the generation counter, where D-9 said
"generation, `storeId` or `countId`". That is equivalent, because every
load and every clear bumps the generation. A load that lands after the tab
unmounts is tagged with its own store and stays invisible. The slice is in
`SIGNED_OUT_DATA_RESET`.

**D-9 amendment:** "The slice is tagged by `storeId` / `countId` and is
rendered only on a tag match. `clearWeeklySummary` is called by the tab when no
single store is active, not by `loadFromSupabase`."

P2/P3 fields deferred: accepted. P2 must add:
- `purchases`, `savingVendorIds` and `panelErrors.purchases`;
- `saveWeeklyPurchaseOverride`, which re-checks `countId` on settle (D-9
  steps 4-5);
- `purchases` in the `keepPanels` same-view carry-over at
  `useStore.ts:3971-3985`.

### M-5. Phone reach (question 3): I accept the Σ SUMMARY chip and amend D-9 "Placement"

D-9 missed the spec 144 early return (`InventoryCountSection.tsx:1361`).
Phone web and all native render `PhoneWeeklyCount` with no tab strip, so the
tab alone could not be reached there. The developer's solution mounts the
**same** `WeeklyCountSummary` component, stacked under `useIsPhone()`, behind
a chip with a back chip. That satisfies AC-A6: one shared component and no
separate phone screen. It keeps the worksheet's typed counts, because the
section stays mounted and the form state lives in it. It is also the
smallest change that respects spec 144's "phone owns the screen" posture.
Adding a tab strip to the phone tier would reopen spec 144's layout.

**D-9 amendment:** "At the phone tier the summary is reached from a
`Σ SUMMARY` chip in the worksheet's export row and replaces the worksheet in
place, with a back chip. The history-detail link (AC-A1) is desktop/tablet
only, because the phone tier has no history tab. The picker covers older
counts on phone."

Notes for the code-reviewer, not drift:
- The Android hardware back button leaves the section instead of closing the
  summary.
- Four chips in a non-wrapping row (`PhoneWeeklyCount.tsx:209-224`) may
  overflow on narrow phones. Check this with the preview tools.

### M-6. AC-A2 reachability (question 4): no change to the build. The PM should reword the AC

`setCurrentStore` redirects `__all__` to a real store (`useStore.ts:1802-1820`),
so the "All stores" half of AC-A2 cannot happen live. The **no store** half can
still happen:
- super-admin "All brands" sets `currentStore.id = ''`
  (`useStore.ts:1881-1887`);
- cold boot runs before the store resolves.

The tab's `!sid` prompt and the store's early return are therefore live
guards, not dead code. The jest coverage (component, plus a store test for
`''` / `__all__`) is the right proof. **I recommend the PM reword AC-A2** to
"With no single store active (no store, or the legacy `__all__` id), the tab
shows a select-a-store prompt and fires no summary RPC". This does not block
P1.

### M-7. A persistent base failure toasts again on every realtime tick

`loadWeeklySummary` calls `notifyBackendError('Load weekly summary', e)` on
every failed base load (`useStore.ts:3939-3950`). The tab reloads on every
`refreshTick` (`WeeklyCountSummary.tsx:93-99`). Inside the section,
`refreshTick` is bumped on any `inventory_counts` change for the store
(`InventoryCountSection.tsx:491-499`). So while the RPC keeps failing, for
example after a prod migration that was not applied, each realtime nudge
raises another toast. Consider toasting only on the transition into
`status: 'error'`. This is low priority.

---

## Contract checklist

| Design item | Result |
|---|---|
| D-0 migration name / sort order | `20261201120000` sorts after `20261123130000`. OK |
| D-1 chain rule, ACL, invoker | Matches |
| D-2 gates, envelope, aggregation, streak, picker | Matches |
| D-3 sibling, four deltas, parity test | Matches (see M-1, M-2) |
| D-3 suggestion fetch as of the count's local date, silent degrade | Matches, but SF-1 |
| D-8 `db.ts` helpers: `track`, `abortSignal`, throw, snake→camel, `prevQty` never `?? 0` | Matches (`db.ts:4996-5116`) |
| D-8 nothing calls `supabase` directly | Holds (the section's realtime channel predates this spec) |
| D-9 slice, load order, stale guard, AC-A2 no-RPC | Matches, with M-4 amendments and SF-1/SF-2 |
| D-10 no publication change, `refreshTick` reuse | Holds. No `docker restart` step applies |
| RLS / grants | No table or policy in P1. All three functions `revoke all … from public, anon` + `grant execute … to authenticated`. Lint suites unaffected |

## Design amendments to record in the spec (architect-owned)

1. D-3 D4 `schedule_known` wording (M-1).
2. D-3 "Suggested order quantity": the fetch set comes from RPC `par_level`;
   display stays on the `inventory` slice (SF-1).
3. D-9: store-switch handling by tags (M-4); phone-tier placement (M-5).
4. PM: reword AC-A2 (M-6).

## Handoff
next_agent: NONE
prompt: Architectural drift review complete. 0 Critical, 2 Should-fix, 7 Minor.
payload_paths:
  - specs/212-weekly-count-summary/reviews/backend-architect.md

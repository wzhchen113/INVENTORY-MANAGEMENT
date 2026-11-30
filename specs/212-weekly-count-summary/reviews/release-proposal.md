# Release proposal: spec 212, Phase 1 (weekly count summary)

Release-coordinator, 2026-11-30. Scope: **P1 only** (AC-A1..A6, AC-P1-1..P1-12).
P2 and P3 are deferred by design and are not counted as missing.
Sources: the four reviewer files in this directory, the spec's acceptance
criteria and `## Files changed`, and CI status reported by main Claude
(`test.yml`, `db-migrations-applied.yml` and `e2e.yml` all green on `main` at
57911b7). P1 is uncommitted on `main` and not on prod.

## Verdict
verdict: FIXES_NEEDED
rationale: No reviewer raised a Critical and every gate is green, but three small should-fix bugs make the new page give confident wrong numbers, which goes against US-6 ("no false precision"): the urgent panel shows a sticky, silent "—" for suggestions, the panels briefly show $0.00 / "no cost" values, and a previous user's data can come back after sign-out. Each is a few lines and should go in before the first commit and the prod migration.

## Findings summary
- **code-reviewer:** 0 Critical, 4 Should-fix, 9 Nits.
  - Top issues:
    - The store imports runtime math from `src/screens/` (`useStore.ts:49-55`), and the comment above it wrongly says it is types-only.
    - Sign-out and session-lost don't bump `weeklySummaryGen`.
    - `WeeklyCountSummary.tsx` (750 lines) has six inline render closures and three copies of the early-return wrapper.
    - On phone, `phoneSummaryOpen` runs alongside `tabId` as a second view switch.
  - Accepts the phone-reach chip design. Notes that there is no back-stack, the chip may truncate on 320 px screens and in es/zh-CN, and the chip has no tests.
- **security-auditor:** 0 Critical, 0 High, 0 Medium, 2 Low.
  - Low 1: sign-out and session-lost don't bump `weeklySummaryGen`. The leak is in memory only, and the component's `storeId` tag check means only a same-brand admin who can already see the data could see it.
  - Low 2: any authenticated caller can call `weekly_count_chain` directly. This is safe today because it is INVOKER and RLS limits the rows. It is a **forward hazard for P2**: the DEFINER override RPC must run all of its gates before it calls the chain helper.
  - Verified clean: ACLs, gate order, no existence oracle, no cross-store or cross-brand leakage, super_admin arm present, `report_weekly_lowstock` untouched.
- **test-engineer:** 14 PASS, 0 FAIL, 4 partly tested (A1, A5, A6, P1-8).
  - Full jest: 332 suites, 4319 tests, all passing.
  - `typecheck:test` is clean.
  - pgTAP: 119/119 files pass, including the three new suites (21/24/18 assertions). The unchanged `report_weekly_lowstock` suite passes 9/9, and both RLS lints are green.
  - `npm run typecheck`: the 24 TS2688 errors come from duplicate `@types/* 2` folders in the local install. They are not from this change, and CI does a clean install.
- **backend-architect (post-impl):** 0 Critical, 2 Should-fix, 7 Minor.
  - The SQL matches D-1/D-2/D-3. The copied lowstock body has exactly the four documented changes, and the parity test guards drift.
  - SF-1: the suggestion fetch set depends on client `inventory` having loaded. If it hasn't, every suggestion shows a sticky, silent "—". This is also the root of the store→screens import.
  - SF-2: the panels value entries against an inventory that may belong to another store or be empty, giving $0.00 and "N items have no cost" until inventory lands.
  - Minor: M-1 `schedule_known` (accepted; UI should mark estimated dates), M-2 add a volatility note to the header, M-3 notes only, M-4/M-5 design amendments accepted, M-6 PM should reword AC-A2, M-7 the error toast repeats on every realtime tick.

### Overlapping findings (grouped)
- **G-1. Sign-out / session-lost doesn't bump `weeklySummaryGen`.** Raised by code-reviewer (Should-fix) and security-auditor (Low). Main Claude confirmed it: the generation is only bumped at `useStore.ts` ~3912 (load) and ~4028 (clear), and not where `SIGNED_OUT_DATA_RESET` is applied in `logout` (~1733) and `handleSessionLost` (~1778). Severity: should-fix.
- **G-2. Store→screens import plus the suggestion-set race.** code-reviewer (Should-fix, import direction) and backend-architect (SF-1, race plus import). Main Claude confirmed the import. The architect's SF-1 fix takes the fetch set from the RPC rows (`row.lowStock && row.parLevel > 0 && row.onHand < row.parLevel`). That removes the store's only reason to import `buildItemIndex` / `classifyUrgent` / `urgentOnHandMap`, so the import goes away **as a side effect**. You don't need to move `weeklySummaryMath.ts` for P1. Severity: should-fix.

## Recommended next steps (ordered)

### Before shipping P1 (do now)
1. **G-2 / architect SF-1: take the suggestion fetch set from the RPC rows (should-fix; first because it is the only sticky bug and it also removes the store→screens import).**
   - In `loadWeeklySummary`, build the `fetchReorderForCountedOnHand` map from `lowStock` rows where `lowStock && parLevel > 0 && onHand < parLevel`, keyed to `onHand`.
   - Remove the `weeklySummaryMath` value imports from `useStore.ts` (lines 49-55) and fix or delete the "types-only" comment.
   - If anything in the store still needs a helper from that module, move that helper to `src/lib/` or `src/utils/` rather than keep a store→screens edge.
   - Display classification stays on the `inventory` slice, as designed.
   - Re-pin the jest case "skipped when nothing is urgent" in `useStore.weeklySummary.spec212.test.ts` against RPC `par_level`. Add a case where `inventory` is empty when low-stock lands and suggestions are still fetched.
   - Optional, same edit: the architect's M-1 follow-on, an "(est.)" marker on the next-delivery date when `!scheduleKnown`. It is cheap and serves US-6. If skipped, it moves to the before-P2 list.
2. **G-1: bump `weeklySummaryGen` on sign-out and session-lost (should-fix; Low security).**
   - In both `logout` and `handleSessionLost`, either add `weeklySummaryGen += 1` beside the `SIGNED_OUT_DATA_RESET` spread or call `get().clearWeeklySummary()`.
   - Add a "load in flight → sign out → load lands → slice stays idle" case to the spec 212 store test.
   - Leave `reorderRequestGen` (same gap, already there before this spec) alone here. See Out of scope.
3. **Architect SF-2: don't value against an inventory that isn't loaded for the summary's store (should-fix).**
   - In `WeeklyCountSummary.tsx`, render the existing loading state while the active store's inventory isn't loaded. Use the store-loaded or switching signal that `loadFromSupabase` already exposes, not `items.size === 0`.
   - Add one component test: the base envelope lands with an empty or foreign-store inventory → loading state is shown, not $0.00 or "N items have no cost".
   - This comes after step 1 because SF-1 already decouples the suggestion fetch from inventory, so SF-2 is a render-only guard.
4. **Close these test gaps now** (they cover code changed in steps 1-3, or a user-facing path that has no test today):
   - The fix-linked tests from steps 1-3: SF-1 re-pin plus the empty-inventory case, stale-after-sign-out, and the SF-2 loading guard.
   - **AC-P1-8:** in the full-fixture component test, have `mockReorder` return a quantity for `rice` and assert that it renders. Also assert the rendered next delivery date and the "no usage data" text for a zero-rate row. Without this, nothing proves that the suggestion path changed in step 1 still reaches the screen.
   - **AC-A6 phone reach:** a `PhoneWeeklyCount` test that the `Σ SUMMARY` chip renders only when `onOpenSummary` is provided and calls it. Also an `InventoryCountSection` phone-tier test that the chip swaps in the summary and `← BACK TO COUNT` restores the worksheet. On phone web and all native, this chip is the only way into the summary, so a silent break would make P1 unreachable there.
5. **Optional, free now:** add the architect's M-2 note (the sibling is `stable`, the original is volatile; `revoke all` vs `revoke execute`) to the migration header comment. It is only a comment, and it costs nothing while the migration is unapplied.
6. **Verify and ship** (user confirms the commit; main Claude does not auto-commit):
   1. Run the full `npx jest`, `npm run typecheck:test` and `bash scripts/test-db.sh`.
   2. Check web desktop and phone-width in the preview tools: the summary tab, the history `VIEW SUMMARY →` link, the `Σ SUMMARY` chip at 320 px in en/es/zh-CN, and the back chip.
   3. Commit P1.
   4. Apply `20261201120000_weekly_count_summary.sql` to prod via Supabase MCP, insert that exact version into `supabase_migrations.schema_migrations`, and verify the three functions by normalized md5.
   5. Push. Doing step 4 before the push keeps `db-migrations-applied.yml` green.
   6. Check that `test.yml`, `db-migrations-applied.yml` and `e2e.yml` are green on the new HEAD.

### Can wait until before P2 starts
These matter because P2 adds large panels, a DEFINER RPC and a write path to the same files. None of them blocks P1.
- **Security Low 2 (P2 gate, carry into the P2 build prompt):** `set_weekly_purchase_override` (DEFINER) must check `auth_is_privileged()`, `auth_can_see_store(p_store_id)`, and that the count belongs to `p_store_id` and is an eligible weekly count, all **before** it calls `weekly_count_chain`. Inside a DEFINER body, RLS no longer limits which counts the chain walks. The P2 security audit should check this explicitly.
- **code-reviewer Should-fix (component structure):** extract `SummaryPanel`, `SummaryTable` and `KpiCard` from `WeeklyCountSummary.tsx`, and have the early returns share one wrapper, before the P2/P3 panels land.
- **code-reviewer Should-fix (phone view switch):** replace `phoneSummaryOpen` with `tabId === 'summary.tsx'` at the phone tier so there is one source of truth. Today `openSummaryFor` silently does nothing on phone. It can't be triggered yet because phone has no history tab, so this is latent. Pair it with the **AC-A1 test gap**: `summary.tsx` sits after `weekly.tsx`, and `VIEW SUMMARY →` shows on weekly history rows only.
- **AC-A5 test gap:** assert the basis captions. P2 adds several more ("N of M vendors from invoices", POS coverage), so pin them all in one pass.
- **Architect M-7:** toast only on the transition into `status: 'error'`, not on every `refreshTick`. P2 adds more loads that would repeat the same toast.
- **Architect M-1 (if not done in step 1):** the "(est.)" marker when `!scheduleKnown`. The pgTAP case for a null `delivery_day` is optional.
- **P2 store-slice notes from architect M-4:** add `purchases`, `savingVendorIds` and `panelErrors.purchases`, and add `saveWeeklyPurchaseOverride`, which re-checks `countId` when it settles. Add `purchases` to the `keepPanels` same-view carry-over.
- **Spec amendments (architect- and PM-owned, not code):** D-3 D4 `schedule_known` wording (M-1); D-3 "Suggested order quantity" now uses RPC `par_level` (SF-1); D-9 store-switch tagging (M-4) and phone-tier placement (M-5); PM rewording of AC-A2 (M-6).
- **Nits (bundle these with any of the above, or skip them):**
  - `sameView` treats "latest" as the loaded count (`useStore.ts:3919-3923`).
  - `key={n as string}` → a type-guard filter plus a stable key.
  - Hoist a `TABS` const in `InventoryCountSection.tsx`.
  - `WeeklyCountLowStockRow` could `extends WeeklyLowStockItem`, or carry a comment.
  - Add `reset role;` before `finish()` in `weekly_count_chain.test.sql`.
  - The eligibility predicate is repeated four times in the migration.

## Out of scope for this review
- **`reorderRequestGen` doesn't bump on sign-out.** This is the same gap as G-1, but it was there before spec 212. It belongs in a small separate hygiene change, not in P1.
- **Phone-tier hardware or browser back for the summary** (code-reviewer, architect M-5). This needs a navigation-level decision about spec 144's "phone owns the screen" layout. Leave it for a follow-up spec if the owner wants it.
- **Pluralization across the i18n catalog** ("1 items valued", "this store has 1 so far"). This is the same family as the existing "1 cases" cosmetic. A shared `_one` key or helper is a cross-catalog change.
- **Localizing currency and the "cs" abbreviation** (`formatMoney` hardcodes "$" and en-US; "cs" follows the `countHistoryPar.ts` precedent).
- **The `pos_daily_per_item` usage-rate approximation** (no unit conversion, no yield division) that feeds `usage_per_day`. The spec deliberately reuses it and shows a caption. Converging the usage calculations is the follow-up spec named in the spec's Risks section.
- **Local `npm run typecheck` TS2688 noise** from duplicate `node_modules/@types/* 2` folders. This is an environment artifact. A clean `npm ci` locally fixes it, and CI is unaffected.

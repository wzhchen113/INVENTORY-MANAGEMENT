## Security audit for spec 210

Scope: the working-tree diff of `src/screens/staff/screens/EODCount.tsx` against HEAD `d0e1259`, and the new `src/screens/staff/screens/EODCount.itemLoadStale.spec210.test.tsx`. The change is frontend-only. There is no migration, RPC, edge function, RLS, `config.toml`, `src/lib/db.ts` or `package.json` change. `staff_submit_eod` is unchanged. Line numbers refer to the guarded working tree (md5 `b722607be2d53c87319602387a6b5541`; see the process note at the end).

### Critical (BLOCKS merge)
- None.

### High (must fix before deploy)
- None.

### Medium
- None attributable to spec 210. One pre-existing Medium is assessed separately below. It is not counted against 210.

### Low
- None attributable to spec 210. One pre-existing Low is listed separately below.

### Pre-existing, out of scope (assessed on request; not counted against 210)

- **Medium (pre-existing, design §7 risk 1). Submit stays pressable while a vendor's list is loading, so one tap can write one scope's counts under another scope. This should be the next spec (211).**
  - `src/screens/staff/screens/EODCount.tsx:1922`: the Submit button's guard is `disabled={items.length === 0 || forbidden}`. It does not check `listLoading`.
  - The item-load effect clears nothing when a run starts (L906-911). Until the new run lands, `items`, `caseCounts`, `unitCounts`, `noNeed` and `existing` still hold the previous scope's values. The pane at L1800 hides the rows, but the footer stays live.
  - `onSubmit` (L1064) reads `selectedVendorId` and `dayOffset` from the current render. So the payload (L1244-1249) pairs the new `vendor_id` or `date` with the old scope's `entries`. The completeness gate (L1097) checks the old items, so a fully counted previous vendor passes it.
  - **Vendor variant.** The user counts all of `v-1` (unsubmitted), taps `v-2`, and presses Submit before `v-2`'s read lands. `v-1`'s entries are written as `v-2`'s submission. `staff_submit_eod` keeps every id at the store (`supabase/migrations/20261110130000_staff_eod_skip_unknown_items.sql:263-286`), and `eod_write_submission` then fully replaces the entries (L288-301). If `v-2` was already submitted on the server, that kept record is overwritten, with "Count cleared" audit rows for `v-2`'s real items. Per spec 102, `v-1` items not linked to `v-2` skip the on-hand write. Shared items do get it.
  - **Date variant (worse).** The user has Today's `v-1` counts typed and unsubmitted, flips to Yesterday, and presses Submit during the load. The item ids are the same vendor's, so every entry passes the store filter *and* the junction-scoped on-hand write. Today's counts fully replace Yesterday's `v-1` submission and set on-hand from them.
  - **After the write.** `enterLockedAfterWrite` passes `vendorCurrent()` (the user is on the new scope). The current item run, whose `eod_submissions` read was issued before the write, can land `NONE` and unlock the screen. The result is a green chip over an UNSUBMITTED view, so the misattribution is easy to miss.
  - **Why Medium rather than Low.** FU-1 needed a race, plus a submit made without noticing a wrong prefill. This needs only one tap during a visible spinner. The window is the whole load, not a microtask. It can silently replace an already-submitted record of another vendor or date, and spec 186 treats these as kept business records (recoverable only from `audit_log`).
  - **Why not High or Critical.** No authorization boundary is crossed. The caller may already submit for that store, vendor and date. The server still gates on `auth_can_see_store` and the date window. It is an accidental-integrity footgun, not an exploit.
  - **Did 210 make it worse?** No. 210 does not touch the Submit guard, `onSubmit` or the state that is kept across a switch, so the window is the same. One small change: on a date flip where the schedule settles first, the old rows used to show under the new date until the item read landed. They are now behind the spinner. That neither widens nor narrows the window. It only changes what the user sees during it.
  - **Fix (spec 211).**
    - Add `|| listLoading` to the Submit `disabled` predicate.
    - Add `if (listLoading) return;` at the top of `onSubmit` (and add it to the deps) as defense in depth.
    - Stronger, and it also closes design §7 risk 2's sub-frame window: record the `(storeId, countIso, vendorId)` that `items` was loaded for, set in the same `.then` as `setItems`. `onSubmit` then refuses unless that key equals the current scope.
    - Add one jest test that presses Submit mid-load and asserts `mockSubmit` is not called.
- **Low (pre-existing, same root cause). Edit and Cancel stay live while the list loads.**
  - `src/screens/staff/screens/EODCount.tsx:1902-1917`: during a load out of a *locked* vendor, `existing` is still the old vendor's, so the footer shows Edit. A press runs `setEditing(true)`. The item effect resets `editing` only at run start (L890), not when the run lands. So if the new vendor has a submission, it opens in EDITING instead of SUBMITTED_LOCKED, which breaks spec 129's "a vendor switch lands in that vendor's own derived state".
  - No wrong-scope write follows, because the seeds are the new vendor's own. Fold it into spec 211 by gating the whole footer on `listLoading`.

### Verified (no finding)

- **Every post-await landing of the item-load effect is dropped for a superseded run.**
  - `let cancelled = false` is declared per run (L908), after the early branch, and set by the cleanup (L947-949). React runs that cleanup before every re-run (any change to `activeStore`, `selectedVendorId`, `countIso` or the two stable callbacks) and on unmount.
  - `.then` (L921) and `.catch` (L936) return before any setter, and before `notifyBackendError`.
  - `.finally` (L944-946) writes `itemsLoading` only when not cancelled.
  - The current-run `.then` and `.catch` bodies are unchanged from HEAD (diffed against `git show HEAD:`).
  - The flag is per *run*, not per scope value, so an older run of the same vendor is dropped on an A → B → A hop (AC-9, mutation M-key).
  - `fetchUpdatedItemIds` is inside the same `Promise.all`, so it is covered too.
- **The borrow read started by the item effect stays guarded by its own token.** `loadBorrowSources` (L873-883) lands `setServerSources` only when `borrowReqRef.current === token`. The early branch bumps the token (L899). One residual, pre-existing behavior, left alone on purpose by R3: a superseded borrow read that *rejects* still calls `notifyBackendError('fetchBorrowSources', err)` (L880). That is a toast or log only, with no data effect and no PII beyond the error object already logged today. Not a finding.
- **No other stale-landing path can move one scope's items or counts into another scope's Submit,** apart from the pre-existing Submit-during-load issue above, which is not a stale landing.
  - The submit path's landings are still behind 209's `storeCurrent`, `chipSetCurrent` and `vendorCurrent` (L1077-1082, L1190, L1278-1306, L1354, L1369-1378). They read `scopeRef`, which a layout effect updates (L474-476).
  - The vendor-list (L832-867), yesterday-nudge (L813-829) and count-order (L984-1006) effects each have their own cancel flag.
  - The keypad sheet's item is derived from the current `orderedForAdvance` (L525-528), so a list swap closes it rather than writing into another vendor's row.
  - **Residual, accepted:** there is a sub-frame window between React committing a non-event `selectedVendorId` change and the passive cleanup that sets `cancelled`. The run being superseded could land in that window. Any such landing is fully replaced right after by the new run, which writes all of `items`, `existing` and the three seed maps through `.then`, `.catch` or the early branch. That is design §7 risk 2, and the spec 211 scope-key fix above would close it too.
- **The `loading` split cannot stick the pane or hide a backend error.**
  - Each share is written only by the latest run of its own effect. `loading` is written only by the vendor-list effect (L838, L855). `itemsLoading` is written at the item run's start (L909), at its own non-cancelled settle (L945) and in the early branch (L903). No other `setLoading` or `setItemsLoading` call exists, as grep confirms.
  - A cancelled run is always followed by a newer run of the same effect, and that newer run either settles or takes the early branch. So once the current runs settle, `listLoading` (L414) is false.
  - Vendor becomes null mid-load: D3 at L903 clears the item share, proven by AC-8 and M-R5. In-mount store null: the defensive empty state renders, not the pane.
  - A hung current read keeps the spinner up. That is correct under R4, and any switch recovers. It cannot be used to suppress anything server-side.
  - Errors: only superseded runs are silenced. A current failure still reports `notifyBackendError('fetchItemsForVendor', err)` with unchanged arguments and clears the five pieces of state (AC-11). A superseded run's error has no screen to describe, and its replacement run reports its own failure. An equal-replacement `activeStore` object re-reads the same scope and reports normally. `activeStore` is written only by the StorePicker, Settings, Reorder and EODCount switch paths, so there is no re-render loop that could cancel every run.
  - `loading` has no reader other than `listLoading`. The four render sites (L1674, L1704, L1733, L1800) all read the combined flag. The Button's `loading={submitting}` (L1923) is a different symbol.
- **No new reads, writes or logging.** No added line matches `supabase`, `.from(`, `.rpc(`, `invoke`, `fetch`, `localStorage`, `AsyncStorage`, `console.` or `Toast.show`. The diff adds no `notifyBackendError` call and removes one emission: superseded `fetchItemsForVendor` errors. No server contract, RLS or authorization path changes. The staff subtree's direct-`supabase` carve-out (CLAUDE.md, spec 063) is unaffected.
- **Test file is clean.**
  - A grep for JWT prefixes, `service_role`, `sk_`, API keys, `secret`, `password`, `token`, `Bearer`, `EXPO_PUBLIC`, `process.env`, `SUPABASE_`, URLs and email addresses found no matches.
  - The fixtures are synthetic ids (`store-1`, `v-1`, `item-1`).
  - `supabase` and every network seam are `jest.mock`ed (L28-98), so the suite makes no network calls.
  - Run locally on the guarded tree: the 210 and 209 suites pass, 48 of 48 tests (18 new plus 30 from spec 209 unedited), with the file hash identical before and after the run.

### Process note (for the release-coordinator)
During this audit, `EODCount.tsx` was briefly seen in a mutated state: the `.finally` read `setItemsLoading(false);` with no `if (!cancelled)`, which is mutation M-finally. Within seconds it went back to the guarded version (md5 `b722607be2d53c87319602387a6b5541`, which matches `git diff`). This fits a parallel reviewer's mutation run. My findings and test run are against the guarded hash. Before staging, confirm that L944-946 reads `if (!cancelled) setItemsLoading(false);` and that the file matches that hash, or else re-diff it.

### Dependencies
No `package.json` / `package-lock.json` changes, so `npm audit` was skipped.

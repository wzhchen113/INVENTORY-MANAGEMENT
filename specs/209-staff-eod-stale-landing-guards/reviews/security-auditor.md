## Security audit for spec 209

Scope: the uncommitted diff to `src/screens/staff/screens/EODCount.tsx` (on top of spec 208 at `cb8603d`) and the new `src/screens/staff/screens/EODCount.staleLandings.spec209.test.tsx`. The change is frontend-only. There is no migration, RPC, edge function, RLS, `config.toml` or `src/lib/db.ts` change. Line numbers below refer to the working tree.

### Critical (BLOCKS merge)
- None.

### High (must fix before deploy)
- None.

### Medium
- None.

### Low
- `src/screens/staff/screens/EODCount.tsx:878-929`: residual stale-landing path. This is pre-existing, not introduced by this spec, and already tracked as FU-1. The vendor item-load effect still has no cancel flag. Its `.then` (`setItems`, `setExisting`, `seedFromExisting`) and its `.finally(() => setLoading(false))` at L929 always land.
  - After a fast vendor switch A → B, or a Today/Yesterday flip, a late response for the old scope can put A's items and seeded counts into B's view.
  - If the user then presses Submit, the payload is built from that view (L1101-1122 and L1222-1227). So A's item ids and values would be written under `vendor_id` B, or under the other count date.
  - This is the only remaining path I found that can show or submit one vendor's or date's state in another's context.
  - It is not a tenant leak or a privilege issue. The read runs under the caller's own session and RLS. `staff_submit_eod` still gates on `auth_can_see_store(p_store_id)` and drops item ids that are not at that store (`supabase/migrations/20261110130000_staff_eod_skip_unknown_items.sql:178`, `:271`). Under spec 102, the on-hand write only applies to entries whose item is linked to `p_vendor_id`.
  - The cross-store variant is not reachable from the UI, because the store switch unmounts the screen.
  - It needs a slow read, a switch, and a submit made without noticing the wrong prefill (a seeded `existing` also locks the screen, so Edit would be needed first).
  - Recommendation: give FU-1 priority as the next spec in this series. Add a `cancelled` flag to the `Promise.all` landings, the same shape as L830-849. No action is needed for spec 209.

### Verified (no finding)
- **Spec 208 Low #1 (vendor-list load has no cancel guard) is closed.**
  - `let cancelled = false` now sits at the top of the effect (L830) and is shared by both reads.
  - `.then` (L837), `.catch` (L842) and `.finally` (L848) all check it. A superseded run can no longer overwrite `vendors` or `selectedVendorId`, clear `loading`, or fire `notifyBackendError('fetchVendorsForToday', …)`.
  - The cleanup runs on every `[activeStore, countDate, countIso]` change and on unmount (L857-860).
  - The current-run error path is unchanged, so real failures still report.
  - Proven by the R6-then, R6-catch and R6-finally mutation rows (AC-15 to AC-18).
- **Spec 208 Low #2 (reconcile union folds the old scope's ids into the new set) is closed.** The union at L1285 is gated by `chipSetCurrent()`, which compares the committed (store id, count date) against the values captured at submit time. A store or date change during the reconcile now drops the merge. A vendor-only change still applies it, as R3 requires. Proven by G6 (AC-7) and K1/K2.
- **The other submit-path landings are scoped correctly.**
  - Optimistic adds (L1258, L1349): `chipSetCurrent`.
  - Synthesized and queued `existing` / seeds / `setEditing(false)` (L1259, L1350): `vendorCurrent`.
  - Refetch `setExisting(fresh)` (L1273): `vendorCurrent`.
  - Trailing `setEditing(false)` (L1286): `vendorCurrent`.
  - Recount flags, search clear and keypad jump (L1170): `vendorCurrent`.
  - Forbidden banner (L1334): `storeCurrent`.
  - Borrow-source refresh (L1280): skipped on a store or date change. It can no longer bump `borrowReqRef` and replace the new scope's borrow sources with the old scope's.

  The predicates (L1054-1062) read `scopeRef.current` and `promptTokenRef.current` at landing time and compare them against `const`s captured before the first await. Nothing is cached across an await. `scopeRef` is updated in a `useLayoutEffect` (L467-469) keyed on the store id (not the object), the count date and the vendor. The spec 208 token term in `vendorCurrent` makes an A → B → A round trip count as a change, so a lock is never written onto a re-entered vendor (AC-14, K3).
- **Nothing new is written, and nothing is redirected.** The submit payload (`store_id`, `date`, `vendor_id`, `entries`) is unchanged and still comes from the render where Submit was pressed. After a clean stock check with a scope change, the write still goes ahead for the vendor, store and date the user pressed Submit on (R4, AC-12). That matches today's behaviour and is not a new authorization path. The server still gates on the store.
- **No new data reads or writes.**
  - None of the added lines matches `supabase`, `.from(`, `.rpc(`, `invoke`, `fetch`, `localStorage`, `AsyncStorage` or `setItem`.
  - The one changed call, `loadBorrowSources` at L1280, existed before and is now conditional, so it can only run less often.
  - No call was removed except as part of being wrapped.
  - The only render change is `testID="eod-loading-pane"` at L1781, a static string.
- **No new logging.** The diff adds no `console.*` or `notifyBackendError` call. It removes one emission: superseded `fetchVendorsForToday` errors no longer log. Every `Toast.show` payload is unchanged.
- **Test file is clean.**
  - A grep for JWT prefixes, `service_role`, `sk_`, API keys, `secret`, `password`, `token`, `Bearer`, `EXPO_PUBLIC`, `process.env`, `SUPABASE_`, URLs and email addresses found no matches.
  - The fixtures are synthetic ids (`store-1`, `user-1`, `item-x`) plus vendor and store names that already appear in the spec 208 suite.
  - `supabase` and every network seam are `jest.mock`ed, so the suite makes no network calls.
  - I ran it locally: 30 / 30 pass.

### Dependencies
No `package.json` / `package-lock.json` changes, so `npm audit` was skipped.

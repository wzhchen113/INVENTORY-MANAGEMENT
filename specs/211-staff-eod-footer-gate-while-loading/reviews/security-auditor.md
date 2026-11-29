## Security audit for spec 211

Scope: frozen copies of `src/screens/staff/screens/EODCount.tsx`, pre-211 (md5 `b722607be2d53c87319602387a6b5541`, the 210 baseline) and post-211 (md5 `5a8af86a8f53d3e5d4b4d674b6e8fc89`), plus the new `src/screens/staff/screens/EODCount.footerGate.spec211.test.tsx`. The change is frontend-only. There is no migration, RPC, edge function, RLS, `config.toml`, `src/lib/db.ts` or `package.json` change. `staff_submit_eod` is unchanged. Line numbers refer to the post-211 copy.

`diff pre211 post211` shows exactly the three hunks listed in the implementation notes, and nothing else:
- H1: `if (listLoading) return;` at L1068, directly after the unchanged first guard (L1065).
- H2: `, listLoading` appended to the `onSubmit` deps (L1394).
- H3: a JSX comment (L1903-1904), Cancel `disabled={listLoading}` (L1912), Edit `disabled={listLoading}` (L1922), and Submit `disabled={items.length === 0 || forbidden || listLoading}` (L1929).

### Critical (BLOCKS merge)
- None.

### High (must fix before deploy)
- None.

### Medium
- None. The spec 210 pre-existing Medium ("Submit while loading", `specs/210-staff-eod-item-load-stale-guard/reviews/security-auditor.md`) is **closed** by H1 + H3. See "Verified" below.

### Low
- None. The spec 210 pre-existing Low (Edit and Cancel live during a load) is **closed** by H3.

### Verified (no finding)

**1. Nothing can submit, edit or cancel while `listLoading` is true.**
- **Submit has one caller.** `onSubmit` is referenced only at L1064 (definition), L1068 (the new check) and L1928 (the footer `onPress`). `submit(` is called only inside `onSubmit` (L1259-1260). The keypad sheet, the NO NEED toggle and the 208 next-vendor prompt write only to the count maps or start a vendor load. None of them reaches `submit`. The rows they act on are behind the pane while `listLoading` is true (L1803).
- **Submit has two layers.** The `disabled` term (L1929) blocks the press. `staff/components/Button.tsx` passes `disabled` to `Pressable` and `accessibilityState`. The early return (L1068) runs before any side effect. L1065 only reads state, and the 208/209 captures, the completeness gate's `setSearch`, `setPendingFocusId` and `Toast.show`, the stock check's `setSubmitting` and `fetchCurrentStock`, and `submit` all come after it. AC-6 (a) and (b) bypass `disabled` and prove the early return on both a counted and a blank fixture. M-submit-return turns them red.
- **Edit and Cancel are gated.** Edit (L1922) is the only UI route to EDITING. Every item-effect run starts with `setEditing(false)` (L890). So Cancel (L1912) mid-load is reachable only through an Edit press mid-load, and its gate is a second layer. AC-4 and AC-5 cover them, and M-edit and M-cancel each turn exactly their test red.
- **A submit that started before the switch is unaffected, and still consistent.** `onSubmit`'s payload (L1244-1249) pairs `activeStore`, `selectedVendorId`, `dayOffset`, `items` and the count maps from **one** render's closure. A switch made during the `fetchCurrentStock` or `submit` await cannot mix scopes into that payload. Its landings stay behind 209's `storeCurrent` / `chipSetCurrent` / `vendorCurrent`, which this spec does not touch.
- **The fixtures really write without the gates.** M-both (both Submit gates removed) leaks the exact wrong-scope payloads from the 210 Medium: `v-2` with `v-1`'s `item-1`; Yesterday's date with Today's counts; `store-2` with store-1's counts. So AC-1 to AC-3 test a live hazard, not a fixture that could never write.

**2. The gates cannot leave the footer permanently disabled.**
- `listLoading = loading || itemsLoading` (L414). Spec 211 adds no writer to either share.
- `loading` is cleared in the vendor-list effect's non-cancelled `.finally` (L855). A rejection goes through `.catch`, then `.finally`. A cancelled run is always followed by a newer run of the same effect.
- `itemsLoading` is cleared by the non-cancelled `.finally` (L946) or by the early branch when there is no store or vendor (L904). An empty or failed vendor list sets `selectedVendorId` to null, so it takes the early branch.
- `activeStore` null: the vendor-list effect returns without clearing `loading` (L833), but the screen renders the defensive empty state (L1431) and no footer. When a store is set again, the effect re-runs and settles.
- **A hung current read** keeps the footer inert until any vendor, date or store switch supersedes it (design §7 risk 3). That is fail-closed and recoverable. It has been true of the pane since 210, and it cannot be used to suppress anything server-side. supabase-js has no request timeout. That is pre-existing and not a 211 issue.
- The offline queue drain (`useEodSubmit`) is not gated by `listLoading`, so a slow list never blocks queued writes.
- Fail-closed is the right direction for this screen. A wrongly enabled footer is the integrity bug. A wrongly disabled one is only a delay.

**3. R6 (loaded-scope key) rejected; residual risk accepted. I agree.**
- The design's four conditions (§4) are correct. A wrong write needs all of these:
  - the schedule-landing commit (default priority, so its passive effects can trail a paint);
  - a different first vendor;
  - a (new scope, old vendor) item run that settled before the schedule;
  - an all-borrowed list, since any other list is either SUBMITTED_LOCKED or blank and stopped by the completeness gate;
  - a touch inside that frame.
- **The window is narrower than §4 states.** I checked the installed pressables:
  - **Native.** `Pressability` dispatches `onPress` at release from `this._config.onPress` (`node_modules/react-native/Libraries/Pressability/Pressability.js`, `_performTransitionSideEffects` RESPONDER_RELEASE branch). The press-in itself triggers a sync re-render (the staff `Button`'s style is a function of `pressed`). React flushes the pending passive effects before that render, so the `v-3` item effect runs at press-in and sets `itemsLoading`. By release, `usePressability` has re-configured with the re-memoized `onSubmit`, and the H1 check refuses. The H2 dep is what makes that closure current. In practice that edge is also masked by same-render churn (M-dep survived in jest, as predicted). The dep is still load-bearing on device, so it must not be "cleaned up".
  - **Web.** `react-native-web`'s `PressResponder.onClick` re-reads `disabled` from the current config at click time. Keyboard `keyup` dispatches the config's latest `onPress`.
  - **What remains** is a single-event activation, for example a screen-reader "activate" through the non-pointer `onClick` path at `Pressability.js:545`, delivered inside that one frame.
- **The worst case is unchanged.** Verbatim borrowed copies that passed the live stock check get recorded under the wrong vendor for the same store and date. On-hand does not change: the copies equal live stock, and spec 102 skips the on-hand write for off-vendor items. Edit or the admin EOD writer (spec 189) can repair the record. No authorization boundary is crossed.
- **Rejecting R6 is reasonable.** A guard that no jest test can observe would weaken the mutation-proven standard of 209-211. It would also put 211 lines inside 210's guarded `.then` / `.catch` bodies and complicate the separate commits. The design's rejection of the stateless `items[i].vendorId` check is also sound: existing fixtures pin `vendor_id`, so it would turn AC-9 red. It would also only be provable with a contrived fixture.
- Accepted as Low residual risk, the same as 210 §7 risk 2.

**4. No new reads, writes, logging or secrets.**
- No added line in the product diff matches `supabase`, `.from(`, `.rpc(`, `fetch`, `console.`, `Toast.show` or `notifyBackendError`. No error path is added or suppressed.
- The test file grep (JWT prefixes, `service_role`, `sk_`, API key, `secret`, `password`, `Bearer`, `EXPO_PUBLIC`, `process.env`, `SUPABASE_`, URLs, email addresses) found no matches.
- Every network seam is `jest.mock`ed (L28-98), and the fixtures are synthetic ids.
- I ran the 211 file locally: 13 / 13 pass. The live `EODCount.tsx` md5 was `5a8af86a…` both before and after the run, matching the frozen post-211 copy.

### Recommended follow-up: a server-side vendor-link check in `staff_submit_eod`. Rating: low value. Backlog it; do not open a "do soon" spec.

- **It does not close the worst variant.** The proposed check rejects or skips entries whose `item_id` has no `item_vendors` link to `p_vendor_id` at `p_store_id`. It covers the vendor-switch and store-change variants. It does **not** cover the date-flip variant, which spec 211 itself calls worse: same vendor, so every entry is linked. Design §4's claim that it "would close every client-side window" is too strong.
- **Its offline-queue benefit is small.** Queued payloads are captured from one render, so they are already scope-consistent. The check would only matter if a junction link changed between enqueue and drain. In that case it would drop a legitimate count, and it would need spec 199-style `skipped_item_ids` reporting, not a refusal.
- **It conflicts with a designed behaviour.** Spec 102 deliberately accepts off-vendor entries: they skip the on-hand write but are still audited (see the `staff_submit_eod` comment in `supabase/migrations/20261110130000_staff_eod_skip_unknown_items.sql`). Rejecting them reverses that contract and needs its own decision.
- **It is not a security control.** Any authenticated staff caller can already submit any vendor at a store they can see. The check adds integrity hardening against a buggy client, not an authorization boundary.
- **A better shape, if the owner wants server-side defense:**
  - Add an optimistic-concurrency token on replace. The client sends the `submission_id` it loaded as `existing`, or null. `staff_submit_eod` refuses to replace a stored submission for (store, date, vendor) when that id does not match.
  - This blocks the harmful outcome in **both** the vendor and the date variants: silently overwriting a kept business record (spec 186).
  - The idempotent replay path must stay unchanged. Queued payloads would carry the token they were built with.
  - It needs its own spec, migration and pgTAP track, and an admin-writer (spec 189) parity decision.
- Priority for either option: Low. Spec 211 removed the only realistic path, a tap during a visible spinner. What remains is the one-event residual above.

### Dependencies
No `package.json` / `package-lock.json` changes, so `npm audit` was skipped.

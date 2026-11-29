# Spec 209: Stale-landing guards on the staff EOD submit path and vendor-list load

Status: READY_FOR_REVIEW

Origin: requester bug-fix brief (coordinator, 2026-11-28), following spec 208. Spec 208's design §3 "Known pre-existing hazard" and the two Low findings in [specs/208-staff-eod-next-vendor-prompt/reviews/security-auditor.md](208-staff-eod-next-vendor-prompt/reviews/security-auditor.md) describe the bugs. The requester settled the scope, the in/out list and the test track. The PM recorded defaults for the remaining edge cases (see "Open questions resolved"). Line numbers point at [src/screens/staff/screens/EODCount.tsx](../src/screens/staff/screens/EODCount.tsx) as it stands in the working tree, which includes spec 208's uncommitted edits. They are pointers, not contracts.

## User story

As a staff member doing the end-of-day count, I want the screen to show only the state of the store, count date and vendor I am looking at now, even when I switch while a submit or a vendor-list load is still in flight, so that I never see another vendor's lock, another day's green chips, a cancelled Edit, or another store's vendor list.

## Current behavior (verified in the tree, 2026-11-28)

**Scopes.** The screen holds state at two scopes:
- **Chip-set scope = (store, count date).** `submittedVendorIds` (L375) drives the red/green chip dots for every vendor at once. The vendor-list load effect (L811-839) replaces it on a store or count-date change. It does **not** re-fetch it on a vendor-only switch.
- **Per-vendor scope = (store, count date, vendor).** `existing` (L365), `editing` (L371), the seeded input maps `caseCounts` / `unitCounts` / `noNeed` (L387-392), `recountIds` (L425), the keypad jump `pendingFocusId` (L400). The vendor item-load effect (L858-909) resets `editing` and `recountIds` and reloads `existing` and the seeds on every vendor change.

**Switching mid-submit is possible.** While `submitting` is true, the vendor chips (L1517) and the Today/Yesterday toggle (L1427) stay tappable. Only Submit itself is busy. The in-screen "switch store" control calls `setActiveStore(null)` (L1003), which swaps `StaffStack` to the store picker and unmounts `EODCount`. So an in-mount store change (A → B with the screen still mounted) is not reachable from today's UI. It is reachable through `useStaffStore.setState({ activeStore })`, which spec 208's tests already use, and the guard is required anyway as defense in depth.

**Bug 1: the submit path (`onSubmit`, L1023-1316) has unguarded post-await landings.** Every setter below runs after at least one `await` and can land on a scope the user has since left:

| # | Landing | Line | Runs after |
|---|---|---|---|
| L1 | Stock-check mismatch branch: `setRecountIds`, `setSearch('')`, `setPendingFocusId` | ~L1130-1141 | `await fetchCurrentStock` (all-borrowed submits only) |
| L2 | Optimistic `setSubmittedVendorIds(add)` (success / success-replay) | L1214 | `await submit` |
| L3 | Synthesized `setExisting(local)` + `seedOwnFromCopies()` (success / success-replay) | L1215-1220 | `await submit` |
| L4 | `setExisting(fresh)` | L1227 | `await fetchExistingSubmission` |
| L5 | `loadBorrowSources(activeStore.id, countIso)` | L1232 | `await fetchExistingSubmission` |
| L6 | Reconcile union `setSubmittedVendorIds(prev ∪ ids)` | L1237 | `await fetchSubmittedVendorIds` |
| L7 | Trailing `setEditing(false)` | L1238 | `await fetchSubmittedVendorIds` |
| L8 | `setSubmitTick(n + 1)` | L1240 | `await fetchSubmittedVendorIds` |
| L9 | Queued `setSubmittedVendorIds(add)` | L1296 | `await submit` |
| L10 | Queued `setExisting(queued)`, `seedOwnFromCopies()`, `setEditing(false)` | L1297-1303 | `await submit` |
| L11 | Forbidden `setForbidden(true)` | L1283 | `await submit` |
| L12 | Outcome toasts (stock-check, success, replay, queued, failed) | L1143, L1261, L1275, L1285, L1307 | the awaits above |
| L13 | `setSubmitting(false)` (stock-check `finally` and outer `finally`) | L1127, L1314 | the awaits above |
| L14 | Spec 208 `openNextVendorPrompt` | L1246-1255, L1273, L1281, L1305 | the awaits above (already guarded by `promptTokenRef`) |

Observable effects today, for example:
- A vendor switch during the refetch puts the old vendor's submission on the new vendor (locked, wrong prefill banner) via L4.
- A date switch during the reconcile folds today's submitted ids into yesterday's chip set via L6, so yesterday's chips go green.
- A vendor switch during the reconcile cancels an Edit the user started on the new vendor via L7.
- A date or store switch after the refetch makes L5 bump `borrowReqRef` and fetch the OLD scope's borrow sources. That drops the new scope's read, and the old rows are then filtered out at render by `deriveBorrowedEntries` (`src/screens/staff/lib/borrowedEntries.ts` L226-228). So the new scope's "Counted under …" rows disappear.
- L1 can flag a shared item for recount on the new vendor, clear its search, and open the keypad on it.

**Bug 2: the vendor-list load effect (L811-839) has no cancel flag on `fetchVendorsForToday`.** Its `.then` (`setVendors`, `setSelectedVendorId`), `.catch` (`notifyBackendError`, `setVendors([])`, `setSelectedVendorId(null)`) and `.finally` (`setLoading(false)`) always land. The `fetchSubmittedVendorIds` read beside it (L832-838) already has a `cancelled` flag. After a fast store change A → B or a Today/Yesterday flip, a late response for the old scope can overwrite `vendors` and `selectedVendorId`, show the old scope's error toast, or clear `loading` while the current scope's read is still in flight.

**Reference shape.** Spec 208's `promptTokenRef` (L383, bumped by the effect at L451-455, captured at L1027, compared at L1247) and the spec 200 `borrowReqRef` request token (L416, L845-855) are the existing stale-guard idioms.

## Requirements

- **R1. Definitions.** A landing is *stale for a scope* when the screen's current value for that scope differs, at landing time, from its value when the async work started:
  - chip-set scope (store id, count date);
  - per-vendor scope (store id, count date, selected vendor);
  - store scope (store id).
  "Count date" means the screen's count date (`countIso`), as captured when the work started.
- **R2. Submit-path landing rules.** Each landing in the Bug 1 table follows this table. "Apply" means it behaves exactly as today. "Drop" means it changes no state.

  | # | Scope | Vendor-only change | Count-date or store change |
  |---|---|---|---|
  | L1 recount flags, search clear, keypad jump | per-vendor | drop | drop |
  | L2 optimistic chip add | chip-set | **apply** | drop |
  | L3 synthesized existing + seeds | per-vendor | drop | drop |
  | L4 fresh existing | per-vendor | drop | drop |
  | L5 borrow-source refresh | chip-set (vendor-independent read) | apply (runs as today) | must not displace or replace the current scope's borrow sources |
  | L6 reconcile union | chip-set | **apply** | drop |
  | L7 trailing `setEditing(false)` | per-vendor | drop | drop |
  | L8 `setSubmitTick` | n/a | apply (safe, see R4) | apply (safe, see R4) |
  | L9 queued chip add | chip-set | **apply** | drop |
  | L10 queued existing, seeds, `setEditing(false)` | per-vendor | drop | drop |
  | L11 forbidden banner | store | apply | apply on a count-date change; drop on a store change |
  | L12 toasts | n/a | fire unchanged | fire unchanged |
  | L13 `setSubmitting(false)` | n/a | always runs | always runs |
  | L14 spec 208 prompt | unchanged | unchanged | unchanged |

  The architect may add mechanism, such as skipping a post-submit fetch whose result would be dropped. The observable results in this table must hold, and no landing may be left unguarded without a written justification in the design.
- **R3. The chip-set nuance.** The chip set belongs to (store, count date), not to the vendor. Example: the user submits vendor A, then switches to vendor B at the same store and date while the submit is in flight. A really was submitted (or queued), and A's chip must turn green. The load effect does not re-fetch submitted ids on a vendor-only switch, so dropping L2, L6 or L9 here would leave A red until a reload. That would be a regression. Per-vendor state (L1, L3, L4, L7, L10) must still be dropped, because it describes A and the screen now shows B.
- **R4. Landings that are safe as-is (justifications the design must keep or replace).**
  - **L8 `setSubmitTick`.** It only re-runs the yesterday-incomplete effect (L792-808), which reads for the current `activeStore`. At worst that is one extra read for the current scope.
  - **L12 toasts.** A toast reports the outcome of the write the user pressed Submit on. That outcome is true whatever the screen shows now. Spec 208 and spec 199 tests pin their payloads with `toEqual`. They fire exactly as today.
  - **L13 `setSubmitting(false)`.** `submitting` is a screen-wide busy flag that blocks a second concurrent submit. It must always reset, or Submit stays stuck on the new scope.
  - **The write itself.** When the scope changes during the stock check (L1) and the check is clean, the write for the vendor, store and date the user pressed Submit on still goes ahead, exactly as today. Only its post-await landings follow R2.
- **R5. Round trips.**
  - **Chip set.** If the screen is back on the submit's (store, count date) when L2, L6 or L9 lands (for example Today → Yesterday → Today, or A → B → A), the chip update applies. Today it applies, so a stricter "any change drops it" token here would leave a submitted vendor red. That counts as a regression.
  - **Per-vendor state.** For a vendor round trip (A → B → A before the landing), the architect decides between applying and dropping. Whichever is chosen, the design records it and one test pins it.
- **R6. Vendor-list load (Bug 2).** Only the most recent run of the vendor-list load effect may land. A response, rejection or `finally` from a superseded run (store or count-date change) must not change `vendors`, `selectedVendorId` or `loading`, and must not call `notifyBackendError` (PM default: an error for a scope the user has left is noise, and the current run reports its own failure). The non-stale path is unchanged: a current failure still calls `notifyBackendError('fetchVendorsForToday', err)` and empties the list. The existing `fetchSubmittedVendorIds` cancel flag beside it is unchanged.
- **R7. Non-racing behavior is unchanged.** With no switch during the awaits, every outcome behaves exactly as today:
  - `success` and `success-replay` lock (SUBMITTED_LOCKED), turn the chip green, refine `existing` from the refetch, refresh borrow sources, reconcile the chip set by union, and bump `submitTick`;
  - a rejected refetch keeps the synthesized lock;
  - the union never wipes the optimistic green, even when the reconcile degrades to an empty set;
  - `queued` locks locally and turns the chip green with no reconcile, leaving the wells as entered;
  - `forbidden` shows the banner;
  - `failed` shows the error toast and stays unlocked;
  - an EDITING re-submit returns to SUBMITTED_LOCKED.
- **R8. Spec 208 is unchanged.** The prompt's behavior, its `promptTokenRef` semantics (a vendor, date or store change during the submit suppresses the prompt; an equal replacement store object does not), its UI and its tests stay as they are. This spec builds on 208's edits and must not undo, rename or restyle them. The architect may reuse 208's token or add separate guards.
- **R9. Frontend only.** No migration, RPC, edge function, RLS, `config.toml`, `src/lib/db.ts` or admin-store change. The change stays inside the `src/screens/staff/` carve-out.

## Acceptance criteria

All criteria are jest tests in the existing `EODCount` mock harness (mocked `useEodSubmit`, the `supabase.from` result stack, and the `submittedStatus`, `borrowSources`, `yesterdayStatus`, `stockCheck` and `notifyBackendError` seams; see [EODCount.nextVendor.spec208.test.tsx](../src/screens/staff/screens/EODCount.nextVendor.spec208.test.tsx) and [EODCount.borrowed.spec200.test.tsx](../src/screens/staff/screens/EODCount.borrowed.spec200.test.tsx)). A new file such as `EODCount.staleLandings.spec209.test.tsx` is expected.

Each racing test holds the relevant await on a deferred promise, makes the switch, then resolves the promise inside `act` and lets the remaining work settle. The relevant awaits are `mockSubmit`, `mockSubmittedVendorIds`, `mockFetchCurrentStock`, or a deferred entry in the `supabase.from` result stack for `fetchExistingSubmission` / `fetchVendorsForToday`. The harness may be extended to accept a deferred result-stack entry, but existing fixtures must keep their meaning.

Unless stated otherwise:
- two vendors are scheduled, `v-1` (Sysco, item `item-1`) and `v-2` (US Foods, item `item-2`);
- `v-1` is selected and counted, then Submit is pressed;
- "UNSUBMITTED" means the Submit button shows, with no Edit button and no `eod-prefill-banner`;
- "green" / "red" means `eod-vendor-status-<id>` carries `t('eod.status.submitted')` / `t('eod.status.outstanding')`.

**Submit path: vendor-only switch (chip set applies, per-vendor state drops)**
- [ ] **AC-1 (switch during the write, success).** Hold `submit`. Tap `vendor-chip-v-2`, wait for `item-2`'s row, and enter `7` on `item-2`. Resolve `{ kind: 'success' }`. Let the refetch resolve, and let the reconcile resolve an **empty** Set. After settling:
  - `v-2` is selected and UNSUBMITTED, and `item-2`'s units well still shows `7`;
  - `v-1` is green (from the optimistic add, R3) and `v-2` is red;
  - no `eod-next-vendor-sheet` is shown;
  - `Toast.show` was called once with the unchanged success payload;
  - Submit is not busy;
  - `fetchBorrowSources` was called with `(STORE, today)` after the write (L5 still runs on a vendor-only change).
- [ ] **AC-2 (switch during the refetch).** `submit` resolves `success`. Hold the post-submit `fetchExistingSubmission`, then tap `v-2` (no existing submission). Resolve the held refetch with a `v-1` submission row. `v-2` is UNSUBMITTED, has no `eod-prefill-banner`, and its well is blank. `v-1` is green.
- [ ] **AC-3 (switch during the reconcile: Edit survives, chips still reconcile).** The load-time `fetchSubmittedVendorIds` resolves `{v-2}`, and `v-2` has an existing submission. Submit `v-1` with `success` and hold the reconcile. Tap `v-2` (SUBMITTED_LOCKED), press Edit (EDITING, Cancel visible). Resolve the reconcile with `{v-1, v-2}`. `v-2` is still EDITING: Cancel shows, and tapping a well opens the keypad. `v-1` and `v-2` are both green.
- [ ] **AC-4 (switch during the write, queued).** Hold `submit`, tap `v-2`, resolve `{ kind: 'queued', client_uuid: 'q-1' }`. `v-1` is green. `v-2` is UNSUBMITTED with its own (blank) well. The queued toast fired unchanged. No prompt is shown.
- [ ] **AC-5 (switch during the write, forbidden).** Hold `submit`, tap `v-2`, resolve `{ kind: 'forbidden' }`. The forbidden banner shows (L11 is store-scoped).

**Submit path: count-date switch (everything scope-bound drops)**
- [ ] **AC-6 (date switch during the write).** Hold `submit`. Press `eod-date-yesterday`. Yesterday's load resolves vendors `[v-1, v-2]`, ids `{}`, and `v-1`'s items with no existing submission. Resolve `success`. The refetch returns a `v-1` row, and the reconcile resolves `{v-1}`. On Yesterday:
  - `v-1` and `v-2` are red;
  - `v-1` is UNSUBMITTED;
  - no prompt is shown;
  - the success toast fired once, unchanged.
- [ ] **AC-7 (date switch during the reconcile: no fold, Edit survives).** `submit` resolves `success` and the refetch resolves. Hold the reconcile. Press Yesterday. Yesterday's load resolves ids `{v-1}`, and `v-1` has an existing yesterday submission (SUBMITTED_LOCKED). Press Edit. Resolve the reconcile with `{v-1, v-2}`. On Yesterday, `v-1` is green (from its own load), `v-2` is **red** (today's ids are not folded in), and `v-1` is still EDITING.
- [ ] **AC-8 (date switch during the write, queued).** Hold `submit`, press Yesterday, resolve `queued`. On Yesterday, `v-1` is red and UNSUBMITTED. The queued toast fired unchanged.
- [ ] **AC-9 (borrow sources are not displaced).** Set up on the spec 200 shape. `v-1` and `v-2` share an item. Yesterday's `fetchBorrowSources` returns a submitted `v-2` source for the shared item, so on Yesterday `v-1`'s shared row shows `t('eod.borrowed.countedUnder', { vendor: 'US Foods' })`. Hold `submit` on Today, press Yesterday, and wait for that label. Then resolve `success` and let the refetch and reconcile settle. The label still shows.

**Submit path: store change (in-mount, via `useStaffStore.setState`)**
- [ ] **AC-10 (store change during the write).** Hold `submit`, then `act(() => useStaffStore.setState({ activeStore: { id: 'store-2', … } }))`. Store-2's schedule is `[v-1, v-2]`, with ids `{}` and no existing submission. Resolve `success`, and let the reconcile resolve `{v-1}`. On store-2:
  - `v-1` and `v-2` are red;
  - `v-1` is UNSUBMITTED;
  - no prompt is shown.
  A second arm resolves `forbidden` instead: no forbidden banner shows on store-2.

**Submit path: stock check (all-borrowed submits)**
- [ ] **AC-11 (vendor switch during the stock check, mismatch).** Use the spec 200 all-borrowed shape: `v-2`'s only item is borrowed from a `v-1` source. Hold `mockFetchCurrentStock`, press Submit on `v-2`, then tap `v-1` (whose list includes the shared item) and type a search term. Resolve the stock read with a different on-hand. Then:
  - `submit` was not called;
  - the stock-changed toast fired with its unchanged payload;
  - on `v-1`, no row shows `t('eod.borrowed.stockChanged')`, the keypad sheet is not open, and the search term is unchanged.
- [ ] **AC-12 (vendor switch during the stock check, clean).** Same setup, but the stock read matches. `submit` is called once with `vendor_id: 'v-2'` and the borrowed copies (R4: the write goes ahead). After it resolves `success`, `v-2` is green and `v-1` is UNSUBMITTED with its own values.

**Round trips**
- [ ] **AC-13 (chip-set round trip applies).** Hold `submit` on Today, press Yesterday (it loads), then press Today. Today's reload resolves ids `{}`. Resolve `success`, and let the reconcile resolve `{}`. On Today, `v-1` is green (R5).
- [ ] **AC-14 (per-vendor round trip).** Hold `submit` on `v-1`, tap `v-2`, then tap `v-1`, then resolve `success`. The test pins whichever per-vendor behavior the design chose for R5 (applied: `v-1` SUBMITTED_LOCKED; or dropped: `v-1` as its own reload left it). `v-1` is green in both cases.

**Vendor-list load (Bug 2)**
- [ ] **AC-15 (store change, late old-store response).** Hold store-1's `order_schedule` read. Switch to store-2, whose read resolves `[v-3, v-4]` with `v-3`'s items. Then resolve store-1's held read with `[v-1, v-2]`. After settling:
  - only `vendor-chip-v-3` and `vendor-chip-v-4` render;
  - `v-3` is selected;
  - `item-3`'s row renders.
- [ ] **AC-16 (date flip, late old-date response).** Hold Today's schedule read. Press Yesterday, whose read resolves `[v-3, v-4]`. Then resolve Today's read late with `[v-1, v-2]`. Yesterday's chips (`v-3`, `v-4`) render, and `v-3` is selected.
- [ ] **AC-17 (late rejection is silent).** Hold store-1's read. Switch to store-2, whose read resolves `[v-3, v-4]`. Then reject store-1's read. Store-2's chips remain, `v-3` is selected, and `mockNotify` was not called with `'fetchVendorsForToday'`.
- [ ] **AC-18 (late `finally` does not end the current load).** Hold both store-1's and store-2's reads. Switch to store-2, then resolve store-1's. The loading pane still shows: no vendor chips and no `eod.vendor.noneToday` text render. The architect may add a `testID` to the loading pane at L1726 for this. Then resolve store-2's read, and its chips render.
- [ ] **AC-19 (current failure still reports).** The current schedule read rejects. `mockNotify` is called with `('fetchVendorsForToday', err)`, no chips render, and the `eod.vendor.noneToday` text shows.

**Non-racing regression (R7, R8)**
- [ ] **AC-20 (outcomes unchanged).** Each of these has a passing test, either existing or new:
  - (a) `success` locks (Edit shows), turns `v-1` green and shows `eod-prefill-banner`;
  - (b) `success-replay` locks the same way;
  - (c) `success` with the refetch rejected keeps the synthesized lock (Edit shows, `v-1` green);
  - (d) `success` with the reconcile resolving `{}` leaves `v-1` green;
  - (e) `success` with the reconcile resolving `{v-1, v-2}` turns both green;
  - (f) `queued` locks and turns the chip green, with the wells not cleared;
  - (g) `forbidden` shows the banner and stays unlocked;
  - (h) `failed` shows the error toast, stays unlocked, and leaves the chip red;
  - (i) an EDITING re-submit returns to SUBMITTED_LOCKED;
  - (j) after a confirmed submit, `fetchBorrowSources` and `fetchYesterdayIncomplete` are each called again.
  Items (c), (d) and (e) are not pinned by an existing test today and need new arms.
- [ ] **AC-21 (spec 208 unchanged).** [EODCount.nextVendor.spec208.test.tsx](../src/screens/staff/screens/EODCount.nextVendor.spec208.test.tsx) passes. Its assertions are not edited, weakened or removed. Harness-only edits are allowed if the AC intro's deferred result-stack extension needs them.
- [ ] **AC-22 (each guard is proven).** Every guarded landing in R2 (L1, L3, L4, L5, L6 on a date/store change, L7, L9 on a date/store change, L10, L11 on a store change) and the R6 guard has at least one test above that fails when that guard alone is removed. The implementation notes record this mutation check, landing by landing, as spec 208's notes did.
- [ ] **AC-23 (gates).**
  - The existing suites stay green: [EODCount.test.tsx](../src/screens/staff/screens/EODCount.test.tsx), `EODCount.borrowed.spec200.test.tsx`, `EODCount.noNeed.spec172.test.tsx` and `EODCount.nextVendor.spec208.test.tsx`.
  - Full `npx jest` (not a subset), `npm run typecheck` (`tsc --noEmit`) and `npm run typecheck:test` (`tsc -p tsconfig.test.json --noEmit`) pass.

## In scope

- Stale guards for every post-await landing in `onSubmit` (Bug 1 table, L1 to L13), per R2 to R5.
- A cancel guard for the `fetchVendorsForToday` landings in the vendor-list load effect (Bug 2), per R6.
- Small harness extensions to the EODCount test mocks (a deferred result-stack entry), and the new test file.
- Optional: a `testID` on the loading pane (AC-18).

## Out of scope (explicitly)

- **FU-1 (recommended follow-up, high value): the vendor item-load effect (L857-909).** `Promise.all([fetchItemsForVendor, fetchExistingSubmission, fetchUpdatedItemIds])` has no cancel flag. After a fast vendor switch A → B (or a date or store change), a late vendor-A response can seed A's `items`, `existing` and input maps into B's view, and can clear `loading` early. This is the same bug class, but the requester enumerated only the two bugs above. It also interacts with R5's per-vendor round trip, so the follow-up should revisit AC-14.
- **FU-2: Spec 208's own Should-fix / Nit review items** in [specs/208-staff-eod-next-vendor-prompt/reviews/](208-staff-eod-next-vendor-prompt/reviews/). They belong to 208's release decision.
- **FU-3 (low): load-effect replace vs. submit-path add.** The vendor-list effect's `setSubmittedVendorIds(ids)` replaces the set. If that read lands after a same-scope optimistic add, it can wipe the add until the reconcile union restores it. This is pre-existing, and not one of the two enumerated bugs.
- **The midnight `dateIso` / `countIso` split.** The write and reconcile use the submit-time date, while the chips use the screen's date. Spec 208 already accepted this, and this spec does not change it.
- **Changing what is written, or blocking chip / date taps during a submit.** The fix guards the landings and does not disable switching.
- **Store-picker flow changes.** The in-screen store switch still unmounts the screen. The store guard is defense in depth.
- **Backend, schema, RPC, edge function, RLS and realtime.** None are needed.
- **`app.json` identity.** Not touched.

## Open questions resolved

- Q: Which bugs are in scope? → A: The submit path's post-await landings, and the `fetchVendorsForToday` landings in the vendor-list effect. The item-load effect is a follow-up (FU-1). (Requester.)
- Q: Should a chip-set update survive a vendor-only switch? → A: Yes. The chip set is keyed by (store, count date), and dropping it would leave a really-submitted vendor red until a reload (R3). Per-vendor state drops. (Requester.)
- Q: Backend changes? → A: None. Frontend only, inside the staff carve-out. (Requester.)
- Q: Test track and done-definition? → A: jest in the existing EODCount harness with deferred promises, one test per racing landing plus non-racing regression, full `npx jest`, `typecheck`, `typecheck:test`. (Requester.)
- Q: If the scope changes during the stock check and the check is clean, does the write still go ahead? → A: Yes, unchanged. The user pressed Submit on that vendor, and the copies were verified (R4). (PM default.)
- Q: Do outcome toasts still fire after a switch? → A: Yes, unchanged. They report the write the user pressed, and their payloads are pinned by specs 199 and 208 (R4). (PM default.)
- Q: What scope does the forbidden banner have? → A: Store. It survives a vendor or count-date change and drops on a store change (R2 L11). (PM default; `forbidden` comes from the store gate in `useEodSubmit`.)
- Q: Does a stale vendor-list rejection still toast? → A: No. A superseded run changes nothing, and the current run reports its own failure (R6). (PM default.)
- Q: What happens on a round trip (switch away and back before the landing)? → A: Chip-set updates apply, to avoid regressing a submitted vendor to red (R5, AC-13). The per-vendor round trip is the architect's call, pinned by AC-14. (PM default.)
- Q: An in-mount store change isn't reachable from today's UI. Do we still guard it? → A: Yes, as defense in depth, tested through `useStaffStore.setState` the way spec 208's tests do. (PM default, per the requester's "keyed on store id".)

No question is left open.

## Dependencies

- Spec 208 (uncommitted, READY_FOR_REVIEW): `promptTokenRef`, the next-vendor prompt, and its test harness. Spec 209 builds on those working-tree edits. If 208's edits change before 209 is built, the line refs here move with them.
- Spec 200: borrow sources (`borrowReqRef`, `loadBorrowSources`, `deriveBorrowedEntries`), the all-borrowed stock check and recount flags.
- Spec 129: the submit / lock / edit state machine and the per-vendor chip set.
- Spec 199: skipped-items toast payload (pinned).
- Specs 062 / 063: the staff EOD screen and the `src/screens/staff/` carve-out.

## Project-specific notes

- **Cmd UI section / legacy.** None. This is the staff surface, [src/screens/staff/screens/EODCount.tsx](../src/screens/staff/screens/EODCount.tsx). No admin Cmd UI change.
- **Per-store or admin-global.** Per-store and per-count-date, inside the staff screen's existing scope. No new reads. RLS is unchanged.
- **Realtime channels touched.** None. The staff stack does not use realtime (spec 062).
- **Migrations needed.** No.
- **Edge functions touched.** None.
- **Web/native scope.** Both. The staff app ships on web and native, and the fix is plain React state logic with no platform-specific code.
- **Tests.** jest track only. No pgTAP, no shell smoke.
- **Risk: harness extension.** Deferring a `fetchExistingSubmission` or `order_schedule` read needs the shared `supabase.from` result stack to accept a deferred entry. Keep the existing entries' meaning so the four existing suites need no fixture edits.
- **Risk: interaction with 208's token.** 208's effect bumps `promptTokenRef` on any vendor change, but R3 needs the chip set to survive a vendor-only change. Reusing that token unchanged for L2, L6 or L9 would break AC-1, AC-3 and AC-4. The architect picks the keying.
- **Risk: full jest, not a subset.** Behavior changes in this screen have turned `main` red before through suites outside the obvious file. Run full `npx jest`.

## Backend design

Architect, 2026-11-28. Line numbers point at [src/screens/staff/screens/EODCount.tsx](../src/screens/staff/screens/EODCount.tsx) as it stands in the tree today, with spec 208's edits included (the git snapshot shows them committed in `cb8603d`; the file has no further working-tree edits). They are pointers, not contracts.

### 0. Scope check: no backend impact

- **Data model / migrations.** None. No migration file.
- **RLS.** None. No new reads. Every read in this spec already exists and runs under the staff session.
- **API contract.** None. No new PostgREST call and no RPC. `staff_submit_eod` (via `useEodSubmit`) is unchanged.
- **Edge functions.** None. `config.toml` is unchanged.
- **`src/lib/db.ts`.** Untouched. The change stays inside the documented `src/screens/staff/` carve-out.
- **Realtime.** None. The staff stack does not subscribe (spec 062). `supabase_realtime` membership is unchanged, so no `docker restart supabase_realtime_imr-inventory` step is needed.
- **Admin store (`src/store/useStore.ts`) and `useStaffStore`.** Untouched. All the state involved is screen-local React state in `EODCount`. The optimistic-then-revert pattern does not apply, and the staff `notifyBackendError` call sites keep their arguments.

The change touches one screen file and adds one new test file.

### 1. Guard mechanism: one committed-scope ref plus 208's token

Two mechanisms, because the two scopes need different round-trip behaviour:
- The **chip set** must apply on a same-scope round trip (R5, AC-13). That needs a **value comparison**: the start-of-work (store, count date) against the current one.
- **Per-vendor state** drops on a round trip (decision in §3). That needs a **generation token**. Spec 208's `promptTokenRef` is already exactly that: it is bumped on every change of `[activeStoreId, countIso, selectedVendorId]` (L451-455), keyed on the store id rather than the object, and captured at L1027.

**1a. New ref, `scopeRef`, holding the last committed scope.** Declare it next to `promptTokenRef` (L383):

```
// pseudocode
const scopeRef = useRef<{ storeId: string | undefined; countIso: string; vendorId: string | null }>(
  { storeId: activeStoreId, countIso, vendorId: selectedVendorId },
);
useLayoutEffect(() => {
  scopeRef.current = { storeId: activeStoreId, countIso, vendorId: selectedVendorId };
}, [activeStoreId, countIso, selectedVendorId]);
```

- Put it directly after spec 208's token effect (after L455), as its own hook. **Do not edit 208's effect body** (R8). `activeStoreId` (L451) is already in scope. Note that `useRef`'s initial value is only read on the first render, and it matches that render.
- **Why `useLayoutEffect` and not a plain `useEffect`** (this is the first `useLayoutEffect` in `src/`, so it needs a reason). Layout effects run synchronously inside the commit, so the ref equals the committed scope whenever any non-render JS runs. That includes the promise continuations that perform the landings. A passive effect is also flushed synchronously after a SyncLane commit, and every scope change on this screen is SyncLane today: chip and date presses are discrete events, and `useStaffStore` updates go through `useSyncExternalStore`. So a plain `useEffect` would work in practice, but only because of a React scheduling detail. The layout effect makes it a guarantee. There is no SSR concern: the web build is `expo export --platform web` with no `web.output` in `app.json`, so it is a client-only SPA and `useLayoutEffect` does not emit the server-render warning.
- **The render-commit window, and why it does not matter.** One window remains: a scope setter has been called, but React has not rendered yet. This can happen only when the update is flushed from a microtask, for example a `useStaffStore.setState` outside a React event (not reachable from the UI). A landing that runs in that window sees the old scope in both the ref and React state, so it applies, and it is batched into the same commit as the scope change. That commit's own effects then supersede it. The vendor-list effect replaces `submittedVendorIds` and resets `forbidden`. The item-load effect resets `editing` and `recountIds` and reloads `existing` and the seeds. So the worst case is a transient flash that heals when those reads land, which matches today's behaviour. Accepted.
- **No stale closure.** Each check reads `scopeRef.current` / `promptTokenRef.current` when it is called, at landing time. The values it compares against are `const`s captured from `onSubmit`'s own closure, which is the render the user pressed Submit on. `onSubmit` already depends on `activeStore`, `countIso` and `selectedVendorId`, so those captures are always that render's values. No new `useCallback` deps are needed, because refs are not deps.

**1b. Three predicates, defined in `onSubmit`** right after the existing `const promptToken = promptTokenRef.current;` (L1027), which is before every await:

```
// pseudocode
const startStoreId = activeStore.id;
const startCountIso = countIso;
const startVendorId = selectedVendorId;
const storeCurrent   = () => scopeRef.current.storeId === startStoreId;
const chipSetCurrent = () => storeCurrent() && scopeRef.current.countIso === startCountIso;
const vendorCurrent  = () =>
  chipSetCurrent() &&
  scopeRef.current.vendorId === startVendorId &&
  promptTokenRef.current === promptToken;        // round trip counts as a change (§3)
```

- The nesting follows the scopes: vendor ⊂ chip set ⊂ store.
- The `vendorId` value term closes the same timing question as §1a for a vendor-only change. The token term exists only to make an A → B → A round trip count as a change.
- `startCountIso` is the screen's `countIso`, as R1 requires, not the submit-time `dateIso`. The midnight split stays out of scope.
- Leave `promptToken` and `openNextVendorPrompt` (L1246-1255) exactly as they are. Spec 208's prompt guard stays token-only (R8, L14).

### 2. Where each check goes (Bug 1, landing by landing)

Every check runs at the landing, after the await it follows. Do not cache a predicate's result in a local before an await. The reads stay as they are: the refetch and the reconcile are still issued when the scope is stale, so AC-6's "the refetch returns … the reconcile resolves …" fixtures keep their order. The one exception is L5, whose call is itself the landing.

| # | Change at the site | Guard |
|---|---|---|
| L1 | Stock-mismatch branch (L1130-1141): wrap `setRecountIds(...)`, `if (search.trim()) setSearch('')` and `setPendingFocusId(...)` in `if (vendorCurrent()) { … }`. The `Toast.show` and the `return` stay outside, unchanged. | `vendorCurrent` |
| L2 | `enterLockedAfterWrite`, first line (L1214): `if (chipSetCurrent()) setSubmittedVendorIds(add)`. | `chipSetCurrent` |
| L3 | L1215-1220: wrap the synthesized `setExisting({ '(local)' … })` and `seedOwnFromCopies()` in one `if (vendorCurrent()) { … }`. | `vendorCurrent` |
| L4 | L1227: `if (fresh && vendorCurrent()) setExisting(fresh)`. The `catch` stays as it is. | `vendorCurrent` |
| L5 | L1232: `if (chipSetCurrent()) loadBorrowSources(activeStore.id, countIso)`. When it is skipped, the new scope's own read (issued by the item-load effect for the new scope) is left alone and lands normally. On a vendor-only change it runs as today (R2). | `chipSetCurrent` (skip the call) |
| L6 | L1237: `if (chipSetCurrent()) setSubmittedVendorIds(union)`. | `chipSetCurrent` |
| L7 | L1238: `if (vendorCurrent()) setEditing(false)`. | `vendorCurrent` |
| L8 | L1240 `setSubmitTick`: **unguarded**, R4 justification kept. It only re-runs the yesterday-incomplete read for the current `activeStore` (L792-808), which has its own `cancelled` flag. | none |
| L9 | Queued branch (L1296): `if (chipSetCurrent()) setSubmittedVendorIds(add)`. | `chipSetCurrent` |
| L10 | L1297-1303: wrap `setExisting({ '(queued)' … })`, `seedOwnFromCopies()` and `setEditing(false)` in one `if (vendorCurrent()) { … }`. | `vendorCurrent` |
| L11 | L1283: `if (storeCurrent()) setForbidden(true)`. On a count-date change it still applies (R2). | `storeCurrent` |
| L12 | Every `Toast.show`: **unguarded and byte-identical** (R4). Do not restructure the payload objects. The spec 199 / 208 `toEqual` pins depend on them. | none |
| L13 | Both `setSubmitting(false)` calls (stock-check `finally` L1127, outer `finally` L1314) and the `setSubmitting(true)` at L1182: **unguarded** (R4). The write itself still goes ahead after a clean stock check (R4, AC-12). | none |
| L14 | `openNextVendorPrompt`: unchanged. | 208's token |

Non-racing behaviour (R7) is identical by construction. With no switch, all three predicates are `true` at every landing, so each guarded setter runs exactly as it does today, in the same order.

### 3. AC-14 decision: a per-vendor round trip is **dropped**

On A → B → A before the landing, the submit's per-vendor landings (L1, L3, L4, L7, L10) are dropped. The chip-set landings still apply (A goes green). AC-14 pins this result: after resolving `success`, with a refetch that returns a `v-1` row, `v-1` is **UNSUBMITTED** (Submit shows, no Edit, no `eod-prefill-banner`) and **green**.

Rationale. On the return to A, the item-load effect (L858-909, unguarded, FU-1) has already reset `editing` and `recountIds`, blanked the wells via `seedFromExisting(nextExisting)`, and started its own read of A's submission. That reload sets `existing` and the seed maps **together, from one server row**, so whatever lock it shows always matches its wells.

If the submit's landings were applied instead:
- L3 would set a synthesized `existing` on top of the wells the reload just blanked. For own-count and mixed writes, `seedOwnFromCopies` is a no-op, so the wells stay blank.
- L4 then refines only `existing`. It never re-seeds.

The result is SUBMITTED_LOCKED showing blank wells: a lock that disagrees with what was submitted. Which of the reload and L3/L4 lands last is not deterministic, so "applied" cannot guarantee a consistent lock.

"Dropped" never writes a lock from the submit path onto a re-entered vendor. Its worst case is a green chip over an UNSUBMITTED vendor, when A's reload read the server before the write committed. That is visibly inconsistent but recoverable: a re-entry reloads the vendor, or a re-submit is an idempotent upsert. It cannot show another submission's values as locked.

The choice still holds after FU-1. A cancel flag on the item-load effect cancels only *superseded* runs, and A's second reload is the current run, so it still races the submit's landings. FU-1 should keep this choice unless it also adds a "reload after write" path.

### 4. Bug 2: vendor-list load effect (L811-839)

Move the existing `let cancelled = false;` (L832) to the top of the effect body, right after `if (!activeStore) return;` and before `setLoading(true)`. Reuse the one flag for both reads:

```
// pseudocode
fetchVendorsForToday(...)
  .then((vs) => { if (cancelled) return; setVendors(vs); setSelectedVendorId(vs[0]?.id ?? null); })
  .catch((err) => { if (cancelled) return; notifyBackendError('fetchVendorsForToday', err); setVendors([]); setSelectedVendorId(null); })
  .finally(() => { if (!cancelled) setLoading(false); });
fetchSubmittedVendorIds(activeStore.id, countIso).then((ids) => { if (!cancelled) setSubmittedVendorIds(ids); });   // unchanged
return () => { cancelled = true; };   // unchanged
```

- The cleanup already runs on every change of `[activeStore, countDate, countIso]` and on unmount, so the most recent run is the only one that can land (R6).
- An equal replacement store object re-runs the effect (it is keyed on the object), which cancels the previous run. That is harmless, because the new run reports its own result.
- The current-run path is byte-identical, so AC-19 holds: `notifyBackendError('fetchVendorsForToday', err)`, an empty list, and `noneToday`.
- **`loading` is shared with the item-load effect.** AC-18 holds as written, because with store-1's schedule held, `selectedVendorId` stays `null` and the item-load effect takes its early branch (L865-874), which never touches `loading`. A variant exists: store-1 is fully loaded, then a switch to store-2 with store-2's schedule held. The item-load effect then re-runs for `(store-2, old vendor)` and its own `finally` clears `loading` early. That is FU-1 territory, so do not fix it here. **Do not** reset `selectedVendorId` at the start of the vendor-list effect either: spec 208's AC-6 / AC-13 fixtures rely on the item effect re-running with the old vendor.
- **AC-18 testID.** Add `testID="eod-loading-pane"` to the loading `View` at L1726. That is the only render change.

### 5. Tests

**New file: `src/screens/staff/screens/EODCount.staleLandings.spec209.test.tsx`** (this is the spec's name; the coordinator's `staleLanding` was only a suggestion). It holds AC-1 to AC-19 and the new AC-20 arms (c), (d), (e), plus (j) if no existing arm pins it. **No existing test file is edited.** Each EODCount suite has its own copy of the harness, so the deferred-entry extension lives only in the new file, and AC-21 holds with spec 208's file untouched.

**Harness.** Copy it from [EODCount.nextVendor.spec208.test.tsx](../src/screens/staff/screens/EODCount.nextVendor.spec208.test.tsx) L22-235 (the `deferred()`, `enterCount`, `settle`, `statusLabel` and `chipSelected` helpers). For AC-9 / AC-11 / AC-12, add the spec 200 helpers (`units`, a `source…` builder and the `mockStock` implementation) from [EODCount.borrowed.spec200.test.tsx](../src/screens/staff/screens/EODCount.borrowed.spec200.test.tsx) L143-234. Then make these changes:
- **Deferred result-stack entries.** Type the stack `Array<QueryResult | Promise<QueryResult>>`. In `mockQueryBuilder`:
  - `maybeSingle: () => Promise.resolve(entry)`. A promise entry is adopted as-is.
  - `then: (res, rej) => entry instanceof Promise ? entry.then(res, rej) : res(entry)`.

  Plain entries keep the synchronous `then` the other suites use, so their timing is identical. A "rejected" read is modelled the way PostgREST actually fails: resolve the deferred with `{ data: null, error: new Error('boom') }`. `fetchVendorsForToday` and `fetchExistingSubmission` then throw from their `if (error)` branches.
- **`fetchYesterdayIncomplete` as a `jest.fn`** (`mockYesterdayIncomplete`, as in [EODCount.test.tsx](../src/screens/staff/screens/EODCount.test.tsx) L99-102), so AC-20(j) can count its calls.
- **Holding each await.**
  - `submit`: `mockSubmit.mockImplementationOnce(() => d.promise)`.
  - The load-time vs reconcile `fetchSubmittedVendorIds` calls: `mockSubmittedVendorIds.mockResolvedValueOnce(...)` then `.mockImplementationOnce(() => d.promise)`, scripted in call order (the 208 pattern).
  - Stock check: `mockFetchCurrentStock.mockImplementationOnce(() => d.promise)`.
  - The post-submit refetch or an `order_schedule` read: a deferred stack entry.
  - Borrow sources: `mockFetchBorrowSources.mockImplementation((_s, iso) => …)` keyed on the ISO date (AC-9).
- **Stack order.** Effects call `supabase.from` in declaration order. On a store or date switch with a vendor still selected, the vendor-list effect reads `order_schedule` first, then the item-load effect reads items and then the existing submission. If the new schedule's `vendors[0]` differs from the selected vendor, there is one more items + existing pair after the schedule resolves. Spec 208's AC-6 / AC-13 fixture comments show the shape.
- **Store change.** `act(() => useStaffStore.setState({ activeStore: { id: 'store-2', name: 'Towson' } }))`, as in spec 208.
- **Racing order.** Wait for the switched-to scope to finish loading (for example `findByTestId('eod-well-item-2-units')`) **before** resolving the held submit-path await, so the unguarded item-load reload (FU-1) has landed first and the test isolates the submit-path guard.
- **Mutation-sensitivity notes per AC.** These are the assertions that make each guard provable (§6):
  - AC-2 asserts that `eod-prefill-banner` is absent on `v-2`.
  - AC-3 and AC-7 press a well after resolving, and assert that `eod-sheet-title` opens.
  - AC-11 asserts that no `eod-recount-<id>` exists, `eod-sheet-title` is absent, and `eod-search` keeps its value.
  - AC-1 counts `mockFetchBorrowSources` calls with `(STORE, today)` before and after the resolve.

**AC-20 mapping.** In the implementation notes, name the test that covers each of (a) to (j). New arms in the 209 file are required for (c) (refetch entry `{ data: null, error }` → Edit shows, `v-1` green), (d), (e), and any other item with no existing pin.

### 6. AC-22: prove every guard by mutation

For each row below:
1. Remove that one guard (or apply that one wrong keying) and leave everything else intact.
2. Run the 209 file and record which tests go red and the first assertion that failed.
3. Restore the guard.

After all rows are done and restored, run the full gates (AC-23) once on the final tree.

| ID | Mutation | Must fail |
|---|---|---|
| G1 | drop L1's `vendorCurrent` wrap | AC-11 |
| G2 | drop L2's `chipSetCurrent` (not in AC-22's list, but R2 guards it) | AC-6 or AC-10 |
| G3 | drop L3's wrap | AC-1 |
| G4 | drop L4's `vendorCurrent` | AC-2 |
| G5 | call L5 unconditionally | AC-9 |
| G6 | drop L6's `chipSetCurrent` | AC-7 |
| G7 | drop L7's `vendorCurrent` | AC-3 (and AC-7) |
| G9 | drop L9's `chipSetCurrent` | AC-8 |
| G10 | drop L10's wrap | AC-4 |
| G11 | drop L11's `storeCurrent` | AC-10 forbidden arm |
| R6-then | drop the `.then` cancel check | AC-15, AC-16 |
| R6-catch | drop the `.catch` cancel check | AC-17 |
| R6-finally | drop the `.finally` cancel check | AC-18 |
| K1 | key `chipSetCurrent` on `promptTokenRef` instead of values | AC-1, AC-3, AC-4 (R3) |
| K2 | key `chipSetCurrent` on a (store, date) generation token | AC-13 (R5) |
| K3 | drop the token term from `vendorCurrent` (value-only) | AC-14 (§3) |

**How to report.** Under `## Implementation notes`, add a `### AC-22 mutation check` table with one row per ID above and these columns: ID, landing, mutation, red test name(s), first failing assertion (one line), restored (yes). Then add a closing line saying the final tree has every guard and the full gates are green. This follows spec 208's notes, made per-landing. If a mutation turns nothing red, do not weaken the guard. Strengthen the test, and say so in the notes.

### 7. Risks and tradeoffs

- **Round-trip inconsistency (accepted, §3).** On an A → B → A switch during the write, A can show a green chip while UNSUBMITTED, if A's reload read the server before the write committed. AC-14 pins this. It is recoverable and never shows a wrong lock.
- **FU-1 is still open.** The item-load effect can still land a superseded vendor's `items`, `existing` and seeds, or clear `loading` early. These guards stop the *submit path* from causing that class of bug, but they do not stop the load path. The tests avoid relying on FU-1 by letting reloads settle first (§5).
- **FU-3 is unchanged.** A late same-scope load-effect `setSubmittedVendorIds(ids)` can still wipe an optimistic add until the union restores it.
- **Equal replacement store object during a submit.** This is the same scope by id, so per-vendor landings apply. But the object-keyed item-load effect re-runs, which allows the §3 blank-wells lock. It is reachable only by a `setActiveStore` with the same store while EODCount is mounted mid-submit, and no UI path does that today. Behaviour is unchanged from today. Accepted.
- **The pre-commit microtask window (§1a).** Possible only for scope changes flushed from a microtask. Any effect is transient and self-heals. Not reachable from the UI.
- **First `useLayoutEffect` in `src/`.** Justified in §1a. It is client-only on web, so no SSR warning.
- **Migration ordering, RLS gaps, publication changes, seed-data performance, edge-function cold start.** Not applicable: there is no backend change. The runtime cost is three ref comparisons per landing.
- **Full jest.** No existing suite races a switch against a submit, so none should change. Still run full `npx jest`, `npm run typecheck` and `npm run typecheck:test` (AC-23).

### 8. Files the developer is expected to touch

- `src/screens/staff/screens/EODCount.tsx`: the `useLayoutEffect` import, `scopeRef` and its layout effect, the three predicates in `onSubmit`, the §2 guards, the §4 cancel flag, and the loading-pane `testID`.
- `src/screens/staff/screens/EODCount.staleLandings.spec209.test.tsx` (new).
- `specs/209-staff-eod-stale-landing-guards.md`: Status, implementation notes with the AC-22 table and the AC-20 mapping, and `## Files changed`.

No other file. In particular, do not edit `EODCount.nextVendor.spec208.test.tsx` or any other existing test.

## Handoff
next_agent: frontend-developer
prompt: Implement against the design in this spec. After implementation,
  set Status: READY_FOR_REVIEW and list files changed under
  ## Files changed.
payload_paths:
  - specs/209-staff-eod-stale-landing-guards.md

## Implementation notes

Frontend developer, 2026-11-28. Built to the `## Backend design` exactly: the `scopeRef` + `useLayoutEffect` keying (§1a), the three predicates in `onSubmit` (§1b), the §2 placement table, the §3 "dropped" decision for AC-14, and the §4 cancel flag + `testID="eod-loading-pane"`. Spec 208's token effect body, `openNextVendorPrompt`, and every `Toast.show` payload are byte-identical. With no switch, all three predicates are `true` at every landing, so the non-racing flow runs the same setters in the same order (R7). No existing test file was edited (AC-21).

**One test strengthened beyond the AC text.** AC-3 uses three vendors (`v-1`, `v-2`, `v-3`), and the held reconcile resolves `{v-1, v-2, v-3}` with an extra assertion that `v-3` turns green. With only two vendors, `v-2` is already green from the load and `v-1` from the optimistic add (which lands before the switch). The union landing after a vendor-only switch would then be unobservable, and mutation K1 would not turn AC-3 red. The AC's own assertions are all kept.

**Harness.** This is a copy of spec 208's harness with the §5 extensions: the result stack accepts `Promise<QueryResult>` entries (adopted by `maybeSingle`; `then` chains them), `fetchYesterdayIncomplete` is a `jest.fn`, and the spec 200 `units` / `source` / borrowed-label helpers are added. A "rejected" PostgREST read is `{ data: null, error: new Error('boom') }`. Each racing test waits for the switched-to scope to finish loading (well rendered, `eod-loading-pane` gone, one macrotask flushed) before resolving the held await.

### AC-20 mapping

| Item | Covered by (209 file, `AC-20 non-racing outcomes` block) | Also pinned by an existing test |
|---|---|---|
| (a) success locks, green, pre-fill banner | `(a) success locks (Edit), turns v-1 green and shows the pre-fill banner` | `EODCount.test.tsx` "after a successful Submit: locks read-only, button becomes "Edit", chip green" (no banner pin) |
| (b) success-replay locks | `(b) success-replay locks the same way` | `EODCount.test.tsx` "shows "Already submitted" toast on success-replay" (toast only) |
| (c) refetch rejected keeps the lock | `(c) success with the refetch rejected keeps the synthesized lock` (new) | none |
| (d) reconcile `{}` keeps green | `(d) success with the reconcile resolving {} leaves v-1 green` (new) | none |
| (e) reconcile `{v-1, v-2}` both green | `(e) success with the reconcile resolving {v-1, v-2} turns both green` (new) | spec 208 AC-8 "another staffer counted v-2 meanwhile" (v-2 only) |
| (f) queued locks, green, wells kept | `(f) queued locks and turns the chip green; the wells are not cleared; no reconcile` | `EODCount.test.tsx` "queued (offline): optimistic lock + green, wells NOT cleared" |
| (g) forbidden banner, unlocked | `(g) forbidden shows the banner and stays unlocked` | `EODCount.test.tsx` "shows error banner on forbidden outcome"; spec 208 AC-4 forbidden |
| (h) failed toast, unlocked, red | `(h) failed shows the error toast, stays unlocked and leaves the chip red` | spec 208 AC-4 failed |
| (i) EDITING re-submit re-locks | `(i) an EDITING re-submit returns to SUBMITTED_LOCKED` | `EODCount.test.tsx` "Submit from EDITING: re-submits and returns to read-only + "Edit"" |
| (j) borrow sources + yesterday nudge re-read | `(j) after a confirmed submit, the borrow sources and the yesterday nudge are each read again` | spec 200 AC-13 (borrow sources only) |

### AC-22 mutation check

Method: the guarded `EODCount.tsx` was copied to the session scratchpad. For each ID below, a script applied that one string mutation, ran only the 209 file under `--json`, and copied the guarded file back in a `finally`. After every row, `cmp` against the backup printed identical. `git diff src/screens/staff/screens/EODCount.tsx` on the final tree shows only the intended guards. K2 was implemented as a `chipGenRef` bumped by a `useLayoutEffect` on `[activeStoreId, countIso]`, with `chipSetCurrent = () => chipGenRef.current === startChipGen`. Unmutated: 30 / 30 pass.

| ID | Landing | Mutation | Red test(s) | First failing assertion | Restored |
|---|---|---|---|---|---|
| G1 | L1 | drop the `vendorCurrent()` wrap on recount flags / search clear / keypad jump | AC-11 | `queryByTestId('eod-recount-item-x')` expected null, got the row | yes |
| G2 | L2 | drop `chipSetCurrent()` on the optimistic add | AC-6, AC-10 | `statusLabel(v-1)` expected "Not submitted", got "Submitted" | yes |
| G3 | L3 | drop the `vendorCurrent()` wrap on the synthesized `existing` + seeds | AC-1, AC-6, AC-10, AC-12, AC-14 | `getByText('Submit')` not found (screen locked to Edit) | yes |
| G4 | L4 | `if (fresh)` without `vendorCurrent()` | AC-2, AC-6, AC-10, AC-14 | `getByText('Submit')` not found (screen locked to Edit) | yes |
| G5 | L5 | call `loadBorrowSources` unconditionally | AC-9 | `borrowedLabel(item-x)` expected "Counted under US Foods", got null | yes |
| G6 | L6 | drop `chipSetCurrent()` on the reconcile union | AC-6, AC-7, AC-10 | AC-7: `statusLabel(v-2)` expected "Not submitted", got "Submitted" | yes |
| G7 | L7 | drop `vendorCurrent()` on the trailing `setEditing(false)` | AC-3, AC-7 | `getByTestId('eod-cancel-edit')` not found | yes |
| G9 | L9 | drop `chipSetCurrent()` on the queued add | AC-8 | `statusLabel(v-1)` expected "Not submitted", got "Submitted" | yes |
| G10 | L10 | drop the `vendorCurrent()` wrap on queued `existing` / seeds / `setEditing` | AC-4, AC-8 | `getByText('Submit')` not found (screen locked to Edit) | yes |
| G11 | L11 | drop `storeCurrent()` on `setForbidden(true)` | AC-10 (forbidden arm) | `queryByText(t('eod.error.forbidden'))` expected null, got the banner | yes |
| R6-then | R6 `.then` | drop `if (cancelled) return` in `.then` | AC-15, AC-16, AC-18 | `queryByTestId('vendor-chip-v-1')` expected null, got the chip | yes |
| R6-catch | R6 `.catch` | drop `if (cancelled) return` in `.catch` | AC-17 | `getByTestId('vendor-chip-v-3')` not found (list emptied) | yes |
| R6-finally | R6 `.finally` | `setLoading(false)` without `!cancelled` | AC-18 | `getByTestId('eod-loading-pane')` not found | yes |
| K1 | chip-set keying | `chipSetCurrent` keyed on `promptTokenRef` | AC-1, AC-3, AC-4, AC-12, AC-13, AC-14 | `statusLabel(v-1)` expected "Submitted", got "Not submitted" | yes |
| K2 | chip-set keying | `chipSetCurrent` keyed on a (store, date) generation token | AC-13 | `statusLabel(v-1)` expected "Submitted", got "Not submitted" | yes |
| K3 | per-vendor keying | drop the token term from `vendorCurrent` (value-only) | AC-14 | `getByText('Submit')` not found (round trip re-locked v-1) | yes |

Every row turned the test the design names red, and no guard was weakened. The final tree has every guard. The full gates below are green on that tree.

### Gates (final tree)

- **Full `npx jest`:** 327 / 327 suites, 4239 / 4239 tests, 17 / 17 snapshots. The 209 file is 30 / 30. The four existing EODCount suites (`EODCount.test.tsx`, `.borrowed.spec200`, `.noNeed.spec172`, `.nextVendor.spec208`) are unedited and green.
- **`npm run typecheck:test`:** exit 0, 0 errors.
- **`npm run typecheck`:** 0 code errors. Run as-is on this machine it exits 2, with 24 errors that are all `TS2688 Cannot find type definition file for '<name> 2'`. The cause is 24 empty Finder-duplicate folders in `node_modules/@types/` (for example `node 2` and `react 2`, dated 2026-10-26). With no `types` list, tsc picks those folders up as implicit type libraries. The errors name no source file, so they don't come from this change. CI installs a clean `node_modules` and will not see them. Proof: the same `tsconfig.json`, extended from a scratchpad config that passes an explicit `types` list of the real `@types` packages, exits 0 with no output. Removing the empty `node_modules/@types/* 2` folders (or running `npm ci`) clears it locally. I left them alone because they are outside this spec.

### Browser preview: skipped

I did not do preview verification, by agreement with the coordinator. These bugs are timing races between a held network read and a user switch. The preview can't hold a PostgREST response or `staff_submit_eod` at a chosen moment, so it cannot reproduce them reliably. The only visible change is a `testID` on the loading pane. The behaviour is proven in jest with deferred promises, and each guard is proven by the mutation check above.

## Files changed

- `src/screens/staff/screens/EODCount.tsx`: the `useLayoutEffect` import; `scopeRef` and its layout effect; the `storeCurrent` / `chipSetCurrent` / `vendorCurrent` predicates in `onSubmit`; the §2 guards on L1-L7, L9, L10 and L11; the vendor-list cancel flag on `.then` / `.catch` / `.finally` (R6); `testID="eod-loading-pane"`.
- `src/screens/staff/screens/EODCount.staleLandings.spec209.test.tsx` (new): AC-1 to AC-19, AC-20 (a) to (j), and the deferred result-stack harness.
- `specs/209-staff-eod-stale-landing-guards.md`: Status, implementation notes, this list.

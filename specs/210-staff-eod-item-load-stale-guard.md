# Spec 210: Stale-landing guard on the staff EOD item load

Status: READY_FOR_REVIEW

Origin: FU-1 of [spec 209](209-staff-eod-stale-landing-guards.md) ("Out of scope", L188). Spec 209's security-auditor flagged it as the only remaining stale-landing path that can show or submit one vendor's or date's state in another's context ([reviews/security-auditor.md](209-staff-eod-stale-landing-guards/reviews/security-auditor.md), Low). The release proposal recommends it as the next spec in the series ([reviews/release-proposal.md](209-staff-eod-stale-landing-guards/reviews/release-proposal.md), step 4). The requester (coordinator, 2026-11-29) settled the fix shape, the scope, the AC-14 position, the test track and the gates. See "Open questions resolved".

Baseline: spec 209's code in [src/screens/staff/screens/EODCount.tsx](../src/screens/staff/screens/EODCount.tsx) and [EODCount.staleLandings.spec209.test.tsx](../src/screens/staff/screens/EODCount.staleLandings.spec209.test.tsx). The brief describes 209 as uncommitted but SHIP_READY. The git log at the start of this session shows it committed as `d0e1259`. Either way the working tree is the baseline. Line numbers point at that tree. They are pointers, not contracts.

## User story

As a staff member doing the end-of-day count, I want the item list, the lock and the pre-filled counts to belong only to the vendor, count date and store I am looking at now, even when I switch while that list is still loading, so that I never see, or submit, another vendor's or another day's items and counts.

## Current behavior (verified in the tree, 2026-11-29)

**The item-load effect** (L878-930, deps `[activeStore, selectedVendorId, countIso, seedFromExisting, loadBorrowSources]`) does this:
1. Synchronously, `setEditing(false)` (L883) and `setRecountIds(new Map())` (L885).
2. **Early branch** (L886-895). When `!activeStore || !selectedVendorId`, it clears `items`, `existing` and the three seed maps, bumps `borrowReqRef`, clears `serverSources`, and returns. It **never touches `loading`**.
3. Otherwise it calls `setLoading(true)` (L896), then `loadBorrowSources(activeStore.id, countIso)` (L898). That call is already token-guarded by `borrowReqRef` (spec 200).
4. `Promise.all([fetchItemsForVendor, fetchExistingSubmission, fetchUpdatedItemIds])` (L899-906):
   - `.then` (L907-920): `setItems(nextItems)`, `setExisting(nextExisting)`, `seedFromExisting(nextExisting)`.
   - `.catch` (L921-928): `notifyBackendError('fetchItemsForVendor', err)`, then it clears `items`, `existing`, `caseCounts`, `unitCounts` and `noNeed`.
   - `.finally` (L929): `setLoading(false)`.

   There is **no cancel flag and no cleanup**, so every one of these always lands.

**What a late, superseded response does today.** This happens after a vendor switch A → B, a Today/Yesterday flip, or an in-mount store change while A's `Promise.all` is in flight:
- **`.then`** puts A's items, A's `existing` (lock and pre-fill banner) and A's seeded wells into B's view. It also overwrites anything the user typed on B.
- **`.catch`** fires an error toast for a scope the user has left. It also wipes B's items, `existing` and wells.
- **`.finally`** clears `loading` while B's read is still in flight, so the list pane shows whatever state is there before B's read lands.
- **Submit.** Pressing Submit after a stale `.then` builds the payload from that view (L1101-1122, L1222-1227 per the 209 auditor). So A's item ids and values are written under `vendor_id` B, or under the other count date.

This is not a tenant leak. `staff_submit_eod` gates on `auth_can_see_store(p_store_id)` and drops item ids that are not at that store (`supabase/migrations/20261110130000_staff_eod_skip_unknown_items.sql`). It is a data-integrity bug.

**The `loading` variant (209 design §4).** `loading` (L407) is shared by the vendor-list effect (L825-860) and the item-load effect. Spec 209 (R6) stopped a *superseded* vendor-list run from clearing it. A second path remains, and a cancel flag alone does not close it:
1. Store-1 (or Today) is fully loaded with `v-1` selected.
2. The store changes, or the date flips. The vendor-list effect sets `loading` true and its schedule read is in flight.
3. Because `activeStore` / `countIso` changed, the item-load effect re-runs for **(new scope, old vendor `v-1`)**. That run is the *current* run of the item effect, not a superseded one.
4. Its `.finally` clears `loading` while the new scope's schedule read is still in flight. The list pane then shows the new scope's `v-1` items under the old scope's vendor chips.

The date-flip form of this path is reachable from the UI: the Today/Yesterday toggle at ~L1427 stays tappable. The in-mount store change is not, because the store switch unmounts the screen. It is reachable through `useStaffStore.setState`, the way the 208 and 209 tests use it.

**Reference shape.** The vendor-list effect (L825-860) after spec 209 does this:
- `let cancelled = false` sits at the top of the effect;
- `.then` and `.catch` start with `if (cancelled) return`;
- `.finally` is `if (!cancelled) setLoading(false)`;
- the cleanup is `return () => { cancelled = true; }`.

The yesterday-nudge effect (L806-822) and the count-order effect (L964-986) use the same idiom.

## Requirements

- **R1. Only the current run of the item-load effect lands.** A *superseded* run is one whose effect cleanup has run. That happens on a change to any dep (`activeStore`, `selectedVendorId`, `countIso`, and the two stable callbacks) or on unmount. For a superseded run:
  - `.then` changes no state (`items`, `existing`, `caseCounts`, `unitCounts`, `noNeed`);
  - `.catch` changes no state and does **not** call `notifyBackendError`;
  - `.finally` does not change `loading`.

  The shape is spec 209's vendor-list shape: a `cancelled` flag set by the effect cleanup, `if (cancelled) return` in `.then` and `.catch`, and `if (!cancelled) …` in `.finally`.
- **R2. The current-run path is unchanged.**
  - `.then` calls the same setters, in the same order, with the same values: `setItems`, `setExisting`, `seedFromExisting`.
  - `.catch` calls `notifyBackendError('fetchItemsForVendor', err)` with the same arguments, then the same five clears in the same order.
  - `.finally` ends the item load's share of `loading`, as today. R4 may change how that is expressed. If it does, the design records the exact change and why.
- **R3. Leave the synchronous and token-guarded parts as they are.**
  - `setEditing(false)` and `setRecountIds(new Map())` at the top of the effect stay where they are and stay unconditional.
  - The early branch's clears and its `borrowReqRef` bump stay unchanged, except for any `loading` handling R5 needs.
  - `loadBorrowSources` is already guarded by its `borrowReqRef` token (spec 200) and is not re-guarded.
  - Spec 209's predicates, `scopeRef` and the vendor-list effect's cancel flag are unchanged.
- **R4. `loading` stays true until the current runs finish.** While the current vendor-list run *or* the current item-load run is in flight, the list pane shows the loading pane (`testID="eod-loading-pane"`, L1781). It hides only when both have settled. In particular:
  - **New scope, old vendor.** In the "`loading` variant" above, the (new scope, old vendor) item run settling first does **not** hide the loading pane while the new scope's schedule read is in flight.
  - **Different first vendor.** If the new schedule's first vendor differs from the old one, the item run for that vendor starts. The loading pane stays until that run settles too.
  - **Same first vendor.** If the new schedule's first vendor is the old vendor, the item effect does not re-run. The pane hides when the schedule read settles, and the (new scope, old vendor) items already loaded render.

  The cancel flag (R1) alone does not meet R4, because the (new scope, old vendor) run is current. The architect picks the mechanism, under these constraints:
  - do not reset `selectedVendorId` at the start of the vendor-list effect (209 design §4: spec 208's AC-6 / AC-13 fixtures rely on the item effect re-running with the old vendor);
  - do not change the vendor-list effect's 209 cancel semantics (R6 of spec 209);
  - keep every existing suite green without fixture edits.
- **R5. `loading` never sticks.** Superseded runs no longer clear `loading`, and the early branch never touches it today. The design must show that **no path leaves the loading pane up after every current run has settled**. Two cases at minimum:
  - **(a) Vendor becomes null mid-load.** An item run is in flight, then `selectedVendorId` becomes `null` because the current vendor-list run resolved an empty list or rejected. The item effect then takes its early branch, so the in-flight run is superseded. The loading pane must hide once the current vendor-list run settles, whether or not the superseded item read ever settles.
  - **(b) Store becomes null in-mount.** `activeStore` becomes `null` while EODCount is still mounted. The screen renders its defensive empty state (L1408-1415), not the loading pane. When a store is set again, the vendor-list effect restarts the load. The design states whether this needs any handling. The PM default is that no new handling is needed, because the pane is not rendered in that state and the next load resets it.

  If the R4 mechanism gives the item effect its own share of `loading`, the early branch must end that share.
- **R6. Spec 209 AC-14 stays coherent.** Spec 209 §3 decided that on an A → B → A round trip during a submit, the submit path's per-vendor landings are **dropped**. That decision is unchanged. The cancel flag cancels only superseded runs. A's second reload is the current run, and it still lands and still races the submit's landings, exactly as 209 §3 assumed. This spec adds no "reload after write" path. 209 §3's conditions for revisiting the choice are therefore not met, and AC-14 in the 209 file passes unedited.
- **R7. Non-racing behavior is unchanged.** With no switch while a read is in flight, every flow behaves exactly as today. That covers mount, a vendor tap, a date flip and a store change whose reads settle in order, plus a current item-load failure. "As today" means the same settled screen: items, lock, pre-fill banner, wells, chips, toasts and `notifyBackendError` calls.
- **R8. Frontend only.** No migration, RPC, edge function, RLS, `config.toml`, `src/lib/db.ts`, admin store or `useStaffStore` change. The change stays inside the `src/screens/staff/` carve-out, which may call `supabase` directly (CLAUDE.md, spec 063).

## Acceptance criteria

All criteria are jest tests in a **new** file, `src/screens/staff/screens/EODCount.itemLoadStale.spec210.test.tsx`. Its harness is **copied** from [EODCount.staleLandings.spec209.test.tsx](../src/screens/staff/screens/EODCount.staleLandings.spec209.test.tsx):
- the deferred result-stack entries (`Array<QueryResult | Promise<QueryResult>>`, adopted by `maybeSingle` and chained by `then`);
- `deferred()`, `settle`, `statusLabel` and `chipSelected`;
- the `mockNotify`, `mockSubmit` and `mockSubmittedVendorIds` seams.

No existing test file is edited.

Racing tests hold an item-load read on a deferred stack entry. That is the `item_vendors` read (`fetchItemsForVendor`), the `eod_submissions` read (`fetchExistingSubmission`), or both. The test makes the switch, lets the new scope's reads settle, then resolves the held entry inside `act` and lets the remaining work settle. A rejected read is modelled the way PostgREST fails, and the way the 209 suite does: resolve the deferred with `{ data: null, error: new Error('boom') }`. Effects read `supabase.from` in declaration order: the vendor-list `order_schedule` first (on a store or date change), then the item effect's `item_vendors` and then `eod_submissions`. See 209 design §5 "Stack order".

Unless stated otherwise:
- store `store-1` schedules two vendors, `v-1` (Sysco, item `item-1`) and `v-2` (US Foods, item `item-2`), and `v-1` is selected on mount;
- "UNSUBMITTED" means the Submit button shows, with no Edit button and no `eod-prefill-banner`;
- "a `v-1` submission row" means an `eod_submissions` row for `v-1` with `item-1` = 5 units;
- a row "renders" means its `eod-well-<item>-units` testID is present, and "absent" means it is not.

**Vendor switch (A → B)**
- [ ] **AC-1 (late A response does not land on B).** Hold `v-1`'s mount-time `item_vendors` read. Its `eod_submissions` entry is a `v-1` submission row. Tap `vendor-chip-v-2`. Let `v-2`'s reads settle (`item-2`, no submission), and enter `7` on `item-2`. Resolve `v-1`'s held read with `item-1`. After settling:
  - `v-2` is selected and UNSUBMITTED;
  - `item-2` renders with `7` in its units well, and `item-1` is absent;
  - `eod-loading-pane` is absent.

  Then press Submit. `mockSubmit` is called once, with `vendor_id: 'v-2'` and entries for `item-2` only.
- [ ] **AC-2 (late A rejection is silent).** As AC-1, but resolve `v-1`'s held read with `{ data: null, error }`. After settling:
  - `mockNotify` was not called with `'fetchItemsForVendor'`;
  - `item-2` still renders with `7`;
  - `v-2` is UNSUBMITTED.
- [ ] **AC-3 (late A `finally` does not end B's load).** Hold `v-1`'s mount-time `item_vendors` read. Tap `v-2`, and hold `v-2`'s `item_vendors` read too. Resolve `v-1`'s held read. `eod-loading-pane` still shows, and neither `item-1` nor `item-2` renders. Then resolve `v-2`'s read. `item-2` renders and the loading pane is gone.

**Count-date flip**
- [ ] **AC-4 (late Today response does not land on Yesterday).** Hold Today's mount-time `v-1` `item_vendors` read. Its `eod_submissions` entry is a Today `v-1` submission row. Press `eod-date-yesterday`. Yesterday's schedule resolves `[v-1, v-2]`, and Yesterday's `v-1` reads resolve `item-1` with no submission. Enter `3` on `item-1`. Then resolve Today's held read with `item-1`. On Yesterday, `v-1` is UNSUBMITTED and `item-1`'s units well shows `3`, not `5`.

**Store change (in-mount, via `useStaffStore.setState`)**
- [ ] **AC-5 (late store-1 response does not land on store-2).** Hold store-1's mount-time `v-1` `item_vendors` read. `act(() => useStaffStore.setState({ activeStore: { id: 'store-2', … } }))`. Store-2's schedule resolves `[v-3, v-4]`, and `v-3`'s reads resolve `item-3` with no submission. Resolve store-1's held read with `item-1`. After settling:
  - `item-3` renders and `item-1` is absent;
  - `v-3` is selected and UNSUBMITTED;
  - `eod-loading-pane` is absent.

  A second arm rejects store-1's held read instead. `mockNotify` was not called with `'fetchItemsForVendor'`, and `item-3` still renders.

**The `loading` variant (R4)**
- [ ] **AC-6 (date flip: the old-vendor run does not end the load).** Today is fully loaded with `v-1`. Press Yesterday and hold Yesterday's `order_schedule` read. Let the (Yesterday, `v-1`) item reads resolve (`item-1`, no submission). `eod-loading-pane` still shows, and `item-1` is absent. Then resolve Yesterday's schedule with `[v-1, v-2]`. The loading pane is gone and `item-1` renders (R4, same first vendor).
- [ ] **AC-7 (store change, different first vendor).** Store-1 is fully loaded with `v-1`. Switch to store-2 and hold store-2's `order_schedule` read. Let the (store-2, `v-1`) item reads resolve. `eod-loading-pane` still shows. Resolve store-2's schedule with `[v-3, v-4]`, and hold `v-3`'s `item_vendors` read. The loading pane **still** shows. Resolve `v-3`'s read with `item-3`. The loading pane is gone, `item-3` renders, and no store-2 `v-1` row (`item-1`) renders.

**`loading` never sticks (R5)**
- [ ] **AC-8 (vendor becomes null mid-load).** Today is fully loaded with `v-1`. Press Yesterday. Hold Yesterday's `order_schedule` read, and hold the (Yesterday, `v-1`) `item_vendors` read. Resolve the schedule with `[]`. Without resolving the held item read:
  - `eod-loading-pane` is absent;
  - `t('eod.vendor.noneYesterday')` shows.

  Then resolve the held item read with `item-1`. Nothing changes: no item rows, `noneYesterday` still shows, and there is no `'fetchItemsForVendor'` notify.

  A second arm rejects the schedule instead (`{ data: null, error }`):
  - `mockNotify` is called with `'fetchVendorsForToday'`;
  - the loading pane is absent;
  - a later rejection of the held item read adds no `'fetchItemsForVendor'` notify.

**Round trip (R1 is per run, not per scope)**
- [ ] **AC-9 (an older run of the same vendor is dropped).** From `v-1` loaded, follow these steps:
  1. Tap `v-2` and let it load.
  2. Tap `v-1`, holding its `item_vendors` read (run X; its `eod_submissions` entry is a `v-1` submission row).
  3. Tap `v-2` and let it load.
  4. Tap `v-1` again (run Y). Run Y's reads resolve `item-1` with no submission. Enter `7` on `item-1`.
  5. Resolve run X late.

  `v-1` is UNSUBMITTED and `item-1`'s units well shows `7`.
- [ ] **AC-10 (spec 209 AC-14 still holds).** [EODCount.staleLandings.spec209.test.tsx](../src/screens/staff/screens/EODCount.staleLandings.spec209.test.tsx) passes unedited. That includes `AC-14 (§3 dropped): v-1 → v-2 → v-1 during the write → v-1 is green but UNSUBMITTED` and `AC-18: a late store-1 \`finally\` does not end store-2's load`.

**Non-racing regression (R2, R7)**
- [ ] **AC-11 (current failure still reports).** The current `v-1` `item_vendors` read rejects. `mockNotify` is called with `('fetchItemsForVendor', err)`, `item-1` is absent, `t('eod.list.empty')` shows, and the loading pane is absent.
- [ ] **AC-12 (normal flow unchanged).** With no switch during any read, each of these has a passing test in the 210 file:
  - (a) mount loads `v-1`'s items, with no loading pane after settling;
  - (b) `v-1` with an existing submission shows SUBMITTED_LOCKED (Edit shows), the `eod-prefill-banner`, and the seeded value `5`;
  - (c) a vendor tap to `v-2` shows `item-2` and not `item-1`;
  - (d) a date flip shows Yesterday's `v-1` items with Yesterday's own seeds;
  - (e) a store change shows store-2's first vendor's items.
- [ ] **AC-13 (each guard is proven).** Each of these mutations, applied alone, turns at least one named test red:
  - M-then: drop the `.then` cancel check (AC-1, AC-4, AC-5);
  - M-catch: drop the `.catch` cancel check (AC-2, AC-5 rejection arm);
  - M-finally: drop the `.finally` cancel check (AC-3);
  - M-R4: undo the R4 mechanism (AC-6, AC-7);
  - M-R5: undo any early-branch `loading` handling R5 needs, if the design adds one (AC-8).

  The implementation notes record a mutation table in spec 209's §6 format: ID, landing, mutation, red test(s), first failing assertion, restored. The table ends with a line saying the final tree has every guard. If a mutation turns nothing red, strengthen the test rather than weaken the guard, and say so.
- [ ] **AC-14 (gates).**
  - Every existing suite passes unedited. That includes [EODCount.test.tsx](../src/screens/staff/screens/EODCount.test.tsx), `EODCount.borrowed.spec200.test.tsx`, `EODCount.noNeed.spec172.test.tsx`, `EODCount.nextVendor.spec208.test.tsx` and `EODCount.staleLandings.spec209.test.tsx`.
  - Full `npx jest` (not a subset), `npm run typecheck:test` and `npm run typecheck` pass.
  - Locally, `npm run typecheck` shows 24 `TS2688 Cannot find type definition file for '<name> 2'` errors. They come from empty Finder-duplicate `node_modules/@types/* 2` folders, are unrelated to this change, and do not reproduce on CI's clean install (209 implementation notes, "Gates"). The notes report source-error count 0 and name the artifact. They do not delete the folders (out of scope).

## In scope

- A cancel flag on the item-load effect's `Promise.all` landings (`.then`, `.catch`, `.finally`), per R1 and R2.
- The `loading` handling that R4 and R5 require.
- The new test file `EODCount.itemLoadStale.spec210.test.tsx`, with a harness copied from the 209 suite.
- Implementation notes that cover the AC-13 mutation table, the gates and the preview skip.

## Out of scope (explicitly)

- **Edits to any existing test file.** That includes the 208 and 209 suites, and the requester asked that they stay untouched. Moving the copied EODCount harness into a shared `testUtils` module, as 209's code-reviewer suggested, is a cross-suite refactor.
- **A "reload after write" path, and revisiting 209 §3.** R6 keeps 209 §3's "dropped" decision. A post-submit re-read of the current vendor would change what AC-14 pins and needs its own spec.
- **Old vendor chips during a store or date switch.** While the new schedule read is in flight, the old scope's vendor chips stay visible and tappable, because `vendors` is not cleared until the read lands. R4 hides the item list, not the chips. This is pre-existing, and changing it would touch 208 fixtures.
- **The one-frame empty-list flash on mount.** Between the vendor-list `finally` and the item effect's `setLoading(true)`, the list can flash empty. This is pre-existing, not a stale landing.
- **FU-2 (spec 208 review items) and FU-3 (load-effect replace vs. submit-path add).** These carry over from 209 unchanged.
- **The midnight `dateIso` / `countIso` split.** Accepted in spec 208 and unchanged.
- **Blocking chip or date taps during a load.** The fix guards the landings and does not disable switching.
- **Store-picker flow.** The in-screen store switch still unmounts the screen. The store-change guard is defense in depth.
- **Clearing the local TS2688 artifact.** This is housekeeping outside the spec (209 release proposal, step 5).
- **Backend, schema, RPC, edge function, RLS, realtime and `app.json` identity.** None are needed or touched.

## Open questions resolved

- Q: What is the fix shape? → A: `.then`, `.catch` and `.finally` all no-op for a superseded run. This is the same shape spec 209 used for the vendor-list effect: a `cancelled` flag set by the effect cleanup, with `if (cancelled) return` and `if (!cancelled) setLoading(false)`. The current-run path is byte-identical: same setters, same order, same `notifyBackendError` args (R1, R2). (Requester.)
- Q: Backend changes? → A: None. Frontend only. The staff subtree may call `supabase` directly (R8). (Requester.)
- Q: Does spec 209's AC-14 / §3 "dropped" decision change? → A: No. The cancel flag cancels only superseded runs, and A's second reload is the current run, so it still lands. There is no "reload after write" path. 209's AC-14 passes unchanged (R6, AC-10). (Requester.)
- Q: What is correct for the `loading` variant (209 design §4)? → A: `loading` stays until the current runs finish. The loading pane hides only when both the current vendor-list run and the current item-load run have settled (R4, AC-6, AC-7). (Requester's direction; the PM wrote the precise observable rule.)
- Q: Can `loading` get stuck once superseded runs stop clearing it, given the early branch never touches it? → A: It must not. The design proves no path leaves the pane up after every current run has settled, and AC-8 pins the "vendor becomes null mid-load" case (R5). In-mount `activeStore = null` renders the defensive empty state, not the pane (PM default: no new handling).
- Q: Do `setEditing(false)`, `setRecountIds` and `loadBorrowSources` change? → A: No. The first two are synchronous. `loadBorrowSources` is already token-guarded by spec 200 (R3). (Requester.)
- Q: Does a stale rejection toast? → A: No. A superseded run reports nothing, and the current run reports its own failure (R1, AC-2, AC-11). (Requester; matches spec 209 R6.)
- Q: What is the test track? → A: jest only. Deferred-promise tests go in a new file, `EODCount.itemLoadStale.spec210.test.tsx`, with the harness copied from the 209 suite. Every existing test file is untouched. A mutation-sensitivity AC covers each of the three cancel checks (AC-13). (Requester.)
- Q: What are the gates? → A: Full `npx jest`, `npm run typecheck:test` and `npm run typecheck`. The local TS2688 artifact is noted, not fixed (AC-14). (Requester.)
- Q: Is browser preview verification needed? → A: Skipped, for the same reason as 209. These are timing races between a held network read and a user switch, and the preview cannot hold a PostgREST response at a chosen moment. There is no visible UI change. jest with deferred promises plus the mutation check is the proof. (Requester.)
- Q: When is the work committed? → A: Not until the user says so in chat. (Requester; standing project policy.)

No question is left open.

## Dependencies

- **Spec 209** (the baseline; committed as `d0e1259` per the git log, SHIP_READY): the vendor-list cancel flag, `scopeRef` and the submit-path predicates, `testID="eod-loading-pane"`, §3's AC-14 decision, and the deferred result-stack harness this spec copies.
- **Spec 208:** `promptTokenRef`, and the AC-6 / AC-13 fixtures that rely on the item effect re-running with the old vendor (this constrains R4).
- **Spec 200:** `loadBorrowSources` / `borrowReqRef` (left alone, R3).
- **Spec 129:** the lock / edit state machine that `existing` and `seedFromExisting` feed.
- **Spec 128:** `fetchUpdatedItemIds`, which swallows errors, so a `Promise.all` rejection comes from the items or existing-submission read.
- **Specs 062 / 063:** the staff EOD screen and the `src/screens/staff/` carve-out.

## Project-specific notes

- **Cmd UI section / legacy.** None. This is the staff surface, [src/screens/staff/screens/EODCount.tsx](../src/screens/staff/screens/EODCount.tsx). No admin Cmd UI change.
- **Per-store or admin-global.** Per-store, per count date and per vendor, inside the staff screen's existing scope. No new reads. RLS is unchanged. Server-side store visibility in `staff_submit_eod` is unchanged.
- **Realtime channels touched.** None. The staff stack does not subscribe (spec 062).
- **Migrations needed.** No.
- **Edge functions touched.** None.
- **Web/native scope.** Both. This is plain React state logic with no platform-specific code.
- **Tests.** jest track only. No pgTAP and no shell smoke.
- **Risk: R4 versus "byte-identical".** R4 cannot be met by the cancel flag alone. Whatever mechanism the architect picks may change how the current run's `.finally` ends the load, for example a split pending signal. The `.then` and `.catch` bodies stay byte-identical. Any change to `.finally` or to the vendor-list effect's `setLoading` calls is recorded and justified in the design. Spec 209's AC-18 is the guard rail.
- **Risk: stuck `loading` (R5).** This is the main new failure mode the fix could introduce. AC-8 is the guard rail, and AC-13's M-R5 row proves it when the design adds early-branch handling.
- **Risk: object-keyed deps.** The effect is keyed on the `activeStore` object. An equal replacement store object re-runs it and cancels the previous run, which is harmless because the new run lands the same scope's data. This matches 209 §7.
- **Risk: harness timing.** The 209 harness's plain stack entries resolve synchronously. Existing suites therefore never hold an item read, so the cancel flag should not change them. A transitional frame could still differ under R4. Run full `npx jest`, not a subset: behavior changes in this screen have turned `main` red before through suites outside the obvious file.
- **Browser preview.** Skipped, see "Open questions resolved".
- **Commit.** None until the user's explicit go-ahead.

## Backend design

Architect, 2026-11-29. Line numbers point at [src/screens/staff/screens/EODCount.tsx](../src/screens/staff/screens/EODCount.tsx) at `d0e1259` (spec 209 committed; no working-tree edits to the file). They are pointers, not contracts.

### 0. Scope check: no backend impact

- **Data model / migrations.** None. No migration file.
- **RLS.** None. No new reads. The three reads in the item effect already run under the staff session.
- **API contract.** None. No new PostgREST call, no RPC. `staff_submit_eod` is unchanged.
- **Edge functions.** None. `config.toml` is unchanged.
- **`src/lib/db.ts`.** Untouched. The change stays inside the `src/screens/staff/` carve-out (spec 063).
- **Realtime.** None. The staff stack does not subscribe (spec 062). `supabase_realtime` membership is unchanged, so no `docker restart supabase_realtime_imr-inventory` step is needed.
- **Admin store (`src/store/useStore.ts`) and `useStaffStore`.** Untouched. All the state involved is screen-local React state in `EODCount`. Optimistic-then-revert does not apply. The staff `notifyBackendError('fetchItemsForVendor', err)` call keeps its arguments.

One screen file changes and one new test file is added.

### 1. R1 / R2: cancel flag on the item-load effect (L878-930)

Same idiom as the vendor-list effect after 209 §4 (L825-860), the yesterday-nudge effect (L806-822) and the count-order effect (L964-986). The full effect after the change:

```
// pseudocode: item-load effect after spec 210
useEffect(() => {
  setEditing(false);                          // unchanged, unconditional (R3)
  setRecountIds(new Map());                   // unchanged, unconditional (R3)
  if (!activeStore || !selectedVendorId) {
    setItems([]); setExisting(null);          // unchanged
    setCaseCounts({}); setUnitCounts({}); setNoNeed({});
    borrowReqRef.current += 1;                // unchanged
    setServerSources([]);                     // unchanged
    setItemsLoading(false);                   // NEW (§3, R5): end the item share
    return;
  }
  let cancelled = false;                      // NEW (R1)
  setItemsLoading(true);                      // was setLoading(true) (§2)
  loadBorrowSources(activeStore.id, countIso);   // unchanged; borrowReqRef-guarded (R3)
  Promise.all([ /* unchanged: items, existing, updated ids */ ])
    .then(([fetchedItems, nextExisting, updatedIds]) => {
      if (cancelled) return;                  // NEW
      /* body byte-identical: map, setItems, setExisting, seedFromExisting */
    })
    .catch((err) => {
      if (cancelled) return;                  // NEW
      /* body byte-identical: notifyBackendError('fetchItemsForVendor', err), five clears */
    })
    .finally(() => {
      if (!cancelled) setItemsLoading(false); // was () => setLoading(false) (§2)
    });
  return () => { cancelled = true; };         // NEW
}, [activeStore, selectedVendorId, countIso, seedFromExisting, loadBorrowSources]);  // unchanged
```

- **Where the flag lives.** Declare `let cancelled = false;` after the early branch's `return`. The early branch starts no async work of its own. The borrow read it supersedes is dropped by the existing `borrowReqRef` bump, so it needs no cleanup. The full path returns the cleanup.
- **What "superseded" means.** React runs the previous run's cleanup before every re-run (any dep change) and on unmount. So `cancelled` is true exactly for the runs R1 calls superseded. An equal replacement `activeStore` object also re-runs the effect, which cancels the previous run. That is harmless because the new run reads the same scope (spec "Risk: object-keyed deps", 209 §7).
- **Current-run path (R2).** `.then` and `.catch` gain only a leading `if (cancelled) return;`. Their bodies, setter order and `notifyBackendError` arguments are byte-identical. `.finally` changes its setter name (§2). The deps array is unchanged: `setItemsLoading` is a stable state setter.
- **A throw inside a current `.then`** (for example in the item map) still falls into `.catch` and reports as `'fetchItemsForVendor'`, as today. The flag does not change that path.
- **`fetchUpdatedItemIds` never rejects** (spec 128 swallows errors), so a `Promise.all` rejection comes from the items or the existing-submission read, as the spec notes.

### 2. R4: split `loading` into two shares and derive the pane flag

**Mechanism.** Keep `const [loading, setLoading] = useState<boolean>(true)` (L407) unchanged. From now on it is written **only** by the vendor-list effect. Add one state and one derived boolean next to it:

```
// pseudocode, next to L407
const [loading, setLoading] = useState<boolean>(true);              // unchanged; vendor-list share only
const [itemsLoading, setItemsLoading] = useState<boolean>(false);   // NEW: item-load share
const listLoading = loading || itemsLoading;                         // NEW: what the pane reads
```

The four render reads of `loading` switch to `listLoading`: the three `!loading && items.length > 0` gates (L1654 counted label, L1684 search, L1713 view toggle) and the `loading ? <loading pane>` ternary (L1780). There are no other readers. `loading` appears in no memo, callback or effect dep.

**Why this meets R4.** Each share is written only by the current run of its own effect (proof in §3). So `listLoading` is true exactly while the current vendor-list run **or** the current item-load run is in flight:

| Case | What happens | Pane |
|---|---|---|
| New scope, old vendor, item run settles first (AC-6, AC-7 first half) | The (new scope, `v-1`) run's `.finally` clears only `itemsLoading`. `loading` is still true from the held schedule read. | stays |
| Same first vendor (AC-6 second half) | The schedule lands `[v-1, …]`. `selectedVendorId` is unchanged, so the item effect does not re-run. The vendor-list `.finally` clears `loading`. | hides; the (new scope, `v-1`) items render |
| Different first vendor (AC-7 second half) | The schedule lands `[v-3, …]`. The item effect re-runs for `v-3` and sets `itemsLoading` true. | stays until `v-3`'s run settles |
| Reverse order: schedule settles first, item run still in flight (recommended test AC-6r, §5) | The vendor-list `.finally` clears `loading`. `itemsLoading` is still true. | stays |

The last row is the mirror of the 209 §4 variant, and it is also a bug today: the vendor-list `.finally` hides the pane while the (new scope, old vendor) item read is in flight, so the old scope's items show under the new date or store. R4's "or" closes it, and the same mechanism fixes it.

**Constraints honoured.**
- `selectedVendorId` is **not** reset at the start of the vendor-list effect (209 §4). The item effect still re-runs with the old vendor, so spec 208's AC-6 / AC-13 fixtures keep their stack order.
- **The vendor-list effect (L825-860) is byte-identical.** Zero diff. Its `setLoading(true)` / `if (!cancelled) setLoading(false)` keep their names and semantics, so 209's R6 cancel semantics and its R6-then / R6-catch / R6-finally mutation rows stay literally valid.
- Every existing suite keeps its fixtures (§4, §7).

**Deviations from "current-run path byte-identical" (recorded per R2 and the spec's "R4 versus byte-identical" risk).**

| # | Site | Before | After | Why |
|---|---|---|---|---|
| D1 | Item effect start (L896) | `setLoading(true)` | `setItemsLoading(true)` | The item run owns its own share, so its settle cannot end the vendor-list share (R4). |
| D2 | Item effect `.finally` (L929) | `() => setLoading(false)` | `() => { if (!cancelled) setItemsLoading(false); }` | R1 (a superseded run leaves `loading` alone) plus R4 (it ends only the item share). R2 allows this: it still "ends the item load's share of `loading`". |
| D3 | Item effect early branch (L886-895) | no `loading` write | `setItemsLoading(false)` before `return` | R5: the early branch supersedes any in-flight run, so it must end the item share (§3). |
| D4 | State (L407) | one flag | adds `itemsLoading` + derived `listLoading` | R4. |
| D5 | Render (L1654, L1684, L1713, L1780) | `loading` | `listLoading` | The pane and the three list-chrome gates read the combined flag, so they keep meaning "the list is loading". |

Comment the `loading` declaration as "vendor-list share only; the pane reads `listLoading`". Otherwise a future writer could call `setLoading` from the item path and reopen the bug.

**Alternatives considered and rejected.**
- **Rename both shares** (`vendorsLoading` / `itemsLoading`, with `const loading = vendorsLoading || itemsLoading`). The render sites would stay unchanged, but the vendor-list effect would change (two token renames). We prefer zero diff in 209's guarded region over zero diff in four render sites.
- **A ref gate.** `vendorsPendingRef` read inside the item `.finally`, plus a mirror ref in the vendor-list `.finally`, would change the vendor-list effect, would need two refs kept in sync by hand, and still leaves a non-render source of truth for the pane. Rejected.
- **Derive item pending from a scope key** (`itemsLoadedFor !== storeId|countIso|vendorId`). This closes the transitional frame (§7, risk 2) in the same render. But key equality hides a real in-flight run on an A → B → A hop before B lands (the key matches A's earlier load), and on an equal replacement store object. It is also a larger change. Rejected.
- **Set `itemsLoading(true)` in the vendor-list `.then` when `vs[0]` differs from `scopeRef.current.vendorId`.** This also closes the transitional frame. But it edits the vendor-list effect, and jest's `act` flushes passive effects before any assertion, so no test can observe the frame it closes. A guard that no mutation can prove contradicts AC-13's intent. Rejected; the residual risk is in §7.

### 3. R5 / AC-8: `loading` never sticks

**Invariants.**
- **I-V (from 209).** `loading` is written only by the latest vendor-list run: true at its start, false at its own settle. A superseded run never writes.
- **I-I (new).** `itemsLoading` is written only by the latest item-effect run. The early branch writes false immediately. A full run writes true at its start and false at its own settle. A superseded run never writes (§1).
- **No orphaned latest run.** While EODCount is mounted, every dep change runs the previous cleanup and then a new run of the same effect. So each effect always has exactly one latest run, and only that run can write its share.

So once every current run has settled, `itemsLoading` is false. `loading` is false too, except in case (b) below, where the pane is not in the tree. So `listLoading` is false and the pane is hidden. Case by case:

- **(a) Vendor becomes null mid-load (AC-8).** The (Yesterday, `v-1`) item run is in flight. The current schedule read lands `[]` (`.then`) or rejects (`.catch`), and both call `setSelectedVendorId(null)`. The vendor-list `.finally` clears `loading`. The item effect re-runs: the cleanup cancels the in-flight run, and the early branch sets `itemsLoading` false (D3). The pane hides and `t('eod.vendor.noneYesterday')` renders (`vendors.length === 0` branch). It does not wait for the held item read. When that read settles later, `.then` / `.catch` / `.finally` all no-op. **D3 is required:** without it, `itemsLoading` stays true forever, because the only run that could clear it was cancelled (mutation M-R5).
- **(a′) Rejection while the vendor is already null.** The item effect does not re-run, but its latest run was an early branch, which already set `itemsLoading` false. No stick.
- **(b) Store becomes null in-mount.** The item effect's early branch sets `itemsLoading` false (D3 fires here too, harmlessly). The vendor-list effect returns at `if (!activeStore) return;`. If its previous read was in flight, that run is cancelled and `loading` stays true. But the screen renders the defensive empty state (L1408-1421), which does not contain the pane. When a store is set again, a new vendor-list run starts, sets `loading` true, and clears it at its own settle. **No new handling is needed** (PM default confirmed). This case exists since 209 and is unchanged by 210.
- **(c) Current read fails (AC-11).** `.catch` runs (notify plus clears), then the current `.finally` clears `itemsLoading`. The pane hides and `t('eod.list.empty')` shows.
- **(d) Unmount.** Both cleanups set their flags. No state is written afterwards.
- **(e) A current read that never settles.** The pane stays up. That is R4-correct (the current run is in flight) and matches today's behaviour for a hung read after a vendor tap. Switching vendor, date or store supersedes the run and recovers. See §7.

### 4. R6 / AC-10: spec 209's AC-14 "dropped" decision still holds

209 §3 chose "dropped" for the A → B → A per-vendor round trip during a submit. It names one condition for revisiting that choice: FU-1 adding a **reload after write** path. 210 adds none:
- The item effect still re-runs only on a dep change. The submit path's L4 refetch is still behind `vendorCurrent()`, and nothing new re-reads A after the write.
- The cancel flag cancels only **superseded** runs. A's second reload is the current run, so it lands and still races the submit's landings, exactly as 209 §3 assumed.
- 209 §3's rationale ("the reload sets `existing` and the seeds together from one server row, so its lock always matches its wells") gets **stronger**: only the latest reload can land now, so a multi-hop A → B → A → B → A no longer lets an older A read overwrite the latest one (210 AC-9).

**209's AC-14 passes unedited.** Every switch in that test waits for `loaded()` before the next tap, so no item run is superseded while in flight and the cancel flag is inert. `loaded()` waits for the pane to go away, which with `listLoading` happens once both shares settle. Plain stack entries settle in the same `act` flush. The `v-1` reload is current, lands `NONE` → UNSUBMITTED with blank wells, and the submit's per-vendor landings are still dropped by 209's token term. Same result.

**209's AC-18 passes unedited.** Store-1's and store-2's schedule reads are both held, so `selectedVendorId` stays `null` and every item-effect run takes the early branch (`itemsLoading` false). `loading` is held true by store-2's current run (I-V), so the pane shows, and no chips or `noneToday` text render. When store-2 resolves `[v-3, v-4]`, the `v-3` run sets `itemsLoading` true, then settles, and `loaded(api, 'item-3')` passes.

The same reasoning covers 209's AC-15 to AC-17 (vendor null during the held read), and every 208 / 200 / 172 / base fixture: all use plain entries, so both shares settle in one flush and the settled screens are unchanged (R7).

### 5. Tests: `src/screens/staff/screens/EODCount.itemLoadStale.spec210.test.tsx` (new)

**Harness.** Copy it from [EODCount.staleLandings.spec209.test.tsx](../src/screens/staff/screens/EODCount.staleLandings.spec209.test.tsx) L24-308, verbatim where listed:
- **Mocks.** All `jest.mock` seams as they are: `useEodSubmit` (`mockSubmit`), `@react-navigation/native`, `supabase` (`mockQueryBuilder` with the deferred-entry `maybeSingle` / `then`, and the `user_count_orders` side channel), `yesterdayStatus` (`mockYesterdayIncomplete`), `submittedStatus` (`mockSubmittedVendorIds`), `borrowSources` (`mockFetchBorrowSources`), `stockCheck` (`mockFetchCurrentStock`) and `notifyBackendError` (`mockNotify`). Keep the stock-check and borrow-source mocks even though no test exercises them, so every read except the three under test stays off the shared stack.
- **Fixtures and helpers.** `NAMES`, `ITEM`, `TODAY`, `yesterdayIso`, `vendorsFixture`, `itemsFixture`, `NONE`, `FAILED`, `ownSubmission`, `units`, `deferred`, `pressKeys`, `enterCount`, `flush`, `settle`, `loaded`, `chipSelected`, `statusLabel`, `wellValue` and `expectUnsubmitted`.
- **`beforeEach` / `afterAll`.** Verbatim, including both stores in `authState.stores`.
- **Drop** `source`, `borrowedLabel`, `countAndSubmit`, `toastPayloads`, `SUCCESS_TOAST`, `GREEN` / `RED` and `X` if unused. Neither `tsconfig.json` nor `tsconfig.test.json` sets `noUnusedLocals`, so this is tidiness, not a gate.
- **Add** `const EMPTY: QueryResult = { data: [], error: null };` and two small helpers:
  - `mounted(api)`: `await api.findByTestId('vendor-chip-v-2')` (the mount schedule has landed and `v-1` is selected).
  - `held()`: `deferred<QueryResult>()`.

**What `loaded()` means now.** The pane tracks only **current** runs, so `loaded(api, id)` passes while a superseded read is still held. That is exactly what the racing tests need.

**Stack order** (209 §5). Effects call `supabase.from` in declaration order, and each `async` fetch helper calls `from` synchronously before its first `await`:
- **Mount:** `order_schedule` → `item_vendors(v-1)` → `eod_submissions(v-1)`.
- **Vendor tap:** `item_vendors(new)` → `eod_submissions(new)`.
- **Date flip or store change with a vendor selected:** `order_schedule(new)` → `item_vendors(new scope, old vendor)` → `eod_submissions(new scope, old vendor)`. If the new schedule's first vendor differs, a further `item_vendors(first)` → `eod_submissions(first)` pair follows once the schedule lands.
- **Off the stack:** `fetchUpdatedItemIds` (`supabase.rpc`), the count order (`user_count_orders` side channel), borrow sources, submitted ids and the yesterday nudge (mocked seams).

**Holding a read.** Put `d.promise` at its stack position. `item_vendors` is consumed through the builder's `then`, which chains the promise. `eod_submissions` is consumed through `maybeSingle`, which adopts it. Resolve inside `await act(async () => { d.resolve(...); })`, then `await flush()`. A rejection is `d.resolve(FAILED())`.

**Racing order.** Make the switch, let the switched-to scope settle (`loaded(...)` or an explicit pane assertion), **then** resolve the held superseded read. AC-3, AC-6, AC-7 and AC-8 hold **current** reads instead, and the AC text gives their order.

**Per-AC stacks and assertions.** Anything not listed follows the AC text.

| AC | Stack (in order) | Notes |
|---|---|---|
| AC-1 | `vendors[v-1,v-2]`, **X**=held, `ownSubmission('item-1',5)`, `items(v-2)`, `NONE`, then `NONE` (the post-submit refetch) | `mounted` → tap `v-2` → `loaded('item-2')` → `enterCount('item-2','7')` → resolve X with `items(v-1)`. Assert UNSUBMITTED, `wellValue('item-2') === '7'`, no `eod-well-item-1-units`, no pane. Then `mockSubmit.mockResolvedValue({ kind: 'success', submission_id: 'sub-1' })`, press `eod-submit`, and assert `mockSubmit.mock.calls[0][0]` `toMatchObject({ vendor_id: 'v-2', store_id: STORE, entries: [units('item-2', 7)] })` with exactly one call. |
| AC-2 | as AC-1, with no refetch entry | Resolve X with `FAILED()`. Assert no `'fetchItemsForVendor'` in `mockNotify.mock.calls.map(c => c[0])`, item-2 still shows `7`, UNSUBMITTED. |
| AC-3 | `vendors`, **X**=held, `NONE`, **Y**=held, `NONE` | `mounted` → assert the pane shows → tap `v-2` → `flush` → resolve X with `items(v-1)` → assert the pane shows and item-1 / item-2 wells are absent → resolve Y with `items(v-2)` → `loaded('item-2')`. |
| AC-4 | `vendors(today)`, **X**=held, `ownSubmission('item-1',5)`, `vendors[v-1,v-2]` (yesterday), `items(v-1)`, `NONE` | `mounted` → press `eod-date-yesterday` → `findByTestId('eod-late-banner')` → `loaded('item-1')` → `enterCount('item-1','3')` → resolve X with `items(v-1)`. Assert UNSUBMITTED and `wellValue('item-1') === '3'`. |
| AC-5 | `vendors(s1)`, **X**=held, `NONE`, `vendors[v-3,v-4]` (s2), `EMPTY` (store-2 `v-1` items), `NONE`, `items(v-3)`, `NONE` | `mounted` → `act(() => useStaffStore.setState({ activeStore: { id: STORE_2, name: 'Towson' } }))` → `loaded('item-3')` → resolve X with `items(v-1)` (arm 1) or `FAILED()` (arm 2). Use `EMPTY` for the (store-2, `v-1`) pair, so the late store-1 read is the only source of `item-1`. |
| AC-6 | `vendors(today)`, `items(v-1)`, `NONE`, **S**=held (yesterday schedule), `items(v-1)`, `NONE` | `loaded('item-1')` → press Yesterday → `flush` → assert the pane shows, no item-1 well and no `eod-counted-label` → resolve S with `vendors[v-1,v-2]` → `loaded('item-1')`. |
| AC-6r (recommended extra; not in the AC list) | `vendors(today)`, `items(v-1)`, `NONE`, `vendors[v-1,v-2]` (yesterday), **I**=held, `NONE` | Reverse order: the schedule settles first. After Yesterday + `flush`, assert the pane **still** shows and no item-1 well renders (today the vendor-list `.finally` would expose Today's row here). Resolve I with `items(v-1)` → `loaded('item-1')`. This pins R4's "or the current item-load run" and makes M-R4b provable on a date flip. |
| AC-7 | `vendors(s1)`, `items(v-1)`, `NONE`, **S**=held (s2 schedule), `items(v-1)` (store-2 `v-1`), `NONE`, **V**=held (`item_vendors(v-3)`), `NONE` | `loaded('item-1')` → store-2 → `flush` → assert the pane shows → resolve S with `vendors[v-3,v-4]` → `flush` → assert the pane **still** shows → resolve V with `items(v-3)` → `loaded('item-3')` → assert no item-1 well. |
| AC-8 | `vendors(today)`, `items(v-1)`, `NONE`, **S**=held, **I**=held, `NONE` | `loaded('item-1')` → Yesterday → `flush` → resolve S with `vendorsFixture([])` (arm 1) or `FAILED()` (arm 2) → `flush` → assert no pane and `t('eod.vendor.noneYesterday')` shows (arm 2 also asserts `mockNotify` with `'fetchVendorsForToday'`) → resolve I with `items(v-1)` (arm 1) or `FAILED()` (arm 2) → `flush` → assert nothing changed, no item-1 well, **no `eod-counted-label`** and no `'fetchItemsForVendor'` notify. The counted-label assertion is a strengthening: with `vendors` empty, the list branch never shows item rows, so only the list-chrome gates can reveal a stale `.then`. |
| AC-9 | `vendors`, `items(v-1)`, `NONE`, `items(v-2)`, `NONE`, **X**=held, `ownSubmission('item-1',5)`, `items(v-2)`, `NONE`, `items(v-1)`, `NONE` | Steps as in the AC. Each "let it load" is `loaded(...)`. After step 2, `flush` only. After step 5, assert `chipSelected('v-1')`, UNSUBMITTED and `wellValue('item-1') === '7'`. |
| AC-11 | `vendors`, `FAILED()`, `NONE` | Assert `mockNotify` was called with `('fetchItemsForVendor', expect.any(Error))` and the error's `message` is `'boom'`. Also assert no item-1 well, `t('eod.list.empty')` and no pane. |
| AC-12 | (a) `vendors`, `items(v-1)`, `NONE`. (b) as (a) but `ownSubmission('item-1',5)`. (c) (a) + `items(v-2)`, `NONE`. (d) (a) + `vendors[v-1,v-2]`, `items(v-1)`, `ownSubmission('item-1',3)`. (e) (a) + `vendors[v-3,v-4]`, `EMPTY`, `NONE`, `items(v-3)`, `NONE` | All plain entries. (b) asserts `t('eod.edit')`, `eod-prefill-banner` and `wellValue === '5'`. (d) asserts the late banner, Edit and `'3'`. |

AC-10 needs no new test: it is the unedited 209 file passing in the full `npx jest` run (§4).

### 6. AC-13: prove every guard by mutation

For each row below:
1. Apply that one mutation to `EODCount.tsx`.
2. Run only the 210 file under `--json`.
3. Record the red tests and the first failing assertion.
4. Restore the file and `cmp` it against a scratchpad backup. Use spec 209's method: copy the file to the session scratchpad and restore it in a `finally`.

| ID | Landing | Mutation | Must fail |
|---|---|---|---|
| M-then | item `.then` | drop `if (cancelled) return;` | AC-1, AC-4, AC-5 (arm 1), AC-9 |
| M-catch | item `.catch` | drop `if (cancelled) return;` | AC-2, AC-5 (arm 2), AC-8 (arm 2) |
| M-finally | item `.finally` | `() => setItemsLoading(false)` (unconditional) | AC-3 |
| M-R4a | R4, vendor share | item `.finally` also ends the vendor share: `if (!cancelled) { setItemsLoading(false); setLoading(false); }` (the pre-210 coupling, cancel flag kept) | AC-6, AC-7 (first "pane shows") |
| M-R4b | R4, item share | `const listLoading = loading;` (drop the item arm) | AC-3, AC-7 (second "pane still shows"), AC-6r if written |
| M-R5 | early branch | drop D3's `setItemsLoading(false)` | AC-8 (both arms) |
| M-key | run vs scope | replace the run flag with a scope-value check: capture `(activeStore.id, countIso, selectedVendorId)` at run start and land iff `scopeRef.current` equals it | AC-9 (R1 is per run, not per scope) |

M-key is not in AC-13's list, but it proves AC-9's purpose, in the same way 209's K1-K3 proved its keying. Report it.

**How to report.** Under `## Implementation notes`, add `### AC-13 mutation check` with spec 209's §6 columns: ID, landing, mutation, red test(s), first failing assertion (one line), restored (yes). Close with a line saying the final tree has every guard and the full gates (AC-14) are green on it. If a row turns nothing red, strengthen the test, never the guard, and say so.

### 7. Risks and tradeoffs

1. **Submit stays live during a load (pre-existing, adjacent, NOT fixed here; PM decision needed).** The Submit button (L1899-1905) is `disabled={items.length === 0 || forbidden}`. It is not gated on loading. The item effect does not clear `items` or the count maps when it starts. So during a vendor tap, a date flip or a store change, Submit stays pressable while the pane shows the **previous** scope's `items` and typed counts. `onSubmit` builds the payload with the **new** `selectedVendorId`. Example: the user counts all of `v-1`, taps `v-2`, and presses Submit before `v-2`'s read lands. That writes `v-1`'s counts under `vendor_id: 'v-2'`. This is the user story's "never submit another vendor's items" bug, but it is not a stale landing, so it is outside R1-R8 and outside every AC. 210 shortens nothing here and lengthens nothing (the pane already showed during a vendor-tap load). The smallest fix is `disabled={items.length === 0 || forbidden || listLoading}`, plus an `if (listLoading) return` in `onSubmit` for defense in depth, plus one test. I have **not** folded it into this design, because that would expand the agreed scope. **Recommendation:** add it to 210 as R9 if the PM agrees (one line, no fixture impact expected, because no existing test presses Submit mid-load), or file it as spec 211.
2. **Transitional frame on a different first vendor (residual, accepted).** When a new schedule lands with a different first vendor, React commits `selectedVendorId = v-3` and `loading = false` together. The `v-3` item run sets `itemsLoading` in the passive effect after that commit, which for a non-event (DefaultLane) update can land after a paint. For up to one frame, the (new scope, old vendor) list renders under the `v-3` chip. This is the same frame as the accepted "one-frame empty-list flash on mount" (out of scope), with non-empty content. Before 210, that content showed for the whole schedule read. It cannot produce a wrong write within that frame: a locked list shows Edit, a blank list fails the count gate, and an all-borrowed list needs Submit plus a stock check to start within one frame. Closing it is listed under the rejected alternatives in §2. Risk 1's fix would also close it.
3. **The pane can stay up longer than today, by design.** In the schedule-first order on a date or store flip, today's code hides the pane when the schedule settles and shows the old scope's items until the item read lands. 210 keeps the pane until both settle. R7 compares settled screens, which are identical. Only this transitional period differs, and R4 requires it.
4. **A hung current read now shows a spinner instead of stale content.** A date or store flip with a hung (new scope, old vendor) item read used to fall back to the old scope's rows once the schedule settled. Now the pane stays. That is correct (R4), and any switch recovers. supabase-js has no default request timeout, which is unchanged and out of scope.
5. **`loading` now means "vendor-list share".** It is a readability trap for future edits. Mitigated by the declaration comment (§2). The pane and the list-chrome gates must read `listLoading`.
6. **Stuck pane (R5).** This is the main new failure mode. It is closed by D3 and proven by AC-8 / M-R5. Case (b), store null in-mount, leaves `loading` true but unrendered. That is pre-existing since 209, and it resets on the next store.
7. **Object-keyed deps and StrictMode double-invoke.** Both cancel the previous run and re-read the same scope. Harmless.
8. **Harness timing / full jest.** Existing suites never hold an item read, and plain entries settle both shares in one flush, so their settled screens are unchanged. Run the **full** `npx jest`, plus `npm run typecheck:test` and `npm run typecheck` (AC-14). Report the local 24 × `TS2688 … '<name> 2'` artifact as 209's notes did. Do not delete the folders.
9. **Not applicable.** Migration ordering, RLS gaps, publication changes, performance on the 286 KB seed and edge-function cold start do not apply: there is no backend change. The runtime cost is one boolean state and one closure flag per item-load run.

### 8. Files the developer may touch

- `src/screens/staff/screens/EODCount.tsx`. Changes:
  - the `itemsLoading` state and the `listLoading` derivation next to L407, with the `loading` share comment;
  - the item-load effect's cancel flag, D1-D3 and the cleanup (§1, §2);
  - the four render reads switched to `listLoading` (D5).

  **The vendor-list effect (L825-860) gets zero diff.**
- `src/screens/staff/screens/EODCount.itemLoadStale.spec210.test.tsx` (new).
- `specs/210-staff-eod-item-load-stale-guard.md`: Status, `## Implementation notes` (AC-13 mutation table, gates, TS2688 note, preview skip) and `## Files changed`.

No other file. In particular, **no existing test file is edited**, including `EODCount.staleLandings.spec209.test.tsx` and `EODCount.nextVendor.spec208.test.tsx`. Do not move the harness into a shared module.

## Handoff
next_agent: frontend-developer
prompt: Implement against the design in this spec. After implementation,
  set Status: READY_FOR_REVIEW and list files changed under
  ## Files changed.
payload_paths:
  - specs/210-staff-eod-item-load-stale-guard.md

## Implementation notes

Frontend developer, 2026-11-29. Built to the `## Backend design` exactly:
- the §1 cancel flag on the item-load effect's `.then` / `.catch` / `.finally`, plus its cleanup;
- the §2 split into `loading` (vendor-list share) and `itemsLoading` (item share), with a derived `listLoading`, as D1-D5;
- the §3 early-branch `setItemsLoading(false)` (D3).

The `.then` and `.catch` bodies are byte-identical after their new leading `if (cancelled) return;`. The deps array is unchanged. `setEditing(false)`, `setRecountIds(new Map())`, the early branch's clears, the `borrowReqRef` bump and `loadBorrowSources` are untouched (R3). **The vendor-list effect has zero diff.** `git diff` on `EODCount.tsx` shows only the five D-sites and the `loading` declaration comment §2 asks for. The four render reads (`eod-counted-label`, search and view-toggle gates, and the pane ternary) now read `listLoading`. The Button's `loading={submitting}` prop is a different symbol and is unchanged. No existing test file was edited.

**Out of scope, as briefed.** §7 risk 1 (Submit stays pressable while the list loads) is not fixed here. It remains a candidate R9 or spec 211.

**Tests.** The new file is `EODCount.itemLoadStale.spec210.test.tsx`, with 18 tests:
- AC-1 to AC-9, with AC-5 and AC-8 in two arms each;
- AC-6r, the recommended extra from §5;
- AC-11;
- AC-12 (a) to (e).

AC-10 is the unedited 209 file passing in the full run. The harness is a copy of the 209 suite's (L24-308), with the §5 drops and adds:
- dropped: `source`, `borrowedLabel`, `countAndSubmit`, `toastPayloads`, `SUCCESS_TOAST`, `GREEN` / `RED`, `X`, and the then-unused `Toast` / `ServerEodSource` imports;
- added: `EMPTY`, `held()` and `mounted()`, plus three small conveniences (`notifiedOps()`, `switchToStore2()` and `resolveHeld()`, which resolves inside `act` and then flushes).

Each stack follows the §5 per-AC table. A few assertions go beyond the AC text:
- AC-1 also asserts `v-2` is still the selected chip;
- AC-4 asserts the late banner and the `(STORE, yesterday)` submitted-ids read;
- AC-7 asserts `v-3` is selected;
- AC-8 asserts no `eod-counted-label` in both arms, per §5;
- AC-12 (a) asserts `eod-counted-label` renders, and (e) asserts the store-2 read and `v-3`'s outstanding badge.

No mutation needed a test to be strengthened beyond these.

### AC-13 mutation check

Method: I copied the guarded `EODCount.tsx` to the session scratchpad. A node script then did the following for each ID below:
1. Applied that one string mutation. The script asserts that each target string occurs exactly once.
2. Ran only the 210 file under `--json`.
3. Copied the guarded file back in a `finally`.

After every row, `cmp` against the backup reported the files identical, and a final `cmp` before the gates did too. Unmutated, the file passes 18 / 18. M-key replaced the three cancel checks with `isStale()`, which compares `scopeRef.current` with the `(activeStore.id, countIso, selectedVendorId)` captured at run start.

| ID | Landing | Mutation | Red test(s) | First failing assertion | Restored |
|---|---|---|---|---|---|
| M-then | item `.then` | drop `if (cancelled) return;` | AC-1, AC-4, AC-5 (arm 1), AC-8 (arm 1), AC-9 | AC-1 / AC-4 / AC-9: `getByText('Submit')` not found (the late row locked the view to Edit); AC-5: `eod-well-item-3-units` not found; AC-8: `queryByTestId('eod-counted-label')` expected null | yes |
| M-catch | item `.catch` | drop `if (cancelled) return;` | AC-2, AC-5 (arm 2), AC-8 (arm 2) | `notifiedOps()` expected not to contain `'fetchItemsForVendor'`, got it | yes |
| M-finally | item `.finally` | `setItemsLoading(false)` unconditional | AC-3 | `getByTestId('eod-loading-pane')` not found after the late `v-1` resolve | yes |
| M-R4a | R4, vendor share | `.finally` also calls `setLoading(false)` (cancel flag kept) | AC-6, AC-7 | `getByTestId('eod-loading-pane')` not found while the new schedule read is held | yes |
| M-R4b | R4, item share | `const listLoading = loading;` | AC-3, AC-6r, AC-7 | `getByTestId('eod-loading-pane')` not found while the current item read is held | yes |
| M-R5 | early branch | drop D3's `setItemsLoading(false)` | AC-8 (arm 1), AC-8 (arm 2) | `queryByTestId('eod-loading-pane')` expected null after the schedule settles (pane stuck) | yes |
| M-key | run vs scope | value check against `scopeRef.current` instead of the run flag | AC-9 | `getByText('Submit')` not found (run X's row re-locked `v-1`) | yes |

Every row turned at least the tests the design names red. M-then also turned AC-8 (arm 1) red, through the counted-label strengthening. No guard was weakened and no test needed strengthening. The final tree has every guard, and the full gates below are green on it.

### Gates (final tree)

- **Full `npx jest`:** 328 / 328 suites, 4257 / 4257 tests, 17 / 17 snapshots. That is 209's 327 / 4239 plus the new file's 1 suite and 18 tests. The 210 file passes 18 / 18. These suites pass unedited: `EODCount.test.tsx`, `.borrowed.spec200`, `.noNeed.spec172`, `.nextVendor.spec208` and `.staleLandings.spec209`. The 209 suite's run includes AC-14 and AC-18, which covers AC-10.
- **`npm run typecheck:test`:** exit 0, 0 errors.
- **`npm run typecheck`:** 0 source errors. Run as-is on this machine, it exits 2 with exactly 24 errors, all `TS2688 Cannot find type definition file for '<name> 2'`. They match the 24 empty Finder-duplicate `node_modules/@types/* 2` folders (for example `node 2` and `react 2`). This is the same local artifact 209's notes describe. No error names a source file, and CI's clean install does not have the folders. I left them alone because they are out of scope.

### Browser preview: skipped

I did not do preview verification, by agreement with the coordinator. The bugs are timing races between a held PostgREST read and a user switch. The preview cannot hold a response at a chosen moment, so it cannot reproduce them reliably. There is no visible UI change outside those races: the settled screens are the same (R7). The behaviour is proven in jest with deferred stack entries, and each guard is proven by the mutation check above.

## Files changed

- `src/screens/staff/screens/EODCount.tsx` (modified):
  - the `itemsLoading` state, the derived `listLoading` and the `loading`-share comment (D4);
  - on the item-load effect: the `cancelled` flag and its cleanup (R1), `setItemsLoading(true)` (D1), the guarded `.then` / `.catch`, the guarded `.finally` (D2), and the early-branch `setItemsLoading(false)` (D3);
  - the four render reads switched to `listLoading` (D5).

  The vendor-list effect is unchanged.
- `src/screens/staff/screens/EODCount.itemLoadStale.spec210.test.tsx` (new): AC-1 to AC-9, AC-6r, AC-11 and AC-12 (a) to (e), on a harness copied from the 209 suite.
- `specs/210-staff-eod-item-load-stale-guard.md`: Status, implementation notes and this list.

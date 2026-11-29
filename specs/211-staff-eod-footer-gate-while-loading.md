# Spec 211: Gate the staff EOD footer while the list is loading

Status: READY_FOR_REVIEW

Origin: [spec 210](210-staff-eod-item-load-stale-guard.md) design §7 risk 1 ("Submit stays live during a load"). Spec 210's security-auditor rated it a pre-existing **Medium** ("Submit while loading") and a pre-existing **Low** (Edit and Cancel stay live while the list loads) ([reviews/security-auditor.md](210-staff-eod-item-load-stale-guard/reviews/security-auditor.md), "Pre-existing, out of scope"). The release proposal recommends it as spec 211, "do this one soon" ([reviews/release-proposal.md](210-staff-eod-item-load-stale-guard/reviews/release-proposal.md), step 3). The requester (coordinator, 2026-11-29) settled the fix shape, the optional scope-key choice, what stays unchanged, the scope, the test track, the gates, the preview skip and the commit order. See "Open questions resolved".

Baseline: **the working tree with spec 210 applied.** Spec 210 is SHIP_READY but **uncommitted**. HEAD is `d0e1259` (spec 209). The 210 edits to [src/screens/staff/screens/EODCount.tsx](../src/screens/staff/screens/EODCount.tsx) (`itemsLoading`, the derived `listLoading`, the item-load cancel flag) and the new `EODCount.itemLoadStale.spec210.test.tsx` are in the tree but not in git. This spec builds on them. 210's reviewers recorded the guarded `EODCount.tsx` as md5 `b722607be2d53c87319602387a6b5541`. If the file differs when the build starts, re-diff it against that shape before editing. Line numbers below point at that tree. They are pointers, not contracts.

## User story

As a staff member doing the end-of-day count, I want the Submit, Edit and Cancel buttons to do nothing while the item list is loading after I switch vendor, count date or store, so that one tap during the spinner can never write the previous vendor's or day's counts under the vendor or day I just switched to.

## Current behavior (verified in the tree, 2026-11-29)

**The footer** (L1891-1928) stays rendered during a load. It is outside the `listLoading ? <loading pane> : …` ternary (L1800). It holds three buttons:
- **Cancel** (L1902-1909): `testID="eod-cancel-edit"`, `onPress={onCancelEdit}`. Rendered when `existing != null && editing`. No `disabled` prop.
- **Edit** (L1912-1917): `testID="eod-submit"`, `onPress={() => setEditing(true)}`. Rendered when `inputsLocked` (L497: `existing != null && !editing`). No `disabled` prop.
- **Submit** (L1919-1925): `testID="eod-submit"`, `onPress={onSubmit}`, `disabled={items.length === 0 || forbidden}`, `loading={submitting}`.

None of the three is gated on `listLoading` (L414: `loading || itemsLoading`, from spec 210).

**State kept across a switch.** The item-load effect (L886-950) does not clear `items`, `existing`, `caseCounts`, `unitCounts` or `noNeed` when a run starts. It only calls `setEditing(false)`, `setRecountIds(new Map())` and `setItemsLoading(true)`. So during a load after a vendor switch, a Today/Yesterday flip or a store change, the previous scope's items, `existing` and count maps are still in state behind the pane.

**`onSubmit`** (L1064-1391) is called only from the footer Submit button (L1921; no other caller, by grep). It reads the current render's `activeStore`, `selectedVendorId` and `dayOffset`:
- the first guard (L1065) is `!activeStore || !selectedVendorId || submitting`;
- the completeness gate (L1097) checks the old scope's `items`, so a fully counted previous scope passes it;
- the entries (L1125-1145) are built from the old scope's `items` and count maps;
- the payload (L1238-1249) pairs them with the **new** `vendor_id` and the **new** `date`.

So one Submit tap during the spinner writes the old scope's counts under the new vendor or date:
- **Vendor switch.** The user counts all of `v-1` (unsubmitted), taps `v-2` and presses Submit before `v-2`'s read lands. `v-1`'s entries are written as `v-2`'s submission. If `v-2` was already submitted, that record is overwritten (the writer fully replaces entries, `supabase/migrations/20261110130000_staff_eod_skip_unknown_items.sql`).
- **Date flip (worse).** The user has Today's `v-1` counts typed, flips to Yesterday and presses Submit during the load. Same vendor, so every entry passes the store filter and the junction-scoped on-hand write. Today's counts replace Yesterday's kept `v-1` submission (spec 186 kept business record) and set on-hand stock from them.
- **Store change.** Reachable in-mount only through `useStaffStore.setState` (the in-screen store switch unmounts the screen), as the 208-210 tests do. Store-1's entries go under `store_id` store-2. The server drops ids that are not at that store, so this is defense in depth.

This is not a tenant leak. `staff_submit_eod` gates on `auth_can_see_store(p_store_id)` and the date window. It is a data-integrity bug that needs one tap during a visible spinner.

**Edit and Cancel during a load (the Low).** No wrong-scope write follows:
- **Edit.** During a load out of a locked vendor, `existing` is still the old vendor's, so Edit shows. A press runs `setEditing(true)`. The item effect resets `editing` only at run start (L890), not when the run lands. So if the new vendor has a submission, it opens in EDITING instead of SUBMITTED_LOCKED. That breaks spec 129's "a vendor switch lands in that vendor's own derived state".
- **Cancel.** `onCancelEdit` (L787-794) re-seeds the old vendor's `existing` into the count maps and clears `editing`. The new run's `.then` replaces the maps when it lands. Because every item-effect run starts with `setEditing(false)`, Cancel is reachable mid-load only after an Edit press mid-load. So once Edit is gated, Cancel mid-load cannot be reached through the UI. The Cancel gate is defense in depth (see AC-5).

## Requirements

- **R1. Submit is disabled while the list loads.** The Submit button's `disabled` becomes `items.length === 0 || forbidden || listLoading`. With `listLoading` true, the button renders `accessibilityState.disabled === true`, and a press calls nothing.
- **R2. `onSubmit` refuses while the list loads (defense in depth).** `onSubmit` returns early when `listLoading` is true, **before any side effect**. That means no `Toast.show`, no `setSearch`, no `setPendingFocusId` (keypad jump), no `setSubmitting`, no `fetchCurrentStock` and no `submit`. `listLoading` is added to the `useCallback` deps (L1391). Whether the check joins the L1065 guard or sits on its own line is the architect's call.
- **R3. Edit and Cancel are disabled while the list loads.** Both get `disabled={listLoading}` (or an equivalent expression on the same condition). With `listLoading` true, each renders `accessibilityState.disabled === true`, and a press changes no state. No handler-level check is required in `onCancelEdit` or the inline Edit handler. If the architect adds one, AC-8's table gets a row for it.
- **R4. The footer stays rendered, disabled rather than hidden.** During a load the footer, the `QueueIndicator` and whichever of Cancel / Edit / Submit the current state shows all stay mounted. The labels are unchanged (`t('eod.submit')`, `t('eod.submitting')`, `t('eod.edit')`, `t('eod.cancel')`). The only visible change is the staff `Button`'s existing disabled styling while `listLoading` is true.
- **R5. Everything else is unchanged.**
  - The loading pane (`eod-loading-pane`), its timing and the `listLoading` derivation are unchanged.
  - With `listLoading` false, every footer behaviour is byte-identical: the enable rules (`items.length === 0 || forbidden`, `loading={submitting}`), the completeness gate, the stock check, the payload, the outcome branches and every `Toast.show` payload.
  - The 208 guards (`promptTokenRef`, the next-vendor prompt), the 209 guards (`scopeRef`, `storeCurrent` / `chipSetCurrent` / `vendorCurrent`, the vendor-list cancel flag) and the 210 guards (the item-load cancel flag, `itemsLoading`, D1-D5) get zero diff.
  - Vendor chips and the Today/Yesterday toggle stay tappable during a load (210 "Out of scope").
- **R6. Optional, the architect decides: a loaded-scope key.** Record the `(storeId, countIso, vendorId)` that `items` was loaded for, set in the same `.then` that calls `setItems`. `onSubmit` then refuses unless that key equals the current scope. The PM does **not** require it. The risk it closes is the sub-frame window in 210 design §7 risk 2. When a new schedule lands with a different first vendor, React commits `selectedVendorId = v-3` and `loading = false` together. The `v-3` item run sets `itemsLoading` only in the passive effect after that commit. For that frame, `listLoading` is false and the old scope's items are in state, so R1 and R2 do not block a tap. 210's auditor judged a wrong write within one frame implausible but not impossible. If adopted:
  - the key is per scope value, set only by a current item run's `.then`, and the early branch and `.catch` leave it non-matching;
  - it must not change any R5 behaviour or any 208/209/210 guard;
  - the design states how a test proves it, or why it is defense in depth that jest cannot observe (`act` flushes passive effects before any assertion, 210 design §2 last rejected alternative).

  If not adopted, the design records the residual risk as accepted, as 210 §7 risk 2 did.
- **R7. Frontend only.** No migration, RPC, edge function, RLS, `config.toml`, `src/lib/db.ts`, admin store or `useStaffStore` change. `staff_submit_eod` is unchanged. The change stays inside the `src/screens/staff/` carve-out (CLAUDE.md, spec 063).

## Acceptance criteria

All criteria are jest tests in a **new** file, `src/screens/staff/screens/EODCount.footerGate.spec211.test.tsx`. Its harness is **copied** from [EODCount.itemLoadStale.spec210.test.tsx](../src/screens/staff/screens/EODCount.itemLoadStale.spec210.test.tsx) (L23-304):
- the mocks and seams: `mockSubmit`, the deferred result stack, `mockSubmittedVendorIds`, `mockFetchBorrowSources`, `mockFetchCurrentStock`, `mockNotify`;
- the fixtures and helpers: `vendorsFixture`, `itemsFixture`, `NONE`, `EMPTY`, `FAILED`, `ownSubmission`, `units`, `deferred`, `held`, `enterCount`, `flush`, `settle`, `loaded`, `mounted`, `chipSelected`, `wellValue`, `expectUnsubmitted`, `switchToStore2` and `resolveHeld`.
- Add `Toast` (globally mocked in `tests/jest.setup.ts`) and a `toastPayloads()` helper, copied from the 209 suite.

No existing test file is edited.

Stack order follows 209 design §5 and 210 design §5. A Submit-during-load test **must** make its press while the old scope's fully counted items and count maps are still in state. That means no new-scope item read has landed. Hold the `item_vendors` read of the run started by the switch. Holding `item_vendors` holds the whole `Promise.all`. Without the gates, such a press would send a submit. AC-8 proves this.

Unless stated otherwise:
- store `store-1` schedules `v-1` (Sysco, `item-1`) and `v-2` (US Foods, `item-2`), and `v-1` is selected on mount;
- "counted" means `item-1`'s units well holds `4`, entered with `enterCount`, and unsubmitted;
- "**Submit is inert**" means `eod-submit` renders with label `t('eod.submit')` and `accessibilityState.disabled === true`. After `fireEvent.press(eod-submit)` and a `flush`:
  - `mockSubmit` and `mockFetchCurrentStock` were not called;
  - `Toast.show` was not called;
  - `eod-sheet-title` is absent (no keypad jump);
- "**the footer stays**" means `eod-submit` and `eod-queue-indicator` are present while `eod-loading-pane` shows.

**Submit during a load (R1, R4)**
- [ ] **AC-1 (vendor switch).** `v-1` loaded and counted. Tap `vendor-chip-v-2`, holding `v-2`'s `item_vendors` read. The pane shows, the footer stays and Submit is inert. Resolve the held read with `item-2` and no submission. After settling:
  - `eod-submit` has `accessibilityState.disabled === false`;
  - `mockSubmit` still has 0 calls (the press during the load was not replayed).

  Then (**Submit works again**) enter `7` on `item-2` and press Submit. `mockSubmit` is called once, with `{ store_id: 'store-1', vendor_id: 'v-2', date: TODAY(), entries: [units('item-2', 7)] }`.
- [ ] **AC-2 (date flip), two arms.** Today's `v-1` loaded and counted. Press `eod-date-yesterday`.
  - **(a) Both shares loading.** Hold Yesterday's `order_schedule` read and the (Yesterday, `v-1`) `item_vendors` read. Submit is inert. Resolve the schedule with `[v-1, v-2]`, then the item read with `item-1`. Its `eod_submissions` entry is a Yesterday `v-1` submission row (`item-1` = 3).
  - **(b) Item share only.** Yesterday's schedule resolves `[v-1, v-2]` at once. Hold the (Yesterday, `v-1`) `item_vendors` read. Submit is inert, with the pane showing through `itemsLoading` alone. Resolve it as in (a).

  In both arms, after settling:
  - `v-1` is SUBMITTED_LOCKED (Edit shows) and `item-1`'s well shows `3`;
  - `mockSubmit` has 0 calls, so Yesterday's kept record was not touched.

  Then (**Submit works again**) press Edit, enter `6` on `item-1` and press Submit. `mockSubmit` is called once, with `{ vendor_id: 'v-1', date: yesterdayIso(), entries: [units('item-1', 6)] }`.
- [ ] **AC-3 (store change, in-mount).** Store-1's `v-1` loaded and counted. `switchToStore2()`. Hold store-2's `order_schedule` read and the (store-2, `v-1`) `item_vendors` read. Submit is inert. Resolve the schedule with `[v-3, v-4]`; `v-3`'s reads resolve `item-3` with no submission. The superseded (store-2, `v-1`) read may be resolved late with `EMPTY` or left held. After settling:
  - `item-3` renders and `v-3` is selected;
  - `mockSubmit` has 0 calls.

  Then (**Submit works again**) enter `2` on `item-3` and press Submit. `mockSubmit` is called once, with `{ store_id: 'store-2', vendor_id: 'v-3', entries: [units('item-3', 2)] }`.

**Edit and Cancel during a load (R3)**
- [ ] **AC-4 (Edit is inert).** `v-1` loaded with a `v-1` submission row (`item-1` = 5), so it is SUBMITTED_LOCKED. Tap `v-2`, holding `v-2`'s `item_vendors` read. Its `eod_submissions` entry is a `v-2` submission row (`item-2` = 9). During the load:
  - the Edit button (`eod-submit`, label `t('eod.edit')`) renders with `accessibilityState.disabled === true`;
  - after `fireEvent.press` on it, `eod-cancel-edit` is absent and the label is still `t('eod.edit')`.

  Resolve the held read with `item-2`. After settling, `v-2` is SUBMITTED_LOCKED: `t('eod.edit')` shows, `t('eod.submit')` and `eod-cancel-edit` are absent, and `item-2`'s well shows `9`. That is spec 129's own-derived-state rule.
- [ ] **AC-5 (Cancel is inert; defense in depth).** As AC-4 up to the held load. Cancel cannot be reached mid-load through the UI once Edit is gated ("Current behavior"). The test reaches EDITING by calling the Edit `Button` element's `onPress` prop directly, inside `act`. That deliberately bypasses `disabled` and simulates a tap the Edit gate would block. Then:
  - `eod-cancel-edit` renders with `accessibilityState.disabled === true`;
  - after `fireEvent.press` on it, `eod-cancel-edit` is still present (`editing` is unchanged).

  The proposed way to find the element is `api.UNSAFE_getAllByType(Button)` (imported from `../components/Button`), filtered on `props.testID === 'eod-submit'` and `props.label === t('eod.edit')`. The architect may choose another mechanism that reaches EDITING mid-load without editing `EODCount.tsx` for testability.

**`onSubmit` early return (R2)**
- [ ] **AC-6 (the handler refuses on its own).** The Submit button's `disabled` hides R2 from `fireEvent.press`, so this test calls the Submit `Button` element's `onPress` prop directly, inside `act`. It finds the element the same way AC-5 does, with `props.label === t('eod.submit')`. Setup as AC-1: `v-1` counted, tap `v-2`, `v-2`'s `item_vendors` held. Call `onPress()` and `flush`. Then:
  - `mockSubmit`, `mockFetchCurrentStock` and `Toast.show` were not called;
  - `eod-sheet-title` is absent;
  - `eod-submit`'s `accessibilityState.busy` is `false` (no `setSubmitting`).

  Release the held read and settle. `mockSubmit` still has 0 calls. If the architect proves R2 another way, the design names it, and AC-8's M-submit-return row points at that test instead.

**Non-loading behaviour unchanged (R5)**
- [ ] **AC-7 (normal flow).** With no switch during any read, each has a passing test in the 211 file:
  - **(a) Submit.** On mount, `eod-submit` has `accessibilityState.disabled === false` once loaded. Count `item-1` and press Submit. `mockSubmit` is called once, with `{ store_id: 'store-1', vendor_id: 'v-1', date: TODAY(), entries: [units('item-1', 4)] }`. `toastPayloads()` equals `[{ type: 'success', text1: t('eod.toast.submitted'), position: 'bottom' }]`.
  - **(b) Completeness gate.** Press Submit with `item-1` blank. `mockSubmit` is not called. `toastPayloads()` equals the existing `countAllTitle` / `countAllRemaining` payload (`count: 1`). `eod-sheet-title` opens.
  - **(c) Edit, then Cancel.** `v-1` with a submission row (`item-1` = 5). Edit is enabled. Press Edit: `t('eod.submit')` and `eod-cancel-edit` show, both enabled. Enter `8` and press Cancel. The well shows `5` and the view is SUBMITTED_LOCKED.
  - **(d) Edit, then Submit.** As (c), but press Submit after entering `8`. `mockSubmit` is called once, with `entries: [units('item-1', 8)]`.
  - **(e) Empty list.** A vendor with no items (`EMPTY`). `eod-submit` has `accessibilityState.disabled === true` and `t('eod.list.empty')` shows. This is the existing `items.length === 0` rule.

**Proof and gates**
- [ ] **AC-8 (each gate is proven).** Each mutation below, applied alone, turns at least the named test red. The two Submit gates mask each other: with only one removed, a press still writes nothing. So the Submit-during-load tests assert the **disabled state** as well as the no-call outcome. M-submit-disabled turns them red through the disabled assertion, and M-submit-return turns AC-6 red.

  | ID | Gate | Mutation | Must fail |
  |---|---|---|---|
  | M-submit-disabled | Submit `disabled` (R1) | drop `\|\| listLoading` | AC-1, AC-2 (a) and (b), AC-3 |
  | M-submit-return | `onSubmit` early return (R2) | drop the `listLoading` check | AC-6 |
  | M-edit | Edit `disabled` (R3) | drop the Edit gate | AC-4 |
  | M-cancel | Cancel `disabled` (R3) | drop the Cancel gate | AC-5 |

  If the design adopts R6, it adds a row for the key, or states why no jest test can observe it. The implementation notes record a mutation table in spec 209 §6 / spec 210 format: ID, gate, mutation, red test(s), first failing assertion, restored. The table ends with a line saying the final tree has every gate. If a mutation turns nothing red, strengthen the test rather than weaken the gate, and say so. Use 210's method: back up `EODCount.tsx` to the session scratchpad, apply one string mutation (assert it occurs exactly once), run only the 211 file, restore in a `finally`, and `cmp` against the backup.
- [ ] **AC-9 (existing suites untouched).** Every existing test file passes **unedited**. That includes `EODCount.test.tsx`, `EODCount.borrowed.spec200.test.tsx`, `EODCount.noNeed.spec172.test.tsx`, `EODCount.nextVendor.spec208.test.tsx`, `EODCount.staleLandings.spec209.test.tsx` and `EODCount.itemLoadStale.spec210.test.tsx`. If an existing test turns red because it presses Submit, Edit or Cancel while the list is loading, stop and escalate to the user. Do not edit the fixture.
- [ ] **AC-10 (gates).**
  - Full `npx jest` (not a subset), `npm run typecheck:test` and `npm run typecheck` pass.
  - Locally, `npm run typecheck` shows 24 `TS2688 Cannot find type definition file for '<name> 2'` errors. They come from empty Finder-duplicate `node_modules/@types/* 2` folders, are unrelated, and do not reproduce on CI's clean install (209 and 210 implementation notes). The notes report source-error count 0 and name the artifact. They do not delete the folders.

## In scope

- R1-R3 in `src/screens/staff/screens/EODCount.tsx`: the Submit `disabled` term, the `onSubmit` early return (plus its dep), and the Edit and Cancel `disabled` gates.
- R6 only if the architect adopts it.
- The new test file `EODCount.footerGate.spec211.test.tsx`, with a harness copied from the 210 suite.
- Implementation notes covering the AC-8 mutation table, the gates, the TS2688 note, the preview skip, and the 211-only diff (see "Commit").

## Out of scope (explicitly)

- **Hiding the footer, or a "loading" label or spinner on the buttons.** R4 keeps it rendered and disabled, with the labels unchanged.
- **Clearing `items` / `existing` / the count maps when a load starts.** That is an alternative fix, but it changes the item effect that 210 just guarded and the settled-screen behaviour 208-210 fixtures rely on.
- **Blocking vendor-chip or Today/Yesterday taps during a load.** Carried from 210. Switching stays allowed, and only the footer is gated.
- **A server-side guard** (for example, `staff_submit_eod` rejecting entries whose items are not linked to `vendor_id`). The requester kept this frontend-only (R7). A backend check would need its own spec, migration and pgTAP track.
- **Making R6 mandatory.** It is the architect's call. The residual frame is accepted if R6 is not adopted.
- **Spec 210 code-reviewer nits** (the `:906` comment, `held()` folding, AC-8/AC-11/AC-12 test tidy-ups, the `resolveHeld` comment). Most edit the 210 test file, which must stay untouched, and none are needed for this fix.
- **A superseded borrow-source rejection still toasting `fetchBorrowSources`.** Pre-existing, and left alone by 210 R3.
- **A `showListChrome` const, and moving the copied harness into a shared `testUtils` module.** Refactors across files and suites.
- **FU-2 / FU-3 from 209, the one-frame empty-list flash on mount, the midnight `dateIso` / `countIso` split.** Carried forward unchanged.
- **Clearing the local TS2688 artifact.** Local housekeeping.
- **Backend, schema, RPC, edge function, RLS, realtime, `db.ts`, admin Cmd UI and `app.json` identity.** None needed or touched.

## Open questions resolved

- Q: What is the fix shape? → A: The footer is inert while `listLoading` is true. Submit gets `|| listLoading` in `disabled`. `onSubmit` returns early on `listLoading` as defense in depth. Edit and Cancel are disabled on the same condition (R1-R3). (Requester.)
- Q: Should `onSubmit` record the loaded `(store, date, vendor)` scope and refuse a mismatch? → A: Optional, the architect's design choice. The PM does not require it. It closes the sub-frame window between a scope change and the item effect setting `itemsLoading` (210 design §7 risk 2). If it is not adopted, that risk is recorded as accepted (R6). (Requester.)
- Q: Does anything visible change? → A: No, apart from the `Button`'s existing disabled styling during a load. The spinner, the button labels and the non-loading behaviour are unchanged. The footer stays rendered, disabled rather than hidden. Toast payloads and the 208/209/210 guards are untouched (R4, R5). (Requester.)
- Q: Is the Edit/Cancel Low in scope? → A: Yes, by gating the whole footer (R3). It has no wrong-scope write. (Requester; matches the 210 auditor's suggestion.)
- Q: Backend changes? → A: None. This is frontend-only, inside `src/screens/staff/`. No migration, RPC, edge function, `db.ts` or store change, and `staff_submit_eod` is unchanged (R7). (Requester.)
- Q: What is the test track? → A: jest only. The tests go in a new file, `EODCount.footerGate.spec211.test.tsx`, with the deferred-promise harness copied from the 210 suite. They cover Submit during vendor-switch, date-flip and store-change loads, Submit working again after the load, Edit and Cancel being inert, the normal flow, and a mutation-sensitivity AC for all four gates (AC-1 to AC-8). (Requester.)
- Q: How does a test prove the `onSubmit` early return, given the disabled button hides it? → A: AC-6 calls the Submit `Button` element's `onPress` prop directly, which bypasses `disabled`. The architect may pick another mechanism and update AC-8's row to match. The same technique reaches EDITING mid-load for the Cancel gate (AC-5), because Cancel cannot be reached through the UI once Edit is gated. (PM, per the requester's direction.)
- Q: Do existing tests change? → A: No. Every existing test file is untouched, including the 208, 209 and 210 files (AC-9). (Requester.)
- Q: What are the gates? → A: Full `npx jest`, `npm run typecheck:test` and `npm run typecheck`. The local TS2688 artifact is noted, not fixed (AC-10). (Requester.)
- Q: Is browser preview verification needed? → A: Skipped, for the same reason as 209 and 210. The bug needs a tap while a PostgREST read is held, and the preview cannot hold a response at a chosen moment. jest with deferred reads plus the mutation check is the proof. (Requester.)
- Q: When is the work committed? → A: Not until the user says so in chat. 210 and 211 are committed separately. (Requester; standing project policy.)

No question is left open.

## Dependencies

- **Spec 210** (the baseline; SHIP_READY, **uncommitted** in the working tree): `itemsLoading`, `listLoading` (L412-414), the item-load cancel flag, design §7 risks 1 and 2, the auditor's Medium and Low, and the deferred-promise harness this spec copies.
- **Spec 209** (`d0e1259`, HEAD): `scopeRef`, the submit-path landing predicates (left alone), and the stack-order notes in design §5.
- **Spec 208:** `promptTokenRef` and the next-vendor prompt. Left alone. "Continue" starts a vendor load, so the footer is inert during it too, which is intended.
- **Spec 200:** the all-borrowed stock check inside `onSubmit`. R2 returns before it.
- **Spec 186:** kept business records, which is why the date variant matters.
- **Spec 129:** the lock / edit state machine (Edit, Cancel, `inputsLocked`, own-derived state on a vendor switch).
- **Specs 062 / 063:** the staff EOD screen and the `src/screens/staff/` carve-out.

## Project-specific notes

- **Cmd UI section / legacy.** None. This is the staff surface, [src/screens/staff/screens/EODCount.tsx](../src/screens/staff/screens/EODCount.tsx). No admin Cmd UI change.
- **Per-store or admin-global.** Per-store, per count date and per vendor, inside the staff screen's existing scope. No new reads or writes. RLS and `staff_submit_eod`'s store and date gates are unchanged.
- **Realtime channels touched.** None. The staff stack does not subscribe (spec 062).
- **Migrations needed.** No.
- **Edge functions touched.** None.
- **Web/native scope.** Both. The staff `Button` is a `Pressable` with `disabled` / `accessibilityState`, and has no platform branch.
- **Tests.** jest track only. No pgTAP and no shell smoke.
- **Risk: masked gates.** The Submit `disabled` term and the `onSubmit` early return each block the write alone. A test that only asserts "no `mockSubmit` call" proves neither. AC-1 to AC-3 assert the disabled state, and AC-6 bypasses `disabled`. The same applies to Edit masking Cancel (AC-5). AC-8 is the guard rail.
- **Risk: direct `onPress` invocation.** AC-5 and AC-6 reach a handler through the composite element's props (`UNSAFE_getAllByType`). That couples the tests to the `Button` component's prop names (`onPress`, `testID`, `label`). The coupling is acceptable for a defense-in-depth proof. The architect may replace it.
- **Risk: an existing test pressing a footer button mid-load.** No existing suite is known to do this. Plain stack entries settle both loading shares in one flush, and existing tests wait for rows before pressing. If one does, AC-9 says escalate rather than edit. Run full `npx jest`, not a subset: behaviour changes in this screen have turned `main` red before through suites outside the obvious file.
- **Risk: `onSubmit` identity.** Adding `listLoading` to the deps gives `onSubmit` a new identity on each load toggle. Its only consumer is the footer `Button`'s `onPress`, so this is harmless.
- **Browser preview.** Skipped, see "Open questions resolved".
- **Commit.** None until the user's explicit go-ahead. 210 and 211 are committed **separately**, and both touch `EODCount.tsx`. The implementation notes therefore list the 211-only hunks: the Submit `disabled` term, the `onSubmit` check and its dep, the Edit and Cancel gates, and R6 if adopted. That lets the reviewers and the eventual commit separate them from 210's uncommitted hunks. Committing 210 first is the simplest order. If 211 has to land first, use the shared-index method the user has used before.

## Backend design

Architect, 2026-11-29. Line numbers point at the working tree: HEAD `d0e1259` plus spec 210's uncommitted edits to [src/screens/staff/screens/EODCount.tsx](../src/screens/staff/screens/EODCount.tsx). They are pointers, not contracts. **Before editing, the developer runs `md5` on `EODCount.tsx` and compares it with 210's recorded `b722607be2d53c87319602387a6b5541`.** If they differ, re-diff the file against 210's `## Files changed` before going on. No 210 line is altered by this design.

### 0. Scope check: no backend impact

- **Data model / migrations.** None. No migration file.
- **RLS.** None. No new reads or writes. `staff_submit_eod` keeps its `auth_can_see_store(p_store_id)` and date-window gates.
- **API contract.** None. No new PostgREST call and no RPC. The submit payload shape is unchanged.
- **Edge functions / `config.toml`.** None.
- **`src/lib/db.ts`.** Untouched. The change stays inside the `src/screens/staff/` carve-out (spec 063).
- **Realtime.** None. The staff stack does not subscribe (spec 062). `supabase_realtime` membership is unchanged, so no `docker restart supabase_realtime_imr-inventory` step is needed.
- **Admin store / `useStaffStore`.** Untouched. All the state involved is screen-local. Optimistic-then-revert does not apply. No new `notifyBackendError` call.

One screen file changes, in three 211-only hunks (§6), and one new test file is added.

### 1. Facts about the staff `Button` that the tests rely on

Verified in [src/screens/staff/components/Button.tsx](../src/screens/staff/components/Button.tsx) and in the installed `@testing-library/react-native` 13 and `react-native` 0.81.5:

- **`loading` already disables.** `isDisabled = disabled || loading` (L38). Both go to the `Pressable`'s `disabled` and to `accessibilityState`.
- **`accessibilityState` is `{ disabled: isDisabled, busy: loading }`** (L65). `Pressable` passes it to the host `View`, so `getByTestId('eod-submit').props.accessibilityState.disabled` / `.busy` is readable. The 210 harness's `settle()` already reads `.busy` this way, and `Receiving.test.tsx` reads a staff `Button`'s `.disabled` the same way. `accessibilityLabel` defaults to `label` (L64), so the host's `props.accessibilityLabel` is the visible label.
- **`disabled` suppresses `onPress` under `fireEvent.press`.** `Pressability`'s `onStartShouldSetResponder` returns `!disabled` (`Pressability.js` L448-451). RNTL's `isEventEnabled` (`build/fire-event.js` L40-53) treats a `false` from that as "event disabled" and does not call the handler. So `fireEvent.press` on a disabled footer button is a no-op. This is the same mechanism the base suite's completeness-gate tests rely on. On device, the responder is refused at touch start, so a touch that begins on a disabled button and ends after it re-enables does not fire either.
- **`disabled` hides the handler from `fireEvent`.** A test of the handler-level R2 check therefore has to reach `onPress` some other way (§5.4).

### 2. Gate placements (R1, R3, R4)

All in the footer (L1891-1928). The footer, `QueueIndicator`, labels, variants, `loading={submitting}` and testIDs are unchanged (R4).

| Button | Today | After | Note |
|---|---|---|---|
| Cancel (L1903-1908) | no `disabled` | add `disabled={listLoading}` on the line **directly after** `onPress={onCancelEdit}` | R3. Defense in depth (§3). |
| Edit (L1913-1917) | no `disabled` | add `disabled={listLoading}` on the line **directly after** `onPress={() => setEditing(true)}` | R3. The inline handler is unchanged. |
| Submit (L1919-1925) | `disabled={items.length === 0 \|\| forbidden}` | `disabled={items.length === 0 \|\| forbidden \|\| listLoading}` | R1. Append the term, keep the order. |

The placement directly after `onPress` is required. It makes the two identical `disabled={listLoading}` strings unique as two-line mutation targets (§5.5).

An optional one-line JSX comment above the `submitWrap` children may say: "Spec 211: the footer is inert while the list loads (`listLoading`). The state behind the pane belongs to the previous scope." It must stay inside the footer hunk.

`listLoading` (L414) is the 210-derived `loading || itemsLoading`, read as-is. Do not add a new flag, and do not read `loading` or `itemsLoading` directly. With `listLoading` false, all three expressions evaluate exactly as today (R5).

### 3. The `onSubmit` early return (R2) and its deps

- **Placement.** Add a new statement directly after the existing first guard at L1065, before `const promptToken = …` (L1068):

  ```
  // pseudocode
  if (!activeStore || !selectedVendorId || submitting) return;   // L1065, unchanged
  // Spec 211 (R2): defense in depth behind the footer's disabled gate. While
  // the list loads, `items` and the count maps are still the previous scope's.
  if (listLoading) return;                                         // NEW
  ```

  Use a separate line rather than joining L1065. L1065 stays byte-identical, the hunk is a pure insertion, and the mutation target `if (listLoading) return;` occurs exactly once. Nothing between the top of the callback and this line has a side effect: L1065 only reads, and the 208/209 captures come after. So the check precedes every `Toast.show`, `setSearch`, `setPendingFocusId`, `setSubmitting`, `setRecountIds`, `fetchCurrentStock` and `submit`.
- **Deps.** Append `listLoading` to the end of the L1391 array: `…, countIso, seedFromExisting, listLoading]`. Make no other change to the array, even where it looks incomplete (for example `dayOffset`). That is pre-existing and out of scope.
- **Why the dep matters even if no test catches its loss (§5.5, M-dep).** Without it, the memoized closure can keep `listLoading === false` from the render that changed the vendor, before the item effect set `itemsLoading`. In jest, other deps (for example `recountIds` → `isCounted` / `borrowedFor`) change in the same render and re-memoize the closure, which probably masks the loss. The dep is correct by construction and must not depend on that incidental churn.
- **Identity.** `onSubmit` gets a new identity when the load toggles. Its only consumer is the Submit `Button`'s `onPress` (grep confirms). That is harmless, as the spec notes.

No handler-level check is added to `onCancelEdit` or the inline Edit handler (R3 allows this). Edit's `disabled` is the only UI route to EDITING mid-load. Every item-effect run starts with `setEditing(false)` (L890), and for a discrete tap that effect is flushed before the next event. So Cancel mid-load is reachable only through Edit, and Cancel's `disabled` is the second layer.

### 4. R6 (loaded-scope key): not adopted. The residual risk is accepted.

**The window R6 targets, stated precisely.** Vendor-chip taps, the Today/Yesterday toggle, "Continue" (208) and a `useStaffStore` store change all commit at sync priority. React flushes their passive effects synchronously at the end of that commit, so `itemsLoading` is already true before any further event can be dispatched. The only commit whose passive effects can trail a paint is **the schedule landing**, a promise continuation at default priority. A write in that frame needs all of the following:
1. a date flip or in-mount store change, **and** the new schedule's first vendor differs from the selected one;
2. the (new scope, old vendor) item run settled **before** the schedule. If it is still in flight, `itemsLoading` is still true in that frame and R1/R2 block;
3. that run's own state makes Submit able to write. Its `seedFromExisting` replaced whatever the user had typed. If it found a submission, the footer shows Edit, not Submit. If it found none, the wells are blank and the completeness gate refuses, **unless every row is borrowed** (spec 200);
4. a touch that **begins** inside that one frame. During the pane the button was disabled, so a press that started earlier never gets the responder (§1).

The worst outcome is that verbatim borrowed copies, which passed the live stock check, get written under the new first vendor. The on-hand values do not change, the record is misattributed, and Edit / the admin EOD writer (spec 189) can repair it. That is the same severity the 210 auditor judged "implausible but not impossible".

**Why not adopt it.**
- **jest cannot observe it.** The key would be built from the effect's own deps, and `act` flushes passive effects before any assertion. So no settled state has `listLoading === false` and a mismatched key, and no mutation can turn a test red. 210 §2 rejected two guards for exactly this reason. The spec allows a "cannot observe" outcome, but adding an unprovable guard to a mutation-proven series weakens the proof standard 209-211 set.
- **It edits 210's guarded bodies.** The key setter has to go in the item effect's `.then`, plus non-matching resets in the early branch and `.catch`. Those are the regions 210 kept byte-identical behind its cancel flag, and R5 asks for zero diff on them in spirit. It would also merge 211 lines into 210's hunks (L893-949), which makes the separate commits harder to split.
- **The cheaper variant was rejected too.** That variant has `onSubmit` refuse when any `items[i].vendorId !== selectedVendorId`. `EodItem.vendorId` is set from the junction row (L217), so the check would be 211-local and stateless. But it keys on a fixture field that existing suites do not keep faithful. `EODCount.borrowed.spec200.test.tsx`'s `itemsFixture` pins `vendor_id: B` for every load (L126), and the base suite's `itemVendorRow` defaults to `'v-1'` even for a `v-2` load (L138, used at L1171). A submit on a second vendor in those suites would be refused, which is an AC-9 escalation. It is also provable only through a contrived mismatched-junction fixture.

**Accepted residual risk (recorded).** This is 210 §7 risk 2, now narrowed by R1/R2 to conditions 1-4 above. **Recommended follow-up (not in this spec):** a server-side check in `staff_submit_eod` that rejects or skips entries whose `item_id` is not linked to `p_vendor_id` in `item_vendors` at `p_store_id`. That would close every client-side window, including offline queue drains, in one place. It needs its own spec, migration and pgTAP test (the spec's "Out of scope" already defers it).

### 5. Tests: `src/screens/staff/screens/EODCount.footerGate.spec211.test.tsx` (new)

#### 5.1 Harness

Copy [EODCount.itemLoadStale.spec210.test.tsx](../src/screens/staff/screens/EODCount.itemLoadStale.spec210.test.tsx) L23-304 verbatim (mocks, `mockQueryBuilder`, fixtures, helpers, `beforeEach` / `afterAll`), with these deltas:

- **`useEodSubmit` mock reads a mutable pending count (AC text correction).** [QueueIndicator.tsx](../src/screens/staff/components/QueueIndicator.tsx) L25 returns `null` when `pending === 0 && !draining`, and the copied mock pins `pending: 0`. As written, "the footer stays" (`eod-queue-indicator` present) would fail in every test. Declare `let mockPending = 0;` and return `pending: mockPending` from the mock factory. Reset it to `0` in `beforeEach`, and set `mockPending = 1` before `render` in the tests that assert "the footer stays" (AC-1, AC-2 (a)/(b), AC-3). `pending` has no other reader in `EODCount.tsx` (L328, L1898), so nothing else changes. This is the only behavioural harness change.
- **Add imports.** `import Toast from 'react-native-toast-message';` (globally mocked in `tests/jest.setup.ts`; `jest.clearAllMocks()` in the copied `beforeEach` resets it) and `import { Button } from '../components/Button';`.
- **Add helpers.**
  - `toastPayloads()`: copy it from the 209 suite (L276-278).
  - `footerDisabled(api, testID)`: returns `api.getByTestId(testID).props.accessibilityState?.disabled`.
  - `footerLabel(api)`: returns `api.getByTestId('eod-submit').props.accessibilityLabel`.
  - `footerButton(api, testID)`: returns `api.UNSAFE_getAllByType(Button).filter((b) => b.props.testID === testID)`. Assert `toHaveLength(1)` and return `[0]`. The caller asserts `props.label`.
  - `expectSubmitInert(api)`, with assertions in **this order**:
    1. `footerLabel === t('eod.submit')`;
    2. `eod-sheet-title` absent (the baseline);
    3. `fireEvent.press(eod-submit)`, then `await flush()`;
    4. `mockSubmit`, `mockFetchCurrentStock` and `Toast.show` not called, and `eod-sheet-title` absent;
    5. **then** `footerDisabled('eod-submit') === true`.

    The order matters. With only the disabled term removed, R2 masks the press, so step 4 passes and step 5 is what goes red (M-submit-disabled). With both Submit gates removed, step 4 goes red first, which proves the fixture can actually write (M-both, §5.5).
  - `expectFooterStays(api)`: `eod-loading-pane`, `eod-submit` and `eod-queue-indicator` are all present.
- **Keep** `held`, `resolveHeld`, `mounted`, `loaded`, `switchToStore2`, `enterCount` and `pressKeys`. Drop `notifiedOps` / `statusLabel` if they are unused (tidiness only; `noUnusedLocals` is off).
- **Seeded wells append.** The keypad appends to the seeded value (see the base suite's "Cancel" test, `'3'` + `'9'` → `'39'`). Where the AC says "enter N" on a seeded well (AC-2 "then" step: `3` → `6`; AC-7 (c)/(d): `5` → `8`), use `enterCount(api, id, '⌫N')`. The copied `pressKeys` maps `⌫` to `eod-key-back`. A plain `'6'` would submit `36`.
- **Every Submit-during-load test sets `mockSubmit.mockResolvedValue({ kind: 'success', submission_id: 'sub-1' })` before `render`.** The "Submit works again" step needs it, and under M-both the unmocked `undefined` outcome would otherwise throw `outcome.kind` out of the handler as an unhandled rejection instead of failing cleanly.

#### 5.2 Holding a read and the stack order

These are the same mechanics as 210 §5:
- A held `item_vendors` entry holds the whole `Promise.all`.
- The paired `eod_submissions` entry is consumed **synchronously** at run start, so it still takes the next stack slot.
- The mount order is `order_schedule` → `item_vendors` → `eod_submissions`.
- A vendor tap reads `item_vendors` → `eod_submissions`.
- A date or store change reads `order_schedule(new)` → `item_vendors(new scope, old vendor)` → `eod_submissions(…)`, then the first vendor's pair if it differs.

**Racing order for 211.** Unlike 210, the held read is the **current** one. The press is made while it is held, so the old scope's fully counted `items` and maps are still in state. Then release it and settle. Before every switch, assert `footerDisabled('eod-submit') === false` after counting. That baseline makes the later `true` attributable to the load and not to `items.length === 0`.

#### 5.3 Per-AC stacks

| AC | Stack (in order) | Steps beyond the AC text |
|---|---|---|
| AC-1 | `vendors[v-1,v-2]`, `items(v-1)`, `NONE`, **H**=held (`v-2` item_vendors), `NONE`, then `NONE` (post-submit refetch) | `mockPending = 1`. `loaded('item-1')` → `enterCount('item-1','4')` → baseline enabled → tap `v-2` → `flush` → `expectFooterStays` + `expectSubmitInert` → `resolveHeld(H, items(v-2))` → `loaded('item-2')` → enabled, `mockSubmit` 0 calls → `enterCount('item-2','7')` → press → `settle` → one call `toMatchObject({ store_id: STORE, vendor_id: 'v-2', date: TODAY(), entries: [units('item-2', 7)] })`. |
| AC-2 (a) | `vendors(today)`, `items(v-1)`, `NONE`, **S**=held, **I**=held, `ownSubmission('item-1',3)`, `NONE` (refetch) | Count `4` → baseline → Yesterday → `flush` → stays + inert → `resolveHeld(S, vendors[v-1,v-2])` → **assert inert again** (this is now arm (b)'s state, reached through arm (a)) → `resolveHeld(I, items(v-1))` → `loaded('item-1')` → `t('eod.edit')` shows, `wellValue === '3'`, 0 calls → press Edit → `enterCount('item-1','⌫6')` → press Submit → `settle` → one call `toMatchObject({ vendor_id: 'v-1', date: yesterdayIso(), entries: [units('item-1', 6)] })`. |
| AC-2 (b) | `vendors(today)`, `items(v-1)`, `NONE`, `vendors[v-1,v-2]` (yesterday, plain), **I**=held, `ownSubmission('item-1',3)`, `NONE` | As (a) without S. After Yesterday + `flush`, the pane shows through `itemsLoading` alone. Then stays + inert, release I, and the same tail. |
| AC-3 | `vendors(s1)[v-1,v-2]`, `items(v-1)`, `NONE`, **S**=held (s2 schedule), **I**=held (s2, `v-1`), `NONE`, `items(v-3)`, `NONE`, `NONE` (refetch) | Count `4` → baseline → `switchToStore2()` → `flush` → stays + inert → `resolveHeld(S, vendors[v-3,v-4])` → `loaded('item-3')` → `chipSelected('v-3')`, 0 calls → `enterCount('item-3','2')` → submit → one call `toMatchObject({ store_id: STORE_2, vendor_id: 'v-3', entries: [units('item-3', 2)] })`. **Leave I held.** It is superseded, and 210 owns its landing. |
| AC-4 | `vendors`, `items(v-1)`, `ownSubmission('item-1',5)`, **H**=held (`v-2`), `ownSubmission('item-2',9)` | `loaded('item-1')` → Edit label, enabled → tap `v-2` → `flush` → `footerLabel === t('eod.edit')` → `fireEvent.press` → `flush` → `eod-cancel-edit` absent and label still Edit → **then** `footerDisabled === true` → release H with `items(v-2)` → `loaded('item-2')` → Edit shows, `queryByText(t('eod.submit'))` null, no `eod-cancel-edit`, `wellValue('item-2') === '9'`. |
| AC-5 | as AC-4 | Up to the held load. Then `const edit = footerButton(api,'eod-submit')`, assert `edit.props.label === t('eod.edit')`, and `act(() => { edit.props.onPress(); })` → `eod-cancel-edit` present → `fireEvent.press(eod-cancel-edit)` → `flush` → still present → **then** `footerDisabled('eod-cancel-edit') === true`. Also assert Submit is now shown and disabled (R1 covers EDITING too). Assert **nothing after release**: the bypass leaves `editing` true across the landing, which is exactly what the Edit gate prevents. Leave H held. |
| AC-6 (a) | `vendors`, `items(v-1)`, `NONE`, **H**=held (`v-2`), `NONE` | Count `4` → tap `v-2` → `flush` → `const s = footerButton(api,'eod-submit')`, `s.props.label === t('eod.submit')` → `await act(async () => { await s.props.onPress(); })` → `flush` → `mockSubmit`, `mockFetchCurrentStock` and `Toast.show` not called, no `eod-sheet-title`, and `accessibilityState.busy === false` → release H → `settle` → `mockSubmit` still 0. **Re-query the element after the switch.** A reference captured before the tap holds the pre-switch closure. |
| AC-6 (b) (recommended extra) | as (a) | Same, but `item-1` is left **blank**. This proves R2 returns before the completeness gate's side effects (`Toast.show` countAll, `setSearch`, keypad jump), which arm (a)'s counted fixture never reaches. |
| AC-7 (a)-(e) | (a) `vendors`, `items(v-1)`, `NONE`, `NONE`. (b) `vendors`, `items(v-1)`, `NONE`. (c) `vendors`, `items(v-1)`, `ownSubmission(5)`. (d) (c) + `NONE`. (e) `vendors`, `EMPTY`, `NONE`. | Plain entries, per the AC text. (a) `toastPayloads()` equals `[{ type: 'success', text1: t('eod.toast.submitted'), position: 'bottom' }]`. (b) `toastPayloads()` equals `[{ type: 'error', text1: t('eod.toast.countAllTitle'), text2: t('eod.toast.countAllRemaining', { count: 1 }), position: 'bottom' }]`, and `eod-sheet-title` opens. (c)/(d) use `'⌫8'`. (c) asserts the well is not `'5'` before Cancel and is `'5'` after. (e) asserts disabled `true` and `t('eod.list.empty')`. |

#### 5.4 How AC-5 and AC-6 reach the handler (the PM's proposal is confirmed)

Calling the composite `Button`'s `onPress` prop through `UNSAFE_getAllByType(Button)` is the right mechanism. It is the only way to reach the handler without a testability edit to `EODCount.tsx`. The alternatives I rejected:
- the host `View`'s Pressability handlers (`onResponderRelease`, `onClick`), which re-check `disabled` internally;
- `UNSAFE_getAllByProps({ testID })`, which matches `Button`, `Pressable` and the host, so it needs the type filter anyway;
- a `jest.mock` of `../components/Button` that records props, which swaps a module the whole file renders through;
- exporting `onSubmit` or adding a seam, which the spec forbids.

`UNSAFE_getAllByType` already appears in `EODCount.test.tsx` L845 and in `Receiving.test.tsx`. `footerButton`'s exactly-one assertion plus the caller's `props.label` check turns a rename or a duplicate into a clear failure. The coupling to `onPress` / `testID` / `label` is accepted, as the spec says.

#### 5.5 AC-8 mutation table

Use 210's method:
1. Copy `EODCount.tsx` to the session scratchpad.
2. Apply one string mutation, and assert the target occurs exactly once.
3. Run only the 211 file under `--json`.
4. Restore in a `finally`, then `cmp` against the backup after every row and once before the gates.

For M-edit and M-cancel, the targets are **two-line** strings (the `onPress` line plus the `disabled={listLoading}` line below it, §2), because `disabled={listLoading}` alone occurs twice.

| ID | Gate | Mutation (target → replacement) | Must fail | Expected first failing assertion |
|---|---|---|---|---|
| M-submit-disabled | Submit `disabled` (R1) | `items.length === 0 \|\| forbidden \|\| listLoading` → `items.length === 0 \|\| forbidden` | AC-1, AC-2 (a), AC-2 (b), AC-3 | `expectSubmitInert` step 5: `disabled` expected `true`, got `false`. R2 masks step 4. |
| M-submit-return | `onSubmit` early return (R2) | delete the `if (listLoading) return;` line | AC-6 (a), AC-6 (b) | (a) `mockSubmit` expected 0 calls. (b) `Toast.show` expected not called (countAll). |
| M-edit | Edit `disabled` (R3) | `onPress={() => setEditing(true)}` + `disabled={listLoading}` → the `onPress` line only | AC-4 | `eod-cancel-edit` expected absent after the press |
| M-cancel | Cancel `disabled` (R3) | `onPress={onCancelEdit}` + `disabled={listLoading}` → the `onPress` line only | AC-5 | `eod-cancel-edit` expected present after the press |
| M-both | both Submit gates (live-fixture proof) | M-submit-disabled and M-submit-return together | AC-1, AC-2 (a), AC-2 (b), AC-3, AC-6 | `expectSubmitInert` step 4: `mockSubmit` expected 0 calls, got 1. This proves each fixture would write without the gates, as the spec's AC-8 preamble requires. |
| M-dep | `onSubmit` deps (informational) | `countIso, seedFromExisting, listLoading]` → `countIso, seedFromExisting]` | none required | Predicted to survive (§3: masked by same-render re-memoization). Record the observed result. **Do not** strengthen the test or edit `EODCount.tsx` to expose it. This is the one row where "nothing red" is an acceptable recorded outcome. |

No R6 row, because R6 is not adopted (§4). The notes table uses 209 §6 / 210 columns (ID, gate, mutation, red test(s), first failing assertion, restored). It ends with a line saying the final tree has every gate and the AC-10 gates are green on it. If any of the first five rows turns nothing red, strengthen the test and never the gate, and say so.

### 6. 211-only hunks (for the separate commit)

Against the 210 working tree, `git diff` on `EODCount.tsx` gains exactly these hunks. None of them is within diff-context distance of a 210 hunk (210's hunks are at L407-414, L893-949, L1674, L1704, L1733 and L1800):

| # | Site | Change |
|---|---|---|
| H1 | `onSubmit`, after L1065 | insert the comment and `if (listLoading) return;` |
| H2 | `onSubmit` deps, L1391 | append `, listLoading` |
| H3 | footer, L1902-1925 | Cancel `disabled={listLoading}`, Edit `disabled={listLoading}`, the Submit `\|\| listLoading` term, and the optional JSX comment |

Recommended order: commit 210 first, and then `git diff` shows exactly H1-H3. If 211 must land first, use the shared-index method with only H1-H3 staged, and test the exported tree. Note that the 211 tree reads `listLoading`, so **211 cannot land without 210**. Record H1-H3 with their final line numbers in the implementation notes.

### 7. Risks and tradeoffs

1. **Residual sub-frame window (accepted, §4).** It is narrowed to the schedule-landing commit with a different first vendor, an old-vendor run that settled first, an all-borrowed list and a touch that begins inside one frame. Follow-up: a server-side vendor-link check in `staff_submit_eod`.
2. **The AC text's queue-indicator assertion was unsatisfiable as written** (§5.1). It is fixed in the harness through `mockPending`, not in product code. The PM should note the correction. No requirement changes.
3. **A hung current read now freezes the footer too.** Since 210 the pane stays up for a hung read. Now Submit, Edit and Cancel are inert with it. That is the intended trade: any vendor, date or store switch supersedes the run and recovers. supabase-js has no request timeout, which is unchanged and out of scope.
4. **An existing suite pressing a footer button mid-load (AC-9).** I checked the likely candidates. Every `eod-submit` press in `EODCount.test.tsx` (including the `findByTestId('eod-submit')` presses at L733, L798, L900 and L916) follows an `enterCount` or a well assertion. Wells render only when `listLoading` is false, so those presses are post-load. Mount-time presses were already blocked by `items.length === 0`. Run the full `npx jest` anyway. If any suite goes red, stop and escalate. Do not edit the fixture.
5. **Direct `onPress` coupling (AC-5, AC-6).** This is accepted (§5.4). AC-5 deliberately reaches a state the UI cannot (EDITING mid-load), so it asserts nothing after release.
6. **Accessibility.** During a load, screen readers announce the footer as disabled. Labels are unchanged (R4).
7. **Not applicable.** Migration ordering, RLS gaps, publication changes, performance on the 286 KB seed and edge-function cold start do not apply. The runtime cost is one boolean read per render and one per submit.

### 8. Files the developer may touch

- `src/screens/staff/screens/EODCount.tsx`: H1-H3 only (§6). Zero diff to the vendor-list effect, the item-load effect, the 210 state and derivation lines, the four 210 render reads, and the 208/209 code in `onSubmit` (L1065 and below stay byte-identical apart from the H1 insertion and the H2 dep).
- `src/screens/staff/screens/EODCount.footerGate.spec211.test.tsx` (new).
- `specs/211-staff-eod-footer-gate-while-loading.md`: `Status:`, `## Implementation notes` (AC-8 mutation table, H1-H3 with line numbers, gates, TS2688 note, preview skip) and `## Files changed`.

No other file. **No existing test file is edited**, including `EODCount.itemLoadStale.spec210.test.tsx` and the 208/209/200/172/base suites. Do not edit the 210 spec, do not move the harness into a shared module, and do not touch `Button.tsx` or `QueueIndicator.tsx`.

## Implementation notes

Frontend developer, 2026-11-29. Built against the `## Backend design` exactly. R6 was not adopted (design §4), and no handler-level check was added to Edit or Cancel.

### Baseline and final tree

- At build start, `EODCount.tsx` md5 was `b722607be2d53c87319602387a6b5541`, which matches 210's guarded version. No re-diff was needed.
- After 211 (the guarded post-211 version), `EODCount.tsx` md5 is **`5a8af86a8f53d3e5d4b4d674b6e8fc89`**. The file was `cmp`-identical to the scratchpad backup after every mutation row and again before the gates.
- No 210 line changed. The 211 diff against the 210 tree is exactly H1-H3 below.

### Where the build follows the design over the AC text

- **`mockPending` harness change (design §5.1).** `QueueIndicator` renders `null` when `pending === 0 && !draining`, and the copied mock pinned `pending: 0`. That made the AC text's "the footer stays" (`eod-queue-indicator` present) impossible to satisfy. The `useEodSubmit` mock now returns `pending: mockPending`. `beforeEach` resets it to `0`, and AC-1, AC-2 (a)/(b) and AC-3 set it to `1` before `render`. Product code is unchanged.
- **`'⌫N'` keypad entry on seeded wells (design §5.1).** The keypad appends to a seeded value. Where the AC says "enter N" on a seeded well, the test types `'⌫N'`: AC-2 "then" (`3` → `6`) and AC-7 (c)/(d) (`5` → `8`). Each test also checks the well value before pressing the footer button. A plain `'6'` would have submitted `36`.
- **AC-6 (b)** (blank `item-1`, the design's recommended extra) is included. It proves R2 returns before the completeness gate's side effects.
- **Small additions to the design's per-AC steps.** AC-1 also asserts `expectUnsubmitted` after the landing. AC-5 also asserts that EDITING shows Submit and that Submit is disabled (R1 covers EDITING). Because of that extra assertion, AC-5 also goes red under M-submit-disabled (see the table).
- The harness is copied verbatim from the 210 suite L23-304, except for the deltas above and these: the unused `notifiedOps` / `statusLabel` were dropped, and `Button`, `Toast` and the §5.1 helpers were added (`toastPayloads`, `footerDisabled`, `footerLabel`, `footerButton`, `expectSubmitInert`, `expectFooterStays`). `FAILED` is kept as part of the listed fixtures, although no test uses it.

### AC-8 mutation table

Method:
- Back up `EODCount.tsx` (post-211) to the session scratchpad.
- Apply one string mutation per row, asserting the target occurs exactly once. For M-edit and M-cancel the target is the two-line `onPress` + `disabled={listLoading}` string.
- Run only `EODCount.footerGate.spec211.test.tsx` under `--json`.
- Restore in a `finally`, then `cmp` against the backup.

Line numbers below are in the 211 test file.

| ID | Gate | Mutation | Red test(s) | First failing assertion | Restored |
|---|---|---|---|---|---|
| M-submit-disabled | Submit `disabled` (R1) | `items.length === 0 \|\| forbidden \|\| listLoading` → `items.length === 0 \|\| forbidden` | AC-1, AC-2 (a), AC-2 (b), AC-3 (and AC-5's extra Submit-disabled assertion); 5 red / 8 green | AC-1 to AC-3: `expectSubmitInert` step 5 (L307), `disabled` expected `true`, received `false`. R2 masked step 4, as predicted. AC-5: L612, same message. | yes (`cmp` OK) |
| M-submit-return | `onSubmit` early return (R2) | delete `    if (listLoading) return;` | AC-6 (a), AC-6 (b); 2 red / 11 green | (a) L647 `mockSubmit` expected 0 calls, received 1 (`{store_id: 'store-1', vendor_id: 'v-2', entries: [item-1 = 4]}`). (b) L649 `Toast.show` expected not called, received the countAll toast. | yes (`cmp` OK) |
| M-edit | Edit `disabled` (R3) | `onPress={() => setEditing(true)}` + `disabled={listLoading}` → `onPress` line only | AC-4; 1 red / 12 green | L573: `eod-cancel-edit` expected absent after the press, but it rendered | yes (`cmp` OK) |
| M-cancel | Cancel `disabled` (R3) | `onPress={onCancelEdit}` + `disabled={listLoading}` → `onPress` line only | AC-5; 1 red / 12 green | L607: `eod-cancel-edit` expected present after the press, but it was not found | yes (`cmp` OK) |
| M-both | both Submit gates | M-submit-disabled + M-submit-return | AC-1, AC-2 (a), AC-2 (b), AC-3, AC-5, AC-6 (a), AC-6 (b); 7 red / 6 green | AC-1 to AC-3: `expectSubmitInert` step 4 (L302), `mockSubmit` expected 0 calls, received 1. The leaked payloads are the bug: AC-1 `v-2` with `item-1` = 4; AC-2 (a)/(b) `v-1`, `date: 2026-11-28` (Yesterday) with Today's `item-1` = 4; AC-3 `store_id: 'store-2'`, `vendor_id: 'v-1'` with store-1's `item-1` = 4. AC-6 as in M-submit-return. AC-5 at L612. | yes (`cmp` OK) |
| M-dep | `onSubmit` deps (informational) | `countIso, seedFromExisting, listLoading]` → `countIso, seedFromExisting]` | none; 0 red / 13 green | Survived, as predicted (design §3: masked by same-render re-memoization). Recorded only. The test and the gate were not changed. | yes (`cmp` OK) |

Each of the first five rows turned its required tests red, so no test needed strengthening. The final tree (md5 `5a8af86a8f53d3e5d4b4d674b6e8fc89`) has every gate, and the AC-10 gates below are green on it.

### Gates (final tree)

- **Full `npx jest`:** 329 / 329 suites and 4270 / 4270 tests pass, with 0 failed, 0 pending and 0 todo. The new file has 13 tests. AC-9 holds: every existing suite passes unedited, including `EODCount.test.tsx` and the 200, 172, 208, 209 and 210 suites.
- **`npm run typecheck:test`:** exit 0, with 0 errors.
- **`npm run typecheck`:** exit 2, with exactly 24 errors. All are `TS2688 Cannot find type definition file for '<name> 2'`, and 0 are other errors (source-error count 0). They come from the local artifact noted in 209 and 210: empty Finder-duplicate `node_modules/@types/* 2` folders. CI's clean install does not reproduce them. The folders were not deleted.

### Browser preview

Skipped, as in 209 and 210 ("Open questions resolved"). The bug needs a tap while a PostgREST read is held, and the preview cannot hold a response at a chosen moment. The proof is the jest suite with deferred reads plus the mutation table.

### 211-only hunks (for the separate commit)

These are against the 210 working tree (md5 `b722607b…`). The line numbers are final, in the post-211 file. None of them is within diff-context distance of a 210 hunk.

- **H1:** `onSubmit`, L1066-1068 (inserted after the unchanged first guard at L1065).
- **H2:** `onSubmit` deps, L1394 (`, listLoading` appended).
- **H3:** footer, L1903-1904 (JSX comment), L1912 (Cancel), L1922 (Edit), L1929 (Submit).

```diff
@@ -1063,6 +1063,9 @@
 
   const onSubmit = useCallback(async () => {
     if (!activeStore || !selectedVendorId || submitting) return;
+    // Spec 211 (R2): defense in depth behind the footer's disabled gate. While
+    // the list loads, `items` and the count maps are still the previous scope's.
+    if (listLoading) return;
     // Spec 208 (R11) — captured before any await; a store / date / vendor
     // change during the submit bumps the ref and suppresses the prompt.
     const promptToken = promptTokenRef.current;
@@ -1388,7 +1391,7 @@
     } finally {
       setSubmitting(false);
     }
-  }, [activeStore, selectedVendorId, items, caseCounts, unitCounts, noNeed, submit, submitting, search, viewMode, savedIds, t, modeFor, isCounted, borrowedFor, loadBorrowSources, countIso, seedFromExisting]);
+  }, [activeStore, selectedVendorId, items, caseCounts, unitCounts, noNeed, submit, submitting, search, viewMode, savedIds, t, modeFor, isCounted, borrowedFor, loadBorrowSources, countIso, seedFromExisting, listLoading]);
 
   // Spec 103 — one shared row body, rendered by BOTH the default FlatList and
   // the Custom drag list, so the Custom view shows byte-identical rows (the
@@ -1897,6 +1900,8 @@
       >
         <QueueIndicator pending={pending} draining={draining} testID="eod-queue-indicator" />
         <View style={styles.submitWrap}>
+          {/* Spec 211: the footer is inert while the list loads (`listLoading`).
+              The state behind the pane belongs to the previous scope. */}
           {/* Spec 129 — EDITING shows a Cancel affordance above the primary
               button (revert to the last-submitted values + re-lock). */}
           {existing != null && editing ? (
@@ -1904,6 +1909,7 @@
               label={t('eod.cancel')}
               variant="secondary"
               onPress={onCancelEdit}
+              disabled={listLoading}
               testID="eod-cancel-edit"
             />
           ) : null}
@@ -1913,13 +1919,14 @@
             <Button
               label={t('eod.edit')}
               onPress={() => setEditing(true)}
+              disabled={listLoading}
               testID="eod-submit"
             />
           ) : (
             <Button
               label={submitting ? t('eod.submitting') : t('eod.submit')}
               onPress={onSubmit}
-              disabled={items.length === 0 || forbidden}
+              disabled={items.length === 0 || forbidden || listLoading}
               loading={submitting}
               testID="eod-submit"
             />
```

Commit order: commit 210 first, and then `git diff` on `EODCount.tsx` shows exactly these hunks. 211 reads `listLoading`, so it cannot land without 210. Nothing is staged or committed.

## Files changed

- `src/screens/staff/screens/EODCount.tsx` (H1-H3 only; post-211 md5 `5a8af86a8f53d3e5d4b4d674b6e8fc89`)
- `src/screens/staff/screens/EODCount.footerGate.spec211.test.tsx` (new, 13 tests)
- `specs/211-staff-eod-footer-gate-while-loading.md` (`Status:`, `## Implementation notes`, `## Files changed`)

## Handoff
next_agent: frontend-developer
prompt: Implement against the design in this spec. After implementation,
  set Status: READY_FOR_REVIEW and list files changed under
  ## Files changed.
payload_paths:
  - specs/211-staff-eod-footer-gate-while-loading.md

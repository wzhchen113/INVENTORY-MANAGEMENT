# Spec 208: Prompt to count the next vendor after an EOD submit

Status: READY_FOR_REVIEW

Origin: owner request, verbatim: "where there's 2 vendors in an EOD pop up a notification that theres another vendor need to count 'continue' or 'count later'". The owner settled the trigger and the two buttons before this spec was written (relayed by the coordinator, 2026-11-28). The PM recorded defaults for the remaining edge cases below (see "Open questions resolved"). Line numbers are pointers, not contracts.

## User story

As a staff member doing the end-of-day count on a day with two or more scheduled vendors, I want a prompt right after I submit one vendor's count that tells me another vendor still needs counting, with "Continue" (go count it now) or "Count later" (dismiss), so that I don't walk away with a vendor left uncounted.

## Current behavior (verified in the tree, 2026-11-28)

- **Vendors.** [src/screens/staff/screens/EODCount.tsx](../src/screens/staff/screens/EODCount.tsx) loads the vendors scheduled for the selected count date's weekday from `order_schedule` (`fetchVendorsForToday`, L131-161) into the `vendors` state. Its order is the de-duplicated row order of that read, and it is also the chip order on screen. The load effect (L764-792) selects `vendors[0]` on every store or date change.
- **Chip switcher.** Rendered only when `vendors.length > 1` (L1427-1489). Tapping a chip calls `setSelectedVendorId(item.id)` (L1449). With one vendor, a static "Vendor: {name}" label shows instead (L1490-1526).
- **Red / green status.** `submittedVendorIds` (a `Set`, L363) drives each chip's status dot: green when the vendor is in the set, red otherwise (spec 129). It is loaded from `fetchSubmittedVendorIds(store, countIso)` ([src/screens/staff/lib/submittedStatus.ts](../src/screens/staff/lib/submittedStatus.ts)), which degrades to an empty set on error.
- **Submit outcomes** in `onSubmit` (L1193-1244), from `useEodSubmit` ([src/screens/staff/hooks/useEodSubmit.ts](../src/screens/staff/hooks/useEodSubmit.ts)):
  - `success`: success toast, then `enterLockedAfterWrite()` (L1163-1191). That adds the vendor to `submittedVendorIds`, locks the screen, refetches the submission, refreshes borrow sources, and finally reconciles `submittedVendorIds` with a fresh `fetchSubmittedVendorIds` (union, L1186-1187).
  - `success-replay`: "already submitted" toast, then the same `enterLockedAfterWrite()`.
  - `queued` (offline, durable queue): toast, vendor added to `submittedVendorIds`, screen locked locally. No refetch.
  - `forbidden`: forbidden banner.
  - `failed` (any other error, including the spec 200 all-borrowed submit while offline, which is not allowed to queue): error toast; the screen stays unlocked.
- **Early returns before any write** (no outcome at all): the count-everything gate, the spec 200 stock-mismatch check (L1080-1107), and "no counts entered" (L1112-1120).
- **Count date.** `dayOffset` (0 = today, 1 = yesterday) drives `countDate` / `countIso` (L417-425). Vendors and chip status follow it.
- **Edit mode.** A submitted vendor is SUBMITTED_LOCKED; "Edit" enters EDITING, and Submit goes through the same `onSubmit` and outcomes (spec 129).
- **Building blocks.** The staff subtree has its own sheet primitive, [src/screens/staff/components/BottomSheet.tsx](../src/screens/staff/components/BottomSheet.tsx) (RN `Modal`, scrim tap and the caller's own control dismiss it; `onRequestClose` handles Android back). It has its own i18n catalog in [src/screens/staff/i18n/](../src/screens/staff/i18n/) (`en.json`, `es.json`, `zh-CN.json`), with key and placeholder parity enforced by [src/screens/staff/i18n/i18n.test.ts](../src/screens/staff/i18n/i18n.test.ts).

Today, nothing tells the staffer that another vendor is still red after a submit, beyond the chip dot itself.

## Requirements

- **R1. When it appears.** The prompt appears only after `onSubmit` reaches one of these outcomes for the selected vendor:
  - `success` (including spec 200 mixed and all-borrowed submits, which end in `success`);
  - `success-replay`;
  - `queued`.
  It also requires `vendors.length >= 2` and at least one scheduled vendor other than the one just submitted that is not in `submittedVendorIds` (R3).
- **R2. When it never appears.**
  - On `forbidden` or `failed` outcomes.
  - On any early return before a write (count gate blocked, stock-mismatch recount, no counts entered).
  - When the screen opens, on a vendor chip tap, on a Today / Yesterday switch, or on a store switch.
  - When only one vendor (or none) is scheduled for the count date.
  - When every scheduled vendor is in `submittedVendorIds` after the submit.
- **R3. "Uncounted" means a red chip.** A vendor is uncounted exactly when its chip would render red, which means it is not in `submittedVendorIds` for the selected count date. The prompt never offers a vendor whose chip is green, and it never stays silent while a chip other than the submitted one is red.
  - For `success` and `success-replay`, the check runs **after** `enterLockedAfterWrite()` finishes, so it uses the reconciled set. A vendor another staffer submitted in the meantime is not offered.
  - For `queued`, the check runs against the optimistic set straight away, since there is no server reconcile.
- **R4. Which vendor is next.** The target is the first uncounted vendor **after** the just-submitted vendor in `vendors` order (the chip order), wrapping around to the start of the list. The just-submitted vendor is never the target.
  - Example: chips `[A, B, C]`. Submit A while B and C are red: the target is B. Submit B while A is green and C is red: the target is C. Submit C while A is red and B is green: the target is A (wrap).
- **R5. Content.** A staff `BottomSheet` with:
  - a title saying another vendor needs counting;
  - a body naming the target vendor (the vendor name as shown on its chip; vendor names are not translated);
  - two buttons, "Continue" and "Count later".
  All text comes from the staff i18n catalog in en, es and zh-CN (R8). The sheet should be compact (well under the default 0.68 height); the exact height and layout are the architect's call.
- **R6. "Continue".** Closes the prompt and switches to the target vendor exactly as tapping its chip does (`setSelectedVendorId(target)`). Nothing else changes: the count date, store, and the other vendors' status stay as they are. The existing vendor-load effect then loads the target vendor's items in its own state (UNSUBMITTED, or SUBMITTED_LOCKED if it has a submission).
- **R7. "Count later".** Closes the prompt and does nothing else. The screen stays on the vendor just submitted, in its locked state, and the target's chip stays red as the reminder. Dismissing by scrim tap or Android back behaves exactly like "Count later".
- **R8. Copy (all three locales).** New keys under the staff catalog's `eod` namespace. The architect may rename the keys; the meaning and the `{vendor}` placeholder must stay. Proposed copy:

  | Key (proposed) | en | es | zh-CN |
  |---|---|---|---|
  | `eod.nextVendor.title` | Another vendor needs counting | Falta contar otro proveedor | 还有供应商需要盘点 |
  | `eod.nextVendor.body` | {vendor} hasn't been counted yet. | {vendor} todavía no se ha contado. | {vendor} 尚未盘点。 |
  | `eod.nextVendor.continue` | Continue | Continuar | 继续 |
  | `eod.nextVendor.later` | Count later | Contar después | 稍后盘点 |

  If the sheet needs an accessibility label, it uses one more key in all three files (or reuses the title key).
- **R9. Count date.** The prompt follows the selected count date. On Yesterday it considers yesterday's scheduled vendors and yesterday's `submittedVendorIds`; on Today, today's.
- **R10. Edit-mode re-submit.** Re-submitting a vendor from EDITING follows R1 to R4 exactly like a first submit: if another vendor is still uncounted, the prompt appears.
- **R11. Stale guard.** If the store, the count date, or the selected vendor changes while the post-submit work is still in flight (the `enterLockedAfterWrite()` awaits), the prompt is not shown for that submit. An open prompt closes on a store or count-date change.
- **R12. One prompt per submit.** A single submit opens at most one prompt. It does not reopen by itself after "Count later"; the next qualifying submit can open it again.
- **R13. No change elsewhere.** Toasts, lock behavior, chip colors, the chip-tap path, the offline queue, the spec 200 borrow logic and the yesterday reminder banner behave exactly as before. No backend, schema, RPC, edge-function or realtime change.

## Acceptance criteria

All criteria are jest tests against the existing `EODCount` mock harness (mocked `useEodSubmit`, `supabase.from` result stack, `fetchSubmittedVendorIds` and `fetchBorrowSources` seams). A new test file next to the screen (for example `EODCount.nextVendor.spec208.test.tsx`) is fine.

- [ ] **AC-1 (success, two vendors).** Two vendors scheduled (`v-1`, `v-2`), `fetchSubmittedVendorIds` resolves empty, `v-1` selected. Count every item and submit; `submit` resolves `{ kind: 'success' }`. After the post-submit reconcile, the prompt is visible, its title is `t('eod.nextVendor.title')`, and its body contains `v-2`'s name.
- [ ] **AC-2 (success-replay).** Same as AC-1 with `{ kind: 'success-replay' }`: the prompt is visible and names `v-2`.
- [ ] **AC-3 (queued).** Same as AC-1 with `{ kind: 'queued', client_uuid: 'q-1' }`: the prompt is visible and names `v-2`.
- [ ] **AC-4 (no prompt on forbidden or failed).** With `{ kind: 'forbidden' }` the prompt is absent (the forbidden banner still renders). With `{ kind: 'failed', message: 'x' }` the prompt is absent (the error toast still fires).
- [ ] **AC-5 (no prompt on early returns).** Submit with an item left uncounted (count gate blocks): `submit` is not called and the prompt is absent. Submit with no entries: the prompt is absent.
- [ ] **AC-6 (no prompt on open or switch).** With two vendors both red, the prompt is absent after the initial render settles, after tapping `vendor-chip-v-2`, and after pressing `eod-date-yesterday`.
- [ ] **AC-7 (one vendor).** One vendor scheduled; a `success` submit shows no prompt.
- [ ] **AC-8 (all counted).** Two vendors; `fetchSubmittedVendorIds` resolves `{v-2}`. Submit `v-1` with `success`: no prompt. Also, when the initial status is empty but the post-submit reconcile resolves `{v-1, v-2}` (another staffer counted `v-2` meanwhile), no prompt appears.
- [ ] **AC-9 (Continue).** From AC-1's prompt, press "Continue": the prompt closes, `vendor-chip-v-2` reports `accessibilityState.selected === true`, and `v-2`'s items load (its item rows render). The count date toggle is unchanged.
- [ ] **AC-10 (Count later).** From AC-1's prompt, press "Count later": the prompt closes, `v-1` stays selected and locked (the Edit button shows), and `eod-vendor-status-v-2` still has the outstanding label `t('eod.status.outstanding')`. Pressing the sheet scrim (`staff-sheet-scrim`) instead of the button gives the same result.
- [ ] **AC-11 (next vendor, three or more, with wrap).** Three vendors `[v-1, v-2, v-3]`:
  - submitted set `{}` and `v-1` submitted: the prompt names `v-2`;
  - submitted set `{v-1}`, `v-2` submitted: it names `v-3`;
  - submitted set `{v-2}`, `v-3` submitted: it names `v-1` (wrap);
  - submitted set `{v-1, v-3}`, `v-2` submitted: no prompt.
- [ ] **AC-12 (edit-mode re-submit).** Two vendors; `v-1` has an existing submission (SUBMITTED_LOCKED) and `v-2` is red. Press Edit, change a count, submit with `success`: the prompt appears and names `v-2`. If `v-2` is green, no prompt appears.
- [ ] **AC-13 (yesterday mode).** With Yesterday selected, two vendors scheduled for yesterday and `fetchSubmittedVendorIds` resolving empty for yesterday's date, a `success` submit shows the prompt naming yesterday's other vendor. The `fetchSubmittedVendorIds` calls the decision relies on use yesterday's ISO date.
- [ ] **AC-14 (stale guard).** Hold the post-submit `fetchSubmittedVendorIds` reconcile on a deferred promise. Switch the count date (or tap the other vendor's chip) before resolving it, then resolve it: the prompt does not appear.
- [ ] **AC-15 (locales).** With `locale` set to `es` and then `zh-CN`, AC-1's prompt renders the title, body and both buttons from that locale's catalog (asserted through `t(...)` with the store locale set, and spot-checked against the literal strings in R8). [src/screens/staff/i18n/i18n.test.ts](../src/screens/staff/i18n/i18n.test.ts) parity passes with the new keys present in `en.json`, `es.json` and `zh-CN.json` and the `{vendor}` placeholder in all three.
- [ ] **AC-16 (nothing else regresses).** The existing EODCount suites ([src/screens/staff/screens/EODCount.test.tsx](../src/screens/staff/screens/EODCount.test.tsx), `EODCount.borrowed.spec200.test.tsx`, `EODCount.noNeed.spec172.test.tsx`) stay green. Multi-vendor arms that now open the prompt after a submit are updated to expect it or dismiss it; their original assertions are not weakened or removed. Full `npx jest`, `typecheck` and `typecheck:test` pass.

## In scope

- The post-submit prompt in `EODCount.tsx`: decision logic (R1 to R4, R9 to R12), the sheet UI built on the staff `BottomSheet`, and the two button handlers.
- Pulling the "next uncounted vendor" choice into a small pure helper is encouraged (easy to unit-test for R4), but the architect decides.
- New strings in the staff catalog, in all three locales.
- jest tests for every AC, plus updates to existing EODCount tests that the prompt affects.

## Out of scope (explicitly)

- **A prompt on screen open, or any reminder outside the EOD screen** (push notification, banner, badge on another tab). The owner chose a post-submit prompt only; the red chip stays the standing reminder.
- **Treating a still-queued submission from an earlier session as counted.** The prompt follows the chip (R3). The chip today reads only server rows plus this session's optimistic adds, so a vendor queued in an earlier session that has not drained yet shows red, and the prompt may offer it. Changing what the chip counts is a separate spec.
- **A "don't ask again" setting, or remembering "Count later" across submits.** Not asked for.
- **Auto-advancing without a prompt, or auto-opening the keypad on the next vendor.** "Continue" does exactly what a chip tap does.
- **Weekly count, Receiving, or the admin Cmd UI EOD worksheet.** The request is about the staff EOD screen only.
- **Help / Guide content updates.** The prompt explains itself; a Guide refresh can follow if the owner wants it.
- **Changing the vendor order.** `vendors` keeps its current order from `fetchVendorsForToday`; R4 uses it as-is.
- **Backend, schema, RPC, edge-function and realtime changes.** None needed.
- **`app.json` identity.** Not touched.

## Open questions resolved

- Q: When does the prompt appear: when the EOD screen opens, or after a submit? → A: After a vendor's count is submitted, and only when another vendor scheduled for that count date has no submission yet. Not on open. (Owner, relayed by the coordinator, 2026-11-28.)
- Q: What do the buttons do? → A: "Continue" switches to the next uncounted vendor, the same as tapping its chip (`setSelectedVendorId`). "Count later" closes the prompt, and the red chip stays as the reminder. (Owner, same.)
- Q: Process? → A: Full spec pipeline. (Owner, same.)
- Q: Do `queued` (offline) and `success-replay` trigger it? → A: Yes, both. A queued count is locked and shown green, so from the staffer's view the vendor is done; a replay is a confirmed server write. `forbidden` and `failed` do not trigger it, because the vendor is not done (R1, R2). (PM default, per the coordinator's recommendation.)
- Q: Which vendor is next when three or more are scheduled? → A: The next uncounted vendor after the submitted one in chip order, wrapping around (R4). (PM default.)
- Q: Does re-submitting from EDIT mode trigger it? → A: Yes, when another vendor is still uncounted (R10). (PM default.)
- Q: What if every vendor is counted, or only one is scheduled? → A: Nothing appears (R2). (PM default.)
- Q: What counts as "uncounted"? → A: Exactly a red chip, using the reconciled set after a confirmed write (R3). That way the prompt never disagrees with the chips. (PM default.)
- Q: Does a scrim tap or Android back count as "Count later"? → A: Yes (R7). (PM default.)
- Q: What if the staffer switches store, date or vendor while the post-submit refetch is still running? → A: No prompt for that submit (R11). (PM default.)

No question is left open for the owner. The proposed copy in R8 can be adjusted at review without changing the design.

## Dependencies

- Spec 062 / 063: staff EOD screen and its merge into this repo.
- Spec 129: per-vendor red / green chip status (`submittedVendorIds`, `fetchSubmittedVendorIds`) and the submit / edit state machine (`enterLockedAfterWrite`).
- Spec 141: staff `BottomSheet` primitive.
- Spec 099: reactive staff i18n (`useI18n`).
- Spec 200: borrowed counts and the all-borrowed submit path (it ends in `success`, or `failed` when offline).
- The Today / Yesterday count-date toggle (`dayOffset` / `countIso`).

## Project-specific notes

- **Cmd UI section / legacy.** None. This is the staff surface, [src/screens/staff/screens/EODCount.tsx](../src/screens/staff/screens/EODCount.tsx) (spec 063 folded the staff app into this repo). No admin Cmd UI change.
- **Per-store or admin-global.** Per-store and per-count-date, inside the staff screen's existing scope. No new data reads; RLS is unchanged.
- **Realtime channels touched.** None. The staff stack does not use realtime (spec 062).
- **Migrations needed.** No.
- **Edge functions touched.** None.
- **Web/native scope.** Both. The staff app runs on web and native, and `BottomSheet` (RN `Modal`) works on both. No platform-specific code is expected.
- **Tests.** jest track only. No pgTAP, no shell smoke.
- **Risk: existing multi-vendor tests.** Arms in the EODCount suites that submit with two or more red vendors will now open the prompt. Its `Modal` may cover elements those tests query next. Update them per AC-16 and run the full `npx jest`, not a subset.
- **Risk: sheet over toast.** The success / queued toast fires at the bottom as the prompt opens. On native, a `Modal` can cover `react-native-toast-message`. The architect decides whether the toast stays readable (for example, a compact sheet, or the toast's position). The toast text must still fire as today (R13).
- **Risk: the submit-time date.** `onSubmit` writes and reconciles with a submit-time `dateIso`, while the chips use the screen's `countIso`. They differ only when a session spans midnight. The prompt follows the chip set (R3), so in that rare case it matches what the chips show, not the written date. Acceptable; noted for the architect.

## Backend design

Architect, 2026-11-28. Line numbers point at `EODCount.tsx` as of `99363b3`; they are pointers, not contracts.

### 0. Scope check: no backend impact

- **Data model / migrations.** None. No table, column, index, view or function changes. No migration file.
- **RLS.** None. The prompt adds no reads. It uses two existing values: the `vendors` state (from `order_schedule`) and the `submittedVendorIds` state (from `fetchSubmittedVendorIds` → `eod_submissions`). Both are already read under the staff session and the existing policies. The spec 205 once-per-query rule does not apply because no policy changes.
- **API contract.** None. No new PostgREST call and no RPC. `staff_submit_eod` (via `useEodSubmit`) is unchanged.
- **Edge functions.** None. `config.toml` is unchanged.
- **`src/lib/db.ts`.** Untouched. The change sits inside the documented `src/screens/staff/` carve-out and adds no `supabase.from/rpc` call.
- **Realtime.** None. The staff stack does not subscribe to realtime (spec 062). `supabase_realtime` membership is unchanged, so the container restart after a publication change is not needed.
- **Admin store (`src/store/useStore.ts`).** Untouched. The staff store (`useStaffStore`) is untouched too, because the prompt state is screen-local React state.

So this is a frontend-only change in four places: one screen, one new presentational sheet, one new pure helper, and three catalog files.

### 1. Where the prompt state lives

All of it is screen-local in `EODCount`, next to the spec 129 state (around L353-363). It does not go in `useStaffStore`. The prompt only lives while this screen is mounted, and putting it in the store would need cross-screen cleanup.

```
// pseudocode — types only
type NextVendorOutcome = 'success' | 'success-replay' | 'queued';
type PostSubmitPrompt = {
  submittedVendorId: string;   // the vendor just written
  storeId: string;             // scope at submit time
  countIso: string;            // scope at submit time (the chip-set key, R3/R9)
  outcome: NextVendorOutcome;  // drives the in-sheet outcome line (§6)
  skippedCount?: number;       // spec 199, success only
};
const [postSubmitPrompt, setPostSubmitPrompt] = useState<PostSubmitPrompt | null>(null);
const promptTokenRef = useRef(0);   // stale guard (§3)
```

**The target vendor is derived at render time, not stored.** This follows the keypad sheet's `sheetItemId → sheetItem` pattern (L381-385, L457-460):

```
const nextVendor = useMemo(() => {
  if (!postSubmitPrompt || !activeStore) return null;
  if (postSubmitPrompt.storeId !== activeStore.id) return null;
  if (postSubmitPrompt.countIso !== countIso) return null;
  return nextUncountedVendor(vendors, submittedVendorIds, postSubmitPrompt.submittedVendorId);
}, [postSubmitPrompt, activeStore, countIso, vendors, submittedVendorIds]);
// sheet visible  ⇔  nextVendor !== null
```

Why derive it:
- **R3 holds by construction.** The prompt reads the same `submittedVendorIds` Set the chip dots read (L1446). It cannot offer a green chip or disagree with the chips.
- **No stale closure.** `onSubmit`'s `useCallback` does not depend on `submittedVendorIds`, so the closure cannot see the reconciled set. The reconcile writes through a functional updater (L1187), so the merged set exists only in committed state. If the target is derived at render, `onSubmit` never needs to know the set.
- **Scope safety.** A store or date change hides the sheet on the very next render, with no one-frame flash before the clearing effect (§3) runs.
- **R2's "all counted" case is automatic.** The state may be set while the target derives to `null`, and nothing renders. Within one (store, count date) scope, `submittedVendorIds` only grows (optimistic adds and union reconciles). It is replaced only by the load effect (L786-788), which runs only on a scope change, and a scope change also clears the prompt. So a `null`-target state can never later become visible. No extra "clear when null" effect is needed.

### 2. When it is set in `onSubmit`'s outcome branches

Capture the token once, right after the existing guard at L977 (`if (!activeStore || !selectedVendorId || submitting) return;`). This is before the stock-check await and before `await submit(...)`, so a switch during any await in the submit suppresses the prompt:

```
const promptToken = promptTokenRef.current;
...
const openNextVendorPrompt = (outcome: NextVendorOutcome, skippedCount?: number) => {
  if (promptTokenRef.current !== promptToken) return;          // R11
  setPostSubmitPrompt({ submittedVendorId: selectedVendorId, storeId: activeStore.id,
                        countIso, outcome, ...(skippedCount ? { skippedCount } : {}) });
};
```

Define it next to `enterLockedAfterWrite` (inside the `try`, L1163). Call it in exactly three places:

| Branch | Where | Call |
|---|---|---|
| `success` (L1193) | after `await enterLockedAfterWrite();` | `openNextVendorPrompt('success', outcome.skipped_count)` |
| `success-replay` (L1209) | after `await enterLockedAfterWrite();` | `openNextVendorPrompt('success-replay')` |
| `queued` (L1218) | after the existing optimistic `setSubmittedVendorIds` / `setExisting` / `seedOwnFromCopies` / `setEditing(false)` block | `openNextVendorPrompt('queued')` |

Do not call it in `forbidden`, in the final `else` (`failed`), or on any early return (count gate L993-1011, stock mismatch L1080-1107, no entries L1112-1120). This covers R1 and R2.

Ordering:
- **success / success-replay.** The call comes after `enterLockedAfterWrite` resolves. By then the reconcile `setSubmittedVendorIds(union)` (L1187) and `setEditing(false)` (L1188) have been queued in the same task. React 18 batches them with `setPostSubmitPrompt`, so the first render that shows the sheet already uses the reconciled set (R3, AC-8 second arm).
- **queued.** The call goes in the same synchronous block as the optimistic add (L1230). The derivation sees the optimistic set (R3).
- **The toast stays first, and its call stays exactly as it is** (§6, R13).
- Edit-mode re-submit (R10) needs no extra code. EDITING submits through the same `onSubmit` and the same branches.

`onSubmit`'s dependency array needs no new entries: `countIso`, `activeStore` and `t` are already in it, and the token is a ref. Do not add `submittedVendorIds`.

### 3. Stale guard (R11)

Use one effect that bumps the token and clears any open prompt. It mirrors the `borrowReqRef` request-token idiom (L396, L798-808):

```
useEffect(() => {
  promptTokenRef.current += 1;
  setPostSubmitPrompt(null);
}, [activeStore?.id, countIso, selectedVendorId]);
```

- Key it on `activeStore?.id`, not the `activeStore` object. If `setActiveStore` replaces the object with an equal one (same id), that is not a scope change and must not suppress the prompt.
- `selectedVendorId` is in the deps, so a chip tap during the awaits (AC-14 second arm) suppresses the prompt. "Continue" also changes `selectedVendorId`, which is harmless because it closes the prompt anyway.
- A token is stricter than comparing captured values to latest values. An A → B → A round trip during the awaits counts as a change, which matches "changes while … in flight" in R11.
- The derived scope check in §1 is the second layer. Even before this effect commits, a prompt whose `storeId` / `countIso` no longer matches does not render.

**Known pre-existing hazard (not fixed here).** `enterLockedAfterWrite` has its own stale landings. `setExisting(fresh)` (L1177) can land after a vendor switch. The reconcile union (L1187) can fold the old date's ids into a new date's set. The trailing `setEditing(false)` can cancel an Edit that was started on the new vendor. This guard covers only the prompt, as R11 asks. Changing those setters would change lock and chip behavior, which R13 forbids. I recommend a follow-up spec to put the same token in front of the other post-await setters.

### 4. Pure next-vendor helper: its own file

The helper gets its own file, **`src/screens/staff/lib/nextVendor.ts`**, with unit tests in **`src/screens/staff/lib/nextVendor.test.ts`**. The jest `unit` project (node env) already matches `src/screens/staff/lib/**/*.test.ts` (`jest.config.js` L94), so these tests need no render harness. The staff subtree already follows this pattern in `eodNoNeed.ts`, `submittedStatus.ts` and `borrowedEntries.ts`.

```
// signature
export function nextUncountedVendor<V extends { id: string }>(
  vendors: readonly V[],
  submittedIds: ReadonlySet<string>,
  justSubmittedId: string,
): V | null;
```

Rules:
1. Return `null` when `vendors.length < 2` (R2).
2. `idx = vendors.findIndex(v => v.id === justSubmittedId)`. Return `null` when `idx < 0`. If the submitted vendor is not on the chip list, there is no anchor for "after", so no prompt is the safe answer.
3. Otherwise **reuse `advanceUncounted`** from `../lib/eodKeypad` (the staff barrel over `src/lib/eodKeypad.ts` L107). It already does "search forward from `fromIndex + 1`, wrap, visit `fromIndex` last":
   `advanceUncounted(vendors, idx, v => v.id === justSubmittedId || submittedIds.has(v.id))?.item ?? null`.
   The `v.id === justSubmittedId` term makes sure the submitted vendor is never the target (R4), even before its optimistic add is visible. It is the same trick `onSheetNoNeed` uses at L681.

Unit cases, at minimum: the four rows of AC-11 (`[v-1,v-2,v-3]` → v-2, v-3, v-1 with wrap, and `null`), one vendor, zero vendors, all others green, submitted id not in the list, and that the returned object is the caller's own vendor object (identity), not a copy.

### 5. Component: `src/screens/staff/screens/eod/StaffNextVendorSheet.tsx`

Yes, the component goes in `screens/eod/`. That folder holds EOD-screen-specific presentational pieces (`StaffKeypadSheet`, `StaffEodCountRow`). `components/` holds cross-screen primitives such as `BottomSheet`, `Button` and `Banner`. Model it on `StaffKeypadSheet`: presentational, no data access, with all writes going back to `EODCount` through callbacks.

```
export interface StaffNextVendorSheetProps {
  visible: boolean;
  vendorName: string;                 // the chip name, untranslated (R5)
  outcome: NextVendorOutcome | null;  // the in-sheet outcome line (§6)
  skippedCount?: number;
  onContinue: () => void;
  onLater: () => void;                // the "Count later" button, scrim tap and Android back
}
```

- **Built on the staff `BottomSheet`** with `heightFraction={0.4}` (well under 0.68), `onClose={onLater}`, and `accessibilityLabel={t('eod.nextVendor.title')}` (this reuses the title key, so no extra a11y key is needed). `BottomSheet` already sends the scrim (`staff-sheet-scrim`) and `onRequestClose` (Android back) to `onClose`, which gives R7 for free.
- **Header:** the outcome line (`testID="eod-next-vendor-notice"`, §6), then the title (`testID="eod-next-vendor-title"`, `accessibilityRole="header"`).
- **Body:** wrap it in a `ScrollView` so long es/zh-CN text or a large font scale cannot clip. It holds `t('eod.nextVendor.body', { vendor: vendorName })` (`testID="eod-next-vendor-body"`).
- **Footer:** one row with two staff `Button`s. "Count later" is `variant="secondary"` (`testID="eod-next-vendor-later"`). "Continue" is primary (`testID="eod-next-vendor-continue"`). Both sit at the touch-target height.
- Put `testID="eod-next-vendor-sheet"` on the root `View` of the children, so tests can wait for and assert the sheet as a whole.
- Return `null` when `!visible`. `BottomSheet` already does this, but match `StaffKeypadSheet`'s early return for clarity.
- Use the reactive `useI18n().t` (spec 099) and take every color and dimension from `useStaffColors` / `useStaffTokens`. No hardcoded palette.

Mount it once in `EODCount`, next to `StaffKeypadSheet` (after L1809):

```
<StaffNextVendorSheet
  visible={nextVendor !== null}
  vendorName={nextVendor?.name ?? ''}
  outcome={postSubmitPrompt?.outcome ?? null}
  skippedCount={postSubmitPrompt?.skippedCount}
  onContinue={onNextVendorContinue}
  onLater={onNextVendorLater}
/>
```

Handlers, as `useCallback`s in `EODCount`:
- `onNextVendorLater = () => setPostSubmitPrompt(null)` (R7). Nothing else: no vendor change and no refetch.
- `onNextVendorContinue = () => { const target = nextVendor; setPostSubmitPrompt(null); if (target) setSelectedVendorId(target.id); }` (R6). This is exactly the chip-tap path (L1449), with the same single setter. It does not clear the search, change `dayOffset` or touch the sets. The existing vendor-load effect (L811-862) then lands the target in UNSUBMITTED or SUBMITTED_LOCKED.

**One-sheet invariant.** The keypad sheet is never open when the prompt opens. The submit button sits under the keypad's `Modal`, and the gate-jump (`pendingFocusId`) runs only on early returns, which never open the prompt. So `staff-sheet-scrim` is unique whenever the prompt is visible, and AC-10's scrim press is unambiguous. Do not add code to enforce this.

### 6. Toast vs. Modal

**What happens.** The outcome toast is `react-native-toast-message` mounted at the app root (`App.tsx` L471), shown at `position: 'bottom'`. The prompt is a `Modal`. On iOS the `Modal` is a separate presented view, on Android it is a Dialog window, and on RN-Web it is a body-level portal. In all three it draws over the root toast, and the bottom sheet sits right where the bottom toast is. No height is compact enough to clear a bottom toast. Moving the toast to `top` would change R13. Delaying the prompt until `Toast`'s `onHide` would hold it for 4-6 s, and the staffer would likely walk away.

**Decision.**
1. **Leave the toast exactly as it is.** Same call, same time, same payload (R13). The spec 199 arms pin the payload with `toEqual` and with `'text2' in last === false`. **Do not refactor `Toast.show` into a shared object that gains a `text2: undefined` key.**
2. **Repeat the outcome inside the sheet.** `StaffNextVendorSheet` renders a one- or two-line outcome notice above the title. It uses the **same catalog keys the toast uses**, so no new copy is needed:
   - `success` → `eod.toast.submitted`, plus `eod.toast.skippedItems {count}` as a second line when `skippedCount > 0`;
   - `success-replay` → `eod.toast.alreadySubmitted`;
   - `queued` → `eod.toast.queued`.

   Pass `outcome` / `skippedCount`, not prebuilt strings. That way the line re-translates reactively, and the component owns its own key mapping.

Why this matters. Without it, the cases that need the message most would be hidden for the toast's whole lifetime on every platform: "Queued — will sync when online" (the footer `QueueIndicator` is also under the sheet) and spec 199's 6-second "N skipped" notice. After "Count later" or "Continue", any toast still on screen shows again unchanged. This is an addition to R5's content list. The PM explicitly left the toast question to the architect. It adds no new strings.

### 7. i18n keys

Add these under the existing `eod` object in `src/screens/staff/i18n/en.json`, `es.json` and `zh-CN.json`, as one nested `nextVendor` object. The keys are as the PM proposed, with no renames:

| Key | en | es | zh-CN |
|---|---|---|---|
| `eod.nextVendor.title` | Another vendor needs counting | Falta contar otro proveedor | 还有供应商需要盘点 |
| `eod.nextVendor.body` | {vendor} hasn't been counted yet. | {vendor} todavía no se ha contado. | {vendor} 尚未盘点。 |
| `eod.nextVendor.continue` | Continue | Continuar | 继续 |
| `eod.nextVendor.later` | Count later | Contar después | 稍后盘点 |

- `{vendor}` matches the existing `eod.borrowed.countedUnder` placeholder name. `i18n.test.ts` already enforces key parity, string leaves and `{var}` token parity, so it needs no edit. It just has to stay green with the new keys present.
- No accessibility key: the sheet's `accessibilityLabel` reuses `eod.nextVendor.title`.
- The outcome notice reuses `eod.toast.submitted`, `eod.toast.alreadySubmitted`, `eod.toast.queued` and `eod.toast.skippedItems`.

### 8. Tests

**New files.**
- `src/screens/staff/lib/nextVendor.test.ts` (unit project): the §4 cases.
- `src/screens/staff/screens/EODCount.nextVendor.spec208.test.tsx` (component project): AC-1 to AC-15. Copy the harness from `EODCount.borrowed.spec200.test.tsx` (the `useEodSubmit` mock, the `supabase.from` result stack, and the `submittedStatus` / `borrowSources` / `yesterdayStatus` / `stockCheck` seams).
  - The decision depends on two `fetchSubmittedVendorIds` calls: the load-effect call, then the post-submit reconcile. Script them with `mockResolvedValueOnce(...)` in that order (AC-8 second arm, AC-13).
  - AC-14: return a deferred promise from the second call (`mockImplementationOnce(() => deferred.promise)`). Tap `vendor-chip-v-2` (with its items and existing-submission fixtures queued), or press `eod-date-yesterday` (with yesterday's vendors, items and existing fixtures queued, plus a third `fetchSubmittedVendorIds` result). Then resolve the deferred inside `act` and assert that `eod-next-vendor-sheet` stays absent.
  - AC-13: assert that the reconcile call received yesterday's ISO date (`todayIso(y)`).
  - AC-15: set `useStaffStore.setState({ locale })`, then assert through `t(...)` and spot-check the R8 literals.
- Optional: `src/screens/staff/screens/eod/StaffNextVendorSheet.test.tsx` for the outcome-line key mapping (all three outcomes, plus skipped text2).

**Which existing tests will now see the prompt.** I checked every vendor fixture.
- **`EODCount.test.tsx`: none.** Its multi-vendor fixtures (L279, L667, L1053, L1158) never reach a submit outcome. They render, tap chips, or enter Edit. Every submitting arm uses a one-vendor fixture. No change.
- **`EODCount.noNeed.spec172.test.tsx`: none.** The only vendor fixture is one vendor (L211). No change.
- **`EODCount.borrowed.spec200.test.tsx`: every arm that reaches `success` or `queued`.** `vendorsBA` (L114) has two vendors, and `mockSubmittedVendorIds` defaults to empty, so after B submits, A (Sysco) is red and the prompt opens.

  In RNTL, the `Modal` does not hide the tree underneath from queries or `fireEvent`. The spec 200 mismatch arm already reads `eod-recount-X` with the keypad `Modal` open (L642). So nothing goes red by itself, and the change is about keeping the tests honest:
  - **Dismiss before interacting.** AC-13 success arm (L477-504). After the borrow-source `waitFor` at L492: `await findByTestId('eod-next-vendor-sheet')`, assert its body equals `t('eod.nextVendor.body', { vendor: 'Sysco' })`, press `eod-next-vendor-later`, and wait for the sheet to be gone. Then run the existing Edit → Cancel steps unchanged. This also removes a latent race. The prompt opens only after the reconcile's `setEditing(false)` has landed, so the arm's Edit press can no longer be undone by a late reconcile.
  - **Expect it (adds assertions, removes none).** AC-9 all-borrowed (L377), AC-13 queued (L506), AC-21 retry arm (L743) and AC-21 mixed queued arm (L775). After each arm's existing locked-state assertion, add `expect(await api.findByTestId('eod-next-vendor-body'))` naming Sysco. In the AC-21 retry arm, also assert that the sheet is **absent** after the first `failed` outcome and before the retry (the AC-4 shape, at no extra cost).
  - **No change needed.** These arms assert only the payload and do nothing after submit: AC-3+8 (L257), AC-6+7 (L343), AC-9 mixed (L404), both AC-10 arms (L416, L433), AC-11 (L446), and the AC-20 match / mismatch / NO NEED-copies arms (L606, L618, L704).
  - **Do not** silence the prompt by seeding `mockSubmittedVendorIds` with `{A}`. That changes the fixture's meaning (A's chip goes green on load) just to hide the new behavior. AC-16 asks for the opposite.
- **`e2e/eod.spec.ts` (Playwright, not in AC-16).** The Towson fixture schedules two vendors (L104-112). AC-EOD1 (online `success`) and AC-EOD2/3 (`queued`) will open the prompt whenever Restaurant Depot has no submission for today. After submit, neither test clicks on that page load. They only assert `toBeVisible` on `eod-prefill-banner` / `eod-queue-indicator` (Playwright does not fail `toBeVisible` for an element under an overlay) and then `page.goto` again. So no change is expected. Run `npm run e2e` locally before commit, or check `e2e.yml` after the push.

**Gates:** full `npx jest` (not a subset), `npm run typecheck`, `npm run typecheck:test`.

**Manual check (web preview, phone viewport).** On a two-vendor day:
- Submit vendor 1. The sheet appears with the outcome line, the title, and the body naming vendor 2.
- "Count later" leaves vendor 1 locked with vendor 2's chip red, and any remaining toast shows.
- "Continue" selects vendor 2 and loads its items.
- With the sheet open, switching Today/Yesterday is impossible (the scrim covers it).
- Repeat once while offline (queued).

### 9. Risks and tradeoffs

- **Not offering a vendor still queued from an earlier session** stays out of scope, as the spec says. The prompt follows the chip, and the chip ignores earlier-session queue rows.
- **Midnight.** The reconcile reads `dateIso` (submit time) and unions it into the `countIso`-keyed set. The prompt follows that set, as the PM noted. This is acceptable and needs no code.
- **A failed reconcile.** `fetchSubmittedVendorIds` falls back to an empty set, so the union keeps only the optimistic adds. The prompt may then offer a vendor someone else already submitted, exactly as its chip still shows red. This is consistent with R3 and acceptable.
- **The pre-existing stale landings in `enterLockedAfterWrite`** (§3) are not fixed here. I recommend a follow-up spec.
- **The in-sheet outcome line** (§6) goes beyond R5's literal list. If review rejects it, remove the notice and the `outcome` / `skippedCount` props. The rest of the design does not depend on it.
- **Performance.** One `useMemo` over a list of 2-5 vendors. Negligible. No effect on the 286 KB seed and no cold-start effect, since no edge function is involved.
- **Migration ordering, RLS gaps, publication changes.** None. There is no backend change.

### 10. Files the developer is expected to touch

- `src/screens/staff/screens/EODCount.tsx` (state, token effect, derivation, three `openNextVendorPrompt` calls, two handlers, sheet mount)
- `src/screens/staff/screens/eod/StaffNextVendorSheet.tsx` (new)
- `src/screens/staff/lib/nextVendor.ts` (new) and `src/screens/staff/lib/nextVendor.test.ts` (new)
- `src/screens/staff/screens/EODCount.nextVendor.spec208.test.tsx` (new)
- `src/screens/staff/screens/EODCount.borrowed.spec200.test.tsx` (the §8 additions only)
- `src/screens/staff/i18n/en.json`, `es.json`, `zh-CN.json`
- Optional: `src/screens/staff/screens/eod/StaffNextVendorSheet.test.tsx`

List the actual files under a `## Files changed` heading when setting `Status: READY_FOR_REVIEW`.

## Handoff
next_agent: frontend-developer
prompt: Implement against the design in this spec. After implementation,
  set Status: READY_FOR_REVIEW and list files changed under
  ## Files changed.
payload_paths:
  - specs/208-staff-eod-next-vendor-prompt.md

## Implementation notes

Frontend developer, 2026-11-28. Built to §0-§10 as designed; no design change.

- **Token capture.** `promptToken` is read right after the `!activeStore || !selectedVendorId || submitting` guard, before the `items.length === 0` early return and every await (§2).
- **Effect deps.** The stale-guard effect is keyed on a local `activeStoreId = activeStore?.id`, `countIso` and `selectedVendorId` (§3). A test pins that an equal replacement store object keeps an open prompt open.
- **Toasts.** All `Toast.show` calls are unchanged. The new tests assert the success, success-with-skips, replay and queued payloads with `toEqual`.
- **`enterLockedAfterWrite`.** Unchanged. The pre-existing stale landings (§3) are still there; follow-up spec recommended.
- **AC-5 "no entries".** The `noCountsEntered` branch can't be reached from the UI: an own-counted row always yields an entry, and an uncounted row trips the count gate first. The AC-5 arm submits with nothing entered, which the gate blocks, so `submit` is not called and no prompt appears. The `items.length === 0` early return is covered by construction, since the Submit button is disabled with no items.
- **Tests.** `nextVendor.test.ts` covers the §4 cases. `StaffNextVendorSheet.test.tsx` covers the optional outcome-line mapping. `EODCount.nextVendor.spec208.test.tsx` covers AC-1 to AC-15 (29 tests). The spec 200 suite got the §8 additions only. Mutation checks: each of the following was introduced in turn, and in each case exactly the matching test went red.
  - Dropping the token check fails AC-14's chip-tap arm.
  - Opening the prompt before `enterLockedAfterWrite` fails AC-1.
  - Keying the effect on the store object fails the same-id arm.
  - Opening the prompt on `failed` fails AC-4.
- **Verification.**
  - Full `npx jest`: 326 suites, 4209 tests, all green.
  - `npm run typecheck:test`: clean.
  - `npm run typecheck`: only 24 TS2688 errors, all from empty Finder-duplicate folders (`node_modules/@types/* 2`, dated Oct 26) in the local checkout. These are environmental and unrelated to this change. Re-running `tsc --noEmit -p tsconfig.json --types <every real @types dir>` exits 0.
  - Browser: the local stack plus Expo web, driven by a throwaway Playwright script at a 390×844 viewport, signed in as `manager@local.test` on Towson with US FOOD and RESTAURANT DEPOT scheduled.
    - No prompt on open, on a chip tap, or on a date switch.
    - Submitting RESTAURANT DEPOT today opened the prompt with the outcome line "Submitted", the title, and "US FOOD hasn't been counted yet.".
    - "Count later" closed it. RD stayed locked (Edit) and US FOOD stayed "Not submitted".
    - On Yesterday, "Continue" switched to US FOOD (0 of 31 counted, Yesterday still selected).
    - An offline Edit and re-submit of RD showed "Queued — will sync when online" and named US FOOD. A scrim tap closed it.
    - No console errors and no failed Supabase requests.
  - `npx playwright test e2e/eod.spec.ts`: 6/6 passed (setup + AC-EOD1/2/3 + AC-072).
  - The local DB was restored afterwards: Towson EOD submissions removed, `current_stock` restored from a backup, schedule fixture removed.

## Files changed

- `src/screens/staff/screens/EODCount.tsx`
- `src/screens/staff/screens/eod/StaffNextVendorSheet.tsx` (new)
- `src/screens/staff/screens/eod/StaffNextVendorSheet.test.tsx` (new)
- `src/screens/staff/lib/nextVendor.ts` (new)
- `src/screens/staff/lib/nextVendor.test.ts` (new)
- `src/screens/staff/screens/EODCount.nextVendor.spec208.test.tsx` (new)
- `src/screens/staff/screens/EODCount.borrowed.spec200.test.tsx`
- `src/screens/staff/i18n/en.json`
- `src/screens/staff/i18n/es.json`
- `src/screens/staff/i18n/zh-CN.json`
- `specs/208-staff-eod-next-vendor-prompt.md` (Status, implementation notes, this list)

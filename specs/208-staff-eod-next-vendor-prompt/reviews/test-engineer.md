## Test report for spec 208

### Acceptance criteria status
All tests are in `src/screens/staff/screens/EODCount.nextVendor.spec208.test.tsx` (abbreviated N208 below) unless noted. They run against the existing jest EODCount mock harness, as the spec specifies. Jest is the only track, and no new framework was added.

- AC-1 (success, two vendors) -> PASS. N208 `AC-1: success with two vendors ...`. It holds the reconcile on a deferred promise and asserts no prompt until it resolves. It then checks title, body, and that the toast payload is unchanged. A second arm covers success with skipped items.
- AC-2 (success-replay) -> PASS. N208 `AC-2: success-replay ...`
- AC-3 (queued) -> PASS. N208 `AC-3: queued ...`. It also asserts there is no reconcile call.
- AC-4 (forbidden / failed) -> PASS. N208 `AC-4: forbidden ...` and `AC-4: failed ...`. The banner and the error toast are asserted. A failed-then-retry arm in the spec 200 suite also asserts no sheet after the failure.
- AC-5 (early returns) -> PASS. N208 `AC-5: count gate blocks ...` and `AC-5: no entries at all ...`. The "no entries" arm is the same code path as the count gate (see Notes).
- AC-6 (no prompt on open / chip tap / date switch) -> PASS. N208 `AC-6: no prompt on open, on a chip tap, or on Today -> Yesterday`
- AC-7 (one vendor) -> PASS. N208 `AC-7: one vendor ...`
- AC-8 (all counted) -> PASS. Both arms are covered. N208 `AC-8: the other vendor already green on load` and `AC-8: another staffer counted v-2 meanwhile (reconcile returns {v-1, v-2})`.
- AC-9 (Continue) -> PASS. N208 `AC-9: Continue closes the prompt and switches to v-2 ...`. It asserts the chip selected state, v-2's item rows, the date toggle unchanged, and the chip statuses.
- AC-10 (Count later / scrim) -> PASS. N208 `AC-10: Count later ...` and `AC-10: a scrim tap behaves exactly like Count later`. It checks v-1 stays selected and locked, v-2 stays outstanding, and the prompt does not reopen.
- AC-11 (three or more vendors, wrap) -> PASS. The N208 `AC-11` describe has four arms: names v-2, names v-3, names v-1 (wrap), and no prompt. The pure helper is also covered in `src/screens/staff/lib/nextVendor.test.ts`.
- AC-12 (edit-mode re-submit) -> PASS. N208 `AC-12 (R10) edit-mode re-submit ...` (prompt names v-2) and `AC-12: edit-mode re-submit while v-2 is green` (no prompt).
- AC-13 (yesterday mode) -> PASS. N208 `AC-13 yesterday mode`. It asserts that yesterday's other vendor is named and that the submit date and both `fetchSubmittedVendorIds` calls use yesterday's ISO date.
- AC-14 (stale guard) -> PASS. N208 `AC-14` has a chip-tap arm and a Today->Yesterday arm, each holding the reconcile on a deferred promise. It also has R11 arms: an open prompt closes on a date change and on a store change, and an equal replacement store object does not close it.
- AC-15 (locales) -> PASS. N208 `AC-15 locales` runs `es` and `zh-CN`. It asserts through `t(...)` and against the R8 literals for title, body, and both buttons. The `src/screens/staff/i18n/i18n.test.ts` parity test passes in the full run.
- AC-16 (nothing else regresses) -> PASS. The full jest run is green, including `EODCount.test.tsx` and `EODCount.noNeed.spec172.test.tsx`. See the spec 200 diff review below. `npm run typecheck:test` is clean. `npm run typecheck` is clean apart from environment-only TS2688 (see below).

Supporting files: `src/screens/staff/lib/nextVendor.test.ts` (pure helper) and `src/screens/staff/screens/eod/StaffNextVendorSheet.test.tsx` (outcome-line mapping). Both pass.

Totals: 16 PASS, 0 FAIL, 0 NOT TESTED.

### Spec 200 suite: no assertions weakened
I diffed `EODCount.borrowed.spec200.test.tsx` against HEAD. The change is purely additive: 33 lines added, 0 removed or modified.
- An `import { t }` line and an `expectNextVendorPromptForSysco` helper were added.
- A prompt assertion was added in the AC-9 all-borrowed arm, the AC-13 queued arm, the AC-21 retry arm, and the AC-21 mixed-queued arm.
- The AC-13 success arm now finds the sheet, asserts it, and presses "Count later" before its original Edit and Cancel steps. All of those steps are unchanged.
- An absent-sheet assertion was added in the AC-21 failed arm.
- No `expect` was deleted, loosened, or reordered ahead of an earlier check. Seeding `mockSubmittedVendorIds` with `{A}` to hide the prompt, which the design says not to do, was not done.

### Test run
- `npx jest` (full): the first run reported 1 failed suite, `src/lib/db.notifications.spec180.test.ts`. The worker was killed with SIGSEGV, so the suite never ran. The file is unrelated to this spec and unmodified. Run alone it passes (7/7). A full re-run gave 326 of 326 suites and 4209 of 4209 tests passing. I treat the SIGSEGV as a flaky jest worker crash, not a spec 208 issue, but it is worth noting if it recurs.
- `npm run typecheck:test`: exit 0, no errors.
- `npm run typecheck`: exactly 24 errors, all TS2688 ("Cannot find type definition file for '<pkg> 2'"). No other error codes appear.

### TS2688 errors: environment-only
- `node_modules/@types` holds 24 empty folders named `<pkg> 2`: `react 2`, `node 2`, `jest 2`, `ws 2`, `babel__core 2`, and 19 others. They are dated Oct 26 21:48, so they predate spec 208. The 24 folders match the 24 errors one to one.
- `node_modules` is gitignored, so they cannot ship in a commit and CI will not see them.
- `typecheck:test` is clean, which fits. Its config does not auto-include every `@types` entry.
- The developer's report that re-running tsc with `--types` limited to the real folders exits 0 is consistent with this. I did not delete the folders, since that is outside the spec's scope and would modify the environment.
- Fix for the developer's local checkout: remove the `* 2` folders or run a clean `npm ci`.

### Notes
- The "no entries" arm of AC-5 cannot reach the true `noCountsEntered` branch from the UI. The count gate trips first. The developer disclosed this. The arm still verifies the AC's observable behavior (no submit, no prompt). The `items.length === 0` early return is covered by construction, since the Submit button is disabled with no items.
- The in-sheet outcome line (design section 6) goes beyond the spec's R5 list. It is covered by tests (AC-1, AC-2, AC-3, and the skipped-items arm).
- Playwright `e2e/eod.spec.ts` is outside AC-16. The developer reports 6/6 passing. I did not re-run it.
- Native testing is not set up. The spec relies on jest for both platforms, and the web preview was exercised by the developer.
- No tests were modified, and nothing was committed.

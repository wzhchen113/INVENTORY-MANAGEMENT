## Verdict
verdict: SHIP_READY (conditional: the latest runs of BOTH `test.yml` and `db-migrations-applied.yml` on `main` must be green before commit/push, per the CLAUDE.md hard rule)
rationale: No reviewer flagged a Critical, High or Should-fix item against spec 210, all 14 acceptance criteria pass with every guard proven by two independent mutation runs, and the only Medium is pre-existing, not made worse by 210, and explicitly out of scope (design §7 risk 1).

**Conditions for SHIP_READY (all must hold; main Claude verifies):**
1. `gh run list --branch main --workflow test.yml --limit 1` is green for the latest `main` commit (currently d0e1259, spec 209).
2. `gh run list --branch main --workflow db-migrations-applied.yml --limit 1` is green. 210 adds no migration, so this gate is a branch-health signal, not a 210-specific one, but the hard rule still applies.
3. Main Claude's own local gates on the final working tree are green: full `npx jest` (not a subset), `npm run typecheck:test`, and `npm run typecheck` with 0 source errors (the 24 local `TS2688 ... '<name> 2'` Finder-duplicate artifacts are known and do not reproduce on CI).
4. Before staging, confirm `EODCount.tsx` is in its guarded state, not a leftover mutation (see "Process note" below). I checked it: L945 reads `if (!cancelled) setItemsLoading(false);`, and `.then` (L921) and `.catch` (L936) both start with `if (cancelled) return;`. Re-check after any further mutation runs.

If either CI gate is red or still running, the verdict is FIXES_NEEDED until it goes green. Surface the run URL to the user.

## Findings summary
- **code-reviewer:** 0 Critical, 0 Should-fix, 6 nits (plus 1 out-of-scope refactor note). The implementation matches spec 209's cancel-flag idiom exactly. The current-run `.then` and `.catch` bodies are unchanged. The vendor-list effect is untouched and is still the only writer of `setLoading`. All four render gates read `listLoading`. Nits:
  - widen the `:906` comment to say why the flag is per run and not per scope (AC-9);
  - fold `held()` into `deferred()`;
  - reword the test header line that groups AC-8 with the "current read" tests;
  - drop the duplicate `eod.list.empty` assertion in AC-11;
  - add a no-loading-pane assertion to AC-12 (b);
  - add a comment to `resolveHeld` saying it includes a flush.
- **security-auditor:** 0 Critical, 0 High, 0 Medium and 0 Low attributable to 210. Verified:
  - every post-await landing drops for a superseded run;
  - the cancel flag is per run, which the M-key mutation proves;
  - the `loading` split cannot leave the pane stuck or hide a current backend error;
  - the diff adds no reads, writes, logging or server-contract changes;
  - the test file contains no secrets and makes no network calls.

  It assessed two **pre-existing** items on request, not counted against 210:
  - **Medium:** Submit stays pressable while a list loads, so one tap can write the previous scope's counts under the new vendor or date. The date variant is the worse one: it fully replaces Yesterday's kept record and its on-hand. 210 does not widen or narrow this window.
  - **Low:** Edit and Cancel stay live while a list loads. A press can open the next vendor in EDITING instead of SUBMITTED_LOCKED. It writes nothing to the wrong scope.
- **test-engineer:**
  - **Acceptance criteria:** 14 PASS, 0 FAIL, 0 NOT TESTED (AC-1 to AC-14).
  - **Mutation runs:** the test-engineer re-ran the AC-13 mutations independently. M-then, M-catch, M-finally, M-R4a, M-R4b and M-R5 each turn their named tests red, and the results match the developer's table. `cmp` confirmed the file was restored after every row.
  - **Test and gate results:**
    - full `npx jest`: 328/328 suites, 4257/4257 tests, 17/17 snapshots;
    - `typecheck:test`: 0 errors;
    - `typecheck`: only the 24 known TS2688 artifacts;
    - no existing test file was edited, and the 209 AC-14 and AC-18 tests pass unedited (AC-10).
  - **Coverage gaps:** design §7 risk 1 (Submit during a load) is untested and unfixed, by agreement. The §7 risk 2 transitional frame cannot be observed in jest and is accepted.
- **backend-architect (post-impl):** not invoked. The change is frontend-only, with no migration, RPC, edge function, RLS, `config.toml` or `db.ts` change. CLAUDE.md only requires the architect when the backend changed. The security auditor and test-engineer independently confirmed that no backend surface was touched.

**Process note (from security-auditor):** during the audit, `EODCount.tsx` was briefly seen in a mutated state (M-finally) while another reviewer's mutation run was in progress. It returned to the guarded hash `b722607be2d53c87319602387a6b5541` within seconds. All findings are against the guarded hash. My spot-check of L906-950 confirms the guarded shape. Condition 4 above covers this.

## Recommended next steps (ordered)
1. **Verify the ship conditions above.** Check both CI gates on `main` and run the local full gates on the final tree. Re-confirm the guarded `.finally` at `EODCount.tsx:945`, or confirm the md5 matches `b722607be2d53c87319602387a6b5541` if no edits followed.
2. **Commit and deploy, only after the user's explicit go-ahead in chat.** Commit only the 210 files:
   - `src/screens/staff/screens/EODCount.tsx`
   - `src/screens/staff/screens/EODCount.itemLoadStale.spec210.test.tsx`
   - `specs/210-staff-eod-item-load-stale-guard.md`
   - `specs/210-staff-eod-item-load-stale-guard/reviews/`

   After the push, re-check both gates on `main`.
3. **(Recommended next spec, not blocking) Spec 211: gate the EOD footer on `listLoading`.** This closes the pre-existing Medium (Submit during a load) and the pre-existing Low (Edit and Cancel during a load). The security auditor's suggested shape:
   - add `|| listLoading` to the Submit `disabled` predicate;
   - add `if (listLoading) return;` at the top of `onSubmit` (and add it to the deps);
   - optionally, record the `(storeId, countIso, vendorId)` that `items` was loaded for and refuse submit on a mismatch, which also closes design §7 risk 2's sub-frame window;
   - gate the Edit and Cancel footer the same way;
   - add one jest test that presses Submit mid-load and asserts `mockSubmit` is not called.

   Do this one soon. The date variant can silently overwrite a kept business record (spec 186), it needs only one tap during a visible spinner, and it is the remaining gap against this spec's user story ("never ... submit, another vendor's or another day's items").
4. **(Optional follow-up, not blocking) Code-reviewer nits.** Make the six test and comment tidy-ups listed above, either in spec 211's PR (it will touch the same file and add a test) or as a small hygiene pass. None changes behavior.

## Out of scope for this review
- **Submit, Edit and Cancel stay live while a list loads** (security-auditor pre-existing Medium and Low; design §7 risk 1). This goes in spec 211, step 3 above.
- **Transitional frame on a different first vendor** (design §7 risk 2). This is a residual sub-frame render that is accepted and cannot be observed in jest. The spec 211 scope-key option would close it.
- **A superseded borrow-source read that rejects still toasts `fetchBorrowSources`.** This is pre-existing and was left alone on purpose by R3. It has no data effect. A candidate for a future hygiene spec if it proves noisy.
- **A named `showListChrome` const for the three repeated `!listLoading && items.length > 0` gates** (code-reviewer out-of-scope note). A refactor.
- **Moving the copied EODCount test harness into a shared `testUtils` module.** Carried over from 209's code-reviewer and kept out by this spec, because it edits test files across suites.
- **FU-2 and FU-3 from spec 209, the old vendor chips during a switch, the one-frame empty-list flash on mount, and the midnight `dateIso` / `countIso` split.** Carried forward unchanged per the spec's Out of scope list.
- **Clearing the local `node_modules/@types/* 2` TS2688 artifact.** Local housekeeping, outside any spec.

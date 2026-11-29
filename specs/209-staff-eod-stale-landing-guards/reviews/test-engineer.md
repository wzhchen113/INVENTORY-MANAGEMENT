## Test report for spec 209

### Acceptance criteria status
All tests are in `src/screens/staff/screens/EODCount.staleLandings.spec209.test.tsx` (jest, 30 tests). Every racing test holds the relevant await on `deferred()` (submit, refetch, reconcile, stock read, order_schedule read), switches, then resolves inside `act`.
- AC-1 -> PASS - `AC-1: a switch during the write (success) ...`
- AC-2 -> PASS - `AC-2: a switch during the refetch ...`
- AC-3 -> PASS - `AC-3: a switch during the reconcile keeps an Edit ...` (uses 3 vendors, a strengthening the dev documented)
- AC-4 -> PASS - `AC-4: ... (queued)`
- AC-5 -> PASS - `AC-5: ... (forbidden) still shows the forbidden banner`
- AC-6 -> PASS - `AC-6: a Today -> Yesterday switch during the write ...`
- AC-7 -> PASS - `AC-7: a date switch during the reconcile ...`
- AC-8 -> PASS - `AC-8: ... (queued)`
- AC-9 -> PASS - `AC-9: ... does not displace yesterday's borrow sources`
- AC-10 -> PASS - `AC-10: success -> store-2 ...` and `AC-10 (forbidden arm)`
- AC-11 -> PASS - `AC-11: mismatch -> no write ...`
- AC-12 -> PASS - `AC-12: clean -> the write for v-2 still goes ahead ...`
- AC-13 -> PASS - `AC-13: Today -> Yesterday -> Today ...`
- AC-14 -> PASS - `AC-14 (§3 dropped) ...`
- AC-15 -> PASS - `AC-15` (late store-1 schedule)
- AC-16 -> PASS - `AC-16` (late Today schedule)
- AC-17 -> PASS - `AC-17` (late rejection silent)
- AC-18 -> PASS - `AC-18` (late finally; uses `eod-loading-pane` testID)
- AC-19 -> PASS - `AC-19` (current failure reports)
- AC-20 (a)-(j) -> PASS - `AC-20 non-racing outcomes` block, tests (a) to (j); (c), (d), (e) are new arms
- AC-21 -> PASS - `git diff --stat` shows only `EODCount.tsx` modified (89+/34-). No existing test file changed; spec 208 suite is green inside the full run. Untracked: the spec file, the new test, and this report dir.
- AC-22 -> PASS (spot-checked 6 rows, see below)
- AC-23 -> PASS for jest and typecheck:test. `npm run typecheck` is not clean on this machine, but only because of TS2688 (see below).

### AC-22 spot-check (mutation, restored from a saved copy)
Each row: one guard removed, the 209 file run, EODCount.tsx restored.
- G4 (L4, `fresh && vendorCurrent()` -> `fresh`): red AC-2, AC-6, AC-10, AC-14 (4 failed).
- G6 (L6 reconcile union unguarded): red AC-6, AC-7, AC-10 (3 failed).
- G7 (L7 `setEditing(false)` unguarded): red AC-3, AC-7 (2 failed).
- G11 (L11 `storeCurrent()` removed): red `AC-10 (forbidden arm)` (1 failed).
- R6-finally (`setLoading(false)` unguarded): red AC-18 (1 failed).
- G5 (L5 `loadBorrowSources` unconditional): red AC-9 (1 failed).
These match the red tests named in the spec's mutation table and the developer's notes. After the last restore, `shasum` of EODCount.tsx is `cd7eb7b6...` (same as before) and `git diff` output is byte-identical to the pre-mutation diff (`cmp` clean). Nothing was staged, committed or stashed.

### Test run
- `npx jest src/.../EODCount.staleLandings.spec209.test.tsx`: 30/30 pass.
- Full `npx jest`: 327/327 suites, 4239/4239 tests, 17/17 snapshots pass.
- `npm run typecheck:test`: exit 0, no output.
- `npm run typecheck`: 24 errors, all `TS2688` (`Cannot find type definition file for '<name> 2'`). Counted non-TS2688 `error TS` lines: 0. The `node_modules/@types/* 2` folders were left alone.

### Notes
- No framework gap; jest track only, as the spec requires.
- Not mutation-tested by me (relied on the developer's table): G1, G2, G3, G9, G10, R6-then, R6-catch, K1, K2, K3.
- The 24 TS2688 errors are a local node_modules artifact (empty Finder-duplicate folders), not caused by this change. I did not independently re-run the developer's explicit-`types` proof.
- Gate check on `main` CI (test.yml, db-migrations-applied.yml) is not relevant here: nothing is pushed.

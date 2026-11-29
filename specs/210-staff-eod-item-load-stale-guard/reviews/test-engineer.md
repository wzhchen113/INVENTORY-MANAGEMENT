## Test report for spec 210

### Acceptance criteria status
All tests are in `src/screens/staff/screens/EODCount.itemLoadStale.spec210.test.tsx` (18 tests, real jest harness with deferred PostgREST stack entries; no mocked-DB policy issue since this is a UI component test on the existing 209 harness).
- AC-1 late A response does not land on B, Submit writes v-2 only -> PASS — `AC-1: a late v-1 response does not land on v-2...` (red under M-then)
- AC-2 late A rejection silent -> PASS — `AC-2` (red under M-catch)
- AC-3 late A finally does not end B's load -> PASS — `AC-3` (red under M-finally, M-R4b)
- AC-4 date flip, late Today response -> PASS — `AC-4` (red under M-then)
- AC-5 store change, both arms -> PASS — `AC-5 (arm 1)` (red under M-then), `AC-5 (arm 2)` (red under M-catch)
- AC-6 date flip, old-vendor run does not end load -> PASS — `AC-6` (red under M-R4a); `AC-6r` extra (red under M-R4b)
- AC-7 store change, different first vendor -> PASS — `AC-7` (red under M-R4a, M-R4b)
- AC-8 vendor becomes null mid-load, both arms -> PASS — `AC-8 (arm 1)`, `AC-8 (arm 2)` (both red under M-R5)
- AC-9 older run of same vendor dropped -> PASS — `AC-9` (red under M-then)
- AC-10 spec 209 AC-14 / AC-18 unedited -> PASS — 209 suite passes unedited in the full run
- AC-11 current failure still reports -> PASS — `AC-11`
- AC-12 (a)-(e) normal flow -> PASS — `AC-12 (a)` ... `AC-12 (e)`
- AC-13 each guard proven by mutation -> PASS (re-run by me, below)
- AC-14 gates -> PASS (24 local TS2688 artifact errors only)

Totals: 14 PASS, 0 FAIL, 0 NOT TESTED.

### Mutation re-run (my own, on the 210 file only)
Method: backup of EODCount.tsx in scratchpad, one string mutation each (script asserts the target occurs exactly once), run only the 210 file, restore, `cmp`. Unmutated: 18/18 pass.
| ID | Mutation | Red tests |
|---|---|---|
| M-then | drop `.then` cancel check | AC-1, AC-4, AC-5 arm 1, AC-8 arm 1, AC-9 (5 failed) |
| M-catch | drop `.catch` cancel check | AC-2, AC-5 arm 2, AC-8 arm 2 (3 failed) |
| M-finally | `.finally` unconditional | AC-3 (1 failed) |
| M-R5 | drop early-branch `setItemsLoading(false)` | AC-8 arm 1, AC-8 arm 2 (2 failed) |
| M-R4a | `.finally` also `setLoading(false)` | AC-6, AC-7 (2 failed) |
| M-R4b | `listLoading = loading` | AC-3, AC-6r, AC-7 (3 failed) |
Results match the implementation notes' table. Each guard has at least one test that fails without it; no test is vacuous. M-R4 is covered by M-R4a plus M-R4b. I did not re-run M-key (not required). After every row `cmp` reported the file identical to the backup, and a final `cmp` after all runs confirmed the tree is unchanged.

### Test run
- Spec 210 file: 18/18.
- Spec 208 + 209 suites (`EODCount.nextVendor.spec208`, `EODCount.staleLandings.spec209`): 2 suites, 59 tests, all pass.
- Full `npx jest`: Test Suites 328 passed / 328; Tests 4257 passed / 4257; Snapshots 17 passed / 17. No failures.
- `npm run typecheck:test`: exit 0, 0 errors.
- `npm run typecheck`: 24 errors total, all TS2688 ("Cannot find type definition file for '<name> 2'", empty Finder-duplicate `node_modules/@types/* 2`); 0 non-TS2688 errors.
- `git status` / `git diff --stat`: only `src/screens/staff/screens/EODCount.tsx` modified (+26/-6); untracked: the spec, its reviews dir, and the new 210 test file. No existing test file edited. Vendor-list effect has zero diff; the diff shows only the design's D1-D5 sites.

### Notes
- Jest track only, as the spec directs; no new framework. Preview verification skipped per spec.
- Known, out of scope per spec: design §7 risk 1 (Submit stays pressable while the list loads, so the previous scope's counts can be submitted under the new vendor) is untested and unfixed here. This matches the user story's "never submit another vendor's items" intent, so the release-coordinator should weigh it as a follow-up (R9 or spec 211). Also the one-frame transitional render on a different first vendor (§7 risk 2) is accepted and not observable in jest.
- Local TS2688 artifact left alone (folders not deleted).

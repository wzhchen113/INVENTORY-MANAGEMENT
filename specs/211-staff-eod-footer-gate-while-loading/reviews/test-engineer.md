## Test report for spec 211

### Acceptance criteria status
Test file: `src/screens/staff/screens/EODCount.footerGate.spec211.test.tsx` (13 tests). Judged against the design where it corrected the AC text (`mockPending`, `'⌫N'`).
- AC-1 (vendor switch, Submit inert, works after) -> PASS. `AC-1: vendor switch ...`. Red under M-submit-disabled.
- AC-2 (date flip, arms a and b) -> PASS. `AC-2 (a)` and `AC-2 (b)`. Both red under M-submit-disabled.
- AC-3 (in-mount store change) -> PASS. `AC-3: in-mount store change ...`. Red under M-submit-disabled.
- AC-4 (Edit inert) -> PASS. `AC-4`. Red under M-edit.
- AC-5 (Cancel inert, defense in depth) -> PASS. `AC-5`. Red under M-cancel. Also red under M-submit-disabled, from its extra assertion that Submit is disabled in EDITING.
- AC-6 (onSubmit refuses on its own) -> PASS. `AC-6 (a)` and `AC-6 (b)`. Red under M-submit-return.
- AC-7 (normal flow, a-e) -> PASS. `AC-7 (a)` to `AC-7 (e)`. These are non-loading regression tests, so they are not meant to fail without a gate.
- AC-8 (each gate proven) -> PASS. I re-ran the four rows (table below).
- AC-9 (existing suites unedited and green) -> PASS. `git status` shows only `EODCount.tsx` modified, and the 210 and 211 files and specs untracked. `git diff --stat` shows only `EODCount.tsx`. The 208, 209 and 210 suites are green inside the full run.
- AC-10 (gates) -> PASS. Full jest, `typecheck:test` and `typecheck` all pass (details below).

### Mutation re-run (own run; each restored and `cmp`-identical to the backup)
Backup: `/private/tmp/claude-501/-Users-will-Documents-GitHub-INVENTORY-MANAGEMENT/dc435276-8152-4b5f-ad94-1a6f1153c716/scratchpad/te211.bak`. Each target occurred exactly once.
| ID | Red tests | Totals |
|---|---|---|
| M-submit-disabled | AC-1, AC-2 (a), AC-2 (b), AC-3, AC-5 | 5 failed, 8 passed |
| M-submit-return | AC-6 (a), AC-6 (b) | 2 failed, 11 passed |
| M-edit | AC-4 | 1 failed, 12 passed |
| M-cancel | AC-5 | 1 failed, 12 passed |

Every row matches the implementation notes. I did not re-run M-both and M-dep (not requested). Final `EODCount.tsx` md5 is `5a8af86a8f53d3e5d4b4d674b6e8fc89`.

### Test run
- `npx jest` (full): 329 of 329 suites passed, 4270 of 4270 tests passed, 17 snapshots passed.
- `npm run typecheck:test`: 0 errors.
- `npm run typecheck`: 24 errors, all TS2688 (`node_modules/@types/* 2` local artifact). 0 other errors.

### Notes
- No framework gap. The suite is jest only, per the spec.
- AC-5 and AC-6 call the `Button` element's `onPress` prop directly. This couples them to the prop names, which the design accepted.
- R6 (loaded-scope key) was not adopted. The sub-frame residual risk is accepted and recorded in the design (§4). jest cannot observe it, so it is not a coverage gap.
- No findings. 0 FAIL, 0 NOT TESTED.

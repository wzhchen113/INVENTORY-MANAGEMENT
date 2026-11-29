## Verdict
verdict: SHIP_READY (conditional: after the push, the latest runs of BOTH `test.yml` and `db-migrations-applied.yml` on `main` must be green, per the CLAUDE.md hard rule)
rationale: No reviewer flagged a Critical, High, Medium, Low or Should-fix item against spec 211. All 10 acceptance criteria pass. Every gate is proven by mutation, by the developer and again independently by the test-engineer. The change closes spec 210's pre-existing Medium (Submit during a load) and Low (Edit and Cancel during a load).

**Conditions for SHIP_READY (all must hold; main Claude verifies):**
1. **Commit order is 210, then 211.** 211 reads `listLoading`, which spec 210 adds, so 211 cannot land without 210. Spec 210 is SHIP_READY (`specs/210-staff-eod-item-load-stale-guard/reviews/release-proposal.md`) and still uncommitted.
2. **The live `EODCount.tsx` is in its guarded post-211 state before anything is staged.** Two reviewers ran mutation passes against the live file. Its md5 must be `5a8af86a8f53d3e5d4b4d674b6e8fc89`. The test-engineer recorded that value after its last restore.
3. **The 210 commit contains only 210's hunks.** The working tree holds 210 and 211 together in one `EODCount.tsx`. For the 210 commit:
   - stage the file without H1-H3;
   - check that the staged blob (`git show :src/screens/staff/screens/EODCount.tsx | md5`) equals 210's guarded `b722607be2d53c87319602387a6b5541`;
   - test that exported tree on its own, using the shared-index method the user has used before.

   After the 210 commit, `git diff` on `EODCount.tsx` should show exactly H1-H3: L1066-1068, L1394 and L1903-1929 in the post-211 file.
4. **Local gates are green on each tree before its commit.** That means full `npx jest` (not a subset), `npm run typecheck:test`, and `npm run typecheck` with 0 source errors. The 24 local `TS2688 ... '<name> 2'` errors are known Finder-duplicate artifacts and do not reproduce on CI.
5. **Both CI gates are green on `main` after the push.** `origin/main` is currently `cb8603d` (spec 208), and both gates are green there. Local `main` also has spec 209 (`d0e1259`) committed but unpushed, so the push carries 209, 210 and 211 together. After the push, check the newest `main` commit:
   - `gh run list --branch main --workflow test.yml --limit 1` is green;
   - `gh run list --branch main --workflow db-migrations-applied.yml --limit 1` is green. 209, 210 and 211 add no migration, so this gate is a branch-health signal here, but the hard rule still applies.

If either gate is red or still running, the verdict becomes FIXES_NEEDED until it goes green. Show the user the run URL and wait for direction.

## Findings summary
- **code-reviewer:** 0 Critical, 0 Should-fix, 6 nits and 1 out-of-scope note.
  - The three hunks are minimal and match the design and the recorded diff:
    - H1 is a pure insertion after the unchanged L1065 guard and comes before every side effect.
    - H2 adds only the dep.
    - H3 reads the derived `listLoading`, and the expressions are unchanged when it is false.
  - No `any` casts, direct Supabase calls, colour literals or web-only APIs were added.
  - Agrees with rejecting R6.
  - Nits, all in the test file unless noted:
    - `FAILED` fixture is unused (L163-164);
    - `pressSubmitHandlerDuringLoad(count: boolean)` takes a bare boolean flag (L620);
    - the "Submit works again" tail is duplicated between AC-2 (a) and (b);
    - add a stack-order note to `seedLocked` (L548-556);
    - in `EODCount.tsx` (L1903-1906), the new 211 JSX comment sits directly above the spec 129 Cancel comment, so it reads as if it covers Cancel only;
    - AC-5 leaves its held promise unresolved.
  - Out-of-scope note: the `onSubmit` deps line is now over 250 characters.
- **security-auditor:** 0 Critical, 0 High, 0 Medium, 0 Low.
  - `diff pre211 post211` shows exactly H1-H3.
  - Spec 210's pre-existing Medium is closed by H1 + H3, and its pre-existing Low is closed by H3.
  - Verified:
    - `onSubmit` has one caller (the footer), and `submit(` is called only inside it;
    - both Submit layers hold (the `disabled` term, and the early return before any side effect);
    - Edit is the only UI route to EDITING mid-load, so the Cancel gate is a second layer;
    - a submit that started before a switch keeps a payload from one scope;
    - the M-both mutation leaks the exact wrong-scope payloads, so the fixtures test a real hazard;
    - the gates cannot leave the footer disabled for good (a hung read fails closed, and any switch recovers it);
    - the offline queue drain is not gated, so a slow list never blocks queued writes;
    - the change adds no reads, writes, logging or secrets.
  - Agrees with rejecting R6 and accepts the residual sub-frame risk as Low. The auditor found the window narrower than design §4 states. On native, press-in flushes passive effects, so by release the re-memoized `onSubmit` refuses. On web, `onClick` re-reads `disabled`. What remains is a single-event activation, such as a screen-reader "activate", delivered inside that one frame.
  - Also confirmed that the H2 dep (`listLoading` in `onSubmit`'s deps) matters on device even though M-dep survives in jest.
- **test-engineer:**
  - **Acceptance criteria:** 10 of 10 PASS, 0 FAIL, 0 NOT TESTED (AC-1 to AC-10).
  - **Mutation re-run:** independently re-ran M-submit-disabled (5 red), M-submit-return (2 red), M-edit (1 red) and M-cancel (1 red). Each was restored and `cmp`-identical to the backup, and every row matches the implementation notes. M-both and M-dep were not re-run. The developer's table records M-both turning 7 tests red, and M-dep surviving as predicted.
  - **Test and gate results:**
    - full `npx jest`: 329/329 suites, 4270/4270 tests, 17 snapshots;
    - `typecheck:test`: 0 errors;
    - `typecheck`: only the 24 TS2688 artifacts;
    - AC-9 holds, and no existing test file was edited.
  - **Coverage gaps:** none. The R6 sub-frame residual cannot be observed in jest, so it is accepted and not counted as a gap.
- **backend-architect (post-impl):** not invoked. The change is frontend-only, inside the `src/screens/staff/` carve-out. It has no migration, RPC, edge function, RLS, `config.toml` or `db.ts` change, and `staff_submit_eod` is unchanged. The security auditor confirmed that no backend surface was touched.

## Recommended next steps (ordered)
1. **Verify ship conditions 2-4 above.** Check that the live `EODCount.tsx` md5 is `5a8af86a…`. Split the 210 and 211 hunks as described in condition 3. Run the local gates on each tree.
2. **Commit, only after the user's explicit go-ahead in chat, in this order:**
   1. **Spec 210 commit:**
      - `src/screens/staff/screens/EODCount.tsx` (210 hunks only; staged blob md5 `b722607be2d53c87319602387a6b5541`)
      - `src/screens/staff/screens/EODCount.itemLoadStale.spec210.test.tsx`
      - `specs/210-staff-eod-item-load-stale-guard.md`
      - `specs/210-staff-eod-item-load-stale-guard/reviews/`
   2. **Spec 211 commit:**
      - `src/screens/staff/screens/EODCount.tsx` (H1-H3; final md5 `5a8af86a8f53d3e5d4b4d674b6e8fc89`)
      - `src/screens/staff/screens/EODCount.footerGate.spec211.test.tsx`
      - `specs/211-staff-eod-footer-gate-while-loading.md`
      - `specs/211-staff-eod-footer-gate-while-loading/reviews/`
3. **Push, then re-check both CI gates on `main`** (condition 5). The push also carries the unpushed spec 209 commit `d0e1259`. Treat 211 as shipped only when both `test.yml` and `db-migrations-applied.yml` are green on the newest `main` commit.
4. **(Follow-up, not blocking: keep the `listLoading` dep in `onSubmit`.)** The security auditor warned that `listLoading` in `onSubmit`'s `useCallback` deps (H2, `EODCount.tsx:1394`) must not be removed in a later cleanup. Jest cannot catch its loss, because M-dep survives through same-render re-memoization. On device, the dep is what makes the press-release closure see the current `listLoading`. Anyone who later wraps or trims that 250-character deps line (code-reviewer out-of-scope note) must keep it. A one-line why-comment next to the deps would make this hard to miss. That comment needs its own small change, since 211 is final as reviewed.
5. **(Follow-up, backlog: an optimistic-concurrency token on replace in `staff_submit_eod`.)** This is the security auditor's preferred server-side defense, rated Low priority, backlog, not a "do soon" spec. The client would send the `submission_id` it loaded as `existing`, or null. `staff_submit_eod` would refuse to replace a stored (store, date, vendor) submission when that id does not match.
   - It blocks the harmful outcome, a silent overwrite of a kept business record (spec 186), in both the vendor-switch and the date-flip variants.
   - The idempotent replay path for queued payloads must stay unchanged, with each payload carrying the token it was built with.
   - It needs its own spec, migration and pgTAP track, plus a parity decision for the admin writer (spec 189).
   - The auditor prefers it over design §4's proposed vendor-link check. That check does not cover the date-flip variant, so §4's claim that it "would close every client-side window" is too strong. It would also reverse spec 102's designed acceptance of off-vendor entries, and its offline-queue benefit is small.
6. **(Optional, not blocking) Code-reviewer nits.** These are test-file tidy-ups, plus moving the 211 JSX comment above `<View style={styles.submitWrap}>`. None changes behaviour. Bundle them into the next hygiene pass that touches this file.

## Out of scope for this review
- **Residual sub-frame window (R6 not adopted; 210 design §7 risk 2).** This is accepted as a Low residual by the design, the code-reviewer and the security auditor. What remains is a single-event activation inside one schedule-landing frame, on an all-borrowed list with a different first vendor. Server-side defense goes in the backlog item at step 5.
- **A server-side vendor-link check in `staff_submit_eod`** (design §4's suggested follow-up). The security auditor rates it low value and recommends the concurrency token instead (step 5). Either option needs its own spec.
- **Wrapping the `onSubmit` deps line** (code-reviewer out-of-scope note). This is a pre-existing tidy-up, subject to the warning in step 4.
- **Items carried over from spec 210's out-of-scope list:**
  - a superseded borrow-source rejection still toasting `fetchBorrowSources`;
  - a `showListChrome` const;
  - moving the copied EODCount harness into a shared `testUtils` module;
  - spec 209's FU-2 and FU-3;
  - the one-frame empty-list flash on mount;
  - the midnight `dateIso` / `countIso` split;
  - the spec 210 code-reviewer nits.
- **A hung current read with no request timeout** (design §7 risk 3). Since 211, a hung read also freezes the footer, which fails closed and recovers on any switch. supabase-js has no request timeout. This is pre-existing.
- **Clearing the local `node_modules/@types/* 2` TS2688 artifact.** Local housekeeping, outside any spec.

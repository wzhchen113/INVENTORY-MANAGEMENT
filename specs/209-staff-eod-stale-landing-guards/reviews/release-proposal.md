## Verdict
verdict: SHIP_READY
rationale: No reviewer found anything Critical, High, Medium or Should-fix; all 23 acceptance criteria pass, with the guards proven by mutation; full jest and `typecheck:test` pass locally; and the latest `test.yml`, `db-migrations-applied.yml` and `e2e.yml` runs on `main` (`cb8603d`) are green.

## Findings summary
- **code-reviewer:** 0 Critical, 0 Should-fix, 8 Nits (one marked out of scope). The guards match the design at every landing. The keying is correct:
  - the chip set compares (store, date) by value;
  - per-vendor state also checks the vendor and spec 208's token, so an A -> B -> A round trip drops;
  - forbidden is store-scoped.

  The normal flow (no switch) and every Toast payload are unchanged, and no CLAUDE.md policy is broken. The Nits are all about clarity:
  - the `startStoreId` / `startCountIso` / `startVendorId` aliases sit next to the originals at L1054-1056;
  - the predicates are declared before the early returns (L1057-1063);
  - two comments are stacked on the L8 `setSubmitTick` line (L1287-1290);
  - the `vendorCurrent` comment explains only the token term, not why the vendor-id check is also there (L1059-1062);
  - the inline ref type (L462);
  - the harness is copied from the 208 and 200 suites (deliberate, per the design);
  - the `user_count_orders` builder's `then` ignores `reject` (test L54);
  - a pre-existing stale "countIso memo ... is mount-time" comment (L1211-1215, out of scope).
- **security-auditor:** 0 Critical, 0 High, 0 Medium, 1 Low. The Low is pre-existing and not introduced by this spec. It is already tracked as FU-1: the vendor item-load effect (`EODCount.tsx:878-929`) still has no cancel flag. A late old-scope response can seed A's items and counts into B's view, and a later Submit could write them under B's vendor or the other date. The server still gates on the store and drops unknown items, so there is no tenant leak or privilege issue. The auditor recommends FU-1 as the next spec in this series and asks for no action in 209. Verified:
  - both spec 208 Lows are now closed (the vendor-list load has a cancel guard, and a date or store change no longer folds the old scope's ids into the chip set);
  - nothing new is written or redirected;
  - there are no new reads, writes or logging;
  - the test file has no secrets.
- **test-engineer:** AC-1 to AC-23 all PASS. The new test file has 30/30 tests, and AC-20 (a)-(j) are covered, with (c), (d) and (e) as new arms. AC-21 holds: no existing test file changed, and the spec 208 suite is green. For AC-22, the test-engineer re-ran six mutations (G4, G6, G7, G11, R6-finally, G5) and each turned the expected tests red; the other rows rely on the developer's table. `EODCount.tsx` was restored byte-for-byte afterwards. Full jest passes 4239/4239, and `typecheck:test` exits 0. `typecheck` shows 24 TS2688 errors, all from empty `node_modules/@types/* 2` duplicate folders on this machine; there are 0 errors from source. There are no coverage gaps for this jest-only spec.
- **backend-architect:** not invoked post-implementation. The change is frontend-only, inside the `src/screens/staff/` carve-out (R9): no migration, RPC, edge function, RLS, `config.toml` or `db.ts` change. The architect wrote the design in the spec, and the code-reviewer and security-auditor both confirmed the code matches it landing by landing.

CI on `main` (`cb8603d`, before this change): `test.yml` [success](https://github.com/wzhchen113/INVENTORY-MANAGEMENT/actions/runs/46201106389), `db-migrations-applied.yml` [success](https://github.com/wzhchen113/INVENTORY-MANAGEMENT/actions/runs/46201106377), `e2e.yml` [success](https://github.com/wzhchen113/INVENTORY-MANAGEMENT/actions/runs/46201106401).

## Recommended next steps (ordered)
1. **Commit (after the user's explicit go-ahead).** Commit only spec 209's files:
   - `src/screens/staff/screens/EODCount.tsx`
   - `src/screens/staff/screens/EODCount.staleLandings.spec209.test.tsx`
   - `specs/209-staff-eod-stale-landing-guards.md`
   - `specs/209-staff-eod-stale-landing-guards/`

   There is no migration and no edge-function deploy, so no prod step is needed beyond the normal Vercel and EAS builds.
2. **After pushing to `main`, check CI.** Confirm the new runs of `test.yml` and `db-migrations-applied.yml` are green (and check `e2e.yml` by hand, since it is not yet a listed gate). This matters most for `test.yml`'s base typecheck: the local `typecheck` result was obscured by the TS2688 artifact, and CI's clean `node_modules` is the first clean confirmation.
3. **(Optional, before committing) Nits worth applying.** These are comment-only changes and do not change behaviour:
   - Merge the stacked "Spec 209 (L8)" comment with the "Re-check the yesterday-incomplete nudge" comment at `EODCount.tsx:1287-1290`.
   - Add half a sentence to the `vendorCurrent` comment (`EODCount.tsx:1059-1062`) explaining why both checks are needed: the value check closes the pre-render window, and the token catches the round trip.
   - Add a one-line comment saying the `start*` aliases (`EODCount.tsx:1054-1056`) are deliberately frozen copies. Do not remove them, because the design asked for them.

   If any of these are applied, re-run the 209 file and full `npx jest` before committing. Skip the other Nits for this spec: predicate placement, the named ref type, the test builder's `reject`, and the stale "mount-time" comment.
4. **(Follow-up, not blocking) Open FU-1 next.** Add a cancel flag to the vendor item-load effect's `Promise.all` landings. The security-auditor ranks this as the highest-value remaining path of this bug class. It should revisit AC-14 and keep the §3 "dropped" decision. It should also cover the `loading` variant noted in design §4.
5. **(Housekeeping, not blocking) Clear the local TS2688 artifact.** Remove the empty `node_modules/@types/* 2` folders or run `npm ci`, so that local `npm run typecheck` is a clean signal again.

## Out of scope for this review
- **FU-1:** the vendor item-load effect has no cancel guard (security-auditor Low; spec "Out of scope"). It is the recommended next spec.
- **FU-2:** spec 208's own Should-fix and Nit review items belong to 208's release decision.
- **FU-3:** a late same-scope `setSubmittedVendorIds(ids)` from the load effect can briefly wipe an optimistic add until the union restores it. This is pre-existing.
- **Shared test harness:** code-reviewer suggested moving `deferred`, `flush`, `settle`, `statusLabel` and `chipSelected` out of the EODCount suites into a shared `testUtils` module. That would be a refactor across suites.
- **Stale comment:** the pre-existing "countIso memo ... is mount-time" comment at `EODCount.tsx:1211-1215` was not touched by 209.
- **Midnight split:** the `dateIso` / `countIso` split at midnight was already accepted in spec 208 and is unchanged here.

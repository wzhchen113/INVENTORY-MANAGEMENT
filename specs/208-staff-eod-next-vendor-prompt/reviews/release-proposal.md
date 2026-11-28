## Verdict
verdict: SHIP_READY
rationale: No reviewer raised a Critical, High or Medium finding, and all 16 acceptance criteria pass with a green full jest run. This holds only if both CI gates on `main` for `99363b3` are green, which this review could not check (see step 1).

## Findings summary
- **code-reviewer:** 0 Critical, 3 Should-fix, 6 Nits (one of them out of scope). The three Should-fix items are about comments and naming, not bugs. The reviewer calls each one "harmless" or "correct behavior and not a bug":
  - add a comment on why `promptToken` is captured before the `items.length === 0` early return (`EODCount.tsx:1027-1028`);
  - rename the `kind` parameter of `openNextVendorPrompt` to `outcomeKind` or `promptOutcome` (`EODCount.tsx:1246-1255`);
  - add a comment that `onSubmit` closes over the whole `activeStore` while the stale-guard effect is keyed on `activeStoreId`, so nobody later "fixes" it (`EODCount.tsx:1316`).
  The Nits are about readability in `StaffNextVendorSheet.tsx`: a nested ternary that could be a `Record` or `switch`, a redundant `visible={visible}`, and `(skippedCount ?? 0) > 0`. One more Nit covers the raw `setTimeout(r, 0)` flushes in the new test file. Scope limit: the reviewer had no shell and could not run `git diff`, so it did not review the test logic. The test-engineer did review it (below), which covers that gap.
- **security-auditor:** 0 Critical, 0 High, 0 Medium, 2 Low. Both Lows are older code that spec 208 did not add:
  - the vendor-load effect's `fetchVendorsForToday` has no cancel flag (`EODCount.tsx:817-826`);
  - the reconcile union in `enterLockedAfterWrite` can merge ids across scopes (`EODCount.tsx:1233-1234`).
  The auditor says neither creates new exposure through the prompt and neither is a tenant leak. It also checked:
  - vendor-name interpolation is safe (`<Text>` only, no HTML sink, the single-pass replacer does not re-expand placeholders);
  - no new data reads or writes, and no RLS, edge-function or realtime change;
  - "Continue" is the same state change as a chip tap, not a new authorization path;
  - the two-layer stale guard (token plus a scope check at render time) holds;
  - no secrets or PII are logged.
- **test-engineer:** 16 of 16 ACs pass, 0 fail, 0 not tested. Coverage:
  - `EODCount.nextVendor.spec208.test.tsx` has 29 tests;
  - `nextVendor.test.ts` covers the pure helper;
  - `StaffNextVendorSheet.test.tsx` covers the outcome-line mapping.
  A diff of the spec 200 suite against HEAD shows only additions (+33 / -0). No assertions were weakened, and `mockSubmittedVendorIds` was not seeded with `{A}`, so the A chip still starts red. Gates:
  - full `npx jest` is 326/326 suites and 4209/4209 tests on re-run. The first run lost one unrelated, unmodified suite (`db.notifications.spec180.test.ts`) to a jest worker SIGSEGV; that suite passes alone (7/7) and in the full re-run.
  - `typecheck:test` is clean.
  - `typecheck` shows only 24 TS2688 errors, one for each empty local `node_modules/@types/* 2` folder. These are local only: `node_modules` is gitignored, so CI cannot see them.
  Disclosed gaps that don't block:
  - the AC-5 "no entries" branch can't be reached from the UI (the count gate trips first);
  - the in-sheet outcome line (design §6) goes beyond R5's list but is tested;
  - Playwright `e2e/eod.spec.ts` was not re-run by the test-engineer (the developer reports 6/6);
  - there is no native test harness.
- **backend-architect:** not run post-implementation. The design (§0) confirmed the change is frontend only: no migration, RLS, RPC, edge-function, `db.ts`, realtime or store change. The security-auditor's grep of the added lines found no new `supabase.from`, `.rpc`, `functions.invoke` or `fetch` call, which agrees with that.

## Recommended next steps (ordered)
1. **Check the CI gates before committing.** Nothing for spec 208 has been pushed. The latest runs on `main` are for `99363b3`, and this review could not see their status. Run `gh run list --branch main --workflow test.yml --limit 1` and `gh run list --branch main --workflow db-migrations-applied.yml --limit 1`. If either is red or still running, this verdict does not stand: surface the run URL and fix `main` first. This is the CLAUDE.md hard rule.
2. **Commit only the spec 208 files, and only when the user says so.** The working tree also has unrelated changes: `.claude/agents/*`, `CLAUDE.md`, `app.json`, `specs/181-native-internal-build.md` and `src/lib/nativeAppConfig.spec181.test.ts`. These must not go into the spec 208 commit. `app.json` matters most because it holds app identity (the "DO NOT AUTO-CHANGE" rule). Stage exactly these:
   - `src/screens/staff/screens/EODCount.tsx`
   - `src/screens/staff/screens/eod/StaffNextVendorSheet.tsx`
   - `src/screens/staff/screens/eod/StaffNextVendorSheet.test.tsx`
   - `src/screens/staff/lib/nextVendor.ts`
   - `src/screens/staff/lib/nextVendor.test.ts`
   - `src/screens/staff/screens/EODCount.nextVendor.spec208.test.tsx`
   - `src/screens/staff/screens/EODCount.borrowed.spec200.test.tsx`
   - `src/screens/staff/i18n/en.json`, `es.json`, `zh-CN.json`
   - `specs/208-staff-eod-next-vendor-prompt.md` and `specs/208-staff-eod-next-vendor-prompt/`

   The per-spec temp-index approach is a good fit here: a temporary `GIT_INDEX_FILE` plus `read-tree HEAD`. Run full `npx jest` on the exported tree.
3. **Deploy (web via Vercel).** There is no backend step: no migration, no edge-function deploy, no prod SQL. After the push, confirm that both `test.yml` and `db-migrations-applied.yml` on the new head are green. Also check `e2e.yml` by hand. It is not yet in the CLAUDE.md checklist, but the Towson fixture schedules two vendors, so AC-EOD1/2/3 will now open the prompt (the design expects no failures).
4. (optional, not blocking) **Code-reviewer clean-ups.** Apply the comment and rename items and the Nits listed above, before the commit or as a follow-up. None changes behavior. If they go in before the commit, re-run the spec 208 suites and `typecheck:test`.
5. (optional, not blocking) **Manual native check.** Do one pass on an EAS build to confirm the sheet and toast layering on iOS and Android (design §6). Jest and the web preview are the only evidence so far.

## Out of scope for this review
- **Stale landings in `enterLockedAfterWrite`.** These are older than spec 208. `setExisting(fresh)` can land after a vendor switch. The reconcile union (`EODCount.tsx:1233-1234`) can fold the old scope's submitted ids into a new store or date's set. The trailing `setEditing(false)` can cancel an Edit started on the new vendor. The architect (§3, §9), the code-reviewer and the security-auditor (Low) all flagged this. Recommended as a separate spec that puts the request-token guard in front of each post-await setter. R13 kept spec 208 from changing lock and chip behavior.
- **The vendor fetch has no cancel flag.** This is older than spec 208. The vendor-load effect's `fetchVendorsForToday(...).then` (`EODCount.tsx:817-826`) has no `cancelled` guard, though the `fetchSubmittedVendorIds` read beside it does (L832-837). After a fast store switch A to B, a late store-A response can overwrite `vendors` and `selectedVendorId`. That is an integrity issue, not a tenant leak. Fold it into the same follow-up spec as the item above.
- **A count queued in an earlier session still shows a red chip, so the prompt may offer that vendor.** This was explicitly out of scope in the spec. Changing what the chip counts needs its own spec.
- **Local environment clean-up.** Remove the 24 empty `node_modules/@types/* 2` folders, or run a clean `npm ci`, so the local `npm run typecheck` is clean again. This does not touch the repo.
- **jest worker SIGSEGV** on `src/lib/db.notifications.spec180.test.ts`. It happened once, the suite passed on re-run, and the file is unrelated. Watch for it; open a ticket only if it happens again.
- **Help / Guide content** describing the new prompt. Out of scope by the spec; add it if the owner wants.

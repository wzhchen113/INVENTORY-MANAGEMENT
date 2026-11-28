## Code review for spec 208

Scope note: this session had no shell, so I could not run `git diff`. I read the new files in full and read the changed regions of `EODCount.tsx` (state, stale-guard effect, derivation, handlers, `onSubmit` branches, sheet mount). I confirmed the i18n keys by grep. I did not read the diffs of `EODCount.borrowed.spec200.test.tsx` or the body of `EODCount.nextVendor.spec208.test.tsx`; only a pattern scan of the new tests was done. Design conformance was checked against spec section 1 to 5.

### Critical
- None.

### Should-fix
- `src/screens/staff/screens/EODCount.tsx:1027-1028` — The token is captured before `if (items.length === 0) return;`, so it sits ahead of an early return that never uses it. This is harmless and matches the spec, but the comment says "captured before any await" without saying why it is not placed after the early returns. Add a few words, or move the capture below the `items.length` check, so a reader does not assume the capture order matters for correctness.
- `src/screens/staff/screens/EODCount.tsx:1246-1255` — `openNextVendorPrompt` is defined inside the `try` block on every submit, next to `enterLockedAfterWrite`. That matches the design. Its parameter is named `kind`, while the outcome variable is `outcome.kind` and the type is `NextVendorOutcome`. Rename it to `promptOutcome`, or `outcomeKind`, to avoid confusion with `outcome.kind` two lines below.
- `src/screens/staff/screens/EODCount.tsx:1316` — The `onSubmit` dependency array already lists `countIso` and `t`, so no new deps are needed. However, `activeStore` is read inside `openNextVendorPrompt` through the closure. This is fine today, but the stale-guard effect is keyed on `activeStoreId`, while `onSubmit` closes over the whole `activeStore` object. An equal-id replacement object therefore changes the callback identity without changing the token. This is correct behavior and not a bug. Consider one line in the effect comment noting that the closure's `activeStore.id` is what gets recorded, so the next reader does not "fix" it.

### Nits
- `src/screens/staff/screens/eod/StaffNextVendorSheet.tsx:56-63` — The nested ternary builds `noticeText1`. A small `Record<NextVendorOutcome, string>` lookup, or a `switch`, would be easier to read and would make a fourth outcome a type error.
- `src/screens/staff/screens/eod/StaffNextVendorSheet.tsx:53` — The `if (!visible) return null;` early return is placed after the hooks, which is correct. The explicit `visible={visible}` passed to `BottomSheet` on line 111 is then redundant, because it is always true at that point.
- `src/screens/staff/screens/eod/StaffNextVendorSheet.tsx:65` — `skippedCount && skippedCount > 0` can be written `(skippedCount ?? 0) > 0`.
- `src/screens/staff/screens/EODCount.tsx:1253` — `...(skippedCount ? { skippedCount } : {})` is fine, but `skippedCount` could simply be assigned (`skippedCount`) because the field is optional. The conditional spread exists only to keep the key absent; nothing reads the key's absence.
- `src/screens/staff/screens/EODCount.tsx:466` and `:468-472` — Both handlers are `useCallback`s. `onNextVendorContinue` depends on `nextVendor`, so it is recreated on every set change. This is fine, and only a note. The comment "exactly the chip-tap path" is a good "why" comment.
- `src/screens/staff/screens/EODCount.nextVendor.spec208.test.tsx:20,188-192,423,758` — `jest.setTimeout(15000)` and several raw `setTimeout(r, 0)` flushes. They are acceptable in this harness, but prefer `waitFor` where the assertion is "eventually". At 423 and 758, add a one-line comment saying what is being flushed.
- (out-of-scope) The spec's own note about pre-existing stale landings in `enterLockedAfterWrite` (`setExisting(fresh)` and the union reconcile) is still unfixed. The architect already recommended a follow-up spec.

### Checked and clean
- No inline color literals in `StaffNextVendorSheet.tsx`. It uses `useStaffColors` and `useStaffTokens`.
- No direct Supabase calls were added. `nextVendor.ts` is pure and reuses `advanceUncounted`.
- All `Toast.show` payloads are unchanged. `text2` is only added through a conditional spread, as before.
- The i18n keys are present in en, es and zh-CN with the `{vendor}` placeholder.
- The new tests follow the jest track: `lib/*.test.ts` for the unit project, and `screens/*.test.tsx` for the component project.
- No web-only API use, no `Alert.alert` or `window.confirm`, and no legacy-file edits.
- No `app.json` change in the spec 208 files.

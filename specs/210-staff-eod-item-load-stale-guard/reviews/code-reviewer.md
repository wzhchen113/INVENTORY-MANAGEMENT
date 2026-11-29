## Code review for spec 210

Scope: `src/screens/staff/screens/EODCount.tsx` (read in the working tree, since I had no shell for `git diff`) and the new `EODCount.itemLoadStale.spec210.test.tsx`. Architecture, security and coverage are left to the other reviewers.

### Critical
None.

### Should-fix
None.

The shape matches spec 209's vendor-list guard and the design:
- **Cancel flag** (`EODCount.tsx:908`, `:921`, `:936`, `:945`, `:947-949`). `let cancelled` is declared after the early branch. `.then` and `.catch` begin with `if (cancelled) return`. `.finally` is `if (!cancelled)`. The cleanup sets the flag. The idiom matches L837-866 exactly.
- **Current-run bodies.** The `.then` and `.catch` bodies are unchanged: same setters, same order, same `notifyBackendError('fetchItemsForVendor', err)` arguments.
- **Vendor-list effect.** It is untouched and still the only writer of `setLoading` (grep confirms).
- **Split loading flag** (`:412-414`, `:903`, `:909`). `itemsLoading` is written only by the item effect. The early branch calls `setItemsLoading(false)`, which is the R5 / D3 handling. The declaration comment at `:407-411` warns future writers off `setLoading` from the item path.
- **Render gates.** The four render gates (`:1674`, `:1704`, `:1733`, `:1800`) all read `listLoading`.
- **Project policy.** There are no inline colors, no direct Supabase calls, no new platform APIs and no `any`. The test file follows the jest track and copies the 209 harness as the spec asked.

### Nits
- `EODCount.tsx:906` and `:834` — the new comment says "Spec 210 (R1)" and the 209 one says "Spec 209 (R6)". That is consistent with the file's style, so no change. One small improvement: the `:906` comment could say why the flag is per run and not per scope (a round trip A → B → A must drop the older A run, which AC-9 pins). The current text says only what the flag does.
- `EODCount.itemLoadStale.spec210.test.tsx:197-199` — `held()` is a one-line alias for `deferred<QueryResult>()`. It reads well at call sites. The `deferred` helper at `:188` is then only used through `held`, so you could fold the two into one.
- `EODCount.itemLoadStale.spec210.test.tsx:19-21` — the header says "AC-3, AC-6, AC-7 and AC-8 hold CURRENT reads". AC-8 holds an item read that is superseded when the schedule resolves empty. Its point is R5, not a current read. Consider rewording.
- `EODCount.itemLoadStale.spec210.test.tsx:662` and `:668` — the AC-11 test asserts `t('eod.list.empty')` twice (via `findByText` and then `getByText`). Drop one.
- `EODCount.itemLoadStale.spec210.test.tsx:686-693` — the AC-12 (b) test does not assert that the loading pane is absent, unlike (a). Add `queryByTestId('eod-loading-pane')` to match.
- `EODCount.itemLoadStale.spec210.test.tsx:267-272` — `resolveHeld` is used by most racing tests, but AC-3, AC-6, AC-6r and AC-7 inline the `act(... resolve ...)` form. AC-3 and AC-6 do this to avoid the trailing `flush()`, which is reasonable. A short comment on `resolveHeld`, saying it includes a flush, would make the choice explicit.
- (out-of-scope) The `:1674`, `:1704` and `:1733` gates repeat `!listLoading && items.length > 0`. A named `const showListChrome` would be tidier, but it is a refactor beyond this spec.

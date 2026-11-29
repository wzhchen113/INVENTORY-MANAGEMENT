## Code review for spec 209

Scope read: spec design §1-§4, the `EODCount.tsx` guard sites (`scopeRef` L456-469, vendor-list effect L825-860, `onSubmit` predicates L1044-1062 and the landings through L1370), and the first 420 lines of the new test file (harness plus AC-1 to AC-3). I did not read the rest of the AC bodies line by line.

### Critical
None. The guards match the design landing by landing. The keying is correct:
- chip set is a value comparison on (store, date);
- per-vendor state adds the vendor and 208's token, so an A to B to A round trip drops;
- forbidden is store-scoped.

With no switch, all three predicates are true at every landing. The setters, their order and the Toast payloads are unchanged, so the normal flow is unchanged. The R6 cancel flag is hoisted above `setLoading(true)`. The current-run path is byte-identical. No CLAUDE.md hard-policy hit: there is no direct Supabase call, no inline color, no `Alert` or `window` use, and the change stays inside the staff carve-out.

### Should-fix
None blocking.

### Nits
- `src/screens/staff/screens/EODCount.tsx:1054-1056` — `startStoreId`, `startCountIso` and `startVendorId` just alias `activeStore.id`, `countIso` and `selectedVendorId`. These are already immutable per-render closure captures. The same function keeps using the originals (`loadBorrowSources(activeStore.id, countIso)` at L1280, `.add(selectedVendorId)` at L1258), so the predicates and the landings read differently for the same value. Either drop the aliases and compare against the originals, or keep them and add a one-line comment that they are deliberately frozen copies. The design asked for the aliases, so this is only about clarity.
- `src/screens/staff/screens/EODCount.tsx:1057-1063` — the predicates are declared before the `if (items.length === 0) return;` early exit and the completeness gate. They are allocated and unused on those returns. Moving them down next to the first landing, or at least to just before the `try`, would keep them near their uses. Low value, and the cost is trivial.
- `src/screens/staff/screens/EODCount.tsx:1287-1290` — the "Spec 209 (L8)" comment now sits between the reconcile and the original "Re-check the yesterday-incomplete nudge" comment, so two comments stack on one line of code. Merge them into one ("unguarded on purpose: it only re-runs the yesterday-incomplete read for the current store, which has its own cancel flag").
- `src/screens/staff/screens/EODCount.tsx:1059-1062` — `vendorCurrent` repeats the vendor-id value check and the token check. Both are needed (the value check closes the pre-render window and the token catches the round trip), but the comment says only the round trip. A half-sentence on why both are there would save the next reader a re-derivation. The "L1/L9/L10"-style tags in the comments are useful for cross-reference to the spec, but they won't mean anything once the spec is archived. Keep the "why" phrasing as written and treat the tags as optional.
- `src/screens/staff/screens/EODCount.tsx:462` — the inline ref type could be a small named type or reuse the exact shape used by `postSubmitPrompt`. Only worth doing if a second consumer appears.
- `src/screens/staff/screens/EODCount.staleLandings.spec209.test.tsx:24-280` — about 250 lines of harness (mocks, `deferred`, `enterCount`, `settle`, `chipSelected`, `statusLabel`, plus the spec 200 `units` and `source` helpers) are copy-pasted from the spec 208 and spec 200 suites. This follows the design's "each suite has its own harness" decision, so I'm not asking for a change here. The file header does name its source. A follow-up could move the shared pieces (`deferred`, `flush`, `settle`, `statusLabel`, `chipSelected`) into a `testUtils` module. That would be a cross-suite refactor and is out of scope for 209.
- `src/screens/staff/screens/EODCount.staleLandings.spec209.test.tsx:54` — the `user_count_orders` builder's `then` ignores `reject`, while the main builder forwards it. That is harmless today but diverges from the other branch, so a one-line comment would help.
- (out-of-scope) `src/screens/staff/screens/EODCount.tsx:1211-1215` — the "countIso memo … is mount-time" comment is a pre-existing line that sits next to the new predicates and now reads slightly stale, because `countIso` is a `useMemo` on `countDate`. Not touched by 209.

## Security audit for spec 208

Scope: the uncommitted diff to `src/screens/staff/screens/EODCount.tsx` and the three staff i18n catalogs, plus the new files `src/screens/staff/screens/eod/StaffNextVendorSheet.tsx`, `src/screens/staff/lib/nextVendor.ts` and their tests. Unrelated working-tree changes (`.claude/agents/*`, `CLAUDE.md`, `app.json`, spec 181) were ignored as instructed.

### Critical (BLOCKS merge)
- None.

### High (must fix before deploy)
- None.

### Medium
- None.

### Low
- `src/screens/staff/screens/EODCount.tsx:817-826` (pre-existing, not introduced by this spec). The vendor-load effect has no cancel guard on `fetchVendorsForToday`, though the `fetchSubmittedVendorIds` read beside it does (L832-837). After a fast store switch A → B, a late store-A response can overwrite `vendors` / `selectedVendorId` while `activeStore` is B. The new prompt checks `postSubmitPrompt.storeId` against `activeStore.id` (L461), so it cannot carry a prompt across a store change. It could still name a store-A vendor if the chip strip itself is already showing store A's stale list. That is the same wrong-store state the chips and the submit already have today, and the prompt adds no new exposure. It is also not a tenant leak: the vendor names come from a read the caller's own session made under RLS for a store they can see, and `vendors` is brand-scoped. This is an integrity issue to fold into the follow-up the spec already recommends (§3, "Known pre-existing hazard"), by adding a `cancelled` flag to the `.then` at L818. No action is needed for spec 208.
- `src/screens/staff/screens/EODCount.tsx:1233-1234` (pre-existing). The reconcile union in `enterLockedAfterWrite` can merge the old scope's submitted ids into the new scope's set if the store or date changes during the await. For spec 208 this can only make the prompt stay silent when it should show. It can never offer a vendor from another scope, and the token at L1247 suppresses the prompt in that window anyway. It is covered by the same follow-up and is not a security issue.

### Verified (no finding)
- **Vendor-name interpolation is safe.** The name reaches the UI only through `t('eod.nextVendor.body', { vendor: vendorName })` (`StaffNextVendorSheet.tsx:121`), rendered as a React Native `<Text>` child. There is no HTML sink: no `dangerouslySetInnerHTML` or `innerHTML` anywhere under `src/screens/staff/`, and react-native-web renders `Text` children as text nodes. `translate()` (`src/screens/staff/i18n/index.ts:134-136`) does a single-pass regex replace with a function replacer. So a vendor name containing `$&` / `$1` is inserted literally, and a name containing `{count}` or `{vendor}` is not re-expanded, because replacement output is never rescanned. The four new keys in `en.json`, `es.json` and `zh-CN.json` are static copy with only the `{vendor}` placeholder. The outcome line reuses the existing `eod.toast.*` keys, with `skippedCount` interpolated as a number.
- **No new data reads or writes, and no RLS change.** The diff adds no `supabase.from` / `.rpc` / `functions.invoke` / `fetch` call (checked with a grep of the added lines). `nextVendor.ts` is pure and imports only the dependency-free `advanceUncounted` (`src/lib/eodKeypad.ts:107-119`). `StaffNextVendorSheet.tsx` is presentational and has no data access. The prompt is derived entirely from state the screen already loaded (`vendors`, `submittedVendorIds`). There are no migrations, policies, edge functions, `config.toml` entries or realtime changes. The write path (`useEodSubmit` and the `enterLockedAfterWrite` reads) is unchanged, so server-side enforcement (`auth_can_see_store`, the EOD RPCs) is unaffected.
- **"Continue" is not a new authorization path.** `onNextVendorContinue` (`EODCount.tsx:468-472`) only calls `setSelectedVendorId(target.id)`, the same client-side state change as a chip tap. `target` is always an element of the already-loaded `vendors` array: `nextUncountedVendor` returns the caller's own object (`nextVendor.ts:31-33`). No role check or `useRole()` value is used as a boundary.
- **The stale guard cannot show one store's vendor in another store's context.** There are two layers.
  1. Token: `promptToken` is captured before any await (L1027) and compared in `openNextVendorPrompt` (L1247). The effect at L451-455 bumps it on any change to `activeStoreId`, `countIso` or `selectedVendorId`, keyed on the id rather than the object, and clears any open prompt.
  2. Render-time scope check: the `nextVendor` memo returns `null` unless `postSubmitPrompt.storeId === activeStore.id` and `postSubmitPrompt.countIso === countIso` (L459-464). This covers the one render between a store or date change and the effect commit.

  The recorded `storeId`, `countIso` and `submittedVendorId` come from the same `onSubmit` closure the token protects, so they match the scope the submit ran in. The target is not stored. It is recomputed from current `vendors`, which the effect resets together with the prompt on any scope change. The only residual path is the pre-existing stale vendor-list landing noted under Low.
- **No secrets or PII in logs.** The new code adds no `console.*` or `notifyBackendError` calls. The new test files contain no keys or tokens (checked with a grep for JWT, `service_role` and env-var patterns).

### Dependencies
No `package.json` / `package-lock.json` changes, so `npm audit` was skipped.

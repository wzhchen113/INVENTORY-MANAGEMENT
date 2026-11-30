## Security audit for spec 212 (Phase 1 only)

Scope: P1 as listed in `## Files changed` of `specs/212-weekly-count-summary.md`.
That is `supabase/migrations/20261201120000_weekly_count_summary.sql`, the three
new pgTAP suites, `src/lib/db.ts` (Spec 212 block), the `weeklySummary` slice in
`src/store/useStore.ts`, `src/types/index.ts`, the `weeklySummary/` components,
and the `InventoryCountSection.tsx` / `PhoneWeeklyCount.tsx` wiring. P2 and P3
are not built and were not reviewed.

### Critical (BLOCKS merge)
- None.

### High (must fix before deploy)
- None.

### Medium
- None.

### Low
- `src/store/useStore.ts:1733` (`logout`) and `src/store/useStore.ts:1778` (`handleSessionLost`) reset `weeklySummary` through `SIGNED_OUT_DATA_RESET` but do not bump `weeklySummaryGen`.
  - **What can happen.** A `loadWeeklySummary` still in flight at sign-out passes `isStale()` when it lands, at `src/store/useStore.ts:3938` / `:3990` / `:4016`. It then writes the previous identity's base, low-stock and suggestions back into the slice after the reset.
  - **Impact is limited.**
    - The data is in memory only.
    - `WeeklyCountSummary.tsx:108-114` renders the slice only when `ws.storeId` matches the current store.
    - The next user's current store is always one they can see.
    - So a second admin of the same brand would see data they are allowed to see anyway. Nothing renders for a user from another brand.
  - **Same gap elsewhere.** `reorderRequestGen` has the same posture today (pre-existing). The new slice is commented as "a signed-out store must not keep the previous user's counts" (`useStore.ts:1432-1434`), and that intent is only half met.
  - **Fix.** Add `weeklySummaryGen += 1` next to both `SIGNED_OUT_DATA_RESET` spreads, or call `get().clearWeeklySummary()` there. Add a stale-after-sign-out case to `useStore.weeklySummary.spec212.test.ts`.
- `supabase/migrations/20261201120000_weekly_count_summary.sql:62-125`: `weekly_count_chain(uuid, int)` can be called directly through PostgREST by any `authenticated` caller, including customer-PWA users. It has no `auth_can_see_store` pre-flight.
  - **Safe today.** I traced it through:
    - It is `security invoker`.
    - Both the `this_count` read and the self-join on `public.inventory_counts` are clipped by `store_member_read_inventory_counts` (`20261123120000_rls_visibility_once_per_query.sql:401-402`, which has the super_admin arm).
    - A foreign or invisible `p_count_id` returns zero rows. pgTAP (20) in `weekly_count_chain.test.sql` proves this for a non-member JWT.
    - It returns only count ids, `counted_at` and local dates. It returns no item ids, names or quantities.
    - `p_max_depth` is clamped to `>= 0`. It has no upper bound, but it can only enumerate counts the caller can already SELECT.
  - **Forward hazard for P2.** Spec D-1 (spec lines 735-739) says the P2 SECURITY DEFINER override RPC will call this helper "as the owner, after the RPC's own gates". Inside a DEFINER body, RLS no longer clips the chain. The P2 RPC must therefore run `auth_is_privileged()`, `auth_can_see_store(p_store_id)` AND "count belongs to p_store_id and is an eligible weekly count" BEFORE it calls `weekly_count_chain`. Otherwise it would walk another store's chain.
  - **Action.** Flag this to the P2 builder and to the security audit for P2. No P1 change is needed.

### Verified (no finding)
- **Invoker / definer.** All three functions are `stable security invoker` (`:71-74`, `:155-158`, `:410-413`). No DEFINER function was added, so every read runs under the caller's JWT and RLS. No writes happen anywhere (AC-A4). pgTAP (24) and (18) assert `current_stock` is unchanged.
- **search_path.** Each function sets `set search_path = public`, and every relation is schema-qualified as `public.`. Because the functions are INVOKER, a search_path hijack would gain nothing anyway.
- **ACL.** Each function has `revoke all … from public, anon` + `grant execute … to authenticated` (`:124-125`, `:350-351`, `:700-701`). This is needed because spec 097's default privileges would otherwise grant anon. All three suites assert anon lacks EXECUTE and authenticated holds it, via `has_function_privilege`.
- **Pre-flight gate.**
  - `auth_can_see_store(p_store_id)` is the first statement of both report RPCs and raises 42501 (`:171-174`, `:423-426`).
  - The 22023 path then requires `c.store_id = p_store_id AND kind='weekly' AND status='submitted'` (`:227-237`, `:429-439`).
  - A caller who passes their own store plus a foreign count id gets the same 22023, whether or not the foreign count exists, so there is no existence oracle.
  - Error text echoes only the UUIDs the caller supplied. It has no SQL fragments or row data.
  - pgTAP (3)/(4)/(5) in both report suites cover non-member → 42501, another store's count → 22023, and a spot count → 22023.
- **Cross-store leakage in `report_weekly_count_summary`.**
  - The chain is built from a count already proven to belong to `p_store_id`, and it stays within that count's store (`:96`).
  - `names` is restricted to `ii.store_id = p_store_id` (`:283-288`). An entry whose `item_id` pointed at another store's item (already blocked by `20261025000000_cross_store_item_rejection.sql`) would get a NULL name, not a foreign one.
  - The picker list is filtered to `p_store_id` and capped at 104.
- **Cross-store / cross-brand leakage in `report_weekly_count_lowstock`.**
  - `item_on_hand` reads only the verified `p_count_id`, inner-joined to `inventory_items` of `p_store_id` (`:493-514`).
  - `order_schedule`, `pos_imports` and `inventory_items` are each filtered on `p_store_id`.
  - Vendors are scoped through `item_vendors` → this store's items (`:579-585`, `:612-633`).
  - All of these reads are also RLS-clipped: `vendors` via `brand_member_read_vendors`, `item_vendors` via its EXISTS-on-`inventory_items` policy, and `recipe_ingredients` / `prep_recipe_ingredients` via their brand policies.
  - The new D4 fields (`next_vendor_id`, `next_vendor_name`, `schedule_known`, `par_level`) come from rows the caller can already SELECT directly. Nothing is elevated.
- **super_admin.** `auth_can_see_store` arm (i) admits super_admin for any store (`20260517040000_auth_can_see_store_brand_scope.sql:91`). Every read policy involved carries the `(select auth_is_super_admin()) or` arm. No super-admin silent-denial. There is no explicit super_admin pgTAP arm; that is test-engineer's call, not a security gap.
- **Caller role.** P1 RPCs are not privileged-gated, so a store-member staff user can call them. That matches the spec's design (spec line 577) and the existing `report_weekly_lowstock`. Such a user can already read `inventory_counts`, `inventory_count_entries`, `inventory_items` and vendors for that store under RLS, so nothing new is exposed. Customer-PWA users have no `user_stores` row and are not admins, so they are refused at 42501.
- **`report_weekly_lowstock` is unchanged.** It is defined only in `20260630000300_report_weekly_lowstock.sql`, and git shows no diff to that file or to any tracked migration. The new migration is the only `supabase/` change, and it creates a separately named function (no overload of the `(uuid, jsonb)` signature). The parity arm in `report_weekly_count_lowstock.test.sql` guards drift.
- **Client.**
  - `fetchWeeklyCountSummary` / `fetchWeeklyCountLowStock` (`src/lib/db.ts`, Spec 212 block) go through `supabase.rpc`, with `useInflight.track` + `abortSignal`, and throw on error.
  - The mappers copy only the envelope fields.
  - No new `console.*` in the new components. The one new `console.warn` (`useStore.ts:4021`) logs `e.message` only.
  - `notifyBackendError` payloads carry PostgREST messages that contain only caller-supplied UUIDs.
  - `useRole()` is not used as a boundary.
  - There are no raw-HTML, `Linking` or `fetch` sinks.
  - Cross-store stale rendering during a live session is guarded three ways:
    - the module-level `weeklySummaryGen`;
    - the `storeId` / `countId` tags checked at `WeeklyCountSummary.tsx:108-114`;
    - `summarySel` keyed by store in `InventoryCountSection.tsx`, so a store switch falls back to "latest".
- **Realtime / publication.** No table or publication change in P1.

### Dependencies
No `package.json` / `package-lock.json` changes, so `npm audit` was skipped.

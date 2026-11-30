// src/lib/db.ts
// All database operations — drop-in replacements for the Zustand seed data
//
// ─── Spec 055 discipline note ─────────────────────────────────────────
// Every supabase-touching export in this file routes through
// `useInflight.getState().track(async (signal) => { ... }, { kind, label })`
// so the global loading indicator and 30s hard-abort apply uniformly. Two
// rules when adding a new function:
//
//   1. Always chain `.abortSignal(signal)` on the PostgrestBuilder BEFORE
//      `await`. The abort happens at the builder layer — if the chain is
//      missed, the call still works but is un-cancellable (the 30s timer
//      will leave the fetch running silently). `.abortSignal()` must come
//      BEFORE `.single()` / `.maybeSingle()` — `.single()` returns the
//      terminal PostgrestBuilder which no longer exposes `.abortSignal()`.
//
//   2. Declare `kind: 'read' | 'write'` per call site. The classification
//      drives the abort-timeout toast copy. Rule of thumb:
//        - Only `.select(...)` / read-only RPC  → 'read'
//        - Any `.insert / .update / .delete / .upsert` or mutating RPC
//          (e.g. demote_profile_to_user)        → 'write'
//        - Mixed read-then-write in one body    → 'write' (safer copy)
//
// See [src/lib/inflight.ts] and specs/055-global-loading-indicator.md.
// ──────────────────────────────────────────────────────────────────────
import { supabase } from './supabase';
import { useInflight } from './inflight';
// Spec 040 P3 — `callEdgeFunction` is the project-standard wrapper that
// surfaces edge-function failures as `{ data, error }` (CLAUDE.md "Edge
// function calls go through callEdgeFunction"). Used by translateOnSave
// below. Was file-private to auth.ts before spec 040; the export
// boundary was added in the same change.
import { callEdgeFunction } from './auth';
// Spec 103 — the four stable count-screen keys. Pure module (no supabase / no
// React), shared with the staff-subtree carve-out helper; see ./countOrder.
import type { CountOrderScreen } from './countOrder';
// Spec 104 — `piecesPerCase` (caseQty × subUnitSize, each factor || 1) is the
// single-source divisor for the per-EACH cost basis. The mapItem no-stored-cost
// fallback below divides case_price by it so the fallback matches calcUnitCost
// and the spec-104 migration. Pure util (no supabase), allowed in db.ts.
import { piecesPerCase } from '../utils/perEachCost';
// Spec 149 — the ORDER CHANNEL literal union + its narrowing guard live in the
// pure util (which also owns the R-3 precedence resolver). Pure module (no
// supabase / no React), allowed in db.ts.
import { isOrderChannel, type OrderChannel } from '../utils/orderChannel';
// Spec 165 — the single shared placeholder-email predicate (username-only
// accounts). Pure module, allowed in db.ts.
import { isPlaceholderEmail } from './placeholderEmail';
// Spec 171 — EOD count-mode normalizer (missing/unknown → 'cases_and_units').
// Pure module (no supabase / no React), allowed in db.ts.
import { normalizeEodCountMode } from './eodCountMode';
import {
  InventoryItem, Recipe, WasteEntry, EODSubmission,
  Vendor, AuditEvent, Store, IngredientConversion,
  SidebarLayoutOverride, POSImport, Brand, User,
  InventoryCount, InventoryCountKind, InventoryCountSummary,
  ReorderPayload, ReorderVendor, ReorderItem, OnHandSource,
  CountedReorderItem,
  WeeklyCountRef, WeeklyCountWindow, WeeklyCountSummaryEntry,
  WeeklyCountPreviousOnlyEntry, WeeklyCountSummaryPayload, WeeklyCountLowStockRow,
  LastOrderContext, LastOrderContextVendor, LastOrderContextItem,
  LastOrderConfidence, LastOrderSource,
  MenuCapacityRow, OrderSchedule, OrderSubmission,
  WeeklyCountStatus, WeeklyCountStatusValue,
  ItemLastCounted,
  AdminNotification,
} from '../types';

// ─── STORES ──────────────────────────────────────────────────────────────
export async function fetchStores(): Promise<Store[]> {
  return useInflight.getState().track(async (signal) => {
    const { data, error } = await supabase
      .from('stores')
      .select('*')
      .eq('status', 'active')
      .abortSignal(signal);
    if (error) throw error;
    return (data || []).map((s: any) => ({
      id: s.id,
      brandId: s.brand_id || '',
      name: s.name, address: s.address, status: s.status,
      eodDeadlineTime: s.eod_deadline_time || undefined,
      weeklyCountDueDow: s.weekly_count_due_dow ?? null,
      // Spec 149 — ZIP for the server-side Instacart retailer lookup. `?? null`
      // guards a row read in a mixed window before the migration applied.
      postalCode: s.postal_code ?? null,
    }));
  }, { kind: 'read', label: 'fetchStores' });
}

// Spec 083 — include-inactive read for the admin Stores tab ONLY.
// Identical projection/mapping to fetchStores, MINUS the .eq('status','active').
// Does NOT write the global `stores` cache — the caller (StoresTab) holds the
// result in component-local state. RLS (`store_member_read_stores`) still scopes
// rows to the caller's brand. Do NOT route this through the slice that writes
// `s.stores`; current-store resolution and the staff picker depend on that cache
// staying active-only.
export async function fetchStoresIncludingInactive(): Promise<Store[]> {
  return useInflight.getState().track(async (signal) => {
    const { data, error } = await supabase
      .from('stores')
      .select('*')
      .abortSignal(signal);
    if (error) throw error;
    return (data || []).map((s: any) => ({
      id: s.id,
      brandId: s.brand_id || '',
      name: s.name, address: s.address, status: s.status,
      eodDeadlineTime: s.eod_deadline_time || undefined,
      weeklyCountDueDow: s.weekly_count_due_dow ?? null,
      // Spec 149 — ZIP for the server-side Instacart retailer lookup. `?? null`
      // guards a row read in a mixed window before the migration applied.
      postalCode: s.postal_code ?? null,
    }));
  }, { kind: 'read', label: 'fetchStoresIncludingInactive' });
}

// Spec 083 — partial store-field write (status toggle + name/address/deadline).
// PostgREST UPDATE; the `privileged_update_stores` RLS policy
// (auth_is_privileged() AND auth_can_see_brand(brand_id)) enforces the
// admin/master/super_admin gate, so no RPC is needed. brandId is intentionally
// NOT writable here — a brand transfer would trip auth_can_see_brand WITH CHECK
// and needs its own privileged path. Only maps keys present on `updates` so we
// never clobber existing values with undefined.
export async function updateStore(
  id: string,
  updates: Partial<
    Pick<Store, 'name' | 'address' | 'eodDeadlineTime' | 'status' | 'weeklyCountDueDow' | 'postalCode'>
  >,
): Promise<void> {
  return useInflight.getState().track(async (signal) => {
    const dbUpdates: Record<string, any> = {};
    if (updates.name !== undefined) dbUpdates.name = updates.name;
    if (updates.address !== undefined) dbUpdates.address = updates.address;
    if (updates.eodDeadlineTime !== undefined) dbUpdates.eod_deadline_time = updates.eodDeadlineTime;
    if (updates.status !== undefined) dbUpdates.status = updates.status;
    // Spec 098 — per-store weekly cadence. Pass null through to clear a
    // cadence (sets the store to "weekly count not scheduled"). The
    // privileged_update_stores RLS policy gates this write; no new policy.
    if (updates.weeklyCountDueDow !== undefined) dbUpdates.weekly_count_due_dow = updates.weeklyCountDueDow;
    // Spec 149 — ZIP for the Instacart retailer lookup. Empty string clears
    // (→ null), which puts the store back on the fallback channel (R-4).
    if (updates.postalCode !== undefined) dbUpdates.postal_code = updates.postalCode || null;
    // No mappable fields → skip the round-trip. An empty-body PATCH is a no-op
    // that still costs a request and can behave inconsistently across PostgREST
    // versions; matches the guard in updateRecipe/updatePrepRecipe.
    if (Object.keys(dbUpdates).length === 0) return;
    const { error } = await supabase
      .from('stores')
      .update(dbUpdates)
      .eq('id', id)
      .abortSignal(signal);
    if (error) throw error;
  }, { kind: 'write', label: 'updateStore' });
}

export async function createStore(store: Omit<Store, 'id'>): Promise<string> {
  // brand_id is load-bearing post-Spec-012a — the stores INSERT policy
  // requires auth_can_see_brand(brand_id), and NULL fails that check for
  // any non-super-admin. Caller (addStore in useStore) must resolve
  // brandId via the same chain other actions use:
  //   recipe.brandId || get().brand?.id || get().currentStore.brandId
  return useInflight.getState().track(async (signal) => {
    const { data, error } = await supabase
      .from('stores')
      .insert({
        name: store.name,
        address: store.address,
        status: store.status || 'active',
        brand_id: store.brandId || null,
        // Spec 149 — optional ZIP for the Instacart retailer lookup (OQ-2).
        // Empty / unset stores NULL, which resolves to the fallback channel.
        postal_code: store.postalCode || null,
      })
      .select()
      .abortSignal(signal)
      .single();
    if (error) throw error;
    return data.id;
  }, { kind: 'write', label: 'createStore' });
}

export async function deleteStore(id: string): Promise<void> {
  // Delete related data explicitly first, except audit_log (left to the stores FK cascade)
  return useInflight.getState().track(async (signal) => {
    await supabase.from('inventory_items').delete().eq('store_id', id).abortSignal(signal);
    await supabase.from('recipes').delete().eq('store_id', id).abortSignal(signal);
    await supabase.from('eod_submissions').delete().eq('store_id', id).abortSignal(signal);
    // waste_log rows over a day old are refused here and removed by the stores FK cascade (spec 186)
    await supabase.from('waste_log').delete().eq('store_id', id).abortSignal(signal);
    // audit_log rows ride the stores FK cascade (spec 170 — fresh rows are not API-deletable)
    await supabase.from('user_stores').delete().eq('store_id', id).abortSignal(signal);
    await supabase.from('stores').delete().eq('id', id).abortSignal(signal);
  }, { kind: 'write', label: 'deleteStore' });
}

/**
 * Spec 012b cleanup #1 — extracted from auth.ts so PostgREST traffic stays
 * in db.ts per CLAUDE.md. Returns the set of store ids belonging to a brand,
 * used by fetchAllUsers to clip cross-brand grants out of the per-user store
 * list.
 */
export async function fetchStoreIdsForBrand(brandId: string): Promise<Set<string>> {
  return useInflight.getState().track(async (signal) => {
    const { data } = await supabase
      .from('stores')
      .select('id')
      .eq('brand_id', brandId)
      .abortSignal(signal);
    return new Set((data || []).map((s: any) => s.id));
  }, { kind: 'read', label: 'fetchStoreIdsForBrand' });
}

/**
 * Spec 012b cleanup #1 — extracted from auth.ts. Pulls (email, profile_id,
 * name, brand_id) for invitation rows used to infer email for active
 * profiles.
 *
 * Spec 083 — the brand filter is DELIBERATELY NOT applied. This query exists
 * only for *email inference*: fetchAllUsers (src/lib/auth.ts) indexes the
 * returned rows by profile_id (winning) then name, and that per-user match —
 * not a brand filter — is what scopes each invitation to the correct person.
 * The old `.eq('brand_id', brandId)` was a table-read narrowing (cleanup #16)
 * that HID NULL-brand invitations from inference: Bobby's and Charles's
 * invitations carry brand_id = NULL while their profiles carry a real brand,
 * so any brand-scoped Users view dropped their invitation and rendered
 * "(email not loaded)" (the spec-083 bug). Reading the whole invitations table
 * is acceptable — it is a tiny, low-cardinality table, not a hot path — and
 * makes inference resilient to any future NULL-brand invitation. The brand
 * scope of WHICH users appear is unchanged: fetchAllUsers still filters the
 * profiles query by brand_id.
 *
 * The `brandId?` param is RETAINED for call-site compatibility (one caller —
 * fetchAllUsers at src/lib/auth.ts) but is currently UNUSED.
 */
export async function fetchInvitationsForUserLookup(
  brandId?: string,
): Promise<Array<{ email: string; profile_id: string | null; name: string; brand_id: string | null }>> {
  return useInflight.getState().track(async (signal) => {
    const { data } = await supabase
      .from('invitations')
      .select('email, profile_id, name, brand_id')
      .abortSignal(signal);
    return (data || []) as any[];
  }, { kind: 'read', label: 'fetchInvitationsForUserLookup' });
}

/** Spec 163 — real login emails (auth.users) for the given profile ids, limited
 *  server-side to profiles the caller may see (privileged arm of the spec-043
 *  profiles SELECT policy). Non-privileged callers get an empty map. Throws on
 *  RPC error; callers that must degrade gracefully catch it locally.
 *
 *  Pass ONLY real profiles.id values — a non-uuid element (e.g. the synthetic
 *  `invitation:<id>` ids from fetchBrandAdmins' pending rows) fails the whole
 *  call with 22P02. This is the only `get_profile_emails` call site. */
export async function fetchProfileEmails(userIds: string[]): Promise<Map<string, string>> {
  const ids = Array.from(new Set(userIds.filter(Boolean)));
  if (ids.length === 0) return new Map();
  return useInflight.getState().track(async (signal) => {
    const { data, error } = await supabase
      .rpc('get_profile_emails', { p_user_ids: ids })
      .abortSignal(signal);
    if (error) throw error;
    const out = new Map<string, string>();
    for (const row of (data || []) as Array<{ user_id: string; email: string | null }>) {
      if (row.user_id && row.email) out.set(row.user_id, row.email);
    }
    return out;
  }, { kind: 'read', label: 'fetchProfileEmails' });
}

// ─── INVENTORY ────────────────────────────────────────────────────────────
// Spec 102 (§6a) — embed the item_vendors link set (per-vendor cost + case price
// + the derived is_primary mirror) alongside the existing scalar `vendor` (the
// primary pointer, SD-1) and `catalog` embeds. mapItem hydrates `vendors[]` +
// the derived `vendorIds` from this.
const INVENTORY_SELECT = `*,
        vendor:vendors(name),
        item_vendors:item_vendors(vendor_id, cost_per_unit, case_price, is_primary,
                                  order_code, product_page_url, vendor:vendors(id, name)),
        updater:profiles!last_updated_by(name),
        catalog:catalog_ingredients(id, name, unit, category, case_qty, sub_unit_size, sub_unit_unit, i18n_names, image_path, eod_count_mode)`;

// Spec 184 D-14 — page size of the all-stores read. Matches the repo's
// PostgREST `max_rows` (supabase/config.toml). Paging does not rely on it:
// the loop runs until an empty page, so a lower server cap still reads it all.
const INVENTORY_PAGE_SIZE = 1000;

// Spec 040 P3: return type widened to expose i18nNames on each row. See the
// mapItem comment below for the rationale on the structural intersection.
//
// Spec 184 D-14 — with no `storeId` this reads EVERY visible store, which can
// pass PostgREST's `max_rows` and would then be silently truncated: items would
// vanish from arbitrary stores with no error. So that path pages by keyset until
// a page comes back empty (one extra request per load). Keyset rather than `.range()`, so a row inserted
// mid-read can't shift a page into a duplicate or a miss. Each page goes through
// `track` on its own. `fetchInventory(storeId)` stays one request: a single store
// can't exceed the catalog size.
export async function fetchInventory(
  storeId?: string,
): Promise<Array<InventoryItem & { i18nNames: Record<string, string> }>> {
  // name/unit/category/case_qty/sub_unit_* are hydrated from
  // catalog_ingredients via the JOIN aliased as `catalog`. The category
  // column is gone from inventory_items so we can no longer order by
  // it server-side; UI consumers sort client-side anyway. Spec 040 also
  // selects catalog.i18n_names so mapItem can hydrate per-locale name
  // overrides without a second fetch.
  if (storeId) {
    return useInflight.getState().track(async (signal) => {
      const { data, error } = await supabase
        .from('inventory_items')
        .select(INVENTORY_SELECT)
        .order('id', { ascending: true })
        .eq('store_id', storeId)
        .abortSignal(signal);
      if (error) throw error;
      return (data || []).map(mapItem);
    }, { kind: 'read', label: 'fetchInventory' });
  }

  const rows: any[] = [];
  let afterId: string | null = null;
  for (;;) {
    const cursor: string | null = afterId;
    const page: any[] = await useInflight.getState().track(async (signal) => {
      let query = supabase.from('inventory_items').select(INVENTORY_SELECT);
      if (cursor) query = query.gt('id', cursor);
      const { data, error } = await query
        .order('id', { ascending: true })
        .limit(INVENTORY_PAGE_SIZE)
        .abortSignal(signal);
      if (error) throw error;
      return (data || []) as any[];
    }, { kind: 'read', label: 'fetchInventory' });
    // Stop only on an EMPTY page. A short page is not proof of the end: prod's
    // `max_rows` lives in the dashboard, and a cap below INVENTORY_PAGE_SIZE
    // would make every page look short and truncate the list after page one.
    if (page.length === 0) break;
    rows.push(...page);
    afterId = page[page.length - 1].id;
  }
  return rows.map(mapItem);
}

/**
 * Resolve the brand for a given store id — used by createInventoryItem
 * when the caller didn't pass a brandId explicitly. Internal helper; the
 * caller (createInventoryItem) is already wrapped in `track()` and threads
 * its `signal` down for cancellation continuity.
 */
async function brandIdForStore(storeId: string, signal?: AbortSignal): Promise<string> {
  // `.abortSignal()` lives on the transform builder and must precede
  // `.single()`, because `.single()` returns a terminal PostgrestBuilder
  // that no longer exposes `.abortSignal()`. Same rule for `.maybeSingle()`.
  let q = supabase.from('stores').select('brand_id').eq('id', storeId);
  if (signal) q = q.abortSignal(signal);
  const { data } = await q.single();
  return data?.brand_id || '';
}

/**
 * Create a per-store inventory item, find-or-creating the brand-level
 * catalog_ingredients row in one atomic transaction via the
 * `create_inventory_item_with_catalog` Postgres function.
 *
 * Idempotent on the (store_id, catalog_id) unique — calling twice with
 * the same name+store returns the same row instead of throwing 23505.
 * If the inventory insert fails partway through, the catalog row is
 * not leaked because both writes share the function's transaction.
 *
 * The legacy code path (separate ensureCatalogIngredient + INSERT) was
 * non-atomic and threw on duplicates; this RPC closes both gaps —
 * issue #5 from the PR #3 review.
 */
// Spec 040 P3: signature widened to accept an optional `i18nNames` on the
// Omit<InventoryItem,'id'> input. The intersection on the Omit lets a
// caller pass i18nNames without modifying src/types/index.ts (the frontend
// dev's lane in spec 040). The new field is threaded into the RPC's
// p_i18n_names parameter so the catalog row carries the translations on the
// first save — eliminating the silent-drop failure mode the architect
// flagged at §11.
export async function createInventoryItem(
  // Spec 102 frontend — `Omit<…, 'vendors'>` overrides InventoryItem's
  // `vendors?: ItemVendorLink[]` with the editor's link-PAYLOAD shape
  // (`{vendorId, costPerUnit?, casePrice?}` — no vendorName/isPrimary, which
  // this function derives). Without the Omit the intersection is
  // `ItemVendorLink[] & payload[]` (uninhabitable), so every caller passing a
  // bare payload fails to typecheck — the backend signature compiled only
  // because nothing called it with `vendors` until the frontend wired it.
  item: Omit<InventoryItem, 'id' | 'vendors'> & {
    i18nNames?: Record<string, string>;
    // Spec 102 (§8) — optional multi-vendor link set. When present, these
    // become item_vendors rows after the item lands; the link whose
    // vendorId matches the scalar `vendorId` is marked is_primary (SD-1).
    // When omitted, a single primary link is synthesized from the scalar
    // vendorId (back-compat with the single-vendor form).
    // Spec 114 — optional per-(item,vendor) order code; empty/absent → NULL.
    vendors?: Array<{ vendorId: string; costPerUnit?: number; casePrice?: number; orderCode?: string; productPageUrl?: string }>;
  },
): Promise<InventoryItem & { i18nNames: Record<string, string> }> {
  const vendorId = item.vendorId && item.vendorId.length > 10 ? item.vendorId : null;
  const storeId = item.storeId && item.storeId.length > 10 ? item.storeId : null;
  if (!storeId) throw new Error('Invalid store ID');

  return useInflight.getState().track(async (signal) => {
    const brandId = await brandIdForStore(storeId, signal);
    if (!brandId) throw new Error(`Store ${storeId} has no brand_id — run brand catalog migrations`);

    const { data, error } = await supabase.rpc('create_inventory_item_with_catalog', {
      p_brand_id:           brandId,
      p_store_id:           storeId,
      p_name:               item.name,
      p_unit:               item.unit || '',
      p_category:           item.category || null,
      p_case_qty:           item.caseQty ?? 1,
      p_sub_unit_size:      item.subUnitSize ?? 1,
      p_sub_unit_unit:      item.subUnitUnit || '',
      p_default_cost:       item.costPerUnit ?? 0,
      p_default_case_price: item.casePrice ?? 0,
      p_per_store: {
        vendor_id:           vendorId,
        cost_per_unit:       item.costPerUnit ?? 0,
        case_price:          item.casePrice ?? 0,
        par_level:           item.parLevel ?? 0,
        current_stock:       item.currentStock ?? 0,
        average_daily_usage: item.averageDailyUsage ?? 0,
        safety_stock:        item.safetyStock ?? 0,
        usage_per_portion:   item.usagePerPortion ?? 0,
        expiry_date:         item.expiryDate || null,
      },
      // Spec 040 P3: thread per-locale name overrides into the RPC. The
      // RPC writes catalog_ingredients.i18n_names atomically inside the
      // find-or-create transaction. Omitting this falls through to the
      // function's default `{}`::jsonb (back-compat — the RPC accepts the
      // shorter argument list).
      p_i18n_names: item.i18nNames ?? {},
      // Spec 171 — brand-level EOD count mode for a NEW catalog row. The RPC's
      // find-existing branch deliberately does not overwrite it (same as
      // case_qty / i18n_names). Normalized so only a CHECK-valid literal is sent.
      p_eod_count_mode: normalizeEodCountMode(item.eodCountMode),
    }).abortSignal(signal);
    if (error) throw error;
    // The RPC returns a jsonb shaped exactly like a PostgREST embed
    // response, so mapItem can consume it directly.
    const mapped = mapItem(data);

    // Spec 102 (§8) — write the item_vendors link rows for the new item.
    // The RPC's p_per_store.vendor_id already set the scalar (the primary
    // pointer); here we persist the full link set. When `vendors[]` was
    // omitted, synthesize a single primary link from the scalar vendorId so
    // a single-vendor save (the legacy form) still produces exactly one
    // link carrying the item's cost (AC-A/AC-C back-compat). The link whose
    // vendorId matches the scalar is is_primary=true (SD-1). The composite
    // unique (item_id, vendor_id) + onConflict make the upsert the
    // dup-guard backstop. Mirrors the snake_case wire shape.
    const links = (item.vendors && item.vendors.length > 0)
      ? item.vendors
      : (vendorId
          ? [{ vendorId, costPerUnit: item.costPerUnit ?? 0, casePrice: item.casePrice ?? 0 }]
          : []);
    if (links.length > 0 && data?.id) {
      const linkUpsert = await supabase.from('item_vendors').upsert(
        links.map((l) => ({
          item_id: data.id,
          vendor_id: l.vendorId,
          cost_per_unit: l.costPerUnit ?? 0,
          case_price: l.casePrice ?? 0,
          is_primary: l.vendorId === vendorId,
          // Spec 114 — empty/blank/absent code serializes to SQL NULL, never
          // '' and never the string "undefined" (AC-3 "empty round-trips as
          // NULL"). Matches the null-coalesce idiom for the link's fields.
          order_code: l.orderCode || null,
          // Spec 131 — per-(item,vendor) product page URL; empty/absent → NULL.
          product_page_url: l.productPageUrl || null,
        })),
        { onConflict: 'item_id,vendor_id' },
      ).abortSignal(signal);
      if (linkUpsert.error) throw linkUpsert.error;
    }
    return mapped;
  }, { kind: 'write', label: 'createInventoryItem' });
}

// Spec 040 P3: signature widened to accept `i18nNames` in the partial
// update. When present, it lands on catalog_ingredients.i18n_names alongside
// the other catalog-level fields. Brand-wide change — every store sees the
// new translations on the next render. Optimistic-then-revert in the store
// reverts the slice on error per useStore.ts:23 / notifyBackendError.
export async function updateInventoryItem(
  id: string,
  // Spec 102 frontend — `Omit<…, 'vendors'>` overrides the InventoryItem
  // `vendors?: ItemVendorLink[]` field with the editor's link-PAYLOAD shape;
  // see the createInventoryItem note above for why the plain intersection is
  // uninhabitable.
  updates: Omit<Partial<InventoryItem>, 'vendors'> & {
    i18nNames?: Record<string, string>;
    // Spec 102 (§8) — when present, RECONCILE the item's item_vendors link
    // set: upsert each submitted link, then delete links whose vendorId is
    // not in the submitted set ("removing a vendor removes its link;
    // editing a cost updates only that link" — AC-C). Omitting the key
    // leaves the link set untouched (a form that only touched the primary
    // picker / a non-vendor field). An empty array removes ALL links.
    // Spec 114 — optional per-(item,vendor) order code; empty/absent → NULL.
    vendors?: Array<{ vendorId: string; costPerUnit?: number; casePrice?: number; orderCode?: string; productPageUrl?: string }>;
  },
): Promise<void> {
  if (!id || id.length < 10) return;

  return useInflight.getState().track(async (signal) => {
    // Catalog-level fields (name/unit/category/case_qty/sub_unit_*/i18n_names/eod_count_mode)
    // propagate to ALL stores via catalog_ingredients. Per-store fields (cost,
    // vendor, par, stock) stay on inventory_items.
    const catalogUpdates: any = {};
    if (updates.name !== undefined) catalogUpdates.name = updates.name;
    if (updates.unit !== undefined) catalogUpdates.unit = updates.unit;
    if (updates.category !== undefined) catalogUpdates.category = updates.category;
    if (updates.caseQty !== undefined) catalogUpdates.case_qty = updates.caseQty;
    if (updates.subUnitSize !== undefined) catalogUpdates.sub_unit_size = updates.subUnitSize;
    if (updates.subUnitUnit !== undefined) catalogUpdates.sub_unit_unit = updates.subUnitUnit;
    // Spec 040 P3: per-locale name overrides for the catalog ingredient.
    // Passing `{}` clears all translations; omitting the field leaves the
    // existing JSONB untouched (matching the rest of this function's
    // omit-key-to-skip semantics).
    if (updates.i18nNames !== undefined) catalogUpdates.i18n_names = updates.i18nNames;
    // Spec 171: brand-level EOD count mode; omit-key-to-skip like the rest.
    if (updates.eodCountMode !== undefined) catalogUpdates.eod_count_mode = updates.eodCountMode;
    if (Object.keys(catalogUpdates).length > 0) {
      catalogUpdates.updated_at = new Date().toISOString();
      // Resolve the catalog_id for this row before updating.
      // Spec 173 — every catalog failure throws HERE, before the per-store
      // and item_vendors writes below, so a failed catalog save never
      // half-writes and the store's optimistic patch reverts + toasts.
      // A lookup error (incl. PGRST116 for an RLS-hidden / deleted row from
      // `.single()`) is thrown raw, like every other check in this function.
      const { data: row, error: lookupError } = await supabase
        .from('inventory_items')
        .select('catalog_id')
        .eq('id', id)
        .abortSignal(signal)
        .single();
      if (lookupError) throw lookupError;
      const catalogId = row?.catalog_id;
      if (!catalogId) {
        throw new Error('Catalog change not saved: this ingredient has no catalog link.');
      }
      // `.select('id')` returns the affected rows so a 0-row UPDATE — the
      // shape PostgREST gives an RLS-filtered target (error: null) — is
      // detectable. A no-op edit still matches its row and returns 1.
      const { data: updated, error: updateError } = await supabase
        .from('catalog_ingredients')
        .update(catalogUpdates)
        .eq('id', catalogId)
        .select('id')
        .abortSignal(signal);
      if (updateError) throw updateError;
      if (!updated || updated.length === 0) {
        throw new Error('Catalog change not saved: no permission to edit this catalog ingredient, or it no longer exists.');
      }
    }

    const vendorId = updates.vendorId && updates.vendorId.length > 10 ? updates.vendorId : null;
    const perStore: any = {};
    if (updates.costPerUnit !== undefined) perStore.cost_per_unit = updates.costPerUnit;
    if (updates.currentStock !== undefined) perStore.current_stock = updates.currentStock;
    if (updates.parLevel !== undefined) perStore.par_level = updates.parLevel;
    if (updates.vendorId !== undefined) perStore.vendor_id = vendorId;
    if (updates.usagePerPortion !== undefined) perStore.usage_per_portion = updates.usagePerPortion;
    if (updates.expiryDate !== undefined) perStore.expiry_date = updates.expiryDate || null;
    if (updates.casePrice !== undefined) perStore.case_price = updates.casePrice;
    // Persist the per-store scalar fields when any changed. (Skipping the
    // UPDATE when nothing changed avoids a no-op write — but we must NOT
    // early-return here, because a `vendors[]`-only edit reconciles links
    // below without touching any scalar field.)
    if (Object.keys(perStore).length > 0) {
      const { error } = await supabase
        .from('inventory_items')
        .update(perStore)
        .eq('id', id)
        .abortSignal(signal);
      if (error) throw error;
    }

    // Spec 102 (§8) — reconcile the item_vendors link set when the editor
    // submitted `vendors[]`. Ordering (spec 124): demote the old primary →
    // upsert each present link (cost/case_price edits land on exactly that
    // link; is_primary tracks the scalar vendorId — SD-1, one writer owns
    // both) → delete links whose vendorId is not in the submitted set
    // ("removing a vendor removes its link" — AC-C). The demote-first step
    // keeps a primary SWITCH from transiently holding two is_primary=true rows
    // (the item_vendors_one_primary_per_item partial unique index). An empty
    // `vendors: []` removes ALL links for the item. Omitting the key leaves
    // links untouched (a primary-picker-only or non-vendor edit). The composite
    // unique + onConflict make a re-submit idempotent (the dup-guard backstop).
    if (updates.vendors !== undefined) {
      const ids = updates.vendors.map((v) => v.vendorId);
      // SD-1 primary basis. `is_primary` mirrors the item's scalar vendor_id.
      // When this edit re-points the scalar (updates.vendorId present),
      // `vendorId` above is that new value. When the edit does NOT touch the
      // scalar (a cost-only or vendors-only edit), `vendorId` is null — and
      // marking is_primary = (v.vendorId === null) would set EVERY link
      // is_primary=false, wiping the SD-1 mirror. Fall back to the item's
      // EXISTING inventory_items.vendor_id so a vendors-only edit preserves
      // which link is primary (mirrors the optimistic store's same fallback).
      let primaryVendorId: string | null = vendorId;
      if (updates.vendorId === undefined && updates.vendors.length > 0) {
        const { data: cur } = await supabase
          .from('inventory_items')
          .select('vendor_id')
          .eq('id', id)
          .abortSignal(signal)
          .single();
        primaryVendorId = (cur?.vendor_id as string | null) ?? null;
      }
      if (updates.vendors.length > 0) {
        // Spec 124 — demote the existing primary(s) that aren't the new one BEFORE the
        // upsert, so a primary SWITCH never transiently has two is_primary=true rows
        // (which violates the item_vendors_one_primary_per_item partial unique index).
        // Mirrors apply_item_vendors_to_brand's in-transaction ordering.
        let demote = supabase.from('item_vendors')
          .update({ is_primary: false })
          .eq('item_id', id)
          .eq('is_primary', true);
        if (primaryVendorId) demote = demote.neq('vendor_id', primaryVendorId);
        const demoteRes = await demote.abortSignal(signal);
        if (demoteRes.error) throw demoteRes.error;
        const linkUpsert = await supabase.from('item_vendors').upsert(
          updates.vendors.map((v) => ({
            item_id: id,
            vendor_id: v.vendorId,
            cost_per_unit: v.costPerUnit ?? 0,
            case_price: v.casePrice ?? 0,
            is_primary: v.vendorId === primaryVendorId,
            // Spec 114 — empty/blank/absent code → SQL NULL, never '' and
            // never "undefined" (AC-3). Same null-coalesce as the create path.
            order_code: v.orderCode || null,
            // Spec 131 — per-(item,vendor) product page URL; empty/absent → NULL.
            product_page_url: v.productPageUrl || null,
          })),
          { onConflict: 'item_id,vendor_id' },
        ).abortSignal(signal);
        if (linkUpsert.error) throw linkUpsert.error;
      }
      // Remove de-selected links. With an empty submitted set, the `.in`
      // filter is omitted so ALL links for the item are deleted.
      let del = supabase.from('item_vendors').delete().eq('item_id', id);
      if (ids.length > 0) {
        del = del.not('vendor_id', 'in', `(${ids.join(',')})`);
      }
      const delRes = await del.abortSignal(signal);
      if (delRes.error) throw delRes.error;
    }
  }, { kind: 'write', label: 'updateInventoryItem' });
}

// Spec 119 — brand-wide fan-out of an ingredient's vendor link set. Thin
// wrapper over the apply_item_vendors_to_brand SECURITY DEFINER RPC. Unlike
// updateInventoryItem (which writes ONLY the current store's item), this
// propagates the submitted `vendors[]` set — attached vendors, which is
// primary, and each link's order_code — to the SAME catalog ingredient's
// inventory_items row in EVERY caller-visible store of the current brand.
// The RPC preserves each store's existing per-vendor price and seeds new
// links from the submitted values (AC-6), mirrors is_primary + the legacy
// scalar vendor_id on each store (AC-8), and reports which stores were
// skipped for lacking a row (AC-9). This is invoked ONLY by the explicit
// "Apply vendors to all stores" button — Save stays per-store (AC-2).
export async function applyItemVendorsToBrand(
  catalogId: string,
  vendors: Array<{ vendorId: string; costPerUnit?: number; casePrice?: number; orderCode?: string; productPageUrl?: string }>,
  primaryVendorId: string | null,
): Promise<{ updatedCount: number; skippedCount: number; skippedStoreIds: string[] }> {
  return useInflight.getState().track(async (signal) => {
    const { data, error } = await supabase.rpc('apply_item_vendors_to_brand', {
      p_catalog_id: catalogId,
      // camelCase link payload → the RPC's snake_case JSONB. Same shape the
      // update path builds; order_code + product_page_url empty/absent → null
      // (spec 114 / spec 131). product_page_url MUST be sent here: the RPC now
      // overwrites it on the DO UPDATE branch (parity with order_code), so
      // omitting it would wipe existing links' product_page_url to NULL.
      p_vendors: vendors.map((v) => ({
        vendor_id: v.vendorId,
        cost_per_unit: v.costPerUnit ?? 0,
        case_price: v.casePrice ?? 0,
        order_code: v.orderCode || null,
        product_page_url: v.productPageUrl || null,
      })),
      p_primary_vendor_id: primaryVendorId && primaryVendorId.length > 10 ? primaryVendorId : null,
    // Spec 055 discipline — thread the inflight abort signal so the 30s
    // hard-abort timer can cancel a hung RPC (matches every sibling wrapper).
    }).abortSignal(signal);
    if (error) throw error;
    const row: any = data ?? {};
    return {
      updatedCount: row.updated_count ?? 0,
      skippedCount: row.skipped_count ?? 0,
      skippedStoreIds: row.skipped_store_ids ?? [],
    };
  }, { kind: 'write', label: 'applyItemVendorsToBrand' });
}

// Spec 122 — brand-wide OVERWRITE fan-out of an ingredient's per-store CONFIG
// scalars (par_level, cost_per_unit, case_price). Thin wrapper over the
// apply_item_scalars_to_brand SECURITY DEFINER RPC. Unlike updateInventoryItem
// (which writes ONLY the current store's item — items.tsv stays single-store),
// this OVERWRITES the three scalars on the SAME catalog ingredient's
// inventory_items row in EVERY caller-visible store of the current brand. Fired
// automatically on a catalog.tsv Save. A blank/undefined field maps to `null`
// (skip that field — NULL-means-skip), NOT 0 — so an untyped field never zeroes
// every store. current_stock and count-like fields are NEVER passed here; they
// flow only through updateInventoryItem → current store (AC-5/AC-6).
export async function applyItemScalarsToBrand(
  catalogId: string,
  scalars: { parLevel?: number | null; costPerUnit?: number | null; casePrice?: number | null },
  // Store-scope picker — when given, only these stores' rows are overwritten
  // (still visibility-gated server-side). Omitted → every visible store of the
  // brand (spec 122 behavior; the RPC's p_store_ids defaults to NULL).
  storeIds?: string[],
): Promise<{ updatedCount: number; skippedCount: number; skippedStoreIds: string[] }> {
  return useInflight.getState().track(async (signal) => {
    const { data, error } = await supabase.rpc('apply_item_scalars_to_brand', {
      p_catalog_id: catalogId,
      // `?? null` converts an omitted/blank field into the SQL NULL-means-skip
      // param (leave that column alone on every store).
      p_par_level: scalars.parLevel ?? null,
      p_cost_per_unit: scalars.costPerUnit ?? null,
      p_case_price: scalars.casePrice ?? null,
      ...(storeIds ? { p_store_ids: storeIds } : {}),
    // Spec 055 discipline — thread the inflight abort signal so the 30s
    // hard-abort timer can cancel a hung RPC (matches every sibling wrapper).
    }).abortSignal(signal);
    if (error) throw error;
    const row: any = data ?? {};
    return {
      updatedCount: row.updated_count ?? 0,
      skippedCount: row.skipped_count ?? 0,
      skippedStoreIds: row.skipped_store_ids ?? [],
    };
  }, { kind: 'write', label: 'applyItemScalarsToBrand' });
}

export async function adjustItemStock(id: string, newStock: number, updatedById: string): Promise<void> {
  return useInflight.getState().track(async (signal) => {
    const { error } = await supabase
      .from('inventory_items')
      .update({ current_stock: newStock, last_updated_by: updatedById, updated_at: new Date().toISOString() })
      .eq('id', id)
      .abortSignal(signal);
    if (error) throw error;
  }, { kind: 'write', label: 'adjustItemStock' });
}

// ─── RECIPES ─────────────────────────────────────────────────────────────
/**
 * Recipes are brand-level after the catalog refactor. Fetched once per
 * brand and shown at every store. Ingredient names come from
 * catalog_ingredients (brand-shared).
 */
// Spec 040 P3: return type widened to surface i18nNames on each recipe row.
// The select still uses `*` so the new column comes through automatically.
export async function fetchRecipes(
  brandId: string,
): Promise<Array<Recipe & { i18nNames: Record<string, string> }>> {
  return useInflight.getState().track(async (signal) => {
  const { data, error } = await supabase
    .from('recipes')
    .select(`*,
      recipe_ingredients(*, catalog:catalog_ingredients(id, name, unit)),
      recipe_prep_items(*, prep:prep_recipes(name, yield_unit))`)
    .eq('brand_id', brandId)
    .abortSignal(signal);
  if (error) throw error;
  return (data || []).map((r: any) => ({
    id: r.id,
    menuItem: r.menu_item,
    category: r.category,
    sellPrice: r.sell_price,
    brandId: r.brand_id,
    // Mirror brand_id into storeId so legacy callers that compare against
    // a UUID don't see undefined. Cmd code drops the comparison.
    storeId: r.brand_id,
    ingredients: (r.recipe_ingredients || []).map((ing: any) => ({
      // itemId now means "catalog ingredient id" — name kept for compat.
      itemId: ing.catalog_id || '',
      itemName: ing.catalog?.name || '',
      quantity: ing.quantity,
      unit: ing.unit || ing.catalog?.unit || '',
    })),
    prepItems: (r.recipe_prep_items || []).map((p: any) => ({
      prepRecipeId: p.prep_recipe_id,
      prepRecipeName: p.prep?.name || '',
      quantity: p.quantity,
      unit: p.unit || p.prep?.yield_unit || '',
    })),
    // Spec 040 P3: recipes canonical English is in `menu_item`; per-locale
    // overrides live in recipes.i18n_names. The `getLocalizedName` helper
    // resolves `menuItem` first, then `name`, then falls through to ''.
    i18nNames: (r.i18n_names ?? {}) as Record<string, string>,
  }));
  }, { kind: 'read', label: 'fetchRecipes' });
}

// Spec 040 P3: accepts optional `i18nNames` in the create payload. When the
// form's auto-translate fan-out completes before save, the suggestions are
// carried into the recipes.i18n_names JSONB on the first INSERT — no
// separate UPDATE round-trip. Same shape rationale as createInventoryItem.
export async function createRecipe(
  recipe: Omit<Recipe, 'id'> & { i18nNames?: Record<string, string> },
): Promise<Recipe & { i18nNames: Record<string, string> }> {
  const brandId = recipe.brandId || recipe.storeId;
  if (!brandId || brandId.length < 10) throw new Error('Invalid brand ID');
  return useInflight.getState().track(async (signal) => {
    // Upsert by (brand_id, menu_item). P3 dropped the legacy
    // (menu_item, store_id) index AND the store_id column on recipes,
    // so the conflict target is the new recipes_brand_menu_item_unique.
    const { data, error } = await supabase
      .from('recipes')
      .upsert(
        {
          brand_id: brandId,
          menu_item: recipe.menuItem,
          category: recipe.category,
          sell_price: recipe.sellPrice,
          // Spec 040 P3: persist per-locale overrides on the recipe row.
          // The upsert merges this when (brand_id, menu_item) collides;
          // PostgREST default merge replaces the JSONB field with the new
          // value. Callers that don't pass i18nNames send `{}` so the
          // column lands at its default and isn't accidentally cleared.
          i18n_names: recipe.i18nNames ?? {},
        },
        { onConflict: 'brand_id,menu_item' }
      )
      .select()
      .abortSignal(signal)
      .single();
    if (error) throw error;

    // Replace ingredients — recipe_ingredients carries catalog_id only
    // (the legacy item_id column was dropped in Phase 3).
    await supabase.from('recipe_ingredients').delete().eq('recipe_id', data.id).abortSignal(signal);
    if (recipe.ingredients.length > 0) {
      await supabase.from('recipe_ingredients').insert(
        recipe.ingredients.map((ing) => ({
          recipe_id: data.id,
          catalog_id: ing.itemId,
          quantity: ing.quantity,
          unit: ing.unit,
        }))
      ).abortSignal(signal);
    }
    // Replace prep items
    await supabase.from('recipe_prep_items').delete().eq('recipe_id', data.id).abortSignal(signal);
    if (recipe.prepItems && recipe.prepItems.length > 0) {
      await supabase.from('recipe_prep_items').insert(
        recipe.prepItems.map((p) => ({
          recipe_id: data.id, prep_recipe_id: p.prepRecipeId, quantity: p.quantity, unit: p.unit,
        }))
      ).abortSignal(signal);
    }
    // Spec 040 P3: surface i18nNames on the returned row so the optimistic-
    // then-revert callsite can swap the temp row for the saved one without
    // losing the translations the user just typed. Falls back to `{}` when
    // the caller passed none and the upsert wrote the column default.
    return {
      ...recipe,
      id: data.id,
      brandId,
      storeId: brandId,
      i18nNames: (data.i18n_names ?? recipe.i18nNames ?? {}) as Record<string, string>,
    };
  }, { kind: 'write', label: 'createRecipe' });
}

// ─── WASTE LOG ───────────────────────────────────────────────────────────
export async function fetchWasteLog(storeId: string): Promise<WasteEntry[]> {
  // Item name/unit come from catalog_ingredients now (inventory_items
  // only has the catalog_id link). Two-hop JOIN: waste_log.item_id →
  // inventory_items → catalog_ingredients.
  return useInflight.getState().track(async (signal) => {
  const { data, error } = await supabase
    .from('waste_log')
    .select(`*,
      logger:profiles!logged_by(name),
      item:inventory_items(catalog:catalog_ingredients(name, unit))`)
    .eq('store_id', storeId)
    .order('logged_at', { ascending: false })
    .abortSignal(signal);
  if (error) throw error;
  return (data || []).map((w: any) => ({
    id: w.id,
    itemId: w.item_id,
    itemName: w.item?.catalog?.name || '',
    quantity: w.quantity,
    unit: w.item?.catalog?.unit || w.unit || '',
    costPerUnit: w.cost_per_unit,
    reason: w.reason,
    loggedBy: w.logger?.name || '',
    loggedByUserId: w.logged_by,
    timestamp: new Date(w.logged_at).toLocaleString(),
    notes: w.notes || '',
    storeId: w.store_id,
  }));
  }, { kind: 'read', label: 'fetchWasteLog' });
}

/**
 * Spec 159 — cross-store waste fan-out for the Dashboard scope picker.
 * Sibling of fetchEodSubmissionsForStores / fetchPosImportsForStores /
 * fetchOrderScheduleForStores / fetchOrderSubmissionsForStores.
 *
 * AGGREGATE-ONLY SHAPE. Returns WasteEntry[] so it merges with the
 * `wasteLog` slice, but the joins the single-store fetchWasteLog makes
 * (profiles + inventory_items→catalog_ingredients) are DELIBERATELY
 * omitted: the only consumer sums quantity × costPerUnit. `itemName`
 * and `loggedBy` are '' — same "backfilled by caller if needed"
 * convention as fetchEodSubmissionsForStores' `storeName: ''`. Do not
 * render these rows in a list without hydrating them first.
 *
 * ASYMMETRY WITH fetchWasteLog (spec 159 Risk R-A), deliberate:
 * `timestamp` here carries the RAW ISO `logged_at`. fetchWasteLog above
 * stores `new Date(logged_at).toLocaleString()`, which uses the RUNTIME
 * locale — under a non-en-US system locale that string reparses to
 * `Invalid Date`, so a `Date.parse(...) >= cutoff` filter silently drops
 * the row. That is a PRE-EXISTING bug with its own follow-up (it also
 * touches WasteLogSection's renderer); this helper is simply not allowed
 * to inherit it, because every non-focal store's waste flows through
 * here. Consumers must guard with `Number.isFinite(Date.parse(...))` for
 * as long as the two halves disagree.
 *
 * Single-trip IN(...) select; RLS (auth_can_see_store on waste_log —
 * per_store_rls_hardening.sql:137-139) silently drops rows the caller
 * can't see, so we don't pre-filter storeIds — same posture as the four
 * siblings. Degrade, don't throw: `[]` on empty input or PostgREST error
 * (a warn, not a toast — none of the cross-store reads toast, and this
 * fires on every Dashboard mount).
 *
 * `sinceISO` is a full ISO-8601 instant, NOT the siblings' date-only
 * `sinceDate`, because `waste_log.logged_at` is timestamptz while
 * `eod_submissions.date` / `pos_imports.import_date` are date. The param
 * name carries that difference to every call site.
 *
 * Spec 104 R1: `cost_per_unit` is the FROZEN per-COUNTED-unit snapshot.
 * It passes through UNBRIDGED — no `× subUnitSize` here or downstream.
 */
export async function fetchWasteLogForStores(
  storeIds: string[],
  sinceISO: string,
): Promise<WasteEntry[]> {
  if (storeIds.length === 0) return [];
  return useInflight.getState().track(async (signal) => {
    const { data, error } = await supabase
      .from('waste_log')
      // Spec 159 fix-pass item 5 (security-auditor Low #2) — `notes` and
      // `logged_by` are dropped: the only consumer sums
      // `quantity × costPerUnit`, so pulling free-text notes and an actor
      // uuid across every visible store's rows was unused bytes, not a
      // rendered field. Sparse-filled below the same way `itemName` /
      // `loggedBy` already are.
      .select('id, store_id, item_id, quantity, unit, cost_per_unit, reason, logged_at')
      .in('store_id', storeIds)
      .gte('logged_at', sinceISO)
      .order('logged_at', { ascending: false })
      .abortSignal(signal);
    if (error) {
      console.warn('[Supabase] fetchWasteLogForStores:', error.message);
      return [];
    }
    return (data || []).map((w: any) => ({
      id: w.id,
      itemId: w.item_id,
      itemName: '',            // sparse — no catalog join, see docblock
      quantity: w.quantity,
      unit: w.unit || '',
      costPerUnit: w.cost_per_unit,
      reason: w.reason,
      loggedBy: '',            // sparse — no profiles join, see docblock
      loggedByUserId: '',      // sparse — not selected, see docblock
      timestamp: w.logged_at,  // RAW ISO — see the R-A asymmetry note
      notes: '',                // sparse — not selected, see docblock
      storeId: w.store_id,
    }));
  }, { kind: 'read', label: 'fetchWasteLogForStores' });
}

export async function logWasteEntry(entry: Omit<WasteEntry, 'id'>): Promise<void> {
  return useInflight.getState().track(async (signal) => {
    // Spec 104 (R1 option a) — WRITE-SIDE waste snapshot bridge. After the
    // per-each basis flip, `entry.costPerUnit` (mapped from the live
    // inventory_items.cost_per_unit) is per-EACH. `waste_log.cost_per_unit`
    // must stay per-COUNTED-unit so the read side (DashboardSection.wasteWeek /
    // WasteLogSection totals) stays UNBRIDGED and historical + new waste
    // dollars both reconcile. Re-bridge per (★): cost_old = perEach ×
    // sub_unit_size. We read sub_unit_size from the item's catalog row here (a
    // single indexed read on a rare write) rather than trusting the caller, so
    // the snapshot is correct regardless of the caller's shape. The mirror
    // server-side fix lives in the staff staff_log_waste RPC (spec-104
    // migration). cost_old is an exact 2-dp value → fits numeric(10,2)
    // losslessly (no waste-column widening).
    const { data: itemRow, error: lookupError } = await supabase
      .from('inventory_items')
      .select('catalog:catalog_ingredients(sub_unit_size)')
      .eq('id', entry.itemId)
      .abortSignal(signal)
      .maybeSingle();
    if (lookupError) throw lookupError;
    const cat = (itemRow as any)?.catalog;
    const subUnitSize = parseFloat(cat?.sub_unit_size) || 1;
    const { error } = await supabase.from('waste_log').insert({
      store_id: entry.storeId,
      item_id: entry.itemId,
      quantity: entry.quantity,
      unit: entry.unit,
      cost_per_unit: entry.costPerUnit * subUnitSize,
      reason: entry.reason,
      logged_by: entry.loggedByUserId,
      notes: entry.notes,
    }).abortSignal(signal);
    if (error) throw error;
  }, { kind: 'write', label: 'logWasteEntry' });
}

// ─── EOD SUBMISSIONS ─────────────────────────────────────────────────────
// One row per (store_id, date, vendor_id). Spec 189: every admin EOD write
// (SUBMIT, UPDATE COUNT and SAVE DRAFT, desktop and phone) is ONE call to the
// SECURITY DEFINER RPC `admin_submit_eod`. It upserts the parent (the id is
// kept on EDIT), applies the entries and writes the on-hand in one
// transaction, so it all lands or none of it does.
//
// Contract: `submission.entries` holds only the CHANGED rows, and
// `removedItemIds` names the rows the manager cleared. A row the call doesn't
// name stays exactly as it is on the server, so stale client state can never
// delete a count. The RPC refuses an empty call and any call that would leave
// the submission with no entries (22023).
//
// There is no direct eod_entries / inventory_items access here any more. The
// old delete-then-insert was silently denied by RLS (eod_entries has no DELETE
// policy: 0 rows, HTTP 204), so re-submits stacked duplicate entries.
//
// The RPC is gated on auth_is_privileged() AND auth_can_see_store(). It forces
// submitted_by = auth.uid() (so the client's id isn't sent) and stamps
// submitted_at = now() and last_updated_by = auth.uid(). Entries go out sorted
// by item id so admin and staff writers lock shared inventory_items rows in
// the same order.
//
// Errors are console.warn'd before being rethrown, so the caller's existing
// failure path runs and developers can see the real reason (RLS, a 22023
// refusal, 23505, network) in the browser console.
export async function submitEODCount(
  submission: Omit<EODSubmission, 'id'>,
  removedItemIds: readonly string[] = [],
): Promise<{ submissionId: string; entryCount: number }> {
  return useInflight.getState().track(async (signal) => {
    // Spec 172: `no_need` rides on EVERY element (never omitted for false),
    // and a NO NEED element forces all three numerics to null (defense in
    // depth for eod_entries_no_need_no_quantity_check). `unit` isn't sent;
    // the admin path ignores it.
    const entries = [...submission.entries]
      .sort((a, b) => (a.itemId < b.itemId ? -1 : a.itemId > b.itemId ? 1 : 0))
      .map((e) => ({
        ingredient_id: e.itemId,
        actual_remaining:       e.noNeed ? null : e.actualRemaining,
        actual_remaining_cases: e.noNeed ? null : (e.actualRemainingCases ?? null),
        actual_remaining_each:  e.noNeed ? null : (e.actualRemainingEach ?? null),
        no_need:                e.noNeed === true,
        notes: e.notes || '',
      }));

    const { data, error } = await supabase
      .rpc('admin_submit_eod', {
        p_store_id: submission.storeId,
        p_date: new Date(submission.date).toISOString().split('T')[0],
        p_vendor_id: submission.vendorId,
        p_status: submission.status || 'submitted',
        p_entries: entries,
        p_removed_item_ids: [...removedItemIds],
      })
      .abortSignal(signal);
    if (error) {
      console.warn('[Supabase] submitEODCount admin_submit_eod:', error.message, error);
      throw error;
    }

    const row = data as { submission_id: string; entry_count: number };
    return { submissionId: row.submission_id, entryCount: row.entry_count };
  }, { kind: 'write', label: 'submitEODCount' });
}

// Fetch the last N days of EOD submissions for a store and map them to the
// client EODSubmission shape so they can populate useStore.eodSubmissions on
// login / store switch / refresh. This is the rehydration path that makes the
// vendor/category checkmarks + myTodaySubmission survive reload.
/**
 * Pulls today's EOD submissions across multiple stores in a single query.
 * Used by the Dashboard's EOD overview table so an admin can see every
 * accessible store's tonight status without N round-trips.
 *
 * Returns rows in the same shape as fetchRecentEODSubmissions — same mapping,
 * just filtered to a known list of store IDs and a single date.
 */
export async function fetchTodaysEODForStores(storeIds: string[], dateISO: string): Promise<any[]> {
  if (storeIds.length === 0) return [];
  return useInflight.getState().track(async (signal) => {
  const { data, error } = await supabase
    .from('eod_submissions')
    .select(`
      id, store_id, date, vendor_id, status, submitted_at, submitted_by,
      submitter:profiles!submitted_by(name),
      eod_entries(id, item_id, actual_remaining, actual_remaining_cases, actual_remaining_each, no_need, notes, created_at,
                  item:inventory_items(catalog:catalog_ingredients(name, unit)))
    `)
    .in('store_id', storeIds)
    .eq('date', dateISO)
    .abortSignal(signal);
  if (error) { console.warn('[Supabase] fetchTodaysEODForStores:', error.message); return []; }
  return (data || []).map((row: any) => ({
    id: row.id,
    storeId: row.store_id,
    // Spec 020 — vendor_id is server-side; vendorName hydrates client-side.
    vendorId: row.vendor_id,
    date: row.date,
    status: row.status,
    itemCount: (row.eod_entries || []).length,
    submittedBy: row.submitter?.name || '',
    submittedByUserId: row.submitted_by,
    timestamp: row.submitted_at
      ? new Date(row.submitted_at).toLocaleTimeString('en-US', {
          hour: 'numeric', minute: '2-digit', timeZone: 'America/New_York',
        })
      : '',
    entries: (row.eod_entries || []).map((e: any) => ({
      id: e.id,
      itemId: e.item_id,
      itemName: e.item?.catalog?.name || '',
      // Spec 172 — null ONLY for NO NEED rows; numeric rows unchanged.
      actualRemaining: e.no_need === true ? null : (Number(e.actual_remaining) || 0),
      ...(e.no_need === true ? { noNeed: true } : {}),
      actualRemainingCases: e.actual_remaining_cases != null ? Number(e.actual_remaining_cases) : undefined,
      actualRemainingEach: e.actual_remaining_each != null ? Number(e.actual_remaining_each) : undefined,
      unit: e.item?.catalog?.unit || '',
      submittedBy: row.submitter?.name || '',
      submittedByUserId: row.submitted_by,
      timestamp: e.created_at || row.submitted_at,
      date: row.date,
      storeId: row.store_id,
      notes: e.notes || '',
    })),
  }));
  }, { kind: 'read', label: 'fetchTodaysEODForStores' });
}

export async function fetchRecentEODSubmissions(storeId: string, days = 14): Promise<any[]> {
  const cutoff = new Date();
  cutoff.setDate(cutoff.getDate() - days);
  const cutoffISO = cutoff.toISOString().split('T')[0];

  return useInflight.getState().track(async (signal) => {
    const { data, error } = await supabase
      .from('eod_submissions')
      .select(`id, store_id, date, vendor_id, submitted_by, submitted_at, status,
               submitter:profiles!submitted_by(name),
               eod_entries(id, item_id, actual_remaining, actual_remaining_cases, actual_remaining_each, no_need, notes, created_at,
                           item:inventory_items(catalog:catalog_ingredients(name, unit)))`)
      .eq('store_id', storeId)
      .gte('date', cutoffISO)
      .order('submitted_at', { ascending: false })
      .abortSignal(signal);
    if (error) { console.warn('[Supabase] fetchRecentEODSubmissions:', error.message); return []; }

    return (data || []).map((row: any) => ({
      id: row.id,
      storeId: row.store_id,
      storeName: '', // filled downstream if needed
      // Spec 020 — vendor_id is server-side; vendorName hydrates client-side.
      vendorId: row.vendor_id,
      date: row.date,
      submittedBy: row.submitter?.name || '',
      submittedByUserId: row.submitted_by,
      timestamp: row.submitted_at,
      status: row.status || 'submitted',
      itemCount: (row.eod_entries || []).length,
      entries: (row.eod_entries || []).map((e: any) => ({
        id: e.id,
        itemId: e.item_id,
        itemName: e.item?.catalog?.name || '',
        // Spec 172 — null ONLY for NO NEED rows; numeric rows unchanged.
        actualRemaining: e.no_need === true ? null : (Number(e.actual_remaining) || 0),
        ...(e.no_need === true ? { noNeed: true } : {}),
        actualRemainingCases: e.actual_remaining_cases != null ? Number(e.actual_remaining_cases) : undefined,
        actualRemainingEach: e.actual_remaining_each != null ? Number(e.actual_remaining_each) : undefined,
        unit: e.item?.catalog?.unit || '',
        submittedBy: row.submitter?.name || '',
        submittedByUserId: row.submitted_by,
        timestamp: e.created_at || row.submitted_at,
        date: row.date,
        storeId: row.store_id,
        notes: e.notes || '',
      })),
    }));
  }, { kind: 'read', label: 'fetchRecentEODSubmissions' });
}

// Spec 009 §5/D2 — cross-store EOD fan-out for the All-Stores dashboard.
// Per the architect, useStore.loadFromSupabase('__all__') only flatMaps
// inventory/wasteLog/auditLog across stores; eodSubmissions are NOT
// flatMapped (they stay scoped to whichever single store last loaded).
// Without this helper the dashboard heatmap and per-store CoGS columns
// can't compute for non-focal stores. Decision D2(b): hold the result
// in component-local state inside DashboardSection rather than mutating
// the Zustand slice — keeps the blast radius zero for every other Cmd
// section that consumed eodSubmissions in __all__ mode previously.
//
// Single-trip IN(...) select; RLS (auth_can_see_store) silently drops
// any rows the caller can't see, so we don't need to pre-filter the
// storeIds list. Returns the same camelCase shape as
// fetchRecentEODSubmissions so downstream selectors are interchangeable.
export async function fetchEodSubmissionsForStores(
  storeIds: string[],
  sinceDate: string,
): Promise<EODSubmission[]> {
  if (storeIds.length === 0) return [];
  return useInflight.getState().track(async (signal) => {
    const { data, error } = await supabase
      .from('eod_submissions')
      .select(`id, store_id, date, vendor_id, submitted_by, submitted_at, status,
               submitter:profiles!submitted_by(name),
               eod_entries(id, item_id, actual_remaining, actual_remaining_cases, actual_remaining_each, no_need, notes, created_at,
                           item:inventory_items(catalog:catalog_ingredients(name, unit)))`)
      .in('store_id', storeIds)
      .gte('date', sinceDate)
      .order('submitted_at', { ascending: false })
      .abortSignal(signal);
    if (error) {
      console.warn('[Supabase] fetchEodSubmissionsForStores:', error.message);
      return [];
    }
    return (data || []).map((row: any) => ({
      id: row.id,
      storeId: row.store_id,
      storeName: '', // backfilled by caller against useStore.stores if needed
      // Spec 020 — vendor_id is server-side; vendorName hydrates client-side.
      vendorId: row.vendor_id,
      date: row.date,
      submittedBy: row.submitter?.name || '',
      submittedByUserId: row.submitted_by,
      timestamp: row.submitted_at,
      status: row.status || 'submitted',
      itemCount: (row.eod_entries || []).length,
      entries: (row.eod_entries || []).map((e: any) => ({
        id: e.id,
        itemId: e.item_id,
        itemName: e.item?.catalog?.name || '',
        // Spec 172 — null ONLY for NO NEED rows; numeric rows unchanged.
        actualRemaining: e.no_need === true ? null : (Number(e.actual_remaining) || 0),
        ...(e.no_need === true ? { noNeed: true } : {}),
        actualRemainingCases: e.actual_remaining_cases != null ? Number(e.actual_remaining_cases) : undefined,
        actualRemainingEach: e.actual_remaining_each != null ? Number(e.actual_remaining_each) : undefined,
        unit: e.item?.catalog?.unit || '',
        submittedBy: row.submitter?.name || '',
        submittedByUserId: row.submitted_by,
        timestamp: e.created_at || row.submitted_at,
        date: row.date,
        storeId: row.store_id,
        notes: e.notes || '',
      })),
    }));
  }, { kind: 'read', label: 'fetchEodSubmissionsForStores' });
}

/**
 * Spec 018 (REPORTS-3) — most-recent `limit` submitted EOD DISTINCT dates
 * for `storeId`, descending. Used by NewReportModal to seed the Prior EOD /
 * Current EOD inputs when picking the variance template. Returns
 * `string[]` of ISO dates (YYYY-MM-DD); `[]` on error or empty (RLS
 * denial, network issue, or store has no submissions). No camelCase
 * mapping needed — the column is `date` on both sides.
 *
 * Spec 020: `eod_submissions` is partitioned per-vendor now, so a single
 * day produces N rows. We DEDUPE in JS via `Set` and only then slice to
 * `limit`. Without this, two same-day vendor submissions feed the variance
 * modal `{ from: '2026-05-12', to: '2026-05-12' }`, which then RAISEs
 * `22023` ("from must be < to") in `report_run_variance`. Over-fetch one
 * extra distinct day's worth of rows so the post-dedupe slice still has
 * enough material to fill the modal's prior/current pair.
 *
 * RLS: `eod_submissions` is per-store via `auth_can_see_store(store_id)`
 * from `20260504173035_per_store_rls_hardening.sql:46-61`, so a caller
 * with no visibility to `storeId` gets `[]` here.
 */
export async function fetchRecentEodDates(
  storeId: string,
  limit: number = 2,
): Promise<string[]> {
  // Fetch extra rows so the dedupe still has enough distinct dates after
  // collapsing same-day vendor partitions. 16 covers up to 8 vendors-per-day
  // for a 2-day window in the worst realistic case.
  const fetchLimit = Math.max(limit * 8, 16);
  return useInflight.getState().track(async (signal) => {
    const { data, error } = await supabase
      .from('eod_submissions')
      .select('date')
      .eq('store_id', storeId)
      .eq('status', 'submitted')
      .order('date', { ascending: false })
      .limit(fetchLimit)
      .abortSignal(signal);
    if (error) {
      console.warn('[Supabase] fetchRecentEodDates:', error.message);
      return [];
    }
    return [...new Set((data || []).map((r: any) => r.date as string))].slice(0, limit);
  }, { kind: 'read', label: 'fetchRecentEodDates' });
}

// ─── INVENTORY COUNTS (Spec 019) ────────────────────────────────────────
// Any-time inventory count — parallel to eod_submissions. The migration
// (`supabase/migrations/20260513000000_inventory_counts.sql`) defines the
// `inventory_counts` + `inventory_count_entries` tables and the
// `submit_inventory_count(...)` SECURITY INVOKER RPC.
//
// Signatures here match the architect's design in spec 019 §5 verbatim so
// the section component compiles against the same contract whether the
// migration has landed yet or not. Bodies route through supabase.rpc /
// supabase.from with the snake_case → camelCase mapping the rest of this
// file uses.
//
// `current_stock` is intentionally NOT updated by this path — spot counts
// are advisory historical snapshots only (spec 019 Q2 default).

/**
 * Submit a non-EOD inventory count for the active store. Mints nothing
 * server-side beyond the parent row + the kept-non-blank entries.
 * `client_uuid` is the caller-minted idempotency key (mirrors
 * `staff_submit_eod`). On a duplicate `client_uuid` the RPC returns
 * `conflict: true` with the existing `count_id` rather than inserting a
 * second row.
 *
 * The RPC enforces:
 *  - caller can see `storeId` via `auth_can_see_store`
 *  - `kind` ∈ { spot, open, mid_shift, close } (rejects 'eod')
 *  - `entries` array has ≥ 1 element AND ≥ 1 non-blank kept row
 *  - each entry's `itemId` belongs to `storeId`
 *  - per-entry counted quantities are non-negative
 *
 * Throws on any of those — the store action wraps in `notifyBackendError`.
 */
export async function submitInventoryCount(input: {
  storeId: string;
  kind: InventoryCountKind;
  countedAt: string;             // ISO; server-side defaults to now() if null
  status?: 'draft' | 'submitted';
  entries: Array<{
    itemId: string;
    actualRemaining?: number | null;
    actualRemainingCases?: number | null;
    actualRemainingEach?: number | null;
    unit?: string | null;
    notes?: string | null;
  }>;
  notes?: string | null;
  clientUuid: string;            // caller mints via uuidv4() (src/lib/uuid.ts)
}): Promise<{ countId: string; conflict: boolean; entryIds: string[] }> {
  return useInflight.getState().track(async (signal) => {
    const { data, error } = await supabase.rpc('submit_inventory_count', {
      p_client_uuid: input.clientUuid,
      p_store_id:    input.storeId,
      p_kind:        input.kind,
      p_counted_at:  input.countedAt || null,
      p_status:      input.status || 'submitted',
      p_entries:     input.entries.map((e) => ({
        item_id: e.itemId,
        actual_remaining: e.actualRemaining ?? null,
        actual_remaining_cases: e.actualRemainingCases ?? null,
        actual_remaining_each: e.actualRemainingEach ?? null,
        unit: e.unit ?? null,
        notes: e.notes ?? null,
      })),
      p_notes: input.notes ?? null,
    }).abortSignal(signal);
    if (error) {
      console.warn('[Supabase] submitInventoryCount:', error.message, error);
      throw error;
    }
    const result = (data || {}) as { count_id?: string; conflict?: boolean; entry_ids?: string[] };
    return {
      countId: result.count_id || '',
      conflict: !!result.conflict,
      entryIds: result.entry_ids || [],
    };
  }, { kind: 'write', label: 'submitInventoryCount' });
}

/**
 * Last N inventory counts for a store, descending by counted_at. Used by
 * the InventoryCountSection's "Recent counts" panel. Mirrors the shape of
 * `fetchRecentEODSubmissions` but with the `kind` discriminator and a
 * derived `itemCount` from a count-aggregate embed.
 */
export async function fetchRecentInventoryCounts(
  storeId: string,
  limit: number = 10,
  kind?: InventoryCountKind,           // spec 098 — optional kind filter (e.g. 'weekly')
): Promise<InventoryCountSummary[]> {
  return useInflight.getState().track(async (signal) => {
  let query = supabase
    .from('inventory_counts')
    .select(`
      id, store_id, kind, counted_at, submitted_by, submitted_at, status, notes,
      submitter:profiles!submitted_by(name),
      inventory_count_entries(count)
    `)
    .eq('store_id', storeId);
  // Cheaper than over-fetching and filtering client-side: scope the read to
  // a single kind when the caller asks (the weekly admin tab passes 'weekly').
  if (kind) query = query.eq('kind', kind);
  const { data, error } = await query
    .order('counted_at', { ascending: false })
    .limit(limit)
    .abortSignal(signal);
  if (error) {
    console.warn('[Supabase] fetchRecentInventoryCounts:', error.message);
    return [];
  }
  return (data || []).map((row: any) => ({
    id: row.id,
    storeId: row.store_id,
    kind: row.kind as InventoryCountKind,
    countedAt: row.counted_at,
    submittedBy: row.submitted_by,
    submitterName: row.submitter?.name || undefined,
    submittedAt: row.submitted_at,
    status: row.status,
    // PostgREST's `inventory_count_entries(count)` aggregate returns either
    // `[{ count: N }]` or a numeric — handle both defensively.
    itemCount: Array.isArray(row.inventory_count_entries)
      ? Number(row.inventory_count_entries[0]?.count ?? 0)
      : Number(row.inventory_count_entries?.count ?? 0),
    notes: row.notes || null,
  }));
  }, { kind: 'read', label: 'fetchRecentInventoryCounts' });
}

// ─── WEEKLY COUNT STATUS (Spec 098) ─────────────────────────────────────
/**
 * Per-store weekly-count completed/overdue status for the admin tab.
 * Calls the `weekly_count_status` RPC with `p_store_id = null` so it
 * returns one row per visible active store (RLS clips the set —
 * `auth_can_see_store` short-circuits to admin visibility for admins).
 *
 * `asOfDate` MUST be the caller's local YYYY-MM-DD (todayIso convention) —
 * the RPC's week-window math anchors on it to avoid the UTC off-by-one.
 *
 * The staff banner uses a separate direct `supabase.rpc('weekly_count_status',
 * { p_store_id: activeStore.id, ... })` call from the staff carve-out (spec
 * 063) — it does NOT go through this admin helper.
 */
export async function fetchWeeklyCountStatus(asOfDate: string): Promise<WeeklyCountStatus[]> {
  return useInflight.getState().track(async (signal) => {
    const { data, error } = await supabase.rpc('weekly_count_status', {
      p_store_id: null,
      p_as_of_date: asOfDate,
    }).abortSignal(signal);
    if (error) {
      console.warn('[Supabase] fetchWeeklyCountStatus:', error.message);
      return [];
    }
    return (data || []).map((row: any) => ({
      storeId: row.store_id,
      dueDow: row.due_dow ?? null,
      windowStart: row.window_start ?? null,
      windowEnd: row.window_end ?? null,
      status: row.status as WeeklyCountStatusValue,
      lastCountId: row.last_count_id ?? null,
      lastCountedAt: row.last_counted_at ?? null,
    }));
  }, { kind: 'read', label: 'fetchWeeklyCountStatus' });
}

// ─── ITEMS LAST COUNTED (Spec 160) ──────────────────────────────────────
/**
 * Per-(store, item) "last physically counted" timestamps for the admin
 * Inventory column. One RPC per store view (AC-20) — never per item.
 *
 * `items_last_counted` returns ONE ROW PER `inventory_items` ROW in the store,
 * so `lastCountedAt === null` is the never-counted signal; row presence is not.
 * The value is `max(submitted_at)` over the union of SUBMITTED eod counts and
 * SUBMITTED `inventory_counts` — byte-identical semantics to the staff
 * "Updated" badge, which now consumes the same SQL function
 * (20260817000000_items_last_counted.sql).
 *
 * THIS HELPER THROWS ON ERROR. That is a deliberate departure from the
 * degrade-to-`[]` posture of its neighbour `fetchWeeklyCountStatus` above, and
 * it is the whole reason AC-9 can be guaranteed: an empty array is
 * indistinguishable from "this store has no items", so swallowing the error
 * would hand the store slice a `loaded: true` empty map, and every cell would
 * then read a missing key as "never counted" — silently asserting, with total
 * confidence, the exact falsehood this spec was written to remove. Throwing
 * lets `loadItemsLastCounted` keep `lastCountedLoaded === false`, which renders
 * the neutral `—` placeholder plus one `notifyBackendError` toast. Same posture
 * as `fetchMenuCapacity` (`if (error) throw error`).
 */
export async function fetchItemsLastCounted(
  storeId: string,
): Promise<ItemLastCounted[]> {
  return useInflight.getState().track(async (signal) => {
    const { data, error } = await supabase
      .rpc('items_last_counted', { p_store_id: storeId })
      .abortSignal(signal);

    if (error) throw error;
    const rows = Array.isArray(data) ? data : [];
    return rows.map((r: any): ItemLastCounted => ({
      itemId: String(r?.item_id ?? ''),
      // Never coerced to '' — null IS the never-counted value.
      lastCountedAt: r?.last_counted_at ?? null,
    }));
  }, { kind: 'read', label: 'fetchItemsLastCounted' });
}

/**
 * Full detail for one inventory count (parent + entries with item names
 * hydrated via the catalog join). Returns null if the count doesn't
 * exist or RLS hides it from this caller.
 */
export async function fetchInventoryCount(
  countId: string,
): Promise<InventoryCount | null> {
  return useInflight.getState().track(async (signal) => {
    const { data, error } = await supabase
      .from('inventory_counts')
      .select(`
        id, store_id, kind, counted_at, submitted_by, submitted_at, status, notes, client_uuid, created_at,
        submitter:profiles!submitted_by(name),
        inventory_count_entries(
          id, count_id, item_id, actual_remaining, actual_remaining_cases, actual_remaining_each, unit, notes, created_at,
          item:inventory_items(catalog:catalog_ingredients(name, unit))
        )
      `)
      .eq('id', countId)
      .abortSignal(signal)
      .maybeSingle();
    if (error) {
      console.warn('[Supabase] fetchInventoryCount:', error.message);
      return null;
    }
    if (!data) return null;
    const row: any = data;
    return {
      id: row.id,
      storeId: row.store_id,
      kind: row.kind as InventoryCountKind,
      countedAt: row.counted_at,
      submittedBy: row.submitted_by,
      submitterName: row.submitter?.name || undefined,
      submittedAt: row.submitted_at,
      status: row.status,
      clientUuid: row.client_uuid || null,
      notes: row.notes || null,
      createdAt: row.created_at,
      entries: (row.inventory_count_entries || []).map((e: any) => ({
        id: e.id,
        countId: e.count_id,
        itemId: e.item_id,
        itemName: e.item?.catalog?.name || '',
        actualRemaining: e.actual_remaining != null ? Number(e.actual_remaining) : null,
        actualRemainingCases: e.actual_remaining_cases != null ? Number(e.actual_remaining_cases) : undefined,
        actualRemainingEach: e.actual_remaining_each != null ? Number(e.actual_remaining_each) : undefined,
        unit: e.unit || e.item?.catalog?.unit || null,
        notes: e.notes || null,
        createdAt: e.created_at,
      })),
    };
  }, { kind: 'read', label: 'fetchInventoryCount' });
}

// Spec 009 §5/D2 — cross-store POS imports fan-out for the All-Stores
// dashboard's CoGS theoretical computation. Same rationale as
// fetchEodSubmissionsForStores above: __all__ mode doesn't flatMap
// posImports, and the dashboard needs them per-store to compute
// theoretical depletion (POS qty × recipe BoM × per-store cost). Holds
// in component-local state per Decision D2(b).
//
// Joins pos_import_items in a single round trip; RLS on pos_imports
// scopes by store_id, RLS on pos_import_items scopes via the parent
// pos_import. Returns the camelCase POSImport shape (matching
// useStore.posImports semantics).
export async function fetchPosImportsForStores(
  storeIds: string[],
  sinceDate: string,
): Promise<POSImport[]> {
  if (storeIds.length === 0) return [];
  return useInflight.getState().track(async (signal) => {
    const { data, error } = await supabase
      .from('pos_imports')
      .select(`id, store_id, filename, imported_by, import_date, imported_at,
               importer:profiles!imported_by(name),
               pos_import_items(id, menu_item, qty_sold, revenue, recipe_id, recipe_mapped)`)
      .in('store_id', storeIds)
      .gte('import_date', sinceDate)
      .order('import_date', { ascending: false })
      .abortSignal(signal);
    if (error) {
      console.warn('[Supabase] fetchPosImportsForStores:', error.message);
      return [];
    }
    return (data || []).map((row: any) => ({
      id: row.id,
      filename: row.filename || '',
      importedAt: row.imported_at,
      importedBy: row.importer?.name || '',
      date: row.import_date,
      storeId: row.store_id,
      items: (row.pos_import_items || []).map((it: any) => ({
        menuItem: it.menu_item || '',
        qtySold: Number(it.qty_sold) || 0,
        revenue: Number(it.revenue) || 0,
        recipeId: it.recipe_id || undefined,
        recipeMapped: !!it.recipe_mapped,
      })),
    }));
  }, { kind: 'read', label: 'fetchPosImportsForStores' });
}

// ─── PURCHASE ORDERS ─────────────────────────────────────────────────────
// Records a submitted order ("Mark as Submitted"). Keeps a minimal row so
// (a) refresh restores the submitted state, and (b) the reminder cron can
// detect "already ordered today" via purchase_orders.created_at.
export async function createPurchaseOrder(params: {
  storeId: string;
  vendorId?: string;
  vendorName?: string;
  submittedByUserId?: string;
  totalCost?: number;
  day?: string;
  date?: string;           // YYYY-MM-DD (the day-card the order belongs to, store-local)
  referenceDate?: string;  // explicit alias; takes precedence over date
}): Promise<string | null> {
  return useInflight.getState().track(async (signal) => {
    // Prefer vendor_id; fall back to name lookup if only a name is provided.
    let vendorId = params.vendorId;
    if (!vendorId && params.vendorName) {
      const { data: v } = await supabase
        .from('vendors')
        .select('id')
        .ilike('name', params.vendorName)
        .abortSignal(signal)
        .maybeSingle();
      vendorId = v?.id;
    }
    if (!vendorId) return null;

    const referenceDate = params.referenceDate || params.date || null;

    const { data, error } = await supabase
      .from('purchase_orders')
      .insert({
        store_id: params.storeId,
        vendor_id: vendorId,
        created_by: params.submittedByUserId || null,
        total_cost: params.totalCost ?? null,
        // Spec 107 §1 — status vocabulary reconciled to
        // draft|sent|partial|received|cancelled (CHECK landed in
        // 20260704000000_po_loop.sql). The "Mark as Submitted" path means the
        // order has gone to the vendor, which maps to 'sent' (the legacy
        // 'submitted' token was normalized to 'sent' by the same migration).
        status: 'sent',
        ...(referenceDate ? { reference_date: referenceDate } : {}),
      })
      .select('id')
      .abortSignal(signal)
      .single();
    if (error) { console.warn('[Supabase] createPurchaseOrder:', error.message); return null; }
    return data?.id || null;
  }, { kind: 'write', label: 'createPurchaseOrder' });
}

// ─── Spec 107 — PURCHASE-ORDER LOOP (create-draft, receive, lifecycle) ────
// Frontend slice of spec 107. The BACKEND slice (RPCs, status CHECK,
// pending_po_qty swap, send-po-email edge fn) landed in
// 20260704000000_po_loop.sql + supabase/functions/send-po-email/.

/**
 * One PO line, mapped snake→camel from a `po_items` row joined through
 * `inventory_items → catalog_ingredients` for the item name / unit and
 * `sub_unit_size` (spec 107 §8). Drives the POsSection detail table and the
 * ReceivingSection PO-driven mode's outstanding-remainder prefill.
 */
export interface PoLine {
  poItemId: string;              // po_items.id
  itemId: string;                // inventory_items.id
  itemName: string;
  unit: string;
  orderedQty: number;
  receivedQty: number;           // cumulative across partial receives (0 when null)
  costPerUnit: number;           // per-COUNTED-unit snapshot at PO-create time (OQ-6)
  subUnitSize: number;           // for any downstream per-each bridge; 1 when null
  caseQty: number;               // catalog case_qty; 1 when null — for the case-price ghost + 30% bridge (spec 109 §10b)
}

function mapPoItemRow(r: any): PoLine {
  const ii = r.inventory_items || {};
  const ci = ii.catalog_ingredients || {};
  return {
    poItemId: r.id,
    itemId: r.item_id,
    itemName: ci.name || '',
    unit: ci.unit || '',
    orderedQty: Number(r.ordered_qty) || 0,
    receivedQty: Number(r.received_qty) || 0,
    costPerUnit: Number(r.cost_per_unit) || 0,
    subUnitSize: Number(ci.sub_unit_size) || 1,
    caseQty: Number(ci.case_qty) || 1,
  };
}

/**
 * Spec 107 §5 — first `po_items` write path: create an EDITABLE DRAFT PO from
 * a reorder vendor card. Client-side PostgREST insert (NOT an RPC — the insert
 * RLS policies already exist and are correct; a draft is a benign, deletable
 * state so the 2-round-trip atomicity gap is acceptable, per §5). Inserts the
 * header (`status: 'draft'`) then bulk-inserts the lines. On a lines-insert
 * failure, best-effort deletes the header so no orphan is left, and returns
 * null.
 *
 * `costPerUnitCounted` is the OQ-6 per-COUNTED-unit snapshot the caller
 * computes via the spec-104 ★ bridge (`inventory_items.costPerUnit` per-each
 * × `subUnitSize`); it is stored verbatim into `po_items.cost_per_unit`
 * (documented basis in the migration's column comment).
 */
export async function createPurchaseOrderDraft(params: {
  storeId: string;
  vendorId: string;
  createdByUserId?: string;
  referenceDate?: string;                 // YYYY-MM-DD → reference_date
  expectedDelivery?: string | null;       // YYYY-MM-DD → expected_delivery (spec 125)
  lines: Array<{
    itemId: string;
    orderedQty: number;                   // COUNTED units (= suggestedUnits from reorder)
    costPerUnitCounted: number;           // OQ-6 per-COUNTED-unit snapshot
  }>;
}): Promise<string | null> {
  return useInflight.getState().track(async (signal) => {
    if (!params.storeId || !params.vendorId || params.lines.length === 0) return null;

    const totalCost = params.lines.reduce(
      (sum, ln) => sum + (Number(ln.orderedQty) || 0) * (Number(ln.costPerUnitCounted) || 0),
      0,
    );

    const { data: header, error: headerErr } = await supabase
      .from('purchase_orders')
      .insert({
        store_id: params.storeId,
        vendor_id: params.vendorId,
        created_by: params.createdByUserId || null,
        status: 'draft',
        total_cost: totalCost,
        ...(params.referenceDate ? { reference_date: params.referenceDate } : {}),
        ...(params.expectedDelivery ? { expected_delivery: params.expectedDelivery } : {}),
      })
      .select('id')
      .abortSignal(signal)
      .single();
    if (headerErr || !header?.id) {
      console.warn('[Supabase] createPurchaseOrderDraft (header):', headerErr?.message);
      return null;
    }

    const poId = header.id as string;
    const { error: linesErr } = await supabase
      .from('po_items')
      .insert(
        params.lines.map((ln) => ({
          po_id: poId,
          item_id: ln.itemId,
          ordered_qty: ln.orderedQty,
          received_qty: null,
          cost_per_unit: ln.costPerUnitCounted,
        })),
      )
      .abortSignal(signal);
    if (linesErr) {
      console.warn('[Supabase] createPurchaseOrderDraft (lines):', linesErr.message);
      // Best-effort clean up the orphan header so no empty draft is left.
      await supabase.from('purchase_orders').delete().eq('id', poId);
      return null;
    }
    return poId;
  }, { kind: 'write', label: 'createPurchaseOrderDraft' });
}

/**
 * Spec 138 §4 — the cart-filler handoff (B1). Materialize / refresh EXACTLY ONE
 * `draft` purchase_orders row per `(store, vendor, referenceDate)` from the
 * caller's buffer-overridden reorder quantities, so the unchanged extension RPCs
 * (`get_pending_extension_orders` / `get_extension_order_payload`, spec
 * 20260723000000) pick it up with no signature change. Idempotent per key:
 *
 *   - If a NON-cancelled `draft` PO exists for the key → replace its lines
 *     (delete all `po_items`, reinsert from `lines`) and update `total_cost`.
 *   - Else → insert a fresh `draft` header + lines (same shape as
 *     `createPurchaseOrderDraft`).
 *   - Only `status='draft'` is matched. A `'sent'` PO for the same key is a
 *     PLACED order — never mutated here; a fresh draft is created instead (a
 *     legitimate second order, safe now that the spec-138 inbound term is gone).
 *
 * CRITICAL (Design §2): `expected_delivery` is OMITTED (left NULL). The spec-125
 * auto-receive cron only acts on POs with a due `expected_delivery`; omitting it
 * keeps every cart-filled draft out of that path, so auto-receive stays inert by
 * STARVATION without a schema drop. Do NOT add an `expected_delivery` here.
 *
 * `costPerUnitCounted` is the OQ-6 per-COUNTED-unit snapshot the caller computes
 * via the spec-104 ★ bridge (`inventory_items.costPerUnit` per-each ×
 * `subUnitSize`) — stored verbatim into `po_items.cost_per_unit`, exactly as
 * `createPurchaseOrderDraft` does. Returns the (existing or new) po id, or
 * `null` on empty lines / RLS denial / insert failure, or (spec 194) when
 * fewer old lines were removed than were read: the PO stopped being a draft
 * mid-call, or a concurrent Fill cart or line removal already deleted some.
 */
export async function upsertVendorDraftOrder(params: {
  storeId: string;
  vendorId: string;
  createdByUserId?: string;
  referenceDate?: string;                 // YYYY-MM-DD → reference_date (spec 123 keying)
  lines: Array<{
    itemId: string;
    orderedQty: number;                   // COUNTED units (= buffer-overridden suggestedUnits)
    costPerUnitCounted: number;           // OQ-6 per-COUNTED-unit snapshot
  }>;
}): Promise<string | null> {
  return useInflight.getState().track(async (signal) => {
    if (!params.storeId || !params.vendorId || params.lines.length === 0) return null;

    const totalCost = params.lines.reduce(
      (sum, ln) => sum + (Number(ln.orderedQty) || 0) * (Number(ln.costPerUnitCounted) || 0),
      0,
    );

    // Look for an existing NON-cancelled draft for the exact key. reference_date
    // is nullable in the schema, so match on it explicitly (a null-dated legacy
    // draft never collides with a dated Fill-cart key).
    let existing = supabase
      .from('purchase_orders')
      .select('id')
      .eq('store_id', params.storeId)
      .eq('vendor_id', params.vendorId)
      .eq('status', 'draft');
    existing = params.referenceDate
      ? existing.eq('reference_date', params.referenceDate)
      : existing.is('reference_date', null);
    const { data: found, error: findErr } = await existing
      .order('created_at', { ascending: false })
      .limit(1)
      .abortSignal(signal)
      .maybeSingle();
    if (findErr) { console.warn('[Supabase] upsertVendorDraftOrder (find):', findErr.message); return null; }

    const lineRows = params.lines.map((ln) => ({
      item_id: ln.itemId,
      ordered_qty: ln.orderedQty,
      received_qty: null,
      cost_per_unit: ln.costPerUnitCounted,
    }));

    // ─── UPDATE path: replace the existing draft's lines + total. ───
    //
    // Ordering matters (spec 138 code-review fix). PostgREST has no
    // multi-statement transaction here, so we do INSERT-new-then-DELETE-old
    // rather than delete-then-reinsert. The old delete-first ordering left a
    // previously-filled draft with ZERO lines if the reinsert then failed — a
    // silent data-loss regression of a prior successful Fill cart. By capturing
    // the old line ids first, inserting the new lines, and only THEN deleting
    // the captured old ids, any mid-operation failure leaves the draft with at
    // least its prior lines (never empty), and the sequence is re-runnable: a
    // failed delete leaves old+new rows, and the next Fill cart re-captures both
    // sets and collapses back to a single line set (idempotent upsert).
    //
    // FOLLOW-UP: a true all-or-nothing guarantee (no transient doubled-lines
    // window between insert and delete) would require a single SECURITY-INVOKER
    // RPC that replaces the lines in one statement — deferred; not built here.
    if (found?.id) {
      const poId = found.id as string;

      // Capture the CURRENT line ids so the post-insert delete targets exactly
      // the old rows (not the freshly-inserted ones).
      const { data: oldRows, error: oldErr } = await supabase
        .from('po_items')
        .select('id')
        .eq('po_id', poId)
        .abortSignal(signal);
      if (oldErr) { console.warn('[Supabase] upsertVendorDraftOrder (read old lines):', oldErr.message); return null; }
      const oldIds = (oldRows ?? []).map((r) => r.id as string);

      // Insert the new lines FIRST. On failure the prior lines are untouched.
      const { error: insertErr } = await supabase
        .from('po_items')
        .insert(lineRows.map((r) => ({ ...r, po_id: poId })))
        .abortSignal(signal);
      if (insertErr) { console.warn('[Supabase] upsertVendorDraftOrder (insert lines):', insertErr.message); return null; }

      // Now delete ONLY the captured old rows. A failure here leaves a
      // doubled-lines state. While the PO is still a draft, the next Fill cart
      // collapses it; once the PO is sent, the extra lines stay (spec 194).
      //
      // Spec 194: `po_items_restrict_delete_non_draft` refuses line deletes
      // once the PO is no longer a draft, silently (0 rows, no error). If the
      // PO turned `sent` between the find above and this delete (extension
      // markOrdered, BJ's auto-place, send-po-email), fewer rows than captured
      // are removed: return null and leave total_cost alone. A null count (no
      // Content-Range) keeps the pre-spec-194 path.
      if (oldIds.length > 0) {
        const { error: delErr, count: delCount } = await supabase
          .from('po_items')
          .delete({ count: 'exact' })
          .in('id', oldIds)
          .abortSignal(signal);
        if (delErr) { console.warn('[Supabase] upsertVendorDraftOrder (clear old lines):', delErr.message); return null; }
        if (typeof delCount === 'number' && delCount < oldIds.length) {
          console.warn(`[Supabase] upsertVendorDraftOrder (clear old lines): removed ${delCount} of ${oldIds.length} (PO no longer a draft, or lines already removed elsewhere)`);
          return null;
        }
      }

      const { error: totalErr } = await supabase
        .from('purchase_orders')
        .update({ total_cost: totalCost })
        .eq('id', poId)
        .abortSignal(signal);
      if (totalErr) { console.warn('[Supabase] upsertVendorDraftOrder (total):', totalErr.message); return null; }
      return poId;
    }

    // ─── INSERT path: fresh draft header + lines (NO expected_delivery). ───
    const { data: header, error: headerErr } = await supabase
      .from('purchase_orders')
      .insert({
        store_id: params.storeId,
        vendor_id: params.vendorId,
        created_by: params.createdByUserId || null,
        status: 'draft',
        total_cost: totalCost,
        ...(params.referenceDate ? { reference_date: params.referenceDate } : {}),
        // NB: expected_delivery intentionally OMITTED — see the doc comment.
      })
      .select('id')
      .abortSignal(signal)
      .single();
    if (headerErr || !header?.id) {
      console.warn('[Supabase] upsertVendorDraftOrder (header):', headerErr?.message);
      return null;
    }

    const poId = header.id as string;
    const { error: linesErr } = await supabase
      .from('po_items')
      .insert(lineRows.map((r) => ({ ...r, po_id: poId })))
      .abortSignal(signal);
    if (linesErr) {
      console.warn('[Supabase] upsertVendorDraftOrder (lines):', linesErr.message);
      // Best-effort clean up the orphan header so no empty draft is left.
      await supabase.from('purchase_orders').delete().eq('id', poId);
      return null;
    }
    return poId;
  }, { kind: 'write', label: 'upsertVendorDraftOrder' });
}

/**
 * Spec 107 §8 — read a PO's `po_items` lines (header stays in the
 * orderSubmissions list). Joined through inventory_items → catalog_ingredients
 * for the item name / unit / sub_unit_size. Drives the POsSection detail and
 * the ReceivingSection PO-driven mode.
 */
export async function fetchPurchaseOrderLines(poId: string): Promise<PoLine[]> {
  return useInflight.getState().track(async (signal) => {
    const { data, error } = await supabase
      .from('po_items')
      .select('id, item_id, ordered_qty, received_qty, cost_per_unit, inventory_items(catalog_id, catalog_ingredients(name, unit, sub_unit_size, case_qty))')
      .eq('po_id', poId)
      .abortSignal(signal);
    if (error) { console.warn('[Supabase] fetchPurchaseOrderLines:', error.message); return []; }
    return (data || []).map(mapPoItemRow);
  }, { kind: 'read', label: 'fetchPurchaseOrderLines' });
}

/**
 * Spec 107 §5/§8 — edit a DRAFT PO line's ordered_qty (lines are editable
 * before send). Plain PostgREST UPDATE (RLS `store_member_update_po_items`
 * scopes it through the parent PO). Recomputes nothing server-side; the header
 * total_cost is display-derived from the lines. Returns true on success.
 */
export async function updatePoItemQty(poItemId: string, orderedQty: number): Promise<boolean> {
  return useInflight.getState().track(async (signal) => {
    const { error } = await supabase
      .from('po_items')
      .update({ ordered_qty: orderedQty })
      .eq('id', poItemId)
      .abortSignal(signal);
    if (error) { console.warn('[Supabase] updatePoItemQty:', error.message); throw error; }
    return true;
  }, { kind: 'write', label: 'updatePoItemQty' });
}

/**
 * Spec 107 §5/§8 — remove a line from a DRAFT PO (editable before send). Plain
 * PostgREST DELETE (RLS `store_member_delete_po_items` scopes through the
 * parent PO). Returns true on success.
 *
 * Spec 194: the delete is also limited by the RESTRICTIVE policy
 * `po_items_restrict_delete_non_draft` — a line under a PO that is no longer a
 * draft is refused silently (0 rows, no error). An explicit 0-row count throws,
 * so `removePoLine` restores the line and shows the "Remove PO line" toast. A
 * null count (no Content-Range) is treated as success, as before.
 */
export async function deletePoItem(poItemId: string): Promise<boolean> {
  return useInflight.getState().track(async (signal) => {
    const { error, count } = await supabase
      .from('po_items')
      .delete({ count: 'exact' })
      .eq('id', poItemId)
      .abortSignal(signal);
    if (error) { console.warn('[Supabase] deletePoItem:', error.message); throw error; }
    if (count === 0) {
      console.warn('[Supabase] deletePoItem: 0 rows (PO not a draft, or line already gone)');
      throw new Error('PO line was not removed. The order may no longer be a draft.');
    }
    return true;
  }, { kind: 'write', label: 'deletePoItem' });
}

/**
 * Spec 107 §3 / spec 109 §10 — receive against a PO. Wraps
 * `receive_purchase_order`. `lines` are the this-receive deltas (received_qty
 * ADDITIVE — the caller submits how much arrived THIS receive, prefilled with
 * the OUTSTANDING remainder, NOT the ordered total). `clientUuid` is minted once
 * per receive event for idempotency (mirrors submitInventoryCount).
 *
 * Spec 109 (cost-on-receipt): each line may carry an OPTIONAL `newCasePrice` —
 * the CASE price as invoiced. It maps to `new_case_price` ONLY when it is a
 * finite number, so an unchanged line stays a spec-107-shaped object (no key →
 * server NULL → no-op; older callers are unaffected). A price that DIFFERS from
 * the (item, PO-vendor) link's current case price updates BOTH the item_vendors
 * link AND the item scalar via the spec-104 ★ formula and returns a
 * `priceChanges` entry. The array is `[]` when no line changed price (including
 * on the idempotent-replay path). Returns the resulting status + conflict flag +
 * the applied price changes, or null on error (caller wraps notifyBackendError).
 */
export async function receivePurchaseOrder(
  poId: string,
  lines: Array<{ poItemId: string; receivedQty: number; newCasePrice?: number }>,
  clientUuid: string,
): Promise<{
  status: string;
  conflict: boolean;
  priceChanges: Array<{
    poItemId: string;
    itemId: string;
    oldCasePrice: number | null;
    newCasePrice: number;
    oldCostPerUnit: number | null;
    newCostPerUnit: number;
  }>;
} | null> {
  return useInflight.getState().track(async (signal) => {
    const { data, error } = await supabase.rpc('receive_purchase_order', {
      p_po_id: poId,
      p_lines: lines.map((ln) => ({
        po_item_id: ln.poItemId,
        received_qty: ln.receivedQty,
        // Only send the price when it is a real number — an unchanged line omits
        // the key so the server treats it as a pure stock receive (spec-107 path).
        ...(typeof ln.newCasePrice === 'number' && Number.isFinite(ln.newCasePrice)
          ? { new_case_price: ln.newCasePrice }
          : {}),
      })),
      p_client_uuid: clientUuid,
    }).abortSignal(signal);
    if (error) {
      console.warn('[Supabase] receivePurchaseOrder:', error.message, error);
      throw error;
    }
    const result = (data || {}) as {
      status?: string;
      conflict?: boolean;
      price_changes?: Array<Record<string, unknown>>;
    };
    const priceChanges = (result.price_changes || []).map((pc) => ({
      poItemId: String(pc.po_item_id),
      itemId: String(pc.item_id),
      oldCasePrice: pc.old_case_price == null ? null : Number(pc.old_case_price),
      newCasePrice: Number(pc.new_case_price),
      oldCostPerUnit: pc.old_cost_per_unit == null ? null : Number(pc.old_cost_per_unit),
      newCostPerUnit: Number(pc.new_cost_per_unit),
    }));
    return { status: result.status || '', conflict: !!result.conflict, priceChanges };
  }, { kind: 'write', label: 'receivePurchaseOrder' });
}

/**
 * Spec 107 §3 — close a `partial` PO short: releases the outstanding remainder
 * out of pending_po_qty (stamps received_at, status → received). Wraps
 * `close_short_purchase_order`. Returns the resulting status, or null on error.
 */
export async function closePurchaseOrderShort(poId: string): Promise<string | null> {
  return useInflight.getState().track(async (signal) => {
    const { data, error } = await supabase.rpc('close_short_purchase_order', {
      p_po_id: poId,
    }).abortSignal(signal);
    if (error) { console.warn('[Supabase] closePurchaseOrderShort:', error.message, error); throw error; }
    return ((data || {}) as { status?: string }).status || null;
  }, { kind: 'write', label: 'closePurchaseOrderShort' });
}

/**
 * Spec 107 §3 — cancel a draft/sent/partial PO (releases its pending quantity;
 * does NOT touch already-received stock). Wraps `cancel_purchase_order`.
 * Returns the resulting status, or null on error.
 */
export async function cancelPurchaseOrder(poId: string): Promise<string | null> {
  return useInflight.getState().track(async (signal) => {
    const { data, error } = await supabase.rpc('cancel_purchase_order', {
      p_po_id: poId,
    }).abortSignal(signal);
    if (error) { console.warn('[Supabase] cancelPurchaseOrder:', error.message, error); throw error; }
    return ((data || {}) as { status?: string }).status || null;
  }, { kind: 'write', label: 'cancelPurchaseOrder' });
}

/**
 * Spec 107 §7 — mark a PO as sent WITHOUT emailing (the manual fallback for
 * phone/text vendors and empty-vendors.email). Plain PostgREST UPDATE
 * (`store_member_update_purchase_orders` already permits it). Returns true on
 * success.
 */
export async function markPurchaseOrderSent(poId: string): Promise<boolean> {
  return useInflight.getState().track(async (signal) => {
    const { error } = await supabase
      .from('purchase_orders')
      .update({ status: 'sent' })
      .eq('id', poId)
      .abortSignal(signal);
    if (error) { console.warn('[Supabase] markPurchaseOrderSent:', error.message); throw error; }
    return true;
  }, { kind: 'write', label: 'markPurchaseOrderSent' });
}

// Shared row→object mapper for a `purchase_orders` select that uses the
// column projection below (the same one fetchRecentPurchaseOrders and
// fetchOrderSubmissionsForStores both request). Extracted per spec 081 D5 so
// the two callers stay byte-identical — one source of truth for the snake→
// camel mapping. The returned object is a SUPERSET of `OrderSubmission`
// (it also carries vendorId/totalCost/status/etc. that the interface doesn't
// declare), which is why both callers type their return as `any[]` /
// `OrderSubmission[]` over this shape. The three fields the unconfirmed_po
// predicate (cmdSelectors.ts:890-895) reads — storeId, date, vendorName —
// are all populated here.
function mapPurchaseOrderRow(r: any) {
  // Prefer reference_date (day-card's calendar date); fall back to UTC day
  // of created_at for pre-migration rows that somehow slipped through.
  const refDate: string = r.reference_date || (r.created_at ? r.created_at.split('T')[0] : '');
  // Derive day-of-week from refDate so it always matches the card. UTC-safe
  // because refDate is a pure YYYY-MM-DD string with no tz component.
  let day = '';
  if (refDate) {
    const [y, m, d] = refDate.split('-').map(Number);
    if (!Number.isNaN(y + m + d)) {
      day = new Date(Date.UTC(y, m - 1, d)).toLocaleDateString('en-US', { weekday: 'long', timeZone: 'UTC' });
    }
  }
  // Pre-format submittedAt ("1:27 AM") using the app's default NY tz so the
  // Orders detail modal footer ("Submitted by <Name> at <time>") has values
  // after a refresh. Fresh-submits populate these client-side; rehydration
  // went through this path with blanks before.
  const submittedAt = r.created_at
    ? new Date(r.created_at).toLocaleTimeString('en-US', {
        hour: 'numeric', minute: '2-digit', timeZone: 'America/New_York',
      })
    : '';
  return {
    id: r.id,
    storeId: r.store_id,
    vendorId: r.vendor_id,
    vendorName: r.vendor?.name || '',
    submittedBy: r.creator?.name || '',
    submittedByUserId: r.created_by,
    submittedAt,
    totalCost: Number(r.total_cost) || 0,
    date: refDate,
    referenceDate: refDate,
    timestamp: r.created_at,
    status: r.status,
    day,
  };
}

export async function fetchRecentPurchaseOrders(storeId: string, days = 14): Promise<any[]> {
  const cutoff = new Date();
  cutoff.setDate(cutoff.getDate() - days);
  return useInflight.getState().track(async (signal) => {
    const { data, error } = await supabase
      .from('purchase_orders')
      .select('id, store_id, vendor_id, vendor:vendors(name), created_by, creator:profiles!created_by(name), created_at, reference_date, status, total_cost')
      .eq('store_id', storeId)
      .gte('created_at', cutoff.toISOString())
      .order('created_at', { ascending: false })
      .abortSignal(signal);
    if (error) { console.warn('[Supabase] fetchRecentPurchaseOrders:', error.message); return []; }
    return (data || []).map(mapPurchaseOrderRow);
  }, { kind: 'read', label: 'fetchRecentPurchaseOrders' });
}

// Spec 081 — cross-store sibling of fetchRecentPurchaseOrders (above). Source
// table is `purchase_orders` (NOT "order_submissions" — that table does not
// exist; the spec AC text mislabels it, see spec 081 Risk 1 + the source-table
// correction section). The Dashboard attention-queue's `unconfirmed_po` rule
// needs every store's submissions — not just the focal store's — so each store
// card can match its own schedule against its own POs. `sinceDate` is an ISO
// date string compared against created_at (the Dashboard reuses the same
// 14-day lookback it passes to the EOD/POS fetchers; the selector's work-week
// window trims anything outside this week anyway — spec 081 D3).
//
// Single-trip IN(...) select; RLS (auth_can_see_store on purchase_orders)
// silently drops rows the caller can't see, so we don't pre-filter storeIds —
// same posture as fetchEodSubmissionsForStores / fetchPosImportsForStores.
// Returns [] on empty input or PostgREST error (degrade, don't throw — the
// Dashboard must keep rendering its other rules). Each row carries
// storeId/date/vendorName via the shared mapPurchaseOrderRow, which is exactly
// what the unconfirmed_po predicate (cmdSelectors.ts:890-895) reads.
export async function fetchOrderSubmissionsForStores(
  storeIds: string[],
  sinceDate: string,
): Promise<OrderSubmission[]> {
  if (storeIds.length === 0) return [];
  return useInflight.getState().track(async (signal) => {
    const { data, error } = await supabase
      .from('purchase_orders')
      .select('id, store_id, vendor_id, vendor:vendors(name), created_by, creator:profiles!created_by(name), created_at, reference_date, status, total_cost')
      .in('store_id', storeIds)
      .gte('created_at', sinceDate)
      .order('created_at', { ascending: false })
      .abortSignal(signal);
    if (error) {
      console.warn('[Supabase] fetchOrderSubmissionsForStores:', error.message);
      return [];
    }
    return (data || []).map(mapPurchaseOrderRow) as OrderSubmission[];
  }, { kind: 'read', label: 'fetchOrderSubmissionsForStores' });
}

// ─── VENDORS ─────────────────────────────────────────────────────────────
export async function fetchVendors(brandId?: string): Promise<Vendor[]> {
  return useInflight.getState().track(async (signal) => {
    let query = supabase.from('vendors').select('*').order('name');
    if (brandId) query = query.eq('brand_id', brandId);
    const { data, error } = await query.abortSignal(signal);
    if (error) throw error;
    return (data || []).map((v: any) => ({
      id: v.id,
      brandId: v.brand_id,
      name: v.name, contactName: v.contact_name, phone: v.phone,
      email: v.email, accountNumber: v.account_number, leadTimeDays: v.lead_time_days,
      deliveryDays: v.delivery_days || [], categories: v.categories || [], lastOrderDate: v.last_order_date,
      orderCutoffTime: v.order_cutoff_time || undefined,
      eodDeadlineTime: v.eod_deadline_time || undefined,
      // Spec 115 (W-2) — the vendor's quick-order counting unit. `?? 'case'`
      // guards a null defensively (e.g. a row read in a mixed window before the
      // migration applied) and matches the DB default.
      orderUnit: v.order_unit ?? 'case',
      // Spec 131 — extension-ordering opt-in (default false) + order page URL.
      // `?? false` / `?? null` guard a row read in a mixed window before the
      // migration applied; matches the DB default / nullability.
      extensionOrdering: v.extension_ordering ?? false,
      orderPageUrl: v.order_page_url ?? null,
      // Spec 149 (AC-14) — data-driven order channel + the Instacart retailer
      // slug. NEVER read `orderChannel` directly to decide routing: pass the
      // vendor through `resolveOrderChannel` so the R-3 precedence (which keeps
      // extension_ordering authoritative) applies. `?? null` guards a row read
      // in a mixed window before the migration applied.
      orderChannel: isOrderChannel(v.order_channel) ? v.order_channel : null,
      instacartRetailerKey: v.instacart_retailer_key ?? null,
      // 2026-07 — vendor import-order file fields (nullable → '' / undefined).
      orderImportFormat:
        v.order_import_format === 'us_foods' || v.order_import_format === 'sysco'
          ? v.order_import_format
          : undefined,
      importDistributorNumber: v.import_distributor_number || '',
      importDepartment: v.import_department || '',
      // Per-store customer-number override map (jsonb; {} when absent).
      importCustomerNumbers: (v.import_customer_numbers ?? {}) as Record<string, string>,
    }));
  }, { kind: 'read', label: 'fetchVendors' });
}

export async function createVendor(vendor: Omit<Vendor, 'id'>): Promise<Vendor> {
  if (!vendor.brandId || vendor.brandId.length < 10) throw new Error('Invalid brand ID');
  return useInflight.getState().track(async (signal) => {
    const { data, error } = await supabase.from('vendors').insert({
      brand_id: vendor.brandId,
      name: vendor.name, contact_name: vendor.contactName, phone: vendor.phone,
      email: vendor.email, account_number: vendor.accountNumber,
      lead_time_days: vendor.leadTimeDays, delivery_days: vendor.deliveryDays, categories: vendor.categories,
      ...(vendor.orderCutoffTime ? { order_cutoff_time: vendor.orderCutoffTime } : {}),
      ...(vendor.eodDeadlineTime ? { eod_deadline_time: vendor.eodDeadlineTime } : {}),
      // Spec 115 (W-2) — unconditional (NOT spread-guarded like the optional
      // times): order_unit is NOT NULL with a value always in hand; default to
      // 'case' when a caller omits it (R-2 safe default).
      order_unit: vendor.orderUnit ?? 'case',
      // Spec 131 — extension-ordering opt-in (NOT NULL, default false) +
      // nullable order page URL. Unconditional for the flag (always in hand);
      // order_page_url coalesces empty → null so a cleared field stores NULL.
      extension_ordering: vendor.extensionOrdering ?? false,
      order_page_url: vendor.orderPageUrl || null,
      // Spec 149 — nullable order channel + Instacart retailer slug; empty /
      // unset stores NULL (⇒ the vendor resolves by the extension flag alone).
      order_channel: isOrderChannel(vendor.orderChannel) ? vendor.orderChannel : null,
      instacart_retailer_key: vendor.instacartRetailerKey || null,
      // 2026-07 — vendor import-order file fields (nullable; omit-when-empty).
      ...(vendor.orderImportFormat ? { order_import_format: vendor.orderImportFormat } : {}),
      ...(vendor.importDistributorNumber ? { import_distributor_number: vendor.importDistributorNumber } : {}),
      ...(vendor.importDepartment ? { import_department: vendor.importDepartment } : {}),
      ...(vendor.importCustomerNumbers && Object.keys(vendor.importCustomerNumbers).length > 0
        ? { import_customer_numbers: vendor.importCustomerNumbers }
        : {}),
    }).select().abortSignal(signal).single();
    if (error) throw error;
    return { ...vendor, id: data.id };
  }, { kind: 'write', label: 'createVendor' });
}

// ─── IN-APP NOTIFICATIONS ────────────────────────────────────────────────
// Bell-icon items. Cron writes rows for EOD reminders; client writes for
// user-initiated events. RLS restricts each user to their own rows.
export interface PersistedNotification {
  id: string;
  message: string;
  createdAt: string;
  readAt: string | null;
}

export async function fetchNotifications(userId: string, limit = 50): Promise<PersistedNotification[]> {
  return useInflight.getState().track(async (signal) => {
    const { data, error } = await supabase
      .from('in_app_notifications')
      .select('id, message, created_at, read_at')
      .eq('user_id', userId)
      .order('created_at', { ascending: false })
      .limit(limit)
      .abortSignal(signal);
    if (error) { console.warn('[Supabase] fetchNotifications:', error.message); return []; }
    return (data || []).map((r: any) => ({
      id: r.id, message: r.message, createdAt: r.created_at, readAt: r.read_at,
    }));
  }, { kind: 'read', label: 'fetchNotifications' });
}

export async function createNotification(userId: string, message: string): Promise<string | null> {
  return useInflight.getState().track(async (signal) => {
    const { data, error } = await supabase
      .from('in_app_notifications')
      .insert({ user_id: userId, message })
      .select('id')
      .abortSignal(signal)
      .single();
    if (error) { console.warn('[Supabase] createNotification:', error.message); return null; }
    return data?.id ?? null;
  }, { kind: 'write', label: 'createNotification' });
}

export async function markNotificationReadDb(id: string): Promise<void> {
  return useInflight.getState().track(async (signal) => {
    const { error } = await supabase
      .from('in_app_notifications')
      .update({ read_at: new Date().toISOString() })
      .eq('id', id)
      .abortSignal(signal);
    if (error) console.warn('[Supabase] markNotificationReadDb:', error.message);
  }, { kind: 'write', label: 'markNotificationReadDb' });
}

export async function clearNotificationsDb(userId: string): Promise<void> {
  // "Clear" = mark all as read, not delete, so we still have history if needed.
  return useInflight.getState().track(async (signal) => {
    const { error } = await supabase
      .from('in_app_notifications')
      .update({ read_at: new Date().toISOString() })
      .eq('user_id', userId)
      .is('read_at', null)
      .abortSignal(signal);
    if (error) console.warn('[Supabase] clearNotificationsDb:', error.message);
  }, { kind: 'write', label: 'clearNotificationsDb' });
}

// ─── SUBMISSION NOTIFICATIONS (spec 120) ────────────────────────────────
// Brand-scoped submission feed for the admin Cmd UI bell. Distinct from the
// per-user EOD-reminder inbox above (`in_app_notifications`). Rows are
// generated by DB triggers on the 5 submission events (§0 corrected source
// map); RLS clips to the caller's brand scope (super_admin = all brands,
// admin = own brand) and denies non-privileged `user`s at the DB. Per-viewer
// read state lives in `notification_reads`; the `read` flag derives from the
// RLS-clipped embed of the caller's OWN read rows. All admin-facing
// reads/writes flow through here (staff has no bell). See spec 120 §5.
//
// NOTE (parallel build): backend-developer owns the matching migration
// (`20260715000000_submission_notifications.sql` — tables, RLS, triggers,
// and the two RPCs `unread_notification_count` / `mark_all_notifications_read`).
// These helpers are authored to the spec §5 signatures/query shapes; if
// backend also lands db.ts helpers, reconcile at merge (identical shapes).

/** Days-window for the feed + count (spec 120 §1 — last 30d / limit 50). */
const SUBMISSION_NOTIF_WINDOW_DAYS = 30;
const SUBMISSION_NOTIF_LIMIT = 50;

/**
 * snake_case → camelCase for a `public.notifications` row. Exported (spec 180
 * §5) so the realtime pop-up maps `payload.new` through the same helper as the
 * feed — one mapping, in db.ts. A raw realtime row has no `reads` embed, so
 * `read` correctly maps to `false`.
 */
export function mapNotificationRow(row: any): AdminNotification {
  return {
    id: row.id,
    brandId: row.brand_id,
    storeId: row.store_id,
    actorUserId: row.actor_user_id ?? null,
    actorName: row.actor_name ?? null,
    storeName: row.store_name ?? null,
    type: row.type,
    sourceId: row.source_id,
    createdAt: row.created_at,
    // RLS clips the embedded `notification_reads` to the caller's own rows,
    // so any embedded read row means THIS viewer has read it.
    read: Array.isArray(row.reads) ? row.reads.length > 0 : false,
    // Spec 126 — only 'issue' rows carry these; NULL on every other type.
    body: row.body ?? undefined,
    category: row.category ?? undefined,
    // Spec 180 — only 'eod_update' rows carry this (the eod_submissions id the
    // edit applied to); NULL on every other type.
    submissionId: row.submission_id ?? null,
  };
}

/**
 * Feed — RLS-scoped (super_admin = all brands, admin = own brand),
 * newest-first, last-30-days + limit 50. `read` derives from the
 * RLS-clipped embed of the caller's own notification_reads rows.
 */
export async function fetchAdminNotifications(
  opts?: { limit?: number },
): Promise<AdminNotification[]> {
  const limit = opts?.limit ?? SUBMISSION_NOTIF_LIMIT;
  const since = new Date(
    Date.now() - SUBMISSION_NOTIF_WINDOW_DAYS * 24 * 60 * 60 * 1000,
  ).toISOString();
  return useInflight.getState().track(async (signal) => {
    const { data, error } = await supabase
      .from('notifications')
      .select('*, reads:notification_reads(read_at)')
      .gte('created_at', since)
      .order('created_at', { ascending: false })
      .limit(limit)
      .abortSignal(signal);
    if (error) {
      console.warn('[Supabase] fetchAdminNotifications:', error.message);
      return [];
    }
    return (data || []).map(mapNotificationRow);
  }, { kind: 'read', label: 'fetchAdminNotifications' });
}

/**
 * Badge count — RPC (SECURITY INVOKER so RLS applies) counting visible
 * notifications in the window with no read row for auth.uid().
 */
export async function fetchUnreadNotificationCount(): Promise<number> {
  return useInflight.getState().track(async (signal) => {
    const { data, error } = await supabase
      .rpc('unread_notification_count')
      .abortSignal(signal);
    if (error) {
      console.warn('[Supabase] fetchUnreadNotificationCount:', error.message);
      return 0;
    }
    return typeof data === 'number' ? data : Number(data ?? 0);
  }, { kind: 'read', label: 'fetchUnreadNotificationCount' });
}

/**
 * Mark one notification read for the current viewer. Inserts
 * `(notification_id)` (user_id defaults to auth.uid() server-side),
 * `on conflict do nothing`. Idempotent.
 */
export async function markNotificationRead(id: string): Promise<void> {
  return useInflight.getState().track(async (signal) => {
    const { error } = await supabase
      .from('notification_reads')
      .upsert({ notification_id: id }, { onConflict: 'notification_id,user_id', ignoreDuplicates: true })
      .abortSignal(signal);
    if (error) {
      console.warn('[Supabase] markNotificationRead:', error.message);
      throw error;
    }
  }, { kind: 'write', label: 'markNotificationRead' });
}

/**
 * Spec 180 §5 — mark several notifications read for the current viewer in one
 * request (the EOD pop-up's grouped click). Inserts one `(notification_id)` row
 * per id (user_id defaults to auth.uid() server-side), `on conflict do
 * nothing`, so it is idempotent and safe for ids the viewer already read.
 * An empty list resolves without a network call. Throws on error, like
 * `markNotificationRead`.
 */
export async function markNotificationsRead(ids: string[]): Promise<void> {
  if (ids.length === 0) return;
  return useInflight.getState().track(async (signal) => {
    const { error } = await supabase
      .from('notification_reads')
      .upsert(
        ids.map((id) => ({ notification_id: id })),
        { onConflict: 'notification_id,user_id', ignoreDuplicates: true },
      )
      .abortSignal(signal);
    if (error) {
      console.warn('[Supabase] markNotificationsRead:', error.message);
      throw error;
    }
  }, { kind: 'write', label: 'markNotificationsRead' });
}

/**
 * Mark all currently-scoped unread notifications read for the viewer —
 * RPC (SECURITY INVOKER). Returns the number of rows marked.
 */
export async function markAllNotificationsRead(): Promise<number> {
  return useInflight.getState().track(async (signal) => {
    const { data, error } = await supabase
      .rpc('mark_all_notifications_read')
      .abortSignal(signal);
    if (error) {
      console.warn('[Supabase] markAllNotificationsRead:', error.message);
      throw error;
    }
    return typeof data === 'number' ? data : Number(data ?? 0);
  }, { kind: 'write', label: 'markAllNotificationsRead' });
}

// ─── ORDER APPROVALS (spec 149) ──────────────────────────────────────────
// The APPROVE & ORDER audit trail. Deliberate split (design guidance 3):
//   - the approval ROW is written/read through PostgREST + one RPC here, under
//     the existing per-store RLS (`order_approvals` policies, AC-21);
//   - the Instacart link MINT is an edge function that holds the IDP secret and
//     only ever takes an already-persisted approval id (AC-22/AC-24).
// A client-side `fetch` to connect.instacart.com anywhere under src/ is a
// Critical — the key never leaves the server.

export type { OrderChannel };
export type OrderApprovalStatus = 'pending' | 'approved' | 'ordered';

/** One approved order line SNAPSHOT. `qtyBase` is BASE / COUNTED units — the
 *  same basis `fillCartForVendor` and `createPurchaseOrderDraft` persist.
 *  `costPerCountedUnit` is the spec-104 ★ bridge (`ReorderItem.costPerUnit`,
 *  which is per-EACH, × the item's `subUnitSize`) — the RPC does NOT re-derive
 *  it, so the caller MUST apply the bridge. Easiest thing to get wrong here. */
export interface OrderApprovalLine {
  itemId: string;
  itemName: string;
  qtyBase: number;
  caseQty: number;
  unit: string;
  costPerCountedUnit: number;
}

export interface OrderApproval {
  id: string;
  storeId: string;
  vendorId: string;
  businessDate: string;
  approvedBy: string | null;
  approvedAt: string;
  channel: OrderChannel;
  status: OrderApprovalStatus;
  lines: OrderApprovalLine[];
  lineCount: number;
  estTotalCost: number;
  externalRef: string | null;
  externalRefExpiresAt: string | null;
  orderedAt: string | null;
  sourceSubmissionId: string | null;
}

/** The RLS-clipped `eod_submissions` row an `order_ready` notification's
 *  `source_id` resolves to — the vendor + business date the Approve Order
 *  deep link is scoped by (design §3.4). */
export interface EodSubmissionContext {
  id: string;
  storeId: string;
  vendorId: string;
  businessDate: string;
  status: string;
  submittedAt: string | null;
}

function mapOrderApprovalLine(row: any): OrderApprovalLine {
  return {
    itemId: row?.item_id ?? '',
    itemName: row?.item_name ?? '',
    qtyBase: Number(row?.qty_base ?? 0),
    caseQty: Number(row?.case_qty ?? 1),
    unit: row?.unit ?? '',
    costPerCountedUnit: Number(row?.cost_per_counted_unit ?? 0),
  };
}

function toOrderApprovalLineRow(line: OrderApprovalLine): Record<string, unknown> {
  return {
    item_id: line.itemId,
    item_name: line.itemName,
    qty_base: line.qtyBase,
    case_qty: line.caseQty,
    unit: line.unit,
    cost_per_counted_unit: line.costPerCountedUnit,
  };
}

function mapOrderApproval(row: any): OrderApproval {
  return {
    id: row.id,
    storeId: row.store_id,
    vendorId: row.vendor_id,
    businessDate: String(row.business_date ?? '').slice(0, 10),
    approvedBy: row.approved_by ?? null,
    approvedAt: row.approved_at,
    // The server is authoritative for the channel (the RPC resolves it via
    // vendor_order_channel). `manual` is the safe degradation for an
    // unrecognized literal — it never mints a link or touches an upstream.
    channel: isOrderChannel(row.channel) ? row.channel : 'manual',
    status:
      row.status === 'approved' || row.status === 'ordered' ? row.status : 'pending',
    lines: Array.isArray(row.lines) ? row.lines.map(mapOrderApprovalLine) : [],
    lineCount: Number(row.line_count ?? 0),
    estTotalCost: Number(row.est_total_cost ?? 0),
    externalRef: row.external_ref ?? null,
    externalRefExpiresAt: row.external_ref_expires_at ?? null,
    orderedAt: row.ordered_at ?? null,
    sourceSubmissionId: row.source_submission_id ?? null,
  };
}

/**
 * RPC `create_order_approval` — the insert path the app uses (design §3.2; a
 * direct INSERT is also possible under RLS, and spec 187's trigger still stamps
 * the approver). Idempotent on `(store_id, vendor_id, business_date)`: a
 * double-tap or a retry after a network error returns the SAME row rather than
 * creating a second one (guidance 6). An already-`approved`/`ordered` row is
 * returned VERBATIM with no write (R-6) — the caller branches on `status` and
 * renders the already-actioned state instead of silently re-approving.
 *
 * The channel is resolved SERVER-side; the client never supplies it.
 */
export async function createOrderApproval(params: {
  storeId: string;
  vendorId: string;
  businessDate: string;
  sourceSubmissionId?: string | null;
  lines: OrderApprovalLine[];
}): Promise<OrderApproval | null> {
  return useInflight.getState().track(async (signal) => {
    const { data, error } = await supabase
      .rpc('create_order_approval', {
        p_store_id: params.storeId,
        p_vendor_id: params.vendorId,
        p_business_date: params.businessDate,
        p_lines: params.lines.map(toOrderApprovalLineRow),
        p_submission_id: params.sourceSubmissionId ?? null,
      })
      .abortSignal(signal);
    if (error) throw error;
    // PostgREST returns the composite either bare or as a single-element array
    // depending on the client's row-count negotiation — tolerate both.
    const row = Array.isArray(data) ? data[0] : data;
    return row ? mapOrderApproval(row) : null;
  }, { kind: 'write', label: 'createOrderApproval' });
}

/** PostgREST read, RLS-clipped to stores the caller can see. `null` on the
 *  normal first-visit case (no approval exists for this store/vendor/date). */
export async function fetchOrderApproval(params: {
  storeId: string;
  vendorId: string;
  businessDate: string;
}): Promise<OrderApproval | null> {
  return useInflight.getState().track(async (signal) => {
    const { data, error } = await supabase
      .from('order_approvals')
      .select('*')
      .eq('store_id', params.storeId)
      .eq('vendor_id', params.vendorId)
      .eq('business_date', params.businessDate)
      .abortSignal(signal)
      .maybeSingle();
    if (error) throw error;
    return data ? mapOrderApproval(data) : null;
  }, { kind: 'read', label: 'fetchOrderApproval' });
}

/**
 * PostgREST UPDATE. The `tg_order_approvals_guard` trigger is the server-side
 * gate: an illegal status move (`pending → ordered`, `approved → pending`, …)
 * raises P0001 ⇒ HTTP 400 ⇒ this throws. Only the legal transitions
 * `pending → approved → ordered` plus the external-ref writes get through.
 */
export async function advanceOrderApproval(
  id: string,
  patch: {
    status?: OrderApprovalStatus;
    externalRef?: string | null;
    externalRefExpiresAt?: string | null;
    channel?: OrderChannel;
  },
): Promise<OrderApproval | null> {
  return useInflight.getState().track(async (signal) => {
    const dbUpdates: Record<string, unknown> = {};
    if (patch.status !== undefined) dbUpdates.status = patch.status;
    if (patch.externalRef !== undefined) dbUpdates.external_ref = patch.externalRef || null;
    if (patch.externalRefExpiresAt !== undefined)
      dbUpdates.external_ref_expires_at = patch.externalRefExpiresAt || null;
    if (patch.channel !== undefined) dbUpdates.channel = patch.channel;
    // Empty-body PATCH guard — same idiom as updateStore / updateRecipe.
    if (Object.keys(dbUpdates).length === 0) return null;
    const { data, error } = await supabase
      .from('order_approvals')
      .update(dbUpdates)
      .eq('id', id)
      .select()
      .abortSignal(signal)
      .maybeSingle();
    if (error) throw error;
    return data ? mapOrderApproval(data) : null;
  }, { kind: 'write', label: 'advanceOrderApproval' });
}

/**
 * Deep-link context (design §3.4). An `order_ready` notification carries
 * `source_id` = the `eod_submissions` row id; the vendor id + business date are
 * resolved with this ONE RLS-clipped read rather than by widening the
 * `notifications` schema with a `vendor_id` column.
 */
export async function fetchEodSubmissionContext(
  submissionId: string,
): Promise<EodSubmissionContext | null> {
  return useInflight.getState().track(async (signal) => {
    const { data, error } = await supabase
      .from('eod_submissions')
      .select('id,store_id,vendor_id,date,status,submitted_at')
      .eq('id', submissionId)
      .abortSignal(signal)
      .maybeSingle();
    if (error) throw error;
    if (!data) return null;
    return {
      id: data.id,
      storeId: data.store_id,
      vendorId: data.vendor_id ?? '',
      businessDate: String(data.date ?? '').slice(0, 10),
      status: data.status ?? '',
      submittedAt: data.submitted_at ?? null,
    };
  }, { kind: 'read', label: 'fetchEodSubmissionContext' });
}

/** Spec 155 §3.2 — the three STABLE, NON-BLOCKING advisory tokens the
 *  `instacart-cart-link` function may attach to a 200 after the
 *  retailer-availability probe was demoted from refusing to advising. An
 *  advisory means "the link was minted and works; here is what we could not
 *  verify" — it is never an error and never re-routes the channel.
 *  Omitted (never `null` / `''`) when the probe ran clean or never ran. */
export type InstacartAdvisory =
  | 'no_postal_code'
  | 'retailer_not_in_zip'
  | 'retailers_probe_failed';

const INSTACART_ADVISORIES: readonly InstacartAdvisory[] = [
  'no_postal_code',
  'retailer_not_in_zip',
  'retailers_probe_failed',
] as const;

/** Narrowing guard for the untrusted wire value. Anything unrecognised — a
 *  future token from a newer function during a deploy-skew window, a non-string
 *  — is DROPPED to `undefined` rather than surfaced raw. Same defensive posture
 *  as `isOrderChannel(body.fallbackChannel)` below, and it is what keeps the
 *  client's advisory → i18n-key lookup total. */
function isInstacartAdvisory(v: unknown): v is InstacartAdvisory {
  return typeof v === 'string' && (INSTACART_ADVISORIES as readonly string[]).includes(v);
}

/** The structured result of a cart-link mint. `ok:false` carries the edge
 *  function's STABLE error token (`retailer_unavailable`, `wrong_channel`,
 *  `already_ordered`, `upstream_error`, …) so the caller can branch — notably
 *  the OQ-2 `retailer_unavailable` → `fallbackChannel` re-route.
 *
 *  Spec 155 — `ok:true` gained the optional `advisory`. The `ok:false` variant
 *  is UNCHANGED: the function's additive `reason: 'blank_retailer_key'` field on
 *  the 409 arm is a logs/smoke affordance and is deliberately not surfaced. */
export type InstacartCartLinkResult =
  | { ok: true; url: string; expiresAt: string | null; reused: boolean; advisory?: InstacartAdvisory }
  | { ok: false; error: string; fallbackChannel?: OrderChannel; postalCode?: string | null };

/**
 * Mint (or re-open) the Instacart pre-filled cart link for an already-persisted
 * approval. AC-25: this goes through the supabase functions client, NEVER a
 * bare `fetch` — a bare fetch resolves on HTTP 4xx/5xx and would re-introduce
 * the spec-031/032 silent-fake-success regression.
 *
 * `callEdgeFunction` (src/lib/auth.ts) collapses a non-2xx body to a string
 * `error`, which loses `fallbackChannel`. This contract NEEDS that field, so we
 * use the DOCUMENTED exception (CLAUDE.md: "when a caller needs typed data or
 * richer error context, use supabase.functions.invoke the way fetchBreadbotSales
 * does") — same envelope, structured body preserved. The API key lives only in
 * the function's Supabase secret and is never returned or logged (AC-22).
 */
export async function mintInstacartCartLink(
  approvalId: string,
): Promise<InstacartCartLinkResult> {
  return useInflight.getState().track(async (signal) => {
    const { data, error } = await supabase.functions.invoke('instacart-cart-link', {
      body: { approvalId },
      signal,
    });
    if (error) {
      // supabase-js throws `FunctionsHttpError` on ANY non-2xx, and its
      // `context` is the raw `Response` — NOT a parsed body. The documented
      // recovery is `await error.context.json()`
      // (@supabase/functions-js FunctionsClient.js:96). Reading it is
      // load-bearing here: without it the 409 `retailer_unavailable` branch
      // loses `fallbackChannel` and the OQ-2 re-route silently degrades to a
      // raw "non-2xx status code" toast.
      const ctx: any = (error as any).context;
      let body: any = null;
      if (ctx && typeof ctx.json === 'function') {
        body = await ctx.json().catch(() => null);
      } else if (ctx && typeof ctx === 'object') {
        // Defensive: a plain-object context (a relay error, or a stubbed
        // client) still yields its fields.
        body = ctx;
      }
      if (body && typeof body.error === 'string') {
        return {
          ok: false,
          error: body.error,
          fallbackChannel: isOrderChannel(body.fallbackChannel) ? body.fallbackChannel : undefined,
          postalCode: body.postalCode ?? null,
        };
      }
      return { ok: false, error: (error as any)?.message || 'upstream_error' };
    }
    if (!data || data.ok !== true || typeof data.url !== 'string' || !data.url) {
      // A 2xx with no usable url is NOT a success — never fake one (AC-15).
      return {
        ok: false,
        error: typeof data?.error === 'string' ? data.error : 'upstream_error',
        fallbackChannel: isOrderChannel(data?.fallbackChannel) ? data.fallbackChannel : undefined,
        postalCode: data?.postalCode ?? null,
      };
    }
    return {
      ok: true,
      url: data.url,
      expiresAt: data.expiresAt ?? null,
      reused: data.reused === true,
      // Spec 155 — type-guarded, so an unknown token lands as `undefined`.
      advisory: isInstacartAdvisory(data?.advisory) ? data.advisory : undefined,
    };
  }, { kind: 'write', label: 'mintInstacartCartLink' });
}

// ─── AUDIT LOG ───────────────────────────────────────────────────────────
export async function fetchAuditLog(storeId: string, limit = 100): Promise<AuditEvent[]> {
  return useInflight.getState().track(async (signal) => {
    const { data, error } = await supabase
      .from('audit_log')
      .select(`*, actor:profiles!user_id(name, role), store:stores(name)`)
      .eq('store_id', storeId)
      .order('created_at', { ascending: false })
      .limit(limit)
      .abortSignal(signal);
    if (error) throw error;
    return (data || []).map((e: any) => ({
      id: e.id,
      timestamp: new Date(e.created_at).toLocaleString(),
      userId: e.user_id,
      userName: e.actor?.name || '',
      userRole: e.actor?.role || 'user',
      storeId: e.store_id,
      storeName: e.store?.name || '',
      action: e.action,
      detail: e.detail || '',
      itemRef: e.item_ref || '',
      value: e.value || '',
    }));
  }, { kind: 'read', label: 'fetchAuditLog' });
}

export async function addAuditEvent(event: Omit<AuditEvent, 'id'>): Promise<void> {
  return useInflight.getState().track(async (signal) => {
    await supabase.from('audit_log').insert({
      store_id: event.storeId,
      user_id: event.userId,
      action: event.action,
      detail: event.detail,
      item_ref: event.itemRef,
      value: event.value,
    }).abortSignal(signal);
  }, { kind: 'write', label: 'addAuditEvent' });
}

// ─── POS IMPORT ──────────────────────────────────────────────────────────
export async function savePOSImport(
  storeId: string,
  filename: string,
  importedById: string,
  items: { menuItem: string; qtySold: number; revenue: number; recipeId?: string; recipeMapped: boolean }[],
  importDate?: string,
): Promise<void> {
  // importDate is the business date the sales belong to (YYYY-MM-DD). The
  // CSV path leaves it undefined → falls back to today, which is fine since
  // the user uploads current-day reports. Backfill passes an explicit date
  // so `hasPOSImportForDate` can dedup correctly.
  const date = importDate ?? new Date().toISOString().split('T')[0];
  return useInflight.getState().track(async (signal) => {
    const { data, error } = await supabase
      .from('pos_imports')
      .insert({
        store_id: storeId, filename,
        imported_by: importedById,
        import_date: date,
      })
      .select()
      .abortSignal(signal)
      .single();
    if (error) throw error;

    await supabase.from('pos_import_items').insert(
      items.map((item) => ({
        import_id: data.id,
        menu_item: item.menuItem,
        qty_sold: item.qtySold,
        revenue: item.revenue,
        recipe_id: item.recipeId || null,
        recipe_mapped: item.recipeMapped,
      }))
    ).abortSignal(signal);
  }, { kind: 'write', label: 'savePOSImport' });
}

// Dedup check for breadbot backfill: returns true if pos_imports already has
// a row for this (store, date). Uses count+head so supabase returns no row
// payload — just the aggregate count.
export async function hasPOSImportForDate(
  storeId: string,
  date: string,
): Promise<boolean> {
  return useInflight.getState().track(async (signal) => {
    const { count, error } = await supabase
      .from('pos_imports')
      .select('id', { count: 'exact', head: true })
      .eq('store_id', storeId)
      .eq('import_date', date)
      .abortSignal(signal);
    if (error) throw error;
    return (count ?? 0) > 0;
  }, { kind: 'read', label: 'hasPOSImportForDate' });
}

// ─── BREADBOT SALES PROXY ────────────────────────────────────────────────
// Thin client wrapper around the fetch-breadbot-sales edge function. The
// edge function holds the API key server-side and now consumes Breadbot's
// /sales endpoint, which exposes both the raw POS string and Breadbot's
// own canonicalized name (resolved via 159 aliases). The caller maps
// rawItemName → ParsedRow.menuItem so all downstream logic (matchRecipe,
// pos_import_items writes, alias upserts) keeps using the raw POS string
// as it does today; canonical is surfaced as an informational hint only.
export interface BreadbotSalesRow {
  /** Exactly what the POS recorded (e.g. "BIRD & BURIED"). Use this for
   *  matching against pos_recipe_aliases and writing pos_import_items. */
  rawItemName: string;
  /** Breadbot's canonicalized name (e.g. "Chicken Tender Basket"). Display
   *  only — does NOT participate in our recipe matching. */
  canonical: string;
  qtySold: number;
  revenue: number;
}

export interface BreadbotSalesResult {
  rows: BreadbotSalesRow[];
  freshness: any;
  meta: { store_code: string; date: string; endpoint?: string; upstream_row_count: number; collapsed_row_count: number };
}

export async function fetchBreadbotSales(
  storeName: string,
  date: string,
): Promise<BreadbotSalesResult> {
  return useInflight.getState().track(async (signal) => {
    // `supabase.functions.invoke` accepts a `signal: AbortSignal` in its
    // FunctionInvokeOptions (functions-js types.d.ts:110).
    const { data, error } = await supabase.functions.invoke('fetch-breadbot-sales', {
      body: { storeName, date },
      signal,
    });
    if (error) {
      // supabase-js throws FunctionsHttpError with details on the response body.
      // Surface the upstream message when possible so the UI can show it.
      const ctx: any = (error as any).context;
      if (ctx?.error) throw new Error(ctx.error);
      throw error;
    }
    if (data?.error) throw new Error(data.error);
    return {
      rows: data?.rows || [],
      freshness: data?.freshness_by_channel ?? null,
      meta: data?.meta ?? {},
    };
  }, { kind: 'read', label: 'fetchBreadbotSales' });
}

// ─── DELETE INVENTORY ────────────────────────────────────────────────────
export async function deleteInventoryItem(id: string): Promise<void> {
  if (!id || id.length < 10) return; // Skip local temp IDs
  return useInflight.getState().track(async (signal) => {
    await supabase.from('inventory_items').delete().eq('id', id).abortSignal(signal);
  }, { kind: 'write', label: 'deleteInventoryItem' });
}

// ─── UPDATE/DELETE RECIPE ────────────────────────────────────────────────
// Spec 040 P3: signature widened to accept `i18nNames` in the partial. Same
// omit-key-to-skip semantics as the other catalog-level fields.
export async function updateRecipe(
  id: string,
  updates: Partial<Recipe> & { i18nNames?: Record<string, string> },
): Promise<void> {
  return useInflight.getState().track(async (signal) => {
    const dbUpdates: any = {};
    if (updates.menuItem !== undefined) dbUpdates.menu_item = updates.menuItem;
    if (updates.category !== undefined) dbUpdates.category = updates.category;
    if (updates.sellPrice !== undefined) dbUpdates.sell_price = updates.sellPrice;
    // Spec 040 P3: per-locale name overrides for the recipe row. Passing `{}`
    // clears all translations; omitting the field leaves the column untouched.
    if (updates.i18nNames !== undefined) dbUpdates.i18n_names = updates.i18nNames;
    if (Object.keys(dbUpdates).length > 0) {
      await supabase.from('recipes').update(dbUpdates).eq('id', id).abortSignal(signal);
    }
    // Update ingredients if provided
    if (updates.ingredients) {
      await supabase.from('recipe_ingredients').delete().eq('recipe_id', id).abortSignal(signal);
      if (updates.ingredients.length > 0) {
        await supabase.from('recipe_ingredients').insert(
          updates.ingredients.map((ing) => ({
            recipe_id: id, item_id: ing.itemId, quantity: ing.quantity, unit: ing.unit,
          }))
        ).abortSignal(signal);
      }
    }
    // Update prep items if provided
    if (updates.prepItems) {
      await supabase.from('recipe_prep_items').delete().eq('recipe_id', id).abortSignal(signal);
      if (updates.prepItems.length > 0) {
        await supabase.from('recipe_prep_items').insert(
          updates.prepItems.map((p) => ({
            recipe_id: id, prep_recipe_id: p.prepRecipeId, quantity: p.quantity, unit: p.unit,
          }))
        ).abortSignal(signal);
      }
    }
  }, { kind: 'write', label: 'updateRecipe' });
}

export async function deleteRecipe(id: string): Promise<void> {
  return useInflight.getState().track(async (signal) => {
    await supabase.from('recipe_ingredients').delete().eq('recipe_id', id).abortSignal(signal);
    await supabase.from('recipe_prep_items').delete().eq('recipe_id', id).abortSignal(signal);
    await supabase.from('recipes').delete().eq('id', id).abortSignal(signal);
  }, { kind: 'write', label: 'deleteRecipe' });
}

/**
 * Look up recipe rows by menu name across one or more stores.
 * Used by the recipe edit/delete UI to operate on rows that may not
 * be loaded in local Zustand state (single-store view only loads the
 * active store's recipes; this query reaches all stores).
 *
 * Returns `{ id, storeId }` pairs so callers can drive `updateRecipe` /
 * `deleteRecipe` against any store, while preserving each row's
 * `recipe_id` (POS aliases stay intact).
 */
export async function findRecipesByMenuItem(
  menuItem: string,
  storeIds: string[]
): Promise<{ id: string; storeId: string }[]> {
  if (storeIds.length === 0) return [];
  return useInflight.getState().track(async (signal) => {
    const { data, error } = await supabase
      .from('recipes')
      .select('id, store_id')
      .ilike('menu_item', menuItem)
      .in('store_id', storeIds)
      .abortSignal(signal);
    if (error) {
      console.warn('[Supabase] findRecipesByMenuItem', error.message);
      return [];
    }
    return (data || []).map((r: any) => ({ id: r.id, storeId: r.store_id }));
  }, { kind: 'read', label: 'findRecipesByMenuItem' });
}

/**
 * Set the per-user notifications kill switch. The eod-reminder-cron edge
 * function reads `profiles.notifications_enabled` to decide whether to
 * send push or email fallback to a given user. Default is true; flipping
 * to false silences both channels for that user across all their devices.
 *
 * Returns false if the write failed so the caller can roll the UI back.
 */
export async function updateProfileNotifications(
  userId: string,
  enabled: boolean,
): Promise<boolean> {
  return useInflight.getState().track(async (signal) => {
    const { error } = await supabase
      .from('profiles')
      .update({ notifications_enabled: enabled })
      .eq('id', userId)
      .abortSignal(signal);
    if (error) {
      console.warn('[Supabase] updateProfileNotifications:', error.message);
      return false;
    }
    return true;
  }, { kind: 'write', label: 'updateProfileNotifications' });
}

// ─── SIDEBAR LAYOUT (Spec 008) ─────────────────────────────────────────
/**
 * Persist the user's Cmd UI sidebar override list to
 * `profiles.sidebar_layout`. Save-on-done semantics — the caller passes
 * the full override list (or `null` for "reset to default"); we don't do
 * partial writes. Throws on error so the store layer can revert and call
 * `notifyBackendError` per the optimistic-then-revert pattern.
 *
 * Gated by the existing "Users can update own profile" RLS policy on
 * profiles (id = auth.uid()), so a cross-user write is silently 0 rows.
 * See specs/008-sidebar-layout-customization.md §4.
 */
export async function saveSidebarLayout(
  userId: string,
  layout: SidebarLayoutOverride | null,
): Promise<void> {
  return useInflight.getState().track(async (signal) => {
    const { error } = await supabase
      .from('profiles')
      .update({ sidebar_layout: layout })
      .eq('id', userId)
      .abortSignal(signal);
    if (error) throw error;
  }, { kind: 'write', label: 'saveSidebarLayout' });
}

// ─── LOCALE (Spec 038) ─────────────────────────────────────────────────
/**
 * Spec 038: persist the user's preferred chrome language to
 * `profiles.locale`. Throws on error so the store can revert the
 * optimistic mutation per the notifyBackendError pattern.
 *
 * Gated by the existing "Users can update own profile" RLS policy on
 * profiles (id = auth.uid()), so a cross-user write is silently 0 rows.
 * Enum validity is enforced server-side by the `profiles_locale_check`
 * CHECK constraint (en/es/zh-CN); the TS union here is the soft client
 * guard. See specs/038-multi-language-support-p1-chrome.md §4.
 */
export async function saveLocale(
  userId: string,
  locale: 'en' | 'es' | 'zh-CN',
): Promise<void> {
  return useInflight.getState().track(async (signal) => {
    const { error } = await supabase
      .from('profiles')
      .update({ locale })
      .eq('id', userId)
      .abortSignal(signal);
    if (error) throw error;
  }, { kind: 'write', label: 'saveLocale' });
}

// ─── COUNT-SCREEN CUSTOM ORDER (Spec 103) ──────────────────────────────
/**
 * Spec 103 — per-user PRIVATE custom row order for the count screens, backed
 * by the `public.user_count_orders` side table (one row per
 * (user_id, screen, vendor_id), `item_ids` a JSONB ordered array of
 * inventory_items.id). These three helpers are the ADMIN path
 * (EODCountSection, InventoryCountSection); the staff screens use the
 * documented src/screens/staff/ direct-`supabase` carve-out with a parallel
 * helper that imports the same pure `applyCountOrder`/`firstUncounted` from
 * `./countOrder` (design §5).
 *
 * The row maps to a single field the screen needs — the ordered id array — so
 * there is no mapItem-style camelCase object: the read returns a plain
 * `string[]` (or `null` when no row exists → default view). The order is a VIEW
 * concern only; it is NEVER the submission source (AC-9) — `applyCountOrder`
 * (pure, in ./countOrder) re-points only the render list and the gate's "first"
 * resolution.
 *
 * Gated by the owner-scoped RLS on user_count_orders
 * (auth.uid() = user_id; migration 20260630000500). Every query also pins
 * `.eq('user_id', userId)` so a cross-user write is silently 0 rows
 * (defense-in-depth; the policy already blocks it).
 *
 * vendorId distinguishes the two surface families (design §1 / OQ-1):
 *   • 'admin-eod' / 'staff-eod'        → per-vendor (pass the vendor id);
 *   • 'admin-inventory' / 'staff-weekly' → per-surface (pass null).
 * PostgREST distinguishes `.eq('vendor_id', v)` from `.is('vendor_id', null)`
 * (`.eq` against null does not match), so the read/delete branch on vendorId,
 * and the upsert uses the matching partial-unique conflict target (§1.2).
 */

/**
 * READ (on screen open / vendor change). Returns the saved ordered id array,
 * or `null` when no row exists (→ the screen renders its default order).
 *
 * `kind: 'read'`. A zero-row result is NOT an error — it is the
 * no-custom-order state. The caller falls back to the default order on a
 * genuine error too (AC-7: the screen still renders; the order just isn't
 * applied), surfacing via its existing notifyBackendError path.
 */
export async function fetchCountOrder(
  userId: string,
  screen: CountOrderScreen,
  vendorId: string | null,
): Promise<string[] | null> {
  return useInflight.getState().track(async (signal) => {
    let query = supabase
      .from('user_count_orders')
      .select('item_ids')
      .eq('user_id', userId)
      .eq('screen', screen);
    // PostgREST: `.eq('vendor_id', null)` would NOT match a NULL row — the
    // no-vendor surfaces (Inventory/Weekly) must use `.is(..., null)`.
    query = vendorId === null
      ? query.is('vendor_id', null)
      : query.eq('vendor_id', vendorId);
    const { data, error } = await query.abortSignal(signal).maybeSingle();
    if (error) throw error;
    // item_ids is a JSONB array of strings; default to null (no saved order).
    const ids = (data?.item_ids ?? null) as string[] | null;
    return ids;
  }, { kind: 'read', label: 'fetchCountOrder' });
}

/**
 * WRITE (persist-on-drop). Persists the FULL ordered array for one
 * (user, screen, vendor?) key as a delete-then-insert. Throws on error so the
 * section can revert the optimistic on-screen order and call notifyBackendError
 * (AC-6).
 *
 * NOT an upsert: PostgREST's `.upsert({ onConflict })` cannot target the two
 * PARTIAL unique indexes (design §1.2) — it can't supply their WHERE predicate,
 * so it 42P10s on both the vendor and no-vendor branches. So delete the one
 * (user, screen, vendor?) row then insert the new array; the two partial indexes
 * remain as the duplicate guard. There is no UPDATE leg, so `updated_at` is set
 * on the insert only. The two calls are NOT atomic: if the section unmounts
 * mid-drop the threaded abort signal can reject the insert after the delete has
 * committed, leaving the row ABSENT (not reverted) — the next open re-reads truth
 * and the next drop re-saves the full array. Acceptable for a private per-user
 * view preference.
 */
export async function saveCountOrder(
  userId: string,
  screen: CountOrderScreen,
  vendorId: string | null,
  itemIds: string[],
): Promise<void> {
  return useInflight.getState().track(async (signal) => {
    // PostgREST `.upsert({ onConflict })` CANNOT target a PARTIAL unique index —
    // it can't supply the index's WHERE predicate, so it 42P10s on both the
    // (user_id, screen) and (user_id, screen, vendor_id) branches. Persist as a
    // delete-then-insert for the one (user, screen, vendor?) key; the two
    // partial unique indexes stay as the duplicate guard. Not atomic across the
    // two PostgREST calls, but this is a private per-user VIEW preference — a
    // torn write just means the next drop re-saves (and the section reverts +
    // notifies on a thrown error, AC-6).
    let del = supabase
      .from('user_count_orders')
      .delete()
      .eq('user_id', userId)
      .eq('screen', screen);
    del = vendorId === null ? del.is('vendor_id', null) : del.eq('vendor_id', vendorId);
    const { error: delErr } = await del.abortSignal(signal);
    if (delErr) throw delErr;
    const { error: insErr } = await supabase
      .from('user_count_orders')
      .insert({
        user_id: userId,
        screen,
        vendor_id: vendorId,
        item_ids: itemIds,
        updated_at: new Date().toISOString(),
      })
      .abortSignal(signal);
    if (insErr) throw insErr;
  }, { kind: 'write', label: 'saveCountOrder' });
}

/**
 * RESET (per-screen "reset to default order"). Deletes the one
 * (user, screen, vendor?) row so the screen falls back to its default view
 * (AC-4 / AC-8). Throws on error so the section can surface notifyBackendError.
 * Touches ONLY this key — the other three screen keys are untouched.
 */
export async function resetCountOrder(
  userId: string,
  screen: CountOrderScreen,
  vendorId: string | null,
): Promise<void> {
  return useInflight.getState().track(async (signal) => {
    let query = supabase
      .from('user_count_orders')
      .delete()
      .eq('user_id', userId)
      .eq('screen', screen);
    query = vendorId === null
      ? query.is('vendor_id', null)
      : query.eq('vendor_id', vendorId);
    const { error } = await query.abortSignal(signal);
    if (error) throw error;
  }, { kind: 'write', label: 'resetCountOrder' });
}

// ─── NAMED STORE-SHARED WEEKLY LAYOUTS (Spec 110) ──────────────────────
/**
 * Spec 110 — named, store-SHARED layouts for the two WEEKLY count surfaces
 * (admin "Weekly count" section = 'admin-inventory'; staff Weekly =
 * 'staff-weekly'), backed by the `public.store_count_layouts` table. Up to THREE
 * named layouts per store, as ONE shared set both Weekly surfaces read. This is
 * the deliberate DIVERGENCE from the spec-103 `user_count_orders` model above:
 * layouts are store-SCOPED and SHARED (not per-user/owner-private), READABLE by
 * any store member (auth_can_see_store, AC-3) and WRITABLE only by privileged
 * callers (auth_is_privileged, OQ-1 / AC-3b) — the write gate is server-side
 * (RLS + the SECURITY DEFINER RPCs), not UI hiding.
 *
 * READS go through PostgREST on the table (RLS SELECT gate). WRITES
 * (create / overwrite / rename / delete) go through three SECURITY DEFINER RPCs
 * that co-locate the role gate, the store gate, and the atomic 3-cap (design §0
 * / §4). The three write helpers mirror `demoteProfileToUser` (a `track()`-
 * wrapped `.rpc(...).abortSignal(signal)` that throws the PostgREST error on
 * refusal so the section reverts + notifyBackendError). RPC arg names are the
 * snake_case `p_*` params (PostgREST passes the JS object keys verbatim as named
 * args). These are the ADMIN path (InventoryCountSection); the staff Weekly
 * screen READS via the documented src/screens/staff/ direct-`supabase` carve-out
 * (src/screens/staff/lib/countLayouts.ts) and has NO write helper (staff cannot
 * write — OQ-1).
 *
 * Error mapping (from the RPCs): non-privileged / non-member / null caller → 403
 * ('forbidden'); missing-or-empty-or-overlong name / bad item_ids / 4th create
 * ('layout limit reached') → 400; overwrite/rename/delete of a non-existent id →
 * 404 ('layout not found'). Concurrency is whole-row last-write-wins by
 * updated_at (AC-7) — no optimistic version check.
 */
export type StoreCountLayout = {
  id: string;
  name: string;
  itemIds: string[]; // from item_ids jsonb array
  position: number; // from position smallint (1..3)
  updatedAt: string; // from updated_at (ISO)
};

/** snake→camel for a store_count_layouts row (item_ids → itemIds, updated_at →
 *  updatedAt). item_ids is a JSONB array of strings; default to [] defensively. */
function mapStoreCountLayout(row: {
  id: string;
  name: string;
  item_ids: unknown;
  position: number;
  updated_at: string;
}): StoreCountLayout {
  return {
    id: row.id,
    name: row.name,
    itemIds: (row.item_ids ?? []) as string[],
    position: row.position,
    updatedAt: row.updated_at,
  };
}

/**
 * LIST (PostgREST SELECT; read). Returns the store's 0–3 layouts ordered by
 * `position` (the stable left-to-right pill order). RLS scopes to store members
 * (auth_can_see_store); a non-member or an empty store yields 0 rows → `[]` (not
 * an error — the pill row shows Default only). Each row snake→camel via
 * mapStoreCountLayout.
 */
export async function fetchStoreCountLayouts(
  storeId: string,
): Promise<StoreCountLayout[]> {
  return useInflight.getState().track(async (signal) => {
    const { data, error } = await supabase
      .from('store_count_layouts')
      .select('id,name,item_ids,position,updated_at')
      .eq('store_id', storeId)
      .order('position')
      .abortSignal(signal);
    if (error) throw error;
    return (data ?? []).map(mapStoreCountLayout);
  }, { kind: 'read', label: 'fetchStoreCountLayouts' });
}

/**
 * CREATE-OR-OVERWRITE (RPC save_store_count_layout; write). `layoutId` null →
 * CREATE (the server assigns the lowest free slot and enforces the atomic 3-cap;
 * a 4th create throws 'layout limit reached' → 400); non-null → OVERWRITE that
 * layout's name + item_ids (keeps its slot; last-write-wins, AC-7). Returns the
 * created/overwritten id. Throws the PostgREST error on refusal (403/400/404) so
 * the section reverts its optimistic local list + notifyBackendError.
 */
export async function saveStoreCountLayout(
  storeId: string,
  name: string,
  itemIds: string[],
  layoutId?: string | null,
): Promise<string> {
  return useInflight.getState().track(async (signal) => {
    const { data, error } = await supabase
      .rpc('save_store_count_layout', {
        p_store_id: storeId,
        p_name: name,
        p_item_ids: itemIds,
        p_layout_id: layoutId ?? null,
      })
      .abortSignal(signal);
    if (error) throw error;
    return data as string;
  }, { kind: 'write', label: 'saveStoreCountLayout' });
}

/**
 * RENAME (RPC rename_store_count_layout; write). Updates the layout's `name`
 * (item_ids unchanged, AC-6). Returns the id. Throws on refusal (403/400/404).
 */
export async function renameStoreCountLayout(
  layoutId: string,
  name: string,
): Promise<string> {
  return useInflight.getState().track(async (signal) => {
    const { data, error } = await supabase
      .rpc('rename_store_count_layout', {
        p_layout_id: layoutId,
        p_name: name,
      })
      .abortSignal(signal);
    if (error) throw error;
    return data as string;
  }, { kind: 'write', label: 'renameStoreCountLayout' });
}

/**
 * DELETE (RPC delete_store_count_layout; write). Removes the layout row. Returns
 * the deleted id (so the section knows which pill to drop). Throws on refusal
 * (403/404). A staff screen that had this layout selected falls back to Default
 * on its next fetch — a client render concern, no server action.
 */
export async function deleteStoreCountLayout(
  layoutId: string,
): Promise<string> {
  return useInflight.getState().track(async (signal) => {
    const { data, error } = await supabase
      .rpc('delete_store_count_layout', { p_layout_id: layoutId })
      .abortSignal(signal);
    if (error) throw error;
    return data as string;
  }, { kind: 'write', label: 'deleteStoreCountLayout' });
}

// ─── COUNT-SCREEN SAVE-DRAFT + RESUME (Spec 106) ───────────────────────
/**
 * Spec 106 — per-user PRIVATE resumable DRAFT for the two count screens,
 * backed by the `public.user_count_drafts` side table (one row per
 * (user_id, screen, store_id); `payload` an opaque JSONB blob whose shape is
 * owned by the pure serializers in `./countDrafts`, `saved_at` the
 * client-stamped whole-draft last-write-wins key). These three helpers are the
 * ADMIN path (InventoryCountSection); the staff Weekly screen uses the
 * documented src/screens/staff/ direct-`supabase` carve-out with a parallel
 * helper that re-exports the same pure `./countDrafts` module (design §5 / §6).
 *
 * A draft is resumable scratch ONLY — saving one NEVER writes current_stock /
 * inventory_items and NEVER produces a history row (AC-9). The row envelope is
 * camelCased inline (payload stays raw; the serializer owns its shape) — no
 * mapItem-scale entity.
 *
 * Gated by the owner-scoped RLS on user_count_drafts
 * (auth.uid() = user_id; migration 20260703000000), NO admin/super_admin
 * bypass. Every query also pins `.eq('user_id', userId)` so a cross-user
 * read/delete is silently 0 rows and a cross-user upsert is 42501
 * (defense-in-depth; the policy already blocks it).
 *
 * PERSIST IS A PLAIN UPSERT (design §4, the deliberate divergence from spec
 * 103): the FULL `unique (user_id, screen, store_id)` constraint (all three
 * columns NOT NULL — no NULL-vendor branch) IS a valid ON CONFLICT target, so
 * `saveCountDraft` uses `.upsert({ onConflict: 'user_id,screen,store_id' })`
 * — NOT the spec-103 delete-then-insert (that was forced by spec 103's two
 * PARTIAL indexes, which a `.upsert` can't target → 42P10).
 */

/** The camelCase row envelope the admin screen consumes. `payload` stays as the
 *  raw JSONB object (the pure serializer in ./countDrafts owns its shape); only
 *  the envelope is camelCased (saved_at → savedAt). */
export type CountDraftRow = {
  payload: Record<string, unknown>;
  savedAt: string; // ISO-8601, client-stamped (saved_at)
};

/**
 * READ (on screen open). Returns the draft row or `null` when no draft exists
 * for the (user, screen, store) slot (the no-draft state — NOT an error).
 * `kind: 'read'`. On a genuine error the caller degrades to "no draft" and the
 * form renders fresh (AC-5 restore is best-effort; a failed fetch must not
 * block the count) — surfacing via its existing notifyBackendError path.
 */
export async function fetchCountDraft(
  userId: string,
  screen: CountOrderScreen,
  storeId: string,
): Promise<CountDraftRow | null> {
  return useInflight.getState().track(async (signal) => {
    const { data, error } = await supabase
      .from('user_count_drafts')
      .select('payload, saved_at')
      .eq('user_id', userId)
      .eq('screen', screen)
      .eq('store_id', storeId)
      .abortSignal(signal)
      .maybeSingle();
    if (error) throw error;
    if (!data) return null;
    // Camel-case the envelope inline (no mapItem). payload is opaque JSONB.
    return {
      payload: (data.payload ?? {}) as Record<string, unknown>,
      savedAt: data.saved_at as string,
    };
  }, { kind: 'read', label: 'fetchCountDraft' });
}

/**
 * SAVE (upsert whole-draft, design §4). Replaces the one (user, screen, store)
 * slot with the given payload as a plain `.upsert` on the FULL unique
 * constraint (whole-draft overwrite, AC-4). `kind: 'write'`. Throws on error so
 * the section can revert + notifyBackendError.
 *
 * `savedAt` is minted by the CALLER at Save time (design §9) and passed
 * through UNCHANGED so the SAME stamp lands on both the server row and the
 * device-local copy — that is what makes the reconcile equal-tie a true
 * "already synced" no-op rather than a spurious push. The helper does NOT mint
 * `saved_at` itself. `updated_at` is set to a fresh server-audit timestamp on
 * the upsert, but the AUTHORITATIVE ordering value is the caller's `savedAt`
 * (the reconcile never reads updated_at).
 *
 * MUST use `onConflict: 'user_id,screen,store_id'` (matching the constraint
 * columns) — a mismatched or omitted onConflict would 42P10 or duplicate.
 */
export async function saveCountDraft(
  userId: string,
  screen: CountOrderScreen,
  storeId: string,
  payload: Record<string, unknown>,
  savedAt: string,
): Promise<void> {
  return useInflight.getState().track(async (signal) => {
    const { error } = await supabase
      .from('user_count_drafts')
      .upsert(
        {
          user_id: userId,
          screen,
          store_id: storeId,
          payload,
          saved_at: savedAt,
          updated_at: new Date().toISOString(),
        },
        { onConflict: 'user_id,screen,store_id' },
      )
      .abortSignal(signal);
    if (error) throw error;
  }, { kind: 'write', label: 'saveCountDraft' });
}

/**
 * DELETE the one (user, screen, store) slot. Used by both Discard (AC-7) and
 * the successful-Submit cleanup (AC-8). `kind: 'write'`. Throws on error so the
 * section can surface notifyBackendError. Touches ONLY this slot.
 */
export async function deleteCountDraft(
  userId: string,
  screen: CountOrderScreen,
  storeId: string,
): Promise<void> {
  return useInflight.getState().track(async (signal) => {
    const { error } = await supabase
      .from('user_count_drafts')
      .delete()
      .eq('user_id', userId)
      .eq('screen', screen)
      .eq('store_id', storeId)
      .abortSignal(signal);
    if (error) throw error;
  }, { kind: 'write', label: 'deleteCountDraft' });
}

// ─── TRANSLATE-ON-SAVE (Spec 040) ─────────────────────────────────────
/**
 * Spec 040 P3b — invoke the `translate-on-save` edge function to auto-fill
 * per-locale name suggestions for an entity (ingredient / recipe / prep /
 * category). The edge function gates on `requireAdminCaller` server-side
 * and returns DeepL-backed translations for the requested target locales.
 *
 * Envelope shape matches `callEdgeFunction` from src/lib/auth.ts —
 * `{ data, error }`. The caller (form layer) decides whether to surface
 * the error as a toast or quietly fall through to manual-override entry.
 *
 * Partial-success is allowed: if DeepL returns a translation for `es` but
 * not `zh-CN`, the returned `translations` object carries only `es`. The
 * form fills the succeeded fields and leaves the others as manual-override-
 * only. Whole-call failure (e.g. DEEPL_API_KEY unset, all locales failed,
 * network error) surfaces as a non-null `error` per the standard envelope.
 *
 * Edge function signature (architect §4):
 *   POST /functions/v1/translate-on-save
 *   { text: string, sourceLocale: 'en', targetLocales: ('es' | 'zh-CN')[] }
 *   → 200 { translations: { es?, 'zh-CN'? } }
 *   → 400 / 401 / 403 / 503 { error: '...' }
 *
 * One-time operator step required before this works:
 *   supabase secrets set DEEPL_API_KEY=<key-from-deepl-pro-signup>
 */
export async function translateOnSave(
  text: string,
  targetLocales: Array<'es' | 'zh-CN'>,
  signal?: AbortSignal,
): Promise<{
  data: { translations: { es?: string; 'zh-CN'?: string } } | null;
  error: string | null;
}> {
  // Spec 055 §3 / spec line 64 — edge-function calls made directly via
  // `callEdgeFunction` are excluded from the global counter in v1. This
  // helper additionally threads the caller's own `signal` verbatim into
  // fetch (Spec 040 — debounce-cancel contract); wrapping it in `track()`
  // would either fork the signal (breaking the verbatim contract) or
  // need a Promise.race shim that complicates the abort semantics. Keep
  // the existing untracked behavior; the form's 600ms debounce already
  // protects against runaway in-flight calls.
  return callEdgeFunction(
    'translate-on-save',
    { text, sourceLocale: 'en', targetLocales },
    { signal },
  );
}

// ─── i18n_names PARTIAL-UPDATE HELPERS (Spec 040 P3b) ─────────────────────
// Per architect design §5, the form's translation suggestion can arrive
// AFTER the save returns (600ms debounce + ~200ms DeepL + an in-flight
// race with the Save click). Rather than re-issuing a whole-row UPDATE
// when the suggestion lands, each entity has a dedicated partial-update
// helper that touches ONLY i18n_names. Pairs with `setCatalogI18nNames`
// etc. on the useStore slice (frontend-developer's lane).
//
// Categories are keyed by `name` (not `id`) per the existing two-arg
// rename helpers; the *I18n helpers stick to that convention.

/** Patch `catalog_ingredients.i18n_names` by catalog id (brand-wide write —
 *  every store sees the new translations on the next render). RLS:
 *  privileged-write per spec 026/027. */
export async function updateCatalogIngredientI18n(
  catalogId: string,
  i18nNames: Record<string, string>,
): Promise<void> {
  return useInflight.getState().track(async (signal) => {
    const { error } = await supabase
      .from('catalog_ingredients')
      .update({ i18n_names: i18nNames })
      .eq('id', catalogId)
      .abortSignal(signal);
    if (error) throw error;
  }, { kind: 'write', label: 'updateCatalogIngredientI18n' });
}

/** Patch `recipes.i18n_names` by recipe id. Brand-scoped row; the existing
 *  privileged-write policy covers the new column. */
export async function updateRecipeI18n(
  recipeId: string,
  i18nNames: Record<string, string>,
): Promise<void> {
  return useInflight.getState().track(async (signal) => {
    const { error } = await supabase
      .from('recipes')
      .update({ i18n_names: i18nNames })
      .eq('id', recipeId)
      .abortSignal(signal);
    if (error) throw error;
  }, { kind: 'write', label: 'updateRecipeI18n' });
}

/** Patch `prep_recipes.i18n_names` by prep recipe id. The versioning model
 *  for prep_recipes (see updatePrepRecipeVersioned) treats versions as
 *  immutable historical snapshots — this helper writes to the SPECIFIC row
 *  identified by `id`. Callers driving translations on the current version
 *  pass the `is_current=true` row's id. */
export async function updatePrepRecipeI18n(
  prepId: string,
  i18nNames: Record<string, string>,
): Promise<void> {
  return useInflight.getState().track(async (signal) => {
    const { error } = await supabase
      .from('prep_recipes')
      .update({ i18n_names: i18nNames })
      .eq('id', prepId)
      .abortSignal(signal);
    if (error) throw error;
  }, { kind: 'write', label: 'updatePrepRecipeI18n' });
}

/** Patch `recipe_categories.i18n_names` by category name. Global-scope row
 *  (no brand_id / store_id); RLS is "Admins can write categories." */
export async function updateRecipeCategoryI18n(
  name: string,
  i18nNames: Record<string, string>,
): Promise<void> {
  return useInflight.getState().track(async (signal) => {
    const { error } = await supabase
      .from('recipe_categories')
      .update({ i18n_names: i18nNames })
      .eq('name', name)
      .abortSignal(signal);
    if (error) throw error;
  }, { kind: 'write', label: 'updateRecipeCategoryI18n' });
}

/** Patch `ingredient_categories.i18n_names` by category name. Global-scope
 *  row; RLS is the spec-004 four-policy split (admin-gated writes). */
export async function updateIngredientCategoryI18n(
  name: string,
  i18nNames: Record<string, string>,
): Promise<void> {
  return useInflight.getState().track(async (signal) => {
    const { error } = await supabase
      .from('ingredient_categories')
      .update({ i18n_names: i18nNames })
      .eq('name', name)
      .abortSignal(signal);
    if (error) throw error;
  }, { kind: 'write', label: 'updateIngredientCategoryI18n' });
}

// ─── PREP RECIPES ───────────────────────────────────────────────────────
/**
 * Brand-level prep recipes after the catalog refactor. brandId param is
 * required for current versions (`is_current=true`); old non-current
 * versions still carry brandId set during Phase 2 backfill.
 *
 * For raw ingredients (type='raw'), itemId in the returned model is the
 * catalog_ingredients.id (brand-shared). For sub-recipe references
 * (type='prep'), itemId is the prep_recipes.id.
 */
export async function fetchPrepRecipes(brandId?: string): Promise<any[]> {
  // Load ALL versions, not just is_current=true. Existing recipes may
  // reference an older prep_recipes.id (created before a version bump);
  // without those rows the cost calc returns $0. The resolver in
  // useStore.getPrepRecipe walks parent_id lineage to find the current
  // version when a recipe still points at a stale id. Section list views
  // filter to is_current=true in-memory so the UI doesn't change.
  return useInflight.getState().track(async (signal) => {
  let query = supabase
    .from('prep_recipes')
    .select(`*,
      prep_recipe_ingredients!prep_recipe_ingredients_prep_recipe_id_fkey(*,
        catalog:catalog_ingredients(id, name, unit)
      )`);
  if (brandId) query = query.eq('brand_id', brandId);
  const { data, error } = await query.abortSignal(signal);
  if (error) throw error;
  const recipes = (data || []).map((pr: any) => ({
    id: pr.id,
    name: pr.name,
    category: pr.category || '',
    yieldQuantity: pr.yield_quantity || 0,
    yieldUnit: pr.yield_unit || '',
    notes: pr.notes || '',
    brandId: pr.brand_id,
    storeId: pr.brand_id, // back-compat
    createdBy: '',
    createdAt: pr.created_at ? new Date(pr.created_at).toLocaleDateString() : '',
    version: pr.version || 1,
    isCurrent: pr.is_current !== false,
    parentId: pr.parent_id || undefined,
    ingredients: (pr.prep_recipe_ingredients || []).map((i: any) => {
      const isPrep = (i.type || 'raw') === 'prep';
      return {
        // For 'prep': sub_recipe_id (a prep_recipes.id).
        // For 'raw': catalog_id (catalog_ingredients.id).
        itemId: isPrep ? i.sub_recipe_id : i.catalog_id,
        itemName: isPrep
          ? (i.sub_recipe_id || '')
          : (i.catalog?.name || ''),
        quantity: i.quantity,
        unit: i.unit || i.catalog?.unit || '',
        baseQuantity: i.base_quantity || 0,
        baseUnit: i.base_unit || 'g',
        type: i.type || 'raw',
      };
    }),
    // Spec 040 P3: per-locale name overrides on the prep recipe row.
    // Canonical English is in `name` above; JSONB shape {"es"?, "zh-CN"?}.
    i18nNames: (pr.i18n_names ?? {}) as Record<string, string>,
  }));
  // Resolve sub-recipe names from the loaded recipes
  const nameMap = new Map(recipes.map((r: any) => [r.id, r.name]));
  for (const r of recipes) {
    for (const ing of r.ingredients) {
      if (ing.type === 'prep' && ing.itemId) {
        ing.itemName = nameMap.get(ing.itemId) || '[Sub-recipe]';
      }
    }
  }
  return recipes;
  }, { kind: 'read', label: 'fetchPrepRecipes' });
}

export async function fetchPrepRecipesByName(
  name: string,
  brandId?: string,
): Promise<{ id: string; brandId: string }[]> {
  return useInflight.getState().track(async (signal) => {
    let query = supabase
      .from('prep_recipes')
      .select('id, brand_id')
      .ilike('name', name.replace(/[%_]/g, '\\$&'))
      .eq('is_current', true);
    if (brandId) query = query.eq('brand_id', brandId);
    const { data, error } = await query.abortSignal(signal);
    if (error) throw error;
    return (data || []).map((r: any) => ({ id: r.id, brandId: r.brand_id }));
  }, { kind: 'read', label: 'fetchPrepRecipesByName' });
}

export async function createPrepRecipe(recipe: any): Promise<string> {
  const brandId = recipe.brandId || recipe.storeId;
  if (!brandId || brandId.length < 10) throw new Error('Invalid brand ID');

  return useInflight.getState().track(async (signal) => {
    // SELECT-then-INSERT-OR-UPDATE pattern. PostgREST .upsert() with
    // onConflict can't target a partial functional index
    // (prep_recipes_brand_name_current_unique uses lower(name) WHERE
    // is_current=true), so we look up an existing current row by name
    // first and route to updatePrepRecipeVersioned when found. This
    // makes "save same name twice" idempotent at the app layer too,
    // not just at the DB.
    //
    // Inner fetchPrepRecipesByName / updatePrepRecipeVersioned calls
    // open their own `track()` increments — the outer wrapper still
    // owns timer/abort lifecycle for the createPrepRecipe scope.
    const existing = await fetchPrepRecipesByName(recipe.name, brandId).catch(() => []);
    if (existing.length > 0) {
      return updatePrepRecipeVersioned(existing[0].id, recipe);
    }

    const { data, error } = await supabase
      .from('prep_recipes')
      .insert({
        name: recipe.name,
        category: recipe.category,
        yield_quantity: recipe.yieldQuantity,
        yield_unit: recipe.yieldUnit,
        notes: recipe.notes,
        brand_id: brandId,
        version: 1,
        is_current: true,
        // Spec 040 P3: per-locale name overrides on the prep recipe row.
        // Falls back to `{}` so the column lands at its default when the
        // caller doesn't pass translations.
        i18n_names: recipe.i18nNames ?? {},
      })
      .select().abortSignal(signal).single();
    if (error) throw error;
    // raw ingredients carry catalog_id (brand-level); prep ingredients
    // carry sub_recipe_id. The legacy item_id column was dropped in Phase 3.
    const validIngs = (recipe.ingredients || []).filter((i: any) => i.itemId && i.itemId.length > 10);
    if (validIngs.length > 0) {
      await supabase.from('prep_recipe_ingredients').insert(
        validIngs.map((i: any) => {
          const isPrep = (i.type || 'raw') === 'prep';
          return {
            prep_recipe_id: data.id,
            catalog_id: isPrep ? null : i.itemId,
            sub_recipe_id: isPrep ? i.itemId : null,
            type: i.type || 'raw',
            quantity: i.quantity, unit: i.unit,
            base_quantity: i.baseQuantity || 0, base_unit: i.baseUnit || 'g',
          };
        })
      ).abortSignal(signal);
    }
    return data.id;
  }, { kind: 'write', label: 'createPrepRecipe' });
}

export async function deletePrepRecipe(id: string): Promise<void> {
  return useInflight.getState().track(async (signal) => {
    await supabase.from('prep_recipe_ingredients').delete().eq('prep_recipe_id', id).abortSignal(signal);
    await supabase.from('prep_recipes').delete().eq('id', id).abortSignal(signal);
  }, { kind: 'write', label: 'deletePrepRecipe' });
}

// ─── UPDATE/DELETE VENDOR ───────────────────────────────────────────────
export async function updateVendor(id: string, updates: Partial<Vendor>): Promise<void> {
  return useInflight.getState().track(async (signal) => {
    const dbUpdates: any = {};
    if (updates.name !== undefined) dbUpdates.name = updates.name;
    if (updates.contactName !== undefined) dbUpdates.contact_name = updates.contactName;
    if (updates.phone !== undefined) dbUpdates.phone = updates.phone;
    if (updates.email !== undefined) dbUpdates.email = updates.email;
    // account_number was previously dropped here — editing "Account #" in the
    // form silently didn't persist on UPDATE (worked on CREATE). Fixed 2026-07
    // (CUSTOMER NUMBER for the US Foods import file reuses this column). Empty
    // string clears it.
    if (updates.accountNumber !== undefined) dbUpdates.account_number = updates.accountNumber || null;
    if (updates.leadTimeDays !== undefined) dbUpdates.lead_time_days = updates.leadTimeDays;
    // Pass the empty string through too so an admin can clear a previously-set cutoff.
    if (updates.orderCutoffTime !== undefined) dbUpdates.order_cutoff_time = updates.orderCutoffTime || null;
    if (updates.eodDeadlineTime !== undefined) dbUpdates.eod_deadline_time = updates.eodDeadlineTime || null;
    if (updates.orderUnit !== undefined) dbUpdates.order_unit = updates.orderUnit;
    // Spec 131 — extension-ordering opt-in + order page URL. The flag is a plain
    // boolean; order_page_url empty string clears (→ null).
    if (updates.extensionOrdering !== undefined) dbUpdates.extension_ordering = updates.extensionOrdering;
    if (updates.orderPageUrl !== undefined) dbUpdates.order_page_url = updates.orderPageUrl || null;
    // Spec 149 (AC-14) — order channel + Instacart retailer slug. Empty string /
    // an unrecognized literal clears (→ null), which returns the vendor to the
    // extension-flag-driven resolution (R-3). The DB CHECK constraint is the
    // second belt; this guard keeps a stray form value from ever reaching it.
    if (updates.orderChannel !== undefined)
      dbUpdates.order_channel = isOrderChannel(updates.orderChannel) ? updates.orderChannel : null;
    if (updates.instacartRetailerKey !== undefined)
      dbUpdates.instacart_retailer_key = updates.instacartRetailerKey?.trim() || null;
    // 2026-07 — vendor import-order file fields. Empty string clears (→ null)
    // so an admin can un-set the format / header values.
    if (updates.orderImportFormat !== undefined) dbUpdates.order_import_format = updates.orderImportFormat || null;
    if (updates.importDistributorNumber !== undefined) dbUpdates.import_distributor_number = updates.importDistributorNumber || null;
    if (updates.importDepartment !== undefined) dbUpdates.import_department = updates.importDepartment || null;
    // Per-store customer-number map. Empty map clears (→ null).
    if (updates.importCustomerNumbers !== undefined)
      dbUpdates.import_customer_numbers =
        Object.keys(updates.importCustomerNumbers).length > 0 ? updates.importCustomerNumbers : null;
    // Delivery days + categories ARE editable in VendorFormDrawer but were
    // previously dropped here — a silent data-loss bug on vendor edit (the
    // save appeared to succeed but neither field persisted). Thread them
    // through as the direct string[] the columns expect (mirrors createVendor),
    // omit-key-to-skip like the rest.
    if (updates.deliveryDays !== undefined) dbUpdates.delivery_days = updates.deliveryDays;
    if (updates.categories !== undefined) dbUpdates.categories = updates.categories;
    // Throw on a backend error so the store slice's optimistic-then-revert +
    // notifyBackendError contract actually fires — matching updateStore /
    // createVendor. Previously the error was swallowed, so a failed write
    // resolved as success and the UI reported "Saved" while nothing persisted
    // (the same silent-data-loss class the delivery_days/categories comment
    // above documents). 2026-07.
    const { error } = await supabase.from('vendors').update(dbUpdates).eq('id', id).abortSignal(signal);
    if (error) throw error;
  }, { kind: 'write', label: 'updateVendor' });
}

export async function deleteVendor(id: string): Promise<void> {
  return useInflight.getState().track(async (signal) => {
    await supabase.from('vendors').delete().eq('id', id).abortSignal(signal);
  }, { kind: 'write', label: 'deleteVendor' });
}

// ─── RECIPE CATEGORIES ──────────────────────────────────────────────────
// Spec 040 P3: the categories slice shape widens from `string[]` to
// `Array<{ name; i18nNames }>`. The architect's design §7 ("Categories
// shape upgrade") flagged this as the load-bearing fan-out to the frontend
// dev — every existing `.map((c) => c)` site that consumed a string now
// gets an object. Co-located write helpers accept an optional `i18nNames`
// param so the form can persist translations alongside the canonical name.
//
// Categories are keyed by `name` (not `id`) in this codebase. The legacy
// updateRecipeCategory(oldName, newName) two-arg signature is preserved
// (it's only used for renames). A new optional 3rd arg threads i18nNames
// — additive so existing call sites keep working unchanged.
export async function fetchRecipeCategories(): Promise<
  Array<{ name: string; i18nNames: Record<string, string> }>
> {
  return useInflight.getState().track(async (signal) => {
    const { data } = await supabase
      .from('recipe_categories')
      .select('name, i18n_names')
      .order('created_at')
      .abortSignal(signal);
    return (data || []).map((c: any) => ({
      name: c.name,
      i18nNames: (c.i18n_names ?? {}) as Record<string, string>,
    }));
  }, { kind: 'read', label: 'fetchRecipeCategories' });
}

// Spec 040 P3: optional `i18nNames` param. Omitting it INSERTs with the
// column default `{}` so existing callers (un-updated frontend) keep
// working. Passing a populated object lands translations atomically with
// the canonical English name on the first save.
export async function addRecipeCategory(
  name: string,
  i18nNames?: Record<string, string>,
): Promise<void> {
  return useInflight.getState().track(async (signal) => {
    await supabase
      .from('recipe_categories')
      .insert({ name, i18n_names: i18nNames ?? {} })
      .abortSignal(signal);
  }, { kind: 'write', label: 'addRecipeCategory' });
}

// Spec 040 P3: optional `i18nNames` param. When passed, the JSONB column is
// rewritten alongside the rename in one statement (still not atomic across
// the rename + translation update because PostgREST is single-row-per-call,
// but the same posture as the pre-spec rename was non-atomic).
export async function updateRecipeCategory(
  oldName: string,
  newName: string,
  i18nNames?: Record<string, string>,
): Promise<void> {
  return useInflight.getState().track(async (signal) => {
    const dbUpdates: any = { name: newName };
    if (i18nNames !== undefined) dbUpdates.i18n_names = i18nNames;
    await supabase
      .from('recipe_categories')
      .update(dbUpdates)
      .eq('name', oldName)
      .abortSignal(signal);
  }, { kind: 'write', label: 'updateRecipeCategory' });
}

export async function deleteRecipeCategory(name: string): Promise<void> {
  return useInflight.getState().track(async (signal) => {
    await supabase
      .from('recipe_categories')
      .delete()
      .eq('name', name)
      .abortSignal(signal);
  }, { kind: 'write', label: 'deleteRecipeCategory' });
}

// ─── INGREDIENT CONVERSIONS ─────────────────────────────────────────────
// Conversions are brand-level — one row per catalog ingredient + purchase
// unit. The TS field name stays `inventoryItemId` for back-compat;
// semantically it's a catalog id.
export async function fetchIngredientConversions(catalogId?: string): Promise<IngredientConversion[]> {
  return useInflight.getState().track(async (signal) => {
    let query = supabase.from('ingredient_conversions').select('*');
    if (catalogId) query = query.eq('catalog_id', catalogId);
    const { data, error } = await query.abortSignal(signal);
    if (error) throw error;
    return (data || []).map((c: any) => ({
      id: c.id,
      inventoryItemId: c.catalog_id,
      purchaseUnit: c.purchase_unit,
      baseUnit: c.base_unit,
      conversionFactor: c.conversion_factor,
      netYieldPct: c.net_yield_pct,
    }));
  }, { kind: 'read', label: 'fetchIngredientConversions' });
}

export async function upsertIngredientConversion(conv: Omit<IngredientConversion, 'id'>): Promise<void> {
  // Conversions are brand-level after Phase 3: keyed by (catalog_id,
  // purchase_unit). The TS field name `inventoryItemId` is kept for
  // back-compat but the value passed is a catalog_ingredients.id.
  return useInflight.getState().track(async (signal) => {
    await supabase.from('ingredient_conversions').upsert({
      catalog_id: conv.inventoryItemId,
      purchase_unit: conv.purchaseUnit,
      base_unit: conv.baseUnit,
      conversion_factor: conv.conversionFactor,
      net_yield_pct: conv.netYieldPct,
    }, { onConflict: 'catalog_id,purchase_unit' }).abortSignal(signal);
  }, { kind: 'write', label: 'upsertIngredientConversion' });
}

// ─── Spec 004: explicit insert / update / delete for the conversions tab ──
// The existing `upsertIngredientConversion` above stays as-is for callers
// that don't need the saved row back. The functions below give the new
// CatalogConversionsTab write UI the row id (for optimistic-then-revert
// reconciliation) and a per-id update/delete path.
//
// Writes use `catalog_id` exclusively. The legacy `inventory_item_id`
// column was dropped post-P3 (probe-confirmed 2026-05-07); the TS field
// name `inventoryItemId` is preserved for back-compat with the rest of
// the codebase but the value passed IS a catalog_ingredients.id.

/** Insert a brand-new conversion. Returns the saved row mapped to the
 *  same camelCase shape as `fetchIngredientConversions` so optimistic
 *  callers can swap the temp id for the real one. */
export async function createIngredientConversion(
  conv: Omit<IngredientConversion, 'id'>,
): Promise<IngredientConversion> {
  return useInflight.getState().track(async (signal) => {
    const { data, error } = await supabase
      .from('ingredient_conversions')
      .insert({
        catalog_id: conv.inventoryItemId,
        purchase_unit: conv.purchaseUnit,
        base_unit: conv.baseUnit,
        conversion_factor: conv.conversionFactor,
        net_yield_pct: conv.netYieldPct,
      })
      .select()
      .abortSignal(signal)
      .single();
    if (error) throw error;
    return {
      id: data.id,
      inventoryItemId: data.catalog_id,
      purchaseUnit: data.purchase_unit,
      baseUnit: data.base_unit,
      conversionFactor: data.conversion_factor,
      netYieldPct: data.net_yield_pct,
    };
  }, { kind: 'write', label: 'createIngredientConversion' });
}

/** Update an existing conversion by id. Used by the inline edit UI on
 *  CatalogConversionsTab — purchase_unit / base_unit / factor / yield. */
export async function updateIngredientConversion(
  id: string,
  patch: Partial<Pick<IngredientConversion, 'purchaseUnit' | 'baseUnit' | 'conversionFactor' | 'netYieldPct'>>,
): Promise<IngredientConversion> {
  return useInflight.getState().track(async (signal) => {
    const row: Record<string, unknown> = {};
    if (patch.purchaseUnit !== undefined) row.purchase_unit = patch.purchaseUnit;
    if (patch.baseUnit !== undefined) row.base_unit = patch.baseUnit;
    if (patch.conversionFactor !== undefined) row.conversion_factor = patch.conversionFactor;
    if (patch.netYieldPct !== undefined) row.net_yield_pct = patch.netYieldPct;
    const { data, error } = await supabase
      .from('ingredient_conversions')
      .update(row)
      .eq('id', id)
      .select()
      .abortSignal(signal)
      .single();
    if (error) throw error;
    return {
      id: data.id,
      inventoryItemId: data.catalog_id,
      purchaseUnit: data.purchase_unit,
      baseUnit: data.base_unit,
      conversionFactor: data.conversion_factor,
      netYieldPct: data.net_yield_pct,
    };
  }, { kind: 'write', label: 'updateIngredientConversion' });
}

/** Delete a conversion row by id. Used by the row-level "delete" action
 *  on the conversions tab. */
export async function deleteIngredientConversion(id: string): Promise<void> {
  return useInflight.getState().track(async (signal) => {
    const { error } = await supabase
      .from('ingredient_conversions')
      .delete()
      .eq('id', id)
      .abortSignal(signal);
    if (error) throw error;
  }, { kind: 'write', label: 'deleteIngredientConversion' });
}

// ─── VERSIONED PREP RECIPE UPDATE ───────────────────────────────────────
export async function updatePrepRecipeVersioned(id: string, updates: any): Promise<string> {
  return useInflight.getState().track(async (signal) => {
    // 1. Mark current version as not current
    await supabase.from('prep_recipes').update({ is_current: false }).eq('id', id).abortSignal(signal);

    // 2. Get the parent_id (or use current id as parent if it's the original)
    const { data: current } = await supabase
      .from('prep_recipes')
      .select('parent_id')
      .eq('id', id)
      .abortSignal(signal)
      .single();
    const parentId = current?.parent_id || id;

    // 3. Get current version number
    const { data: versions } = await supabase
      .from('prep_recipes')
      .select('version')
      .or(`id.eq.${parentId},parent_id.eq.${parentId}`)
      .order('version', { ascending: false })
      .limit(1)
      .abortSignal(signal);
    const nextVersion = (versions?.[0]?.version || 1) + 1;

    // 4. Create new version
    const brandId = updates.brandId || updates.storeId;
    const { data: newRecipe, error } = await supabase
      .from('prep_recipes')
      .insert({
        name: updates.name,
        category: updates.category,
        yield_quantity: updates.yieldQuantity,
        yield_unit: updates.yieldUnit,
        notes: updates.notes,
        brand_id: brandId,
        version: nextVersion,
        is_current: true,
        parent_id: parentId,
        // Spec 040 P3: carry per-locale name overrides into the new version.
        // Versions are immutable historical snapshots in this codebase, so
        // each version preserves its own translation set. Falls back to `{}`
        // when the caller didn't pass i18nNames.
        i18n_names: updates.i18nNames ?? {},
      })
      .select()
      .abortSignal(signal)
      .single();
    if (error) throw error;

    // 5. Insert ingredients with base units (catalog_id only — Phase 3
    // dropped the legacy item_id column).
    if (updates.ingredients?.length > 0) {
      const validIngs = updates.ingredients.filter((i: any) => i.itemId && i.itemId.length > 10);
      if (validIngs.length > 0) {
        await supabase.from('prep_recipe_ingredients').insert(
          validIngs.map((i: any) => {
            const isPrep = (i.type || 'raw') === 'prep';
            return {
              prep_recipe_id: newRecipe.id,
              catalog_id: isPrep ? null : i.itemId,
              sub_recipe_id: isPrep ? i.itemId : null,
              type: i.type || 'raw',
              quantity: i.quantity,
              unit: i.unit,
              base_quantity: i.baseQuantity || 0,
              base_unit: i.baseUnit || 'g',
            };
          })
        ).abortSignal(signal);
      }
    }

    return newRecipe.id;
  }, { kind: 'write', label: 'updatePrepRecipeVersioned' });
}

// ─── INGREDIENT CATEGORIES ──────────────────────────────────────────────
// Spec 040 P3: same shape upgrade as recipe categories (see comment above
// fetchRecipeCategories). Co-located write helpers accept an optional
// `i18nNames` so the form can land translations alongside the canonical
// English name in one save.
export async function fetchIngredientCategories(): Promise<
  Array<{ name: string; i18nNames: Record<string, string> }>
> {
  return useInflight.getState().track(async (signal) => {
    const { data } = await supabase
      .from('ingredient_categories')
      .select('name, i18n_names')
      .order('created_at')
      .abortSignal(signal);
    return (data || []).map((c: any) => ({
      name: c.name,
      i18nNames: (c.i18n_names ?? {}) as Record<string, string>,
    }));
  }, { kind: 'read', label: 'fetchIngredientCategories' });
}

export async function addIngredientCategory(
  name: string,
  i18nNames?: Record<string, string>,
): Promise<void> {
  return useInflight.getState().track(async (signal) => {
    await supabase
      .from('ingredient_categories')
      .insert({ name, i18n_names: i18nNames ?? {} })
      .abortSignal(signal);
  }, { kind: 'write', label: 'addIngredientCategory' });
}

export async function updateIngredientCategory(
  oldName: string,
  newName: string,
  i18nNames?: Record<string, string>,
): Promise<void> {
  return useInflight.getState().track(async (signal) => {
    const dbUpdates: any = { name: newName };
    if (i18nNames !== undefined) dbUpdates.i18n_names = i18nNames;
    await supabase
      .from('ingredient_categories')
      .update(dbUpdates)
      .eq('name', oldName)
      .abortSignal(signal);
  }, { kind: 'write', label: 'updateIngredientCategory' });
}

export async function deleteIngredientCategory(name: string): Promise<void> {
  return useInflight.getState().track(async (signal) => {
    await supabase
      .from('ingredient_categories')
      .delete()
      .eq('name', name)
      .abortSignal(signal);
  }, { kind: 'write', label: 'deleteIngredientCategory' });
}

// ─── POS RECIPE ALIASES ─────────────────────────────────────────────────
// Persistent (pos_name → recipe_id) mappings keyed per store. The matcher
// (src/utils/recipeMatch.ts) consults these before fuzzy logic so confirmed
// imports never re-fuzzy-match the same POS string.
export type PosRecipeAlias = {
  pos_name: string;
  recipe_id: string;
  store_id: string | null;
};

export async function fetchPosRecipeAliases(storeId: string): Promise<PosRecipeAlias[]> {
  return useInflight.getState().track(async (signal) => {
    const { data, error } = await supabase
      .from('pos_recipe_aliases')
      .select('pos_name, recipe_id, store_id')
      .or(`store_id.eq.${storeId},store_id.is.null`)
      .abortSignal(signal);
    if (error) {
      console.warn('[Supabase] fetchPosRecipeAliases:', error.message);
      return [];
    }
    return (data || []) as PosRecipeAlias[];
  }, { kind: 'read', label: 'fetchPosRecipeAliases' });
}

export async function upsertPosRecipeAliases(
  rows: { posName: string; recipeId: string; storeId: string }[],
): Promise<void> {
  if (rows.length === 0) return;
  return useInflight.getState().track(async (signal) => {
    const payload = rows.map((r) => ({
      pos_name: r.posName.trim(),
      recipe_id: r.recipeId,
      store_id: r.storeId,
      last_used_at: new Date().toISOString(),
    }));
    const { error } = await supabase
      .from('pos_recipe_aliases')
      .upsert(payload, { onConflict: 'pos_name,store_id' })
      .abortSignal(signal);
    if (error) console.warn('[Supabase] upsertPosRecipeAliases:', error.message);
  }, { kind: 'write', label: 'upsertPosRecipeAliases' });
}

// Spec 015 — delete a single store-scoped alias by (pos_name, store_id).
// Unlike upsertPosRecipeAliases above, this throws on error so the store
// action's optimistic-revert branch can fire. Filtering on store_id is
// load-bearing: it prevents accidentally deleting a global alias
// (store_id IS NULL) of the same pos_name when removing a store-scoped one.
export async function deletePosRecipeAlias(
  storeId: string,
  posName: string,
): Promise<void> {
  return useInflight.getState().track(async (signal) => {
    const { error } = await supabase
      .from('pos_recipe_aliases')
      .delete()
      .eq('store_id', storeId)
      .eq('pos_name', posName.trim())
      .abortSignal(signal);
    if (error) {
      console.warn('[Supabase] deletePosRecipeAlias:', error.message);
      throw error;
    }
  }, { kind: 'write', label: 'deletePosRecipeAlias' });
}

// Past unmapped pos_import_items grouped by menu_item, for the review section
// in POSImportScreen. Last 30 days, current store only.
export async function fetchUnmappedPosImports(storeId: string): Promise<{ menu_item: string; count: number }[]> {
  const since = new Date(Date.now() - 30 * 24 * 60 * 60 * 1000).toISOString().slice(0, 10);
  return useInflight.getState().track(async (signal) => {
    const { data, error } = await supabase
      .from('pos_import_items')
      .select('menu_item, pos_imports!inner(store_id, import_date)')
      .eq('recipe_mapped', false)
      .eq('pos_imports.store_id', storeId)
      .gte('pos_imports.import_date', since)
      .abortSignal(signal);
    if (error) {
      console.warn('[Supabase] fetchUnmappedPosImports:', error.message);
      return [];
    }
    const counts = new Map<string, number>();
    for (const row of (data || []) as any[]) {
      const name = (row.menu_item || '').trim();
      if (!name) continue;
      counts.set(name, (counts.get(name) || 0) + 1);
    }
    return Array.from(counts.entries())
      .map(([menu_item, count]) => ({ menu_item, count }))
      .sort((a, b) => b.count - a.count);
  }, { kind: 'read', label: 'fetchUnmappedPosImports' });
}

// Retroactively map past unmapped pos_import_items rows to a recipe. v1 fixes
// only the display flag — does NOT deduct inventory (user can re-import the
// affected day if stock adjustment is needed).
export async function applyAliasToPastImports(
  storeId: string,
  posName: string,
  recipeId: string,
): Promise<number> {
  const since = new Date(Date.now() - 30 * 24 * 60 * 60 * 1000).toISOString().slice(0, 10);
  return useInflight.getState().track(async (signal) => {
    const { data: imports, error: impErr } = await supabase
      .from('pos_imports').select('id')
      .eq('store_id', storeId)
      .gte('import_date', since)
      .abortSignal(signal);
    if (impErr || !imports || imports.length === 0) return 0;
    const importIds = imports.map((i: any) => i.id);
    const { error: updErr, count } = await supabase
      .from('pos_import_items')
      .update({ recipe_id: recipeId, recipe_mapped: true }, { count: 'exact' })
      .ilike('menu_item', posName)
      .eq('recipe_mapped', false)
      .in('import_id', importIds)
      .abortSignal(signal);
    if (updErr) {
      console.warn('[Supabase] applyAliasToPastImports:', updErr.message);
      return 0;
    }
    return count || 0;
  }, { kind: 'write', label: 'applyAliasToPastImports' });
}

// ─── REPORT DEFINITIONS ──────────────────────────────────────────────────
// Saved reports created from the + NEW REPORT modal in the cmd theme.
// Templates are hardcoded in client code; this just persists the user's
// instances (name + template + scope + params).

import type { ReportDefinition } from '../types';

const mapReportRow = (r: any): ReportDefinition => ({
  id: r.id,
  storeId: r.store_id,
  templateId: r.template_id,
  name: r.name,
  scope: r.scope || undefined,
  params: r.params || {},
  createdBy: r.created_by || undefined,
  createdAt: r.created_at,
});

export async function fetchSavedReports(storeId: string): Promise<ReportDefinition[]> {
  return useInflight.getState().track(async (signal) => {
    const { data, error } = await supabase
      .from('report_definitions')
      .select('id, store_id, template_id, name, scope, params, created_by, created_at')
      .eq('store_id', storeId)
      .order('created_at', { ascending: false })
      .abortSignal(signal);
    if (error) { console.warn('[Supabase] fetchSavedReports:', error.message); return []; }
    return (data || []).map(mapReportRow);
  }, { kind: 'read', label: 'fetchSavedReports' });
}

export async function createReportDefinition(
  rep: Omit<ReportDefinition, 'id' | 'createdAt'>,
): Promise<ReportDefinition | null> {
  return useInflight.getState().track(async (signal) => {
    const { data, error } = await supabase
      .from('report_definitions')
      .insert({
        store_id: rep.storeId,
        template_id: rep.templateId,
        name: rep.name,
        scope: rep.scope || null,
        params: rep.params || {},
        created_by: rep.createdBy || null,
      })
      .select()
      .abortSignal(signal)
      .single();
    if (error) { console.warn('[Supabase] createReportDefinition:', error.message); return null; }
    return mapReportRow(data);
  }, { kind: 'write', label: 'createReportDefinition' });
}

export async function deleteReportDefinition(id: string): Promise<void> {
  if (!id || id.length < 10) return;
  return useInflight.getState().track(async (signal) => {
    const { error } = await supabase
      .from('report_definitions')
      .delete()
      .eq('id', id)
      .abortSignal(signal);
    if (error) console.warn('[Supabase] deleteReportDefinition:', error.message);
  }, { kind: 'write', label: 'deleteReportDefinition' });
}

// ─── REPORT RUNS (Spec 016 — REPORTS-1) ─────────────────────────────────
// Append-only history of report executions. `runReport` calls the dispatcher
// RPC then persists the resulting envelope; `fetchLatestRun` reads the most
// recent row matching the saved-definition or ad-hoc key.
import type { ReportRun, ReportRunOutput } from '../types';

const mapReportRunRow = (r: any): ReportRun => ({
  id: r.id,
  definitionId: r.definition_id || null,
  templateId: r.template_id,
  storeId: r.store_id,
  params: (r.params as Record<string, unknown>) || {},
  output: (r.output as ReportRunOutput | null) || null,
  status: r.status,
  errorMessage: r.error_message || null,
  ranAt: r.ran_at,
  ranBy: r.ran_by || null,
});

/**
 * Spec 016 — execute the dispatcher RPC for `templateId` against `storeId`,
 * then persist the resulting envelope to `report_runs`. Returns the
 * persisted row mapped to camelCase. Throws on either RPC OR insert
 * failure so the caller (store action) can route through
 * `notifyBackendError`.
 *
 * The envelope's `_status === 'not_implemented'` is NOT a runner error —
 * the dispatcher uses it to flag templates whose runner hasn't been wired
 * yet. Status is recorded as `'ok'`; the detail frame branches on
 * `_status` to render the "Runner coming soon" placeholder.
 *
 * Spec 016 follow-up (`20260510130000_report_runs_consistency.sql`):
 * - `ran_by` is intentionally NOT included in the INSERT. The column has a
 *   `default auth.uid()`, so the server populates it from the caller's
 *   JWT. This closes the audit-trail-forgery High flagged by the
 *   security-auditor — the client can no longer lie about who ran the
 *   report.
 * - When the dispatcher RPC errors, we sanitize `rpcError.message` before
 *   persisting. The deliberate `Not authorized for store …` raise stays
 *   verbatim (it's intentional auth feedback the user can act on);
 *   anything else becomes a generic copy and the raw error is logged via
 *   `console.warn`. This prevents PostgrestError text (constraint names,
 *   table names, hint fragments) from leaking into a row that any
 *   store-member can read once REPORTS-2/3 lands real RPCs.
 *
 * Spec 017 (REPORTS-2) — `overrideParams` lets callers shadow the saved
 * `params` for this run only (e.g. the chip-dropdown in
 * `ReportDetailFrame` letting the user change the date range without
 * saving it back to the definition). When set, the override is merged
 * FLAT over `params` (`{ ...params, ...overrideParams }`) and the merged
 * object is BOTH sent to the dispatcher AND persisted to the
 * `report_runs.params` column. The persisted value reflects what was
 * actually computed, so the audit trail is honest. The saved
 * `ReportDefinition.params` is unchanged — that's the store action's
 * concern, not this helper's.
 */
export async function runReport(args: {
  definitionId?: string | null;
  templateId: string;
  storeId: string;
  params?: Record<string, unknown>;
  /** Spec 017 — per-run shadow of `params`. See JSDoc above. */
  overrideParams?: Record<string, unknown>;
}): Promise<ReportRun> {
  const baseParams = args.params || {};
  // Flat merge: override keys win. Persisting the merged object means the
  // audit trail shows what was actually computed for this run; the saved
  // definition's params (passed in as `args.params`) is untouched.
  const params = args.overrideParams
    ? { ...baseParams, ...args.overrideParams }
    : baseParams;
  return useInflight.getState().track(async (signal) => {
    const { data: envelope, error: rpcError } = await supabase.rpc('report_run', {
      p_template_id: args.templateId,
      p_store_id: args.storeId,
      p_params: params,
    }).abortSignal(signal);

    let output: ReportRunOutput | null;
    let status: 'ok' | 'error';
    let errorMessage: string | null;
    if (rpcError) {
      output = { kpis: [], columns: [], rows: [], series: null };
      status = 'error';
      // Sanitize before persisting. The deliberate 'Not authorized for
      // store …' raise from the dispatcher is intentional and useful; any
      // other Postgres error text could leak schema details to every
      // store-member who reads the row.
      const rawMessage = rpcError.message || '';
      if (rawMessage.startsWith('Not authorized')) {
        errorMessage = rawMessage;
      } else if (rawMessage.startsWith('Custom SQL')) {
        // Spec 037 — the report_run_custom runner's sanitization wall
        // already produces caller-safe strings (the seven §5 mapped
        // messages plus the 'Custom SQL requires admin privilege' gate
        // raise). Pass through verbatim so the user gets actionable
        // feedback instead of the generic "Run failed" toast.
        errorMessage = rawMessage;
      } else {
        console.warn('[Supabase] runReport RPC failed:', rpcError);
        errorMessage = 'Run failed — check server logs';
      }
    } else {
      output = (envelope as ReportRunOutput) || { kpis: [], columns: [], rows: [], series: null };
      status = 'ok';
      errorMessage = null;
    }

    const { data: inserted, error: insertError } = await supabase
      .from('report_runs')
      .insert({
        definition_id: args.definitionId || null,
        template_id: args.templateId,
        store_id: args.storeId,
        params,
        output,
        status,
        error_message: errorMessage,
        // ran_by is server-populated from `default auth.uid()`. Do not pass
        // it from the client — that would let a misbehaving caller forge
        // the audit trail.
      })
      .select('id, definition_id, template_id, store_id, params, output, status, error_message, ran_at, ran_by')
      .abortSignal(signal)
      .single();
    if (insertError) {
      // Don't swallow — the caller's notifyBackendError needs to surface this
      // to the user; otherwise we'd silently lose the run row.
      throw insertError;
    }
    return mapReportRunRow(inserted);
  }, { kind: 'write', label: 'runReport' });
}

/**
 * Spec 016 — most recent run for either a saved definition (preferred) or
 * an ad-hoc `(storeId, templateId)` key. Returns `null` when no rows
 * exist; the detail frame interprets that as the "No runs yet" empty
 * state. Errors are swallowed to a `console.warn` because a missing run
 * is not user-facing.
 */
export async function fetchLatestRun(args: {
  definitionId?: string | null;
  templateId?: string;
  /** Required for the ad-hoc branch (`definitionId` null + `templateId`
   *  set). Not needed when `definitionId` is set since the saved
   *  definition's id is globally unique. */
  storeId?: string;
}): Promise<ReportRun | null> {
  return useInflight.getState().track(async (signal) => {
    let query = supabase
      .from('report_runs')
      .select('id, definition_id, template_id, store_id, params, output, status, error_message, ran_at, ran_by')
      .order('ran_at', { ascending: false })
      .limit(1);

    if (args.definitionId) {
      query = query.eq('definition_id', args.definitionId);
    } else if (args.templateId && args.storeId) {
      // Ad-hoc branch: scope by (store, template) and explicitly exclude
      // saved-definition rows so we don't pick up a different user's saved
      // run that happens to share `(store_id, template_id)`.
      query = query
        .eq('store_id', args.storeId)
        .eq('template_id', args.templateId)
        .is('definition_id', null);
    } else {
      console.warn('[Supabase] fetchLatestRun: must pass definitionId, or templateId+storeId');
      return null;
    }

    const { data, error } = await query.abortSignal(signal);
    if (error) {
      console.warn('[Supabase] fetchLatestRun:', error.message);
      return null;
    }
    if (!data || data.length === 0) return null;
    return mapReportRunRow(data[0]);
  }, { kind: 'read', label: 'fetchLatestRun' });
}

// ─── REORDER LIST (Spec 021) ────────────────────────────────────────────
/**
 * Spec 021 — vendor-grouped reorder suggestions for `storeId`. Calls the
 * server-side `report_reorder_list(p_store_id, p_params)` RPC, which
 * joins eod_submissions + eod_entries + inventory_items +
 * catalog_ingredients + vendors + order_schedule + POS/recipe usage and
 * returns one envelope per call. See spec 021 §5 for the SQL shape.
 *
 * `asOfDate` — optional YYYY-MM-DD override (the A7 date picker). When
 * omitted, the RPC defaults to the server's `current_date` (UTC). The
 * frontend should pass the store-local "today" string to avoid the
 * UTC-vs-store-tz edge case (same caveat as the variance/cogs runners).
 *
 * Errors bubble up; callers wrap with `notifyBackendError` (or in this
 * spec's case the store slice swallows to `reorderError` for the UI to
 * render a non-toast error pane).
 */
export async function fetchReorderSuggestions(
  storeId: string,
  asOfDate?: string,
): Promise<ReorderPayload> {
  const params: Record<string, unknown> = {};
  if (asOfDate) params.as_of_date = asOfDate;
  // Spec (2026-07) — the admin Reorder mirrors staff: a "Needs to Order"
  // (below par) + "Have enough stock" (at/above par) split. include_stocked
  // surfaces the at/above-par items too (each carries a `needs_order` flag).
  params.include_stocked = true;

  return useInflight.getState().track(async (signal) => {
    const { data, error } = await supabase.rpc('report_reorder_list', {
      p_store_id: storeId,
      p_params: params,
    }).abortSignal(signal);

    if (error) {
      // Don't swallow — caller decides whether to surface as a toast or an
      // in-section error pane. Matches the reports trilogy pattern.
      throw error;
    }

    const envelope = (data || {}) as any;
    const vendors: ReorderVendor[] = Array.isArray(envelope.vendors)
      ? envelope.vendors.map((v: any) => mapReorderVendor(v))
      : [];
    const kpis = envelope.kpis || {};
    return {
      asOfDate: envelope.as_of_date || asOfDate || '',
      vendors,
      kpis: {
        vendorCount: Number(kpis.vendor_count ?? 0),
        itemCount: Number(kpis.item_count ?? 0),
        totalEstimatedCost: Number(kpis.total_estimated_cost ?? 0),
        eodSourcedVendorCount: Number(kpis.eod_sourced_vendor_count ?? 0),
        stockFallbackVendorCount: Number(kpis.stock_fallback_vendor_count ?? 0),
      },
      warnings: Array.isArray(envelope._warnings)
        ? envelope._warnings.map((w: any) => ({
            code: String(w?.code ?? ''),
            message: String(w?.message ?? ''),
          }))
        : [],
    };
  }, { kind: 'read', label: 'fetchReorderSuggestions' });
}

function mapReorderVendor(v: any): ReorderVendor {
  const items: ReorderItem[] = Array.isArray(v?.items)
    ? v.items.map((it: any) => ({
        itemId: String(it?.item_id ?? ''),
        itemName: String(it?.item_name ?? ''),
        // 2026-07 — surface the RPC's per-item i18n_names so localized
        // downloads (CSV/PDF) can render item names in the active locale.
        // Spec 100 originally left this English-only for the admin path; the
        // localized-exports change populates it. Inert for the on-screen admin
        // UI (which resolves names via the inventory slice). `{}` when absent.
        i18nNames: (it?.i18n_names ?? {}),
        unit: String(it?.unit ?? ''),
        onHand: Number(it?.on_hand ?? 0),
        pendingPoQty: Number(it?.pending_po_qty ?? 0),
        parLevel: Number(it?.par_level ?? 0),
        usageForecasted: Number(it?.usage_forecasted ?? 0),
        parReplacement: Number(it?.par_replacement ?? 0),
        suggestedQty: Number(it?.suggested_qty ?? 0),
        costPerUnit: Number(it?.cost_per_unit ?? 0),
        estimatedCost: Number(it?.estimated_cost ?? 0),
        // Spec (2026-07) — below-par flag from the RPC (include_stocked). Absent
        // → true so a below-par-only payload defaults every row to needs-order.
        needsOrder: it?.needs_order == null ? true : Boolean(it.needs_order),
        // Spec 088 — case-based ordering fields (additive on the report's
        // per-item JSON). `case_qty` is always present (1 = no case size);
        // `suggested_cases` is null when caseQty <= 1; `suggested_units` is
        // the server's ordered base-unit total (falls back to suggested_qty).
        caseQty: Number(it?.case_qty ?? 1),
        suggestedCases: it?.suggested_cases == null ? null : Number(it.suggested_cases),
        suggestedUnits: Number(it?.suggested_units ?? it?.suggested_qty ?? 0),
        flags: Array.isArray(it?.flags) ? it.flags.map((f: any) => String(f)) : [],
        // Spec 102 (OQ-1) — coincident-schedule "also from N" hint. Additive
        // keys on the per-item report object (envelope shape unchanged); 0/[]
        // for a single-vendor item so existing cards render exactly as before.
        // `also_from_vendors` already excludes THIS card's vendor server-side.
        otherVendorCount: Number(it?.other_vendor_count ?? 0),
        alsoFromVendors: Array.isArray(it?.also_from_vendors)
          ? it.also_from_vendors.map((av: any) => ({
              vendorId: String(av?.vendor_id ?? ''),
              vendorName: String(av?.vendor_name ?? ''),
            }))
          : [],
        // Spec 201 (R5) — primary-wins hint. Non-empty ONLY on the primary
        // vendor's row on a coincident order-out day: the coincident vendors
        // whose cards gave this item up. `[]` everywhere else, and when absent
        // (pre-201 server). The diagnostic keys `item_on_hand_source` /
        // `on_hand_borrowed_from` are deliberately NOT mapped (design §7).
        yieldedFromVendors: Array.isArray(it?.yielded_from_vendors)
          ? it.yielded_from_vendors.map((yv: any) => ({
              vendorId: String(yv?.vendor_id ?? ''),
              vendorName: String(yv?.vendor_name ?? ''),
            }))
          : [],
      }))
    : [];
  const source: OnHandSource = v?.on_hand_source === 'stock' ? 'stock' : 'eod';
  return {
    vendorId: String(v?.vendor_id ?? ''),
    vendorName: String(v?.vendor_name ?? ''),
    scheduleKnown: Boolean(v?.schedule_known ?? false),
    nextDeliveryDate: String(v?.next_delivery_date ?? ''),
    daysUntilNextDelivery: Number(v?.days_until_next_delivery ?? 0),
    onHandSource: source,
    eodSubmittedAt: v?.eod_submitted_at ? String(v.eod_submitted_at) : null,
    items,
    vendorTotalCost: Number(v?.vendor_total_cost ?? 0),
    // Spec 123 — per-vendor "PO CREATED" signal from the RPC. TRUE when a
    // non-cancelled purchase_orders row exists for (store, this vendor, the
    // reorder list's as-of/reference date). Absent → false (older envelope /
    // below-par-only path shows "+ CREATE PO").
    hasPo: Boolean(v?.has_po ?? false),
  };
}

// ─── PRIMARY-VENDOR SWITCH (Spec 201) ───────────────────────────────────
/**
 * Spec 201 R7 — make `vendorId` the item's primary vendor at the item's store
 * (this store only). Calls the SECURITY INVOKER RPC
 * `set_item_primary_vendor(p_item_id, p_vendor_id, p_as_of_date)` (migration
 * 20261118120100), which runs the spec 124 demote-first order atomically —
 * demote the old `is_primary` link, promote the new one, mirror
 * `inventory_items.vendor_id` — after its guards: privileged only (42501),
 * store visibility (42501), vendor linked (P0001), and the 3c refusal when the
 * item is already on a non-cancelled PO for (store, current primary,
 * `asOfDate`) (P0001, message contains
 * `item is on an open order for the current primary vendor`).
 *
 * Already primary → `changed: false` with no writes.
 *
 * Errors are thrown RAW (the PostgREST error object) so the store action can
 * read `.message` and tell the 3c refusal apart from other failures.
 */
export async function setItemPrimaryVendor(
  itemId: string,
  vendorId: string,
  asOfDate: string,
): Promise<{ changed: boolean; previousVendorId: string | null; vendorId: string }> {
  return useInflight.getState().track(async (signal) => {
    const { data, error } = await supabase.rpc('set_item_primary_vendor', {
      p_item_id: itemId,
      p_vendor_id: vendorId,
      p_as_of_date: asOfDate,
    }).abortSignal(signal);

    if (error) throw error;

    const row = (data || {}) as any;
    return {
      changed: Boolean(row.changed),
      previousVendorId: row.previous_vendor_id == null ? null : String(row.previous_vendor_id),
      vendorId: String(row.vendor_id ?? vendorId),
    };
  }, { kind: 'write', label: 'setItemPrimaryVendor' });
}

/**
 * Spec 201 (3c) — the client pre-check run BEFORE the switch confirm: is the
 * item already on a non-cancelled purchase order for (store, vendor,
 * reference date)? Same keying as `report_reorder_list`'s `has_po` (and the
 * RPC's server-side backstop in `set_item_primary_vendor` step 7). FILL CART
 * drafts are included — `upsertVendorDraftOrder` writes `reference_date`.
 *
 * Throws on error (the caller fails closed: no confirm, no write).
 */
export async function isItemOnOpenOrder(params: {
  storeId: string;
  itemId: string;
  vendorId: string;
  referenceDate: string;
}): Promise<boolean> {
  const { storeId, itemId, vendorId, referenceDate } = params;
  return useInflight.getState().track(async (signal) => {
    const { data, error } = await supabase
      .from('po_items')
      .select('id, purchase_orders!inner(id)')
      .eq('item_id', itemId)
      .eq('purchase_orders.store_id', storeId)
      .eq('purchase_orders.vendor_id', vendorId)
      .eq('purchase_orders.reference_date', referenceDate)
      .neq('purchase_orders.status', 'cancelled')
      .limit(1)
      .abortSignal(signal);

    if (error) throw error;
    return Array.isArray(data) && data.length > 0;
  }, { kind: 'read', label: 'isItemOnOpenOrder' });
}

// ─── COUNTED-ON-HAND REORDER (Spec 105) ─────────────────────────────────
/**
 * Spec 105 — reorder math for a CALLER-SUPPLIED counted on-hand map, used by
 * the inventory-count history detail's below-par inline suggestion. Calls the
 * server-side `report_reorder_for_counted_onhand(p_store_id, p_on_hand, p_params)`
 * RPC (migration 20260702000000), which copies `report_reorder_list`'s
 * forecast/case/delivery CTEs verbatim but reads on-hand from the supplied
 * `{ itemId → countedTotal }` map and returns a FLAT item-keyed array (no
 * vendor grouping, no `$`/cost fields).
 *
 * The suggestion mixes this record's HISTORICAL counted on-hand with LIVE
 * usage-forecast + LIVE delivery timing ("what you'd order right now given
 * this count") — the FE caption surfaces both bases. `daysUntil` is the item's
 * SOONEST vendor.
 *
 * Returns a `Record<itemId, CountedReorderItem>` (NOT an array) so the detail
 * render loop can do `byItem[e.itemId]` per row without an O(entries × items)
 * scan. An item present in the request but ABSENT from the response means
 * "nothing to reorder" (`suggested_qty < 0.001` collapse) — the caller renders
 * the red par dot without a suggestion.
 *
 * `asOfDate` — optional YYYY-MM-DD override; the FE passes the store-local
 * "today" so the live forecast/timing is correct across time zones (same
 * contract as `fetchReorderSuggestions`). When omitted the RPC defaults to the
 * server's `current_date` (UTC).
 *
 * This is a READ. On error the caller degrades gracefully (the par ✓/red dot
 * needs no backend) rather than toast-spamming — so errors bubble up for the
 * caller's `.catch`, they are not swallowed here.
 */
export async function fetchReorderForCountedOnHand(
  storeId: string,
  onHandByItemId: Record<string, number>,   // { itemId: countedTotal }
  asOfDate?: string,
): Promise<Record<string, CountedReorderItem>> {
  const params: Record<string, unknown> = {};
  if (asOfDate) params.as_of_date = asOfDate;

  return useInflight.getState().track(async (signal) => {
    const { data, error } = await supabase.rpc('report_reorder_for_counted_onhand', {
      p_store_id: storeId,
      p_on_hand: onHandByItemId,
      p_params: params,
    }).abortSignal(signal);

    if (error) {
      // Don't swallow — the caller decides whether to surface (spec 105:
      // degrade to the par badges + omit the suggestion, no toast).
      throw error;
    }

    const envelope = (data || {}) as any;
    const byItem: Record<string, CountedReorderItem> = {};
    if (Array.isArray(envelope.items)) {
      for (const it of envelope.items) {
        const mapped = mapCountedReorderItem(it);
        if (mapped.itemId) byItem[mapped.itemId] = mapped;
      }
    }
    return byItem;
  }, { kind: 'read', label: 'fetchReorderForCountedOnHand' });
}

function mapCountedReorderItem(it: any): CountedReorderItem {
  return {
    itemId: String(it?.item_id ?? ''),
    onHand: Number(it?.on_hand ?? 0),
    parLevel: Number(it?.par_level ?? 0),
    parReplacement: Number(it?.par_replacement ?? 0),
    usageForecasted: Number(it?.usage_forecasted ?? 0),
    suggestedQty: Number(it?.suggested_qty ?? 0),
    // Case fields mirror mapReorderVendor's per-item block, MINUS cost:
    // caseQty always present (1 = no case size); suggestedCases is null when
    // caseQty <= 1; suggestedUnits is the server's ordered base-unit total.
    caseQty: Number(it?.case_qty ?? 1),
    suggestedCases: it?.suggested_cases == null ? null : Number(it.suggested_cases),
    suggestedUnits: Number(it?.suggested_units ?? it?.suggested_qty ?? 0),
    daysUntil: Number(it?.days_until ?? 0),
    nextDeliveryDate: String(it?.next_delivery_date ?? ''),
    scheduleKnown: Boolean(it?.schedule_known ?? false),
    flags: Array.isArray(it?.flags) ? it.flags.map((f: any) => String(f)) : [],
  };
}

// ─── WEEKLY COUNT SUMMARY (Spec 212) ───────────────────────────────────
/**
 * Spec 212 D-8 — the P1 read for the weekly count summary tab. Calls
 * `report_weekly_count_summary(p_store_id, p_count_id)` (migration
 * 20261201120000). `countId` null/omitted means "the store's latest weekly
 * count"; a store with no weekly counts returns the EMPTY envelope
 * (`count: null`), not an error.
 *
 * The server resolves WHICH rows are compared (previous count, window,
 * per-item aggregation, unchanged streak). Dollars and classifications are
 * computed client-side by `weeklySummaryMath.ts` at today's cost (OQ-3 A).
 *
 * THROWS on error (42501 store not visible, 22023 not a weekly count of that
 * store). An empty result would be a false statement here, the same posture as
 * `fetchItemsLastCounted`.
 */
export async function fetchWeeklyCountSummary(
  storeId: string,
  countId?: string | null,
): Promise<WeeklyCountSummaryPayload> {
  return useInflight.getState().track(async (signal) => {
    const { data, error } = await supabase
      .rpc('report_weekly_count_summary', {
        p_store_id: storeId,
        p_count_id: countId ?? null,
      })
      .abortSignal(signal);

    if (error) throw error;
    return mapWeeklyCountSummary(data, storeId);
  }, { kind: 'read', label: 'fetchWeeklyCountSummary' });
}

/**
 * Spec 212 D-3 — urgent-restock inputs for ONE weekly count: the
 * `report_weekly_count_lowstock(p_store_id, p_count_id)` sibling of
 * `report_weekly_lowstock`, fed THIS count's on-hand as of the count's local
 * date. One row per counted store item with >= 1 vendor link. The urgent
 * rule itself (par test) is applied client-side (`classifyUrgent`).
 *
 * THROWS on error (same codes as `fetchWeeklyCountSummary`).
 */
export async function fetchWeeklyCountLowStock(
  storeId: string,
  countId: string,
): Promise<WeeklyCountLowStockRow[]> {
  return useInflight.getState().track(async (signal) => {
    const { data, error } = await supabase
      .rpc('report_weekly_count_lowstock', {
        p_store_id: storeId,
        p_count_id: countId,
      })
      .abortSignal(signal);

    if (error) throw error;
    const envelope = (data || {}) as any;
    const items: any[] = Array.isArray(envelope.items) ? envelope.items : [];
    return items.map(mapWeeklyLowStockRow).filter((r) => r.itemId !== '');
  }, { kind: 'read', label: 'fetchWeeklyCountLowStock' });
}

function mapWeeklyCountRef(r: any): WeeklyCountRef | null {
  if (!r || !r.id) return null;
  return {
    id: String(r.id),
    countedAt: String(r.counted_at ?? ''),
    localDate: String(r.local_date ?? ''),
  };
}

function mapWeeklyCountWindow(w: any): WeeklyCountWindow | null {
  if (!w) return null;
  return {
    startExclusive: String(w.start_exclusive ?? ''),
    endInclusive: String(w.end_inclusive ?? ''),
    days: Number(w.days ?? 0),
  };
}

// Nullable numeric: JSON null stays null (never coerced to 0).
function numOrNull(v: any): number | null {
  return v == null ? null : Number(v);
}

function mapWeeklyCountSummary(data: any, storeId: string): WeeklyCountSummaryPayload {
  const env = (data || {}) as any;
  const refs: any[] = Array.isArray(env.weekly_counts) ? env.weekly_counts : [];
  const entries: any[] = Array.isArray(env.entries) ? env.entries : [];
  const prevOnly: any[] = Array.isArray(env.previous_only) ? env.previous_only : [];
  return {
    storeId: String(env.store_id ?? storeId),
    weeklyCounts: refs
      .map(mapWeeklyCountRef)
      .filter((r): r is WeeklyCountRef => r !== null),
    count: mapWeeklyCountRef(env.count),
    previous: mapWeeklyCountRef(env.previous),
    window: mapWeeklyCountWindow(env.window),
    chainDepth: Number(env.chain_depth ?? 0),
    entries: entries
      .map((e): WeeklyCountSummaryEntry => ({
        itemId: String(e?.item_id ?? ''),
        itemName: e?.item_name == null ? null : String(e.item_name),
        qty: Number(e?.qty ?? 0),
        cases: numOrNull(e?.cases),
        each: numOrNull(e?.each),
        // ⚠ NEVER `?? 0` (spec 212 D-8): null = "not counted last week".
        prevQty: numOrNull(e?.prev_qty),
        unchangedStreak: Number(e?.unchanged_streak ?? 1),
      }))
      .filter((e) => e.itemId !== ''),
    previousOnly: prevOnly
      .map((e): WeeklyCountPreviousOnlyEntry => ({
        itemId: String(e?.item_id ?? ''),
        itemName: e?.item_name == null ? null : String(e.item_name),
        qty: Number(e?.qty ?? 0),
      }))
      .filter((e) => e.itemId !== ''),
  };
}

function mapWeeklyLowStockRow(r: any): WeeklyCountLowStockRow {
  return {
    itemId: String(r?.item_id ?? ''),
    itemName: String(r?.item_name ?? ''),
    unit: String(r?.unit ?? ''),
    onHand: Number(r?.on_hand ?? 0),
    parLevel: Number(r?.par_level ?? 0),
    nextDeliveryDate: r?.next_delivery_date ? String(r.next_delivery_date) : null,
    daysUntil: numOrNull(r?.days_until),
    usagePerDay: Number(r?.usage_per_day ?? 0),
    projectedOnHand: Number(r?.projected_on_hand ?? 0),
    lowStock: r?.low_stock === true,
    nextVendorId: r?.next_vendor_id ? String(r.next_vendor_id) : null,
    nextVendorName: r?.next_vendor_name ? String(r.next_vendor_name) : null,
    scheduleKnown: r?.schedule_known === true,
  };
}

// ─── LAST-ORDER CONTEXT (Spec 151) ───────────────────────────────────────
/**
 * Spec 151 — the "last time" annotation for the three ordering surfaces
 * (desktop ReorderSection, phone Ordering, phone Approve Order). Calls the
 * store-scoped `report_last_order_context(p_store_id, p_vendor_ids,
 * p_as_of_date)` RPC (migration 20260803000000), which resolves ONE anchor
 * order per vendor — most recent non-cancelled record strictly BEFORE the
 * as-of date, by the AC-2 tier precedence (sent/partial/received PO →
 * `ordered` approval → `approved` approval → `draft` PO) — and returns that
 * order's per-item quantities plus the count that anchored it.
 *
 * Deliberately SEPARATE from `report_reorder_list` (design §0.1 R-A): the
 * reorder list is the screen's load-bearing payload and this is decoration.
 * One RPC = one failure domain, so a slow or broken annotation query can never
 * take the order list with it (AC-17).
 *
 * ONE call covers every visible vendor for the screen — never one per vendor
 * and never one per line (AC-23).
 *
 * `asOfDate` — optional YYYY-MM-DD; the FE passes the reorder payload's own
 * as-of date so the anchor is "before the day being ordered for". When omitted
 * the RPC defaults to the server's `current_date` (UTC) — same caveat the
 * reorder engines carry.
 *
 * Errors bubble up (matching `fetchReorderSuggestions`); the store slice
 * swallows them to a silent `null` (= "no context"), because AC-17 forbids a
 * toast, a spinner, or an error pane for a nice-to-have annotation.
 *
 * Returns a `Record<vendorId, LastOrderContextVendor>` (each with its own
 * `Record<itemId, …>`) — NOT arrays — so the render loop does
 * `ctx.items[itemId]` per row without an O(lines × items) scan, mirroring
 * `fetchReorderForCountedOnHand`.
 */
export async function fetchLastOrderContext(
  storeId: string,
  vendorIds: string[],
  asOfDate?: string,
): Promise<LastOrderContext> {
  // AC-22 client complement to the server's hard 0..100 bound: take the first
  // 100 in the order given (the reorder payload is already ordered by next
  // delivery date) rather than fanning out into chunked calls, which AC-23
  // forbids. The excess vendors simply render AC-9's honest empty state.
  let ids = vendorIds;
  if (ids.length > 100) {
    console.warn(
      `[Supabase] fetchLastOrderContext: ${ids.length} vendors requested; ` +
      'sending the first 100 (server bound). The remainder render no context.',
    );
    ids = ids.slice(0, 100);
  }

  return useInflight.getState().track(async (signal) => {
    const { data, error } = await supabase.rpc('report_last_order_context', {
      p_store_id: storeId,
      p_vendor_ids: ids,
      p_as_of_date: asOfDate ?? null,
    }).abortSignal(signal);

    if (error) {
      // Don't swallow — the caller (the store slice) decides. Per AC-17 it
      // degrades to `null` (no context) with no toast.
      throw error;
    }

    const envelope = (data || {}) as any;
    const byVendor: LastOrderContext = {};
    if (Array.isArray(envelope.vendors)) {
      for (const v of envelope.vendors) {
        const mapped = mapLastOrderVendor(v);
        if (mapped.vendorId) byVendor[mapped.vendorId] = mapped;
      }
    }
    return byVendor;
  }, { kind: 'read', label: 'fetchLastOrderContext' });
}

function mapLastOrderVendor(v: any): LastOrderContextVendor {
  const items: Record<string, LastOrderContextItem> = {};
  if (Array.isArray(v?.items)) {
    for (const it of v.items) {
      const itemId = String(it?.item_id ?? '');
      if (!itemId) continue;
      items[itemId] = {
        itemId,
        // ⚠ NEVER `?? 0` on these two (spec 151 R-10). `null` and `0` are
        // semantically different: `null` = "not on that order" / "no count
        // entry" (AC-8 / AC-7), `0` = "ordered zero" / "counted zero".
        // A `?? 0` here silently converts NOT ORDERED into "ORDERED 0" and is
        // a Critical at review.
        orderedQtyBase: it?.ordered_qty_base == null ? null : Number(it.ordered_qty_base),
        countedQtyBase: it?.counted_qty_base == null ? null : Number(it.counted_qty_base),
      };
    }
  }
  const confidence: LastOrderConfidence = v?.confidence === 'recorded' ? 'recorded' : 'placed';
  const source: LastOrderSource = v?.source === 'order_approval' ? 'order_approval' : 'purchase_order';
  return {
    vendorId: String(v?.vendor_id ?? ''),
    lastOrderDate: String(v?.last_order_date ?? ''),
    confidence,
    source,
    sourceId: String(v?.source_id ?? ''),
    countedDate: v?.counted_date ? String(v.counted_date) : null,
    itemsTruncated: Boolean(v?.items_truncated ?? false),
    items,
  };
}

// ─── WEEKLY LOW-STOCK (advisory) ─────────────────────────────────────────
//
// Spec 102 (§9) — the weekly full-store low-stock warning reads the
// `report_weekly_lowstock` RPC. The ONLY consumer is the staff WeeklyCount
// screen, which maps the envelope inline via its own `fetchLowStock`
// (src/screens/staff/screens/WeeklyCount.tsx) under the documented
// staff-subtree direct-`supabase.rpc` carve-out (CLAUDE.md). A db.ts mapper
// was authored during the design (§9/§10) but had ZERO callers — the staff
// screen never routed through it — so it was removed (spec 102 backend
// fix-pass, SF-1) rather than leave dead exported code + a second
// hand-maintained snake→camel mapper for the same envelope. If a future
// ADMIN surface needs the weekly low-stock data through the tracked db.ts
// chain, re-add the fetcher here (mirroring `fetchReorderSuggestions`) and
// point WeeklyCount at it for DRY. The `WeeklyLowStock` / `WeeklyLowStockItem`
// types stay in src/types/index.ts (consumed by the staff mapper).

// ─── MENU CAPACITY ──────────────────────────────────────────────────────
//
// Spec 060 — server-computed per-recipe capacity for the active store.
//
// The RPC walks the recipe BOM transitively through prep recipes and
// returns one row per recipe with `makeableQty` + the binding catalog
// ingredient (or NULL when the recipe has no BOM defined).
//
// Units are NOT normalized server-side — same posture as
// `report_run_variance` / `report_reorder_list`. The `hasUnitMismatch`
// flag surfaces recipes whose ingredient lines declare a unit string
// different from the catalog's; the UI qualifies the badge with `~`
// when set so the user knows the number is approximate.
//
// The `truncated` flag surfaces when the recursive prep DAG hit the
// depth-5 cap with unexplored graph remaining — the UI renders a `?`
// suffix. The depth cap is the project-standard cycle-protection
// mechanism (mirror of `report_run_variance_multivendor`).
//
// Shape (`MenuCapacityRow`) lives in `src/types/index.ts` next to
// `ReorderPayload` so the Zustand AppState slot can reference it
// without a circular import back to `db.ts`. We re-export it here
// for callers that grouped the type with the fetcher (architect's
// original design located the interface in `db.ts`).

export type { MenuCapacityRow };

export async function fetchMenuCapacity(
  storeId: string,
): Promise<MenuCapacityRow[]> {
  return useInflight.getState().track(async (signal) => {
    const { data, error } = await supabase
      .rpc('compute_menu_capacity', { p_store_id: storeId })
      .abortSignal(signal);

    if (error) throw error;
    const rows = Array.isArray(data) ? data : [];
    return rows.map((r: any): MenuCapacityRow => ({
      recipeId:           String(r?.recipe_id ?? ''),
      storeId:            String(r?.store_id ?? storeId),
      hasRecipe:          Boolean(r?.has_recipe ?? false),
      makeableQty:        r?.makeable_qty == null ? null : Number(r.makeable_qty),
      bindingCatalogId:   r?.binding_catalog_id ? String(r.binding_catalog_id) : null,
      bindingCatalogName: r?.binding_catalog_name == null ? null : String(r.binding_catalog_name),
      bindingShortfall:   r?.binding_shortfall == null ? null : Number(r.binding_shortfall),
      lowIngredientCount: Number(r?.low_ingredient_count ?? 0),
      hasUnitMismatch:    Boolean(r?.has_unit_mismatch ?? false),
      truncated:          Boolean(r?.truncated ?? false),
    }));
  }, { kind: 'read', label: 'fetchMenuCapacity' });
}

// ─── BRAND + CATALOG ────────────────────────────────────────────────────
/**
 * Resolve the brand a store belongs to. Single-tenant for now (one
 * brand). When this returns null, the caller should fall back to the
 * first row of `brands` (defensive — a store should always have a
 * brand_id post-migration).
 */
export async function fetchBrandForStore(storeId: string): Promise<{ id: string; name: string } | null> {
  return useInflight.getState().track(async (signal) => {
    const { data, error } = await supabase
      .from('stores')
      .select('brand:brands(id, name)')
      .eq('id', storeId)
      .abortSignal(signal)
      .single();
    if (error || !data?.brand) return null;
    // PostgREST 1:1 join shape (single object) — but supabase-js typings
    // sometimes infer it as an array; coerce defensively.
    const b: any = Array.isArray(data.brand) ? data.brand[0] : data.brand;
    return b ? { id: b.id, name: b.name } : null;
  }, { kind: 'read', label: 'fetchBrandForStore' });
}

/**
 * Spec 012b §5 — lightweight brands list for the BrandPicker dropdown.
 * Excludes soft-deleted by default. Read-gated by 012a's
 * `brand_member_read_brands` policy: super-admin sees all rows;
 * non-super-admin sees only their `profiles.brand_id` row (which is
 * fine for non-super-admin since the picker is hidden for them anyway).
 */
export async function fetchBrandsLite(opts?: {
  includeSoftDeleted?: boolean;
}): Promise<Brand[]> {
  return useInflight.getState().track(async (signal) => {
    let query = supabase.from('brands').select('id, name, deleted_at, created_at').order('name', { ascending: true });
    if (!opts?.includeSoftDeleted) {
      query = query.is('deleted_at', null);
    }
    const { data, error } = await query.abortSignal(signal);
    if (error) throw error;
    return (data || []).map((b: any) => ({
      id: b.id,
      name: b.name,
      deletedAt: b.deleted_at ?? null,
      createdAt: b.created_at ?? null,
    }));
  }, { kind: 'read', label: 'fetchBrandsLite' });
}

/**
 * Spec 012b §5 — brands list with stats for the Brands section list pane.
 * Returns one row per brand (active only by default, deleted_at IS NULL)
 * plus counts for stores + admin members. The counts use PostgREST embeds
 * with `count` aggregates for a single round-trip.
 *
 * Spec 012c §5 — `opts.includeSoftDeleted` flips the `deleted_at IS NULL`
 * filter off so the BrandsSection Trash sub-tab can render soft-deleted
 * brands. Default is back-compat (active-only).
 */
export async function fetchBrandsWithStats(opts?: {
  includeSoftDeleted?: boolean;
}): Promise<Array<Brand & {
  storeCount: number;
  memberCount: number;
  catalogIngredientCount: number;
}>> {
  return useInflight.getState().track(async (signal) => {
    // Cleanup #3 — adds catalog_ingredients(count) per spec AC S1.
    // Cleanup #5 — profiles count is filtered to role IN (admin, master,
    // super_admin) so the UI's "X admins" label is accurate (regular `user`
    // role rows don't contribute).
    let primary = supabase
      .from('brands')
      .select(`
        id, name, created_at, deleted_at,
        stores(count),
        profiles!inner(count),
        catalog_ingredients(count)
      `)
      .in('profiles.role', ['admin', 'master', 'super_admin'])
      .order('name', { ascending: true });
    if (!opts?.includeSoftDeleted) {
      primary = primary.is('deleted_at', null);
    }
    const { data, error } = await primary.abortSignal(signal);
    if (error) {
      // The !inner join drops brands with zero admin profiles. Fall back to
      // a non-inner query so a freshly-created brand without any admin yet
      // still surfaces (admin count is then 0).
      let fb = supabase
        .from('brands')
        .select('id, name, created_at, deleted_at, stores(count), profiles(count), catalog_ingredients(count)')
        .order('name', { ascending: true });
      if (!opts?.includeSoftDeleted) {
        fb = fb.is('deleted_at', null);
      }
      const fallback = await fb.abortSignal(signal);
      if (fallback.error) throw fallback.error;
      return mapBrandStats(fallback.data || []);
    }
    return mapBrandStats(data || []);
  }, { kind: 'read', label: 'fetchBrandsWithStats' });
}

function mapBrandStats(rows: any[]): Array<Brand & { storeCount: number; memberCount: number; catalogIngredientCount: number }> {
  return rows.map((b: any) => {
    // PostgREST embed `relation(count)` returns either an array with one
    // `{ count: N }` object or the same shape — coerce defensively.
    const storesEmbed = Array.isArray(b.stores) ? b.stores : [b.stores];
    const profilesEmbed = Array.isArray(b.profiles) ? b.profiles : [b.profiles];
    const catalogEmbed = Array.isArray(b.catalog_ingredients) ? b.catalog_ingredients : [b.catalog_ingredients];
    return {
      id: b.id,
      name: b.name,
      createdAt: b.created_at ?? null,
      deletedAt: b.deleted_at ?? null,
      storeCount: storesEmbed?.[0]?.count ?? 0,
      memberCount: profilesEmbed?.[0]?.count ?? 0,
      catalogIngredientCount: catalogEmbed?.[0]?.count ?? 0,
    };
  });
}

/**
 * Spec 012b §5 — INSERT a new brand. RLS gates this to super-admin via
 * the `super_admin_manage_brands` policy from 012a; non-super-admin
 * INSERT will return a Postgres error which the optimistic-revert path
 * surfaces via notifyBackendError. Throws on duplicate name (UNIQUE
 * constraint on brands.name from init_schema).
 */
export async function createBrand(name: string): Promise<Brand> {
  const trimmed = name.trim();
  if (!trimmed) throw new Error('Brand name is required');
  return useInflight.getState().track(async (signal) => {
    const { data, error } = await supabase
      .from('brands')
      .insert({ name: trimmed })
      .select('id, name, deleted_at, created_at')
      .abortSignal(signal)
      .single();
    if (error) throw error;
    return {
      id: data.id,
      name: data.name,
      deletedAt: data.deleted_at ?? null,
      createdAt: data.created_at ?? null,
    };
  }, { kind: 'write', label: 'createBrand' });
}

// Clone every row in `catalog_ingredients` from `sourceBrandId` into
// `targetBrandId`. ON CONFLICT (brand_id, lower(name)) DO NOTHING, so
// re-running on a partially-populated target only inserts the missing
// rows. Server-side RPC enforces privileged-role gate and visibility on
// both brands. Returns the count of rows inserted.
export async function copyBrandCatalog(sourceBrandId: string, targetBrandId: string): Promise<number> {
  return useInflight.getState().track(async (signal) => {
    const { data, error } = await supabase.rpc('copy_brand_catalog', {
      p_source_brand_id: sourceBrandId,
      p_target_brand_id: targetBrandId,
    }).abortSignal(signal);
    if (error) throw error;
    return typeof data === 'number' ? data : 0;
  }, { kind: 'write', label: 'copyBrandCatalog' });
}

// ─── CROSS-BRAND ROW COPY (Spec 049) ────────────────────────────────
//
// Per-row variant of the whole-catalog `copyBrandCatalog` above. The
// caller selects N source rows (by id) from one brand and copies them
// into another brand. Super-admin only; skip-on-conflict semantics
// match the whole-catalog precedent. Server-side RPC writes one
// audit_log row in the target brand per successful call.

export type CatalogCopyTable = 'catalog_ingredients' | 'vendors';

export interface CopyCatalogResult {
  /** Count of rows that landed in the target brand. */
  copied: number;
  /** Count of source rows skipped due to (brand_id, lower(name)) conflict. */
  skipped: number;
  /** First N (≤ 20) of the skipped source row names, for a precise toast. */
  skippedNames: string[];
}

export async function copyCatalogRows(
  sourceBrandId: string,
  targetBrandId: string,
  table: CatalogCopyTable,
  sourceIds: string[],
): Promise<CopyCatalogResult> {
  return useInflight.getState().track(async (signal) => {
    const { data, error } = await supabase.rpc('copy_catalog_rows', {
      p_source_brand_id: sourceBrandId,
      p_target_brand_id: targetBrandId,
      p_table:           table,
      p_source_ids:      sourceIds,
    }).abortSignal(signal);
    if (error) throw error;
    // PostgREST unwraps the composite type into a single object. Tolerate
    // null/missing fields defensively in case of an empty-selection edge
    // case where the RPC returns the (0, 0, '{}') short-circuit row.
    const row = (data ?? {}) as {
      copied?: number;
      skipped?: number;
      skipped_names?: string[] | null;
    };
    return {
      copied: row.copied ?? 0,
      skipped: row.skipped ?? 0,
      skippedNames: row.skipped_names ?? [],
    };
  }, { kind: 'write', label: 'copyCatalogRows' });
}

// ─── STOCK A STORE (Spec 184) ───────────────────────────────────────
//
// `stock_store_preview` feeds the stock dialog and the create drawer;
// `stock_store_from_store` is the atomic write. Both are SECURITY INVOKER RPCs
// that raise on refusal (42501 / 22023), which reach callers as thrown PostgREST
// errors. The store slice surfaces them through notifyBackendError.

export interface StockSourceOption {
  storeId: string; name: string; status: string;
  itemCount: number; itemsToAdd: number; itemsAlreadyAtTarget: number;
  itemsNoVendorLink: number; carriedElsewhereCount: number;
}
export interface UncarriedCatalogRow {
  catalogId: string; name: string; unit: string; category: string | null;
  i18nNames: Record<string, string>;   // feeds getLocalizedName(row, locale)
}
export interface StoreStockPreview {
  brandId: string; targetItemCount: number | null; targetHasOrderSchedule: boolean | null;
  sources: StockSourceOption[]; uncarried: UncarriedCatalogRow[];
}
export interface StockStoreResult {
  itemsCopied: number; itemsSkipped: number; linksAdded: number;
  linksSkippedCrossBrand: number; extrasAdded: number; extrasSkipped: number;
  itemsNoVendorLink: number; targetHasOrderSchedule: boolean; uncarriedRemaining: number;
}

export function mapStockSourceOption(r: any): StockSourceOption {
  return {
    storeId: r.store_id,
    name: r.name,
    status: r.status ?? 'active',
    itemCount: Number(r.item_count ?? 0),
    itemsToAdd: Number(r.items_to_add ?? 0),
    itemsAlreadyAtTarget: Number(r.items_already_at_target ?? 0),
    itemsNoVendorLink: Number(r.items_no_vendor_link ?? 0),
    carriedElsewhereCount: Number(r.carried_elsewhere_count ?? 0),
  };
}

export function mapUncarriedCatalogRow(r: any): UncarriedCatalogRow {
  return {
    catalogId: r.catalog_id,
    name: r.name,
    unit: r.unit,
    category: r.category ?? null,
    i18nNames: (r.i18n_names ?? {}) as Record<string, string>,
  };
}

export function mapStoreStockPreview(d: any): StoreStockPreview {
  return {
    brandId: d?.brand_id,
    // Null means "no target was named" (the create drawer), not zero.
    targetItemCount: d?.target_item_count == null ? null : Number(d.target_item_count),
    targetHasOrderSchedule: d?.target_has_order_schedule ?? null,
    sources: (d?.sources ?? []).map(mapStockSourceOption),
    uncarried: (d?.uncarried ?? []).map(mapUncarriedCatalogRow),
  };
}

export function mapStockStoreResult(d: any): StockStoreResult {
  return {
    itemsCopied: Number(d?.items_copied ?? 0),
    itemsSkipped: Number(d?.items_skipped ?? 0),
    linksAdded: Number(d?.links_added ?? 0),
    linksSkippedCrossBrand: Number(d?.links_skipped_cross_brand ?? 0),
    extrasAdded: Number(d?.extras_added ?? 0),
    extrasSkipped: Number(d?.extras_skipped ?? 0),
    itemsNoVendorLink: Number(d?.items_no_vendor_link ?? 0),
    targetHasOrderSchedule: d?.target_has_order_schedule === true,
    uncarriedRemaining: Number(d?.uncarried_remaining ?? 0),
  };
}

export async function fetchStoreStockPreview(
  brandId: string,
  targetStoreId?: string | null,
): Promise<StoreStockPreview> {
  return useInflight.getState().track(async (signal) => {
    const { data, error } = await supabase.rpc('stock_store_preview', {
      p_brand_id:        brandId,
      p_target_store_id: targetStoreId ?? null,
    }).abortSignal(signal);
    if (error) throw error;
    return mapStoreStockPreview(data);
  }, { kind: 'read', label: 'fetchStoreStockPreview' });
}

export async function stockStoreFromStore(
  targetStoreId: string,
  sourceStoreId: string,
  extraCatalogIds?: string[],
): Promise<StockStoreResult> {
  return useInflight.getState().track(async (signal) => {
    const { data, error } = await supabase.rpc('stock_store_from_store', {
      p_target_store_id:   targetStoreId,
      p_source_store_id:   sourceStoreId,
      p_extra_catalog_ids: extraCatalogIds && extraCatalogIds.length > 0 ? extraCatalogIds : null,
    }).abortSignal(signal);
    if (error) throw error;
    return mapStockStoreResult(data);
  }, { kind: 'write', label: 'stockStoreFromStore' });
}

// ─── BRAND LIFECYCLE (Spec 012c) ────────────────────────────────────
//
// Five SECURITY DEFINER RPCs gated by auth_is_super_admin() server-side.
// All raise PostgREST errors on rejection; callers (useStore actions)
// surface via notifyBackendError. Local helpers wrap the RPC contracts
// from spec 012c §2.

export interface BrandCascadePreview {
  brandId: string;
  brandName: string;
  deletedAt: string | null;
  blockingProfiles: Array<{
    profileId: string;
    name: string;
    email: string | null;
    role: 'super_admin' | 'admin' | 'master' | 'user';
    status: 'active' | 'pending';
    /** Spec 165 — 'username' when the auth email is a placeholder; `email`
     *  is then null so the placeholder is never rendered. */
    loginKind: 'email' | 'username';
  }>;
  blockingProfileCounts: { admins: number; users: number; superAdmins: number };
  /** Per-table row counts (table_name → count). Keys come from the
   *  RPC payload's `counts` object. */
  counts: Record<string, number>;
}

export interface BrandDeletionLogEntry {
  id: string;
  brandId: string;
  brandName: string;
  event: 'soft_deleted' | 'restored' | 'hard_deleted';
  actorUserId: string | null;
  actorEmail: string | null;
  cascadePayload: BrandCascadePreview | null;
  createdAt: string;
}

function mapCascadePreview(p: any): BrandCascadePreview {
  // RPC returns jsonb; supabase deserializes to a plain object.
  // Cleanup C2 — local renamed from `counts` to `profileCounts` so it
  // doesn't collide semantically with `p?.counts` (the per-table row
  // counts read separately at the bottom). Future maintenance had a
  // trap where a developer might copy this line for the per-table
  // counts and get the wrong source.
  const profiles = Array.isArray(p?.blocking_profiles) ? p.blocking_profiles : [];
  const profileCounts = (p?.blocking_profile_counts ?? {}) as Record<string, number>;
  return {
    brandId: p?.brand_id ?? '',
    brandName: p?.brand_name ?? '',
    deletedAt: p?.deleted_at ?? null,
    blockingProfiles: profiles.map((bp: any) => {
      // Spec 165 §7 — never surface a placeholder address.
      const usernameLogin = isPlaceholderEmail(bp.email);
      return {
        profileId: bp.profile_id,
        name: bp.name ?? '',
        email: usernameLogin ? null : (bp.email ?? null),
        role: bp.role,
        status: bp.status,
        loginKind: usernameLogin ? ('username' as const) : ('email' as const),
      };
    }),
    blockingProfileCounts: {
      admins: Number(profileCounts.admins ?? 0),
      users: Number(profileCounts.users ?? 0),
      superAdmins: Number(profileCounts.super_admins ?? 0),
    },
    counts: (p?.counts ?? {}) as Record<string, number>,
  };
}

/** Spec 012c §2.1 — rename a brand. Wraps `rename_brand(uuid, text)`.
 *  Trims client-side; server also trims and rejects empty. UNIQUE
 *  collision surfaces as Postgres 23505 → notifyBackendError. */
export async function renameBrand(brandId: string, newName: string): Promise<void> {
  const trimmed = newName.trim();
  if (!trimmed) throw new Error('Brand name cannot be empty');
  return useInflight.getState().track(async (signal) => {
    const { error } = await supabase.rpc('rename_brand', {
      p_brand_id: brandId,
      p_new_name: trimmed,
    }).abortSignal(signal);
    if (error) throw error;
  }, { kind: 'write', label: 'renameBrand' });
}

/** Spec 012c §2.2 — soft-delete a brand. Returns the assigned
 *  `deleted_at` ISO string. Idempotent: re-calling on an already
 *  soft-deleted brand returns the prior timestamp without writing
 *  a new audit row. */
export async function softDeleteBrand(brandId: string): Promise<string> {
  return useInflight.getState().track(async (signal) => {
    const { data, error } = await supabase.rpc('soft_delete_brand', {
      p_brand_id: brandId,
    }).abortSignal(signal);
    if (error) throw error;
    return data as string;
  }, { kind: 'write', label: 'softDeleteBrand' });
}

/** Spec 012c §2.3 — restore a soft-deleted brand. Server-side blocks
 *  the call past the 30-day grace window with a clear EXCEPTION
 *  message that the UI surfaces via notifyBackendError. */
export async function restoreBrand(brandId: string): Promise<void> {
  return useInflight.getState().track(async (signal) => {
    const { error } = await supabase.rpc('restore_brand', { p_brand_id: brandId }).abortSignal(signal);
    if (error) throw error;
  }, { kind: 'write', label: 'restoreBrand' });
}

/** Spec 012c §2.4 — preview the cascade. Returns per-table row counts
 *  AND the blocking-profiles array (Q-USER-A hard-blocker). The
 *  CascadePreviewModal renders the red error block when
 *  `blockingProfiles.length > 0`. */
export async function previewBrandCascade(brandId: string): Promise<BrandCascadePreview> {
  return useInflight.getState().track(async (signal) => {
    const { data, error } = await supabase.rpc('preview_brand_cascade', {
      p_brand_id: brandId,
    }).abortSignal(signal);
    if (error) throw error;
    return mapCascadePreview(data);
  }, { kind: 'read', label: 'previewBrandCascade' });
}

/** Spec 012c §2.5 — irreversible cascade. Server-side enforces both
 *  pre-flights (must be soft-deleted; must have zero attached
 *  profiles). Returns the at-execution cascade snapshot for the
 *  caller's success toast. */
export async function hardDeleteBrand(brandId: string): Promise<BrandCascadePreview> {
  return useInflight.getState().track(async (signal) => {
    const { data, error } = await supabase.rpc('hard_delete_brand', {
      p_brand_id: brandId,
    }).abortSignal(signal);
    if (error) throw error;
    return mapCascadePreview(data);
  }, { kind: 'write', label: 'hardDeleteBrand' });
}

/** Spec 012c §5 — read the brand_deletion_log audit table. Super-admin
 *  only via RLS. Optional brandId filter for the per-brand history;
 *  default returns the global tail (most recent first). */
export async function fetchBrandDeletionLog(
  opts?: { brandId?: string; limit?: number },
): Promise<BrandDeletionLogEntry[]> {
  return useInflight.getState().track(async (signal) => {
    let q = supabase
      .from('brand_deletion_log')
      .select('id, brand_id, brand_name, event, actor_user_id, actor_email, cascade_payload, created_at')
      .order('created_at', { ascending: false })
      .limit(opts?.limit ?? 100);
    if (opts?.brandId) q = q.eq('brand_id', opts.brandId);
    const { data, error } = await q.abortSignal(signal);
    if (error) throw error;
    return (data || []).map((r: any) => ({
      id: r.id,
      brandId: r.brand_id,
      brandName: r.brand_name,
      event: r.event,
      actorUserId: r.actor_user_id ?? null,
      actorEmail: r.actor_email ?? null,
      cascadePayload: r.cascade_payload ? mapCascadePreview(r.cascade_payload) : null,
      createdAt: r.created_at,
    }));
  }, { kind: 'read', label: 'fetchBrandDeletionLog' });
}

/** Spec 050 — demote an admin/master profile to user AND clear
 *  `brand_id`. Wraps `public.demote_profile_to_user(target_user_id uuid)`
 *  (supabase/migrations/20260520000000_demote_profile_to_user_rpc.sql) so
 *  the server is the authoritative gate for `caller.id != target.id`.
 *  The RPC reads `auth.uid()` internally (no caller_id passed from the
 *  client — defense against forgery) and refuses with SQLSTATE P0001
 *  message `'cannot demote self'` if the caller targets their own row.
 *  The role gate is enforced inline via `auth_is_privileged()` because
 *  SECURITY DEFINER bypasses RLS — see the migration header for the
 *  full ordering.
 *
 *  Errors surface via notifyBackendError as a PostgrestError with the
 *  stable refusal string. Sibling guard: `'cannot delete self'` at
 *  supabase/functions/delete-user/index.ts:168-173. */
export async function demoteProfileToUser(profileId: string): Promise<string> {
  return useInflight.getState().track(async (signal) => {
    const { data, error } = await supabase
      .rpc('demote_profile_to_user', { target_user_id: profileId })
      .abortSignal(signal);
    if (error) throw error;
    return data as string;
  }, { kind: 'write', label: 'demoteProfileToUser' });
}

/**
 * Spec 012b §5 — admins for a specific brand for the BrandsSection
 * members tab. Returns User[] shape with status='active' for joined
 * profiles + status='pending' synthetic rows for outstanding invitations
 * (so the UI can show "Bobby invited yesterday, not yet registered").
 *
 * RLS — super-admin sees all profiles via `super_admin_read_all_profiles`
 * from 012a. The invitations read uses 012a's existing admin policy
 * (super-admin satisfies the admin-or-master JWT claim on local; in
 * prod, the `role` JWT claim is set when super-admin promoted).
 */
export async function fetchBrandAdmins(brandId: string): Promise<User[]> {
  if (!brandId) return [];

  return useInflight.getState().track(async (signal) => {
  const [profilesRes, invitesRes, storesRes] = await Promise.all([
    supabase
      .from('profiles')
      .select('*')
      .eq('brand_id', brandId)
      .order('created_at', { ascending: true })
      .abortSignal(signal),
    supabase
      .from('invitations')
      // Spec 082: NO `used` filter here — email inference must source from
      // ALL invitations (a registered user's invite is used=true); the `!used`
      // subset is applied below, only for the pending rows.
      // Spec 084: NO `.eq('brand_id', brandId)` either — a NULL-brand invitation
      // would otherwise be hidden from inference (the symmetric blind spot to
      // spec 083's fetchInvitationsForUserLookup). The per-row profile_id/name
      // match below scopes inference to the correct person; the brand scope of
      // the PENDING rows is re-applied in-memory at `pendingInvites` (strict
      // inv.brand_id === brandId) so a NULL-brand UNCONSUMED invite never leaks
      // in as a phantom pending row for a brand it doesn't belong to.
      // Spec 095 — `username` carries the admin-assigned username for pending
      // invite rows so the Brands members tab can display it pre-registration.
      .select('id, email, name, role, store_ids, brand_id, used, expires_at, profile_id, username')
      .abortSignal(signal),
    supabase
      .from('stores')
      .select('id')
      .eq('brand_id', brandId)
      .abortSignal(signal),
  ]);

  if (profilesRes.error) throw profilesRes.error;
  const profiles = profilesRes.data || [];
  const invites = invitesRes.data || [];
  const brandStoreIds = new Set((storesRes.data || []).map((s: any) => s.id));

  // user_stores join for store counts on the active profiles.
  const userIds = profiles.map((p: any) => p.id);

  // Spec 163 — real auth.users emails, fetched concurrently with the
  // user_stores read. Only profiles ids go in (never `invitation:<id>` —
  // 22P02 would fail the whole call). Must be an async try/await wrapper,
  // not `.catch()` chaining: a synchronous throw (e.g. an un-mocked export)
  // would otherwise escape Promise.all and fail the whole members list.
  // No toast on failure — inference falls back to invitation emails.
  const safeProfileEmails = async (): Promise<Map<string, string>> => {
    try {
      return await fetchProfileEmails(userIds);
    } catch (e: any) {
      console.warn('[fetchBrandAdmins] fetchProfileEmails failed; falling back to invitation emails:', e?.message || e);
      return new Map<string, string>();
    }
  };
  const loadStoreLinks = async (): Promise<any[]> => {
    if (userIds.length === 0) return [];
    const { data: links } = await supabase
      .from('user_stores')
      .select('user_id, store_id')
      .in('user_id', userIds)
      .abortSignal(signal);
    return links || [];
  };
  const [storeLinks, rpcEmails] = await Promise.all([loadStoreLinks(), safeProfileEmails()]);

  // Spec 082 — profiles has no email column. Spec 163: the real auth.users
  // email comes from get_profile_emails (rpcEmails above); inference from the
  // invitation row that registered them is the FALLBACK. Maps are built from ALL
  // invitations (the query no longer filters used=false — spec 082 — and as
  // of spec 084 no longer filters by brand_id either; see comment above), so
  // a used or NULL-brand invite still feeds inference.
  // Precedence below (inviteByProfileId ?? inviteByName): id-match wins.
  // profile_id is set on accept (consume_invitation as of spec 082; the
  // register_invited_profile RPC as of spec 164), and
  // legacy (pre-082) rows are linked by the spec-082 backfill, so the
  // id-match path now does real work and prevents two admins sharing a
  // display name from getting swapped emails. name-match remains the
  // fallback for any invite whose profile_id is still the
  // '00000000-…' sentinel (unbackfillable — e.g. its auth user was
  // deleted, or never-registered pending invites).
  const inviteByProfileId = new Map<string, any>();
  const inviteByName = new Map<string, any>();
  for (const inv of invites) {
    if (inv.profile_id && inv.profile_id !== '00000000-0000-0000-0000-000000000000') {
      inviteByProfileId.set(inv.profile_id, inv);
    }
    if (inv.name) inviteByName.set(inv.name, inv);
  }

  const activeRows: User[] = profiles.map((p: any) => {
    const stores = storeLinks
      .filter((sl: any) => sl.user_id === p.id)
      .map((sl: any) => sl.store_id)
      .filter((sid: string) => brandStoreIds.has(sid));
    // Spec 165 §7 — a placeholder auth email marks a username-only account:
    // clear it and SKIP invitation inference (a name-match could otherwise
    // attach an unrelated invitation's email to this row).
    const rpcEmail = rpcEmails.get(p.id);
    const usernameLogin = isPlaceholderEmail(rpcEmail);
    const fallback = usernameLogin
      ? undefined
      : (inviteByProfileId.get(p.id) ?? inviteByName.get(p.name));
    return {
      id: p.id,
      name: p.role === 'master' ? 'MASTER' : p.name,
      nickname: p.nickname || '',
      // Spec 163 — auth.users email wins; invitation inference is the fallback.
      email: usernameLogin ? '' : (rpcEmail || fallback?.email || ''),
      loginKind: usernameLogin ? 'username' : 'email',
      role: p.role,
      stores,
      status: p.status,
      initials: p.role === 'master' ? 'M' : (p.initials || p.name.slice(0, 2).toUpperCase()),
      color: p.color || '#378ADD',
      notificationsEnabled: p.notifications_enabled !== false,
      brandId: p.brand_id ?? null,
      // Spec 095 — surface the assigned username in the Brands members tab.
      username: p.username ?? null,
    } as User;
  });

  // Outstanding invitations: synthetic User rows with status='pending'.
  // Spec 082: source ONLY the unconsumed (!used) invites here so a
  // consumed invite never becomes a phantom pending row. (Email inference
  // above still uses ALL invites.) Then skip ones already represented in
  // profiles (matched by email) — consumed-for-active rows are excluded on
  // two grounds now: they're !used-filtered out AND active rows have emails
  // to dedup against (spec 163: the resolved auth.users email, so an unused
  // invite whose email matches an active user's real email is hidden too).
  // Spec 084: gate the pending ROW on the brand too. Inference (above) reads ALL
  // invites; the synthetic pending list must stay brand-scoped or a NULL-brand
  // (or foreign-brand) UNCONSUMED invite would surface as a phantom pending row.
  // Strict equality: `null === brandId` is false, so NULL-brand invites are
  // excluded from EVERY brand (there is no "no-brand" bucket in the Brands tab).
  const pendingInvites = invites.filter(
    (inv: any) => !inv.used && inv.brand_id === brandId,
  );
  const activeEmails = new Set(activeRows.map((u) => u.email.toLowerCase()).filter(Boolean));
  const pendingRows: User[] = pendingInvites
    .filter((inv: any) => !activeEmails.has(inv.email.toLowerCase()))
    .map((inv: any) => ({
      id: `invitation:${inv.id}`,
      name: inv.name,
      nickname: '',
      email: inv.email,
      role: inv.role,
      stores: (inv.store_ids || []).filter((sid: string) => brandStoreIds.has(sid)),
      status: 'pending' as const,
      initials: inv.name.split(' ').map((w: string) => w[0]).join('').slice(0, 2).toUpperCase(),
      color: '#378ADD',
      notificationsEnabled: true,
      // Spec 165 — invitations always carry a real (admin-typed) email.
      loginKind: 'email' as const,
      brandId: inv.brand_id ?? null,
      // Spec 095 — pending invites may carry an admin-assigned username.
      username: inv.username ?? null,
    }));

  return [...activeRows, ...pendingRows];
  }, { kind: 'read', label: 'fetchBrandAdmins' });
}

export async function fetchCatalogIngredients(brandId: string) {
  return useInflight.getState().track(async (signal) => {
    const { data, error } = await supabase
      .from('catalog_ingredients')
      .select('*')
      .eq('brand_id', brandId)
      .order('name', { ascending: true })
      .abortSignal(signal);
    if (error) throw error;
    return (data || []).map((c: any) => ({
      id: c.id,
      brandId: c.brand_id,
      name: c.name,
      unit: c.unit,
      category: c.category || '',
      caseQty: parseFloat(c.case_qty) || 1,
      subUnitSize: parseFloat(c.sub_unit_size) || 1,
      subUnitUnit: c.sub_unit_unit || '',
      defaultCost: parseFloat(c.default_cost) || 0,
      defaultCasePrice: parseFloat(c.default_case_price) || 0,
      // Spec 010 §2: nullable int. Older DBs without the column return
      // undefined → coerce to null so the typed shape matches.
      defaultShelfLifeDays:
        c.default_shelf_life_days == null ? null : Number(c.default_shelf_life_days),
      // Spec 040 P3: per-locale name overrides on the catalog row. Shape
      // {"es"?, "zh-CN"?}. Falls back to `{}` when the column is missing or
      // unpopulated.
      i18nNames: (c.i18n_names ?? {}) as Record<string, string>,
      // Spec 127 — brand-shared ingredient photo object path (select is `*`, so
      // the column is already present). NULL = no photo.
      imagePath: c.image_path ?? null,
    }));
  }, { kind: 'read', label: 'fetchCatalogIngredients' });
}

/**
 * Spec 010 §2: brand-level catalog ingredient writer. Today only carries
 * `defaultShelfLifeDays`; widen the patch type as more catalog-only
 * fields move under this helper. Catalog-only fields that already
 * round-trip through `updateInventoryItem` (name/unit/category/case_qty/
 * sub_unit_*) stay there for back-compat — see db.ts:122. RLS is
 * brand-scoped via existing catalog_ingredients policies (spec 005 P5).
 */
export async function updateCatalogIngredient(
  catalogId: string,
  patch: { defaultShelfLifeDays?: number | null },
): Promise<void> {
  if (!catalogId || catalogId.length < 10) return;
  return useInflight.getState().track(async (signal) => {
    const row: Record<string, unknown> = {};
    if (patch.defaultShelfLifeDays !== undefined) {
      row.default_shelf_life_days = patch.defaultShelfLifeDays;
    }
    if (Object.keys(row).length === 0) return;
    row.updated_at = new Date().toISOString();
    const { error } = await supabase
      .from('catalog_ingredients')
      .update(row)
      .eq('id', catalogId)
      .abortSignal(signal);
    if (error) throw error;
  }, { kind: 'write', label: 'updateCatalogIngredient' });
}

// ─── Spec 127: ingredient photos (Supabase Storage) ──────────────────────
//
// First use of Supabase Storage in the repo. The public `ingredient-images`
// bucket + its write-gating storage.objects policies live in
// 20260721000000_ingredient_photos.sql. Path scheme:
// `<brandId>/<catalogId>/<uuid>.jpg` — the first folder is the brand id, which
// the storage.objects RLS policies gate via
// auth_can_see_brand((storage.foldername(name))[1]). Reads are public
// (resolved by src/lib/ingredientImage.ts); writes here are RLS-gated.
//
// NOTE on the `track()` carve-out: these helpers do storage I/O
// (`supabase.storage`) which does NOT expose the PostgREST `.abortSignal(signal)`
// builder, so the storage calls cannot be signal-chained. The single
// `catalog_ingredients` UPDATE inside each helper IS the PostgREST touch and is
// signal-chained per the file-header discipline. Both are `kind: 'write'` so the
// abort-timeout copy is correct.

/**
 * Upload a (pre-downscaled) JPEG blob for a catalog ingredient, set
 * `catalog_ingredients.image_path` to the new object path, and best-effort
 * delete the PREVIOUS object (Replace). Returns the new stored path.
 *
 * Sequencing + cleanup (design §4):
 *   1. Read the current image_path (the previous object, if any).
 *   2. Upload to `<brandId>/<catalogId>/<uuid>.jpg` (upsert:false — every key is
 *      a fresh uuid, so a Replace changes the public URL → free cache-bust).
 *   3. Update image_path = newPath. On failure → best-effort remove the just-
 *      uploaded orphan, then re-throw the column-update error.
 *   4. On success, best-effort remove the previous object (a failed old-delete
 *      is swallowed/logged — the row already points at the new object, so a
 *      stale old object is a harmless orphan, not a correctness bug).
 */
export async function uploadIngredientImage(
  catalogId: string,
  brandId: string,
  blob: Blob,
): Promise<string> {
  return useInflight.getState().track(async (signal) => {
    // 1. Read the previous object path so we can best-effort delete it after a
    //    successful swap. A missing/failed read is non-fatal — treat as "no
    //    previous object" (worst case leaves a harmless orphan on Replace).
    let previousPath: string | null = null;
    {
      const { data: prev } = await supabase
        .from('catalog_ingredients')
        .select('image_path')
        .eq('id', catalogId)
        .abortSignal(signal)
        .maybeSingle();
      previousPath = prev?.image_path ?? null;
    }

    // 2. Upload the new object under a fresh uuid key.
    const newPath = `${brandId}/${catalogId}/${crypto.randomUUID()}.jpg`;
    const { error: uploadError } = await supabase.storage
      .from('ingredient-images')
      .upload(newPath, blob, { contentType: 'image/jpeg', upsert: false });
    if (uploadError) throw uploadError;

    // 3. Point the row at the new object. On failure, remove the orphan we just
    //    uploaded before re-throwing (AC — no dangling object on column-fail).
    const { error: updateError } = await supabase
      .from('catalog_ingredients')
      .update({ image_path: newPath, updated_at: new Date().toISOString() })
      .eq('id', catalogId)
      .abortSignal(signal);
    if (updateError) {
      try {
        await supabase.storage.from('ingredient-images').remove([newPath]);
      } catch (cleanupErr) {
        console.warn('[uploadIngredientImage] orphan cleanup failed', cleanupErr);
      }
      throw updateError;
    }

    // 4. Best-effort delete the previous object (Replace). Swallow failures —
    //    the row already points at the new object.
    if (previousPath && previousPath !== newPath) {
      try {
        await supabase.storage.from('ingredient-images').remove([previousPath]);
      } catch (removeErr) {
        console.warn('[uploadIngredientImage] old-object delete failed', removeErr);
      }
    }

    return newPath;
  }, { kind: 'write', label: 'uploadIngredientImage' });
}

/**
 * Clear `catalog_ingredients.image_path` and best-effort delete the object.
 * Reads the current path, NULLs the column first (so the UI is correct even if
 * the storage delete fails), then best-effort removes the object. A leftover
 * object is a harmless orphan (public bucket, small JPEG). Design §4.
 */
export async function removeIngredientImage(catalogId: string): Promise<void> {
  return useInflight.getState().track(async (signal) => {
    // Read the current object path (non-fatal if absent).
    let currentPath: string | null = null;
    {
      const { data: cur } = await supabase
        .from('catalog_ingredients')
        .select('image_path')
        .eq('id', catalogId)
        .abortSignal(signal)
        .maybeSingle();
      currentPath = cur?.image_path ?? null;
    }

    // Column-clear FIRST so the UI is correct even if the object delete fails.
    const { error: updateError } = await supabase
      .from('catalog_ingredients')
      .update({ image_path: null, updated_at: new Date().toISOString() })
      .eq('id', catalogId)
      .abortSignal(signal);
    if (updateError) throw updateError;

    if (currentPath) {
      try {
        await supabase.storage.from('ingredient-images').remove([currentPath]);
      } catch (removeErr) {
        console.warn('[removeIngredientImage] object delete failed', removeErr);
      }
    }
  }, { kind: 'write', label: 'removeIngredientImage' });
}

/**
 * Spec 010 §2 / §5: pure helper used by the Receiving auto-stamp branch.
 * Returns 'YYYY-MM-DD' for receivedAt + shelfLife days, or null when
 * shelfLife is not set. Works whether the input is a 'YYYY-MM-DD' or a
 * full ISO timestamp — slices to the date component before parsing so
 * the result lines up with `inventory_items.expiry_date` (which is a
 * `date`, not `timestamptz`).
 */
export function computeExpiryFromShelfLife(
  receivedAtISO: string,
  defaultShelfLifeDays: number | null | undefined,
): string | null {
  if (defaultShelfLifeDays == null) return null;
  const days = Number(defaultShelfLifeDays);
  if (!Number.isFinite(days) || days < 0) return null;
  const dateOnly = (receivedAtISO || '').slice(0, 10);
  const base = new Date(`${dateOnly}T00:00:00Z`);
  if (Number.isNaN(base.getTime())) return null;
  base.setUTCDate(base.getUTCDate() + Math.floor(days));
  return base.toISOString().slice(0, 10);
}

// ─── FETCH ALL FOR STORE (bulk load) ────────────────────────────────────
/**
 * Bulk load for a single store. Resolves the store's brand up front and
 * fetches brand-level data (catalog, recipes, preps, vendors, etc.)
 * brand-scoped, then per-store data (inventory, EOD, waste, audit, etc.)
 * scoped to the store. Both halves run in parallel.
 */
export async function fetchAllForStore(storeId: string) {
  const brand = await fetchBrandForStore(storeId);
  const brandId = brand?.id || '';
  // Spec 184 D-13 — a failed inventory fetch still yields `[]`, but it now says
  // so: without this flag the EOD screen can't tell a failed load from an empty
  // store, and would state "this store has no items" when that isn't known.
  let inventoryFailed = false as boolean;

  const [
    inventory, catalog, recipes, prepRecipes, vendors, wasteLog, auditLog,
    categories, ingCategories, conversions, orderSched,
    eodSubmissions, orderSubmissions, posRecipeAliases, savedReports,
  ] = await Promise.all([
    // all stores; needed for cross-store name lookups in some legacy paths
    fetchInventory().catch(() => {
      inventoryFailed = true;
      return [];
    }),
    brandId ? fetchCatalogIngredients(brandId).catch(() => []) : Promise.resolve([]),
    brandId ? fetchRecipes(brandId).catch(() => []) : Promise.resolve([]),
    brandId ? fetchPrepRecipes(brandId).catch(() => []) : Promise.resolve([]),
    fetchVendors(brandId).catch(() => []),
    fetchWasteLog(storeId).catch(() => []),
    fetchAuditLog(storeId).catch(() => []),
    fetchRecipeCategories().catch(() => []),
    fetchIngredientCategories().catch(() => []),
    fetchIngredientConversions().catch(() => []),
    fetchOrderSchedule(storeId).catch(() => ({})),
    fetchRecentEODSubmissions(storeId).catch(() => []),
    fetchRecentPurchaseOrders(storeId).catch(() => []),
    fetchPosRecipeAliases(storeId).catch(() => [] as PosRecipeAlias[]),
    fetchSavedReports(storeId).catch(() => [] as ReportDefinition[]),
  ]);
  return {
    brand,
    catalogIngredients: catalog,
    inventory, inventoryFailed, recipes, prepRecipes, vendors, wasteLog, auditLog,
    recipeCategories: categories, ingredientCategories: ingCategories,
    ingredientConversions: conversions, orderSchedule: orderSched,
    eodSubmissions, orderSubmissions, posRecipeAliases, savedReports,
  };
}

// ─── ORDER SCHEDULE ─────────────────────────────────────────────────────
export async function fetchOrderSchedule(storeId: string): Promise<Record<string, any[]>> {
  return useInflight.getState().track(async (signal) => {
    const { data, error } = await supabase
      .from('order_schedule')
      .select('*')
      .eq('store_id', storeId)
      .abortSignal(signal);
    if (error) throw error;
    const schedule: Record<string, any[]> = {};
    (data || []).forEach((row: any) => {
      if (!schedule[row.day_of_week]) schedule[row.day_of_week] = [];
      schedule[row.day_of_week].push({
        vendorId: row.vendor_id,
        vendorName: row.vendor_name,
        deliveryDay: row.delivery_day,
      });
    });
    return schedule;
  }, { kind: 'read', label: 'fetchOrderSchedule' });
}

// Spec 081 — cross-store sibling of fetchOrderSchedule (above). The single-store
// version returns a weekday-keyed Record with NO store dimension, so the
// Dashboard attention-queue can't tell one store's schedule from another's
// (the bug spec 081 fixes). This returns a STORE-keyed map of those same
// weekday-keyed schedules so each store card can be passed its own slice
// (byStore[s.id]) into computeAttentionQueue.
//
// Single-trip IN(...) select; RLS (auth_can_see_store on order_schedule —
// per order_schedule_super_admin_rls.sql:24-26) silently drops rows the caller
// can't see, so we don't pre-filter storeIds — same posture as
// fetchEodSubmissionsForStores / fetchPosImportsForStores. Returns {} on empty
// input or PostgREST error (degrade, don't throw — unlike the single-store
// fetchOrderSchedule, the cross-store caller must keep the Dashboard rendering
// its other rules rather than crash). The per-vendor object shape
// (vendorId/vendorName/deliveryDay) mirrors fetchOrderSchedule exactly.
export async function fetchOrderScheduleForStores(
  storeIds: string[],
): Promise<Record<string, OrderSchedule>> {
  if (storeIds.length === 0) return {};
  return useInflight.getState().track(async (signal) => {
    const { data, error } = await supabase
      .from('order_schedule')
      .select('*')
      .in('store_id', storeIds)
      .abortSignal(signal);
    if (error) {
      console.warn('[Supabase] fetchOrderScheduleForStores:', error.message);
      return {};
    }
    const byStore: Record<string, OrderSchedule> = {};
    (data || []).forEach((row: any) => {
      const sid = row.store_id;
      if (!byStore[sid]) byStore[sid] = {};
      const schedule = byStore[sid];
      if (!schedule[row.day_of_week]) schedule[row.day_of_week] = [];
      schedule[row.day_of_week].push({
        vendorId: row.vendor_id,
        vendorName: row.vendor_name,
        deliveryDay: row.delivery_day,
      });
    });
    return byStore;
  }, { kind: 'read', label: 'fetchOrderScheduleForStores' });
}

export async function saveOrderSchedule(storeId: string, day: string, vendors: any[]): Promise<void> {
  // Delete existing entries for this store+day, then insert new ones
  return useInflight.getState().track(async (signal) => {
    await supabase
      .from('order_schedule')
      .delete()
      .eq('store_id', storeId)
      .eq('day_of_week', day)
      .abortSignal(signal);
    if (vendors.length > 0) {
      await supabase.from('order_schedule').insert(
        vendors.map((v: any) => ({
          store_id: storeId,
          day_of_week: day,
          vendor_id: v.vendorId || null,
          vendor_name: v.vendorName,
          delivery_day: v.deliveryDay,
        }))
      ).abortSignal(signal);
    }
  }, { kind: 'write', label: 'saveOrderSchedule' });
}

// Spec 007 §3a — per-cell add. Idempotent against the
// order_schedule_store_day_vendor_unique constraint added in
// 20260507214842_spec007_order_schedule_unique.sql: a duplicate insert
// returns PG error code 23505 (unique_violation) which we swallow as a
// no-op. The OrderScheduleSection grid and the EOD inline `+ vendor`
// button both call this helper.
//
// `day` MUST be a TitleCase weekday string ("Monday".."Sunday") —
// matches the existing fetchOrderSchedule key contract and the
// useStore.orderSchedule slice baseline at useStore.ts:182.
export async function addOrderScheduleEntry(
  storeId: string,
  day: string,
  vendor: { vendorId: string; vendorName: string; deliveryDay?: string },
): Promise<void> {
  return useInflight.getState().track(async (signal) => {
    const { error } = await supabase
      .from('order_schedule')
      .insert({
        store_id: storeId,
        day_of_week: day,
        vendor_id: vendor.vendorId,
        vendor_name: vendor.vendorName,
        // delivery_day is NOT NULL on the table (per the prod-pulled schema
        // in 20260502071736_remote_schema.sql); fall back to the day itself
        // if the caller didn't provide one. saveOrderSchedule's existing
        // contract assumes the caller always supplies a value, but the
        // architect's helper signature lists deliveryDay as optional, so
        // the fallback keeps both contracts honest.
        delivery_day: vendor.deliveryDay ?? day,
      })
      .abortSignal(signal);
    // 23505 = unique_violation = the (store, day, vendor) cell is already
    // scheduled. Treat as idempotent no-op so double-clicks and stale
    // optimistic state don't surface as backend errors.
    if (error && (error as any).code !== '23505') throw error;
  }, { kind: 'write', label: 'addOrderScheduleEntry' });
}

// Spec 007 §3b — per-cell remove. Idempotent: deleting a non-existent
// (store, day, vendor) row returns no error and zero affected rows.
export async function removeOrderScheduleEntry(
  storeId: string,
  day: string,
  vendorId: string,
): Promise<void> {
  return useInflight.getState().track(async (signal) => {
    const { error } = await supabase
      .from('order_schedule')
      .delete()
      .eq('store_id', storeId)
      .eq('day_of_week', day)
      .eq('vendor_id', vendorId)
      .abortSignal(signal);
    if (error) throw error;
  }, { kind: 'write', label: 'removeOrderScheduleEntry' });
}

// ─── HELPERS ─────────────────────────────────────────────────────────────
// Spec 040 P3: mapItem now hydrates `i18nNames` from the joined
// catalog_ingredients.i18n_names JSONB column. The return type is widened
// from `InventoryItem` to `InventoryItem & { i18nNames: Record<string,
// string> }` via the intersection so the new field is visible to callers
// without modifying src/types/index.ts (the frontend dev's lane in spec
// 040). When the canonical type adds i18nNames, the intersection becomes
// a structural no-op and this can revert to the plain type.
function mapItem(row: any): InventoryItem & { i18nNames: Record<string, string> } {
  // Catalog fields (name/unit/category/case_qty/sub_unit_*) live on
  // catalog_ingredients; hydrated via the JOIN aliased as `catalog`.
  // Per-store fields (cost_per_unit, case_price, current_stock, par_level,
  // vendor_id, eod_remaining, etc.) stay on inventory_items.
  const cat = row.catalog || {};
  const caseQty = parseFloat(cat.case_qty) || 1;
  const subUnitSize = parseFloat(cat.sub_unit_size) || 1;
  // Spec 102 (§6a) — the item_vendors link set (per-(item,vendor) cost +
  // case price + the derived is_primary mirror). The scalar vendorId /
  // vendorName below stay the PRIMARY pointer (SD-1) for back-compat with
  // every current consumer; `vendors[]` is the full link set and
  // `vendorIds` the derived membership array the EOD tab filter + the
  // submit-EOD optimistic guard (frontend phase) read. An item with no
  // links → vendors: [], vendorIds: [] → renders exactly as today (absent
  // from every vendor tab). The embed is aliased `item_vendors` and each
  // row nests `vendor:vendors(id, name)`.
  const vendorLinks: Array<{
    vendorId: string;
    vendorName: string;
    costPerUnit: number;
    casePrice: number;
    isPrimary: boolean;
    orderCode: string;
    productPageUrl: string;
  }> = Array.isArray(row.item_vendors)
    ? row.item_vendors.map((lv: any) => ({
        vendorId: lv.vendor_id || lv.vendor?.id || '',
        vendorName: lv.vendor?.name || '',
        costPerUnit: parseFloat(lv.cost_per_unit) || 0,
        casePrice: parseFloat(lv.case_price) || 0,
        isPrimary: Boolean(lv.is_primary),
        // Spec 114 — per-(item,vendor) order code, snake→camel. Null/absent
        // hydrates as '' (never the string "undefined"), mirroring how
        // vendorName is a required string on ItemVendorLink.
        orderCode: lv.order_code || '',
        // Spec 131 — per-(item,vendor) product page URL, snake→camel. Null/absent
        // hydrates as '' (mirrors orderCode).
        productPageUrl: lv.product_page_url || '',
      }))
    : [];
  return {
    id: row.id,
    catalogId: row.catalog_id || cat.id || '',
    name: cat.name || '',
    category: cat.category || '',
    unit: cat.unit || '',
    costPerUnit: (() => {
      const stored = parseFloat(row.cost_per_unit) || 0;
      if (stored > 0) return stored;
      const cp = parseFloat(row.case_price) || 0;
      // Spec 104: when cost_per_unit is 0 (the migration's population 'X' —
      // a row NOT flipped), the live per-each cost comes from THIS fallback.
      // It is the per-EACH cost = case_price / (caseQty × subUnitSize), via
      // the same `piecesPerCase` single-source the migration and calcUnitCost
      // use, so the fallback and the stored basis agree. This reverses the
      // spec-093 fallback (case_price / case_qty); the consumer `× subUnitSize`
      // bridge then reconstructs case_price / case_qty (= cost_old) for the row.
      const pieces = piecesPerCase(caseQty, subUnitSize);
      return cp > 0 && pieces > 0 ? cp / pieces : 0;
    })(),
    currentStock: row.current_stock || 0,
    parLevel: row.par_level || 0,
    averageDailyUsage: row.average_daily_usage || 0,
    safetyStock: row.safety_stock || 0,
    vendorId: row.vendor_id || '',
    vendorName: row.vendor?.name || '',
    usagePerPortion: row.usage_per_portion || 0,
    expiryDate: row.expiry_date || '',
    lastUpdatedBy: row.updater?.name || '',
    lastUpdatedAt: row.updated_at ? new Date(row.updated_at).toLocaleString() : '',
    eodRemaining: row.eod_remaining || 0,
    storeId: row.store_id,
    casePrice: row.case_price || 0,
    caseQty,
    subUnitSize,
    subUnitUnit: cat.sub_unit_unit || '',
    // Spec 040 P3: per-locale name overrides hydrated from
    // catalog_ingredients.i18n_names. Falls back to {} when the embed is
    // absent (e.g. older test fixtures that don't include i18n_names in
    // the select projection). Keys: 'es', 'zh-CN'. English canonical lives
    // in `name` above and is never written here.
    i18nNames: (cat.i18n_names ?? {}) as Record<string, string>,
    // Spec 127 — brand-shared ingredient photo object path, hydrated from the
    // joined catalog row's `image_path`. NULL = no photo → the staff count row
    // renders the placeholder. Resolved to a public URL via `ingredientImageUrl`
    // (src/lib/ingredientImage.ts) at render time.
    imagePath: cat.image_path ?? null,
    // Spec 171 — brand-level EOD count mode (stored, not effective).
    // Missing/unknown → 'cases_and_units' (AC-19). Also hydrates the RPC
    // return of create_inventory_item_with_catalog (catalog.eod_count_mode).
    eodCountMode: normalizeEodCountMode(cat.eod_count_mode),
    // Spec 102 (§6a) — full per-vendor link set + derived membership array.
    vendors: vendorLinks,
    vendorIds: vendorLinks.map((v) => v.vendorId).filter((id) => id.length > 0),
  };
}

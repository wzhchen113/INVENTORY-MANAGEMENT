// src/types/index.ts

import type { Locale } from '../i18n';
// Spec 149 — the ORDER CHANNEL union is defined once in the pure util (which
// also owns the R-3 precedence resolver) and re-exported here so `Vendor` and
// every consumer of `src/types` see the same literal set.
import type { OrderChannel } from '../utils/orderChannel';
export type { OrderChannel };
// Spec 171 — the EOD count-mode union is defined once in the pure helper
// (which also owns the effective-mode resolver) and re-exported here.
import type { EodCountMode } from '../lib/eodCountMode';
export type { EodCountMode };

export type UserRole = 'super_admin' | 'master' | 'admin' | 'user';

/**
 * Spec 040 P3 — per-locale name override map for user-entered data.
 * Keyed by Locale so adding a 4th language widens the type with zero
 * migration. The English canonical lives on the parent row's `name` /
 * `menu_item` column and is never written here. Partial — a row without
 * any translations is shape `{}`, not required to spell out keys.
 *
 * Wire shape (snake_case → camelCase): `i18n_names` JSONB column maps to
 * `i18nNames` here. Empty / whitespace-only string values are treated as
 * "no translation" by `getLocalizedName` and fall through to the English
 * canonical silently (no `(en)` tag, no `[untranslated]` placeholder).
 */
export type LocalizedNames = Partial<Record<Locale, string>>;

/**
 * Spec 040 P3 — recipe / ingredient category list entry. The `name`
 * field is the canonical English label (also the join key against
 * `recipes.category` / `inventory_items.category` — both string fields).
 * `i18nNames` carries the per-locale overrides for display only;
 * filter / select join logic continues to operate on `name` because
 * the join columns store the English canonical too.
 */
export interface RecipeCategory {
  name: string;
  i18nNames: LocalizedNames;
}

export interface IngredientCategory {
  name: string;
  i18nNames: LocalizedNames;
}

export interface User {
  id: string;
  name: string;
  nickname: string;
  email: string;
  role: UserRole;
  stores: string[];
  status: 'active' | 'pending';
  initials: string;
  color: string;
  /**
   * Per-user kill switch for EOD/order reminders. When false, the
   * eod-reminder-cron edge function skips this user for BOTH push AND
   * the Resend email fallback. Toggled from the Profile sidebar.
   * Optional because older sessions may not have loaded it yet —
   * readers should treat `undefined` as "enabled" (default).
   */
  notificationsEnabled?: boolean;
  /**
   * Spec 012b — brand the user is scoped to (mirrors profiles.brand_id
   * post-012a). NULL for super-admin (sees all brands). NULL for legacy
   * 'user' role staff. Set for 'admin' role per
   * profiles_role_brand_consistent CHECK.
   */
  brandId?: string | null;
  /**
   * Spec 095 — admin-assigned login username (mirrors profiles.username).
   * Globally unique, case-folded (stored lowercased). NULL for rows that
   * predate the backfill or were never assigned one — those users log in by
   * email. Optional because older sessions may not have loaded the column.
   */
  username?: string | null;
  /**
   * Spec 165 — how this account signs in. `'username'` marks a username-only
   * store user whose auth email is a non-deliverable placeholder; the data
   * layer (fetchAllUsers / fetchBrandAdmins) clears `email` to '' for those
   * rows so the placeholder is never displayed. Optional so existing fixtures
   * compile; readers treat `undefined` as `'email'` (see utils/userIdentity).
   */
  loginKind?: 'email' | 'username';
}

export interface Brand {
  id: string;
  name: string;
  /** Spec 012a — soft-delete tombstone. NULL on active brands. Surfaced
   *  to super-admin Brands list so deleted tenants are visible. */
  deletedAt?: string | null;
  /** Spec 012b — brands list rendering uses this. */
  createdAt?: string | null;
}

/**
 * Brand-level master record for an ingredient. The shared "what we use"
 * across all stores in the chain. Per-store cost / vendor / par / stock
 * lives on InventoryItem, which FKs back via catalogId.
 */
export interface CatalogIngredient {
  id: string;
  brandId: string;
  name: string;
  unit: string;
  category: string;
  caseQty: number;
  subUnitSize: number;
  subUnitUnit: string;
  defaultCost: number;
  defaultCasePrice: number;
  /**
   * Spec 010: default days from receipt to expiry, used by the
   * Receiving auto-stamp branch to set inventory_items.expiry_date when
   * the row has no existing expiry. NULL/undefined = no auto-compute.
   * The per-row inventory_items.expiry_date can override on a per-row
   * basis. See specs/010-attention-queue-phase-2.md §1.
   */
  defaultShelfLifeDays?: number | null;
  /**
   * Spec 040 P3 — per-locale name overrides for the catalog ingredient
   * `name`. See `LocalizedNames`. Hydrated by `fetchCatalogIngredients`
   * from `catalog_ingredients.i18n_names` (JSONB). Also forwarded into
   * the joined `InventoryItem.i18nNames` by `mapItem` so per-store
   * inventory list views read it without a second lookup.
   */
  i18nNames?: LocalizedNames;
  /**
   * Spec 127 — brand-shared ingredient photo. Stores the OBJECT PATH in the
   * public `ingredient-images` bucket (`<brandId>/<catalogId>/<uuid>.jpg`), NOT
   * a URL — resolve to a public CDN URL via `ingredientImageUrl`
   * (src/lib/ingredientImage.ts). Hydrated from `catalog_ingredients.image_path`.
   * `null`/undefined = no photo (render the placeholder).
   */
  imagePath?: string | null;
}

export interface InventoryItem {
  id: string;
  /**
   * FK to catalog_ingredients(id). Source of truth for name/unit/category/
   * case_qty/sub_unit_size/sub_unit_unit after Phase 3 drops those columns
   * from inventory_items. The fields below are populated from the catalog
   * via JOIN at fetch time so existing UI code keeps working.
   */
  catalogId: string;
  name: string;
  category: string;
  unit: string;
  costPerUnit: number;
  currentStock: number;
  parLevel: number;
  averageDailyUsage: number;
  safetyStock: number;
  vendorId: string;
  vendorName: string;
  usagePerPortion: number;
  expiryDate?: string | null;
  lastUpdatedBy: string;
  lastUpdatedAt: string;
  eodRemaining: number;
  storeId: string;
  // Packaging / case info — hydrated from CatalogIngredient
  casePrice: number;
  caseQty: number;
  subUnitSize: number;
  subUnitUnit: string;
  /**
   * Spec 040 P3 — per-locale name overrides hydrated from the joined
   * catalog row's `i18n_names` JSONB column. See `LocalizedNames` for
   * the shape; consumed by `getLocalizedName` / `useLocalizedName`.
   * Optional because legacy in-memory rows from before the spec landed
   * may omit it; readers must treat `undefined` as `{}`.
   */
  i18nNames?: LocalizedNames;
  /**
   * Spec 127 — brand-shared ingredient photo, hydrated from the joined catalog
   * row's `image_path` by `mapItem` (same path as `i18nNames`). Stores the
   * OBJECT PATH in the public `ingredient-images` bucket, not a URL — resolve
   * via `ingredientImageUrl` (src/lib/ingredientImage.ts). `null`/undefined =
   * no photo → staff count rows render the placeholder.
   */
  imagePath?: string | null;
  /**
   * Spec 171 — brand-level EOD count mode, hydrated from the joined catalog
   * row's `eod_count_mode` by `mapItem` (missing/unknown → 'cases_and_units').
   * This is the STORED mode: it is inert when `caseQty <= 1`. EOD surfaces
   * resolve the effective mode via `effectiveEodCountMode(caseQty, eodCountMode)`
   * (src/lib/eodCountMode.ts). Optional so in-memory/fixture rows may omit it;
   * readers treat `undefined` as 'cases_and_units'.
   */
  eodCountMode?: EodCountMode;
  /**
   * Spec 102 — the full item↔vendor link set from the `item_vendors`
   * junction, hydrated by `db.fetchInventory` / `mapItem`. Each entry
   * carries the PER-(item, vendor) cost + case price and the derived
   * `isPrimary` mirror of the scalar `vendorId` (SD-1). The scalar
   * `vendorId` / `vendorName` above stay the PRIMARY pointer for
   * back-compat; this array is the source of truth for "which vendors can
   * order this item". An item with no links → `[]` (renders absent from
   * every vendor tab, exactly as a null `vendorId` did pre-spec). Optional
   * because in-memory rows created before a fetch (or legacy fixtures) may
   * omit it; readers MUST treat `undefined` as `[]`.
   */
  vendors?: ItemVendorLink[];
  /**
   * Spec 102 — convenience: `vendors.map(v => v.vendorId)`, the membership
   * array the admin EOD vendor-tab filter and the submit-EOD optimistic
   * guard read. Optional + treat `undefined` as `[]` (same back-compat
   * caveat as `vendors`).
   */
  vendorIds?: string[];
}

/**
 * Spec 102 — one row of the `item_vendors` junction as hydrated onto an
 * `InventoryItem`. snake_case → camelCase mapping lives in
 * `db.mapItem`. `isPrimary` is the derived mirror of
 * `inventory_items.vendor_id` (SD-1) — exactly one link per item is
 * primary; the editor's primary picker writes the scalar and the db.ts
 * create/update helpers keep this boolean consistent. Reorder/EOD logic
 * does NOT read `isPrimary` (they explode by schedule); it exists for the
 * editor UI and future "primary wins" features.
 */
export interface ItemVendorLink {
  vendorId: string;
  vendorName: string;
  costPerUnit: number;
  casePrice: number;
  isPrimary: boolean;
  // Spec 114 — the vendor's own order/SKU code for this (item, vendor) link,
  // pasted into the vendor's quick-order box. Required string on the hydrated
  // shape (mapItem defaults null/absent → ''), mirroring vendorName. Free-form,
  // no uniqueness. Distinct from the obsolete item-level vendorSku stub (OQ-4).
  orderCode: string;
  // Spec 131 (D-2) — per-(item, vendor) direct product-page link (→
  // item_vendors.product_page_url). The spec-132 extension PREFERS a non-null
  // value (direct navigate) and falls back to per-vendor search when blank.
  // Required string on the hydrated shape (mapItem defaults null/absent → ''),
  // mirroring orderCode. Free-form, nullable at the DB.
  productPageUrl: string;
}

export type ItemStatus = 'ok' | 'low' | 'out';

export interface Recipe {
  id: string;
  menuItem: string;
  category: string;
  sellPrice: number;
  ingredients: RecipeIngredient[];
  prepItems: RecipePrepItem[];
  /**
   * Recipes are brand-level after the catalog refactor. brandId is the
   * authoritative scope. `storeId` is kept populated with the brand id
   * for back-compat with legacy non-Cmd screens until they're removed,
   * but Cmd UI should not filter by it (every store sees every recipe).
   */
  brandId: string;
  storeId: string;
  /**
   * Spec 040 P3 — per-locale name overrides for `menuItem`. See
   * `LocalizedNames`. The `recipes` table is the only one of the five
   * P3 tables with a non-`name` canonical column (`menu_item`); the
   * `getLocalizedName` helper handles the column resolution.
   */
  i18nNames?: LocalizedNames;
}

export interface RecipeIngredient {
  /**
   * After the brand catalog refactor, this is a `catalog_ingredients.id`
   * (brand-level), not a per-store `inventory_items.id`. Cost lookups
   * resolve it to the current store's inventory_items row by matching
   * `inventory_items.catalog_id === itemId AND inventory_items.store_id
   * === currentStore.id`. Field name kept as `itemId` to avoid touching
   * every consumer; semantically it's a catalog id now.
   */
  itemId: string;
  itemName: string;
  quantity: number;
  unit: string;
}

export interface RecipePrepItem {
  prepRecipeId: string;
  prepRecipeName: string;
  quantity: number;
  unit: string;
}

export interface PrepRecipe {
  id: string;
  name: string;
  category: string;
  yieldQuantity: number;
  yieldUnit: string;
  notes: string;
  ingredients: PrepRecipeIngredient[];
  /** Brand-level after catalog refactor. storeId carries brand id for back-compat. */
  brandId: string;
  storeId: string;
  createdBy: string;
  createdAt: string;
  // Versioning
  version: number;
  isCurrent: boolean;
  parentId?: string;
  /**
   * Spec 040 P3 — per-locale name overrides for the prep recipe `name`.
   * See `LocalizedNames`.
   */
  i18nNames?: LocalizedNames;
}

export interface PrepRecipeIngredient {
  /**
   * For type='raw': a `catalog_ingredients.id` (brand-level).
   * For type='prep': a `prep_recipes.id` (sub-recipe reference).
   * Field name kept as `itemId` to avoid touching every consumer.
   */
  itemId: string;
  itemName: string;
  quantity: number;
  unit: string;
  // Base unit (source of truth for math)
  baseQuantity: number;
  baseUnit: string; // 'g' or 'fl_oz'
  // Sub-recipe support: 'raw' = inventory item, 'prep' = nested prep recipe
  type?: 'raw' | 'prep';
}

export interface IngredientConversion {
  id: string;
  /**
   * After the catalog refactor this is a catalog_ingredients.id.
   * Field name kept for back-compat; semantics shifted from per-store
   * inventory row to brand-level catalog row.
   */
  inventoryItemId: string;
  purchaseUnit: string;
  baseUnit: string;
  conversionFactor: number;
  netYieldPct: number;
}

export interface WasteEntry {
  id: string;
  itemId: string;
  itemName: string;
  quantity: number;
  unit: string;
  costPerUnit: number;
  reason: WasteReason;
  loggedBy: string;
  loggedByUserId: string;
  timestamp: string;
  notes: string;
  storeId: string;
}

export type WasteReason =
  | 'Expired'
  | 'Dropped/spilled'
  | 'Over-prepped'
  | 'Quality issue'
  | 'Theft'
  | 'Other';

export interface EODEntry {
  id: string;
  itemId: string;
  itemName: string;
  // Authoritative total in base units. Spec 172: null iff noNeed (DB CHECK
  // eod_entries_no_need_no_quantity_check). Numeric consumers MUST go through
  // isNumericEodEntry / numericEodSubmissions (src/lib/eodNoNeed.ts).
  actualRemaining: number | null;
  // Spec 172: "NO NEED — more than enough", no quantity. Absent on numeric
  // entries (mappers attach it only when true).
  noNeed?: boolean;
  unit: string;
  // Dual-entry (optional, only when hasCaseInfo)
  actualRemainingCases?: number;  // sealed cases counted
  actualRemainingEach?: number;   // loose units counted
  submittedBy: string;
  submittedByUserId: string;
  timestamp: string;
  date: string;
  storeId: string;
  notes: string;
}

export interface EODSubmission {
  id: string;
  date: string;
  storeId: string;
  storeName: string;
  // Spec 020 — per-vendor partitioning. `vendor_id NOT NULL` on
  // eod_submissions; populated post-migration via mode backfill across
  // each submission's eod_entries. New submissions always carry the
  // selected vendor id. `vendorName` is hydrated client-side from
  // useStore.vendors for display (server payload doesn't join the name).
  vendorId: string;
  vendorName?: string;
  submittedBy: string;
  submittedByUserId: string;
  timestamp: string;
  itemCount: number;
  status: 'draft' | 'submitted';
  entries: EODEntry[];
}

// ─── Spec 019: Any-time inventory count ─────────────────────────────
// New `inventory_counts` table is additive — it does NOT collapse the
// existing EOD path (eod_submissions). The 'eod' kind is intentionally
// excluded from this client union; EOD continues to flow through
// staff_submit_eod / submitEODCount. See spec 019 §Data model AC.
//
// Spec 098 adds 'weekly' — the staff weekly full-store count. It reuses the
// inventory_counts table (advisory snapshot) but is written ONLY via the
// dedicated submit_weekly_count RPC; the generic submit_inventory_count RPC
// keeps rejecting 'weekly' (defense-in-depth allowlist).
export type InventoryCountKind = 'spot' | 'open' | 'mid_shift' | 'close' | 'weekly';

// Spec 098 — per-store weekly-count status for the admin tab + staff banner.
// camelCase mirror of the weekly_count_status RPC return table.
export type WeeklyCountStatusValue =
  | 'not_scheduled'   // no cadence configured (due_dow NULL)
  | 'completed'       // a weekly count exists in the current window
  | 'open'            // uncompleted, before/within the window (banner shows)
  | 'overdue';        // uncompleted and it IS the due day (banner shows)

export interface WeeklyCountStatus {
  storeId: string;
  dueDow: number | null;          // 0=Sun..6=Sat, null when not_scheduled
  windowStart: string | null;     // YYYY-MM-DD, null when not_scheduled
  windowEnd: string | null;       // YYYY-MM-DD, null when not_scheduled
  status: WeeklyCountStatusValue;
  lastCountId: string | null;     // the in-window weekly count, if completed
  lastCountedAt: string | null;
}

/**
 * Spec 160 — camelCase mirror of one `items_last_counted` row.
 *
 * The RPC returns one row per `inventory_items` row in the store, so row
 * PRESENCE is never load-bearing: `lastCountedAt === null` is the one and only
 * "never counted at this store" signal (any kind, any source — nightly EOD plus
 * spot / open / mid_shift / close / weekly).
 */
export interface ItemLastCounted {
  itemId: string;
  /** ISO-8601, or null = never counted at this store (any kind, any source). */
  lastCountedAt: string | null;
}

export interface InventoryCountEntry {
  id: string;
  countId: string;
  itemId: string;
  itemName: string;                      // hydrated via catalog join
  actualRemaining: number | null;
  actualRemainingCases?: number | null;
  actualRemainingEach?: number | null;
  unit?: string | null;
  notes?: string | null;
  createdAt: string;
}

export interface InventoryCount {
  id: string;
  storeId: string;
  kind: InventoryCountKind;
  countedAt: string;
  submittedBy: string | null;
  submitterName?: string;                // hydrated via profiles join
  submittedAt: string;
  status: 'draft' | 'submitted';
  clientUuid?: string | null;
  notes?: string | null;
  createdAt: string;
  entries: InventoryCountEntry[];        // populated by fetchInventoryCount only
}

// List-row shape — no entries, includes derived itemCount.
export interface InventoryCountSummary {
  id: string;
  storeId: string;
  kind: InventoryCountKind;
  countedAt: string;
  submittedBy: string | null;
  submitterName?: string;
  submittedAt: string;
  status: 'draft' | 'submitted';
  itemCount: number;
  notes?: string | null;
}

export interface Vendor {
  id: string;
  /** Brand-scoped after catalog refactor. */
  brandId: string;
  name: string;
  contactName: string;
  phone: string;
  email: string;
  accountNumber: string;
  leadTimeDays: number;
  deliveryDays: string[];
  categories: string[];
  lastOrderDate?: string;
  // HH:MM in 24h (store local time). Cron fires 60/30/10 min before this on
  // the vendor's scheduled order days, unless the order has already been placed.
  orderCutoffTime?: string;
  // HH:MM in 24h (store local time). Locks the EOD count screen for this
  // vendor's items once this time passes. Falls back to the store-wide
  // eodDeadlineTime when not set. Distinct from orderCutoffTime, which gates
  // when the order itself must be placed with the vendor.
  eodDeadlineTime?: string;
  // Spec 115 (W-2) — the vendor's quick-order counting unit. 'case' (default)
  // → the quick-order builder divides counted units by the item's case_qty and
  // rounds UP to whole cases; 'unit' → counted units verbatim (spec 114
  // behavior). Brand-level. NOT optional: the DB column is NOT NULL DEFAULT
  // 'case', so every fetched vendor carries it and the segmented control's
  // value type stays total.
  orderUnit: 'case' | 'unit';
  // Spec 131 (AC-1) — per-vendor opt-in for the browser-extension cart-filler
  // (spec 132). true → this vendor's draft POs are picked up by the extension as
  // "pending orders". NOT optional: the DB column is NOT NULL DEFAULT false, so
  // every fetched vendor carries a boolean.
  extensionOrdering: boolean;
  // Spec 131 (AC-2) — the vendor's order page URL (BJ's landing / Sam's "Reorder
  // for Pickup using a List"). Nullable — null when the admin hasn't set one.
  orderPageUrl: string | null;
  // 2026-07 — vendor-specific "Import Order" file export (builds on spec 114
  // order codes). `orderImportFormat` tags which vendor file template this
  // vendor uses: undefined/'' = none (generic reorder export only), 'us_foods'
  // = the US Foods Import-Order CSV. `importDistributorNumber` / `importDepartment`
  // are that CSV's account-header values (DISTRIBUTOR e.g. '4147', DEPARTMENT
  // e.g. '0'); CUSTOMER NUMBER reuses `accountNumber`. All optional — a vendor
  // with no format set behaves exactly as before.
  orderImportFormat?: 'us_foods' | 'sysco' | '';
  importDistributorNumber?: string;
  importDepartment?: string;
  // Per-store US Foods CUSTOMER NUMBER override, keyed by store id. The US FOOD
  // vendor is brand-shared but each store has its own ship-to/customer number;
  // the export resolves `importCustomerNumbers[storeId]` and falls back to
  // `accountNumber`. Distributor/department stay vendor-level (division-scoped).
  importCustomerNumbers?: Record<string, string>;
  // Spec 149 (AC-14) — data-driven ORDER CHANNEL for the phone Approve Order
  // screen's single primary action. NULL/undefined = unset. The effective
  // channel is NEVER read from this field alone: it is resolved through
  // `resolveOrderChannel` (src/utils/orderChannel.ts), which enforces the R-3
  // precedence so this column can never contradict `extensionOrdering`.
  orderChannel?: OrderChannel | null;
  // Spec 149 — the Instacart Developer Platform retailer slug (e.g. 'sams_club').
  // Nullable; the `instacart` channel only engages when this is non-blank.
  instacartRetailerKey?: string | null;
}

export interface POSSaleItem {
  menuItem: string;
  qtySold: number;
  revenue: number;
  recipeId?: string;
  recipeMapped: boolean;
}

export interface POSImport {
  id: string;
  filename: string;
  importedAt: string;
  importedBy: string;
  date: string;
  storeId: string;
  items: POSSaleItem[];
}

export interface ReconciliationLine {
  itemId: string;
  itemName: string;
  posQtySold: number;
  recipeUsed: string;
  expectedDeduction: number;
  openingStock: number;
  eodRemaining: number;
  eodBy: string;
  eodTime: string;
  expectedRemaining: number;
  variance: number;
  unit: string;
  result: 'match' | 'mismatch' | 'review';
  /**
   * True when at least one recipe contributing to this line had a unit we
   * couldn't convert into the inventory item's tracking unit. The numeric
   * fields (expectedDeduction / variance) still reflect rows that DID
   * convert, but the line is forced to `result: 'review'` and the screen
   * surfaces a "Unit mismatch" badge so the admin knows to fix the recipe.
   */
  unitMismatch?: boolean;
}

export interface AuditEvent {
  id: string;
  timestamp: string;
  userId: string;
  userName: string;
  userRole: UserRole;
  storeId: string;
  storeName: string;
  action: AuditAction;
  detail: string;
  itemRef: string;
  value: string;
}

export type AuditAction =
  | 'EOD entry'
  | 'Item edit'
  | 'Item added'
  | 'Item deleted'
  | 'POS import'
  | 'Waste log'
  | 'User invite'
  | 'User deleted'
  | 'Recipe saved'
  | 'Recipe deleted'
  | 'Prep recipe saved'
  | 'Prep recipe deleted'
  | 'Stock adjusted'
  | 'Order missed'
  | 'Store user created'
  | 'Store user password set'
  | 'Store stocked';

export interface Store {
  id: string;
  /** Brand the store belongs to. Single-tenant for now (always "2AM PROJECT"). */
  brandId: string;
  name: string;
  address: string;
  status: 'active' | 'inactive';
  // HH:MM in 24h (store local time via the app's timezone). Used to schedule EOD reminders.
  eodDeadlineTime?: string;
  // Spec 098 — per-store weekly full-count due day-of-week.
  // 0=Sunday .. 6=Saturday (JS Date.getDay() convention). null/undefined =
  // no cadence configured = weekly count not scheduled (excluded from
  // reminders and overdue status).
  weeklyCountDueDow?: number | null;
  // Spec 149 — ZIP / postal code used SERVER-SIDE by the `instacart-cart-link`
  // edge function for the IDP retailer-availability lookup (OQ-2). `address` is
  // free text and is deliberately NOT parsed. null/undefined ⇒ the Instacart
  // channel is unavailable for this store and falls back (R-4).
  postalCode?: string | null;
}

export interface OrderDayVendor {
  vendorId?: string;
  vendorName: string;
  deliveryDay: string;
}

export interface OrderSchedule {
  [day: string]: OrderDayVendor[];
}

export interface OrderSubmission {
  id: string;
  storeId: string;
  /**
   * Spec 024 — hydrated client-side from `useStore.stores` in
   * `loadFromSupabase` so broadcast-notification builders + selectors
   * that compare against currentStore.name still match. Optional
   * because legacy callers (e.g. `OrdersScreen`) construct submissions
   * without it; the hydration backfills.
   */
  storeName?: string;
  day: string;
  date: string;
  vendorName: string;
  submittedBy: string;
  submittedAt: string;
}

export interface AppState {
  currentUser: User | null;
  currentStore: Store;
  /**
   * Spec 161 — where the session is in choosing its store. `AdminStack` mounts
   * the Cmd shell ONLY on `'ready'`; the other two render `StoreGatePicker`.
   * That is what keeps `currentStore` off its `{ id: '' }` placeholder for
   * every section behind the gate — they dereference `currentStore.`
   * unconditionally, ~130 sites.
   *
   *   'ready'     — a store is settled (or nobody is signed in). The default.
   *   'resolving' — `login()` fired, the visible store set isn't known yet.
   *                 Set SYNCHRONOUSLY so the shell never mounts during the
   *                 `fetchStores` window; the picker shows a spinner.
   *   'choosing'  — more than one visible store, waiting on the user.
   *
   * Never reaches `'choosing'` for a user with 0 or 1 visible stores — those
   * auto-land, mirroring the staff gate's `stores.length === 1` branch
   * (`src/screens/staff/navigation/StaffStack.tsx`).
   */
  storeGate: 'ready' | 'resolving' | 'choosing';
  /** The brand the current user is operating in. Single-tenant for now. */
  brand: Brand | null;
  /** Brand-level master ingredient list. */
  catalogIngredients: CatalogIngredient[];
  stores: Store[];
  users: User[];
  inventory: InventoryItem[];
  recipes: Recipe[];
  /**
   * Spec 040 P3 — widened from `string[]` to `{ name; i18nNames }[]` so
   * the categories list can localize its display labels. The `name` field
   * is the canonical English string (still the join key everywhere else
   * in the codebase); `i18nNames` carries the per-locale overrides.
   * Consumers that need a flat string list `.map((c) => c.name)`.
   */
  recipeCategories: RecipeCategory[];
  ingredientCategories: IngredientCategory[];
  prepRecipes: PrepRecipe[];
  wasteLog: WasteEntry[];
  eodSubmissions: EODSubmission[];
  vendors: Vendor[];
  posImports: POSImport[];
  posRecipeAliases: { pos_name: string; recipe_id: string; store_id: string | null }[];
  savedReports: ReportDefinition[];
  /**
   * Spec 016 — most-recent run per saved definition. Keyed by
   * `definitionId`. Full history stays in DB; the store holds only the
   * latest for the open detail view to render. Lazy-loaded by
   * `loadLatestRun(definitionId)` when a saved-report tile is opened —
   * NOT populated by `loadFromSupabase` to keep boot payload bounded.
   */
  reportRuns: Record<string, ReportRun>;
  /**
   * Spec 021 — last fetched reorder-list envelope for the current store.
   * `null` until ReorderSection opens and triggers
   * `loadReorderSuggestions`, so the section stays the lazy-load entry
   * point. Spec 175 — `loadFromSupabase` clears it on a store switch; on a
   * same-store reload it keeps it and silently refreshes it for its own
   * `asOfDate`. Spec 176 — a late result for a store the user has left is
   * dropped.
   */
  reorderPayload: ReorderPayload | null;
  reorderLoading: boolean;
  reorderError: string | null;
  /**
   * Spec 175 — the store id the current `reorderPayload` was fetched for,
   * captured at fetch start. Non-null only after a successful fetch, and
   * nulled in the same write as every payload clear. `loadFromSupabase`
   * compares it with the CURRENT store (spec 175 A′, which since spec 176 runs
   * only for the current store) to tell a store switch (clear) from a
   * same-store reload (keep plus silent refresh). `loadReorderSuggestions`
   * never writes a result for a store that is no longer current (spec 176
   * R-1), and `recordExportedOrder` refuses when it differs from the export's
   * snapshot store (spec 176 R-2). Mirrors spec 160's `lastCountedStoreId`.
   */
  reorderStoreId: string | null;
  /**
   * Spec 151 (R-G) — the "last time" annotation for the ordering surfaces,
   * keyed by vendorId. TRI-STATE, and the distinction is load-bearing:
   *  - `null`  ⇒ NOT LOADED (or the read failed) — render NOTHING (AC-17: no
   *    context line, no card-level line, no toast, no spinner).
   *  - `{}`    ⇒ loaded, no vendor has an anchor — every card renders AC-9's
   *    "NO PRIOR ORDER ON RECORD".
   *  - populated ⇒ per-line context for the vendors present.
   * Without the tri-state every card would claim NO PRIOR ORDER ON RECORD for
   * the whole load window, which the spec's honesty rule forbids. Cleared to
   * `null` on store switch (stale cross-store context would be a correctness
   * bug, not a cosmetic one).
   */
  lastOrderContext: LastOrderContext | null;
  /**
   * Spec 138 §3 — per-session inline order-quantity edits on the reorder cards,
   * keyed `vendorId → itemId → base (COUNTED) units`. A client-only overlay on
   * top of the server suggestions: an absent entry means "use the computed
   * suggestion" (`reorderEdits[vendorId]?.[itemId] ?? item.suggestedUnits`). NOT
   * persisted — mirrors the spec-135 per-card collapse posture. Reset per vendor
   * after that vendor's export / Fill cart (AC-7) and wholesale on store switch /
   * as-of-date change. Feeds every order artifact (CSV / PDF / quick-order text /
   * Fill-cart handoff) + the on-card est-cost/KPI recompute.
   */
  reorderEdits: Record<string, Record<string, number>>;
  /**
   * Spec 060 — server-computed per-recipe capacity for the active
   * store. Keyed by `recipeId` for O(1) lookup from
   * `RecipesSection`'s inline badge. Populated as a fire-and-forget
   * tail of `loadFromSupabase`; cleared (set to `{}`) on store
   * switch so the prior store's numbers never leak. The shape is
   * the `MenuCapacityRow` returned by `db.fetchMenuCapacity`.
   */
  menuCapacity: Record<string, MenuCapacityRow>;
  /**
   * Spec 160 — `itemId → ISO last-counted timestamp`, or `null` = never
   * counted at this store. Populated as a fire-and-forget tail of
   * `loadFromSupabase` via `loadItemsLastCounted` (one `items_last_counted`
   * RPC per store view — AC-20); cleared on store switch.
   *
   * A MISSING key is NOT "never counted" — read it together with
   * `lastCountedLoaded` (see below).
   */
  lastCountedByItem: Record<string, string | null>;
  /**
   * Spec 160 — which store `lastCountedByItem` describes. Guards the window
   * during a store switch in which the map still holds the PREVIOUS store's
   * item ids; consumers compare it against `currentStore.id` before rendering.
   */
  lastCountedStoreId: string | null;
  /**
   * Spec 160 — `false` means "not loaded yet OR the load failed", and drives
   * AC-9's neutral `—` placeholder. Three fields rather than one because an
   * empty `Record` alone cannot distinguish "still loading" from "every item
   * has never been counted", and rendering the latter while the former is true
   * is exactly the bug this spec exists to fix.
   */
  lastCountedLoaded: boolean;
  auditLog: AuditEvent[];
  orderSchedule: OrderSchedule;
  orderSubmissions: OrderSubmission[];
  timezone: string;
  darkMode: boolean;
  /**
   * Spec 038: per-user preferred chrome language. One of 'en' | 'es' |
   * 'zh-CN' (see `Locale` in `src/i18n/index.ts` — single source of
   * truth). Hydrated at boot from localStorage / AsyncStorage (web
   * synchronous, native async) and overridden after login by
   * profiles.locale via hydrateLocale. The persisting setter is
   * setLocale (writes through to profiles.locale via db.saveLocale).
   */
  locale: Locale;
  /**
   * Spec 008: per-user Cmd UI sidebar layout override. `null` means
   * uncustomized (the InventoryDesktopLayout hardcoded default groups
   * render verbatim). Populated from profiles.sidebar_layout at login;
   * mutated only via setSidebarLayoutOverride which persists optimistically.
   */
  sidebarLayoutOverride: SidebarLayoutOverride | null;
  notifications: AppNotification[];
  /**
   * Spec 120 — brand-scoped submission notification feed for the Cmd UI
   * bell. Named distinctly from `notifications` (the EOD-reminder inbox)
   * to avoid clobbering that pre-existing slice. Newest-first, capped at
   * the last 30 days / 50 rows server-side. `submissionUnreadCount` is the
   * badge source (an RPC anti-join count, not `filter(!read).length`, so it
   * stays correct even when the feed is capped). See spec 120 §6.
   */
  submissionNotifications: AdminNotification[];
  submissionUnreadCount: number;
  /**
   * Spec 024 — gate for the "loading…" splash during `loadFromSupabase`.
   * The useStore initial-state literal sets this to `false`; the action
   * flips it `true` on entry and back to `false` in the `finally`. Not
   * optional — readers (legacy `AppNavigator`) assume the field exists.
   */
  storeLoading: boolean;
  /**
   * Spec 152 — "the last data load found no user session".
   *
   * `loadFromSupabase` probes `hasActiveSession()` before it fetches and, when
   * the session is gone, RETURNS EARLY with this flag raised instead of
   * replacing every slice with anon-empty reads (an RLS-denied read is a
   * `200 []`, indistinguishable from "no data" — the 2026-08-03 incident).
   * Drives `SessionLostBanner` and the TitleBar indicator's signed-out state.
   *
   * Self-healing: the next successful load clears it. `dismissSessionLost`
   * hides the banner without asserting the session came back, and
   * `handleSessionLost` / `logout` clear it on the way to the sign-in screen.
   */
  sessionLost: boolean;
  /**
   * Spec 111 — full-screen "Switching stores…/brands…" takeover flag.
   * `null` = no switch in flight (overlay hidden). Set to `'store'` by
   * `setCurrentStore` on a real store change (target id differs AND the
   * previous id is non-empty — boot/login must NOT trigger it) and to
   * `'brand'` by `setCurrentBrandId`'s brand-switch branch BEFORE it
   * delegates to `setCurrentStore`. `setCurrentStore` only ESCALATES from
   * `null` (never `'brand' → 'store'`), so a brand switch keeps the brand
   * copy for its whole window. Reset to `null` at the single completion
   * point of `loadFromSupabase` (the `finally`, alongside `storeLoading`)
   * so success AND error both clear it — no standalone timeout. The
   * literal union (not a boolean) drives the copy variant off one field.
   * The overlay renders iff `switching !== null` (single-field gate);
   * background realtime reloads toggle `storeLoading` but never `switching`,
   * so they never paint the overlay.
   */
  switching: 'store' | 'brand' | null;
  /**
   * Per-item unit-conversion rows used to bridge recipe units (oz, fl_oz,
   * ea, ...) to the inventory item's tracking unit (cases, bags, ...).
   * Always initialized to `[]` by `useStore`; never undefined at runtime.
   * Read by `convertToItemUnit` (src/utils/unitConversion.ts) when
   * caseQty/subUnitSize alone can't bridge the units (e.g. custom packs).
   */
  ingredientConversions: IngredientConversion[];
  /**
   * Spec 012b — super-admin's explicit brand-context override. NULL
   * means:
   *   - super-admin: "All brands" mode → app navigates to Brands section
   *   - non-super-admin: NOT USED (the picker is hidden; brand is implicit
   *     via profiles.brand_id, surfaced through the existing `brand` slice)
   */
  currentBrandId: string | null;
  /** Spec 012b — full brands list (super-admin only). Empty array for
   *  non-super-admin since the brand picker / Brands section are hidden
   *  for them. Populated by loadBrandsList action at login for super-admins. */
  brandsList: Brand[];
}

export interface ReportDefinition {
  id: string;
  storeId: string;
  templateId: 'variance' | 'waste' | 'cogs' | 'vendor' | 'velocity' | 'custom';
  name: string;
  scope?: 'this_store' | 'all_stores';
  /**
   * Per-template params. Shape is template-dependent; the dispatcher
   * RPC `report_run` accepts whatever is here as `jsonb` and the
   * specific runner coerces / defaults. Stays `Record<string, unknown>`
   * for forward-compat so adding a new template doesn't churn the
   * frontend type wall.
   *
   * Per-template expected keys (informational — runners default
   * missing keys, so this is what the modal SHOULD send):
   *  - `cogs` (Spec 017 / REPORTS-2): `{ range?: 'last_30d' | 'this_month' | 'last_full_month' | 'last_90d', from?: 'YYYY-MM-DD', to?: 'YYYY-MM-DD', by?: 'category' | 'item' }`.
   *    `range` is informational (drives the chip label); `from`/`to` are authoritative.
   *  - `waste` (Spec 034): `{ range?: 'last_30d' | 'this_month' | 'last_full_month' | 'last_90d', from?: 'YYYY-MM-DD', to?: 'YYYY-MM-DD', by?: 'reason' | 'category' | 'item' }`.
   *    Same shape as cogs but with an extra `'reason'` value on the `by` axis.
   *  - Other templates: TBD per their own specs.
   */
  params?: Record<string, unknown>;
  createdBy?: string;
  createdAt: string;
}

/**
 * Spec 016 (REPORTS-1) — uniform output envelope returned by every
 * `report_run_<template>` RPC. The detail frame trusts this shape;
 * `kpis`/`columns`/`rows` are always non-null arrays, `series` is
 * either an array or null. The `_status`/`_message` keys are
 * envelope metadata used by the dispatcher to flag templates whose
 * runner hasn't been wired yet.
 *
 * Spec 037 — the `report_run_custom` runner adds two optional metadata
 * fields (`_truncated`, `_row_count`). Other runners do not emit them;
 * the FE branches on `templateId === 'custom'` for any rendering that
 * relies on these keys. Optional so other runners keep typechecking.
 */
export interface ReportRunOutput {
  kpis: Array<{
    label: string;
    value: string | number;
    tone?: 'ok' | 'warn' | 'danger' | null;
  }>;
  columns: Array<{
    key: string;
    label: string;
    align?: 'left' | 'right' | null;
  }>;
  rows: Array<Record<string, unknown>>;
  series: Array<{ label: string; x: string; y: number }> | null;
  _status?: 'not_implemented';
  _message?: string;
  // Spec 037 — custom-SQL runner only. Other runners do not emit these.
  _truncated?: boolean;
  _row_count?: number;
}

/**
 * Spec 016 (REPORTS-1) — single execution of a report definition (or
 * an ad-hoc template + params with no saved definition). Append-only
 * history; the latest row per `definitionId` is what the detail frame
 * displays.
 */
export interface ReportRun {
  id: string;
  definitionId: string | null;
  templateId: string;
  storeId: string;
  params: Record<string, unknown>;
  output: ReportRunOutput | null;
  status: 'pending' | 'ok' | 'error';
  errorMessage: string | null;
  ranAt: string;
  ranBy: string | null;
}

/**
 * Spec 021 — per-vendor reorder suggestion. `'eod'` means the vendor's
 * `on_hand` came from today's EOD `actual_remaining` (authoritative);
 * `'stock'` means it fell back to `inventory_items.current_stock`
 * (last-known snapshot — manager hasn't counted this vendor yet).
 */
export type OnHandSource = 'eod' | 'stock';

/**
 * Spec 021 — one line in a reorder vendor card. `pendingPoQty` is the
 * "inbound" segment of the `on hand | inbound | par → order` breakdown.
 * v1 always returns 0 (see spec §1 — `po_items` isn't a real write
 * target yet); the column exists so the v2 swap is transparent.
 *
 * `flags` is a lowercase-token string array surfaced as icons next to
 * the item name. Known tokens:
 *   - `'no_par'`           — par_level NULL or 0
 *   - `'no_usage_rate'`    — usage_per_portion NULL or 0
 *   - `'eod_missing_for_item'` — this row's OWN vendor submitted today's
 *     EOD but it has no numeric entry for THIS item, no other vendor's
 *     submitted EOD for the same store + date counted it (spec 201 borrow
 *     source), and it is not marked NO NEED (spec 172). The row fell back
 *     to current_stock. A row that borrowed another vendor's count is NOT
 *     flagged. Vendor-level `onHandSource` is unaffected.
 *   - `'truncated'`        — recipe-graph depth cap hit during forecast.
 */
export interface ReorderItem {
  itemId: string;
  itemName: string;
  unit: string;
  onHand: number;
  pendingPoQty: number;
  parLevel: number;
  usageForecasted: number;
  parReplacement: number;
  suggestedQty: number;
  costPerUnit: number;
  estimatedCost: number;
  /** Spec (2026-07) — true when below par and should be ordered; false for
   *  at/above-par items surfaced only when the caller passes
   *  `include_stocked`. Optional: the admin db.ts mapper does NOT set it (its
   *  payload is below-par only), so `undefined` is treated as `true`. The
   *  staff Reorder screen uses it to split "Needs to Order" vs "Have enough
   *  stock" and colour the rows. */
  needsOrder?: boolean;
  // Spec 088 — case-based ordering. `caseQty` is units-per-case from the
  // catalog (always present; `1` when no case size). `suggestedCases` is
  // the whole-case order (ceil of suggestedQty / caseQty) and is `null`
  // when `caseQty <= 1` (no case size → base unit unchanged).
  // `suggestedUnits` is the server-authoritative ordered base-unit total
  // (= suggestedCases × caseQty for case items, else suggestedQty); the FE
  // reads it verbatim rather than re-deriving cases × caseQty. Estimated
  // cost is already case-rounded server-side and rides on `estimatedCost`.
  caseQty: number;
  suggestedCases: number | null;
  suggestedUnits: number;
  flags: string[];
  /**
   * Spec 100 — per-item localized-name overrides surfaced by the
   * `report_reorder_list` RPC from `catalog_ingredients.i18n_names`.
   * Optional + defaults to `{}` so the admin path (which never reads it)
   * and any pre-migration payload tolerate absence. Rendered via
   * `getLocalizedName({ name: itemName, i18nNames }, locale)` on the staff
   * reorder screen only — EOD/Weekly already do the same. Mirrors the
   * optional `i18nNames?` on the catalog/inventory types above.
   */
  i18nNames?: LocalizedNames;
  /**
   * Spec 102 (OQ-1) — coincident-schedule hint. When a shared item is
   * scheduled under 2+ of its vendors the same as-of day it legitimately
   * appears under EACH of those vendor cards; this surfaces "also available
   * from N other vendor(s)" so the manager doesn't double-order. Additive
   * keys on the (unchanged-shape) reorder payload:
   *  - `otherVendorCount` = the item's total linked-vendor count − 1
   *    (0 for a single-vendor item ⇒ no hint renders; existing rows
   *    unaffected).
   *  - `alsoFromVendors` = the OTHER linked vendors (id + name), excluding
   *    the card's own vendor — the names the hint lists.
   * Both default to `0` / `[]` so any pre-migration payload tolerates
   * absence. Advisory text only; it does NOT change which card the item
   * appears on. Hydrated by both the admin `db.mapReorderVendor` and the
   * staff `fetchReorder` mapper from `other_vendor_count` / `also_from_vendors`.
   */
  otherVendorCount?: number;
  alsoFromVendors?: Array<{ vendorId: string; vendorName: string }>;
  /**
   * Spec 201 (R5) — "primary vendor wins" hint. On a coincident order-out
   * day (2+ of the item's linked vendors order out on the as-of weekday and
   * the item's primary is one of them) the server drops the item from every
   * coincident non-primary card; the PRIMARY's row carries those vendors here
   * (id + name, sorted by name). Non-empty ONLY on that row; `[]` on every
   * other row and on non-coincident days. Optional so a pre-201 payload
   * (absent key) reads as `[]`. Hydrated by both the admin
   * `db.mapReorderVendor` and the staff `fetchReorder` mapper from
   * `yielded_from_vendors`. When non-empty the UI renders "also from …"
   * (admin: with a switch) INSTEAD of the spec 102 "order from one" line.
   */
  yieldedFromVendors?: Array<{ vendorId: string; vendorName: string }>;
}

/**
 * Spec 021 — one vendor's reorder card. `scheduleKnown=false` means the
 * vendor has no `order_schedule` row; the RPC falls back to a 7-day
 * default and surfaces a `_warnings` entry. The UI badges this so the
 * manager knows the cadence is an assumption.
 */
export interface ReorderVendor {
  vendorId: string;
  vendorName: string;
  scheduleKnown: boolean;
  nextDeliveryDate: string;       // YYYY-MM-DD
  daysUntilNextDelivery: number;
  onHandSource: OnHandSource;
  eodSubmittedAt: string | null;  // ISO-8601 or null
  items: ReorderItem[];
  vendorTotalCost: number;
  /**
   * Spec 123 — true when a non-cancelled purchase_orders row exists for
   * (store, this vendor, the reorder list's as-of/reference date). Drives the
   * persistent "PO CREATED" (disabled) button state. Computed server-side by
   * report_reorder_list against v_as_of_date; keyed to the same date the card
   * renders for. `false` for legacy null-reference_date drafts (never matched).
   */
  hasPo?: boolean;
}

/**
 * Spec 021 — payload returned by `report_reorder_list(uuid, jsonb)`.
 * `vendors` is already filtered: vendors with zero suggested items are
 * dropped server-side. KPIs reflect only the surfaced vendors.
 * `warnings` is non-fatal — currently used for vendors without an
 * `order_schedule` row (one warning per such vendor).
 */
export interface ReorderPayload {
  asOfDate: string;
  vendors: ReorderVendor[];
  kpis: {
    vendorCount: number;
    itemCount: number;
    totalEstimatedCost: number;
    eodSourcedVendorCount: number;
    stockFallbackVendorCount: number;
  };
  // `vendor` is an optional, frontend-parsed convenience field: for
  // `code === 'schedule_unknown'` warnings the staff Reorder screen extracts
  // the vendor name from the server-built `message` so it can re-localize the
  // warning (spec follow-up). It is undefined for warnings produced outside
  // that parse path (e.g. the admin db.ts mapper), which is why it's optional.
  warnings: Array<{ code: string; message: string; vendor?: string }>;
}

/**
 * Spec 105 — one item's reorder suggestion computed against a CALLER-SUPPLIED
 * counted on-hand (the inventory-count history detail's below-par inline hint).
 * Returned by the `report_reorder_for_counted_onhand(uuid, jsonb, jsonb)` RPC,
 * mapped in `db.fetchReorderForCountedOnHand`.
 *
 * This is a deliberate **cost-free subset** of `ReorderItem`: the RPC omits
 * every `$`/cost field (`costPerUnit` / `estimatedCost` / vendor totals) because
 * spec 105 surfaces only quantity + timing — do NOT reuse `ReorderItem` here,
 * whose missing cost fields would surface as misleading `0`s. The quantity
 * (`parReplacement` / `usageForecasted` / `suggestedQty` / `suggestedCases` /
 * `suggestedUnits`) and timing (`daysUntil` / `nextDeliveryDate` /
 * `scheduleKnown`) semantics are IDENTICAL to `ReorderItem`, so the same
 * numbers the Reorder screen shows render here. `daysUntil` is the item's
 * SOONEST vendor (min across its linked vendors) — "when the next truck that
 * carries this item arrives".
 *
 * `flags` is the item-grain subset of the engine vocabulary: `'no_par'` /
 * `'no_usage_rate'` / `'truncated'` (the EOD-only `'eod_missing_for_item'`
 * token is absent — the counted total IS the on-hand snapshot, no EOD path).
 */
export interface CountedReorderItem {
  itemId: string;
  onHand: number;
  parLevel: number;
  parReplacement: number;
  usageForecasted: number;
  suggestedQty: number;
  caseQty: number;
  suggestedCases: number | null;
  suggestedUnits: number;
  daysUntil: number;
  nextDeliveryDate: string;        // YYYY-MM-DD ('' if unknown)
  scheduleKnown: boolean;
  flags: string[];
}

// ─── Spec 212 — weekly count summary (P1) ────────────────────────────────
// camelCase mirrors of the `report_weekly_count_summary` and
// `report_weekly_count_lowstock` envelopes
// (supabase/migrations/20261201120000_weekly_count_summary.sql), mapped in
// `db.fetchWeeklyCountSummary` / `db.fetchWeeklyCountLowStock`.

/** One weekly count in the summary chain / picker. `localDate` is the
 *  server's America/New_York YYYY-MM-DD (the window math's date), so picker
 *  labels match the window whatever the browser's time zone. */
export interface WeeklyCountRef {
  id: string;
  countedAt: string;
  localDate: string;
}

/** The comparison window: previous count's date (exclusive) → this count's
 *  date (inclusive). `days` is always >= 1. */
export interface WeeklyCountWindow {
  startExclusive: string;
  endInclusive: string;
  days: number;
}

/** One item of THIS count, aggregated per item (counted units). */
export interface WeeklyCountSummaryEntry {
  itemId: string;
  /** Catalog name; null when the item no longer resolves. */
  itemName: string | null;
  qty: number;
  cases: number | null;
  each: number | null;
  /**
   * The item's qty in the PREVIOUS weekly count. `null` means "not counted
   * last week", which is NOT the same as 0. Never `?? 0` this (spec 151 R-10
   * hazard): a zero would silently drag the item into the both-counted
   * comparison.
   */
  prevQty: number | null;
  /** Leading chain counts (>= 1, this count included) with the same qty. */
  unchangedStreak: number;
}

/** An item in the previous count but not in this one (OQ-4 note). */
export interface WeeklyCountPreviousOnlyEntry {
  itemId: string;
  itemName: string | null;
  qty: number;
}

export interface WeeklyCountSummaryPayload {
  storeId: string;
  /** Picker list, newest first (server limit 104). */
  weeklyCounts: WeeklyCountRef[];
  /** `null` ⇔ the store has no weekly counts (empty envelope, not an error). */
  count: WeeklyCountRef | null;
  /** `null` ⇔ this is the store's first weekly count. */
  previous: WeeklyCountRef | null;
  window: WeeklyCountWindow | null;
  /** Rows in the count's chain, this count included (0 when no count). */
  chainDepth: number;
  entries: WeeklyCountSummaryEntry[];
  previousOnly: WeeklyCountPreviousOnlyEntry[];
}

/** One counted item (with >= 1 vendor link) from the low-stock sibling RPC,
 *  evaluated on THIS count's on-hand as of the count's local date. */
export interface WeeklyCountLowStockRow {
  itemId: string;
  itemName: string;
  unit: string;
  onHand: number;
  /** RPC par (`inventory_items.par_level` at query time). Picks the spec 105
   *  suggestion fetch set in `loadWeeklySummary` (spec 212 SF-1); the panels'
   *  display classification still uses today's `inventory` par. */
  parLevel: number;
  nextDeliveryDate: string | null;   // YYYY-MM-DD
  daysUntil: number | null;
  usagePerDay: number;
  projectedOnHand: number;
  lowStock: boolean;
  nextVendorId: string | null;
  nextVendorName: string | null;
  scheduleKnown: boolean;
}

/**
 * Spec 212 D-9 — the `weeklySummary` slice (P1 fields). Derived dollars and
 * classifications are NOT stored here; components compute them with the pure
 * helpers in `weeklySummaryMath.ts` against today's `inventory`.
 */
export interface WeeklySummaryState {
  /** Store the payload describes; consumers compare against the active store. */
  storeId: string | null;
  /** Resolved count id (the latest one when the load asked for "latest"). */
  countId: string | null;
  status: 'idle' | 'loading' | 'ready' | 'error';
  base: WeeklyCountSummaryPayload | null;
  /** `null` = not loaded yet / failed (see `panelErrors.lowStock`). */
  lowStock: WeeklyCountLowStockRow[] | null;
  /** Spec 105 suggestion per urgent item; `null` = not loaded / failed. */
  suggestions: Record<string, CountedReorderItem> | null;
  panelErrors: { lowStock?: true };
}

/**
 * Spec 151 — "last time" context for the ordering surfaces, returned by the
 * `report_last_order_context(uuid, uuid[], date)` RPC and mapped in
 * `db.fetchLastOrderContext`.
 *
 * `confidence`:
 *  - `'placed'`   — a `sent`/`partial`/`received` purchase order, or an
 *    `ordered` approval. Renders with no qualifier.
 *  - `'recorded'` — a `draft` purchase order (e.g. a cart-filled BJ's order
 *    nobody marked sent) or an `approved`-but-not-ordered approval. Renders
 *    the muted NOT CONFIRMED qualifier (AC-3) — a real decision we will not
 *    overstate as placed.
 */
export type LastOrderConfidence = 'placed' | 'recorded';
export type LastOrderSource = 'purchase_order' | 'order_approval';

/**
 * One item's figures on the anchoring order/count, in BASE (counted) units —
 * the same basis `po_items.ordered_qty` / `order_approvals.lines[].qty_base` /
 * `eod_entries.actual_remaining` persist. The client converts to cases for
 * display via `poCaseDisplay` (spec 151 design guidance 4).
 *
 * `null` and `0` are SEMANTICALLY DIFFERENT and must never be collapsed
 * (spec 151 R-10):
 *  - `orderedQtyBase === null` ⇒ the item was not on the anchor order (AC-8 →
 *    "NOT ORDERED"); `0` ⇒ it was on the order for zero.
 *  - `countedQtyBase === null` ⇒ no matching entry on the anchoring count
 *    (AC-7 → the COUNTED clause is omitted entirely); `0` ⇒ counted zero.
 */
export interface LastOrderContextItem {
  itemId: string;
  orderedQtyBase: number | null;
  countedQtyBase: number | null;
}

/**
 * One vendor's anchor. A vendor with NO anchor is OMITTED from the RPC's
 * `vendors[]` (spec 151 R-D) — structurally, so no unanchored "NOT ORDERED"
 * claim is expressible.
 */
export interface LastOrderContextVendor {
  vendorId: string;
  lastOrderDate: string;                       // YYYY-MM-DD, never ''
  confidence: LastOrderConfidence;
  source: LastOrderSource;
  sourceId: string;
  countedDate: string | null;
  itemsTruncated: boolean;
  items: Record<string, LastOrderContextItem>; // keyed by itemId
}

/**
 * Keyed by vendorId. At the store-slice level the type is
 * `LastOrderContext | null`, where `null` means NOT LOADED (or the read
 * failed) and renders NOTHING — the tri-state of spec 151 R-G. An empty
 * object means "loaded, no vendor has an anchor" and renders AC-9's
 * card-level empty line.
 */
export type LastOrderContext = Record<string, LastOrderContextVendor>;

/**
 * Spec 060 — one row per recipe from `compute_menu_capacity` RPC.
 * Mapped from snake_case → camelCase in `db.fetchMenuCapacity`.
 *
 * Field semantics:
 *  - `hasRecipe=false` → no BOM defined; UI renders "no recipe
 *    defined" in place of the capacity number.
 *  - `makeableQty` is `null` when no constraint binds (no BOM,
 *    or prep chain with zero leaf ingredients). For
 *    `hasRecipe=true && makeableQty=null` the badge renders
 *    nothing; the no-recipe label is gated by `hasRecipe`.
 *  - `bindingCatalogId` always points at a LEAF ingredient
 *    (a raw catalog row), even when the constraint surfaced
 *    through a prep recipe. The UI shows "limited by: flour"
 *    not "limited by: sauce X".
 *  - `bindingShortfall` is "how much more of the binding
 *    ingredient is needed to make ONE more of this menu item",
 *    in the catalog's unit, clamped at >= 0.
 *  - `lowIngredientCount` is the count of DISTINCT catalog
 *    ingredients (direct + transitive prep leaves) with
 *    `current_stock < par_level` in the caller's store; rows
 *    with `par_level <= 0` / NULL are excluded (cf. spec edge case).
 *  - `hasUnitMismatch=true` → at least one recipe line declared
 *    a unit string different from the catalog's. UI qualifies
 *    the number with `~`. See spec 060 §2 — server-side unit
 *    conversion is deferred to a future cleanup.
 *  - `truncated=true` → recursive prep walk hit the depth-5 cap
 *    with graph left to explore. UI qualifies with `?`.
 */
export interface MenuCapacityRow {
  recipeId: string;
  storeId: string;
  hasRecipe: boolean;
  makeableQty: number | null;
  bindingCatalogId: string | null;
  bindingCatalogName: string | null;
  bindingShortfall: number | null;
  lowIngredientCount: number;
  hasUnitMismatch: boolean;
  truncated: boolean;
}

/**
 * Spec 102 — one item row from `report_weekly_lowstock(uuid, jsonb)`,
 * mapped snake_case → camelCase in the staff WeeklyCount screen's inline
 * `fetchLowStock` (src/screens/staff/screens/WeeklyCount.tsx, staff-subtree
 * direct-`supabase.rpc` carve-out). The weekly full-store count is ADVISORY
 * (AC-H): this carries the shared on-hand and a low-stock warning per
 * ingredient; it creates no orders/POs.
 *
 *  - `onHand` is the SHARED on-hand (one number per item — EOD-first /
 *    current_stock fallback, item-grained, NOT exploded per vendor link).
 *  - `nextDeliveryDate` (YYYY-MM-DD) is the NEAREST delivery across ALL the
 *    item's vendors (OQ-4) — `min(next_delivery_date)` over its links.
 *  - `daysUntil` = nextDeliveryDate − asOfDate.
 *  - `usagePerDay` is the trailing-7d depletion rate ÷ 7 (0 when no usage
 *    signal — same degrade as the reorder runner).
 *  - `projectedOnHand` = onHand − usagePerDay × max(0, daysUntil).
 *  - `lowStock` = projectedOnHand < 0 (runs out before the nearest
 *    delivery); when `usagePerDay = 0` it falls back to `onHand <= 0` so a
 *    zero-stock item still warns, else false (conservative — no usage rate
 *    ⇒ don't cry wolf).
 *
 * Only items with ≥1 vendor link appear (a no-vendor item has no next
 * delivery to compare against; the screen renders its on-hand with no
 * badge — it is simply absent from this payload).
 */
export interface WeeklyLowStockItem {
  itemId: string;
  itemName: string;
  unit: string;
  onHand: number;
  nextDeliveryDate: string;
  daysUntil: number;
  usagePerDay: number;
  projectedOnHand: number;
  lowStock: boolean;
}

/**
 * Spec 102 — payload returned by `report_weekly_lowstock(uuid, jsonb)`,
 * mapped in the staff WeeklyCount screen's inline `fetchLowStock` (staff
 * carve-out). Advisory low-stock-vs-next-delivery data for the weekly
 * full-store count (US-5). `items` is one row per store item with ≥1 vendor
 * link.
 */
export interface WeeklyLowStock {
  asOfDate: string;
  items: WeeklyLowStockItem[];
}

export interface AppNotification {
  id: string;
  message: string;
  timestamp: string;
  read: boolean;
}

/**
 * Spec 120 — brand-scoped submission notification (admin Cmd UI bell).
 * Distinct from `AppNotification` (the per-user EOD-reminder inbox): these
 * rows are generated by DB triggers on the 5 submission events, carry
 * brand/store/actor/type scoping, and track per-viewer read state via a
 * `notification_reads` join. The `read` flag is resolved per-viewer at
 * read time from the RLS-clipped embed of the caller's own read rows.
 * See spec 120 §5. Names are denormalized at trigger time (§1).
 */
export type SubmissionNotificationType =
  | 'eod'
  | 'weekly'
  | 'waste'
  | 'receiving'
  | 'po'
  // Spec 121 — a scheduled EOD count a store failed to submit by its
  // deadline. Distinct from the five submission-arrived types: rendered with
  // a RED row dot (vs accent) and turns the bell badge red when unread, so a
  // miss is impossible to overlook. The `actor_name` slot carries the
  // scheduled vendor name (there is no submitter/actor for a miss).
  | 'missed_eod'
  // Spec 126 — a staff-filed problem report. `actor_name` carries the reporter,
  // `body` the free-text message, `category` the badge token (one of
  // equipment/inventory/app_tech/other). source_id = the staff_reports row id.
  | 'issue'
  // Spec 149 — an EOD count landed for an order-configured vendor with at least
  // one below-par item, so a suggested order is ready to review. Emitted
  // INSTEAD of the routine `eod` row for that submission (AC-3), so there is
  // never a double ping. `actor_name` carries the submitter, `body` the VENDOR
  // NAME (the spec-126 general-purpose free-text column), source_id the
  // eod_submissions row id — which is what the phone sheet's deep link resolves
  // the vendor + business date from. Badge/dot color is UNCHANGED accent
  // (AC-4): red stays reserved for `missed_eod`.
  | 'order_ready'
  // Spec 162 — the cart-filler extension tried to place a BJ's order and did
  // NOT get it through. `actor_name` carries the operator who ran it, `body` a
  // "<vendor> · <what went wrong>" summary, source_id the
  // vendor_order_attempts row id — the ATTEMPT, not the PO, so a retried order
  // notifies again instead of being deduped away by
  // notifications_type_source_uidx.
  //
  // `actor_user_id` is deliberately NULL on these rows (see emit_order_failed):
  // an unattended auto-place means the operator walked away, so the spec-120
  // "never push the actor about their own action" rule would suppress the push
  // for exactly the person who needs it.
  //
  // Rendered RED (badge + dot), joining `missed_eod`. Spec 121 reserved red for
  // "a count was missed"; spec 162 widens that reservation to "something needs
  // you NOW", which an order that never reached the vendor is.
  | 'order_failed'
  // Spec 180 — an already-submitted EOD count was edited (re-submitted), or a
  // count was re-promoted after a submitted→draft demotion. One row PER EDIT:
  // source_id is a per-edit event id (gen_random_uuid()), NOT the submission,
  // so N edits give N rows; `submissionId` carries the eod_submissions id.
  // `body` carries the VENDOR NAME (same slot as `order_ready`), `actor_name`
  // / `actor_user_id` the EDITOR (auth.uid() at write time). Never
  // re-classified as `order_ready`. Badge/dot color stays accent (not urgent).
  | 'eod_update';

export interface AdminNotification {
  id: string;
  brandId: string;
  storeId: string;
  actorUserId: string | null;
  actorName: string | null;
  storeName: string | null;
  type: SubmissionNotificationType;
  sourceId: string;
  createdAt: string;
  read: boolean;
  // Spec 126 — populated for `issue` rows; reused by spec 149 (`order_ready`,
  // the vendor name) and spec 162 (`order_failed`, "<vendor> · <what went
  // wrong>"). NULL/undefined for every other type.
  body?: string;
  category?: string;
  // Spec 180 — set only on `eod_update` rows: the eod_submissions id the edit
  // applied to (for `eod` / `order_ready` the submission id is `sourceId`).
  // NULL/undefined on every other type.
  submissionId?: string | null;
}

/**
 * Spec 008: per-user Cmd UI sidebar override list. Stored in
 * profiles.sidebar_layout (jsonb). NULL on the row OR `null`/`undefined`
 * here means "use the hardcoded default groups array verbatim".
 *
 * Override semantics (see spec 008 §2 + §7):
 *   - One entry per customized item; items not present inherit default
 *     position + visibility.
 *   - `id` matches TreeItem.id from InventoryDesktopLayout.tsx.
 *   - `group?` present only when the user moved the item to a different
 *     group than its default ("Operations" | "Planning" | "Insights").
 *   - `order?` present only when the user reordered. Lower = higher in
 *     the list within its group. Sort keys are normalized at render time;
 *     stored values just need to be ordered.
 *   - `hidden?` present and `true` only when the user hid the item.
 *
 * The merge algorithm (`applySidebarOverride`) silently drops stale
 * entries whose `id` no longer exists in the hardcoded default — that
 * gives "future spec-added items auto-append to default group" for free.
 */
export interface SidebarLayoutOverrideEntry {
  id: string;
  group?: string;
  order?: number;
  hidden?: boolean;
}

export interface SidebarLayoutOverride {
  /** Schema version. Readers that don't recognize `v` must fall back to
   *  the default layout (treat as if the override were null). */
  v: 1;
  items: SidebarLayoutOverrideEntry[];
}

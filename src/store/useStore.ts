// src/store/useStore.ts
import { create } from 'zustand';
import type { StoreApi } from 'zustand';
import {
  AppState, User, InventoryItem, Recipe, WasteEntry,
  EODSubmission, Vendor, POSImport, AppNotification,
  AuditEvent, AuditAction, Store, ItemStatus, PrepRecipe,
  OrderDayVendor, OrderSubmission, ReportDefinition, ReportRun,
  IngredientConversion, SidebarLayoutOverride, CatalogIngredient,
  Brand, InventoryCountKind, ReorderPayload, ReorderVendor, MenuCapacityRow,
  LastOrderContext,
  LocalizedNames, RecipeCategory, IngredientCategory,
  WeeklyCountStatus, ItemVendorLink, AdminNotification,
  WeeklySummaryState,
} from '../types';
import type { PoLine, OrderApproval, OrderApprovalLine, InstacartAdvisory } from '../lib/db';
// Spec 149 — the ORDER CHANNEL union (pure util; the R-3 precedence resolver
// lives there too, but the SERVER is authoritative for an approval's channel).
import type { OrderChannel } from '../utils/orderChannel';
import { callEdgeFunction } from '../lib/auth';
import { EOD_NO_NEED_AUDIT_VALUE, isNumericEodEntry } from '../lib/eodNoNeed';
import {
  STORES, USERS, INVENTORY, RECIPES, VENDORS,
  WASTE_LOG, AUDIT_LOG, PREP_RECIPES,
  EOD_SUBMISSIONS, POS_IMPORTS,
} from '../data/seed';
import * as db from '../lib/db';
import { supabase } from '../lib/supabase';
import { getConversionFactor, smartToBase } from '../utils/unitConversion';
import { Platform } from 'react-native';
import AsyncStorage from '@react-native-async-storage/async-storage';
import Toast from 'react-native-toast-message';
import { t as translate, type Locale } from '../i18n';
// Spec 149 §8 — the `manual` channel reuses the EXISTING quick-order builder
// (AC-18: no new export builders). Pure modules; the impure share orchestrator
// (`screens/cmd/lib/sharePo`) is pulled in via a DYNAMIC import at the call site
// so the static store graph stays free of expo-sharing (same idiom as
// `deleteProfile`'s dynamic `import('../lib/auth')`).
import { buildPoQuickOrderText, type NameResolver } from '../utils/poQuickOrderText';
// Spec 149 review round — the ONE cross-platform external-link opener (scheme
// allowlist + native rejection handling), shared with PhoneApproveOrder.
import { openExternalUrl } from '../utils/openExternalUrl';
import { getLocalizedName } from '../i18n/localizedName';
// Spec 150 — the ONE store-visibility predicate, shared with TitleBar's
// desktop store switcher and the phone PhoneStoreSwitch sheet.
import { visibleStoresFor } from '../lib/storeVisibility';
// Spec 181 — Hermes-safe v4 minter for client_uuid idempotency keys.
import { uuidv4 } from '../lib/uuid';

/**
 * Spec 201 (§5) — the stable, byte-for-byte substring of the
 * `set_item_primary_vendor` RPC's 3c refusal ("the item is already on today's
 * order for the current primary vendor"). Changing the server string is a
 * contract change; the client matches by substring only.
 */
export const PRIMARY_SWITCH_OPEN_ORDER_REFUSAL =
  'item is on an open order for the current primary vendor';

/** Spec 201 (§8) — outcome of `switchItemPrimaryVendor`. */
export type PrimaryVendorSwitchResult = 'switched' | 'refused' | 'cancelled' | 'failed';

// Surface a backend failure to the user instead of swallowing it in
// console.warn. Used by the recipe + prep recipe CRUD paths to revert
// optimistic local-state mutations and tell the admin what happened.
//
// Spec 149 review round — `export`ed (additively; every existing in-file caller
// is unchanged) so the phone Approve Order screen's RE-OPEN LINK can route its
// external-link failures through the SAME reporter the store uses, instead of
// forking a second toast surface.
export function notifyBackendError(action: string, e: any) {
  const message = e?.message || String(e);
  console.warn(`[Supabase] ${action} failed:`, message);
  Toast.show({
    type: 'error',
    text1: `${action} failed`,
    text2: message,
    visibilityTime: 5000,
  });
}

// ─── Spec 149 — Approve & Order helpers (module-local, pure where possible) ──

/**
 * Open an external vendor URL on the phone. Web → a new tab (`noopener` so the
 * opened page can't reach back through `window.opener`); native → `Linking`.
 * The link is ALWAYS opened in the user's own session — nothing checks out for
 * them (the spec's hard product boundary).
 *
 * Spec 149 review round: the platform split, the http(s) scheme ALLOWLIST
 * (`vendors.order_page_url` is operator-writable free text) and the native
 * rejection `.catch` all live in the shared `openExternalUrl` util, which the
 * phone Approve Order screen's RE-OPEN LINK now shares — so the two can't drift
 * on error handling again. Returns `false` when the stored URL was refused.
 */
function openExternalOrderUrl(url: string): boolean {
  return openExternalUrl(url, 'Open order page', notifyBackendError);
}

/**
 * Spec 155 §6.2 (AC-17) — the three NON-BLOCKING advisory tokens the
 * `instacart-cart-link` function can attach to a 200, mapped to one admin i18n
 * string each (OQ-6: three strings, because the operator's next action differs
 * — type a ZIP / ignore / check the key).
 *
 * An advisory is INFORMATION, never an error: it shows one info toast and the
 * link still opens. It never routes the channel and never reaches
 * `notifyBackendError`. `db.mintInstacartCartLink` type-guards the wire value,
 * so an unknown/future token arrives as `undefined` and this lookup stays total.
 */
const ADVISORY_TOAST_KEY: Record<InstacartAdvisory, string> = {
  no_postal_code: 'section.approveOrder.advisoryNoPostalCode',
  retailer_not_in_zip: 'section.approveOrder.advisoryRetailerNotInZip',
  retailers_probe_failed: 'section.approveOrder.advisoryProbeFailed',
};

/**
 * Build the approved-line SNAPSHOT for one vendor. Exported for jest (AC-28):
 * the ★ bridge below is the single easiest thing in spec 149 to get wrong.
 *
 * - `qtyBase` is BASE / COUNTED units, taken from the per-session inline edit
 *   buffer when present, else the server suggestion — the SAME overlay
 *   `fillCartForVendor` applies (`edits[itemId] ?? suggestedUnits`). Re-derived
 *   here even though the caller passes a buffer-overlaid vendor: both paths
 *   agree, so there is no double-apply, and the helper stays correct if a
 *   future caller hands it a NON-overlaid vendor.
 * - `costPerCountedUnit` = `ReorderItem.costPerUnit` (per-EACH since spec 104)
 *   × the item's `subUnitSize` — the spec-104 ★ bridge. Do NOT drop subUnitSize.
 * - Zero-qty and id-less lines are dropped (the RPC requires qty > 0).
 */
export function buildOrderApprovalLines(
  vendor: ReorderVendor,
  vendorEdits: Record<string, number> | undefined,
  inventory: InventoryItem[],
): OrderApprovalLine[] {
  const edits = vendorEdits || {};
  return vendor.items
    .map((it) => {
      const inv = inventory.find((i) => i.id === it.itemId);
      const subUnitSize = inv?.subUnitSize || 1;
      const base = edits[it.itemId] ?? (it.suggestedUnits || it.suggestedQty || 0);
      return {
        itemId: it.itemId,
        itemName: it.itemName,
        qtyBase: base,
        caseQty: it.caseQty,
        unit: it.unit,
        costPerCountedUnit: it.costPerUnit * subUnitSize, // ★ spec-104 bridge
      };
    })
    .filter((ln) => ln.itemId && ln.qtyBase > 0);
}

// ─── Spec 156 — export → draft-order recording helpers ───────────────────────

/**
 * Spec 156 (D-1) — the line shape `db.upsertVendorDraftOrder` consumes. Naming
 * the type here is NOT a db.ts signature change: db.ts keeps its inline literal
 * and accepts this structurally.
 */
export type DraftOrderLine = {
  itemId: string;
  /** BASE / COUNTED units. */
  orderedQty: number;
  /** ★ spec-104 bridge: costPerUnit (per-EACH) × subUnitSize. */
  costPerUnitCounted: number;
};

/**
 * Spec 156 (AC-2 / D-1) — build the draft-PO line array for one vendor. A
 * verbatim extraction of the builder that used to live inline in
 * `fillCartForVendor`, so FILL CART and the new export recording can never
 * drift. Pure: it reads nothing from the store and mutates no input.
 *
 * - `orderedQty` is BASE / COUNTED units with the per-session inline edit
 *   overlay applied (`edits[itemId] ?? suggestedUnits`). Re-derived here even
 *   though both callers pass an `applyReorderEdits`-overlaid vendor: the two
 *   agree, so there is no double-apply, and the helper stays correct if a
 *   future caller hands it a NON-overlaid vendor.
 * - `costPerUnitCounted` = the item's per-EACH `costPerUnit` × the item's
 *   `subUnitSize` (resolved from `inventory` by itemId, defaulting to 1) — the
 *   spec-104 ★ bridge. Do NOT drop subUnitSize: it silently mis-costs every
 *   recorded order and every downstream `total_cost`.
 * - Zero-qty and id-less lines are dropped (the writer requires qty > 0).
 */
export function buildDraftOrderLines(
  vendor: ReorderVendor,
  vendorEdits: Record<string, number> | undefined,
  inventory: InventoryItem[],
): DraftOrderLine[] {
  const edits = vendorEdits || {};
  return vendor.items
    .map((it) => {
      const inv = inventory.find((i) => i.id === it.itemId);
      const subUnitSize = inv?.subUnitSize || 1;
      const base = edits[it.itemId] ?? (it.suggestedUnits || it.suggestedQty || 0);
      return {
        itemId: it.itemId,
        orderedQty: base,
        costPerUnitCounted: it.costPerUnit * subUnitSize, // ★ spec-104 bridge
      };
    })
    .filter((ln) => ln.itemId && ln.orderedQty > 0);
}

/**
 * Spec 156 — the `(store, reference_date)` half of the draft-PO upsert key, as
 * it stood at EXPORT START.
 *
 * Security review (2026-08-08) found both components can move DURING an export
 * (a mid-flight store switch nulling `reorderPayload`; a foreground load for
 * another as-of date replacing it). A same-store realtime reload no longer nulls
 * the payload (spec 175), but the snapshot is still required for those two, so
 * `recordExportedOrder` may not read them from live global state when the export
 * finishes — the call site snapshots them before its first `await` and hands
 * them over. See the block comment in `recordExportedOrder` for the two concrete
 * failure modes this closes.
 */
export type ExportRecordingContext = {
  /** `currentStore.id` as of export start. */
  storeId: string | undefined;
  /** `reorderPayload.asOfDate` as of export start (the reorder date exported). */
  referenceDate: string | undefined;
};

/**
 * Spec 156 (D-4 / finding F-1) — in-flight `(store|vendor|referenceDate)` keys
 * currently being recorded by `recordExportedOrder`.
 *
 * The desktop CSV / PDF export buttons carry no `busy` guard, so a double-click
 * fires two overlapping records for the same key. `upsertVendorDraftOrder` has
 * no unique index behind it, so two concurrent find-then-insert passes can leave
 * TWO draft headers for one key (an AC-12 violation). This Set collapses the
 * second call.
 *
 * Deliberately module-level and NOT Zustand state: it is never rendered, so
 * keeping it out of the store avoids a re-render on every export. It is emptied
 * by the `finally` inside the action — never by test isolation
 * (`useStore.setState(INITIAL_STATE, true)` does not touch it).
 */
const recordingKeys = new Set<string>();

/**
 * Spec 175 — reorder request generation. Advanced by every request that can
 * write `reorderPayload`: each foreground `loadReorderSuggestions` call and each
 * silent refresh. A silent result lands only if it is still the newest request,
 * so a foreground load (or a newer silent refresh) issued after it always wins.
 *
 * Deliberately module-level and NOT Zustand state (the `recordingKeys`
 * posture): it is never rendered, and it is never reset by test isolation —
 * only equality is ever compared, so its absolute value is irrelevant.
 *
 * Spec 176 — see `latestForegroundReorderGen` for the foreground-only marker
 * that gates `loadReorderSuggestions`' dropped-result loading reset.
 */
let reorderRequestGen = 0;

/**
 * Spec 176 D-2 — the `reorderRequestGen` value of the newest FOREGROUND
 * `loadReorderSuggestions` call. Only `loadReorderSuggestions` writes it (in
 * the same synchronous step as its `reorderLoading: true`); the silent refresh
 * never reads or writes it. A dropped (stale-store) foreground result resets
 * `reorderLoading` only while it still holds this marker, so it never cancels
 * a newer foreground spinner — and, unlike a gate on `reorderRequestGen`, a
 * newer SILENT refresh (which never writes `reorderLoading`) cannot strand it
 * `true`. Same module-level, equality-only posture as `reorderRequestGen`.
 */
let latestForegroundReorderGen = 0;

/**
 * Spec 176 R-4 — `loadFromSupabase` generation. Bumped by every call that
 * gets past the spec 152 session probe, in the same synchronous step as its
 * `storeLoading: true`; only the call still holding the current value resets
 * the spec 111 gates in `finally`, so an older (dropped) load can no longer
 * clear the overlay while the new store's load is in flight. Module-level,
 * not Zustand, never reset by test isolation, equality-only (the
 * `recordingKeys` / `reorderRequestGen` posture).
 */
let loadFromSupabaseGen = 0;

/**
 * Spec 212 D-9 — generation counter for `loadWeeklySummary`. Bumped by every
 * load, by `clearWeeklySummary`, and by `logout` / `handleSessionLost` (the
 * sign-out resets of the slice); a load whose captured value no longer
 * matches after an await drops its result (equality-only, same posture as
 * `reorderRequestGen`).
 */
let weeklySummaryGen = 0;

/** Spec 212 — the idle `weeklySummary` slice (cold boot, sign-out, clear). */
const WEEKLY_SUMMARY_IDLE: WeeklySummaryState = {
  storeId: null,
  countId: null,
  status: 'idle',
  base: null,
  lowStock: null,
  suggestions: null,
  panelErrors: {},
};

/**
 * Spec 175 — the same-store-reload tail of `loadFromSupabase`: re-fetch the
 * reorder envelope for the as-of date ALREADY on screen, in the background.
 *
 * Fire-and-forget like the `loadMenuCapacity` / `loadItemsLastCounted` tails,
 * but quieter: it never writes `reorderLoading` (the list must not flicker),
 * and a failure is a console warning only — no toast, no `reorderError`, the
 * kept payload stays. It calls `db.fetchReorderSuggestions` directly because
 * `loadReorderSuggestions` would do both of those things (spec 175 R5).
 *
 * The result is DROPPED (writes nothing) if, when it settles: a newer request
 * was issued (generation moved — AC-10, and R4 for overlapping silent
 * refreshes), the store changed (AC-8), a foreground load is in flight (AC-9),
 * or the payload is gone / now describes another date (AC-11). Never produces
 * an unhandled rejection: `.then().catch()` also catches a throw inside the
 * success handler. (Assumes `db.fetchReorderSuggestions` returns a promise
 * rather than throwing synchronously — true of the real `async` helper.)
 * It never touches `latestForegroundReorderGen` (spec 176 D-2).
 */
function startSilentReorderRefresh(
  get: StoreApi<FullStore>['getState'],
  set: StoreApi<FullStore>['setState'],
  storeId: string,
  asOfDate: string,
): void {
  const gen = ++reorderRequestGen;
  db.fetchReorderSuggestions(storeId, asOfDate)
    .then((fresh) => {
      // A newer request (foreground or silent) owns the payload now.
      if (gen !== reorderRequestGen) return;
      const s = get();
      // The user switched stores; this result describes the old one.
      if (s.currentStore?.id !== storeId) return;
      // A foreground load issued earlier is still in flight; let it land.
      if (s.reorderLoading) return;
      // The payload was cleared or moved to another as-of date meanwhile.
      if (!s.reorderPayload || s.reorderPayload.asOfDate !== asOfDate) return;
      // Defensive: never pair a null payload with a non-null owner (N1).
      if (!fresh) return;
      // One write: payload + owner together, never `reorderLoading` (no flicker).
      set({ reorderPayload: fresh, reorderStoreId: storeId, reorderError: null });
    })
    .catch((e: any) => {
      // AC-7 — warn only. The kept payload stays on screen.
      console.warn('[Supabase] silent reorder refresh:', e?.message || e);
    });
}

const DARK_MODE_KEY = 'darkMode';

// Spec 012b — super-admin's active-brand override key. Tab-scoped via
// localStorage on web; per-install on native via AsyncStorage. Cleared
// at login so a fresh session always starts in "All brands" mode.
// Cleanup #9 — exported so App.tsx imports it instead of duplicating.
export const ACTIVE_BRAND_KEY = 'imr.cmd.superAdmin.activeBrand';

// Spec 038 — local cache key for the user's preferred chrome language.
// Namespaced under `imr.*` like ACTIVE_BRAND_KEY rather than the bare
// `'darkMode'` (legacy). Exported so App.tsx imports it instead of
// duplicating the literal.
export const LOCALE_KEY = 'imr.locale';

// Fire-and-forget local cache so the boot-time hydrator in App.tsx can
// restore the theme before the first paint, without waiting on Supabase.
function persistDarkModeLocal(value: boolean) {
  try {
    if (Platform.OS === 'web') {
      window.localStorage.setItem(DARK_MODE_KEY, String(value));
    } else {
      AsyncStorage.setItem(DARK_MODE_KEY, String(value)).catch(() => { /* best-effort */ });
    }
  } catch { /* best-effort */ }
}

function persistActiveBrandLocal(brandId: string | null) {
  try {
    const v = brandId ?? '';
    if (Platform.OS === 'web') {
      window.localStorage.setItem(ACTIVE_BRAND_KEY, v);
    } else {
      AsyncStorage.setItem(ACTIVE_BRAND_KEY, v).catch(() => { /* best-effort */ });
    }
  } catch { /* best-effort */ }
}

function clearActiveBrandLocal() {
  try {
    if (Platform.OS === 'web') {
      window.localStorage.removeItem(ACTIVE_BRAND_KEY);
    } else {
      AsyncStorage.removeItem(ACTIVE_BRAND_KEY).catch(() => { /* best-effort */ });
    }
  } catch { /* best-effort */ }
}

// Spec 161 — the store a multi-store user picked at the gate. Deliberately
// `sessionStorage`, which is the ONE medium whose lifetime matches the owner's
// rule: it survives a reload of the same tab, and dies when that tab closes.
//
//   refresh mid-shift        → key survives → straight back to work
//   close the tab, reopen    → key gone     → asked again
//   sign out / session dies  → key cleared by logout()/handleSessionLost()
//   different user, same tab → key ignored (it is scoped to the user id)
//
// Note this does NOT mirror ACTIVE_BRAND_KEY above, which is localStorage and
// per-device on purpose. Reopening the app is a session RESTORE rather than a
// sign-in — Supabase keeps its own token in localStorage — so nothing else in
// the restore path would ask, and without a tab-scoped key the operator would
// silently resume on yesterday's store.
//
// Cost of this choice, paid in `e2e/fixtures/storeGate.ts`: Playwright's
// `storageState` serializes cookies + localStorage and NOT sessionStorage, so
// the saved auth state cannot carry the pick and every spec opens on the gate.
// The specs clear it explicitly instead.
//
// Read SYNCHRONOUSLY inside `login()`, which rules out AsyncStorage: it has no
// sync read, and the login branch has to decide land-vs-gate on the same tick
// the store set resolves. Native therefore keeps the value in the module
// variable alone — it survives a JS-context-preserving resume but not a cold
// start, and a cold start showing the picker is the correct outcome anyway.
//
// The stored value is `"<userId>:<storeId>"`, never a bare store id. Scoping it
// to the user is what stops user B from inheriting user A's store on a shared
// device: `logout()` clears the value, but a session that DIES without a clean
// logout never runs that path, and the id check makes the stale entry inert
// instead of load-bearing.
export const SESSION_STORE_KEY = 'imr.session.storeId';

let sessionStoreMemory: string | null = null;

function persistSessionStoreLocal(userId: string | null | undefined, storeId: string | null) {
  const v = userId && storeId ? `${userId}:${storeId}` : null;
  sessionStoreMemory = v;
  try {
    if (Platform.OS === 'web') {
      if (v) window.sessionStorage.setItem(SESSION_STORE_KEY, v);
      else window.sessionStorage.removeItem(SESSION_STORE_KEY);
    }
  } catch { /* best-effort — private mode / disabled storage */ }
}

function readSessionStoreLocal(userId: string | null | undefined): string | null {
  if (!userId) return null;
  let raw: string | null = sessionStoreMemory;
  try {
    if (Platform.OS === 'web') raw = window.sessionStorage.getItem(SESSION_STORE_KEY);
  } catch { /* best-effort — keep the in-memory copy */ }
  if (!raw) return null;
  const sep = raw.indexOf(':');
  if (sep < 0) return null;
  return raw.slice(0, sep) === userId ? raw.slice(sep + 1) : null;
}

/** Test-only reset for the module-level copy (jest keeps one module instance
 *  across a file's tests, so a landed store would leak into the next case).
 *  Mirrors `_resetWarnCache` in `src/i18n/index.ts`. */
export function _resetSessionStoreLocal() {
  persistSessionStoreLocal(null, null);
}

// Spec 150 — the store-visibility predicate now lives in one place
// (`lib/storeVisibility.ts`) and is shared with the two store switchers that
// used to carry byte-identical copies of it (TitleBar + PhoneStoreSwitch).
// The store needs it to answer "does this brand have anything this user can
// actually open?" when validating a restored / picked active brand.

// Spec 038 — local cache for the chrome language so the boot-time
// hydrator in App.tsx can restore the locale before first paint
// without waiting on Supabase. Mirrors persistDarkModeLocal.
function persistLocaleLocal(value: Locale) {
  try {
    if (Platform.OS === 'web') {
      window.localStorage.setItem(LOCALE_KEY, value);
    } else {
      AsyncStorage.setItem(LOCALE_KEY, value).catch(() => { /* best-effort */ });
    }
  } catch { /* best-effort */ }
}

interface StoreActions {
  // Auth
  login: (user: User) => void;
  logout: () => void;
  /**
   * Spec 152 — tear down the in-memory admin session after an INVOLUNTARY
   * session loss (expired token whose refresh failed, revoked refresh token,
   * storage cleared elsewhere, or another tab signing in as a DIFFERENT user).
   *
   * Two callers, both deliberate:
   *   1. the `admin` surface's `tearDown` registered with `lib/sessionWatch`
   *      from App.tsx — the auth-event path;
   *   2. `SessionLostBanner`'s "Sign in" button — the manual escape hatch for
   *      the window where a load bailed but no auth event ever arrives.
   *
   * Also drops the loaded data slices (`SIGNED_OUT_DATA_RESET`) so the next
   * sign-in never renders the previous identity's rows.
   *
   * Resets exactly the user/brand context `logout()` does, MINUS the network
   * side-effects: no `signOut()` (the session is already gone — calling it
   * would just emit a second auth event) and no `unsubscribeFromPush()` (there
   * is no authenticated context left for the RLS-owner-scoped delete, and the
   * device's subscription is still legitimately theirs for the next sign-in).
   *
   * Deliberately does NOT reset `locale` the way `logout()` does: that reset
   * exists so a SHARED machine doesn't flash the previous user's language at
   * the next sign-in, and an involuntary loss is overwhelmingly the same person
   * about to sign back in.
   */
  handleSessionLost: () => void;
  /** Spec 152 — hide the session banner without pretending the session came
   *  back. Purely presentational; the next successful load clears the flag for
   *  real, and a failed one re-raises it. */
  dismissSessionLost: () => void;
  setCurrentStore: (store: Store) => void;
  loadFromSupabase: (storeId?: string) => Promise<void>;

  // Spec 012b — super-admin brand context.
  /**
   * Set the super-admin's explicit brand-context override. NULL = "All
   * brands" mode (clears currentStore so per-store sections render an
   * empty state and the consumer can navigate to BrandsSection). Non-null
   * picks the first store in that brand and triggers loadFromSupabase
   * via setCurrentStore.
   *
   * Spec 150 — returns the brand id that is ACTUALLY in effect afterwards.
   * It differs from the argument only when the requested brand had no
   * role-visible store and the call was diverted to "All brands" (`null`),
   * which lets a caller report the diversion honestly instead of claiming a
   * switch that didn't happen. The return value is additive: callers that
   * ignore it are unaffected.
   */
  setCurrentBrandId: (brandId: string | null) => string | null;
  /**
   * Spec 150 — validate the active brand against a KNOWN store set.
   *
   * A `currentBrandId` whose brand has no role-visible active store strands
   * the user: every store-scoped surface (including the store switcher
   * itself) renders empty, and the value is persisted per device, so the
   * state survives reloads. When that is detected, the brand drops back to
   * "All brands" (`null`) and the persisted key is rewritten, which is what
   * rescues a device already stuck in the bad state.
   *
   * No-op (returns the current value) when the store set is EMPTY — a cold
   * boot before `fetchStores` resolves must never clear a valid cached
   * brand. Does NOT touch `currentStore`; callers own store selection.
   *
   * @param knownStores stores to validate against; defaults to the slice.
   * @returns the brand id that is in effect AFTER validation.
   */
  reconcileActiveBrand: (knownStores?: Store[]) => string | null;
  /** Spec 012b — load the full brands list (super-admin only). Called
   *  after login when currentUser.role === 'super_admin'. Idempotent. */
  loadBrandsList: () => Promise<void>;
  /** Spec 012b — INSERT a brand. Optimistic-then-revert via
   *  notifyBackendError. RLS gates to super-admin. */
  createBrand: (name: string) => Promise<Brand | null>;
  /** Spec 012b cleanup #2 — store-owned mirror of fetchBrandsWithStats.
   *  BrandsSection consumes this slice instead of calling db.ts directly,
   *  matching every other section under src/screens/cmd/sections/.
   *  012c cleanup SF #6: post-012c the slice may contain soft-deleted
   *  brands too if any consumer last invoked `loadBrandStatsIncludingDeleted`
   *  rather than `loadBrandStats`. Filter by `deletedAt == null` if you
   *  need active-only. (Future spec should split into two slices for
   *  cleaner separation.) */
  brandStats: Array<Brand & { storeCount: number; memberCount: number; catalogIngredientCount: number }>;
  loadBrandStats: () => Promise<void>;
  /** Spec 012b cleanup #2 — per-brand admin lists, keyed by brandId. */
  brandAdminsByBrandId: Record<string, User[]>;
  loadBrandAdmins: (brandId: string) => Promise<void>;

  // Spec 012c — brand lifecycle (rename, soft-delete, restore, preview,
  // hard-delete, audit log) + Q-ARCH-1 profile mutations on the members
  // tab (demote, delete). All super-admin-only at the RLS / RPC layer;
  // the UI also gates on useIsSuperAdmin().
  /** Rename a brand. Optimistic-then-revert via notifyBackendError. */
  renameBrand: (brandId: string, newName: string) => Promise<boolean>;
  /** Soft-delete a brand. Optimistic — moves the row to the soft-deleted
   *  partition. If brandId === currentBrandId, also auto-swaps to null
   *  (per AC S5) and surfaces a toast. Revert on backend error. */
  softDeleteBrand: (brandId: string) => Promise<boolean>;
  /** Restore a soft-deleted brand. Optimistic. Per Q-ARCH-3 does NOT
   *  touch currentBrandId. Revert on backend error. */
  restoreBrand: (brandId: string) => Promise<boolean>;
  /** Preview the cascade — wraps db.previewBrandCascade. No optimistic
   *  state mutation; just returns the payload to the caller. */
  previewBrandCascade: (brandId: string) => Promise<db.BrandCascadePreview | null>;
  /** Hard-delete a brand. NO optimistic mutation — destructive enough
   *  that the UI waits for server confirmation. After success, drops
   *  the row from brandStats / brandsList; if brandId === currentBrandId,
   *  auto-swaps to null. Errors surface via notifyBackendError. */
  hardDeleteBrand: (brandId: string) => Promise<db.BrandCascadePreview | null>;
  /** Variant of loadBrandStats that includes soft-deleted brands.
   *  Powers the Trash sub-tab. */
  loadBrandStatsIncludingDeleted: () => Promise<void>;
  /** brand_deletion_log audit slice — keyed by brandId, or `__all__`
   *  for the unfiltered call. */
  brandDeletionLog: Record<string, db.BrandDeletionLogEntry[]>;
  loadBrandDeletionLog: (brandId?: string) => Promise<void>;
  /** Spec 012c (Q-ARCH-1) — demote an admin/master profile to user.
   *  Optimistic-then-revert. Wraps db.demoteProfileToUser, which also
   *  clears `brand_id` so the row stops counting toward the H5
   *  blocking-profile total. */
  demoteProfileToUser: (profileId: string) => Promise<boolean>;
  /** Spec 012c (Q-ARCH-1) — irreversibly delete a profile + auth user.
   *  NO optimistic mutation. Wraps the existing auth.deleteUser edge
   *  function call. On success, drops the row from any cached members
   *  lists. On error, notifyBackendError. Spec 029 — pass
   *  `{ silent: true }` to suppress the success info-toast (e.g. when
   *  the caller is already toasting itself, as in the self-delete flow).
   *  The error path always toasts via notifyBackendError regardless. */
  deleteProfile: (profileId: string, opts?: { silent?: boolean }) => Promise<boolean>;

  // Inventory
  // Spec 102 — `vendors?` carries the multi-vendor link set (per-(item,vendor)
  // cost + case price) the IngredientForm editor edits. Threaded straight
  // through to db.createInventoryItem / db.updateInventoryItem, which reconcile
  // the item_vendors junction (upsert present, delete de-selected). Omitting
  // it preserves the single-vendor behavior (the scalar vendorId path).
  // `Omit<…, 'vendors'>` overrides InventoryItem's `vendors?: ItemVendorLink[]`
  // with the editor's link-payload shape (no vendorName/isPrimary — db derives
  // those). The plain intersection would be uninhabitable (`ItemVendorLink[] &
  // payload`).
  addItem: (
    item: Omit<InventoryItem, 'id' | 'vendors'> & {
      // Spec 114 — `orderCode` rides the same link-set payload straight through
      // to db.createInventoryItem (which coalesces empty→SQL NULL). Spec 131 —
      // `productPageUrl` rides the same way.
      vendors?: Array<{ vendorId: string; costPerUnit?: number; casePrice?: number; orderCode?: string; productPageUrl?: string }>;
    },
  ) => void;
  updateItem: (
    id: string,
    updates: Omit<Partial<InventoryItem>, 'vendors'> & {
      // Spec 114 / 131 — see addItem.
      vendors?: Array<{ vendorId: string; costPerUnit?: number; casePrice?: number; orderCode?: string; productPageUrl?: string }>;
    },
  ) => void;
  /**
   * Spec 119 — explicit brand-wide vendor propagation. Applies the CURRENT
   * submitted vendor link set (attached vendors + which is primary + each
   * link's order code) for a catalog ingredient to that ingredient's
   * inventory_items row in EVERY visible store of the current brand, via the
   * `apply_item_vendors_to_brand` RPC. DISTINCT from `updateItem` (Save) —
   * this is only ever the deliberate "Apply vendors to all stores" button
   * press, never a Save side effect (AC-1/AC-2).
   *
   * No naive optimistic write: the fan-out touches OTHER stores' inventory
   * not held in the current slice, so an optimistic-then-revert cannot span
   * them. Instead the RPC fires, and on success the current store's inventory
   * is reloaded so the local view converges to server truth (other clients
   * viewing an affected store see it live via realtime). On failure the error
   * surfaces via `notifyBackendError` (AC-11 — never silent success).
   *
   * Resolves to the RPC's summary `{ updatedCount, skippedCount,
   * skippedStoreIds }` on success (for the editor's summary toast) or `null`
   * on failure.
   */
  applyVendorsToAllStores: (
    catalogId: string,
    vendors: Array<{ vendorId: string; costPerUnit?: number; casePrice?: number; orderCode?: string; productPageUrl?: string }>,
    primaryVendorId: string | null,
  ) => Promise<{ updatedCount: number; skippedCount: number; skippedStoreIds: string[] } | null>;
  /**
   * Spec 201 (§8) — make `toVendorId` the PRIMARY vendor of one item at the
   * current store (admin only; the reorder "also from … — switch" control).
   * Permanent for this store; no other store's rows change.
   *
   * Order (every refusal fires before any write):
   *   1. 3c pre-check `db.isItemOnOpenOrder` for (store, `fromVendorId`,
   *      `asOfDate`). On an open order → `'refused'` (the caller toasts) and
   *      `confirm` is NEVER called. A failed read → `notifyBackendError` +
   *      `'failed'` (fail closed — no confirm either).
   *   2. `confirm()` (the component wraps `confirmAction` in a Promise). False
   *      → `'cancelled'`, nothing written.
   *   3. Optimistic patch of the `inventory` row (`vendorId` + the
   *      `vendors[].isPrimary` mirror), then `db.setItemPrimaryVendor` (the
   *      `set_item_primary_vendor` RPC — spec 124 demote-first, atomic, and
   *      re-runs the 3c check server-side).
   *   4. Error → revert. The server 3c refusal (matched by
   *      `PRIMARY_SWITCH_OPEN_ORDER_REFUSAL`) → `'refused'` with NO
   *      `notifyBackendError`; anything else → `notifyBackendError` +
   *      `'failed'`.
   *   5. Success → reload the reorder list for `asOfDate` (authoritative — the
   *      item moves between cards; `reorderPayload` is never patched
   *      optimistically), add an 'Item edit' audit event, `'switched'`.
   */
  switchItemPrimaryVendor: (args: {
    itemId: string;
    fromVendorId: string;
    toVendorId: string;
    asOfDate: string;
    confirm: () => Promise<boolean>;
  }) => Promise<PrimaryVendorSwitchResult>;
  /**
   * Spec 122 — brand-wide propagation of per-store CONFIG scalars
   * (`par_level`, `cost_per_unit`, `case_price`) for a catalog ingredient.
   * Invoked automatically on Save from the brand-level catalog.tsv view so a
   * per-store edit lands on EVERY store of the brand (the "this IS the
   * ingredient" model), not the arbitrary primary row.
   *
   * `current_stock` and count-like physical fields are NEVER passed here —
   * they stay strictly per-store via `updateItem` (AC-5/AC-6). A `null` /
   * omitted scalar is a NULL-means-skip no-op on that column server-side.
   *
   * Unlike `applyVendorsToAllStores`, this DOES optimistically patch — the
   * catalog view holds every store's row in the `inventory` slice, so the
   * fan-out targets ARE local. All in-memory rows for the catalog are patched
   * with the new scalars and reverted on failure via `notifyBackendError`.
   *
   * Resolves to the RPC's `{ updatedCount, skippedCount, skippedStoreIds }`
   * summary on success (for the editor's summary toast) or `null` on failure.
   */
  applyScalarsToAllStores: (
    catalogId: string,
    scalars: { parLevel?: number | null; costPerUnit?: number | null; casePrice?: number | null },
    /** Store-scope picker — only these stores. Omitted → every store of the brand. */
    storeIds?: string[],
  ) => Promise<{ updatedCount: number; skippedCount: number; skippedStoreIds: string[] } | null>;
  deleteItem: (id: string) => void;
  adjustStock: (id: string, newStock: number, by: string) => void;
  getItemStatus: (item: InventoryItem) => ItemStatus;

  // Catalog (brand-level master records)
  /**
   * Spec 010: optimistic update of a catalog_ingredients row's
   * brand-shared fields (today: `defaultShelfLifeDays`). Writes through
   * `db.updateCatalogIngredient`; reverts the local catalogIngredients
   * slice on failure via `notifyBackendError`. Catalog-only fields
   * already round-tripped via `updateItem` (name/unit/category/case_qty
   * /sub_unit_*) stay there for back-compat.
   */
  updateCatalogIngredient: (
    catalogId: string,
    patch: { defaultShelfLifeDays?: number | null },
  ) => void;

  /**
   * Spec 127 — upload a photo for a catalog ingredient. `blob` is the
   * pre-downscaled JPEG (see src/utils/downscaleImage). Delegates the storage
   * upload + `image_path` set (and best-effort delete of the previous object
   * on Replace) to `db.uploadIngredientImage`, which reads the previous path
   * internally and owns the upload/set/cleanup sequencing. On success patches
   * `imagePath` on the catalog row AND every joined inventory row so admin
   * surfaces refresh immediately. Resolves to the new stored path, or null on
   * failure (routed through `notifyBackendError`).
   */
  uploadIngredientImage: (
    catalogId: string,
    brandId: string,
    blob: Blob,
  ) => Promise<string | null>;
  /**
   * Spec 127 — clear a catalog ingredient's photo. Optimistically nulls
   * `imagePath` on the catalog + joined inventory rows, then calls
   * `db.removeIngredientImage` (which reads + deletes the object internally);
   * reverts on failure via `notifyBackendError`. Resolves true on success,
   * false on failure.
   */
  removeIngredientImage: (catalogId: string) => Promise<boolean>;

  // Recipe Categories
  // Spec 040 P3 — `i18nNames` is an optional new parameter on add /
  // rename that persists per-locale labels through `db.addRecipeCategory`
  // / `db.updateRecipeCategory`. Defaults to `{}` when omitted.
  addRecipeCategory: (name: string, i18nNames?: LocalizedNames) => void;
  updateRecipeCategory: (
    oldName: string,
    newName: string,
    i18nNames?: LocalizedNames,
  ) => void;
  deleteRecipeCategory: (name: string) => void;
  /**
   * Spec 040 P3 — patch a recipe category's `i18nNames` without renaming
   * it. Optimistic-then-revert. Used by the form auto-fill path when
   * DeepL suggestions arrive after the row already exists.
   */
  setRecipeCategoryI18nNames: (name: string, i18nNames: LocalizedNames) => void;

  // Ingredient Categories
  addIngredientCategory: (name: string, i18nNames?: LocalizedNames) => void;
  updateIngredientCategory: (
    oldName: string,
    newName: string,
    i18nNames?: LocalizedNames,
  ) => void;
  deleteIngredientCategory: (name: string) => void;
  setIngredientCategoryI18nNames: (
    name: string,
    i18nNames: LocalizedNames,
  ) => void;

  /**
   * Spec 040 P3 — patch the catalog row's `i18n_names` for an existing
   * catalog ingredient. The corresponding InventoryItem rows hydrated
   * from the catalog also get their local `i18nNames` patched so
   * list / detail views render the new translations immediately.
   */
  setCatalogI18nNames: (catalogId: string, i18nNames: LocalizedNames) => void;
  /**
   * Spec 040 P3 — patch an existing recipe's `i18n_names`. The save
   * itself is authoritative; this action is fired by the form when
   * DeepL suggestions arrive after the row already exists.
   */
  setRecipeI18nNames: (recipeId: string, i18nNames: LocalizedNames) => void;
  /**
   * Spec 040 P3 — patch an existing prep recipe's `i18n_names`.
   */
  setPrepRecipeI18nNames: (prepId: string, i18nNames: LocalizedNames) => void;

  // Ingredient Conversions (Spec 004 — write UI on CatalogConversionsTab)
  addIngredientConversion: (conv: Omit<IngredientConversion, 'id'>) => void;
  updateIngredientConversion: (id: string, patch: Partial<IngredientConversion>) => void;
  deleteIngredientConversion: (id: string) => void;

  // Recipes
  addRecipe: (recipe: Omit<Recipe, 'id'>) => void;
  updateRecipe: (id: string, updates: Partial<Recipe>) => void;
  deleteRecipe: (id: string) => void;

  // Prep Recipes
  addPrepRecipe: (recipe: Omit<PrepRecipe, 'id'>) => void;
  updatePrepRecipe: (id: string, updates: Partial<PrepRecipe>) => void;
  deletePrepRecipe: (id: string) => void;

  // Waste
  logWaste: (entry: Omit<WasteEntry, 'id'>) => void;

  // EOD
  /**
   * Spec 189 §8 — the optimistic half of an admin EOD write. Merges the
   * shipped entries into the (storeId, date, vendorId) row, drops
   * `opts.removedItemIds`, mirrors on-hand locally, writes the client audit
   * rows and the bell. Returns an UNDO that restores the row (or removes it if
   * it was new) and the on-hand mirror; the caller runs it when the server
   * write rejects. Audit rows and the bell are not undone (D-5).
   */
  submitEOD: (
    submission: Omit<EODSubmission, 'id'>,
    opts?: { removedItemIds?: readonly string[] },
  ) => () => void;

  /**
   * Spec 019 — submit an any-time inventory count. Parallel to submitEOD;
   * does NOT touch eod_submissions and does NOT update inventory_items.
   * current_stock (advisory snapshot per spec Q2). No persistent slice —
   * the section component owns the recent-counts fetch via `db.ts`.
   *
   * Mints the `client_uuid` internally via crypto.randomUUID() so retries
   * (re-clicks of Submit) flow through the RPC's idempotency check rather
   * than producing duplicate rows. On error: `notifyBackendError`. On a
   * conflict (same UUID re-submitted) the helper still resolves with
   * `conflict: true` and the caller toasts "Already submitted" rather than
   * "Count submitted".
   */
  submitInventoryCount: (input: {
    storeId: string;
    kind: InventoryCountKind;
    countedAt: string;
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
    /** Caller-minted idempotency key — one UUID per submit-button press.
     *  A retry from the caller passing the same UUID returns the
     *  existing row with `conflict: true` instead of inserting a duplicate.
     *  See architect §6 + §10. */
    clientUuid: string;
  }) => Promise<{ countId: string; conflict: boolean } | null>;

  // Vendors
  addVendor: (vendor: Omit<Vendor, 'id'>) => void;
  updateVendor: (id: string, updates: Partial<Vendor>) => void;
  deleteVendor: (id: string) => void;

  // POS Import
  importPOS: (posImport: Omit<POSImport, 'id'>) => void;

  // POS recipe aliases (POS-name → recipe_id mappings, store-scoped)
  upsertPosRecipeAliases: (rows: { posName: string; recipeId: string }[]) => Promise<void>;
  applyAliasToPastImports: (posName: string, recipeId: string) => Promise<number>;
  /** Spec 015 — delete the store-scoped alias for `posName`. Optimistic;
   *  reverts via `notifyBackendError` on backend failure. Case-insensitive
   *  trim-match against the local slice; the underlying DELETE is keyed
   *  on `(store_id, pos_name)`. Global aliases (store_id IS NULL) are not
   *  touched by this action — the UI hides remove for those rows. */
  removePosRecipeAlias: (posName: string) => Promise<void>;

  // Stores
  /** Optimistic-then-revert store create. Spec 184 D-10 — resolves the real store
   *  id, or `null` after removing the temporary row and calling
   *  `notifyBackendError`. It **never rejects**. Callers branch on the value; the
   *  temporary id never leaves the slice. */
  addStore: (store: Omit<Store, 'id'>) => Promise<string | null>;
  /** Spec 184 — the stock dialog and create drawer's read. Resolves `null` after
   *  `notifyBackendError` on failure. Never rejects. The result belongs in
   *  component state: it's only meaningful while a dialog is open. */
  loadStoreStockPreview: (brandId: string, targetStoreId?: string | null) => Promise<db.StoreStockPreview | null>;
  /** Spec 184 D-11 — deliberately not optimistic: the server decides which rows
   *  are added, their ids and their derived primaries. Reloads when rows were
   *  added, whichever store is current. Resolves `null` after
   *  `notifyBackendError` on failure, with no reload. Never rejects. */
  stockStoreFromStore: (targetStoreId: string, sourceStoreId: string, extraCatalogIds?: string[]) => Promise<db.StockStoreResult | null>;
  /** Spec 184 N5 — tells "loaded and empty" from "not loaded or failed", which
   *  `inventory: []` can't: `fetchAllForStore` turns a failed read into `[]`.
   *  `'unknown'` until the first load lands and after sign-out. */
  inventoryLoadStatus: 'unknown' | 'loaded' | 'failed';
  /** Optimistic-then-revert store write. Spec 155 — resolves `true` when the
   *  PATCH settled and `false` after the revert + `notifyBackendError`. It
   *  **never rejects**, so existing fire-and-forget call sites cannot produce an
   *  unhandled rejection; callers that need to know (the store edit drawer)
   *  branch on the boolean, NOT on a catch. Writable fields are the explicit
   *  five-field literal in the action — `brandId` is never persisted. */
  updateStore: (id: string, updates: Partial<Store>) => Promise<boolean>;
  /** Spec 098 — set (or clear, with `null`) a store's weekly-count due
   *  day-of-week (0=Sun..6=Sat). Optimistic-then-revert: the local
   *  `stores`/`currentStore` slice updates first, then `db.updateStore`
   *  PATCHes `weekly_count_due_dow`; on backend failure the slice reverts
   *  and the error routes through `notifyBackendError`. */
  setStoreWeeklyDueDow: (id: string, dow: number | null) => void;

  // Spec 098 — admin weekly-count status read slice (per-store
  // completed/overdue for the current week). Fetched on demand by
  // InventoryCountSection's weekly tab.
  weeklyCountStatus: WeeklyCountStatus[];
  weeklyCountStatusLoading: boolean;
  /** Load per-store weekly status for all visible stores as of the
   *  caller's local YYYY-MM-DD (todayIso convention). Best-effort —
   *  errors leave the previous slice in place. */
  loadWeeklyCountStatus: (asOfDate: string) => Promise<void>;

  /**
   * Spec 212 D-9 — the weekly count summary tab's payload (P1). Holds only
   * server rows; dollars and classifications are derived in the component
   * with the pure `weeklySummaryMath` helpers against today's `inventory`.
   * `storeId` / `countId` tag what the payload describes, so a consumer never
   * renders one store's (or one count's) rows under another.
   */
  weeklySummary: WeeklySummaryState;
  /**
   * Spec 212 D-9 — load the summary for one store. `countId` null/omitted =
   * the store's latest weekly count (the base RPC resolves it). Order: base →
   * low-stock → (only when the urgent set is non-empty) the spec 105 reorder
   * suggestions as of the count's local date. Read-only.
   *
   * Stale-landing guard (spec 176 / 209-211 discipline): every load takes a
   * module-level generation; after each await the result is dropped if a
   * newer load or a `clearWeeklySummary` has run. A base failure sets
   * `status: 'error'` + one `notifyBackendError`; a low-stock failure sets
   * `panelErrors.lowStock` + one `notifyBackendError`; a suggestion failure
   * is silent (spec 105 posture). "All stores" / no store is a no-op.
   */
  loadWeeklySummary: (storeId: string, countId?: string | null) => Promise<void>;
  /** Spec 212 — back to the idle slice (store switch); also voids any
   *  in-flight load. */
  clearWeeklySummary: () => void;

  // Spec 110 — store-shared named weekly-count layouts. Thin I/O wrappers
  // over the db.ts helpers (§6). The layout LIST + selection are section-local
  // React state in InventoryCountSection (design §8, mirroring spec-103's
  // section-local `savedIds`/`viewMode`), so there is no layouts slice here —
  // these actions are the tracked() I/O boundary + the notifyBackendError
  // funnel. Each returns its result on success, or `null` after toasting on
  // failure, letting the section run its optimistic-then-revert around the call
  // (identical posture to `submitInventoryCount`). Write authorization is
  // enforced SERVER-SIDE (privileged-only RLS/RPC, AC-3b) — these wrappers do
  // no role check; the admin UI simply doesn't surface them to non-admins.
  /** LIST — read the active store's shared layouts (0–3). Returns the rows,
   *  or `null` on error (the section falls back to Default-only). */
  fetchStoreCountLayouts: (storeId: string) => Promise<db.StoreCountLayout[] | null>;
  /** SAVE — create (`layoutId` omitted/null) or overwrite (`layoutId` set) a
   *  layout. Returns the created/overwritten id, or `null` on error. The
   *  3-per-store cap is a server backstop (AC-2); the FE pre-blocks a 4th
   *  create (AC-9). */
  saveStoreCountLayout: (
    storeId: string,
    name: string,
    itemIds: string[],
    layoutId?: string | null,
  ) => Promise<string | null>;
  /** RENAME — rename a layout (name only; item_ids unchanged). Returns the id,
   *  or `null` on error. */
  renameStoreCountLayout: (layoutId: string, name: string) => Promise<string | null>;
  /** DELETE — delete a layout. Returns the deleted id, or `null` on error. */
  deleteStoreCountLayout: (layoutId: string) => Promise<string | null>;

  // Users
  inviteUser: (user: Omit<User, 'id'>) => void;
  updateUser: (id: string, updates: Partial<User>) => void;
  removeUser: (id: string) => void;

  // Orders
  setOrderSchedule: (day: string, vendors: OrderDayVendor[]) => void;
  /** Spec 007 §3 — add a single (store, day, vendor) row to the schedule.
   *  Optimistic; reverts on failure via notifyBackendError. day must be
   *  TitleCase ("Monday".."Sunday"). */
  addOrderScheduleEntry: (
    day: string,
    vendor: { vendorId: string; vendorName: string; deliveryDay?: string },
  ) => void;
  /** Spec 007 §3 — remove a single (store, day, vendor) row. Optimistic;
   *  reverts on failure via notifyBackendError. */
  removeOrderScheduleEntry: (day: string, vendorId: string) => void;
  submitOrder: (submission: Omit<OrderSubmission, 'id'>) => void;

  // ─── Spec 107 — purchase-order loop (admin Cmd only) ──────────────────
  /**
   * Cache of a PO's `po_items` lines, keyed by po id. Loaded lazily by
   * `loadPurchaseOrderLines` when a PO is opened in POsSection or picked in
   * the ReceivingSection PO-driven mode. Not persisted; refreshed on demand
   * (and after a receive, which mutates received_qty).
   */
  poLinesById: Record<string, PoLine[]>;
  /**
   * Re-pull the store's recent purchase_orders into `orderSubmissions` (the PO
   * list source for POsSection + ReceivingSection) WITHOUT the full-store
   * reload `loadFromSupabase` does. Called after a PO lifecycle mutation.
   */
  refreshPurchaseOrders: () => Promise<void>;
  /** Lazy-load (and cache) a PO's `po_items` lines. Plain read. */
  loadPurchaseOrderLines: (poId: string) => Promise<PoLine[]>;
  /** Edit a DRAFT PO line's ordered qty (spec 107 §5/§8). Optimistic. */
  updatePoLineQty: (poId: string, poItemId: string, orderedQty: number) => Promise<void>;
  /** Remove a line from a DRAFT PO (spec 107 §5/§8). Optimistic. */
  removePoLine: (poId: string, poItemId: string) => Promise<void>;
  /**
   * Create an editable DRAFT PO from a reorder vendor card (spec 107 §5).
   * Builds lines from `vendor.items` (suggestedUnits → orderedQty; the
   * per-COUNTED-unit cost = costPerUnit × subUnitSize bridge, reading
   * subUnitSize from `inventory` by itemId). Refreshes the PO list + reorder
   * on success. Returns the new po id or null. Confirm-gated at the section.
   */
  createPoDraft: (vendor: ReorderVendor) => Promise<string | null>;
  /**
   * Spec 138 §3/§8 — set (or clear) one reorder line's inline order-qty edit.
   * `base` is COUNTED units (the `poResolveEdit` write value). Overlays the
   * server suggestion in `reorderEdits[vendorId][itemId]`; the card / exports /
   * Fill cart read `reorderEdits[vendorId]?.[itemId] ?? item.suggestedUnits`.
   */
  setReorderEditQty: (vendorId: string, itemId: string, base: number) => void;
  /** Spec 138 — drop one vendor's inline edits (after its export / Fill cart). */
  clearReorderEditsForVendor: (vendorId: string) => void;
  /** Spec 138 — drop ALL inline edits (store switch / as-of-date change). */
  clearReorderEdits: () => void;
  /**
   * Spec 138 §4/§8 — the cart-filler handoff (Q1 = B1). Materialize / refresh a
   * single hidden `draft` purchase_orders row for `vendor` from the
   * buffer-overridden order quantities (via `db.upsertVendorDraftOrder`, which
   * OMITS `expected_delivery` so auto-receive stays inert), then refresh the PO
   * list so history + the unchanged extension RPCs see it, and clear this
   * vendor's inline edits (AC-7). Returns the po id or null on failure; the
   * buffer is kept on error so the operator can retry (optimistic-then-revert).
   */
  fillCartForVendor: (vendor: ReorderVendor) => Promise<string | null>;

  /**
   * Spec 156 §8 (D-2) — record an ALREADY-COMPLETED export (quick-order text /
   * CSV / US FOODS–SYSCO import file / PDF) as a `draft` purchase order, through
   * the SAME `db.upsertVendorDraftOrder` path FILL CART uses (AC-1: no second
   * draft-PO writer). Idempotent per `(store, vendor, reference_date)`, so any
   * number of exports on one day converge on ONE draft carrying the last
   * export's lines (AC-12).
   *
   * This is a BACKGROUND side effect of an export that already succeeded: it
   * NEVER throws, never reverts or re-opens the export, and never blocks the
   * caller (AC-6). Call sites invoke it WITHOUT awaiting, immediately before
   * `clearReorderEditsForVendor` (AC-10) — safe because every value it needs is
   * snapshotted synchronously before the first await.
   *
   * `exportedAt` carries the `(storeId, referenceDate)` the call site captured
   * BEFORE its first await (security review 2026-08-08, Mediums 1+2). Both can
   * move mid-export, and reading them from live state here would file the order
   * against the wrong store or write an undated second draft header. The guards
   * still all live in this one action — the call site only snapshots, it never
   * decides.
   *
   * Returns the po id, or null: no active single store / `'__all__'` (AC-4,
   * silent), no reorder date to key against (silent), no orderable lines (AC-5,
   * silent), a duplicate call already in flight for this key (D-4, silent), the
   * active store changed mid-export (reported), or a write failure (AC-6,
   * reported) — the last two via
   * `notifyBackendError('Record exported order', …)`.
   *
   * NOT a promotion to `sent` (AC-15): spec 151 renders the row as tier-4
   * "NOT CONFIRMED" until a human taps MARK-SENT in POsSection.
   */
  recordExportedOrder: (
    vendor: ReorderVendor,
    exportedAt: ExportRecordingContext,
  ) => Promise<string | null>;

  // ─── Spec 149 §8 — EOD → Approve & Order (phone) ─────────────────────────
  /** The (submission, store, vendor, business date) tuple the Approve Order
   *  screen is scoped to, resolved from the `order_ready` notification's
   *  source_id. Null when no approval deep link is in flight. */
  approvalContext: {
    submissionId: string;
    storeId: string;
    vendorId: string;
    businessDate: string;
  } | null;
  /** The persisted `order_approvals` row for that tuple — null on the normal
   *  first visit (nothing approved yet). */
  approval: OrderApproval | null;
  approvalLoading: boolean;
  /** Load errors render as an IN-SCREEN pane, not a toast (mirrors
   *  `loadReorderSuggestions` / `reorderError`). */
  approvalError: string | null;
  /** Guards the whole APPROVE & ORDER sequence so a double-tap is a
   *  client-side no-op; the unique index is the server-side belt (guidance 6). */
  approvalBusy: boolean;
  /**
   * Resolve the deep link: `eod_submissions` row → context → any existing
   * approval. PURE READ (no optimistic state); errors land in `approvalError`.
   */
  loadOrderApproval: (req: { submissionId: string; storeId: string }) => Promise<void>;
  /**
   * The ONE primary action (AC-11). Sequential and deliberately NOT optimistic —
   * this is a multi-step server sequence with a user-visible external side
   * effect, and faking success is exactly the spec-031/032 regression AC-15
   * forbids. Persists the approval (server resolves the channel), then routes:
   * instacart → mint + open the pre-filled cart; webstaurant → open Rapid
   * Reorder (no API call, no order transmitted); extension → the UNCHANGED
   * spec-138 `fillCartForVendor` handoff; manual → the existing quick-order-text
   * share path. On a `retailer_unavailable` 409 it falls back ONCE to the
   * server-supplied channel (OQ-2) instead of surfacing a raw error.
   * Returns the channel actually used (+ the link where one exists), or null.
   */
  approveAndOrder: (vendor: ReorderVendor) => Promise<{ channel: OrderChannel; url?: string } | null>;
  /**
   * OQ-3 — the human confirms the order was actually placed. This one IS
   * optimistic-then-revert + notifyBackendError. The app NEVER infers `ordered`
   * from link generation (AC-20): the free IDP link API has no order webhook.
   */
  markOrderApprovalOrdered: () => Promise<void>;
  /** Drop the approval slice (screen dismiss / back). */
  clearOrderApproval: () => void;
  /**
   * Receive against a PO (spec 107 §3). `lines` are the this-receive deltas
   * (received_qty ADDITIVE). Mints the client_uuid internally for idempotency.
   * On success the PO list + inventory + reorder are refreshed. Returns the
   * resulting status ('partial' | 'received') or null on error.
   *
   * Spec 109 (cost-on-receipt): each line may carry an OPTIONAL `newCasePrice`
   * (the CASE price as invoiced). When it differs from the (item, PO-vendor)
   * link's current price the RPC updates the vendor link + item scalar cost via
   * the spec-104 ★ formula. The action surfaces the applied `priceChanges` so the
   * caller can toast the count; the existing refresh chain already re-reads
   * inventory (new cost_per_unit/case_price) + reorder, so the item editor /
   * per-vendor card / reorder estimated_cost reflect the new cost with no extra
   * refresh. `priceChanges` is `[]` when no line changed price (incl. replay).
   */
  receivePurchaseOrder: (
    poId: string,
    lines: Array<{ poItemId: string; receivedQty: number; newCasePrice?: number }>,
  ) => Promise<{
    status: string;
    priceChanges: Array<{
      poItemId: string;
      itemId: string;
      oldCasePrice: number | null;
      newCasePrice: number;
      oldCostPerUnit: number | null;
      newCostPerUnit: number;
    }>;
  } | null>;
  /** Close a `partial` PO short (spec 107 §3). Refreshes list + reorder. */
  closeShortPurchaseOrder: (poId: string) => Promise<string | null>;
  /** Cancel a draft/sent/partial PO (spec 107 §3). Refreshes list + reorder. */
  cancelPurchaseOrder: (poId: string) => Promise<string | null>;
  /**
   * Send a PO to its vendor by email (spec 107 §7) via the send-po-email edge
   * function (confirm-gated at the section). The edge fn flips status→sent
   * server-side on a Resend 2xx. Refreshes the PO list on success. Returns
   * true on success.
   */
  sendPurchaseOrderEmail: (poId: string) => Promise<boolean>;
  /** Mark a PO sent manually, no email (spec 107 §7). Refreshes the list. */
  markPurchaseOrderSentManually: (poId: string) => Promise<boolean>;

  setTimezone: (tz: string) => void;
  toggleDarkMode: () => void;
  /** Apply a dark-mode value WITHOUT persisting — used at boot to restore
   *  the cached / DB-stored preference. */
  setDarkMode: (value: boolean) => void;

  // Spec 038 — chrome-language preference.
  /**
   * Persist the user's preferred chrome language to `profiles.locale`
   * (and local storage). Optimistic-then-revert: local state + cache
   * update first, DB write second; on backend error reverts and routes
   * through `notifyBackendError`. Used by LocaleSwitcher's onPress.
   */
  setLocale: (value: Locale) => void;
  /** Apply a locale value WITHOUT persisting — used at boot/login to
   *  restore the cached / DB-stored preference. Mirrors `setDarkMode`
   *  (no-persist hydrator). */
  hydrateLocale: (value: Locale) => void;

  /** Spec 044 — apply the brand slice WITHOUT persisting. Used by
   *  App.tsx after getSession() returns to seed the `brand` slice from
   *  the AuthResult so the TitleBar renders the correct `<INITIALS>://`
   *  prefix on first paint instead of flashing `inv://` until
   *  `setCurrentStore`'s downstream async load lands ~50-200 ms later.
   *  Mirrors `hydrateLocale` / `hydrateSidebarLayoutOverride` in shape —
   *  sync, idempotent, no DB write. `null` clears the slice (super_admin
   *  with no brand_id, soft-deleted brand, or RLS-denied embed). */
  hydrateBrand: (brand: { id: string; name: string } | null) => void;

  // Sidebar layout (Spec 008)
  /**
   * Apply a sidebar override value WITHOUT persisting — used at boot to
   * restore the DB-stored value into local state. Mirrors `setDarkMode`
   * (no-persist hydrator) vs `toggleDarkMode` (persisting setter).
   * See spec 008 §3 — avoids the redundant UPDATE-on-login round-trip.
   */
  hydrateSidebarLayoutOverride: (override: SidebarLayoutOverride | null) => void;
  /**
   * Persist the user's Cmd UI sidebar override list (or `null` to reset
   * to the hardcoded default). Optimistic-then-revert: writes local state
   * first, then `db.saveSidebarLayout`; on error reverts and surfaces via
   * `notifyBackendError`. Save-on-done semantics — caller passes the full
   * override list, not partial diffs. See spec 008 §4 / §6.
   */
  setSidebarLayoutOverride: (override: SidebarLayoutOverride | null) => void;

  // Notifications (EOD-reminder inbox)
  addNotification: (message: string) => void;
  markNotificationRead: (id: string) => void;
  clearNotifications: () => void;

  // Spec 120 — submission notification feed (Cmd UI bell). Named distinctly
  // from the reminder-inbox actions above to avoid clobbering them.
  loadSubmissionNotifications: () => Promise<void>;
  markSubmissionNotificationRead: (id: string) => void;
  // Spec 180 — bulk mark-read for an EOD pop-up group (every id in the group).
  // Unlike the single-id action above, ids not (yet) in the feed are still
  // persisted — a pop-up tap can beat the realtime-driven refetch.
  markSubmissionNotificationsRead: (ids: string[]) => void;
  markAllSubmissionNotificationsRead: () => void;

  // Audit
  addAuditEvent: (event: Omit<AuditEvent, 'id'>) => void;

  // Saved reports (Phase 12f)
  addReportDefinition: (rep: Omit<ReportDefinition, 'id' | 'createdAt'>) => void;
  deleteReportDefinition: (id: string) => void;

  // Report runs (Spec 016 — REPORTS-1)
  /**
   * Spec 016 — append a new run for `definitionId`. Optimistic-then-revert.
   * Writes a `pending` row to `reportRuns[definitionId]` immediately,
   * swaps to the resolved row on success, deletes the pending entry on
   * error and routes through `notifyBackendError('Run report', e)`.
   * No-op if `definitionId` doesn't resolve to a saved report.
   *
   * Spec 017 (REPORTS-2) — `overrideParams` shadows the saved
   * `definition.params` for this run only (e.g. a chip-dropdown in the
   * detail header changing the date range without saving it back to the
   * definition). Merge shape: `{ ...def.params, ...overrideParams }` —
   * override keys win. The merged object travels both to `db.runReport`
   * (which sends it to the dispatcher AND persists to `report_runs.params`)
   * AND to the optimistic display row so the detail frame sees the active
   * override immediately. The saved `ReportDefinition.params` is NOT
   * mutated by this action — the user's "save changes to definition"
   * affordance is a separate follow-up.
   */
  runReport: (definitionId: string, overrideParams?: Record<string, unknown>) => void;
  /**
   * Spec 016 — pull the most recent run for `definitionId` from DB and
   * hydrate `reportRuns[definitionId]`. No optimistic behavior; pure
   * load. No-op if no row exists (the empty state). Console-warns on
   * unexpected DB error since a missing run is not user-facing.
   */
  loadLatestRun: (definitionId: string) => Promise<void>;

  /**
   * Spec 021 — lazy-load the reorder-list envelope for the current
   * store. Fires the `report_reorder_list` RPC, writes loading/error
   * around the call, and stores the resulting payload in
   * `reorderPayload`. No optimistic behavior — this is a pure read.
   *
   * Errors surface to `reorderError` (rendered in-section as a panel,
   * not a toast — matches the reports detail-frame pattern). A console
   * warning is still emitted for the dev console.
   *
   * Spec 175 — the success write also records `reorderStoreId` (the store
   * the fetch was issued for, captured at call start), and every call
   * advances the module-level reorder request generation so a pending
   * silent refresh issued earlier can never overwrite this result.
   */
  loadReorderSuggestions: (asOfDate?: string) => Promise<void>;

  /**
   * Spec 151 — load the "last time" context for the vendors currently on the
   * ordering screen. Fires the `report_last_order_context` RPC through
   * `db.fetchLastOrderContext`. ONE call covers every visible vendor (AC-23).
   *
   * DELIBERATELY SILENT on failure (AC-17): no toast, no error slice, no
   * loading flag. The context is decoration; the order list must never be
   * unusable because a nice-to-have annotation failed. On error the slice goes
   * back to `null`, which the renderers read as "render nothing" (R-G).
   * `notifyBackendError` does NOT apply — there is no write to revert and the
   * spec forbids the toast. Precedent: `loadLatestRun`'s console-warn-only
   * read.
   */
  loadLastOrderContext: (vendorIds: string[], asOfDate?: string) => Promise<void>;

  /**
   * Spec 060 — server-computed per-recipe capacity for the active
   * store. Fires `compute_menu_capacity` via `db.fetchMenuCapacity`
   * and reduces the array → `Record<recipeId, MenuCapacityRow>` for
   * O(1) lookups in `RecipesSection`'s inline badge.
   *
   * Called fire-and-forget by `loadFromSupabase` (not awaited so
   * first paint never blocks on capacity). On error, sets
   * `menuCapacity` to `{}` and routes through `notifyBackendError`
   * so the user gets a toast. The badge falls back to rendering
   * nothing when the slice is empty.
   *
   * No realtime wiring is needed — the same `loadFromSupabase`
   * triggered by every onSync re-fires this. The 400ms debounce in
   * `useRealtimeSync` already absorbs bursty inventory writes.
   */
  loadMenuCapacity: (storeId?: string) => Promise<void>;

  /**
   * Spec 160 — per-(store, item) "last physically counted" timestamps for the
   * admin Inventory column. Fires `items_last_counted` via
   * `db.fetchItemsLastCounted` and reduces the array →
   * `Record<itemId, ISO | null>` for O(1) lookups in the table cell.
   *
   * Called fire-and-forget by `loadFromSupabase` (not awaited, so the
   * Inventory table's first paint never waits on it — AC-21), and re-fired by
   * every existing reload path including the 400 ms-debounced realtime sync,
   * which `eod_submissions` already drives (AC-22).
   *
   * On error the slice stays `lastCountedLoaded: false` and the map is cleared,
   * so every cell renders the neutral `—` placeholder — NEVER "never counted",
   * never a stale store's dates — plus one `notifyBackendError` toast. Pure
   * read: no optimistic update, nothing to revert.
   */
  loadItemsLastCounted: (storeId?: string) => Promise<void>;

  // Computed
  getLowStockItems: () => InventoryItem[];
  getInventoryValue: () => number;
  getRecipeCost: (recipeId: string) => number;
  getRecipeFoodCostPct: (recipeId: string) => number;
  getPrepRecipe: (prepRecipeId: string) => PrepRecipe | undefined;
  getPrepRecipeCost: (prepRecipeId: string) => number;
  getPrepRecipeCostPerUnit: (prepRecipeId: string) => number;
  getIngredientLineCost: (ing: { itemId: string; itemName?: string; quantity: number; unit: string }) => number;
}

type FullStore = AppState & StoreActions;

let itemCounter = INVENTORY.length + 1;
let recipeCounter = RECIPES.length + 1;
let prepRecipeCounter = PREP_RECIPES.length + 1;
let wasteCounter = WASTE_LOG.length + 1;
let vendorCounter = VENDORS.length + 1;
let userCounter = USERS.length + 1;

const makeId = (prefix: string, counter: number) => `${prefix}${counter}`;

// Spec 152 (security-auditor Medium) — the in-memory data every signed-out
// path must drop.
//
// Both exits from a session (`logout()` and `handleSessionLost()`) used to
// reset only the user/brand context, leaving `inventory`, `recipes`, `users`,
// the notification feeds and friends sitting in the store. On a shared
// terminal the NEXT user's `login()` mounts the shell before its own
// `loadFromSupabase` resolves, so the previous user's rows render underneath
// their name for that window. Same class as the spec-038 `locale` reset and
// the spec-151 `lastOrderContext` reset — this is the larger remainder.
//
// Values mirror the `create()` initial-state literal (the seed arrays are
// permanently empty — see src/data/seed.ts), so a signed-out store is
// byte-identical to a cold boot. Preferences (darkMode, locale,
// sidebarLayoutOverride, timezone) are deliberately NOT here: `logout()` owns
// the locale reset, and the rest are device-level, not session data.
const SIGNED_OUT_DATA_RESET = {
  currentStore: { id: '', brandId: '', name: '', address: '', status: 'active' as const },
  // Spec 161 — a signed-out store must not carry a pending gate into the
  // login screen; the next `login()` decides gate-vs-land from scratch.
  storeGate: 'ready' as const,
  brand: null,
  stores: [],
  users: [],
  inventory: [],
  // Spec 184 N5 — the next identity hasn't loaded anything yet.
  inventoryLoadStatus: 'unknown' as const,
  catalogIngredients: [],
  recipes: [],
  prepRecipes: [],
  vendors: [],
  wasteLog: [],
  auditLog: [],
  eodSubmissions: [],
  orderSubmissions: [],
  posImports: [],
  posRecipeAliases: [],
  poLinesById: {},
  savedReports: [],
  reportRuns: {},
  reorderPayload: null,
  reorderLoading: false,
  reorderError: null,
  // Spec 175 — the payload's owner tag goes with the payload.
  reorderStoreId: null,
  lastOrderContext: null,
  menuCapacity: {},
  // Spec 160 — last-counted map is per-store session data; a signed-out store
  // must not keep the previous user's dates. Back to NOT LOADED, not empty-
  // and-loaded, so nothing can read the gap as "never counted".
  lastCountedByItem: {},
  lastCountedStoreId: null,
  lastCountedLoaded: false,
  weeklyCountStatus: [],
  weeklyCountStatusLoading: false,
  // Spec 212 — the summary is per-store session data; a signed-out store
  // must not keep the previous user's counts or dollar figures.
  weeklySummary: WEEKLY_SUMMARY_IDLE,
  notifications: [],
  submissionNotifications: [],
  submissionUnreadCount: 0,
  orderSchedule: {
    Monday: [], Tuesday: [], Wednesday: [], Thursday: [], Friday: [], Saturday: [], Sunday: [],
  },
  // `Partial<FullStore>`, not `Partial<AppState>`: a few data slices
  // (`poLinesById`) are declared on the StoreActions half of the store type.
} satisfies Partial<FullStore>;

/** Spec 152 — how long `loadFromSupabase` waits on the session probe before
 *  giving up on it and loading anyway (the documented fail-open outcome). */
export const SESSION_PROBE_TIMEOUT_MS = 4000;

/**
 * Spec 152 (code-reviewer Should-fix) — bound the session probe's latency.
 *
 * `hasActiveSession()` can drive a token refresh, i.e. a network round-trip,
 * and it now sits in front of EVERY load (store switch, brand switch, each
 * 400 ms-debounced realtime reload). A hung auth endpoint would otherwise
 * freeze the entire load pipeline behind a check whose whole failure policy is
 * "assume yes and carry on".
 *
 * Resolves `true` (fail open) if the probe hasn't answered in time. The timer
 * is always cleared, so a pending handle can never keep a jest worker — or a
 * native app's event loop — alive.
 */
function withProbeTimeout(probe: Promise<boolean>): Promise<boolean> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  const timeout = new Promise<boolean>((resolve) => {
    timer = setTimeout(() => resolve(true), SESSION_PROBE_TIMEOUT_MS);
  });
  return Promise.race([probe, timeout]).finally(() => {
    if (timer !== undefined) clearTimeout(timer);
  });
}

export const useStore = create<FullStore>((set, get) => ({
  // Initial state — start logged out, all data loaded from Supabase after login
  currentUser: null,
  currentStore: { id: '', brandId: '', name: '', address: '', status: 'active' as const },
  storeGate: 'ready' as const,
  brand: null,
  catalogIngredients: [],
  stores: [],
  weeklyCountStatus: [],
  weeklyCountStatusLoading: false,
  weeklySummary: WEEKLY_SUMMARY_IDLE,
  users: USERS,
  inventory: INVENTORY,
  recipes: RECIPES,
  // Spec 040 P3 — slice shape widened from `string[]` to
  // `{ name; i18nNames }[]`. The English-named defaults stay as the
  // boot fallback; `loadFromSupabase` overwrites with the DB shape that
  // carries real per-locale overrides once the user logs in.
  recipeCategories: [
    'Sandwiches & Burgers', 'Over Rice Platters', 'Mains', 'Salads',
    'Starters', 'Desserts', 'Sides', 'Drinks',
  ].map((name): RecipeCategory => ({ name, i18nNames: {} })),
  ingredientCategories: [
    'Protein', 'Seafood', 'Produce', 'Dairy', 'Dry goods',
    'Bakery', 'Condiments', 'Drinks', 'Desserts',
  ].map((name): IngredientCategory => ({ name, i18nNames: {} })),
  prepRecipes: PREP_RECIPES,
  wasteLog: WASTE_LOG,
  eodSubmissions: EOD_SUBMISSIONS,
  vendors: VENDORS,
  posImports: POS_IMPORTS,
  posRecipeAliases: [],
  auditLog: AUDIT_LOG,
  // Start empty — real schedule comes from Supabase via loadFromSupabase.
  // Demo vendors used to live here but leaked into fresh users' Orders
  // screens whenever their store had no order_schedule rows in DB yet.
  orderSchedule: {
    Monday: [], Tuesday: [], Wednesday: [], Thursday: [], Friday: [], Saturday: [], Sunday: [],
  },
  orderSubmissions: [],
  // Spec 107 — per-PO `po_items` line cache, loaded lazily.
  poLinesById: {},
  timezone: 'America/New_York',
  darkMode: false,
  // Spec 038 — preferred chrome language. Defaults to 'en'. Hydrated
  // synchronously at boot from localStorage (web) / asynchronously from
  // AsyncStorage (native) before the first render, then overridden by
  // profiles.locale once the session restore completes in App.tsx.
  locale: 'en' as Locale,
  // Spec 008: null = uncustomized. Hydrated from profiles.sidebar_layout
  // at login (App.tsx) and mutated by setSidebarLayoutOverride.
  sidebarLayoutOverride: null,
  notifications: [],
  submissionNotifications: [],
  submissionUnreadCount: 0,
  storeLoading: false,
  // Spec 184 N5 — written only by loadFromSupabase, in the same `set` as `inventory`.
  inventoryLoadStatus: 'unknown' as const,
  // Spec 152 — "the last data load found no session". Raised by
  // loadFromSupabase's pre-fetch probe INSTEAD of blanking every slice with
  // anon-empty reads; drives the SessionLostBanner + the TitleBar indicator's
  // third state. Cleared by the next successful load (self-healing) or by the
  // user dismissing the banner.
  sessionLost: false,
  // Spec 111 — full-screen switch takeover. null = no switch in flight
  // (overlay hidden). Set by setCurrentStore ('store') / setCurrentBrandId
  // ('brand'); reset in loadFromSupabase's finally alongside storeLoading.
  switching: null,
  ingredientConversions: [] as IngredientConversion[],
  savedReports: [],
  // Spec 016 — most-recent run per definitionId. Lazy-loaded; not
  // populated by loadFromSupabase (see `loadLatestRun`).
  reportRuns: {} as Record<string, ReportRun>,
  // Spec 021 — reorder-list envelope. Lazy-loaded on ReorderSection
  // mount; `loadFromSupabase` never populates it from nothing. Spec 175 —
  // on a store switch `loadFromSupabase` clears it (so the section's effect
  // pulls fresh data for the new store instead of flashing the previous
  // store's cards); on a same-store reload it keeps it and refreshes it
  // silently. `reorderStoreId` is the owner tag that tells the two apart.
  reorderPayload: null as ReorderPayload | null,
  reorderLoading: false,
  reorderError: null as string | null,
  reorderStoreId: null as string | null,
  // Spec 151 (R-G) — last-order context, keyed by vendorId. `null` = NOT
  // LOADED / failed (render nothing); `{}` = loaded with no anchors (AC-9's
  // card-level empty line). Lazy-loaded by ReorderSection's effect; cleared to
  // `null` on store switch below.
  lastOrderContext: null as LastOrderContext | null,
  // Spec 138 — per-session inline order-qty edits (vendorId → itemId → base
  // units). Client-only overlay; not persisted, reset per vendor after export /
  // Fill cart and wholesale on store / as-of-date change.
  reorderEdits: {} as Record<string, Record<string, number>>,
  // Spec 149 — EOD → Approve & Order pipeline. Populated only by the phone
  // Approve Order deep link (`loadOrderApproval`); null everywhere else, so
  // desktop/tablet never see it (AC-REG-2). `approvalContext` is the resolved
  // (submission, store, vendor, business date) tuple the screen is scoped to;
  // `approval` is the persisted audit row (null on the normal first visit).
  approvalContext: null as {
    submissionId: string;
    storeId: string;
    vendorId: string;
    businessDate: string;
  } | null,
  approval: null as db.OrderApproval | null,
  approvalLoading: false,
  approvalError: null as string | null,
  approvalBusy: false,
  // Spec 060 — server-computed per-recipe capacity for the active
  // store. Empty `{}` until `loadFromSupabase` triggers the
  // fire-and-forget `loadMenuCapacity(sid)` tail. Cleared on store
  // switch in the same `set({...})` block that resets the reorder
  // slice — so the prior store's numbers never flash in the new
  // store's RecipesSection.
  menuCapacity: {} as Record<string, MenuCapacityRow>,
  // Spec 160 — per-(store, item) last-counted map for the admin Inventory
  // column. Empty + NOT LOADED until `loadFromSupabase` triggers the
  // fire-and-forget `loadItemsLastCounted(sid)` tail. `lastCountedLoaded`
  // is what makes "still loading" distinguishable from "never counted"
  // (AC-9); `lastCountedStoreId` is what keeps store A's dates from
  // rendering against store B's rows mid-switch.
  lastCountedByItem: {} as Record<string, string | null>,
  lastCountedStoreId: null as string | null,
  lastCountedLoaded: false,
  // Spec 012b — super-admin brand context. NULL = "All brands" mode,
  // hidden for non-super-admin (the picker doesn't render).
  currentBrandId: null,
  brandsList: [] as Brand[],
  // Spec 012b cleanup #2 — store-owned brand stats + admins. Empty until
  // a super-admin opens BrandsSection.
  brandStats: [] as Array<Brand & { storeCount: number; memberCount: number; catalogIngredientCount: number }>,
  brandAdminsByBrandId: {} as Record<string, User[]>,
  // Spec 012c — audit-log slice keyed by brandId or `__all__`.
  brandDeletionLog: {} as Record<string, db.BrandDeletionLogEntry[]>,

  // Auth
  login: (user) => {
    // Spec 161 — `currentUser` and the store decision land on DIFFERENT ticks:
    // this set() is synchronous, the store set only arrives when fetchStores
    // below resolves. Without arming the gate here, AdminStack would see
    // `currentUser` with a still-'ready' gate and mount the whole Cmd shell on
    // the `{ id: '' }` placeholder for the width of that fetch — the exact
    // stale-store window the gate exists to close. Arm first, decide later.
    set({ currentUser: user, storeGate: 'resolving' });
    // Spec 012b — clear any stale super-admin active-brand override on
    // login so a fresh session always starts in "All brands" mode.
    // localStorage value persists across tab reloads but not across logins.
    clearActiveBrandLocal();
    // Spec 152 (security-auditor Medium) — a fresh session starts with a clean
    // banner. The bail below runs after two awaits, so a load that was already
    // in flight when the PREVIOUS session ended can land after its teardown
    // already cleared the flag; without this reset the new user's shell would
    // mount wearing the old session's red "signed out" dot and a banner whose
    // primary button force-ejects them. (The bail is identity-guarded too —
    // belt and braces, because this reset alone can't help a login() whose
    // fetchStores REJECTS: that branch never reaches loadFromSupabase's
    // self-heal.)
    set({ currentBrandId: null, brandsList: [], sessionLost: false });
    // Spec 152 — a new sign-in also retires any armed intentional-sign-out
    // marker: a `signOut()` that failed without emitting SIGNED_OUT would
    // otherwise leave it set for the tab's lifetime and swallow this session's
    // eventual real loss.
    import('../lib/sessionWatch')
      .then(({ clearIntentionalSignOut }) => clearIntentionalSignOut())
      .catch(() => { /* watcher not installed — nothing to disarm */ });
    // Fetch stores from Supabase, then set current store and load data
    db.fetchStores().then((cloudStores) => {
      const allStores = cloudStores.length > 0 ? cloudStores : get().stores;
      if (allStores.length > 0) set({ stores: allStores });
      // Spec 150 — this is the FIRST moment both halves are known. On the
      // session-restore path App.tsx re-applies the cached active brand
      // SYNCHRONOUSLY right after login() returns — i.e. before this fetch
      // resolves — so validating here (a) rescues a device already stuck on
      // a store-less brand and (b) makes the landing store belong to the
      // brand that is actually in effect instead of `allStores[0]`, which
      // could sit in a different brand entirely.
      const activeBrandId = get().reconcileActiveBrand(allStores);
      const visible = visibleStoresFor(allStores, user, activeBrandId);

      const land = (store: Store) => {
        set({ currentStore: store, storeGate: 'ready' });
        persistSessionStoreLocal(user.id, store.id);
        get().loadFromSupabase(store.id);
      };

      // Spec 161 — a store the user already picked THIS browser session wins
      // over both the gate and the auto-pick, so a refresh resumes where it
      // left off. Re-validated against `visible`: a pick that is no longer
      // visible (brand switched, grant revoked) falls through to the gate.
      const cachedId = readSessionStoreLocal(user.id);
      const cached = cachedId ? visible.find((s) => s.id === cachedId) : undefined;

      if (cached) {
        land(cached);
      } else if (visible.length > 1) {
        // Spec 161 — more than one store in reach: ask instead of guessing.
        // `currentStore` deliberately stays on its `{ id: '' }` placeholder;
        // AdminStack holds the shell back until the picker resolves, so no
        // section ever reads the placeholder.
        set({ storeGate: 'choosing' });
      } else {
        const userStore =
          visible[0] ||
          // Defensive tail: preserves the pre-spec-150 pick when the predicate
          // yields nothing (e.g. a user with grants the RLS read didn't return).
          allStores.find((s) => user.stores.includes(s.id)) ||
          allStores[0];
        if (userStore) land(userStore);
        // Spec 161 — a user with NO store at all still has to leave
        // 'resolving', or the gate spins forever. Release to the shell and let
        // it render its own "no stores" state, exactly as it did pre-161.
        else set({ storeGate: 'ready' });
      }
    }).catch(() => {
      // Fallback to local stores. Spec 161 deliberately does NOT gate here:
      // the fetch failed, so the visible set is unknown and a picker built
      // from stale local state could offer stores the user can no longer see.
      // Landing on one keeps the shell usable; the title-bar switcher remains
      // the escape hatch.
      const localStore = get().stores.find((s) => user.stores.includes(s.id)) || get().stores[0];
      // `storeGate` is released either way — a failed fetch must not strand the
      // session on the gate's spinner.
      if (localStore) set({ currentStore: localStore, storeGate: 'ready' });
      else set({ storeGate: 'ready' });
    });
    // Spec 012b — super-admin gets the brand picker; preload the full
    // brands list so the dropdown renders immediately on first open.
    if (user.role === 'super_admin') {
      get().loadBrandsList().catch(() => { /* logged inside */ });
    }
  },
  logout: () => {
    set({ currentUser: null });
    // Spec 012b — drop super-admin brand context on logout.
    clearActiveBrandLocal();
    // Spec 161 — and drop the session store pick, so the next sign-in on this
    // tab re-asks. Critical on a shared machine: without this the next user
    // would silently inherit the previous one's store.
    persistSessionStoreLocal(null, null);
    set({ currentBrandId: null, brandsList: [], brandStats: [], brandAdminsByBrandId: {}, brandDeletionLog: {} });
    // Spec 038 — reset locale to 'en' so the next sign-in flow starts
    // from English chrome until getSession() resolves and hydrateLocale
    // re-applies the new user's preference. Avoids a flash of the
    // previous user's locale on the login screen for shared machines.
    // Persist locally too so a subsequent page reload before next sign-in
    // doesn't restore the prior user's cached locale via
    // readCachedLocaleSync (security-auditor Low).
    set({ locale: 'en' });
    persistLocaleLocal('en');
    // Spec 151 (security-auditor Low) — drop the last-order context on logout,
    // same treatment `loadFromSupabase` gives it beside `reorderPayload` on a
    // store switch. It is in-memory only (never persisted), but on a shared
    // machine the next sign-in can reach the Ordering section before
    // `loadFromSupabase` resolves, which would annotate their lines with the
    // previous user's order quantities. Back to `null` (NOT LOADED), so
    // nothing renders until the section's effect refetches.
    set({ lastOrderContext: null });
    // Spec 152 — the session banner belongs to the PREVIOUS session; a
    // deliberate sign-out must not leave it armed over the login screen. The
    // shared reset also drops the loaded rows so the next sign-in on a shared
    // terminal can't render this user's data under the next user's name
    // (security-auditor Medium).
    // Spec 212 fix round (G-1) — void any `loadWeeklySummary` still in flight,
    // so it can't land the previous user's counts after the reset below.
    weeklySummaryGen += 1;
    set({ ...SIGNED_OUT_DATA_RESET, sessionLost: false });
    // Spec 152 — tell the auth watcher this null-session event is the user's
    // own doing, so it doesn't report a deliberate sign-out as "session
    // expired". Raised BEFORE signOut() so the flag is up before the event can
    // fire. Dynamic import (not static) for the same reason the signOut import
    // below is: it keeps `lib/supabase` out of this module's static graph.
    import('../lib/sessionWatch')
      .then(({ markIntentionalSignOut }) => markIntentionalSignOut())
      .catch(() => { /* watcher not installed — the had-user guard covers it */ })
      .finally(() => {
        import('../lib/auth')
          .then(({ signOut }) => signOut())
          .catch((e: any) => {
            console.warn('[Supabase]', e?.message || e);
            // Spec 152 (security-auditor Low) — auth-js skips the SIGNED_OUT
            // emission when signOut() fails on anything but 401/404/403 (a
            // network error, say). Leaving the marker armed would swallow the
            // NEXT genuine session loss for the rest of this tab's life, which
            // is the incident state all over again. Disarm it.
            import('../lib/sessionWatch')
              .then(({ clearIntentionalSignOut }) => clearIntentionalSignOut())
              .catch(() => { /* nothing to disarm */ });
          });
      });
    // Drop web-push subscription for this browser so the user doesn't keep
    // getting reminders for a store they no longer have access to.
    import('../lib/webPush').then(({ unsubscribeFromPush }) => unsubscribeFromPush()).catch(() => {});
  },

  // Spec 152 — see the StoreActions doc comment. In-memory teardown only.
  handleSessionLost: () => {
    set({ currentUser: null });
    clearActiveBrandLocal();
    // Spec 161 — the SECOND entrance to the signed-out state has to drop the
    // store pick for the same reason `logout()` does. Without this, a session
    // that dies mid-shift bounces to the login form and the very next sign-in
    // silently restores the dead session's store instead of asking — and the
    // comment below says exactly why that matters: the "loss" may really be a
    // SWITCH to a different user.
    persistSessionStoreLocal(null, null);
    // Spec 212 fix round (G-1) — same as `logout`: an in-flight
    // `loadWeeklySummary` must not repopulate the reset slice.
    weeklySummaryGen += 1;
    set({
      // Drop the loaded rows too (security-auditor Medium): this is the second
      // entrance to the signed-out state, and the next sign-in must never
      // render the previous identity's data — including the case where the
      // "loss" is actually a SWITCH to a different user in another tab.
      ...SIGNED_OUT_DATA_RESET,
      currentBrandId: null,
      brandsList: [],
      brandStats: [],
      brandAdminsByBrandId: {},
      brandDeletionLog: {},
      // The banner's job is done the moment we bounce to the sign-in screen —
      // leaving it raised would render it over the login form.
      sessionLost: false,
      // A load that was in flight when the session died must not strand the
      // spec-111 overlay or the spec-055 skeleton.
      storeLoading: false,
      switching: null,
    });
  },

  dismissSessionLost: () => set({ sessionLost: false }),
  setCurrentStore: (store) => {
    // Spec 111 — capture the prior store BEFORE any set() so both the
    // normal path and the __all__ redirect can decide whether this is a
    // real switch (target id differs AND prev id non-empty). Boot/login
    // (prev id '') must NOT paint the overlay — the spec-055 skeletons own
    // first load into an empty cache.
    const prev = get().currentStore;
    // Legacy "All Stores" mode is gone — the dashboard now shows one focal
    // store with a fleet-wide EOD overview alongside it. If anything still
    // tries to set __all__, redirect to the first store the user can see so
    // we don't end up with a phantom store id and broken loadFromSupabase.
    if (store.id === '__all__') {
      const user = get().currentUser;
      const accessible = user?.role === 'admin' || user?.role === 'master' || user?.role === 'super_admin'
        ? get().stores
        : get().stores.filter((s) => user?.stores.includes(s.id));
      const fallback = accessible[0] || get().stores[0];
      if (!fallback) return;
      // Spec 111 — escalate to 'store' only on a real switch AND only from
      // null (a 'brand' pre-set by setCurrentBrandId must survive). Set
      // BEFORE the load so the overlay paints on the same tick as the fetch.
      if (fallback.id !== prev.id && prev.id !== '' && get().switching === null) {
        set({ switching: 'store' });
      }
      set({ currentStore: fallback, storeGate: 'ready' });
      persistSessionStoreLocal(get().currentUser?.id, fallback.id);
      get().loadFromSupabase(fallback.id);
      return;
    }
    // Spec 111 — same escalate-not-downgrade guard against the target id.
    if (store.id !== prev.id && prev.id !== '' && get().switching === null) {
      set({ switching: 'store' });
    }
    // Spec 161 — this is the ONLY way out of the gate, and it is also the
    // title-bar switcher's action, so a mid-session switch re-arms the session
    // memory too (a refresh resumes on the store you switched TO).
    set({ currentStore: store, storeGate: 'ready' });
    persistSessionStoreLocal(get().currentUser?.id, store.id);
    get().loadFromSupabase(store.id);
  },

  // Spec 012b — super-admin brand context.
  setCurrentBrandId: (brandId) => {
    const prev = get().currentBrandId;

    // Spec 150 — a brand with no role-visible active store is a dead end:
    // every store-scoped surface (the store switcher included) renders
    // empty and the choice is persisted per device, so the state survives
    // reloads. Refuse to enter it; fall back to "All brands" and land on a
    // real store below. Skipped while `stores` is empty (cold boot, set not
    // yet known) — the login tail re-validates once fetchStores resolves.
    // Store creation for an empty brand does NOT go through here: the
    // BrandsSection Stores tab is scoped by its own selected-row brandId.
    const knownStores = get().stores;
    const knownUser = get().currentUser;
    const stranded =
      brandId !== null &&
      knownStores.length > 0 &&
      // Visibility is role-dependent, so an unknown user means the question
      // can't be answered — don't second-guess the caller in that window.
      knownUser !== null &&
      visibleStoresFor(knownStores, knownUser, brandId).length === 0;
    const target = stranded ? null : brandId;

    if (prev === target && !stranded) return target;

    persistActiveBrandLocal(target);
    set({ currentBrandId: target });

    if (target === null) {
      if (stranded) {
        // Spec 150 fallback — do NOT clear currentStore here (that is the
        // stranding this fix exists to prevent). Keep the current store if
        // it is still visible under "All brands"; otherwise land on the
        // first store the user can open. setCurrentStore owns the
        // loadFromSupabase + spec-111 overlay decision.
        const fallback = visibleStoresFor(knownStores, get().currentUser, null);
        const cur = get().currentStore;
        if (cur?.id && fallback.some((s) => s.id === cur.id)) return target;
        const next =
          fallback.find((s) => get().currentUser?.stores?.includes(s.id)) || fallback[0];
        if (next) {
          get().setCurrentStore(next);
          return target;
        }
      }
      // "All brands" mode — clear currentStore so per-store sections
      // don't render stale data. The consumer (ResponsiveCmdShell)
      // forces section to "Brands" via a paletteAction request.
      set({
        currentStore: { id: '', brandId: '', name: '', address: '', status: 'active' },
        brand: null,
      });
      return target;
    }

    // Brand-switch — re-derive currentStore for the new brand. Pick the
    // first store the user can see in the new brand. Super-admin sees
    // every store via 012a's RLS. setCurrentStore triggers
    // loadFromSupabase as a side-effect; that fetcher writes the `brand`
    // slice from fetchBrandForStore.
    // Spec 150 — same visibility predicate the chrome renders, so a
    // non-privileged user can never land on a store they can't open. With an
    // unknown user the question can't be answered, so keep the legacy
    // first-store-in-brand pick rather than resolving to nothing.
    const newStore = knownUser
      ? visibleStoresFor(knownStores, knownUser, target)[0]
      : knownStores.find((s) => s.brandId === target);
    if (newStore) {
      // Spec 111 — set 'brand' BEFORE delegating. setCurrentStore only
      // escalates switching from null → 'store', so this 'brand' value
      // survives the delegation and the overlay shows the brand copy for
      // the whole window (the finally in loadFromSupabase resets it). The
      // load that clears it always fires because newStore exists here.
      set({ switching: 'brand' });
      get().setCurrentStore(newStore);
    } else {
      // Fresh brand with no stores yet — clear currentStore. Sections
      // will render empty states; the operator's first task is to add
      // a store inside the brand.
      // Spec 150 — only reachable while the store set is UNKNOWN (empty
      // slice on a cold boot); once it is known, the `stranded` guard above
      // diverts to "All brands" instead of entering this state.
      const placeholder: Store = { id: '', brandId: target, name: '', address: '', status: 'active' };
      const matchingBrand = get().brandsList.find((b) => b.id === target);
      set({
        currentStore: placeholder,
        brand: matchingBrand ? { id: matchingBrand.id, name: matchingBrand.name } : null,
      });
    }
    return target;
  },

  // Spec 150 — see the StoreActions doc comment. Pure validation: rewrites
  // `currentBrandId` (+ the persisted key) and nothing else.
  reconcileActiveBrand: (knownStores) => {
    const stores = knownStores ?? get().stores;
    const brandId = get().currentBrandId;
    const user = get().currentUser;
    // Nothing to validate, or the inputs aren't known yet — never clear a
    // valid cached brand just because fetchStores (or the profile read)
    // hasn't resolved.
    if (brandId === null || stores.length === 0 || user === null) return brandId;
    if (visibleStoresFor(stores, user, brandId).length > 0) return brandId;
    // Stuck-device rescue: drop to "All brands" and rewrite the persisted
    // key so the next cold start doesn't restore the dead brand again.
    persistActiveBrandLocal(null);
    set({ currentBrandId: null });
    return null;
  },

  loadBrandsList: async () => {
    try {
      const list = await db.fetchBrandsLite({ includeSoftDeleted: false });
      set({ brandsList: list });
    } catch (e: any) {
      console.warn('[Supabase] loadBrandsList:', e?.message || e);
    }
  },

  createBrand: async (name) => {
    const trimmed = name.trim();
    if (!trimmed) return null;
    // Optimistic insert with a temp id so the UI updates immediately.
    const tempId = `tmp-brand-${Date.now()}`;
    const optimistic: Brand = { id: tempId, name: trimmed, deletedAt: null, createdAt: new Date().toISOString() };
    const prev = get().brandsList;
    set({ brandsList: [...prev, optimistic].sort((a, b) => a.name.localeCompare(b.name)) });
    try {
      const created = await db.createBrand(trimmed);
      // Swap temp id for server-assigned UUID.
      set({
        brandsList: get().brandsList
          .map((b) => (b.id === tempId ? created : b))
          .sort((a, b) => a.name.localeCompare(b.name)),
      });
      // Cleanup #6 — re-fetch brandStats so the BrandsSection list pane
      // shows the new brand without requiring navigate-away-and-back.
      get().loadBrandStats().catch(() => { /* logged inside */ });
      return created;
    } catch (e: any) {
      // Revert.
      set({ brandsList: prev });
      notifyBackendError('Create brand', e);
      return null;
    }
  },

  // Cleanup #2 — store-owned brand stats. BrandsSection consumes via the
  // `brandStats` slice + `loadBrandStats` action instead of importing
  // db.ts directly.
  loadBrandStats: async () => {
    try {
      const rows = await db.fetchBrandsWithStats();
      set({ brandStats: rows });
    } catch (e: any) {
      console.warn('[Supabase] loadBrandStats:', e?.message || e);
      set({ brandStats: [] });
    }
  },

  // Cleanup #2 — per-brand admin lists. BrandsSection's detail pane
  // dispatches this when the selection changes; result is keyed by brandId
  // so multiple opened detail tabs don't trample each other's data.
  loadBrandAdmins: async (brandId) => {
    if (!brandId) return;
    try {
      const rows = await db.fetchBrandAdmins(brandId);
      set({
        brandAdminsByBrandId: {
          ...get().brandAdminsByBrandId,
          [brandId]: rows,
        },
      });
    } catch (e: any) {
      console.warn('[Supabase] loadBrandAdmins:', e?.message || e);
    }
  },

  // ── Spec 012c — brand lifecycle actions ───────────────────────────
  renameBrand: async (brandId, newName) => {
    const trimmed = newName.trim();
    if (!brandId || !trimmed) return false;
    const prevList = get().brandsList;
    const prevStats = get().brandStats;
    const prevBrand = get().brand;
    // Optimistic.
    set({
      brandsList: prevList.map((b) => (b.id === brandId ? { ...b, name: trimmed } : b)),
      brandStats: prevStats.map((b) => (b.id === brandId ? { ...b, name: trimmed } : b)),
      brand: prevBrand && prevBrand.id === brandId ? { ...prevBrand, name: trimmed } : prevBrand,
    });
    try {
      await db.renameBrand(brandId, trimmed);
      return true;
    } catch (e: any) {
      // Revert all three slices.
      set({ brandsList: prevList, brandStats: prevStats, brand: prevBrand });
      notifyBackendError('Rename brand', e);
      return false;
    }
  },

  softDeleteBrand: async (brandId) => {
    if (!brandId) return false;
    const prevList = get().brandsList;
    const prevStats = get().brandStats;
    const prevBrandId = get().currentBrandId;
    const target = prevStats.find((b) => b.id === brandId) ?? prevList.find((b) => b.id === brandId);
    const brandName = target?.name || 'brand';
    const nowISO = new Date().toISOString();
    // Optimistic — flip deletedAt locally; the Trash partition picks
    // up the row on next render.
    set({
      brandsList: prevList.map((b) => (b.id === brandId ? { ...b, deletedAt: nowISO } : b)),
      brandStats: prevStats.map((b) => (b.id === brandId ? { ...b, deletedAt: nowISO } : b)),
    });
    // Auto-swap currentBrandId if the soft-deleted brand was active.
    if (prevBrandId === brandId) {
      get().setCurrentBrandId(null);
      Toast.show({
        type: 'info',
        text1: `Brand "${brandName}" was deleted`,
        text2: 'Switched to All brands view.',
        visibilityTime: 4000,
      });
    }
    try {
      await db.softDeleteBrand(brandId);
      return true;
    } catch (e: any) {
      // Revert. Cleanup SF #4 — restore brandsList + brandStats. Restore
      // currentBrandId via `set` directly instead of `setCurrentBrandId`
      // because the latter triggers a full `loadFromSupabase` which we
      // don't want on a failed RPC (the local data is already correct).
      set({ brandsList: prevList, brandStats: prevStats });
      if (prevBrandId === brandId) {
        persistActiveBrandLocal(prevBrandId);
        set({ currentBrandId: prevBrandId });
      }
      notifyBackendError('Soft-delete brand', e);
      return false;
    }
  },

  restoreBrand: async (brandId) => {
    if (!brandId) return false;
    const prevList = get().brandsList;
    const prevStats = get().brandStats;
    // Optimistic — Q-ARCH-3 says we do NOT auto-swap currentBrandId.
    set({
      brandsList: prevList.map((b) => (b.id === brandId ? { ...b, deletedAt: null } : b)),
      brandStats: prevStats.map((b) => (b.id === brandId ? { ...b, deletedAt: null } : b)),
    });
    try {
      await db.restoreBrand(brandId);
      return true;
    } catch (e: any) {
      set({ brandsList: prevList, brandStats: prevStats });
      notifyBackendError('Restore brand', e);
      return false;
    }
  },

  previewBrandCascade: async (brandId) => {
    if (!brandId) return null;
    try {
      return await db.previewBrandCascade(brandId);
    } catch (e: any) {
      notifyBackendError('Preview brand cascade', e);
      return null;
    }
  },

  hardDeleteBrand: async (brandId) => {
    if (!brandId) return null;
    try {
      const result = await db.hardDeleteBrand(brandId);
      // After server confirms, remove from all brand slices.
      set({
        brandsList: get().brandsList.filter((b) => b.id !== brandId),
        brandStats: get().brandStats.filter((b) => b.id !== brandId),
      });
      const brandName = result.brandName || 'brand';
      if (get().currentBrandId === brandId) {
        get().setCurrentBrandId(null);
        Toast.show({
          type: 'info',
          text1: `Brand "${brandName}" was purged`,
          text2: 'Switched to All brands view.',
          visibilityTime: 4000,
        });
      } else {
        Toast.show({
          type: 'success',
          text1: `Purged "${brandName}"`,
          text2: 'Cascade complete — brand and all attached data erased.',
          visibilityTime: 4000,
        });
      }
      return result;
    } catch (e: any) {
      notifyBackendError('Hard-delete brand', e);
      return null;
    }
  },

  loadBrandStatsIncludingDeleted: async () => {
    try {
      const rows = await db.fetchBrandsWithStats({ includeSoftDeleted: true });
      set({ brandStats: rows });
    } catch (e: any) {
      console.warn('[Supabase] loadBrandStatsIncludingDeleted:', e?.message || e);
    }
  },

  loadBrandDeletionLog: async (brandId) => {
    try {
      const rows = await db.fetchBrandDeletionLog(brandId ? { brandId } : undefined);
      const key = brandId || '__all__';
      set({
        brandDeletionLog: {
          ...get().brandDeletionLog,
          [key]: rows,
        },
      });
    } catch (e: any) {
      console.warn('[Supabase] loadBrandDeletionLog:', e?.message || e);
    }
  },

  demoteProfileToUser: async (profileId) => {
    if (!profileId) return false;
    // Optimistic — flip the role pill across every cached members list
    // that contains this profile. Spec §7: members tab re-renders from
    // the cache so the row visually moves to the USER partition.
    const prevByBrand = get().brandAdminsByBrandId;
    const next: Record<string, User[]> = {};
    for (const [bid, list] of Object.entries(prevByBrand)) {
      next[bid] = list.map((u) => (u.id === profileId ? { ...u, role: 'user' as const, brandId: null } : u));
    }
    set({ brandAdminsByBrandId: next });
    try {
      await db.demoteProfileToUser(profileId);
      // Re-fetch any brand whose admins list contained this profile so
      // the row drops out of MembersTab (it's now role='user' AND
      // brand_id=null, so fetchBrandAdmins won't return it next time).
      const affectedBrands = Object.entries(prevByBrand)
        .filter(([, list]) => list.some((u) => u.id === profileId))
        .map(([bid]) => bid);
      for (const bid of affectedBrands) {
        get().loadBrandAdmins(bid).catch(() => { /* logged inside */ });
      }
      Toast.show({
        type: 'info',
        text1: 'Profile demoted',
        text2: 'Role changed to user; brand affiliation cleared.',
        visibilityTime: 4000,
      });
      return true;
    } catch (e: any) {
      set({ brandAdminsByBrandId: prevByBrand });
      notifyBackendError('Demote profile', e);
      return false;
    }
  },

  deleteProfile: async (profileId, opts) => {
    if (!profileId) return false;
    try {
      const { deleteUser } = await import('../lib/auth');
      const { error } = await deleteUser(profileId);
      if (error) {
        notifyBackendError('Delete profile', new Error(error));
        return false;
      }
      // Drop the row from every cached members list.
      const prevByBrand = get().brandAdminsByBrandId;
      const next: Record<string, User[]> = {};
      for (const [bid, list] of Object.entries(prevByBrand)) {
        next[bid] = list.filter((u) => u.id !== profileId);
      }
      set({ brandAdminsByBrandId: next });
      // Spec 029 — `silent: true` (used by the self-delete branch in
      // UsersSection, which fires its own success toast) suppresses
      // this info-toast. Default + non-silent calls preserve the
      // existing 'Profile deleted' info-toast UX.
      if (!opts?.silent) {
        Toast.show({
          type: 'info',
          text1: 'Profile deleted',
          text2: 'Both profile row and auth user have been removed.',
          visibilityTime: 4000,
        });
      }
      return true;
    } catch (e: any) {
      notifyBackendError('Delete profile', e);
      return false;
    }
  },

  loadFromSupabase: async (storeId?: string) => {
    const sid = storeId || get().currentStore?.id;
    if (!sid) return;

    // ── Spec 152 — never let an unauthenticated read blank the app ────────
    // RLS-denied table reads return `200 []`, NOT an error, and the `set()`
    // below is documented as "cloud is the source of truth — always replace,
    // even if empty". Together that means one anon-shaped load wipes every
    // slice and the user stares at `0 items` under a green "connected" dot
    // (the 2026-08-03 incident). So: probe first, and if the session is gone,
    // keep what we have and raise the banner instead of fetching.
    //
    // FAILS OPEN by construction. The probe lives behind a dynamic import
    // (the `logout()` idiom) because `lib/supabase` throws at import time
    // without EXPO_PUBLIC_* config; if the module can't be resolved or the
    // probe rejects, `sessionOk` stays true and this action behaves exactly as
    // it did before this spec. A probe that cannot answer must never be the
    // reason a load is skipped. (The outer try/catch exists ONLY for a failed
    // module resolution — `hasActiveSession` already swallows everything it
    // can throw internally and returns `true` itself.)
    //
    // It is also TIME-BOUNDED (code-reviewer Should-fix): `hasActiveSession`
    // can drive a token refresh, and every load — including each 400ms-debounced
    // realtime reload — now waits on it. A hung auth endpoint must degrade to
    // the documented fail-open outcome, not freeze the whole load pipeline
    // behind it.
    const owner = get().currentUser?.id ?? null;
    let sessionOk = true;
    try {
      const { hasActiveSession } = await import('../lib/auth');
      sessionOk = await withProbeTimeout(hasActiveSession());
    } catch {
      sessionOk = true;
    }
    if (!sessionOk) {
      // Spec 152 (security-auditor Medium) — the probe crossed two awaits, so
      // this result may describe a session that has ALREADY been torn down and
      // replaced. Arming the banner for a stale identity would put the red
      // "signed out" dot (and a button that force-ejects) over the NEXT user's
      // legitimate session, and would clear their in-flight load's progress
      // gates out from under them. If the identity moved, this result is not
      // ours to report.
      if ((get().currentUser?.id ?? null) !== owner) return;
      set({
        sessionLost: true,
        // Clear both progress gates — this load is over. Without this a store
        // switch that bails here would strand the spec-111 overlay forever
        // (that reset normally lives in the `finally` we never reach).
        storeLoading: false,
        switching: null,
      });
      return;
    }
    // Session is live — retire a banner raised by an earlier bail.
    if (get().sessionLost) set({ sessionLost: false });

    // Spec 176 R-4 (N1) — bump AFTER the probe, in the same synchronous step
    // as `storeLoading: true`, with `try` opened right after: the holder of
    // the current value is then always the latest writer of `storeLoading:
    // true` and always reaches `finally`. Bumping before the probe would let
    // an out-of-order probe (or an identity-moved bail, which never resets)
    // strand the overlay. Pinned by spec 176 D-T1.
    const loadGen = ++loadFromSupabaseGen;
    set({ storeLoading: true });
    try {
      // Always fetch stores from Supabase
      const cloudStores = await db.fetchStores().catch(() => []);
      if (cloudStores.length > 0) {
        set({ stores: cloudStores });
      }

      // "All Stores" view — fetch from every store and merge per-store
      // data. Brand-level data (catalog/recipes/preps/vendors) is the
      // SAME across all stores so we just take the first store's copy.
      if (sid === '__all__') {
        const allStores = get().stores;
        const allData = await Promise.all(
          allStores.map((s) => db.fetchAllForStore(s.id).catch(() => null))
        );
        // Spec 176 R-3 — the user left the "All Stores" view while this was in
        // flight: drop the result before any write (the `stores` write above
        // still lands; `finally` still runs, R-4). Synchronous, right before
        // the `set`. Defensive only — no production path sets
        // `currentStore.id = '__all__'` (N4).
        if (sid !== get().currentStore?.id) return;
        const firstWithBrand = allData.find((d) => d?.brand);
        set({
          brand: firstWithBrand?.brand || null,
          catalogIngredients: firstWithBrand?.catalogIngredients || [],
          recipes: firstWithBrand?.recipes || [],
          prepRecipes: firstWithBrand?.prepRecipes || [],
          vendors: firstWithBrand?.vendors || [],
          inventory: allData.flatMap((d) => d?.inventory || []),
          // Spec 184 N5 — a store that failed outright (null) or whose inventory
          // read failed makes the merged list unreliable.
          inventoryLoadStatus: allData.some((d) => !d || d.inventoryFailed) ? 'failed' : 'loaded',
          wasteLog: allData.flatMap((d) => d?.wasteLog || []),
          auditLog: allData.flatMap((d) => d?.auditLog || []),
          ...(allData[0]?.recipeCategories?.length ? { recipeCategories: allData[0].recipeCategories } : {}),
          ...(allData[0]?.ingredientCategories?.length ? { ingredientCategories: allData[0].ingredientCategories } : {}),
          ...(allData[0]?.ingredientConversions ? { ingredientConversions: allData[0].ingredientConversions } : {}),
          posRecipeAliases: allData.flatMap((d) => d?.posRecipeAliases || []),
          // Spec 060 — capacity is per-store; cross-store rollup is OOS.
          // Clear so a switch from a real store to "All Stores" doesn't
          // leave stale numbers visible in RecipesSection's badge.
          menuCapacity: {},
          // Spec 160 — last-counted is per-store by definition (a brand-wide
          // roll-up is a different product question), and `loadItemsLastCounted`
          // bails on `__all__`. Clear to NOT LOADED so the "All Stores" view
          // can never render the last single store's dates.
          lastCountedByItem: {},
          lastCountedStoreId: null,
          lastCountedLoaded: false,
        });
        return;
      }

      const data = await db.fetchAllForStore(sid);
      // Spec 176 R-3 — a load for a store the user has since left is DROPPED
      // here, before any slice write or tail (capacity, last-counted, silent
      // refresh, notifications): writing it would put the old
      // store's inventory / vendors / schedule next to the new store's reorder
      // list. The `stores` write above still lands; `finally` still runs
      // (R-4). Synchronous, with no `await` before `before` / the `set`, so
      // everything below runs only when `sid` is the current store.
      if (sid !== get().currentStore?.id) return;
      // Spec 175 — keep or clear the reorder slice. Checked HERE, after
      // `fetchAllForStore` resolves and with no `await` before the `set`
      // below (R1), not at the top of the action. The rule keys on the
      // CURRENT store, not on `sid`:
      //  • KEEP (the payload is owned by the current store): write no reorder
      //    key. This covers a same-store reload. (The stale-reload case spec
      //    175 fix round 1 / SF-1 also kept for is now unreachable: spec 176
      //    R-3 returns above whenever `sid` is not current. The rule stays as
      //    written, per spec 176 R-5.)
      //  • CLEAR (no payload, or one owned by any other store): today's spec
      //    021 / spec 151 nulls. Since spec 176 this block runs only for the
      //    current store, so a foreign-owned payload is removed by the current
      //    store's own reload.
      //  • SILENT REFRESH only when kept AND `sid` is the current store
      //    (`silentRefreshFrom`). `sid === currentId` always holds here since
      //    spec 176; the comparison is kept as defense (R-5).
      // R1 timing: `setCurrentStore` fires the section's foreground load for
      // the new store BEFORE this `set` runs. If that load lands first,
      // `reorderStoreId` already equals the current store and its fresh
      // payload is kept (plus one redundant silent refresh); if it lands
      // second, this clears as before and the foreground result then lands on
      // top. Accepted window on the keep side: `lastOrderContext` is NOT
      // cleared there, so the previous store's context stays visible until
      // the section's `currentStore.id`-keyed context load for the new store
      // lands (about one RPC round-trip). `loadLastOrderContext` drops a result
      // whose store is no longer current, so a late previous-store read cannot
      // extend that window.
      const before = get();
      const currentId = before.currentStore?.id;
      const keptReorder =
        before.reorderPayload && before.reorderStoreId === currentId
          ? before.reorderPayload
          : null;
      const silentRefreshFrom = keptReorder && sid === currentId ? keptReorder : null;
      // Cloud is the source of truth — always replace, even if empty
      set({
        brand: data.brand,
        catalogIngredients: data.catalogIngredients || [],
        inventory: data.inventory,
        // Spec 184 N5 — in the same `set` as `inventory`, so a load dropped by spec
        // 176 R-3 above writes neither. The outer `catch` doesn't write it either,
        // since prior state is kept there.
        inventoryLoadStatus: data.inventoryFailed ? 'failed' : 'loaded',
        recipes: data.recipes,
        prepRecipes: data.prepRecipes,
        vendors: data.vendors,
        wasteLog: data.wasteLog,
        auditLog: data.auditLog,
        // Rehydrate recent EOD submissions + order submissions so checkmarks
        // and "submitted" pills survive a refresh. Backfill storeName so
        // selectors that compare against currentStore.name still match.
        eodSubmissions: (data.eodSubmissions || []).map((s: any) => ({
          ...s, storeName: s.storeName || get().stores.find((st) => st.id === s.storeId)?.name || '',
        })),
        orderSubmissions: (data.orderSubmissions || []).map((o: any) => ({
          ...o, storeName: o.storeName || get().stores.find((st) => st.id === o.storeId)?.name || '',
        })),
        ...(data.recipeCategories.length > 0 ? { recipeCategories: data.recipeCategories } : {}),
        ...(data.ingredientCategories.length > 0 ? { ingredientCategories: data.ingredientCategories } : {}),
        ...(data.ingredientConversions ? { ingredientConversions: data.ingredientConversions } : {}),
        posRecipeAliases: data.posRecipeAliases || [],
        savedReports: (data as any).savedReports || [],
        // Replace — not merge — so switching from a store with scheduled
        // vendors to one with none doesn't leave the old store's days
        // visible. Baseline = 7 empty days, then spread whatever DB has.
        orderSchedule: {
          Monday: [], Tuesday: [], Wednesday: [], Thursday: [], Friday: [], Saturday: [], Sunday: [],
          ...(data.orderSchedule || {}),
        },
        // Spec 175 — reorder slice; see the keep-or-clear note above
        // `before`. Only the CLEAR case writes these keys, exactly as spec
        // 021 / spec 151 did on a store switch: the section's effect on
        // `currentStore.id` pulls fresh data for the new store instead of
        // briefly showing the previous store's vendor cards. A SAME-STORE
        // RELOAD (every 400ms-debounced realtime reload, incl. the self-echo of
        // an export's draft PO, and explicit post-mutation reloads) writes
        // none, so the list stays on screen; nothing else would re-fetch it —
        // the section's effect is keyed on store + date, neither of which moved.
        // A stale reload never reaches this spread (spec 176), so the CLEAR
        // case is always the current store's own reload.
        // Spec 151 — the `lastOrderContext` clear on a switch is load-bearing,
        // not cosmetic: the context is keyed by vendorId ONLY, so a vendor
        // shared across stores would otherwise render the PREVIOUS store's
        // order quantities against this store's lines. Back to `null` (NOT
        // LOADED) so nothing renders until the section's effect refetches.
        ...(keptReorder ? {} : {
          reorderPayload: null,
          reorderLoading: false,
          reorderError: null,
          reorderStoreId: null,
          lastOrderContext: null,
        }),
        // Spec 138 — the inline reorder edit buffer is NOT reset here. This
        // `set` runs on EVERY realtime reload (CmdNavigator handleSync →
        // loadFromSupabase on the 400ms debounce, incl. the purchase_orders
        // change Fill cart itself emits), so clearing it here would wipe a
        // vendor's in-progress edits mid-session and break AC-7 ("persist until
        // exported / sent to cart-filler"). Per design §3, the buffer is reset
        // in the ReorderSection effect on store switch / as-of-date change —
        // exactly mirroring the spec-135 `expandedKeys` posture.
        // Spec 060 — wipe per-recipe capacity on store switch so the
        // prior store's badges don't flash. The fire-and-forget
        // `loadMenuCapacity(sid)` below repopulates asynchronously;
        // RecipesSection's badge renders nothing in the gap.
        menuCapacity: {},
        // Spec 160 — wipe the last-counted map on store switch. Load-bearing
        // in the same way `lastOrderContext` above is: item ids differ across
        // stores, so a partially-overlapping map would render one store's
        // count dates against another store's rows. Cleared to NOT LOADED
        // (not "loaded and empty") so the Inventory cells fall back to the
        // neutral `—` placeholder in the gap rather than to "never counted".
        // The fire-and-forget `loadItemsLastCounted(sid)` below repopulates.
        lastCountedByItem: {},
        lastCountedStoreId: null,
        lastCountedLoaded: false,
      });
      // Spec 060 — fire-and-forget capacity load. NOT awaited so the
      // first paint never blocks on the RPC (typical ~40-50ms on seed,
      // but a slow link could blow past `storeLoading`'s window).
      // Errors route through `notifyBackendError` inside the action.
      get().loadMenuCapacity(sid);
      // Spec 160 — same posture for the Inventory last-counted map: exactly
      // one `items_last_counted` RPC per store view (AC-20), NOT awaited so
      // the Inventory table's time-to-first-row is unchanged (AC-21).
      get().loadItemsLastCounted(sid);
      // Spec 175 — same-store reload: silently refresh the kept reorder
      // payload for the date already on screen (passed through verbatim — N3).
      // NOT awaited (AC-4); never produces an unhandled rejection.
      if (silentRefreshFrom) {
        startSilentReorderRefresh(get, set, sid, silentRefreshFrom.asOfDate);
      }

      // Refresh bell-icon notifications from the DB so cron-generated reminders
      // show up immediately after login / store switch.
      const uid = get().currentUser?.id;
      if (uid) {
        db.fetchNotifications(uid, 50).then((rows) => {
          set({
            notifications: rows.map((r) => ({
              id: r.id,
              message: r.message,
              timestamp: r.createdAt,
              read: !!r.readAt,
            })),
          });
        }).catch((e: any) => console.warn('[Supabase] fetchNotifications:', e?.message || e));
      }
    } catch (e: any) {
      // No local fallback exists (src/data/seed.ts arrays are permanently
      // empty) — a failed load just keeps the prior in-memory state.
      console.warn('[Supabase] loadFromSupabase failed:', e?.message || e);
    } finally {
      // Spec 111 — single reset point for the switch overlay: it clears
      // exactly when storeLoading does, on BOTH success and error, so a
      // slow or failed switch load can never strand the overlay (no
      // standalone timer). Every load path (store switch, brand switch,
      // __all__ redirect) funnels through here.
      // Spec 176 R-4 — only the NEWEST load resets (`loadFromSupabaseGen`),
      // so a dropped older load can't clear the overlay mid-switch. The bump
      // sits right before this `try`, so every load that takes a number
      // reaches this reset — the newest one always clears the overlay. It
      // sits AFTER the session probe so that a bail or an out-of-order probe
      // never takes a number it won't reset. Accepted residual: an older load
      // settling while a newer one is still inside its probe can still clear
      // early (narrower than before).
      if (loadGen === loadFromSupabaseGen) set({ storeLoading: false, switching: null });
    }
  },

  // Inventory
  addItem: (item) => {
    const tempId = makeId('i', ++itemCounter);
    // Spec 102 — `item.vendors` (the editor's link set, shape
    // `{vendorId, costPerUnit, casePrice}`) is NOT an InventoryItem field;
    // strip it from the optimistic row and synthesize the InventoryItem-shaped
    // `vendors[]` + `vendorIds` mirror so the EOD vendor tabs reflect the new
    // links immediately (the real values land on the next fetch/realtime).
    const { vendors: linkSet, ...itemFields } = item;
    const optimisticLinks: ItemVendorLink[] = (linkSet && linkSet.length > 0)
      ? linkSet.map((l) => ({
          vendorId: l.vendorId,
          vendorName: get().vendors.find((v) => v.id === l.vendorId)?.name || '',
          costPerUnit: l.costPerUnit ?? 0,
          casePrice: l.casePrice ?? 0,
          isPrimary: l.vendorId === item.vendorId,
          // Spec 114 — carry the editor's typed order code optimistically
          // (default '' — mirrors mapItem's hydrated default; the real value
          // lands on the next fetch/realtime).
          orderCode: l.orderCode || '',
          // Spec 131 — carry the typed product page URL optimistically (default '').
          productPageUrl: l.productPageUrl || '',
        }))
      : (item.vendorId
          ? [{
              vendorId: item.vendorId,
              vendorName: item.vendorName || '',
              costPerUnit: item.costPerUnit ?? 0,
              casePrice: item.casePrice ?? 0,
              isPrimary: true,
              // Spec 114 — the scalar-fallback link has no per-vendor code.
              orderCode: '',
              // Spec 131 — nor a product page URL.
              productPageUrl: '',
            }]
          : []);
    const newItem: InventoryItem = {
      ...(itemFields as Omit<InventoryItem, 'id'>),
      id: tempId,
      vendors: optimisticLinks,
      vendorIds: optimisticLinks.map((l) => l.vendorId),
    };
    set((s) => ({ inventory: [...s.inventory, newItem] }));
    // Swap temp id for server-assigned UUID once insert resolves so an
    // immediate edit/delete after create hits the real row.
    db.createInventoryItem(item)
      .then((saved) => set((s) => ({
        inventory: s.inventory.map((i) => (i.id === tempId ? saved : i)),
      })))
      .catch((e: any) => {
        set((s) => ({ inventory: s.inventory.filter((i) => i.id !== tempId) }));
        notifyBackendError('Add item', e);
      });
    get().addAuditEvent({
      timestamp: new Date().toLocaleString(),
      userId: get().currentUser?.id || '',
      userName: get().currentUser?.name || '',
      userRole: get().currentUser?.role || 'user',
      storeId: item.storeId || get().currentStore.id,
      storeName: get().stores.find((s) => s.id === item.storeId)?.name || get().currentStore.name,
      action: 'Item added',
      detail: 'New item created',
      itemRef: item.name,
      value: `${item.currentStock} ${item.unit}`,
    });
  },

  updateItem: (id, updates) => {
    const prev = get().inventory.find((i) => i.id === id);
    // Spec 102 — `updates.vendors` is the editor's link set
    // (`{vendorId, costPerUnit, casePrice}`), NOT the InventoryItem-shaped
    // `vendors: ItemVendorLink[]`. Split it out so the optimistic spread
    // doesn't clobber `item.vendors` with the wrong shape; when present,
    // synthesize the InventoryItem-shaped mirror (so the EOD vendor tabs +
    // editor reflect the reconciled link set immediately) and derive
    // `vendorIds`. `is_primary` mirrors the scalar `vendorId` (SD-1). When
    // `updates.vendors` is omitted the existing links ride along unchanged.
    const { vendors: linkSet, ...itemUpdates } = updates;
    const optimisticPatch: Partial<InventoryItem> = { ...itemUpdates };
    if (linkSet !== undefined) {
      const primaryId = updates.vendorId !== undefined ? updates.vendorId : prev?.vendorId;
      const links: ItemVendorLink[] = linkSet.map((l) => ({
        vendorId: l.vendorId,
        vendorName: get().vendors.find((v) => v.id === l.vendorId)?.name || '',
        costPerUnit: l.costPerUnit ?? 0,
        casePrice: l.casePrice ?? 0,
        isPrimary: l.vendorId === primaryId,
        // Spec 114 — carry the editor's typed order code optimistically
        // (default '' — mirrors mapItem; real value lands on next fetch).
        orderCode: l.orderCode || '',
        // Spec 131 — carry the typed product page URL optimistically (default '').
        productPageUrl: l.productPageUrl || '',
      }));
      optimisticPatch.vendors = links;
      optimisticPatch.vendorIds = links.map((l) => l.vendorId);
    }
    set((s) => ({
      inventory: s.inventory.map((item) =>
        item.id === id ? { ...item, ...optimisticPatch } : item
      ),
    }));
    db.updateInventoryItem(id, updates).catch((e: any) => {
      if (prev) {
        set((s) => ({ inventory: s.inventory.map((i) => (i.id === id ? prev : i)) }));
      }
      notifyBackendError('Update item', e);
    });
    get().addAuditEvent({
      timestamp: new Date().toLocaleString(),
      userId: get().currentUser?.id || '',
      userName: get().currentUser?.name || '',
      userRole: get().currentUser?.role || 'user',
      storeId: get().currentStore.id,
      storeName: get().currentStore.name,
      action: 'Item edit',
      detail: 'Item updated',
      itemRef: get().inventory.find((i) => i.id === id)?.name || id,
      value: JSON.stringify(updates),
    });
  },

  // Spec 119 — brand-wide vendor propagation. See the interface doc above.
  // No optimistic write: the fan-out reconciles item_vendors on OTHER stores'
  // inventory that this client's slice doesn't hold, so there's nothing local
  // to optimistically patch (and nothing to revert on the fan-out targets).
  // Fire the RPC; on success reload the current store so the acting client's
  // view converges to server truth; on failure surface via notifyBackendError.
  applyVendorsToAllStores: async (catalogId, vendors, primaryVendorId) => {
    if (!catalogId) return null;
    try {
      const result = await db.applyItemVendorsToBrand(catalogId, vendors, primaryVendorId);
      // Refresh the current store's inventory so the local view reflects any
      // change to THIS store's item (the other stores converge via realtime on
      // their own store-{id} channels). Non-fatal if the reload itself hiccups —
      // the write already committed server-side.
      const storeId = get().currentStore?.id;
      if (storeId) await get().loadFromSupabase(storeId);
      // No audit-log entry: `AuditAction` is a fixed union and a brand-wide
      // vendor propagation has no dedicated verb; mirrors updateCatalogIngredient
      // (brand-level, no audit). The RPC's returned summary is the user-facing
      // record, surfaced by the editor's toast.
      return result;
    } catch (e: any) {
      notifyBackendError('Apply vendors to all stores', e);
      return null;
    }
  },

  // Spec 201 (§8) — the reorder primary-vendor switch. See the interface doc.
  switchItemPrimaryVendor: async ({ itemId, fromVendorId, toVendorId, asOfDate, confirm }) => {
    const storeId = get().currentStore?.id;
    if (!storeId || storeId === '__all__') {
      notifyBackendError('Switch primary vendor', new Error('No active store'));
      return 'failed';
    }
    // 1. 3c pre-check — refuse BEFORE the confirm when the item is already on
    //    the current primary's order for this date (AC-26). Fail closed.
    try {
      const onOrder = await db.isItemOnOpenOrder({
        storeId,
        itemId,
        vendorId: fromVendorId,
        referenceDate: asOfDate,
      });
      if (onOrder) return 'refused';
    } catch (e: any) {
      notifyBackendError('Switch primary vendor', e);
      return 'failed';
    }
    // 2. Confirm — cancel writes nothing (AC-25.4).
    if (!(await confirm())) return 'cancelled';
    // 3. Optimistic patch of the local inventory row (vendorId + the SD-1
    //    is_primary mirror). `reorderPayload` is NOT patched — the reload below
    //    is authoritative (the item moves between cards, KPIs change).
    const prev = get().inventory.find((i) => i.id === itemId);
    if (prev) {
      const patched: InventoryItem = {
        ...prev,
        vendorId: toVendorId,
        ...(prev.vendors
          ? { vendors: prev.vendors.map((l) => ({ ...l, isPrimary: l.vendorId === toVendorId })) }
          : {}),
      };
      set((s) => ({ inventory: s.inventory.map((i) => (i.id === itemId ? patched : i)) }));
    }
    const revert = () => {
      if (!prev) return;
      set((s) => ({ inventory: s.inventory.map((i) => (i.id === itemId ? prev : i)) }));
    };
    // 4. The atomic server write (spec 124 demote-first inside the RPC).
    try {
      await db.setItemPrimaryVendor(itemId, toVendorId, asOfDate);
    } catch (e: any) {
      revert();
      const message = String(e?.message ?? e ?? '');
      // Server 3c backstop (TOCTOU — e.g. FILL CART pressed in another tab):
      // same outcome as the pre-check, no error toast.
      if (message.includes(PRIMARY_SWITCH_OPEN_ORDER_REFUSAL)) return 'refused';
      notifyBackendError('Switch primary vendor', e);
      return 'failed';
    }
    // 5. Reload the reorder list for the date on screen (AC-25.3), then audit.
    await get().loadReorderSuggestions(asOfDate);
    const vendorName = (id: string) => get().vendors.find((v) => v.id === id)?.name || id;
    get().addAuditEvent({
      timestamp: new Date().toLocaleString(),
      userId: get().currentUser?.id || '',
      userName: get().currentUser?.name || '',
      userRole: get().currentUser?.role || 'user',
      storeId: get().currentStore.id,
      storeName: get().currentStore.name,
      action: 'Item edit',
      detail: 'Primary vendor switched',
      itemRef: get().inventory.find((i) => i.id === itemId)?.name || itemId,
      value: `${vendorName(fromVendorId)} → ${vendorName(toVendorId)}`,
    });
    return 'switched';
  },

  // Spec 122 — brand-wide scalar propagation (par/cost/case_price). See the
  // interface doc above. Unlike the vendor fan-out, the catalog view holds
  // every store's inventory_items row in the `inventory` slice, so the fan-out
  // targets are local: optimistically patch all rows for this catalog with the
  // supplied (non-null) scalars, fire the RPC, and revert every patched row to
  // its snapshot on failure. `current_stock` and count-like fields are never
  // touched here — they are not parameters and never patched (AC-5/AC-6).
  applyScalarsToAllStores: async (catalogId, scalars, storeIds) => {
    if (!catalogId) return null;
    // Store-scope picker: when `storeIds` is given, only those stores' rows
    // are targets (local patch AND the RPC); omitted → every store's row.
    const inScope = (i: InventoryItem) =>
      i.catalogId === catalogId && (!storeIds || storeIds.includes(i.storeId));
    const callRpc = () =>
      storeIds
        ? db.applyItemScalarsToBrand(catalogId, scalars, storeIds)
        : db.applyItemScalarsToBrand(catalogId, scalars);
    // Snapshot the pre-patch rows in scope so a failed RPC can revert
    // exactly what it changed (keyed by row id — stable across the set()).
    const prevById = new Map(
      get().inventory.filter(inScope).map((r) => [r.id, r]),
    );
    if (prevById.size === 0) {
      // Nothing local to patch — still fire the RPC (server may have rows this
      // client hasn't loaded) and surface the summary.
      try {
        return await callRpc();
      } catch (e: any) {
        notifyBackendError('Apply to all stores', e);
        return null;
      }
    }
    // Optimistic patch — only the supplied (non-null) scalars, only rows for
    // this catalog. current_stock and every other field are left untouched.
    set((s) => ({
      inventory: s.inventory.map((i) =>
        inScope(i)
          ? {
              ...i,
              ...(scalars.parLevel != null ? { parLevel: scalars.parLevel } : {}),
              ...(scalars.costPerUnit != null ? { costPerUnit: scalars.costPerUnit } : {}),
              ...(scalars.casePrice != null ? { casePrice: scalars.casePrice } : {}),
            }
          : i,
      ),
    }));
    try {
      return await callRpc();
    } catch (e: any) {
      // Revert every patched row to its pre-patch snapshot.
      set((s) => ({
        inventory: s.inventory.map((i) => prevById.get(i.id) ?? i),
      }));
      notifyBackendError('Apply to all stores', e);
      return null;
    }
  },

  deleteItem: (id) => {
    const item = get().inventory.find((i) => i.id === id);
    set((s) => ({
      inventory: s.inventory.filter((i) => i.id !== id),
    }));
    db.deleteInventoryItem(id).catch((e: any) => {
      if (item) {
        set((s) => ({ inventory: [...s.inventory, item] }));
      }
      notifyBackendError('Delete item', e);
    });
    get().addAuditEvent({
      timestamp: new Date().toLocaleString(),
      userId: get().currentUser?.id || '',
      userName: get().currentUser?.name || '',
      userRole: get().currentUser?.role || 'user',
      storeId: get().currentStore.id,
      storeName: get().currentStore.name,
      action: 'Item deleted',
      detail: 'Item removed from store',
      itemRef: item?.name || id,
      value: '',
    });
  },

  adjustStock: (id, newStock, by) => {
    const prev = get().inventory.find((i) => i.id === id);
    set((s) => ({
      inventory: s.inventory.map((item) =>
        item.id === id
          ? { ...item, currentStock: newStock, lastUpdatedBy: by, lastUpdatedAt: new Date().toLocaleTimeString() }
          : item
      ),
    }));
    db.adjustItemStock(id, newStock, get().currentUser?.id || '').catch((e: any) => {
      if (prev) {
        set((s) => ({ inventory: s.inventory.map((i) => (i.id === id ? prev : i)) }));
      }
      notifyBackendError('Adjust stock', e);
    });
  },

  // Spec 010: optimistic catalog-ingredient update for brand-shared
  // fields (defaultShelfLifeDays today). Mirrors updateIngredientConversion
  // (useStore.ts:553) — snapshot prev slice, mutate local, on error revert
  // and surface via notifyBackendError. No audit-log entry: catalog
  // metadata changes are infrequent and the diff isn't operator-facing.
  updateCatalogIngredient: (catalogId, patch) => {
    if (!catalogId) return;
    const prev: CatalogIngredient[] = get().catalogIngredients;
    set((s) => ({
      catalogIngredients: s.catalogIngredients.map((c) =>
        c.id === catalogId ? { ...c, ...patch } : c,
      ),
    }));
    db.updateCatalogIngredient(catalogId, patch).catch((e: any) => {
      set({ catalogIngredients: prev });
      notifyBackendError('Update catalog ingredient', e);
    });
  },

  // Spec 127 — the new object path is server-generated inside
  // db.uploadIngredientImage (fresh uuid per upload), so there is nothing to
  // set optimistically before the call resolves; the caller shows an
  // in-flight state and the store patches the real path on success. Failure
  // toasts via notifyBackendError and leaves the prior imagePath untouched.
  uploadIngredientImage: async (catalogId, brandId, blob) => {
    if (!catalogId || !brandId) return null;
    try {
      const newPath = await db.uploadIngredientImage(catalogId, brandId, blob);
      set((s) => ({
        catalogIngredients: s.catalogIngredients.map((c) =>
          c.id === catalogId ? { ...c, imagePath: newPath } : c,
        ),
        inventory: s.inventory.map((i) =>
          i.catalogId === catalogId ? { ...i, imagePath: newPath } : i,
        ),
      }));
      return newPath;
    } catch (e: any) {
      notifyBackendError('Upload ingredient photo', e);
      return null;
    }
  },

  // Spec 127 — optimistic-then-revert: null the imagePath locally, then clear
  // it server-side (column-clear + best-effort object delete inside db.ts).
  // Revert + toast on failure.
  removeIngredientImage: async (catalogId) => {
    if (!catalogId) return false;
    const prevCatalog = get().catalogIngredients;
    const prevInventory = get().inventory;
    set((s) => ({
      catalogIngredients: s.catalogIngredients.map((c) =>
        c.id === catalogId ? { ...c, imagePath: null } : c,
      ),
      inventory: s.inventory.map((i) =>
        i.catalogId === catalogId ? { ...i, imagePath: null } : i,
      ),
    }));
    try {
      await db.removeIngredientImage(catalogId);
      return true;
    } catch (e: any) {
      set({ catalogIngredients: prevCatalog, inventory: prevInventory });
      notifyBackendError('Remove ingredient photo', e);
      return false;
    }
  },

  getItemStatus: (item) => {
    if (item.currentStock <= 0) return 'out';
    if (item.currentStock < item.parLevel) return 'low';
    return 'ok';
  },

  // Recipe Categories — Spec 040 P3: slice shape is now
  // `{ name; i18nNames }[]`. Equality / lookup still happens against
  // the English canonical `name` because the join column on `recipes`
  // / `inventory_items` stores English literals.
  addRecipeCategory: (name, i18nNames) => {
    const entry: RecipeCategory = { name, i18nNames: i18nNames ?? {} };
    set((s) => ({ recipeCategories: [...s.recipeCategories, entry] }));
    db.addRecipeCategory(name, i18nNames).catch((e: any) => {
      set((s) => ({
        recipeCategories: s.recipeCategories.filter((c) => c.name !== name),
      }));
      notifyBackendError('Add recipe category', e);
    });
  },

  updateRecipeCategory: (oldName, newName, i18nNames) => {
    const prevCats = get().recipeCategories;
    const prevRecipes = get().recipes;
    set((s) => ({
      recipeCategories: s.recipeCategories.map((c) =>
        c.name === oldName
          ? { name: newName, i18nNames: i18nNames ?? c.i18nNames }
          : c,
      ),
      recipes: s.recipes.map((r) =>
        r.category === oldName ? { ...r, category: newName } : r,
      ),
    }));
    db.updateRecipeCategory(oldName, newName, i18nNames).catch((e: any) => {
      set({ recipeCategories: prevCats, recipes: prevRecipes });
      notifyBackendError('Rename recipe category', e);
    });
  },

  deleteRecipeCategory: (name) => {
    const prevCats = get().recipeCategories;
    set((s) => ({
      recipeCategories: s.recipeCategories.filter((c) => c.name !== name),
    }));
    db.deleteRecipeCategory(name).catch((e: any) => {
      set({ recipeCategories: prevCats });
      notifyBackendError('Delete recipe category', e);
    });
  },

  setRecipeCategoryI18nNames: (name, i18nNames) => {
    const prev = get().recipeCategories;
    set((s) => ({
      recipeCategories: s.recipeCategories.map((c) =>
        c.name === name ? { ...c, i18nNames } : c,
      ),
    }));
    db.updateRecipeCategoryI18n(name, i18nNames).catch((e: any) => {
      set({ recipeCategories: prev });
      notifyBackendError('Save translation', e);
    });
  },

  // Ingredient Categories
  addIngredientCategory: (name, i18nNames) => {
    const entry: IngredientCategory = { name, i18nNames: i18nNames ?? {} };
    set((s) => ({
      ingredientCategories: [...s.ingredientCategories, entry],
    }));
    db.addIngredientCategory(name, i18nNames).catch((e: any) => {
      set((s) => ({
        ingredientCategories: s.ingredientCategories.filter((c) => c.name !== name),
      }));
      notifyBackendError('Add ingredient category', e);
    });
  },

  updateIngredientCategory: (oldName, newName, i18nNames) => {
    const prevCats = get().ingredientCategories;
    const prevInv = get().inventory;
    set((s) => ({
      ingredientCategories: s.ingredientCategories.map((c) =>
        c.name === oldName
          ? { name: newName, i18nNames: i18nNames ?? c.i18nNames }
          : c,
      ),
      inventory: s.inventory.map((i) =>
        i.category === oldName ? { ...i, category: newName } : i,
      ),
    }));
    db.updateIngredientCategory(oldName, newName, i18nNames).catch((e: any) => {
      set({ ingredientCategories: prevCats, inventory: prevInv });
      notifyBackendError('Rename ingredient category', e);
    });
  },

  deleteIngredientCategory: (name) => {
    const prevCats = get().ingredientCategories;
    set((s) => ({
      ingredientCategories: s.ingredientCategories.filter((c) => c.name !== name),
    }));
    db.deleteIngredientCategory(name).catch((e: any) => {
      set({ ingredientCategories: prevCats });
      notifyBackendError('Delete ingredient category', e);
    });
  },

  setIngredientCategoryI18nNames: (name, i18nNames) => {
    const prev = get().ingredientCategories;
    set((s) => ({
      ingredientCategories: s.ingredientCategories.map((c) =>
        c.name === name ? { ...c, i18nNames } : c,
      ),
    }));
    db.updateIngredientCategoryI18n(name, i18nNames).catch((e: any) => {
      set({ ingredientCategories: prev });
      notifyBackendError('Save translation', e);
    });
  },

  // Spec 040 P3 — catalog ingredient / recipe / prep recipe i18nNames
  // patches. Fired by the form auto-fill path when DeepL suggestions
  // resolve after the row already exists. Optimistic-then-revert.
  setCatalogI18nNames: (catalogId, i18nNames) => {
    if (!catalogId) return;
    const prevCatalog = get().catalogIngredients;
    const prevInventory = get().inventory;
    set((s) => ({
      catalogIngredients: s.catalogIngredients.map((c) =>
        c.id === catalogId ? { ...c, i18nNames } : c,
      ),
      // Inventory rows hydrate `i18nNames` from the joined catalog row —
      // patch local matches so list/detail views render the new
      // translations immediately without waiting for the next reload.
      inventory: s.inventory.map((i) =>
        i.catalogId === catalogId ? { ...i, i18nNames } : i,
      ),
    }));
    db.updateCatalogIngredientI18n(catalogId, i18nNames).catch((e: any) => {
      set({ catalogIngredients: prevCatalog, inventory: prevInventory });
      notifyBackendError('Save translation', e);
    });
  },

  setRecipeI18nNames: (recipeId, i18nNames) => {
    if (!recipeId) return;
    const prev = get().recipes;
    set((s) => ({
      recipes: s.recipes.map((r) =>
        r.id === recipeId ? { ...r, i18nNames } : r,
      ),
    }));
    db.updateRecipeI18n(recipeId, i18nNames).catch((e: any) => {
      set({ recipes: prev });
      notifyBackendError('Save translation', e);
    });
  },

  setPrepRecipeI18nNames: (prepId, i18nNames) => {
    if (!prepId) return;
    const prev = get().prepRecipes;
    set((s) => ({
      prepRecipes: s.prepRecipes.map((r) =>
        r.id === prepId ? { ...r, i18nNames } : r,
      ),
    }));
    db.updatePrepRecipeI18n(prepId, i18nNames).catch((e: any) => {
      set({ prepRecipes: prev });
      notifyBackendError('Save translation', e);
    });
  },

  // Ingredient Conversions — write UI on CatalogConversionsTab (Spec 004).
  // Optimistic-then-revert. The slice itself is hydrated by
  // loadFromSupabase via fetchIngredientConversions; these actions add
  // the missing per-row CRUD path.
  addIngredientConversion: (conv) => {
    const tempId = `_tmp_${Date.now()}_${Math.random().toString(36).slice(2, 8)}`;
    const optimistic: IngredientConversion = { ...conv, id: tempId };
    set((s) => ({ ingredientConversions: [...s.ingredientConversions, optimistic] }));
    db.createIngredientConversion(conv)
      .then((saved) => set((s) => ({
        ingredientConversions: s.ingredientConversions.map(
          (c) => (c.id === tempId ? saved : c),
        ),
      })))
      .catch((e: any) => {
        set((s) => ({
          ingredientConversions: s.ingredientConversions.filter(
            (c) => c.id !== tempId,
          ),
        }));
        notifyBackendError('Add conversion', e);
      });
  },

  updateIngredientConversion: (id, patch) => {
    const prev = get().ingredientConversions;
    set((s) => ({
      ingredientConversions: s.ingredientConversions.map(
        (c) => (c.id === id ? { ...c, ...patch } : c),
      ),
    }));
    db.updateIngredientConversion(id, patch)
      .then((saved) => set((s) => ({
        ingredientConversions: s.ingredientConversions.map(
          (c) => (c.id === id ? saved : c),
        ),
      })))
      .catch((e: any) => {
        set({ ingredientConversions: prev });
        notifyBackendError('Update conversion', e);
      });
  },

  deleteIngredientConversion: (id) => {
    const prev = get().ingredientConversions;
    set((s) => ({
      ingredientConversions: s.ingredientConversions.filter(
        (c) => c.id !== id,
      ),
    }));
    db.deleteIngredientConversion(id).catch((e: any) => {
      set({ ingredientConversions: prev });
      notifyBackendError('Delete conversion', e);
    });
  },

  // Recipes — brand-level after the catalog refactor. brandId resolved
  // from the store's current brand if not explicitly set on the input.
  addRecipe: (recipe) => {
    const brandId = recipe.brandId || get().brand?.id || get().currentStore.brandId || '';
    const recipeWithBrand = { ...recipe, brandId, storeId: brandId };
    const tempId = makeId('r', ++recipeCounter);
    set((s) => ({ recipes: [...s.recipes, { ...recipeWithBrand, id: tempId }] }));
    db.createRecipe(recipeWithBrand)
      .then((saved) => set((s) => ({
        recipes: s.recipes.map((r) => (r.id === tempId ? saved : r)),
      })))
      .catch((e: any) => {
        // Revert: drop the temp row so the UI matches the DB.
        set((s) => ({ recipes: s.recipes.filter((r) => r.id !== tempId) }));
        notifyBackendError('Save recipe', e);
      });
    get().addAuditEvent({
      timestamp: new Date().toLocaleString(),
      userId: get().currentUser?.id || '',
      userName: get().currentUser?.name || '',
      userRole: get().currentUser?.role || 'user',
      storeId: get().currentStore.id,
      storeName: get().currentStore.name,
      action: 'Recipe saved',
      detail: 'New recipe added',
      itemRef: recipe.menuItem,
      value: `${recipe.ingredients.length} ingredients`,
    });
  },

  updateRecipe: (id, updates) => {
    const prev = get().recipes.find((r) => r.id === id);
    set((s) => ({
      recipes: s.recipes.map((r) => (r.id === id ? { ...r, ...updates } : r)),
    }));
    db.updateRecipe(id, updates).catch((e: any) => {
      if (prev) {
        set((s) => ({ recipes: s.recipes.map((r) => (r.id === id ? prev : r)) }));
      }
      notifyBackendError('Update recipe', e);
    });
    get().addAuditEvent({
      timestamp: new Date().toLocaleString(),
      userId: get().currentUser?.id || '',
      userName: get().currentUser?.name || '',
      userRole: get().currentUser?.role || 'user',
      storeId: get().currentStore.id,
      storeName: get().currentStore.name,
      action: 'Recipe saved',
      detail: 'Recipe updated',
      itemRef: get().recipes.find((r) => r.id === id)?.menuItem || id,
      value: '',
    });
  },

  deleteRecipe: (id) => {
    const recipe = get().recipes.find((r) => r.id === id);
    set((s) => ({ recipes: s.recipes.filter((r) => r.id !== id) }));
    db.deleteRecipe(id).catch((e: any) => {
      if (recipe) {
        set((s) => ({ recipes: [...s.recipes, recipe] }));
      }
      notifyBackendError('Delete recipe', e);
    });
    get().addAuditEvent({
      timestamp: new Date().toLocaleString(),
      userId: get().currentUser?.id || '',
      userName: get().currentUser?.name || '',
      userRole: get().currentUser?.role || 'user',
      storeId: get().currentStore.id,
      storeName: get().currentStore.name,
      action: 'Recipe deleted',
      detail: 'Recipe removed',
      itemRef: recipe?.menuItem || id,
      value: '',
    });
  },

  // Prep Recipes — brand-level after the catalog refactor.
  addPrepRecipe: (recipe) => {
    const brandId = recipe.brandId || get().brand?.id || get().currentStore.brandId || '';
    const recipeWithBrand = { ...recipe, brandId, storeId: brandId };
    const tempId = makeId('pr', ++prepRecipeCounter);
    set((s) => ({ prepRecipes: [...s.prepRecipes, { ...recipeWithBrand, id: tempId }] }));
    db.createPrepRecipe(recipeWithBrand)
      .then((newId) => set((s) => ({
        prepRecipes: s.prepRecipes.map((r) => (r.id === tempId ? { ...r, id: newId } : r)),
      })))
      .catch((e: any) => {
        set((s) => ({ prepRecipes: s.prepRecipes.filter((r) => r.id !== tempId) }));
        notifyBackendError('Save prep recipe', e);
      });
    get().addAuditEvent({
      timestamp: new Date().toLocaleString(),
      userId: get().currentUser?.id || '',
      userName: get().currentUser?.name || '',
      userRole: get().currentUser?.role || 'user',
      storeId: get().currentStore.id,
      storeName: get().currentStore.name,
      action: 'Prep recipe saved',
      detail: 'New prep recipe added',
      itemRef: recipe.name,
      value: `${recipe.ingredients.length} ingredients, yields ${recipe.yieldQuantity} ${recipe.yieldUnit}`,
    });
  },

  updatePrepRecipe: (id, updates) => {
    // Capture brandId AND prev-state BEFORE mutating (prevents race in multi-store
    // loops, and gives us something to revert to on backend failure).
    const prev = get().prepRecipes.find((r) => r.id === id);
    const brandId = updates.brandId || prev?.brandId || get().brand?.id || get().currentStore.brandId || '';
    set((s) => ({
      prepRecipes: s.prepRecipes.map((r) => (r.id === id ? { ...r, ...updates } : r)),
    }));
    // Use versioned update to preserve historical records. On error, revert
    // local state and surface the toast so the admin sees the failure.
    db.updatePrepRecipeVersioned(id, { ...updates, brandId, storeId: brandId })
      .then((newId) => {
        // Replace old ID with new versioned ID in local state
        set((s) => ({ prepRecipes: s.prepRecipes.map((r) => r.id === id ? { ...r, id: newId } : r) }));
      })
      .catch((e: any) => {
        if (prev) {
          set((s) => ({ prepRecipes: s.prepRecipes.map((r) => (r.id === id ? prev : r)) }));
        }
        notifyBackendError('Update prep recipe', e);
      });
    get().addAuditEvent({
      timestamp: new Date().toLocaleString(),
      userId: get().currentUser?.id || '',
      userName: get().currentUser?.name || '',
      userRole: get().currentUser?.role || 'user',
      storeId: get().currentStore.id,
      storeName: get().currentStore.name,
      action: 'Prep recipe saved',
      detail: 'Prep recipe updated',
      itemRef: get().prepRecipes.find((r) => r.id === id)?.name || id,
      value: '',
    });
  },

  deletePrepRecipe: (id) => {
    const recipe = get().prepRecipes.find((r) => r.id === id);
    set((s) => ({
      prepRecipes: s.prepRecipes.filter((r) => r.id !== id),
    }));
    db.deletePrepRecipe(id).catch((e: any) => {
      if (recipe) {
        set((s) => ({ prepRecipes: [...s.prepRecipes, recipe] }));
      }
      notifyBackendError('Delete prep recipe', e);
    });
    get().addAuditEvent({
      timestamp: new Date().toLocaleString(),
      userId: get().currentUser?.id || '',
      userName: get().currentUser?.name || '',
      userRole: get().currentUser?.role || 'user',
      storeId: get().currentStore.id,
      storeName: get().currentStore.name,
      action: 'Prep recipe deleted',
      detail: 'Prep recipe removed',
      itemRef: recipe?.name || id,
      value: '',
    });
  },

  // Waste
  logWaste: (entry) => {
    const id = makeId('w', ++wasteCounter);
    set((s) => ({ wasteLog: [{ ...entry, id }, ...s.wasteLog] }));
    db.logWasteEntry(entry).catch((e: any) => {
      set((s) => ({ wasteLog: s.wasteLog.filter((w) => w.id !== id) }));
      notifyBackendError('Log waste', e);
    });
    const item = get().inventory.find((i) => i.id === entry.itemId);
    if (item) {
      get().adjustStock(
        entry.itemId,
        Math.max(0, item.currentStock - entry.quantity),
        entry.loggedBy
      );
    }
    get().addAuditEvent({
      timestamp: new Date().toLocaleString(),
      userId: get().currentUser?.id || '',
      userName: get().currentUser?.name || '',
      userRole: get().currentUser?.role || 'user',
      storeId: get().currentStore.id,
      storeName: get().currentStore.name,
      action: 'Waste log',
      detail: `${entry.reason} logged`,
      itemRef: entry.itemName,
      value: `${entry.quantity} ${entry.unit}`,
    });
  },

  // EOD
  submitEOD: (submission, opts) => {
    // Spec 020: per-vendor partitioning. Merge lookup is now scoped on
    // (storeId, date, vendorId) to mirror the new DB UNIQUE (store_id, date,
    // vendor_id). Two same-day submissions for DIFFERENT vendors create two
    // separate rows; an EDIT on the SAME vendor still merges into the same
    // row.
    const subVendorId = submission.vendorId;
    const subVendorName = submission.vendorName;
    const sameKey = (s: EODSubmission) =>
      s.storeId === submission.storeId &&
      s.date === submission.date &&
      s.vendorId === subVendorId;
    const existing = get().eodSubmissions.find(sameKey);
    // Spec 189 §8 / AC-23 — the server applies a set of shipped rows plus a
    // removal list, so the slice does the same: drop the removed items, then
    // update matching items and add new ones. It then matches what a reload
    // returns, without one.
    const removed = new Set(opts?.removedItemIds ?? []);

    if (existing) {
      const mergedEntries = existing.entries.filter((e) => !removed.has(e.itemId));
      submission.entries.forEach((newEntry) => {
        const idx = mergedEntries.findIndex((e) => e.itemId === newEntry.itemId);
        if (idx >= 0) mergedEntries[idx] = newEntry;
        else mergedEntries.push(newEntry);
      });
      set((s) => ({
        eodSubmissions: s.eodSubmissions.map((sub) =>
          sub.id === existing.id
            ? { ...sub, entries: mergedEntries, itemCount: mergedEntries.length, timestamp: submission.timestamp, status: submission.status }
            : sub
        ),
      }));
    } else {
      // New submission
      const id = makeId('eod', Date.now());
      set((s) => ({ eodSubmissions: [{ ...submission, id }, ...s.eodSubmissions] }));
    }

    // Spec 189 §8 — the on-hand fields this call overwrites, per item, so the
    // undo can put them back. First write wins (a payload never repeats an
    // item, but the first value is the pre-call one either way).
    type OnHandSnapshot = Pick<InventoryItem, 'currentStock' | 'eodRemaining' | 'lastUpdatedBy' | 'lastUpdatedAt'>;
    const priorOnHand = new Map<string, OnHandSnapshot>();

    submission.entries.forEach((entry) => {
      // Spec 020 Q6 + Spec 102 §5c: on-hand writes are gated on the item being
      // legitimately countable under the submitting vendor. A vendor's EOD
      // mutates the SHARED on-hand of items it can order — which, post-102, is
      // junction membership (the item has an `item_vendors` link for this
      // vendor), NOT scalar `vendorId` equality.
      //
      // Spec 189: there are now TWO copies of the on-hand predicate, this
      // optimistic mirror and the server writer `eod_write_submission`, which
      // both `admin_submit_eod` and `staff_submit_eod` call. This one MUST
      // agree with it, or the optimistic UI disagrees with what a reload
      // returns — a shared item counted under its non-primary vendor would
      // optimistically skip the on-hand mirror while the server persisted it.
      // This mirror is local only: the persisted on-hand is written by the
      // server in the same transaction as the entries (the old
      // `db.adjustItemStock` call here was removed, design §8).
      //
      // Items counted via the unscheduled-item escape hatch (NO link to the
      // submitting vendor, including null-vendor items) still produce
      // eod_entries (via db.submitEODCount → admin_submit_eod) and an audit
      // row (below), but their current_stock is NOT touched here — the server
      // skips the persisted write for the same reason (preserves the spec 020
      // Q6 escape-hatch invariant + the code-reviewer round-2 C2 catch). Read
      // membership off `vendorIds` (back-compat: fall back to the scalar for
      // legacy in-memory rows that predate the embed; treat undefined as the
      // scalar's singleton set).
      const item = get().inventory.find((i) => i.id === entry.itemId);
      const itemVendorIds = item?.vendorIds ?? (item?.vendorId ? [item.vendorId] : []);
      const itemMatchesSubmittedVendor = !!subVendorId && itemVendorIds.includes(subVendorId);
      // Spec 172 (AC-23): a NO NEED entry carries no quantity, so it never
      // mirrors or persists an on-hand. Both on-hand writers skip it: this
      // mirror and the server writer (`not no_need and actual_remaining is
      // not null`, spec 189 §6), which uses the same predicate as
      // isNumericEodEntry.
      const numeric = isNumericEodEntry(entry);

      if (numeric && itemMatchesSubmittedVendor) {
        const total = entry.actualRemaining;
        if (item && !priorOnHand.has(item.id)) {
          priorOnHand.set(item.id, {
            currentStock: item.currentStock,
            eodRemaining: item.eodRemaining,
            lastUpdatedBy: item.lastUpdatedBy,
            lastUpdatedAt: item.lastUpdatedAt,
          });
        }
        set((s) => ({
          inventory: s.inventory.map((it) =>
            it.id === entry.itemId
              ? {
                  ...it,
                  // EOD count is the authoritative re-measurement of the shelf,
                  // so reset currentStock too. Without this, dashboard tiles
                  // (inventory value, low/out-of-stock, stock alerts) keep
                  // showing pre-count zeros — see DashboardScreen `inventoryValue`.
                  currentStock: total,
                  eodRemaining: total,
                  lastUpdatedBy: entry.submittedBy,
                  lastUpdatedAt: entry.timestamp,
                }
              : it
          ),
        }));
      }
      // Audit row fires regardless of vendor match so the count is always
      // traceable. The prefix uses the action verb ("Count updated" /
      // "Remaining count submitted") so the audit feed reads naturally
      // in the Cmd UI's authed-user path. The staff-app RPC's audit row
      // uses `<submitted_by> · vendor: <name>` (no verb prefix) because
      // p_submitted_by is already the display name and the audit table is
      // read in plain SQL by ops/admin tools. Both paths share the
      // ` · vendor: <name>` suffix so parsers that split on " · vendor: "
      // get consistent vendor identification across paths.
      const detailBase = existing ? 'Count updated' : 'Remaining count submitted';
      const detail = subVendorName
        ? `${detailBase} · vendor: ${subVendorName}`
        : detailBase;
      get().addAuditEvent({
        timestamp: entry.timestamp,
        userId: entry.submittedByUserId,
        userName: entry.submittedBy,
        userRole: 'user',
        storeId: submission.storeId,
        storeName: submission.storeName,
        action: 'EOD entry',
        detail,
        itemRef: entry.itemName,
        // Spec 172 (AC-23 / N6): stored English literal, not localized.
        // Review-fix SF-3: the quantity text is derived from the same
        // `numeric` decision as the on-hand write above, so it can never
        // read "null <unit>". A non-numeric, non-NO-NEED entry (no client
        // builds one today) audits an empty value — the client mirror of
        // staff_submit_eod S4's else-branch, which yields NULL there.
        value: entry.noNeed === true
          ? EOD_NO_NEED_AUDIT_VALUE
          : numeric
            ? `${entry.actualRemaining} ${entry.unit}`
            : '',
      });
    });

    // Broadcast a bell-icon notification to every other admin + linked user
    // of this store. In-app only; push/email stays scoped to the reminder cron.
    const submitterName = submission.submittedBy || get().currentUser?.name || 'someone';
    const verb = existing ? 'edited' : 'submitted';
    const vendorSuffix = subVendorName ? ` (${subVendorName})` : '';
    const msg = `${submitterName} ${verb} today's EOD count${vendorSuffix} for ${submission.storeName}`;
    // supabase-js v2 builders (rpc, from().update(), etc.) are thenable but
    // DON'T expose `.catch` — chaining it throws TypeError synchronously and
    // aborts submitEOD before handleSubmit's persistToCloud call runs.
    // Promise.resolve(...) promotes the thenable to a real Promise that has .catch.
    Promise.resolve(
      supabase.rpc('broadcast_notification', {
        p_store_id: submission.storeId,
        p_message: msg,
        p_exclude_user_id: submission.submittedByUserId || null,
      })
    ).catch((e: any) => console.warn('[Supabase] broadcast_notification (eod):', e?.message || e));

    // Spec 189 §8 — undo for a rejected server write. Restores the
    // (storeId, date, vendorId) row as it was, or removes it if this call
    // created it, and puts back the on-hand fields mirrored above. Without it
    // a failed first SUBMIT would leave a local `submitted` row the server
    // never saw: EDIT would then build its baseline from it and report
    // "nothing changed". The audit rows and the bell above are NOT undone
    // (D-5, named follow-up).
    return () => {
      set((s) => ({
        eodSubmissions: existing
          ? s.eodSubmissions.map((sub) => (sameKey(sub) ? existing : sub))
          : s.eodSubmissions.filter((sub) => !sameKey(sub)),
        inventory: priorOnHand.size === 0
          ? s.inventory
          : s.inventory.map((it) => {
              const prior = priorOnHand.get(it.id);
              return prior ? { ...it, ...prior } : it;
            }),
      }));
    };
  },

  // Spec 019 — Any-time inventory count. No persistent slice mutation;
  // the section component fetches counts on demand via db.fetchRecent…
  // and db.fetchInventoryCount, mirroring how `loadLatestRun` keeps the
  // boot payload bounded.
  submitInventoryCount: async (input) => {
    const storeId = input.storeId || get().currentStore?.id;
    if (!storeId || storeId === '__all__') {
      const e = new Error('No active store');
      notifyBackendError('Submit inventory count', e);
      return null;
    }
    // The caller (the section) mints the `client_uuid` ONCE per submit-
    // button press and passes it here. A retry from the section with the
    // same UUID flows through the RPC's idempotency check rather than
    // producing a duplicate row. Architect §6 + §10.
    try {
      const result = await db.submitInventoryCount({
        storeId,
        kind: input.kind,
        countedAt: input.countedAt,
        status: input.status,
        entries: input.entries,
        notes: input.notes ?? null,
        clientUuid: input.clientUuid,
      });
      return { countId: result.countId, conflict: result.conflict };
    } catch (e: any) {
      notifyBackendError('Submit inventory count', e);
      return null;
    }
  },

  // ─── Spec 110 — store-shared named weekly-count layouts ────────────
  // Thin I/O wrappers over the db.ts helpers (§6). No local slice — the
  // section owns the list + selection state (design §8). Each catches +
  // toasts via notifyBackendError and returns null so the caller can revert
  // its optimistic local mutation (same shape as submitInventoryCount).
  fetchStoreCountLayouts: async (storeId) => {
    if (!storeId || storeId === '__all__') return null;
    try {
      return await db.fetchStoreCountLayouts(storeId);
    } catch (e: any) {
      notifyBackendError('Load layouts', e);
      return null;
    }
  },

  saveStoreCountLayout: async (storeId, name, itemIds, layoutId) => {
    if (!storeId || storeId === '__all__') {
      notifyBackendError('Save layout', new Error('No active store'));
      return null;
    }
    try {
      return await db.saveStoreCountLayout(storeId, name, itemIds, layoutId ?? null);
    } catch (e: any) {
      notifyBackendError('Save layout', e);
      return null;
    }
  },

  renameStoreCountLayout: async (layoutId, name) => {
    try {
      return await db.renameStoreCountLayout(layoutId, name);
    } catch (e: any) {
      notifyBackendError('Rename layout', e);
      return null;
    }
  },

  deleteStoreCountLayout: async (layoutId) => {
    try {
      return await db.deleteStoreCountLayout(layoutId);
    } catch (e: any) {
      notifyBackendError('Delete layout', e);
      return null;
    }
  },

  // Vendors — brand-level after the catalog refactor.
  addVendor: (vendor) => {
    const brandId = vendor.brandId || get().brand?.id || get().currentStore.brandId || '';
    const vendorWithBrand = { ...vendor, brandId };
    const tempId = makeId('v', ++vendorCounter);
    set((s) => ({ vendors: [...s.vendors, { ...vendorWithBrand, id: tempId }] }));
    db.createVendor(vendorWithBrand)
      .then((saved) => set((s) => ({
        vendors: s.vendors.map((v) => (v.id === tempId ? saved : v)),
      })))
      .catch((e: any) => {
        set((s) => ({ vendors: s.vendors.filter((v) => v.id !== tempId) }));
        notifyBackendError('Add vendor', e);
      });
  },

  updateVendor: (id, updates) => {
    const prev = get().vendors.find((v) => v.id === id);
    set((s) => ({
      vendors: s.vendors.map((v) => (v.id === id ? { ...v, ...updates } : v)),
    }));
    db.updateVendor(id, updates).catch((e: any) => {
      if (prev) set((s) => ({ vendors: s.vendors.map((v) => (v.id === id ? prev : v)) }));
      notifyBackendError('Update vendor', e);
    });
  },

  deleteVendor: (id) => {
    const vendor = get().vendors.find((v) => v.id === id);
    set((s) => ({ vendors: s.vendors.filter((v) => v.id !== id) }));
    db.deleteVendor(id).catch((e: any) => {
      if (vendor) set((s) => ({ vendors: [...s.vendors, vendor] }));
      notifyBackendError('Delete vendor', e);
    });
  },

  // POS Import — adjusts the CURRENT store's stock based on sales × BOM.
  // Recipe ingredients reference catalog ids (brand-level); we resolve
  // each to the per-store inventory_items row before adjusting stock.
  importPOS: (posImport) => {
    const id = makeId('pos', Date.now());
    set((s) => ({ posImports: [{ ...posImport, id }, ...s.posImports] }));
    const storeId = get().currentStore?.id;
    posImport.items.forEach((saleItem) => {
      if (saleItem.recipeId) {
        const recipe = get().recipes.find((r) => r.id === saleItem.recipeId);
        if (recipe) {
          recipe.ingredients.forEach((ing) => {
            const item =
              get().inventory.find((i) => i.catalogId === ing.itemId && i.storeId === storeId) ||
              get().inventory.find((i) => i.id === ing.itemId); // legacy fallback
            if (item) {
              const factor = getConversionFactor(ing.unit, item.unit);
              const convertedQty = factor !== null ? ing.quantity * factor : ing.quantity;
              get().adjustStock(
                item.id,
                Math.max(0, item.currentStock - convertedQty * saleItem.qtySold),
                'POS import'
              );
            }
          });
        }
      }
    });
    get().addAuditEvent({
      timestamp: new Date().toLocaleString(),
      userId: get().currentUser?.id || '',
      userName: get().currentUser?.name || '',
      userRole: 'admin',
      storeId: get().currentStore.id,
      storeName: get().currentStore.name,
      action: 'POS import',
      detail: 'POS CSV uploaded & reconciled',
      itemRef: posImport.filename,
      value: `${posImport.items.length} items`,
    });
  },

  // POS recipe aliases — persistent (pos_name → recipe_id) per store. Called
  // by POSImportScreen after Confirm Import so the same POS string never
  // re-fuzzy-matches on subsequent imports.
  upsertPosRecipeAliases: async (rows) => {
    const storeId = get().currentStore.id;
    if (!storeId || rows.length === 0) return;
    const normalized = rows.map((r) => ({ posName: r.posName.trim(), recipeId: r.recipeId, storeId }));
    set((s) => {
      const remaining = s.posRecipeAliases.filter((a) =>
        !normalized.some((n) => n.posName.toLowerCase() === a.pos_name.toLowerCase() && a.store_id === storeId)
      );
      return {
        posRecipeAliases: [
          ...remaining,
          ...normalized.map((n) => ({ pos_name: n.posName, recipe_id: n.recipeId, store_id: storeId })),
        ],
      };
    });
    try {
      await db.upsertPosRecipeAliases(normalized);
    } catch (e: any) {
      console.warn('[Supabase] upsertPosRecipeAliases:', e?.message || e);
    }
  },

  applyAliasToPastImports: async (posName, recipeId) => {
    const storeId = get().currentStore.id;
    if (!storeId) return 0;
    let updated = 0;
    try {
      updated = await db.applyAliasToPastImports(storeId, posName, recipeId);
    } catch (e: any) {
      console.warn('[Supabase] applyAliasToPastImports:', e?.message || e);
      return 0;
    }
    // Spec 015 §7b — local reconciliation. After the server-side `ilike`
    // UPDATE returns N, walk the in-memory `posImports` slice and patch any
    // `items[].menuItem` that case-insensitive-trim-matches `posName` so the
    // imports.log row counts and the UNMAPPED.LOG panel stay in sync within
    // the same session without a full reload. `posImports` is not hydrated
    // from Supabase and not realtime-echoed for this table, so this patch is
    // the only way the local UI reflects what the server just changed.
    if (updated > 0) {
      const target = posName.trim().toLowerCase();
      set((s) => ({
        posImports: s.posImports.map((im) => {
          if (im.storeId !== storeId) return im;
          let dirty = false;
          const items = (im.items || []).map((it) => {
            if (it.recipeMapped) return it;
            const name = (it.menuItem || '').trim().toLowerCase();
            if (name !== target) return it;
            dirty = true;
            return { ...it, recipeMapped: true, recipeId };
          });
          return dirty ? { ...im, items } : im;
        }),
      }));
    }
    return updated;
  },

  // Spec 015 §7a — remove a store-scoped alias. Optimistic-then-revert,
  // mirrors `removeOrderScheduleEntry`. Snapshot the prev slice, mutate
  // locally first, fire the DELETE, revert + toast on backend failure.
  removePosRecipeAlias: async (posName) => {
    const storeId = get().currentStore.id;
    if (!storeId || !posName) return;
    const trimmed = posName.trim();
    if (!trimmed) return;
    const prev = get().posRecipeAliases;
    set({
      posRecipeAliases: prev.filter(
        (a) => !(
          a.store_id === storeId
          && a.pos_name.trim().toLowerCase() === trimmed.toLowerCase()
        ),
      ),
    });
    try {
      await db.deletePosRecipeAlias(storeId, trimmed);
    } catch (e: any) {
      set({ posRecipeAliases: prev });
      notifyBackendError('Remove alias', e);
    }
  },

  // Stores
  addStore: async (store) => {
    const tempId = `s${Date.now()}`;
    set((s) => ({ stores: [...s.stores, { ...store, id: tempId }] }));
    try {
      const newId = await db.createStore(store);
      // Spec 184 D-10 — remove-then-add, not `map`: a `loadFromSupabase` in flight
      // does `set({ stores: cloudStores })`, which replaces the array and drops
      // the temporary row, so a bare `map` would lose the store from the slice
      // until the next load. The same reload may already hold the real row.
      set((s) => {
        const others = s.stores.filter((st) => st.id !== tempId);
        return {
          stores: others.some((st) => st.id === newId)
            ? others
            : [...others, { ...store, id: newId }],
        };
      });
      return newId;
    } catch (e: any) {
      // Filter by id rather than restoring a snapshot, for the same reason.
      set((s) => ({ stores: s.stores.filter((st) => st.id !== tempId) }));
      notifyBackendError('Create store', e);
      return null;
    }
  },

  loadStoreStockPreview: async (brandId, targetStoreId) => {
    try {
      return await db.fetchStoreStockPreview(brandId, targetStoreId);
    } catch (e: any) {
      notifyBackendError('Load stock options', e);
      return null;
    }
  },

  stockStoreFromStore: async (targetStoreId, sourceStoreId, extraCatalogIds) => {
    let result: db.StockStoreResult;
    try {
      result = await db.stockStoreFromStore(targetStoreId, sourceStoreId, extraCatalogIds);
    } catch (e: any) {
      notifyBackendError('Stock store', e);
      return null;
    }
    // Spec 184 D-11 / F-7 — the `inventory` slice holds every visible store, so a
    // run on another store leaves it stale too. Not awaited: the result shouldn't
    // wait on a full reload, and a same-store reload keeps the reorder slice
    // (spec 175).
    if (result.itemsCopied + result.extrasAdded > 0) {
      void get().loadFromSupabase(get().currentStore?.id);
    }
    return result;
  },

  updateStore: (id, updates) => {
    // Snapshot for revert-on-error (Spec 083 — optimistic-then-revert parity
    // with the rest of the store).
    const prevStores = get().stores;
    const prevCurrentStore = get().currentStore;
    set((s) => ({
      stores: s.stores.map((st) => st.id === id ? { ...st, ...updates } : st),
      currentStore: s.currentStore.id === id ? { ...s.currentStore, ...updates } : s.currentStore,
    }));
    // Spec 083 — delegate the write to db.updateStore (closes the inline
    // supabase.from('stores') carve-out) and include `status` in the partial
    // update. The privileged_update_stores RLS policy enforces the
    // admin/master/super_admin gate server-side.
    //
    // The explicit field-by-field object is REQUIRED, not redundant: `updates`
    // is typed Partial<Store> (wider) while db.updateStore takes a narrower
    // Pick<>. Spreading `updates` directly would be a type error; this literal
    // narrows to exactly the writable fields and intentionally drops `brandId`
    // (a brand transfer would trip auth_can_see_brand WITH CHECK — see
    // db.updateStore). Do NOT "simplify" this back into a passthrough that
    // reintroduces brandId. Spec 155 widened it to FIVE fields (+ postalCode,
    // the DG-2 store-ZIP edit): the rule is NAME every field explicitly, never
    // spread `updates`. `weeklyCountDueDow` deliberately stays out —
    // setStoreWeeklyDueDow owns it (spec 098).
    //
    // Spec 155 — returns a promise resolving true/false instead of being
    // fire-and-forget, so the store edit drawer can toast only on success, stay
    // open with the operator's input on failure, and sequence its reconciling
    // re-read AFTER the write settled (the spec-094 refetch race). It never
    // rejects: existing fire-and-forget call sites are unaffected.
    return db
      .updateStore(id, {
        name: updates.name,
        address: updates.address,
        eodDeadlineTime: updates.eodDeadlineTime,
        status: updates.status,
        postalCode: updates.postalCode,
      })
      .then(() => true)
      .catch((e: any) => {
        set({ stores: prevStores, currentStore: prevCurrentStore });
        notifyBackendError('Update store', e);
        return false;
      });
  },

  // Spec 098 — per-store weekly-count due day-of-week. Separate from
  // updateStore because that action intentionally narrows to a five-field
  // writable subset and drops weeklyCountDueDow; the dedicated cadence
  // write goes straight through db.updateStore's extended Pick.
  setStoreWeeklyDueDow: (id, dow) => {
    const prevStores = get().stores;
    const prevCurrentStore = get().currentStore;
    set((s) => ({
      stores: s.stores.map((st) =>
        st.id === id ? { ...st, weeklyCountDueDow: dow } : st,
      ),
      currentStore:
        s.currentStore.id === id
          ? { ...s.currentStore, weeklyCountDueDow: dow }
          : s.currentStore,
    }));
    db.updateStore(id, { weeklyCountDueDow: dow }).catch((e: any) => {
      set({ stores: prevStores, currentStore: prevCurrentStore });
      notifyBackendError('Set weekly due day', e);
    });
  },

  // Spec 098 — load per-store weekly-count status for the admin tab.
  loadWeeklyCountStatus: async (asOfDate) => {
    set({ weeklyCountStatusLoading: true });
    try {
      const rows = await db.fetchWeeklyCountStatus(asOfDate);
      set({ weeklyCountStatus: rows });
    } catch (e: any) {
      notifyBackendError('Load weekly count status', e);
    } finally {
      set({ weeklyCountStatusLoading: false });
    }
  },

  // Spec 212 D-9 — weekly count summary (P1). Pure reads; nothing to revert.
  loadWeeklySummary: async (storeId, countId) => {
    if (!storeId || storeId === '__all__') return;
    const gen = ++weeklySummaryGen;
    const isStale = () => gen !== weeklySummaryGen;
    const requested = countId ?? null;

    // A refresh of the SAME view (same store, and either the same count or
    // "latest") keeps the rows on screen while it reloads; any other view
    // starts empty so one count's rows never render under another's header.
    const prev = get().weeklySummary;
    const sameView =
      prev.storeId === storeId &&
      prev.base != null &&
      (requested == null || requested === prev.countId);
    set({
      weeklySummary: sameView
        ? { ...prev, status: 'loading' }
        : {
            ...WEEKLY_SUMMARY_IDLE,
            storeId,
            countId: requested,
            status: 'loading',
          },
    });

    // (1) base — resolves the count id when none was given.
    let base: Awaited<ReturnType<typeof db.fetchWeeklyCountSummary>>;
    try {
      base = await db.fetchWeeklyCountSummary(storeId, requested);
    } catch (e: any) {
      if (isStale()) return;
      set({
        weeklySummary: {
          ...WEEKLY_SUMMARY_IDLE,
          storeId,
          countId: requested,
          status: 'error',
        },
      });
      notifyBackendError('Load weekly summary', e);
      return;
    }
    if (isStale()) return;

    const count = base.count;
    if (!count) {
      // No weekly counts yet: the empty envelope, not an error.
      set({
        weeklySummary: {
          ...WEEKLY_SUMMARY_IDLE,
          storeId,
          countId: null,
          status: 'ready',
          base,
          lowStock: [],
          suggestions: {},
        },
      });
      return;
    }

    // Keep the previous low-stock/suggestions only when they describe the
    // same resolved count (a same-view refresh); otherwise they're unloaded.
    const cur = get().weeklySummary;
    const keepPanels = cur.countId === count.id && cur.lowStock != null;
    set({
      weeklySummary: {
        storeId,
        countId: count.id,
        status: 'ready',
        base,
        lowStock: keepPanels ? cur.lowStock : null,
        suggestions: keepPanels ? cur.suggestions : null,
        panelErrors: {},
      },
    });

    // (2) low-stock on the counted on-hand.
    let lowStock: Awaited<ReturnType<typeof db.fetchWeeklyCountLowStock>>;
    try {
      lowStock = await db.fetchWeeklyCountLowStock(storeId, count.id);
    } catch (e: any) {
      if (isStale()) return;
      set({
        weeklySummary: {
          ...get().weeklySummary,
          lowStock: null,
          suggestions: null,
          panelErrors: { ...get().weeklySummary.panelErrors, lowStock: true },
        },
      });
      notifyBackendError('Load urgent restock', e);
      return;
    }
    if (isStale()) return;
    set({ weeklySummary: { ...get().weeklySummary, lowStock } });

    // (3) spec 105 suggestions for the urgent set, as of the COUNT's date.
    // Spec 212 fix round (architect SF-1) — the fetch set comes from the RPC's
    // OWN rows (its `par_level` is `inventory_items.par_level` read at query
    // time), never from the client `inventory` slice: that slice may not have
    // loaded for this store yet (store switch, cold boot), and an empty pick
    // here would record "nothing to suggest" until the next reload. Display
    // classification stays on the `inventory` slice in the component; a par
    // edit landing between the two can disagree by one row ("—") until the
    // next load, which is accepted.
    const onHand: Record<string, number> = {};
    for (const r of lowStock) {
      if (r.lowStock && r.parLevel > 0 && r.onHand < r.parLevel) onHand[r.itemId] = r.onHand;
    }
    if (Object.keys(onHand).length === 0) {
      set({ weeklySummary: { ...get().weeklySummary, suggestions: {} } });
      return;
    }
    try {
      const suggestions = await db.fetchReorderForCountedOnHand(storeId, onHand, count.localDate);
      if (isStale()) return;
      set({ weeklySummary: { ...get().weeklySummary, suggestions } });
    } catch (e: any) {
      // Silent degrade (spec 105): urgent rows still render, with "—".
      console.warn('[Supabase] loadWeeklySummary suggestions:', e?.message || e);
      if (isStale()) return;
      set({ weeklySummary: { ...get().weeklySummary, suggestions: null } });
    }
  },

  clearWeeklySummary: () => {
    weeklySummaryGen += 1;
    set({ weeklySummary: WEEKLY_SUMMARY_IDLE });
  },

  // Users
  inviteUser: (user) => {
    const id = makeId('u', ++userCounter);
    set((s) => ({ users: [...s.users, { ...user, id }] }));
    get().addAuditEvent({
      timestamp: new Date().toLocaleString(),
      userId: get().currentUser?.id || '',
      userName: get().currentUser?.name || '',
      userRole: 'admin',
      storeId: get().currentStore.id,
      storeName: get().currentStore.name,
      action: 'User invite',
      detail: `Invited as ${user.role}`,
      itemRef: user.name,
      value: user.stores.join(', '),
    });
  },

  updateUser: (id, updates) => {
    set((s) => ({
      users: s.users.map((u) => (u.id === id ? { ...u, ...updates } : u)),
      currentUser: s.currentUser?.id === id ? { ...s.currentUser, ...updates } : s.currentUser,
    }));
  },

  removeUser: (id) => {
    set((s) => ({ users: s.users.filter((u) => u.id !== id) }));
    get().addAuditEvent({
      timestamp: new Date().toLocaleString(),
      userId: get().currentUser?.id || '',
      userName: get().currentUser?.name || '',
      userRole: get().currentUser?.role || 'user',
      storeId: get().currentStore.id,
      storeName: get().currentStore.name,
      action: 'User deleted',
      detail: 'User account removed',
      itemRef: id,
      value: '',
    });
  },

  // Orders
  setOrderSchedule: (day, vendors) => {
    const prev = get().orderSchedule;
    set((s) => ({
      orderSchedule: { ...s.orderSchedule, [day]: vendors },
    }));
    // Persist to Supabase
    const storeId = get().currentStore?.id;
    if (storeId && storeId !== '__all__') {
      db.saveOrderSchedule(storeId, day, vendors).catch((e: any) => {
        set({ orderSchedule: prev });
        notifyBackendError('Save order schedule', e);
      });
    }
  },

  // Spec 007 §3 — per-cell schedule writes. The new OrderScheduleSection
  // weekly grid + the EOD inline `+ vendor` / `×` affordances both go
  // through these actions instead of saveOrderSchedule's bulk replace.
  // Optimistic-then-revert with notifyBackendError on failure (matches
  // the addIngredientConversion / setOrderSchedule pattern).
  addOrderScheduleEntry: (day, vendor) => {
    const prev = get().orderSchedule;
    set((s) => ({
      orderSchedule: {
        ...s.orderSchedule,
        [day]: [
          ...(s.orderSchedule[day] ?? []),
          {
            vendorId: vendor.vendorId,
            vendorName: vendor.vendorName,
            deliveryDay: vendor.deliveryDay ?? day,
          },
        ],
      },
    }));
    const storeId = get().currentStore?.id;
    if (storeId && storeId !== '__all__' && vendor.vendorId) {
      db.addOrderScheduleEntry(storeId, day, vendor).catch((e: any) => {
        set({ orderSchedule: prev });
        notifyBackendError('Add schedule entry', e);
      });
    }
  },

  removeOrderScheduleEntry: (day, vendorId) => {
    const prev = get().orderSchedule;
    set((s) => ({
      orderSchedule: {
        ...s.orderSchedule,
        [day]: (s.orderSchedule[day] ?? []).filter(
          (v) => v.vendorId !== vendorId,
        ),
      },
    }));
    const storeId = get().currentStore?.id;
    if (storeId && storeId !== '__all__') {
      db.removeOrderScheduleEntry(storeId, day, vendorId).catch((e: any) => {
        set({ orderSchedule: prev });
        notifyBackendError('Remove schedule entry', e);
      });
    }
  },

  submitOrder: (submission) => {
    // Optimistic local write so the "submitted" pill flips immediately.
    const tempId = `ord${Date.now()}`;
    set((s) => ({ orderSubmissions: [...s.orderSubmissions, { ...submission, id: tempId }] }));
    // Persist to purchase_orders so it survives refresh + is visible to the
    // reminder cron's "already ordered today" check.
    db.createPurchaseOrder({
      storeId: submission.storeId,
      vendorId: (submission as any).vendorId,
      vendorName: submission.vendorName,
      submittedByUserId: get().currentUser?.id,
      totalCost: (submission as any).totalCost,
      day: submission.day,
      date: submission.date,
      // Caller (OrdersScreen) already stamps submission.date with the day-card
      // reference date, so forwarding it as referenceDate persists that
      // context into the DB's reference_date column.
      referenceDate: submission.date,
    }).then((serverId) => {
      if (!serverId) return;
      set((s) => ({
        orderSubmissions: s.orderSubmissions.map((o) => o.id === tempId ? { ...o, id: serverId } : o),
      }));
    }).catch((e: any) => {
      set((s) => ({ orderSubmissions: s.orderSubmissions.filter((o) => o.id !== tempId) }));
      notifyBackendError('Submit order', e);
    });

    // Broadcast a bell-icon notification to admins + linked users.
    const submitterName = get().currentUser?.name || 'someone';
    const storeName = submission.storeName || get().stores.find((st) => st.id === submission.storeId)?.name || 'store';
    const msg = `${submission.vendorName} order for ${storeName} submitted by ${submitterName}`;
    // Same fix as submitEOD: promote the rpc builder to a real Promise before
    // .catch so it doesn't throw TypeError and abort submitOrder.
    Promise.resolve(
      supabase.rpc('broadcast_notification', {
        p_store_id: submission.storeId,
        p_message: msg,
        p_exclude_user_id: get().currentUser?.id || null,
      })
    ).catch((e: any) => console.warn('[Supabase] broadcast_notification (order):', e?.message || e));
  },

  // ─── Spec 107 — purchase-order loop (admin Cmd only) ──────────────────
  // Shared: after a lifecycle mutation, re-pull the store's recent POs (they
  // ride the `orderSubmissions` array, which carries `status`) + inventory via
  // `refreshPurchaseOrders`, and re-run reorder so the inbound-quantity change
  // is visible. Realtime ALSO fires from the purchase_orders UPDATE (§6), and
  // the resulting same-store reload silently refreshes the reorder payload for
  // the date CURRENTLY in the payload (spec 175); refreshing here makes the
  // surfaces update deterministically without the wait. `loadReorderSuggestions()`
  // with no arg fetches as-of the server's today, so a previously picked date
  // is NOT reconciled — a known pre-existing gap (spec 175 Out of scope).

  // Targeted refresh of the store's recent purchase_orders into the
  // orderSubmissions array (the PO list source for POsSection + Receiving).
  // Keeps every OTHER slice untouched (unlike loadFromSupabase's full reload)
  // so a lifecycle action doesn't churn the whole store.
  refreshPurchaseOrders: async () => {
    const storeId = get().currentStore?.id;
    if (!storeId || storeId === '__all__') return;
    try {
      const rows = await db.fetchRecentPurchaseOrders(storeId);
      const stores = get().stores;
      set({
        orderSubmissions: (rows || []).map((o: any) => ({
          ...o,
          storeName: o.storeName || stores.find((st) => st.id === o.storeId)?.name || '',
        })),
      });
    } catch (e: any) {
      console.warn('[Supabase] refreshPurchaseOrders:', e?.message || e);
    }
  },

  loadPurchaseOrderLines: async (poId) => {
    const lines = await db.fetchPurchaseOrderLines(poId);
    set((s) => ({ poLinesById: { ...s.poLinesById, [poId]: lines } }));
    return lines;
  },

  updatePoLineQty: async (poId, poItemId, orderedQty) => {
    const prev = get().poLinesById[poId] || [];
    // Optimistic — reflect the new qty immediately in the cached lines.
    set((s) => ({
      poLinesById: {
        ...s.poLinesById,
        [poId]: (s.poLinesById[poId] || []).map((ln) =>
          ln.poItemId === poItemId ? { ...ln, orderedQty } : ln,
        ),
      },
    }));
    try {
      await db.updatePoItemQty(poItemId, orderedQty);
    } catch (e: any) {
      set((s) => ({ poLinesById: { ...s.poLinesById, [poId]: prev } }));
      notifyBackendError('Update PO line', e);
    }
  },

  removePoLine: async (poId, poItemId) => {
    const prev = get().poLinesById[poId] || [];
    set((s) => ({
      poLinesById: {
        ...s.poLinesById,
        [poId]: (s.poLinesById[poId] || []).filter((ln) => ln.poItemId !== poItemId),
      },
    }));
    try {
      await db.deletePoItem(poItemId);
    } catch (e: any) {
      set((s) => ({ poLinesById: { ...s.poLinesById, [poId]: prev } }));
      notifyBackendError('Remove PO line', e);
    }
  },

  createPoDraft: async (vendor) => {
    const storeId = get().currentStore?.id;
    if (!storeId || storeId === '__all__') {
      const e = new Error('No active store');
      notifyBackendError('Create PO draft', e);
      return null;
    }
    // Build lines from the vendor's suggested items. orderedQty = the
    // server-authoritative suggestedUnits (base/counted units). The
    // per-COUNTED-unit cost snapshot (OQ-6) = the item's per-each costPerUnit
    // × subUnitSize — the spec-104 ★ bridge — read from the `inventory` array
    // by itemId (POsSection:77 / ReceivingSection:100-102 pattern).
    const inventory = get().inventory;
    const lines = vendor.items
      .map((it) => {
        const inv = inventory.find((i) => i.id === it.itemId);
        const subUnitSize = inv?.subUnitSize || 1;
        const orderedQty = it.suggestedUnits || it.suggestedQty || 0;
        return {
          itemId: it.itemId,
          orderedQty,
          costPerUnitCounted: it.costPerUnit * subUnitSize,
        };
      })
      .filter((ln) => ln.itemId && ln.orderedQty > 0);
    if (lines.length === 0) {
      notifyBackendError('Create PO draft', new Error('No orderable lines'));
      return null;
    }
    try {
      // Spec 123 — key the draft to the currently-displayed reorder date so its
      // persisted reference_date equals the v_as_of_date the report_reorder_list
      // has_po EXISTS queries against; the two dates share one source string
      // (reorderPayload.asOfDate ← envelope.as_of_date), so they round-trip
      // exactly and the vendor's card flips to the persistent "PO CREATED" state
      // on the next loadReorderSuggestions().
      const referenceDate = get().reorderPayload?.asOfDate || undefined;
      // Spec 125 (Decision A) — persist the vendor's scheduled next-delivery
      // date onto the PO header (expected_delivery) so the daily auto-receive
      // job can flip it to received on/after that date. ONLY when the vendor's
      // schedule is KNOWN: a schedule-unknown vendor's nextDeliveryDate is the
      // reorder engine's synthetic as_of+7 fallback, and auto-receiving on a
      // guessed date is wrong (violates AC "no synthetic date"). Undefined
      // omits the key → expected_delivery stays NULL → never auto-receives.
      const expectedDelivery =
        vendor.scheduleKnown && vendor.nextDeliveryDate ? vendor.nextDeliveryDate : undefined;
      const poId = await db.createPurchaseOrderDraft({
        storeId,
        vendorId: vendor.vendorId,
        createdByUserId: get().currentUser?.id,
        referenceDate,
        expectedDelivery,
        lines,
      });
      if (!poId) {
        notifyBackendError('Create PO draft', new Error('Draft not created'));
        return null;
      }
      // Refresh the PO list so the new draft shows in POsSection. A draft is
      // 'draft' so it does NOT yet reduce pending (that happens on send), but
      // a reorder refresh keeps the surfaces in sync.
      await get().refreshPurchaseOrders();
      get().loadReorderSuggestions();
      return poId;
    } catch (e: any) {
      notifyBackendError('Create PO draft', e);
      return null;
    }
  },

  // ─── Spec 138 — inline reorder edit buffer + cart-filler handoff ──────────
  setReorderEditQty: (vendorId, itemId, base) => {
    set((s) => ({
      reorderEdits: {
        ...s.reorderEdits,
        [vendorId]: { ...(s.reorderEdits[vendorId] || {}), [itemId]: base },
      },
    }));
  },

  clearReorderEditsForVendor: (vendorId) => {
    set((s) => {
      if (!s.reorderEdits[vendorId]) return {} as Partial<FullStore>;
      const next = { ...s.reorderEdits };
      delete next[vendorId];
      return { reorderEdits: next };
    });
  },

  clearReorderEdits: () => set({ reorderEdits: {} }),

  fillCartForVendor: async (vendor) => {
    const storeId = get().currentStore?.id;
    if (!storeId || storeId === '__all__') {
      notifyBackendError('Fill cart', new Error('No active store'));
      return null;
    }
    // Build lines from the vendor's items, applying the per-session inline edit
    // overlay: base = reorderEdits[vendorId]?.[itemId] ?? suggestedUnits. The
    // per-COUNTED-unit cost snapshot (OQ-6) = the item's per-each costPerUnit ×
    // subUnitSize (the spec-104 ★ bridge), read from `inventory` by itemId —
    // the same basis createPoDraft uses.
    //
    // Spec 156 (AC-2 / D-1) — this used to be an inline builder here; it now
    // lives in the pure module-level `buildDraftOrderLines` so FILL CART and
    // `recordExportedOrder` (the export recorder) can never drift. Behavior is
    // byte-identical: same overlay, same ★ bridge, same qty>0 / itemId filter.
    const lines = buildDraftOrderLines(
      vendor,
      get().reorderEdits[vendor.vendorId],
      get().inventory,
    );
    if (lines.length === 0) {
      notifyBackendError('Fill cart', new Error('No orderable lines'));
      return null;
    }
    try {
      // Key the draft to the currently-displayed reorder date so its
      // reference_date equals the v_as_of_date the report_reorder_list has_po
      // EXISTS queries against (same source string, round-trips exactly).
      const referenceDate = get().reorderPayload?.asOfDate || undefined;
      const poId = await db.upsertVendorDraftOrder({
        storeId,
        vendorId: vendor.vendorId,
        createdByUserId: get().currentUser?.id,
        referenceDate,
        lines,
      });
      if (!poId) {
        notifyBackendError('Fill cart', new Error('Draft not created'));
        return null;
      }
      // Refresh the PO list so history + the unchanged extension RPCs
      // (get_pending_extension_orders) see the draft, then clear THIS vendor's
      // inline edits so the next reorder cycle starts fresh (AC-7).
      await get().refreshPurchaseOrders();
      get().loadReorderSuggestions();
      get().clearReorderEditsForVendor(vendor.vendorId);
      return poId;
    } catch (e: any) {
      // Keep the buffer on error so the operator can retry (optimistic-then-
      // revert: the buffer IS the optimistic state).
      notifyBackendError('Fill cart', e);
      return null;
    }
  },

  // ─── Spec 156 — record an export as a draft purchase order ────────────────
  recordExportedOrder: async (vendor, exportedAt) => {
    // ── Security review (2026-08-08), Mediums 1 + 2 — ONE root cause ─────────
    // The write key must describe the export that HAPPENED, not whatever the
    // globals say once it finishes. The six call sites are `async` closures that
    // await a user-paced share sheet / a `jspdf` chunk fetch / a CSV build, and
    // BOTH key components can move inside that window:
    //   • `currentStore` — the desktop TitleBar store switcher stays live during
    //     the export. Reading it here would file store A's lines (store A's
    //     item ids, quantities and costs) under `store_id = B`, which RLS admits
    //     because the operator can see both — exposing them to store-B-only
    //     members.
    //   • `reorderPayload` — a mid-export store switch nulls it, and a
    //     foreground load for a new as-of date replaces it. (The self-echo of
    //     the draft THIS feature just wrote no longer nulls it — a same-store
    //     reload keeps it, spec 175 — and a late previous-store foreground
    //     result is now dropped, spec 176 R-1 — but the store switch and the
    //     as-of-date change remain.)
    //     A nulled payload would yield `referenceDate: undefined`, which sends
    //     `upsertVendorDraftOrder` down its `reference_date IS NULL` branch → a
    //     SECOND draft header for the same day, invisible to `has_po` and
    //     un-collapsible by the D-4 key (a different key string).
    // So both come from `exportedAt`, snapshotted by the call site BEFORE its
    // first await. Do NOT "simplify" either back to a `get()` read.
    const { storeId, referenceDate } = exportedAt;
    // AC-4 — no active SINGLE store at export time: no write, and SILENTLY.
    // Unlike FILL CART (an explicit user action whose failure must be reported),
    // this is a background side effect of an export that already succeeded;
    // shouting about it teaches the operator to ignore toasts. Do NOT copy
    // fillCartForVendor's 'No active store' toast across.
    if (!storeId || storeId === '__all__') return null;
    // Security Medium 1 — REFUSE on a mid-export store switch rather than file
    // the order against the wrong tenant. Reported (not silent): the operator
    // caused it, it is rare, and it is actionable — switch back and re-export.
    // Dropping a record in this race is strictly better than a cross-store row.
    if (get().currentStore?.id !== storeId) {
      notifyBackendError(
        'Record exported order',
        new Error('Active store changed during the export — not recorded'),
      );
      return null;
    }
    // Security Medium 2 — an UNDATED draft is worse than no draft: it escapes
    // the `(store, vendor, reference_date)` upsert key, escapes the D-4 in-flight
    // key, is invisible to `report_reorder_list.has_po`, and (for an
    // extension-ordering vendor) doubles the pending-list entry. Silent, like the
    // other "nothing to key against" guards above and below.
    if (!referenceDate) return null;
    // Spec 176 R-2 — backstop for L2 (a late previous-store list rendered
    // under the current store): the snapshot store alone does not prove the
    // lines belong to it, and the `po_items` insert policy checks only the
    // parent PO's store, never `item_id`'s. So refuse unless the list on
    // screen is owned by the snapshot store. `reorderStoreId` is read live —
    // the call-site snapshot does not carry the owner (adding it would be a UI
    // change). A `null` owner refuses too (spec 176 P2). Placed after the
    // silent `!referenceDate` guard so an undated (payload-less, owner-less)
    // export stays silent; reported, not silent, for the Medium 1 reasons.
    // Distinct prefix from the store-change refusal above.
    if (get().reorderStoreId !== storeId) {
      notifyBackendError(
        'Record exported order',
        new Error('Reorder list belongs to a different store — not recorded'),
      );
      return null;
    }
    const createdByUserId = get().currentUser?.id;
    // D-2 property 1 — the remaining reads are SYNCHRONOUS, before the first
    // `await`. The call site clears the edit buffer immediately after invoking
    // this (unawaited), so the quantities must already be captured here. Moving
    // the `reorderEdits` read after an `await` silently records POST-clear
    // (server-suggestion) quantities and breaks AC-10/AC-11 in a way no type
    // checker catches.
    const lines = buildDraftOrderLines(
      vendor,
      get().reorderEdits[vendor.vendorId],
      get().inventory,
    );
    // AC-5 — nothing orderable: no empty draft header, no zero-line PO. Silent.
    if (lines.length === 0) return null;

    // D-4 (finding F-1) — collapse a double-fire on the same key. The desktop
    // CSV/PDF buttons have no `busy` guard, and there is no unique index behind
    // the upsert, so two concurrent find-then-insert passes could leave two
    // draft headers for one key. `referenceDate` is non-empty by the guard
    // above, so the key can no longer drift between two in-flight exports.
    const key = `${storeId}|${vendor.vendorId}|${referenceDate}`;
    if (recordingKeys.has(key)) return null; // same export fired twice — not an error
    recordingKeys.add(key);
    try {
      const poId = await db.upsertVendorDraftOrder({
        storeId,
        vendorId: vendor.vendorId,
        createdByUserId,
        referenceDate,
        lines,
      });
      if (!poId) {
        // AC-6 / OQ-1 — the export already left the building; report only that
        // we failed to file a copy. Nothing is reverted.
        notifyBackendError('Record exported order', new Error('Draft not recorded'));
        return null;
      }
      // AC-7 / OQ-6 — POs list only. Deliberately NOT loadReorderSuggestions():
      // the realtime self-echo's same-store reload keeps the list on screen and
      // silently refreshes it ~400 ms later (spec 175), and the only reorder
      // field this write touches (`has_po`) is rendered nowhere today.
      await get().refreshPurchaseOrders();
      return poId;
    } catch (e: any) {
      // AC-6 — never rejects into the call site (which does not await), so an
      // unawaited invocation can never produce an unhandled rejection.
      notifyBackendError('Record exported order', e);
      return null;
    } finally {
      // Release the key even on throw / inflight-timeout, so it can never wedge.
      recordingKeys.delete(key);
    }
  },

  // ─── Spec 149 §8 — EOD → Approve & Order (phone) ─────────────────────────
  clearOrderApproval: () =>
    set({
      approvalContext: null,
      approval: null,
      approvalLoading: false,
      approvalError: null,
      approvalBusy: false,
    }),

  loadOrderApproval: async (req) => {
    set({
      approvalLoading: true,
      approvalError: null,
      approval: null,
      approvalContext: null,
    });
    try {
      // One RLS-clipped read resolves the vendor + business date the
      // `order_ready` notification's source_id points at (design §3.4).
      const ctx = await db.fetchEodSubmissionContext(req.submissionId);
      if (!ctx || !ctx.vendorId) {
        set({ approvalLoading: false, approvalError: 'Submission not found' });
        return;
      }
      const approvalContext = {
        submissionId: ctx.id,
        storeId: ctx.storeId,
        vendorId: ctx.vendorId,
        businessDate: ctx.businessDate,
      };
      // May legitimately be null — the normal first-visit case.
      const approval = await db.fetchOrderApproval({
        storeId: ctx.storeId,
        vendorId: ctx.vendorId,
        businessDate: ctx.businessDate,
      });
      set({ approvalContext, approval, approvalLoading: false, approvalError: null });
    } catch (e: any) {
      // In-screen pane, NOT a toast — mirrors loadReorderSuggestions.
      const message = e?.message || String(e);
      console.warn('[Supabase] loadOrderApproval:', message);
      set({ approvalLoading: false, approvalError: message });
    }
  },

  approveAndOrder: async (vendor) => {
    const ctx = get().approvalContext;
    if (!ctx) {
      notifyBackendError('Approve & order', new Error('No approval context'));
      return null;
    }
    // Client-side double-tap guard; the unique index on
    // (store, vendor, business_date) is the server-side belt (guidance 6).
    if (get().approvalBusy) return null;
    set({ approvalBusy: true });

    // Route ONE approval row to its channel. `allowFallback` is the OQ-2
    // recursion guard: the retailer_unavailable branch re-runs this exactly
    // once, on the server-supplied fallback channel, and never again.
    const runChannel = async (
      row: OrderApproval,
      channel: OrderChannel,
      allowFallback: boolean,
    ): Promise<{ channel: OrderChannel; url?: string } | null> => {
      if (channel === 'instacart') {
        const res = await db.mintInstacartCartLink(row.id);
        if (res.ok) {
          // Spec 155 AC-17 — a non-blocking advisory from the demoted
          // retailer-availability probe. Toast FIRST, then open: on web
          // `openExternalOrderUrl` may hand the tab away. The link ALWAYS
          // opens; no re-route, no channel change, no allowFallback spend.
          if (res.advisory) {
            Toast.show({
              type: 'info',
              text1: translate(get().locale, ADVISORY_TOAST_KEY[res.advisory], {
                vendor: vendor.vendorName || '',
                store: get().currentStore?.name || '',
              }),
              visibilityTime: 5000,
            });
          }
          openExternalOrderUrl(res.url);
          // The edge function already advanced the row to `approved` and wrote
          // external_ref through the caller's token — re-read rather than
          // guessing at the resulting state.
          const fresh = await db
            .fetchOrderApproval({
              storeId: row.storeId,
              vendorId: row.vendorId,
              businessDate: row.businessDate,
            })
            .catch(() => null);
          if (fresh) set({ approval: fresh });
          return { channel: 'instacart', url: res.url };
        }
        if (res.error === 'retailer_unavailable' && allowFallback) {
          // Spec 155 (AC-16/AC-18) — since the probe's demotion this 409 fires
          // only for a BLANK retailer key at mint time (vendor de-opted; body
          // carries reason:'blank_retailer_key'), and this branch also absorbs
          // the pre-155 edge function during the deploy window. ZIP-coverage
          // gaps are now ADVISORY (200 + advisory token), not this path. The
          // re-route to the server-chosen fallback stays: extension ⇒ tuned
          // cart-filler; manual ⇒ quick-order text.
          const fallback: OrderChannel = res.fallbackChannel ?? 'manual';
          const locale = get().locale;
          Toast.show({
            type: 'info',
            text1: translate(locale, 'section.approveOrder.retailerUnavailable', {
              vendor: vendor.vendorName || '',
              store: get().currentStore?.name || '',
            }),
            visibilityTime: 5000,
          });
          // Legal while status = 'pending' (the §1.2 trigger freezes `channel`
          // only once the row leaves pending).
          const updated = await db
            .advanceOrderApproval(row.id, { channel: fallback })
            .catch((e: any) => {
              notifyBackendError('Approve & order', e);
              return null;
            });
          const next = updated ?? { ...row, channel: fallback };
          set({ approval: next });
          return runChannel(next, fallback, false);
        }
        // Any other refusal: a REAL error toast, and the row stays `pending`
        // so the operator can retry (AC-15 — never a silent fake success).
        notifyBackendError('Approve & order', new Error(res.error));
        return null;
      }

      if (channel === 'webstaurant') {
        // AC-16 — record the approval and open Rapid Reorder. No API call is
        // made and no order is transmitted.
        const orderPageUrl =
          get().vendors.find((v) => v.id === row.vendorId)?.orderPageUrl || '';
        if (!orderPageUrl) {
          notifyBackendError('Approve & order', new Error('No order page configured'));
          return null;
        }
        // Refused by the http(s) allowlist (a planted/mistyped
        // `javascript:` / app-scheme value) ⇒ the same posture as a missing
        // URL: toast (raised inside the helper) and NO approval row advance,
        // rather than recording an order for a page that never opened.
        if (!openExternalOrderUrl(orderPageUrl)) return null;
        const updated = await db
          .advanceOrderApproval(row.id, { status: 'approved', externalRef: orderPageUrl })
          .catch((e: any) => {
            notifyBackendError('Approve & order', e);
            return null;
          });
        if (updated) set({ approval: updated });
        return { channel: 'webstaurant', url: orderPageUrl };
      }

      if (channel === 'extension') {
        // AC-17 / AC-REG-3 — the EXISTING spec-138 handoff, called unchanged.
        // The extension RPCs and the extension build are frozen.
        const poId = await get().fillCartForVendor(vendor);
        if (!poId) return null; // fillCartForVendor already toasted.
        const updated = await db
          .advanceOrderApproval(row.id, { status: 'approved', externalRef: poId })
          .catch((e: any) => {
            notifyBackendError('Approve & order', e);
            return null;
          });
        if (updated) set({ approval: updated });
        return { channel: 'extension' };
      }

      // AC-18 (manual) — the EXISTING quick-order-text path; no new builders.
      // Same shape as PhoneOrdering's OverflowSheet.runQuickOrder.
      const locale = get().locale;
      const inventory = get().inventory;
      const orderUnit = get().vendors.find((v) => v.id === row.vendorId)?.orderUnit ?? 'case';
      const resolveCode = (itemId: string): string | null | undefined =>
        inventory
          .find((i) => i.id === itemId)
          ?.vendors?.find((v) => v.vendorId === row.vendorId)?.orderCode;
      const resolveName: NameResolver = (itemId, fallbackName) => {
        const inv = inventory.find((i) => i.id === itemId);
        return inv
          ? getLocalizedName({ name: inv.name, i18nNames: inv.i18nNames }, locale)
          : fallbackName;
      };
      const { text } = buildPoQuickOrderText(
        row.lines.map((ln) => ({
          itemId: ln.itemId,
          itemName: ln.itemName,
          orderedQty: ln.qtyBase,
          caseQty: ln.caseQty,
        })),
        resolveCode,
        resolveName,
        orderUnit,
      );
      // Dynamic import keeps expo-sharing out of the store's static graph.
      const { sharePurchaseOrder } = await import('../screens/cmd/lib/sharePo');
      const { shared } = await sharePurchaseOrder(text, {
        dialogTitle: translate(locale, 'section.purchaseOrders.quickOrderDialogTitle'),
        onCopyToast: () =>
          Toast.show({
            type: 'success',
            text1: translate(locale, 'section.purchaseOrders.quickOrderCopiedToast'),
          }),
      });
      // A dismissed share is a no-op — do NOT advance the approval on it.
      if (!shared) return null;
      const updated = await db
        .advanceOrderApproval(row.id, { status: 'approved' })
        .catch((e: any) => {
          notifyBackendError('Approve & order', e);
          return null;
        });
      if (updated) set({ approval: updated });
      return { channel: 'manual' };
    };

    try {
      const lines = buildOrderApprovalLines(
        vendor,
        get().reorderEdits[vendor.vendorId],
        get().inventory,
      );
      if (lines.length === 0) {
        notifyBackendError('Approve & order', new Error('No orderable lines'));
        return null;
      }
      let row: OrderApproval | null = null;
      try {
        row = await db.createOrderApproval({
          storeId: ctx.storeId,
          vendorId: ctx.vendorId,
          businessDate: ctx.businessDate,
          sourceSubmissionId: ctx.submissionId,
          lines,
        });
      } catch (e: any) {
        notifyBackendError('Approve & order', e);
        return null;
      }
      if (!row) {
        notifyBackendError('Approve & order', new Error('Approval not created'));
        return null;
      }
      set({ approval: row });
      // R-6 — an already-approved/ordered row comes back VERBATIM with no
      // write. Stop here and let the screen render the already-actioned state
      // (AC-13); re-approving is refused, not silently overwritten.
      if (row.status !== 'pending') return { channel: row.channel };
      return await runChannel(row, row.channel, true);
    } catch (e: any) {
      notifyBackendError('Approve & order', e);
      return null;
    } finally {
      set({ approvalBusy: false });
    }
  },

  markOrderApprovalOrdered: async () => {
    const prev = get().approval;
    if (!prev || prev.status === 'ordered') return;
    // Optimistic-then-revert (the one action in this slice that is optimistic:
    // it is a single local status flip with no external side effect).
    set({ approval: { ...prev, status: 'ordered' } });
    try {
      const updated = await db.advanceOrderApproval(prev.id, { status: 'ordered' });
      if (updated) set({ approval: updated });
    } catch (e: any) {
      set({ approval: prev });
      notifyBackendError('Mark ordered', e);
    }
  },

  receivePurchaseOrder: async (poId, lines) => {
    // Mint the client_uuid ONCE per receive event for idempotency (a network
    // retry inside the tracked call dedupes via the RPC's receive_client_uuid
    // check; mirrors submitInventoryCount). Deltas are ADDITIVE — `lines`
    // carry how much arrived THIS receive (the section prefills the
    // OUTSTANDING remainder), NOT the ordered total.
    // Spec 181 (C4): Hermes has no crypto.randomUUID — the shared helper
    // always returns a real v4 UUID (the RPC param is `uuid`-typed).
    const clientUuid = uuidv4();
    try {
      const result = await db.receivePurchaseOrder(poId, lines, clientUuid);
      if (!result) return null;
      // Refresh the lines cache (received_qty changed) + the PO list (status
      // flipped partial/received). Inventory (current_stock AND — spec 109 —
      // the new cost_per_unit/case_price on any changed-price line) + reorder
      // (per-vendor cost) ride the full store reload so the received quantity
      // AND the updated cost land in every surface (item editor read-only
      // cost/each, per-vendor card, reorder estimated_cost). No extra refresh
      // is needed for the cost change — it rides this existing chain.
      await get().loadPurchaseOrderLines(poId);
      await get().refreshPurchaseOrders();
      await get().loadFromSupabase();
      get().loadReorderSuggestions();
      // Surface the applied price changes so the section can toast the count
      // alongside the received toast (spec 109 §11/§12).
      return { status: result.status, priceChanges: result.priceChanges };
    } catch (e: any) {
      notifyBackendError('Receive purchase order', e);
      return null;
    }
  },

  closeShortPurchaseOrder: async (poId) => {
    try {
      const status = await db.closePurchaseOrderShort(poId);
      await get().refreshPurchaseOrders();
      get().loadReorderSuggestions();
      return status;
    } catch (e: any) {
      notifyBackendError('Close short purchase order', e);
      return null;
    }
  },

  cancelPurchaseOrder: async (poId) => {
    try {
      const status = await db.cancelPurchaseOrder(poId);
      await get().refreshPurchaseOrders();
      get().loadReorderSuggestions();
      return status;
    } catch (e: any) {
      notifyBackendError('Cancel purchase order', e);
      return null;
    }
  },

  sendPurchaseOrderEmail: async (poId) => {
    // Edge-function call via callEdgeFunction (CLAUDE.md — surfaces non-2xx as
    // a string `error`, never a silent success). The edge fn flips status→sent
    // server-side on a Resend 2xx; realtime + our refresh reflect it.
    const { error } = await callEdgeFunction('send-po-email', { poId });
    if (error) {
      notifyBackendError('Send purchase order', new Error(error));
      return false;
    }
    await get().refreshPurchaseOrders();
    return true;
  },

  markPurchaseOrderSentManually: async (poId) => {
    try {
      await db.markPurchaseOrderSent(poId);
      await get().refreshPurchaseOrders();
      return true;
    } catch (e: any) {
      notifyBackendError('Mark purchase order sent', e);
      return false;
    }
  },

  setTimezone: (tz) => {
    set({ timezone: tz });
  },

  toggleDarkMode: () => {
    const next = !get().darkMode;
    set({ darkMode: next });
    // Persist locally (web localStorage / native AsyncStorage) for instant
    // boot-time restore, plus push to profiles.dark_mode so it follows the
    // user across devices. Both writes are fire-and-forget — UI never waits.
    persistDarkModeLocal(next);
    const userId = get().currentUser?.id;
    if (userId) {
      supabase.from('profiles').update({ dark_mode: next }).eq('id', userId)
        .then(({ error }) => {
          if (error) console.warn('[Supabase] persist dark_mode:', error.message);
        });
    }
  },

  setDarkMode: (value) => {
    set({ darkMode: value });
  },

  // Spec 038 — chrome-language preference. Optimistic-then-revert via
  // notifyBackendError per architect §5. Mirrors setSidebarLayoutOverride
  // rather than the simpler toggleDarkMode pattern because language
  // errors are more user-visible — a user toggling and getting silent
  // failure would be confused on their next device.
  setLocale: (next) => {
    const prev = get().locale;
    if (prev === next) return;
    set({ locale: next });
    // Persist locally (web localStorage / native AsyncStorage) for
    // instant boot-time restore on the next reload.
    persistLocaleLocal(next);
    const userId = get().currentUser?.id;
    // Not logged in (e.g. login screen) — local-only, no DB write.
    if (!userId) return;
    db.saveLocale(userId, next).catch((e: any) => {
      set({ locale: prev });
      notifyBackendError('Save language', e);
    });
  },

  // Spec 038 — no-persist hydrator. Mirrors setDarkMode / hydrate-
  // SidebarLayoutOverride. Used by App.tsx after getSession() returns
  // to seed the store from the DB-stored value without round-tripping
  // it back to the column.
  hydrateLocale: (next) => {
    set({ locale: next });
  },

  // Spec 044 — no-persist brand-slice hydrator. Mirrors hydrateLocale.
  // App.tsx calls this BEFORE login() so the TitleBar's store-picker
  // prefix renders the right brand initials (e.g. `2P://towson`) on the
  // very first paint, instead of flashing `inv://towson` while the
  // setCurrentStore → loadFromSupabase chain finishes ~50-200 ms later.
  // The async refresh from loadFromSupabase overwrites with the same
  // brand row (visually a no-op); we just buy the first-paint frame.
  hydrateBrand: (brand) => {
    set({ brand });
  },

  // Spec 008: no-persist hydrator. Mirrors setDarkMode — used by the
  // App.tsx login-restore path to seed local state from the value just
  // read out of profiles.sidebar_layout. Avoids the redundant UPDATE
  // that the original (persisting) setter would have triggered.
  hydrateSidebarLayoutOverride: (override) => {
    set({ sidebarLayoutOverride: override });
  },

  // Spec 008: optimistic-then-revert per setDarkMode/addOrderScheduleEntry
  // precedent. `null` = reset to default (writes NULL to the column).
  // `produceOverride` (frontend) returns null for "no changes" so an
  // empty edit-mode session never writes a spurious override.
  // Used by edit-mode DONE / reset paths in InventoryDesktopLayout.tsx.
  // For login-restore (no DB write), use hydrateSidebarLayoutOverride.
  setSidebarLayoutOverride: (override) => {
    const prev = get().sidebarLayoutOverride;
    set({ sidebarLayoutOverride: override });
    const userId = get().currentUser?.id;
    // Not logged in (e.g. legacy/demo mode) — local-only, no persistence.
    if (!userId) return;
    db.saveSidebarLayout(userId, override).catch((e: any) => {
      set({ sidebarLayoutOverride: prev });
      notifyBackendError('Save sidebar layout', e);
    });
  },

  // Notifications — optimistic in-memory write, then persist to Supabase so the
  // bell-icon history survives across devices. Cron-generated rows come in via
  // loadFromSupabase.
  addNotification: (message) => {
    const localId = `notif-${Date.now()}`;
    const notif: AppNotification = { id: localId, message, timestamp: new Date().toISOString(), read: false };
    set((s) => ({ notifications: [notif, ...s.notifications] }));
    const userId = get().currentUser?.id;
    if (!userId) return;
    db.createNotification(userId, message).then((serverId) => {
      if (!serverId) return;
      // Replace the local temp id with the server id so subsequent reads/marks
      // target the right row.
      set((s) => ({
        notifications: s.notifications.map((n) => n.id === localId ? { ...n, id: serverId } : n),
      }));
    }).catch((e: any) => console.warn('[Supabase] addNotification:', e?.message || e));
  },
  markNotificationRead: (id) => {
    set((s) => ({ notifications: s.notifications.map((n) => n.id === id ? { ...n, read: true } : n) }));
    // Only persist server-side if this looks like a server id (uuid), not a
    // local `notif-<timestamp>` id that hasn't round-tripped yet.
    if (id && !id.startsWith('notif-')) {
      db.markNotificationReadDb(id).catch((e: any) => console.warn('[Supabase] markNotificationRead:', e?.message || e));
    }
  },
  clearNotifications: () => {
    // Mark all as read rather than delete, so history stays in the DB.
    set((s) => ({ notifications: s.notifications.map((n) => ({ ...n, read: true })) }));
    const userId = get().currentUser?.id;
    if (userId) {
      db.clearNotificationsDb(userId).catch((e: any) => console.warn('[Supabase] clearNotifications:', e?.message || e));
    }
  },

  // Spec 120 — submission notification feed (Cmd UI bell). The feed read is
  // a plain fetch (not optimistic); the badge count comes from a dedicated
  // RPC anti-join so it stays correct even when the 50-row feed is capped.
  loadSubmissionNotifications: async () => {
    const [rows, count] = await Promise.all([
      db.fetchAdminNotifications(),
      db.fetchUnreadNotificationCount(),
    ]);
    set({ submissionNotifications: rows, submissionUnreadCount: count });
  },

  // Optimistic-then-revert: flip read locally + decrement the badge, then
  // persist. On failure restore the flag + count and surface the error.
  markSubmissionNotificationRead: (id) => {
    const prev = get().submissionNotifications;
    const target = prev.find((n) => n.id === id);
    if (!target || target.read) return; // already read → idempotent no-op
    set((s) => ({
      submissionNotifications: s.submissionNotifications.map((n) =>
        n.id === id ? { ...n, read: true } : n,
      ),
      submissionUnreadCount: Math.max(0, s.submissionUnreadCount - 1),
    }));
    db.markNotificationRead(id).catch((e: any) => {
      set((s) => ({
        submissionNotifications: s.submissionNotifications.map((n) =>
          n.id === id ? { ...n, read: false } : n,
        ),
        submissionUnreadCount: s.submissionUnreadCount + 1,
      }));
      notifyBackendError('Mark notification read', e);
    });
  },

  // Spec 180 §7.4 — bulk optimistic-then-revert for an EOD pop-up group.
  // Flip the unread rows present in the feed + decrement the badge by that
  // many, then persist ALL ids (present or not). On success, if any id was
  // absent from the feed (realtime raced the refetch, or the row is outside
  // the 50-row cap) reload to reconcile the badge. On failure restore exactly
  // the rows flipped + the count.
  markSubmissionNotificationsRead: (ids) => {
    if (ids.length === 0) return;
    const idSet = new Set(ids);
    const feed = get().submissionNotifications;
    const present = new Set(feed.filter((n) => idSet.has(n.id)).map((n) => n.id));
    const flipped = new Set(feed.filter((n) => idSet.has(n.id) && !n.read).map((n) => n.id));
    const anyAbsent = ids.some((id) => !present.has(id));
    if (flipped.size > 0) {
      set((s) => ({
        submissionNotifications: s.submissionNotifications.map((n) =>
          flipped.has(n.id) ? { ...n, read: true } : n,
        ),
        submissionUnreadCount: Math.max(0, s.submissionUnreadCount - flipped.size),
      }));
    }
    // Two-arg `then` so a failure in the reconcile reload can never trigger
    // the mark-read revert (the write itself succeeded).
    db.markNotificationsRead(ids).then(
      () => {
        if (anyAbsent) {
          get().loadSubmissionNotifications().catch((e: any) =>
            console.warn('[Supabase] markSubmissionNotificationsRead reload:', e?.message || e),
          );
        }
      },
      (e: any) => {
        if (flipped.size > 0) {
          set((s) => ({
            submissionNotifications: s.submissionNotifications.map((n) =>
              flipped.has(n.id) ? { ...n, read: false } : n,
            ),
            submissionUnreadCount: s.submissionUnreadCount + flipped.size,
          }));
        }
        notifyBackendError('Mark notifications read', e);
      },
    );
  },

  // Optimistic mark-all: flip every row read + zero the badge, then persist
  // via the RPC. On failure restore the prior feed + count.
  markAllSubmissionNotificationsRead: () => {
    const prevRows = get().submissionNotifications;
    const prevCount = get().submissionUnreadCount;
    if (prevCount === 0 && prevRows.every((n) => n.read)) return;
    set((s) => ({
      submissionNotifications: s.submissionNotifications.map((n) => ({ ...n, read: true })),
      submissionUnreadCount: 0,
    }));
    db.markAllNotificationsRead().catch((e: any) => {
      set({ submissionNotifications: prevRows, submissionUnreadCount: prevCount });
      notifyBackendError('Mark all notifications read', e);
    });
  },

  // Audit — write only to Supabase, loaded on next refresh via loadFromSupabase
  addAuditEvent: (event) => {
    db.addAuditEvent(event).catch((e: any) => console.warn('[Supabase]', e?.message || e));
  },

  // Phase 12f — saved reports
  addReportDefinition: (rep) => {
    const tempId = makeId('rep', Date.now());
    const optimistic: ReportDefinition = {
      ...rep,
      id: tempId,
      createdAt: new Date().toISOString(),
    };
    set((s) => ({ savedReports: [optimistic, ...(s.savedReports || [])] }));
    db.createReportDefinition(rep)
      .then((saved) => {
        if (!saved) return;
        set((s) => ({
          savedReports: (s.savedReports || []).map((r) => (r.id === tempId ? saved : r)),
        }));
      })
      .catch((e: any) => {
        set((s) => ({ savedReports: (s.savedReports || []).filter((r) => r.id !== tempId) }));
        notifyBackendError('Save report', e);
      });
  },

  deleteReportDefinition: (id) => {
    const prev = (get().savedReports || []).find((r) => r.id === id);
    set((s) => ({ savedReports: (s.savedReports || []).filter((r) => r.id !== id) }));
    db.deleteReportDefinition(id).catch((e: any) => {
      if (prev) set((s) => ({ savedReports: [...(s.savedReports || []), prev] }));
      notifyBackendError('Delete report', e);
    });
  },

  // Spec 016 — report runs (lazy-loaded)
  runReport: (definitionId, overrideParams) => {
    const def = (get().savedReports || []).find((r) => r.id === definitionId);
    if (!def) return;
    // Snapshot the previous run (if any) BEFORE the optimistic write so an
    // RLS-rejected retry can restore the last-good row instead of leaving
    // the detail frame stuck in "No runs yet". Mirror of the pattern in
    // `deleteReportDefinition` above. Spec 016 follow-up — closes
    // code-reviewer Should-fix #4.
    const prev = (get().reportRuns || {})[definitionId] ?? null;
    // Spec 017 (REPORTS-2) — merge override over saved params for this
    // run only. The merged object travels to the optimistic display row,
    // the dispatcher RPC, AND the persisted `report_runs.params` so the
    // audit trail reflects what was actually computed. `def.params` is
    // left untouched so the saved definition is preserved.
    const mergedParams: Record<string, unknown> = overrideParams
      ? { ...(def.params || {}), ...overrideParams }
      : (def.params || {});
    const optimistic: ReportRun = {
      id: `run-pending-${Date.now()}`,
      definitionId,
      templateId: def.templateId,
      storeId: def.storeId,
      params: mergedParams,
      output: null,
      status: 'pending',
      errorMessage: null,
      ranAt: new Date().toISOString(),
      // `ranBy` here is purely for the optimistic display row — it does
      // NOT travel to the server. The persisted `ran_by` value is set by
      // the column's `default auth.uid()` (spec 016 follow-up migration
      // `20260510130000_report_runs_consistency.sql`).
      ranBy: get().currentUser?.id || null,
    };
    set((s) => ({
      reportRuns: { ...(s.reportRuns || {}), [definitionId]: optimistic },
    }));

    db.runReport({
      definitionId,
      templateId: def.templateId,
      storeId: def.storeId,
      params: def.params || {},
      overrideParams,
    })
      .then((saved) => {
        set((s) => ({
          reportRuns: { ...(s.reportRuns || {}), [definitionId]: saved },
        }));
      })
      .catch((e: any) => {
        set((s) => {
          const next = { ...(s.reportRuns || {}) };
          if (prev) {
            next[definitionId] = prev;
          } else {
            delete next[definitionId];
          }
          return { reportRuns: next };
        });
        notifyBackendError('Run report', e);
      });
  },

  loadLatestRun: async (definitionId) => {
    try {
      const row = await db.fetchLatestRun({ definitionId });
      if (row) {
        set((s) => ({
          reportRuns: { ...(s.reportRuns || {}), [definitionId]: row },
        }));
      }
    } catch (e: any) {
      console.warn('[Supabase] loadLatestRun:', e?.message || e);
    }
  },

  // Spec 021 — lazy-load the reorder envelope for currentStore. Reads via
  // `db.fetchReorderSuggestions` which calls the `report_reorder_list`
  // RPC. Error path mirrors `loadLatestRun` (console.warn + in-state
  // error) — surfacing as a toast on a section open would be noisy, so
  // the section renders its own error pane.
  //
  // Spec 175 — `storeId` is captured at call start and recorded as
  // `reorderStoreId` in the SAME write as the payload (R2: the store the
  // payload belongs to, not `currentStore` at completion). The generation bump
  // sits after the guard (an early return starts no request, so it must not
  // invalidate a pending silent refresh) and before the first await (AC-10's
  // "started after" is call-time order).
  //
  // Spec 176 R-1 — a result for a store the user has since left is DROPPED on
  // BOTH settle paths: no `reorderPayload` / `reorderStoreId` / `reorderError`
  // write (it would render the old store's lines under the new one, and an
  // export would then file them under the new store). The check is a
  // synchronous `get()` right before each write (the `loadLastOrderContext`
  // posture). A dropped call resets `reorderLoading` only while it is still
  // the newest FOREGROUND request (D-2, `latestForegroundReorderGen`): it never
  // cancels a newer foreground spinner, and a newer silent refresh cannot
  // strand it `true`. Never dropped on generation alone — silent refreshes
  // bump `reorderRequestGen` too, so a current-store result always lands.
  loadReorderSuggestions: async (asOfDate) => {
    const storeId = get().currentStore?.id;
    if (!storeId) return;
    const gen = ++reorderRequestGen;
    latestForegroundReorderGen = gen;
    set({ reorderLoading: true, reorderError: null });
    try {
      const payload = await db.fetchReorderSuggestions(storeId, asOfDate);
      if (get().currentStore?.id !== storeId) {
        if (gen === latestForegroundReorderGen) set({ reorderLoading: false });
        return;
      }
      set({ reorderPayload: payload, reorderStoreId: storeId, reorderLoading: false, reorderError: null });
    } catch (e: any) {
      const message = e?.message || String(e);
      console.warn('[Supabase] loadReorderSuggestions:', message);
      if (get().currentStore?.id !== storeId) {
        if (gen === latestForegroundReorderGen) set({ reorderLoading: false });
        return;
      }
      set({ reorderLoading: false, reorderError: message });
    }
  },

  // Spec 151 — lazy-load the last-order context for the vendors on screen.
  // Separate from `loadReorderSuggestions` (which is NOT modified) so the
  // annotation has its OWN failure domain: a slow or broken context read can
  // never take the order list with it (AC-17).
  //
  // No loading flag by design — a boolean the UI never reads is dead state;
  // `null` already means "nothing to render". No toast and no error slice by
  // design either (AC-17): failure degrades to `null`, and the screen renders
  // exactly as it did before this spec.
  loadLastOrderContext: async (vendorIds, asOfDate) => {
    const storeId = get().currentStore?.id;
    if (!storeId || storeId === '__all__' || !vendorIds.length) {
      // Loaded-and-empty, not "unloaded": there is genuinely nothing to
      // annotate, so the cards may honestly show AC-9's empty state.
      set({ lastOrderContext: {} });
      return;
    }
    // Spec 175 (security L1) — the context is vendor-keyed with no store
    // tag, so a read issued for a store the user has since switched away from
    // must not land: it would render that store's quantities against the
    // current store's lines for any shared vendor, and a same-store reload no
    // longer clears it. Dropped on BOTH settle paths — a late failure must not
    // null the current store's context either.
    try {
      const context = await db.fetchLastOrderContext(storeId, vendorIds, asOfDate);
      if (get().currentStore?.id !== storeId) return;
      set({ lastOrderContext: context });
    } catch (e: any) {
      console.warn('[Supabase] loadLastOrderContext:', e?.message || e);
      if (get().currentStore?.id !== storeId) return;
      // Back to NOT LOADED — the surfaces render no context at all rather than
      // claiming "no prior order on record" (which would be a lie).
      set({ lastOrderContext: null });
    }
  },

  // Spec 060 — load server-computed per-recipe capacity for the
  // active store. Called fire-and-forget by `loadFromSupabase`. Reduces
  // the array → keyed object so the inline badge in `RecipesSection`
  // can do O(1) lookups by recipeId.
  //
  // The `__all__` super-admin view skips this load (capacity is
  // per-store; cross-store rollup is out of scope per spec).
  //
  // No optimistic behavior — this is a pure read. On error, we wipe
  // the slice to `{}` (so the badge degrades to "render nothing"
  // rather than showing stale numbers from a prior store) and toast
  // via `notifyBackendError`.
  loadMenuCapacity: async (storeId) => {
    const sid = storeId || get().currentStore?.id;
    if (!sid || sid === '__all__') return;
    try {
      const rows = await db.fetchMenuCapacity(sid);
      const keyed: Record<string, MenuCapacityRow> = {};
      for (const r of rows) {
        if (r.recipeId) keyed[r.recipeId] = r;
      }
      set({ menuCapacity: keyed });
    } catch (e: any) {
      set({ menuCapacity: {} });
      notifyBackendError('Load menu capacity', e);
    }
  },

  // Spec 160 — per-(store, item) last-counted map for the admin Inventory
  // column. One `items_last_counted` RPC per store view; the array is reduced
  // to a keyed object so the table cell does an O(1) lookup by item id.
  //
  // The `__all__` super-admin view skips this load: last-counted is per-store
  // by definition and `storeInventory` is empty there anyway (mirrors
  // `loadMenuCapacity`'s bail).
  //
  // No optimistic behavior — this is a pure read with no write path, so there
  // is nothing to revert. The error branch is the deliberate degrade decision:
  // we do NOT fall back to an empty-but-loaded map (every cell would then read
  // as "never counted", which is actively false) and we do NOT keep the
  // previous store's values. We stay NOT LOADED, so the cells render the
  // neutral `—` placeholder until the next reload, and we fire exactly one
  // `notifyBackendError` toast so the operator knows the column is unavailable
  // rather than assuming a column of dashes is the truth.
  loadItemsLastCounted: async (storeId) => {
    const sid = storeId || get().currentStore?.id;
    if (!sid || sid === '__all__') return;
    try {
      const rows = await db.fetchItemsLastCounted(sid);
      const keyed: Record<string, string | null> = {};
      for (const r of rows) {
        if (r.itemId) keyed[r.itemId] = r.lastCountedAt;
      }
      set({
        lastCountedByItem: keyed,
        lastCountedStoreId: sid,
        lastCountedLoaded: true,
      });
    } catch (e: any) {
      set({
        lastCountedByItem: {},
        lastCountedStoreId: null,
        lastCountedLoaded: false,
      });
      notifyBackendError('Load last counted', e);
    }
  },

  // Computed
  getLowStockItems: () => {
    return get().inventory.filter((item) => {
      const status = get().getItemStatus(item);
      return status === 'low' || status === 'out';
    });
  },

  getInventoryValue: () => {
    // Spec 104 (OQ-5) — `costPerUnit` is per-EACH; `currentStock` stays in
    // COUNTED units. Bridge with `× subUnitSize` (unconditional per option (b))
    // so stock value = current_stock × sub_unit_size × perEachCost ≡ today's
    // value. subUnitSize defaults to 1 → no-op for each-tracked items.
    return get().inventory.reduce(
      (sum, item) => sum + item.currentStock * item.costPerUnit * (item.subUnitSize || 1),
      0
    );
  },

  // Resolve a prep_recipes id to the current version of its lineage. Recipes
  // and sub-recipes may reference an older version (is_current=false) created
  // before a version bump; without this walk, downstream cost calc finds
  // nothing and returns $0. Walks descendants via parent_id with a cycle
  // guard. Returns the original prep if no descendants exist (orphaned
  // chains still get the historical record rather than nothing).
  getPrepRecipe: (prepRecipeId) => {
    const all = get().prepRecipes;
    const visited = new Set<string>();
    let cur = all.find((p) => p.id === prepRecipeId);
    if (!cur) return undefined;
    while (cur.isCurrent === false && !visited.has(cur.id)) {
      visited.add(cur.id);
      const child = all.find((p) => p.parentId === cur!.id);
      if (!child) break;
      cur = child;
    }
    return cur;
  },

  // Prep recipe cost = sum of ingredient costs (supports sub-recipes with cycle guard)
  getPrepRecipeCost: (prepRecipeId) => {
    const calcCost = (id: string, visited: Set<string>): number => {
      if (visited.has(id)) return 0; // cycle detected
      visited.add(id);
      const prep = get().getPrepRecipe(id);
      if (!prep) return 0;
      const allConversions = get().ingredientConversions || [];
      return prep.ingredients.reduce((sum, ing) => {
        const isSubRecipe = (ing.type || 'raw') === 'prep';
        if (isSubRecipe) {
          const subRecipe = get().getPrepRecipe(ing.itemId);
          if (!subRecipe) return sum;
          const subCost = calcCost(subRecipe.id, new Set(visited));
          const subYield = subRecipe.yieldQuantity || 1;
          const costPerUnit = subYield > 0 ? subCost / subYield : 0;
          const factor = getConversionFactor(ing.unit, subRecipe.yieldUnit);
          const convertedQty = factor !== null ? ing.quantity * factor : ing.quantity;
          return sum + costPerUnit * convertedQty;
        }
        // Raw ingredient — delegate to shared helper (single source of truth)
        return sum + get().getIngredientLineCost(ing);
      }, 0);
    };
    return calcCost(prepRecipeId, new Set());
  },

  // Cost per yield unit (e.g., cost per lb of marinated chicken).
  // Trusts the user-entered yieldQuantity — that's the cooked / drained net
  // yield that the cost should be amortized across. For preps with cook /
  // drain loss (e.g. marinade chicken: 2kg input → 1.5kg cooked), dividing
  // by the input ingredient sum understates per-unit cost. Falls back to a
  // live recompute only when yieldQuantity is missing (legacy data) so
  // unmigrated rows still produce a non-zero number.
  getPrepRecipeCostPerUnit: (prepRecipeId) => {
    const prep = get().getPrepRecipe(prepRecipeId);
    if (!prep) return 0;
    const totalCost = get().getPrepRecipeCost(prep.id);
    if (prep.yieldQuantity && prep.yieldQuantity > 0) {
      return totalCost / prep.yieldQuantity;
    }
    // Legacy fallback — yieldQuantity was never set. Sum ingredient base
    // quantities and convert to a friendly display unit.
    let yG = 0, yF = 0;
    for (const ing of prep.ingredients) {
      const b = smartToBase(ing.quantity, ing.unit);
      if (b.unit === 'fl_oz') yF += b.quantity; else yG += b.quantity;
    }
    let yieldQty = 0;
    if (prep.ingredients.length > 0) {
      if (yF > 0 && yG === 0) {
        yieldQty = yF >= 128 ? yF / 128 : yF >= 32 ? yF / 32 : yF;
      } else if (yG > 0 && yF === 0) {
        yieldQty = yG >= 453.592 ? yG / 453.592 : yG >= 28.35 ? yG / 28.3495 : yG;
      } else {
        const t = yG + yF * 29.5735;
        yieldQty = t >= 453.592 ? t / 453.592 : t;
      }
    }
    if (yieldQty === 0) return 0;
    console.warn(`[prep] using live-recomputed yield for "${prep.name}" — set yield_quantity for accurate cost-per-unit`);
    return totalCost / yieldQty;
  },

  // Shared helper: calculate cost of a single raw ingredient line item.
  //
  // Spec 104 — `costPerUnit` is now the per-EACH (smallest-unit) cost, not the
  // per-counted-unit cost. The recipe line cost must stay numerically UNCHANGED
  // across the basis flip (governing constraint). Per the invariant (★):
  //   cost_old(per counted unit) = costPerUnit(per each) × subUnitSize.
  // So every branch that used to consume a per-counted-unit cost gets ONE
  // `× subUnitSize` (the "bridge") on the per-each side of (★); the branch that
  // used to divide the recipe qty INTO counted units drops that second divide
  // instead (the removed `/ subUnitSize` and the added `× subUnitSize` cancel).
  // subUnitSize defaults to 1, so for an item whose tracking unit IS the
  // smallest unit every bridge is a self-evident no-op.
  getIngredientLineCost: (ing) => {
    // After the catalog refactor `ing.itemId` is a catalog id. Resolve to
    // the CURRENT STORE's per-store inventory_items row to get
    // cost_per_unit / vendor / case packing.
    const storeId = get().currentStore?.id;
    const item =
      get().inventory.find((i) => i.catalogId === ing.itemId && i.storeId === storeId) ||
      get().inventory.find((i) => i.id === ing.itemId) || // legacy item_id callers
      get().inventory.find((i) => i.name.toLowerCase() === (ing.itemName || '').toLowerCase() && i.storeId === storeId);
    if (!item) return 0;
    const subUnitSize = item.subUnitSize || 1;
    // Short-circuit: recipe uses the counted unit directly (e.g. 1 each, 2 bags).
    // `costPerUnit` is per-each, so "1 counted unit" costs `costPerUnit ×
    // subUnitSize` (= cost_old). For an each-tracked item subUnitSize = 1, so
    // "1 each" correctly costs one per-each unit.
    if (ing.unit === item.unit) return item.costPerUnit * ing.quantity * subUnitSize;
    // Standard conversion: recipe unit → sub-unit. Cost the sub-unit quantity
    // directly at the per-each cost — NO second divide into counted units. Per
    // (★) `costPerUnit(each) × qtyInSubUnit` equals the old
    // `costPerUnit_old × (qtyInSubUnit / subUnitSize)`, so the dollar is unchanged.
    const toSubUnit = item.subUnitUnit ? getConversionFactor(ing.unit, item.subUnitUnit) : null;
    if (toSubUnit !== null) return item.costPerUnit * ing.quantity * toSubUnit;
    // Standard conversion into the COUNTED unit (no sub-unit, or the recipe unit
    // can't reach it — e.g. an item counted in lbs with an 'each' sub-unit,
    // used in a recipe in oz). The quantity is now in counted units, so it
    // needs the same `× subUnitSize` bridge as the short-circuit above
    // (spec 213; before it, this path under-costed by subUnitSize).
    const toCounted = getConversionFactor(ing.unit, item.unit);
    if (toCounted !== null) return item.costPerUnit * ing.quantity * toCounted * subUnitSize;
    // Fallback: ingredient_conversions for abstract units (e.g. 1 each = 400g).
    // Conversions live at brand level now (keyed by catalog id).
    // `conversionFactor` is sub-units-per-abstract-unit; `costPerUnit` is
    // per-each, so bridge it to per-counted-unit (× subUnitSize) BEFORE dividing
    // by the factor — otherwise the sub-unit axis is double-counted.
    const allConversions = get().ingredientConversions || [];
    const conv = allConversions.find((c: any) =>
      c.inventoryItemId === item.catalogId || c.inventoryItemId === item.id);
    if (conv && conv.conversionFactor > 0) {
      const costPerBase = (item.costPerUnit * subUnitSize) / conv.conversionFactor;
      const base = smartToBase(ing.quantity, ing.unit);
      return costPerBase * base.quantity;
    }
    return 0;
  },

  // Menu recipe cost = raw ingredients + prep recipe portions
  getRecipeCost: (recipeId) => {
    const recipe = get().recipes.find((r) => r.id === recipeId);
    if (!recipe) return 0;

    const rawCost = recipe.ingredients.reduce((sum, ing) => sum + get().getIngredientLineCost(ing), 0);

    const prepCost = (recipe.prepItems || []).reduce((sum, prep) => {
      const subRecipe = get().getPrepRecipe(prep.prepRecipeId);
      if (!subRecipe) return sum;
      const costPerUnit = get().getPrepRecipeCostPerUnit(subRecipe.id);
      const factor = getConversionFactor(prep.unit, subRecipe.yieldUnit);
      const convertedQty = factor !== null ? prep.quantity * factor : prep.quantity;
      return sum + costPerUnit * convertedQty;
    }, 0);

    return rawCost + prepCost;
  },

  getRecipeFoodCostPct: (recipeId) => {
    const recipe = get().recipes.find((r) => r.id === recipeId);
    if (!recipe || recipe.sellPrice === 0) return 0;
    const cost = get().getRecipeCost(recipeId);
    return (cost / recipe.sellPrice) * 100;
  },
}));

// src/screens/staff/screens/EODCount.tsx — the EOD count screen.
//
// Spec 062 §B5 + §B6 + §B7. Header (store + today's date), vendor
// switcher (only if today's order_schedule lists >1 vendor),
// scrollable item list whose count wells open a keypad bottom sheet
// (spec 141 — replaced the inline decimal-pad inputs), submit button,
// pre-fill banner from any existing submission for
// (active_store_id, today, selected_vendor_id).
//
// Vendor logic: spec 062's "vendor_day_filter" is the order_schedule
// table from spec 007 — rows at (store_id, day_of_week, vendor_id) for
// today's weekday. We query directly.
//
// Date is captured at SUBMIT time, not mount time (§11 risk (c)):
// EODCount reads the today_iso string in onSubmit, not at first
// render.

import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react';
import {
  ActivityIndicator,
  FlatList,
  Pressable,
  ScrollView,
  StyleSheet,
  Text,
  View,
} from 'react-native';
import Toast from 'react-native-toast-message';
import { SafeAreaView } from 'react-native-safe-area-context';
import { Banner } from '../components/Banner';
import { Button } from '../components/Button';
import { Input } from '../components/Input';
import { SettingsGear } from '../components/SettingsGear';
import { HelpButton } from '../components/HelpButton';
import { AppReloadButton } from '../components/AppReloadButton';
import { NotificationReminderBanner } from '../components/NotificationReminderBanner';
import { QueueIndicator } from '../components/QueueIndicator';
import { CountOrderDragList } from '../components/CountOrderDragList';
import { StaffEodCountRow } from './eod/StaffEodCountRow';
import { StaffKeypadSheet } from './eod/StaffKeypadSheet';
import { StaffNextVendorSheet, type NextVendorOutcome } from './eod/StaffNextVendorSheet';
import { supabase } from '../../../lib/supabase';
import { notifyBackendError } from '../lib/notifyBackendError';
import {
  applyCountOrder,
  firstUncounted,
  fetchCountOrder,
  saveCountOrder,
  resetCountOrder,
} from '../lib/countOrder';
import { appendKeypadDigit, activeFieldFor, advanceUncounted, clampActiveField } from '../lib/eodKeypad';
import {
  effectiveEodCountMode,
  eodTotal,
  normalizeEodCountMode,
  type EodCountMode,
} from '../lib/eodCountMode';
import {
  eodRowCounted,
  eodRowEntryValues,
  eodSetNoNeed,
  eodToggleNoNeed,
  type EodRowState,
} from '../lib/eodNoNeed';
import { todayIso } from '../lib/date';
import { fetchYesterdayIncomplete } from '../lib/yesterdayStatus';
import { fetchSubmittedVendorIds } from '../lib/submittedStatus';
import { nextUncountedVendor } from '../lib/nextVendor';
import { fetchUpdatedItemIds } from '../lib/itemsUpdated';
import { fetchBorrowSources } from '../lib/borrowSources';
import {
  borrowedEntryCopy,
  deriveBorrowedEntries,
  entrySeed,
  stockMismatchIds,
} from '../lib/borrowedEntries';
import { fetchCurrentStock } from '../lib/stockCheck';
import { currentStaffUserId, useStaffStore } from '../store/useStaffStore';
import { useEodSubmit } from '../hooks/useEodSubmit';
import { t, useI18n } from '../i18n';
import { getLocalizedName } from '../../../i18n/localizedName';
import { matchesQuery } from '../../../i18n/matchesQuery';
import type { LocalizedNames } from '../../../types';
import { useStaffColors, useStaffTokens, type StaffTokens } from '../theme';
import type {
  BorrowedEntry,
  EodEntry,
  EodItem,
  ExistingSubmission,
  ServerEodSource,
  Vendor,
} from '../lib/types';

const WEEKDAYS = [
  'Sunday',
  'Monday',
  'Tuesday',
  'Wednesday',
  'Thursday',
  'Friday',
  'Saturday',
];

function todayWeekday(d = new Date()): string {
  return WEEKDAYS[d.getDay()];
}

// Takes a `t` so the caller can pass the reactive `useI18n()` t (spec
// 099) — the header label must re-translate when the locale changes. The
// `key` selects the Today vs Yesterday prefix (a late/back-dated count
// shows "Yesterday · …" rather than "Today · …").
function todayHeaderLabel(
  tt: typeof t,
  d = new Date(),
  key: string = 'eod.header.today',
): string {
  const weekday = d.toLocaleDateString('en-US', { weekday: 'short' });
  const monthDay = d.toLocaleDateString('en-US', { month: 'short', day: 'numeric' });
  return tt(key, { weekday, monthDay });
}

function submittedAtHHMM(iso: string): string {
  try {
    const d = new Date(iso);
    return d.toLocaleTimeString('en-US', { hour: 'numeric', minute: '2-digit' });
  } catch {
    return iso;
  }
}

// ── data fetch helpers ───────────────────────────────────────────

async function fetchVendorsForToday(
  storeId: string,
  dayOfWeek: string,
): Promise<Vendor[]> {
  // order_schedule has (store_id, day_of_week, vendor_id, vendor_name).
  // Read schedule rows; join the vendors table to get the canonical
  // name (vendor_name on order_schedule is a denormalized snapshot).
  const { data, error } = await supabase
    .from('order_schedule')
    .select('vendor_id, vendor_name, vendor:vendors(id, name)')
    .eq('store_id', storeId)
    .eq('day_of_week', dayOfWeek);
  if (error) throw error;
  type Row = {
    vendor_id: string | null;
    vendor_name: string | null;
    vendor: { id: string; name: string } | { id: string; name: string }[] | null;
  };
  const rows = (data ?? []) as Row[];
  const out: Vendor[] = [];
  const seen = new Set<string>();
  for (const r of rows) {
    const v = Array.isArray(r.vendor) ? r.vendor[0] : r.vendor;
    const id = v?.id ?? r.vendor_id;
    const name = v?.name ?? r.vendor_name ?? '';
    if (!id || seen.has(id)) continue;
    seen.add(id);
    out.push({ id, name });
  }
  return out;
}

async function fetchItemsForVendor(
  storeId: string,
  vendorId: string,
): Promise<EodItem[]> {
  // Spec 102 (§6d) — items the vendor can be counted under are now defined
  // by the `item_vendors` junction (a shared item links to N vendors), NOT
  // the single `inventory_items.vendor_id` scalar. Query item_vendors for
  // this vendor, embedding the inventory item (inner-joined so only this
  // store's items come back) + its catalog row for the canonical display
  // name + unit + units-per-case (`case_qty`) the Cases input converts with
  // (spec 086). A shared item assigned to this scheduled vendor now returns
  // here (AC-E); the shared on-hand is reconciled server-side by
  // staff_submit_eod's junction-membership write (§5b).
  const { data, error } = await supabase
    .from('item_vendors')
    .select(
      'vendor_id, item:inventory_items!inner(id, store_id, catalog:catalog_ingredients(name, unit, case_qty, i18n_names, image_path, eod_count_mode))',
    )
    .eq('vendor_id', vendorId)
    .eq('item.store_id', storeId)
    .order('item_id', { ascending: true });
  if (error) throw error;
  type CatalogRow = {
    name: string | null;
    unit: string | null;
    case_qty: number | string | null;
    i18n_names: LocalizedNames | null;
    // Spec 127 — brand-level photo object path (nullable).
    image_path: string | null;
    // Spec 171 — brand-level EOD count mode (NOT NULL in the DB; typed
    // nullable so a pre-migration DB / partial fixture normalizes to default).
    eod_count_mode?: string | null;
  };
  type ItemRow = {
    id: string;
    store_id: string | null;
    catalog: CatalogRow | CatalogRow[] | null;
  };
  type Row = {
    vendor_id: string | null;
    item: ItemRow | ItemRow[] | null;
  };
  const rows = (data ?? []) as Row[];
  return rows.flatMap((r) => {
    const item = Array.isArray(r.item) ? r.item[0] : r.item;
    if (!item) return [];
    const c = Array.isArray(item.catalog) ? item.catalog[0] : item.catalog;
    return [
      {
        // `id` is the inventory item id (unchanged shape); `vendorId` is the
        // selected (scheduled) vendor from the junction row.
        id: item.id,
        vendorId: r.vendor_id,
        name: c?.name ?? '',
        unit: c?.unit ?? '',
        // Preserve null (the admin collapses to 1 at hydration; we keep
        // the distinction and apply `|| 1` at the conversion site).
        caseQty: c?.case_qty == null ? null : Number(c.case_qty),
        // Per-locale name overrides — null/missing → undefined so
        // getLocalizedName falls back to the English `name`.
        i18nNames: c?.i18n_names ?? undefined,
        // Spec 127 — brand-level photo path; null → placeholder thumbnail.
        imagePath: c?.image_path ?? null,
        // Spec 171 (AC-15) — STORED mode; unknown/missing → 'cases_and_units'.
        // Inert when caseQty <= 1 (resolved via effectiveEodCountMode).
        eodCountMode: normalizeEodCountMode(c?.eod_count_mode),
      },
    ];
  });
}

async function fetchExistingSubmission(
  storeId: string,
  dateIso: string,
  vendorId: string,
): Promise<ExistingSubmission | null> {
  const { data, error } = await supabase
    .from('eod_submissions')
    .select(
      'id, submitted_at, eod_entries(item_id, actual_remaining, actual_remaining_cases, actual_remaining_each, no_need)',
    )
    .eq('store_id', storeId)
    .eq('date', dateIso)
    .eq('vendor_id', vendorId)
    .maybeSingle();
  if (error) {
    // maybeSingle returns 406 if >1 rows match — log and treat as
    // no-existing.
    if ((error as { code?: string }).code === 'PGRST116') return null;
    throw error;
  }
  if (!data) return null;
  type EntryRow = {
    item_id: string;
    actual_remaining: number | string | null;
    actual_remaining_cases: number | string | null;
    actual_remaining_each: number | string | null;
    // Spec 172 (§3.5) — NOT NULL DEFAULT false in the DB; nullable here only
    // for defensive reads.
    no_need: boolean | null;
  };
  type Row = {
    id: string;
    submitted_at: string;
    eod_entries: EntryRow[];
  };
  const row = data as Row;
  // Map straight to the new 3-field shape. The legacy-row fallback
  // (units ← actual_remaining when actual_remaining_each is NULL) is
  // applied at the SCREEN seed step (per OQ-4), not here, so this stays
  // a faithful read of what the DB holds.
  // Spec 172 (§3.5) — a NO NEED row maps to a null total (never 0) plus
  // `no_need: true`; non-NO-NEED rows are unchanged (no `no_need` key).
  const entries: EodEntry[] = (row.eod_entries ?? []).map((e) => ({
    item_id: e.item_id,
    actual_remaining: e.no_need
      ? null
      : e.actual_remaining == null
        ? 0
        : Number(e.actual_remaining),
    actual_remaining_cases:
      e.actual_remaining_cases == null ? null : Number(e.actual_remaining_cases),
    actual_remaining_each:
      e.actual_remaining_each == null ? null : Number(e.actual_remaining_each),
    ...(e.no_need ? { no_need: true as const } : {}),
  }));
  return {
    submission_id: row.id,
    submitted_at: row.submitted_at,
    entries,
  };
}

// ── screen ───────────────────────────────────────────────────────

// Spec 208 §1 — the open post-submit prompt, scoped to the (store, count date)
// it was raised in. The target vendor is not stored; it is derived at render.
type PostSubmitPrompt = {
  submittedVendorId: string;
  storeId: string;
  countIso: string;
  outcome: NextVendorOutcome;
  skippedCount?: number;
};

export function EODCount() {
  const c = useStaffColors();
  const T = useStaffTokens();
  const styles = useMemo(() => makeStyles(T), [T]);
  // Reactive `t` (spec 099) — every render-path string below uses this so
  // the screen re-renders and re-translates on a locale change.
  const { t } = useI18n();
  // Reactive locale slice — item names are resolved via
  // getLocalizedName(item, locale), so reading the slice directly re-renders
  // the list labels on a locale switch.
  const locale = useStaffStore((s) => s.locale);
  const activeStore = useStaffStore((s) => s.activeStore);
  const stores = useStaffStore((s) =>
    s.authState.kind === 'signed-in' ? s.authState.stores : [],
  );
  const userId = useStaffStore((s) => currentStaffUserId(s.authState));
  const setActiveStore = useStaffStore((s) => s.setActiveStore);

  const { submit, pending, draining } = useEodSubmit();

  const [vendors, setVendors] = useState<Vendor[]>([]);
  const [selectedVendorId, setSelectedVendorId] = useState<string | null>(null);
  const [items, setItems] = useState<EodItem[]>([]);
  // Ingredient-name search — view-only. Narrows the rendered rows; the full
  // `items` array still drives submission (onSubmit iterates `items`).
  const [search, setSearch] = useState('');
  // Spec 103 — per-user custom order. `viewMode` toggles the default
  // (vendor-scoped flat list, current behavior) vs a flat Custom view ordered
  // by the user's saved drag arrangement. `savedIds` is the saved id array for
  // the CURRENT vendor (the order is per-(surface, vendor), OQ-1) — refetched
  // on vendor change. Render-only: submission + the gate still iterate the
  // full `items` (AC-9).
  const [viewMode, setViewMode] = useState<'default' | 'custom'>('default');
  const [savedIds, setSavedIds] = useState<string[] | null>(null);
  // The order to render in Custom view: the saved ranking applied to the full
  // item set (unranked appended, deleted ignored), THEN narrowed by the search
  // — search composes with the custom order (AC-10).
  const orderedItems = useMemo(
    () => applyCountOrder(items, savedIds, (i) => i.id),
    [items, savedIds],
  );
  const visibleItems = useMemo(() => {
    // In Custom view the base list is the custom order; in default view it is
    // the items' default (fetch) order. Search narrows whichever is active.
    const base = viewMode === 'custom' ? orderedItems : items;
    if (!search.trim()) return base;
    // Match the localized label the staffer sees AND the English canonical,
    // so search works in any locale (diacritic-folded via matchesQuery).
    return base.filter((i) =>
      matchesQuery(search, [
        getLocalizedName({ name: i.name, i18nNames: i.i18nNames }, locale),
        i.name,
      ]),
    );
  }, [items, orderedItems, viewMode, search, locale]);
  const [existing, setExisting] = useState<ExistingSubmission | null>(null);
  // Spec 129 — post-submit state machine. `existing` (from the fetch) + this
  // client-only `editing` flag DERIVE three states:
  //   existing == null            → UNSUBMITTED      (editable, "Submit")
  //   existing != null && !editing→ SUBMITTED_LOCKED (read-only, "Edit")
  //   existing != null && editing → EDITING          (editable, "Submit" + Cancel)
  const [editing, setEditing] = useState<boolean>(false);
  // Spec 129 — vendor_ids with a submitted eod_submissions row for the current
  // (store, count date). Drives the per-chip red/green status badge. Best-effort:
  // a failed fetch leaves it empty (no false green).
  const [submittedVendorIds, setSubmittedVendorIds] = useState<Set<string>>(new Set());
  // Spec 208 — the post-submit "another vendor needs counting" prompt. Set by
  // `onSubmit` after a success / success-replay / queued outcome; the target
  // vendor is DERIVED at render (`nextVendor` below) from the same
  // `submittedVendorIds` the chip dots read, so it can never disagree with
  // them (R3). `promptTokenRef` is bumped on any store / count-date / vendor
  // change, so a submit whose scope changed mid-flight opens nothing (R11).
  const [postSubmitPrompt, setPostSubmitPrompt] = useState<PostSubmitPrompt | null>(null);
  const promptTokenRef = useRef(0);
  // Spec 086 — two per-item maps mirroring the admin worksheet's
  // case/unit split (un-keyed-by-vendor: the staff screen already scopes
  // to one selected vendor at a time).
  const [caseCounts, setCaseCounts] = useState<Record<string, string>>({});
  const [unitCounts, setUnitCounts] = useState<Record<string, string>>({});
  // Spec 172 — per-item NO NEED marks ("more than enough; not counted
  // numerically") for the selected vendor. An absent key means "not marked".
  // Invariant (eodNoNeed.ts): a marked item has blank case/unit text.
  const [noNeed, setNoNeed] = useState<Record<string, boolean>>({});
  // Spec: every item must be counted (even "0") before submit. On a blocked
  // submit we jump to the first uncounted row — spec 141 re-expresses the jump
  // as OPENING the keypad sheet seated on that item (the old caseInputRefs
  // DOM-focus path is gone; wells are not focusable inputs). `listRef` is kept
  // for the FlatList's scroll-recovery; `pendingFocusId` drives the effect that
  // opens the sheet once the gate resolves the target.
  const listRef = useRef<FlatList<EodItem>>(null);
  const [pendingFocusId, setPendingFocusId] = useState<string | null>(null);
  // Spec 141 — keypad-sheet state. `sheetItemId` (not the item object) is
  // stored so a vendor switch that drops the item auto-closes the sheet
  // (`sheetItem` derives to null → `visible` false). `activeField` is which
  // well the digit pad writes to.
  const [sheetItemId, setSheetItemId] = useState<string | null>(null);
  const [activeField, setActiveField] = useState<'cases' | 'units'>('units');
  // Spec 210 (R4) — `loading` is the vendor-list share only; only the
  // vendor-list effect writes it. The item-load effect owns `itemsLoading`.
  // The pane and the list chrome read `listLoading`, so the list stays in the
  // loading state until the current run of BOTH effects has settled. Do not
  // call `setLoading` from the item path.
  const [loading, setLoading] = useState<boolean>(true);
  const [itemsLoading, setItemsLoading] = useState<boolean>(false);
  const listLoading = loading || itemsLoading;
  const [submitting, setSubmitting] = useState<boolean>(false);
  const [forbidden, setForbidden] = useState<boolean>(false);
  // Spec 200 (R1/R9) — other vendors' submitted submissions at (store, count
  // date): a snapshot read on a vendor / date / store switch and after a
  // confirmed submit. Best-effort: a failed read leaves it [] (no server
  // borrows) and never blocks the list. `borrowReqRef` is a request token so a
  // stale read (fast vendor switch, an older refresh) can't land last.
  const [serverSources, setServerSources] = useState<ServerEodSource[]>([]);
  const borrowReqRef = useRef(0);
  // Spec 200 (R1) — this device's offline queue; queued submissions by the
  // signed-in user for other vendors are borrow sources too (read-only).
  const eodQueue = useStaffStore((s) => s.eodQueue);
  // Spec 200 (AC-20) — items whose borrowed count failed the pre-submit stock
  // check (stock changed since that count, or the check couldn't run). They
  // are treated as NOT borrowed until the next vendor / date / store load, so
  // the gate asks for a real count. The value is WHY (round 2): 'changed' =
  // the read showed a different on-hand; 'unchecked' = the read failed.
  const [recountIds, setRecountIds] = useState<ReadonlyMap<string, 'changed' | 'unchecked'>>(
    new Map(),
  );

  // ─── count date: today (default) or yesterday for a missed/late count ──
  // Owner request (2026-07): if staff missed a vendor's count date they can
  // step back ONE day and count it, flagged as a late submission. "Late" is
  // purely derived (dayOffset > 0) — it needs no storage because the DB
  // already records it implicitly: eod_submissions.date (the count date) is
  // earlier than submitted_at::date (the wall-clock write). Overloading
  // `status` was rejected — admin's fetchRecentEodDates filters
  // status = 'submitted', so a 'late' status would hide the count.
  const [dayOffset, setDayOffset] = useState(0); // 0 = today, 1 = yesterday
  const countDate = useMemo(() => {
    const d = new Date();
    d.setDate(d.getDate() - dayOffset);
    return d;
  }, [dayOffset]);
  // Local YYYY-MM-DD for the selected count date — the submission date key.
  const countIso = useMemo(() => todayIso(countDate), [countDate]);
  const isLate = dayOffset > 0;

  // ─── Spec 208: post-submit next-vendor prompt ─────────────────────
  // Stale guard (R11): any store / count-date / vendor change invalidates an
  // in-flight submit's prompt and closes an open one. Keyed on the store ID,
  // not the object, so an equal replacement object is not a scope change.
  const activeStoreId = activeStore?.id;
  useEffect(() => {
    promptTokenRef.current += 1;
    setPostSubmitPrompt(null);
  }, [activeStoreId, countIso, selectedVendorId]);
  // Spec 209 (design §1a) — the last COMMITTED (store, count date, vendor).
  // `onSubmit`'s stale guards compare their start-of-submit scope against this
  // at landing time. A layout effect (not a passive one) so the ref is updated
  // inside the commit itself: any promise continuation that runs afterwards
  // sees the committed scope, independent of when React flushes passive
  // effects. Client-only (web is an SPA export), so no SSR warning.
  const scopeRef = useRef<{ storeId: string | undefined; countIso: string; vendorId: string | null }>({
    storeId: activeStoreId,
    countIso,
    vendorId: selectedVendorId,
  });
  useLayoutEffect(() => {
    scopeRef.current = { storeId: activeStoreId, countIso, vendorId: selectedVendorId };
  }, [activeStoreId, countIso, selectedVendorId]);
  // The target: the first red chip after the submitted vendor (wrapping).
  // `null` ⇔ the sheet is hidden — including "every vendor counted" (R2) and a
  // prompt whose scope no longer matches the screen (second guard layer).
  const nextVendor = useMemo(() => {
    if (!postSubmitPrompt || !activeStore) return null;
    if (postSubmitPrompt.storeId !== activeStore.id) return null;
    if (postSubmitPrompt.countIso !== countIso) return null;
    return nextUncountedVendor(vendors, submittedVendorIds, postSubmitPrompt.submittedVendorId);
  }, [postSubmitPrompt, activeStore, countIso, vendors, submittedVendorIds]);
  // "Count later" / scrim / Android back (R7): close, nothing else.
  const onNextVendorLater = useCallback(() => setPostSubmitPrompt(null), []);
  // "Continue" (R6): exactly the chip-tap path.
  const onNextVendorContinue = useCallback(() => {
    const target = nextVendor;
    setPostSubmitPrompt(null);
    if (target) setSelectedVendorId(target.id);
  }, [nextVendor]);

  // Spec 129 — SUBMITTED_LOCKED: the selected vendor has an existing submission
  // and we're not editing it. The Cases/Units inputs render read-only.
  const inputsLocked = existing != null && !editing;

  // Spec 171 (design D7) — the per-row EOD count mode. A locked/read-only row
  // uses the LEGACY layout (no stored mode → 'cases_and_units' iff caseQty > 1)
  // so a submitted count renders as stored (AC-20); an editable row uses the
  // live brand-level mode. Every counting site below goes through this.
  const modeFor = useCallback(
    (it: EodItem): EodCountMode =>
      inputsLocked
        ? effectiveEodCountMode(it.caseQty)
        : effectiveEodCountMode(it.caseQty, it.eodCountMode),
    [inputsLocked],
  );

  // ─── Spec 141: keypad-sheet derived state + handlers ──────────────
  // The FULL on-screen order (NOT the search-narrowed `visibleItems`): default
  // fetch order, or the saved custom order in Custom view (spec 103). NEXT ITEM
  // / SKIP / isDone all iterate THIS full set — a deliberate divergence from the
  // admin (which advances over its search-filtered subset) so NEXT can still
  // reach an uncounted row hidden behind an active search and DONE ✓ only
  // appears when the WHOLE list is counted, keeping NEXT/DONE aligned with the
  // whole-list submit gate.
  const orderedForAdvance = useMemo(
    () => (viewMode === 'custom' ? orderedItems : items),
    [viewMode, orderedItems, items],
  );
  // Derive the sheet's item from its id so a vendor switch that drops the item
  // auto-closes the sheet (visible = !!sheetItem).
  const sheetItem = useMemo(
    () => orderedForAdvance.find((i) => i.id === sheetItemId) ?? null,
    [orderedForAdvance, sheetItemId],
  );
  // Spec 200 (design §3/§4) — per item, the entry another vendor recorded at
  // (store, count date) that this tab borrows. All source + ordering rules
  // live in the pure helper; the vendor-name map names a QUEUED source (R4).
  const vendorNameById = useMemo(() => {
    const m: Record<string, string> = {};
    for (const v of vendors) m[v.id] = v.name;
    return m;
  }, [vendors]);
  const borrowed = useMemo(
    () =>
      activeStore && selectedVendorId
        ? deriveBorrowedEntries({
            serverSources,
            queue: eodQueue,
            storeId: activeStore.id,
            countIso,
            vendorId: selectedVendorId,
            userId,
            vendorNameById,
          })
        : new Map<string, BorrowedEntry>(),
    [activeStore, selectedVendorId, serverSources, eodQueue, countIso, userId, vendorNameById],
  );
  // Own-counted predicate (spec 102) — an ENABLED box (spec 171 AC-7) is
  // non-blank; under the default mode that is cases OR units, as before.
  // Spec 172 (AC-32) — a NO NEED mark also counts.
  // Spec 200 (D5) — "own" ≡ "would be in this vendor's payload today".
  const ownCounted = useCallback(
    (it: EodItem) => eodRowCounted(noNeed[it.id], modeFor(it), caseCounts[it.id], unitCounts[it.id]),
    [caseCounts, unitCounts, noNeed, modeFor],
  );
  // Spec 200 (R2) — the borrowed entry a row SHOWS: only when it has no own
  // entry (this vendor's own entry always wins in its own tab).
  // Spec 200 (AC-20) — an item flagged for recount is not borrowed.
  const borrowableFor = useCallback(
    (id: string): BorrowedEntry | null => (recountIds.has(id) ? null : borrowed.get(id) ?? null),
    [borrowed, recountIds],
  );
  const borrowedFor = useCallback(
    (it: EodItem): BorrowedEntry | null => (ownCounted(it) ? null : borrowableFor(it.id)),
    [ownCounted, borrowableFor],
  );
  // Counted-once predicate — own OR borrowed (spec 200 R3; a borrowed row
  // counts regardless of the live count mode, R7). The single source feeding
  // the row indicator, the "X of N" label, the gate + its jump target, isDone,
  // and advance.
  const isCounted = useCallback(
    (it: EodItem) => ownCounted(it) || borrowableFor(it.id) !== null,
    [ownCounted, borrowableFor],
  );
  // Spec 200 (R4/R7/R10) — what a row (and the keypad sheet) DISPLAYS. A
  // borrowed row shows the recorded entry via the shared `entrySeed` rule in
  // the LEGACY layout (the locked-row model — never re-derived through the
  // live mode), its total is the recorded `actual_remaining`, and it carries
  // the "Counted under {vendor}" label. Any other row is unchanged.
  const rowDisplay = useCallback(
    (it: EodItem) => {
      const b = borrowedFor(it);
      if (!b) {
        const countMode = modeFor(it);
        const caseRaw = caseCounts[it.id] ?? '';
        const unitRaw = unitCounts[it.id] ?? '';
        return {
          caseRaw,
          unitRaw,
          noNeed: noNeed[it.id] === true,
          countMode,
          total: eodTotal(countMode, it.caseQty, caseRaw, unitRaw),
          borrowedLabel: null as string | null,
          // Spec 200 (AC-20) — a row the stock check sent back for a real
          // count says why, until it is counted (the toast can sit under the
          // keypad sheet).
          recountLabel:
            recountIds.has(it.id) && !ownCounted(it)
              ? t(
                  recountIds.get(it.id) === 'unchecked'
                    ? 'eod.borrowed.stockUnchecked'
                    : 'eod.borrowed.stockChanged',
                )
              : null,
        };
      }
      const seed = entrySeed(b.entry);
      return {
        caseRaw: seed.caseRaw,
        unitRaw: seed.unitRaw,
        noNeed: seed.noNeed,
        countMode: effectiveEodCountMode(it.caseQty),
        total: b.entry.actual_remaining ?? 0,
        borrowedLabel: b.vendorName
          ? t('eod.borrowed.countedUnder', { vendor: b.vendorName })
          : t('eod.borrowed.countedUnderOther'),
        recountLabel: null as string | null,
      };
    },
    [borrowedFor, modeFor, caseCounts, unitCounts, noNeed, t, recountIds, ownCounted],
  );
  // Live progress for the "X of N counted" label — the same predicate the
  // indicator + gate use.
  const countedNum = useMemo(() => items.filter(isCounted).length, [items, isCounted]);
  const isDone = useMemo(
    () => firstUncounted(orderedForAdvance, isCounted) === null,
    [orderedForAdvance, isCounted],
  );
  // Running total for the currently-seated sheet item (existing case/unit math).
  // Spec 200 — the sheet shows what the row shows (a borrowed row's recorded
  // values + total until the first committed key makes it own).
  const sheetDisplay = useMemo(
    () => (sheetItem ? rowDisplay(sheetItem) : null),
    [sheetItem, rowDisplay],
  );
  const sheetTotal = sheetDisplay?.total ?? 0;
  // Spec 171 §9 — clamp the seated field to an ENABLED box (live mode; the
  // sheet only opens unlocked) so a stale `activeField` can never write into a
  // hidden map.
  const seatedField: 'cases' | 'units' = sheetItem
    ? clampActiveField(activeField, sheetItem.caseQty, sheetItem.eodCountMode)
    : activeField;

  const openSheet = useCallback(
    (item: EodItem, field: 'cases' | 'units') => {
      if (inputsLocked) return; // AC-REG-3 — locked rows: no keypad on tap
      setSheetItemId(item.id);
      setActiveField(field);
    },
    [inputsLocked],
  );
  const closeSheet = useCallback(() => setSheetItemId(null), []);
  const onKey = useCallback(
    (key: string) => {
      if (!sheetItem) return;
      const id = sheetItem.id;
      // Spec 172 (AC-29) — any key (backspace included) clears NO NEED first.
      setNoNeed((p) => {
        if (p[id] !== true) return p;
        const next = { ...p };
        delete next[id];
        return next;
      });
      // Spec 200 (R5) — the FIRST committed key on a borrowed row makes it own:
      // own state = the borrowed values, with the SEATED field replaced by the
      // key typed into an empty field (typing 7 on a borrowed 5 gives own 7).
      // A first backspace blanks the seated field; if the other is blank too
      // the row is still borrowed.
      const b = borrowedFor(sheetItem);
      if (b) {
        const seed = entrySeed(b.entry);
        const caseNext = seatedField === 'cases' ? appendKeypadDigit('', key) : seed.caseRaw;
        const unitNext = seatedField === 'units' ? appendKeypadDigit('', key) : seed.unitRaw;
        setCaseCounts((p) => ({ ...p, [id]: caseNext }));
        setUnitCounts((p) => ({ ...p, [id]: unitNext }));
        return;
      }
      if (seatedField === 'cases') {
        setCaseCounts((p) => ({ ...p, [id]: appendKeypadDigit(p[id] || '', key) }));
      } else {
        setUnitCounts((p) => ({ ...p, [id]: appendKeypadDigit(p[id] || '', key) }));
      }
    },
    [sheetItem, seatedField, borrowedFor],
  );
  // Spec 172 — write one row's NO NEED transition (rules in the pure
  // `eodNoNeed.ts`) back to the three maps. A map key is written only when its
  // value changes, so an untouched box keeps today's "absent key" shape.
  const commitRow = useCallback((id: string, next: EodRowState) => {
    setCaseCounts((p) => ((p[id] ?? '') === next.caseRaw ? p : { ...p, [id]: next.caseRaw }));
    setUnitCounts((p) => ((p[id] ?? '') === next.unitRaw ? p : { ...p, [id]: next.unitRaw }));
    setNoNeed((p) => {
      if ((p[id] === true) === next.noNeed) return p;
      const n = { ...p };
      if (next.noNeed) n[id] = true;
      else delete n[id];
      return n;
    });
  }, []);
  const rowStateOf = useCallback(
    (id: string): EodRowState => ({
      caseRaw: caseCounts[id] ?? '',
      unitRaw: unitCounts[id] ?? '',
      noNeed: noNeed[id] === true,
    }),
    [caseCounts, unitCounts, noNeed],
  );
  // Row button (AC-31): on ↔ off, both boxes cleared (OQ-1).
  const onToggleNoNeed = useCallback(
    (item: EodItem) => {
      if (inputsLocked) return;
      commitRow(item.id, eodToggleNoNeed(rowStateOf(item.id)));
    },
    [inputsLocked, commitRow, rowStateOf],
  );
  // AC-7 — advance to the next uncounted item with wraparound over the FULL
  // ordered set. SKIP and NEXT ITEM share this; NEXT ITEM closes when nothing
  // uncounted remains (isDone), SKIP just moves on without recording.
  const advance = useCallback(() => {
    if (!sheetItem) return;
    const idx = orderedForAdvance.findIndex((i) => i.id === sheetItem.id);
    const res = advanceUncounted(orderedForAdvance, idx, isCounted);
    if (!res) {
      closeSheet();
      return;
    }
    setSheetItemId(res.item.id);
    // Spec 171 (AC-8) — seat the ENABLED box under the item's count mode.
    setActiveField(activeFieldFor(res.item.caseQty, res.item.eodCountMode));
  }, [sheetItem, orderedForAdvance, isCounted, closeSheet]);
  const onSkip = useCallback(() => advance(), [advance]);
  const onNext = useCallback(() => {
    if (isDone) closeSheet();
    else advance();
  }, [isDone, closeSheet, advance]);
  // Spec 172 (AC-31 / AC-29 semantics, OQ-5) — sheet NO NEED: mark the seated
  // item, then advance like NEXT ITEM. The just-marked id is in the counted
  // predicate because the mark is not committed to state yet — otherwise the
  // wraparound would re-seat the same item. None left → close.
  const onSheetNoNeed = useCallback(() => {
    if (!sheetItem) return;
    const id = sheetItem.id;
    commitRow(id, eodSetNoNeed(rowStateOf(id)));
    const idx = orderedForAdvance.findIndex((i) => i.id === id);
    const res = advanceUncounted(orderedForAdvance, idx, (i) => i.id === id || isCounted(i));
    if (!res) {
      closeSheet();
      return;
    }
    setSheetItemId(res.item.id);
    setActiveField(activeFieldFor(res.item.caseQty, res.item.eodCountMode));
  }, [sheetItem, commitRow, rowStateOf, orderedForAdvance, isCounted, closeSheet]);

  // Spec 129 — seed the Cases/Units maps from an existing submission. Shared by
  // the vendor-change load effect and the EDIT→Cancel revert so the two paths
  // can't drift (the legacy-row fallback in `entrySeed` is subtle — cases-only
  // rows must NOT re-seed Units from the total, per spec 086 OQ-4).
  const seedFromExisting = useCallback((ex: ExistingSubmission | null) => {
    const caseSeed: Record<string, string> = {};
    const unitSeed: Record<string, string> = {};
    const noNeedSeed: Record<string, boolean> = {};
    if (ex) {
      for (const e of ex.entries) {
        // Spec 200 — the per-entry rule is the shared `entrySeed` (also used by
        // the borrowed display, R4), so the two can't drift. Spec 172 (AC-33):
        // a NO NEED mark is restored with both seeds blank (never "0"); a blank
        // seed leaves its key absent, as before.
        const seed = entrySeed(e);
        if (seed.noNeed) noNeedSeed[e.item_id] = true;
        if (seed.caseRaw !== '') caseSeed[e.item_id] = seed.caseRaw;
        if (seed.unitRaw !== '') unitSeed[e.item_id] = seed.unitRaw;
      }
    }
    setCaseCounts(caseSeed);
    setUnitCounts(unitSeed);
    setNoNeed(noNeedSeed);
  }, []);

  // Spec 129 — Cancel an in-progress edit: revert the inputs to the last
  // submitted values and re-lock (→ SUBMITTED_LOCKED). Cancel is only ever
  // rendered in EDITING, which is reachable only from SUBMITTED_LOCKED, so
  // `existing` is always non-null here; the guard is belt-and-suspenders.
  const onCancelEdit = useCallback(() => {
    if (!existing) {
      setEditing(false);
      return;
    }
    seedFromExisting(existing);
    setEditing(false);
  }, [existing, seedFromExisting]);

  // Recompute when `t` or the selected count date changes so the header date
  // label re-translates (spec 099) and reflects Today vs Yesterday.
  const todayLabel = useMemo(
    () =>
      todayHeaderLabel(t, countDate, isLate ? 'eod.header.yesterday' : 'eod.header.today'),
    [t, countDate, isLate],
  );
  const canSwitchStore = stores.length > 1;

  // ─── yesterday-incomplete nudge ──────────────────────────────────
  // True when ≥1 vendor scheduled YESTERDAY has no submission for
  // yesterday's date yet — drives the red "Yesterday" toggle label + the
  // Today reminder banner. Best-effort: any fetch error leaves it false (no
  // false alarms). `submitTick` bumps on a successful submit so completing
  // yesterday's count clears the nudge without a manual refresh.
  const [yesterdayIncomplete, setYesterdayIncomplete] = useState(false);
  const [submitTick, setSubmitTick] = useState(0);
  useEffect(() => {
    if (!activeStore) {
      setYesterdayIncomplete(false);
      return;
    }
    let cancelled = false;
    fetchYesterdayIncomplete(activeStore.id)
      .then((inc) => {
        if (!cancelled) setYesterdayIncomplete(inc);
      })
      .catch(() => {
        if (!cancelled) setYesterdayIncomplete(false);
      });
    return () => {
      cancelled = true;
    };
  }, [activeStore, submitTick]);

  // ─── load vendors for today on mount / when active store changes ──
  useEffect(() => {
    if (!activeStore) return;
    // Spec 209 (R6) — one cancel flag for both reads: only the most recent run
    // (store / count date) may land. A superseded run's response, rejection or
    // `finally` changes nothing and reports nothing.
    let cancelled = false;
    setLoading(true);
    setForbidden(false);
    // Vendors are scheduled per weekday, so a yesterday count loads
    // YESTERDAY's scheduled vendors (the ones that may have been missed).
    fetchVendorsForToday(activeStore.id, todayWeekday(countDate))
      .then((vs) => {
        if (cancelled) return;
        setVendors(vs);
        setSelectedVendorId(vs[0]?.id ?? null);
      })
      .catch((err) => {
        if (cancelled) return;
        notifyBackendError('fetchVendorsForToday', err);
        setVendors([]);
        setSelectedVendorId(null);
      })
      .finally(() => {
        if (!cancelled) setLoading(false);
      });
    // Spec 129 — per-vendor submitted status for the chip badges, in parallel
    // and best-effort (helper degrades to an empty Set on error). Both reads
    // scope to (store, count date), so they refresh together when the
    // Today/Yesterday toggle flips the date. Guard against a stale landing.
    fetchSubmittedVendorIds(activeStore.id, countIso).then((ids) => {
      if (!cancelled) setSubmittedVendorIds(ids);
    });
    return () => {
      cancelled = true;
    };
  }, [activeStore, countDate, countIso]);

  // ─── Spec 200: other vendors' submitted counts (borrow sources) ───
  // Vendor-independent read of (store, count date); the request token drops a
  // stale landing. A failure degrades to [] — queued sources still apply and
  // the count list is never blocked (R9, AC-15).
  const loadBorrowSources = useCallback((storeId: string, iso: string) => {
    const token = ++borrowReqRef.current;
    fetchBorrowSources(storeId, iso)
      .then((rows) => {
        if (borrowReqRef.current === token) setServerSources(rows);
      })
      .catch((err) => {
        notifyBackendError('fetchBorrowSources', err);
        if (borrowReqRef.current === token) setServerSources([]);
      });
  }, []);

  // ─── load items + existing submission when vendor changes ─────────
  useEffect(() => {
    // Spec 129 — a vendor switch always lands in that vendor's OWN derived
    // state (UNSUBMITTED or SUBMITTED_LOCKED per its own `existing`), never
    // carrying the previous vendor's EDITING flag.
    setEditing(false);
    // Spec 200 (AC-20) — recount flags belong to one (store, date, vendor).
    setRecountIds(new Map());
    if (!activeStore || !selectedVendorId) {
      setItems([]);
      setExisting(null);
      setCaseCounts({});
      setUnitCounts({});
      setNoNeed({});
      borrowReqRef.current += 1; // drop any in-flight borrow read
      setServerSources([]);
      // Spec 210 (R5) — this branch supersedes any in-flight run, whose
      // `finally` no longer lands, so it ends the item share itself.
      setItemsLoading(false);
      return;
    }
    // Spec 210 (R1) — only the latest run lands. A superseded run's response,
    // rejection or `finally` changes nothing and reports nothing.
    let cancelled = false;
    setItemsLoading(true);
    // Spec 200 (R9) — in parallel with, and never blocking, the item load.
    loadBorrowSources(activeStore.id, countIso);
    Promise.all([
      fetchItemsForVendor(activeStore.id, selectedVendorId),
      fetchExistingSubmission(activeStore.id, countIso, selectedVendorId),
      // Spec 128 — "Updated" badge set, in parallel + best-effort. A slow/failed
      // RPC degrades to an empty set (fetchUpdatedItemIds swallows errors), so
      // items just render without the badge and the count list is never blocked.
      fetchUpdatedItemIds(activeStore.id),
    ])
      .then(([fetchedItems, nextExisting, updatedIds]) => {
        if (cancelled) return;
        // Merge the badge flag onto each item (like spec 127's imagePath).
        const nextItems = fetchedItems.map((it) => ({
          ...it,
          updated: updatedIds.has(it.id),
        }));
        setItems(nextItems);
        setExisting(nextExisting);
        // Pre-fill BOTH boxes from any existing submission (shared with the
        // EDIT→Cancel revert via `seedFromExisting`). Cases seeds from
        // actual_remaining_cases (blank when null); the Units legacy-row
        // fallback (spec 086 OQ-4) lives inside the helper.
        seedFromExisting(nextExisting);
      })
      .catch((err) => {
        if (cancelled) return;
        notifyBackendError('fetchItemsForVendor', err);
        setItems([]);
        setExisting(null);
        setCaseCounts({});
        setUnitCounts({});
        setNoNeed({});
      })
      .finally(() => {
        if (!cancelled) setItemsLoading(false);
      });
    return () => {
      cancelled = true;
    };
  }, [activeStore, selectedVendorId, countIso, seedFromExisting, loadBorrowSources]);

  // ─── Spec 200 (R9 drain gap): re-read when a queued source drains ──
  // A queued submission (this user, this store + count date) that leaves the
  // queue has just become a server row (or was dropped) — re-read so the
  // borrow overlay doesn't briefly read it as uncounted until the next switch.
  const queuedIdsKey = useMemo(() => {
    if (!activeStore) return '';
    return eodQueue
      .filter(
        (q) => q.store_id === activeStore.id && q.date === countIso && q.intent_user_id === userId,
      )
      .map((q) => q.client_uuid)
      .sort()
      .join(',');
  }, [eodQueue, activeStore, countIso, userId]);
  const prevQueuedRef = useRef<{ scope: string; ids: string }>({ scope: '', ids: '' });
  useEffect(() => {
    const scope = activeStore ? `${activeStore.id}|${countIso}|${userId ?? ''}` : '';
    const prev = prevQueuedRef.current;
    prevQueuedRef.current = { scope, ids: queuedIdsKey };
    // A store / date / user switch is handled by the load effect's read.
    if (!activeStore || prev.scope !== scope || !prev.ids) return;
    const now = new Set(queuedIdsKey ? queuedIdsKey.split(',') : []);
    if (prev.ids.split(',').some((id) => !now.has(id))) {
      loadBorrowSources(activeStore.id, countIso);
    }
  }, [queuedIdsKey, activeStore, countIso, userId, loadBorrowSources]);

  // ─── Spec 103: load the saved custom order for (this vendor) on change ──
  // The order is per-(staff-eod, vendor). On open, if a saved order exists for
  // the active vendor, start in Custom view (AC-7); else default. A genuine
  // fetch error falls back to default (the screen still renders; the order
  // just isn't applied) and surfaces via notifyBackendError.
  useEffect(() => {
    if (!userId || !selectedVendorId) {
      setSavedIds(null);
      setViewMode('default');
      return;
    }
    let cancelled = false;
    fetchCountOrder(userId, 'staff-eod', selectedVendorId)
      .then((ids) => {
        if (cancelled) return;
        setSavedIds(ids);
        setViewMode(ids && ids.length > 0 ? 'custom' : 'default');
      })
      .catch((err) => {
        if (cancelled) return;
        notifyBackendError('fetchCountOrder', err);
        setSavedIds(null);
        setViewMode('default');
      });
    return () => {
      cancelled = true;
    };
  }, [userId, selectedVendorId]);

  // Persist-on-drop. Optimistically set the new order, write it, and revert +
  // notify on failure (AC-6). The id array passed is the FULL custom order for
  // this vendor (the drag list hands back the visible subset's ids — but in
  // Custom view with no search the visible subset IS the full ordered set; a
  // reorder while a search is active is disabled below so this is always the
  // full set).
  const onReorder = useCallback(
    (orderedIds: string[]) => {
      if (!userId || !selectedVendorId) return;
      const prev = savedIds;
      setSavedIds(orderedIds);
      setViewMode('custom');
      saveCountOrder(userId, 'staff-eod', selectedVendorId, orderedIds).catch((err) => {
        setSavedIds(prev);
        notifyBackendError('saveCountOrder', err);
      });
    },
    [userId, selectedVendorId, savedIds],
  );

  // Reset — clear this vendor's saved order, return to default view. Optimistic
  // + revert-on-failure.
  const onResetOrder = useCallback(() => {
    if (!userId || !selectedVendorId) return;
    const prev = savedIds;
    setSavedIds(null);
    setViewMode('default');
    resetCountOrder(userId, 'staff-eod', selectedVendorId).catch((err) => {
      setSavedIds(prev);
      notifyBackendError('resetCountOrder', err);
    });
  }, [userId, selectedVendorId, savedIds]);

  // ─── header actions ───────────────────────────────────────────────
  const onSwitchStore = useCallback(() => {
    if (!canSwitchStore) return;
    setActiveStore(null);
  }, [canSwitchStore, setActiveStore]);

  // ─── submit ───────────────────────────────────────────────────────
  // Spec 141 (AC-REG-1) — jump to the first uncounted row after a blocked
  // submit by OPENING the keypad sheet seated on that item (replacing the old
  // scroll + DOM-focus path). Because the sheet seats the item directly (not
  // via list scroll), the target need not be rendered/un-hidden first — we
  // resolve it against the FULL ordered set (`orderedForAdvance`), exactly the
  // set the gate used to pick the target.
  useEffect(() => {
    if (!pendingFocusId) return;
    const target = orderedForAdvance.find((it) => it.id === pendingFocusId);
    if (target) {
      setSheetItemId(target.id);
      setActiveField(activeFieldFor(target.caseQty, target.eodCountMode));
    }
    setPendingFocusId(null);
  }, [pendingFocusId, orderedForAdvance]);

  const onSubmit = useCallback(async () => {
    if (!activeStore || !selectedVendorId || submitting) return;
    // Spec 211 (R2): defense in depth behind the footer's disabled gate. While
    // the list loads, `items` and the count maps are still the previous scope's.
    if (listLoading) return;
    // Spec 208 (R11) — captured before any await; a store / date / vendor
    // change during the submit bumps the ref and suppresses the prompt.
    const promptToken = promptTokenRef.current;
    // Spec 209 (design §1b) — stale-landing predicates, read at LANDING time
    // (never cached across an await). Nested by scope: vendor ⊂ chip set
    // (store, count date) ⊂ store. The chip set is a value comparison, so a
    // same-scope round trip still applies (R5); the per-vendor check also
    // needs 208's token, so an A → B → A round trip counts as a change (§3).
    const startStoreId = activeStore.id;
    const startCountIso = countIso;
    const startVendorId = selectedVendorId;
    const storeCurrent = () => scopeRef.current.storeId === startStoreId;
    const chipSetCurrent = () => storeCurrent() && scopeRef.current.countIso === startCountIso;
    const vendorCurrent = () =>
      chipSetCurrent() &&
      scopeRef.current.vendorId === startVendorId &&
      promptTokenRef.current === promptToken;
    if (items.length === 0) return;
    // Completeness gate — every item for this vendor must be counted (even a
    // typed "0") before submitting. A row is "counted" once EITHER its Cases
    // OR its Units box holds a value; a fully-blank row is left uncounted. If
    // any remain, block the submit and jump to the first one (clearing the
    // search first so a searched-out target can render). Checks the full
    // `items` list, never the search-narrowed `visibleItems`.
    // Spec 171 (AC-7) — "blank" means no ENABLED box has a value; a stale value
    // in a now-disabled box does not satisfy the gate (AC-16b).
    // Spec 172 (AC-32) — a NO NEED mark satisfies the gate.
    // Spec 200 (R3) — so does a borrowed entry (another vendor's count of a
    // shared item tonight): `isCounted` is own OR borrowed.
    const isBlank = (it: EodItem) => !isCounted(it);
    // Completeness COUNT is against the FULL item set, order-independent (AC-9).
    const uncounted = items.filter(isBlank);
    if (uncounted.length > 0) {
      if (search.trim()) setSearch('');
      // Spec 103 (AC-12) — the JUMP target follows the on-screen order: in
      // Custom view, the topmost uncounted in the user's saved order; in
      // default view, the first uncounted in the items' default order. Resolve
      // against the FULL item set (not the search-narrowed view), matching the
      // clear-search-then-jump behavior.
      const ordered =
        viewMode === 'custom' ? applyCountOrder(items, savedIds, (i) => i.id) : items;
      const target = firstUncounted(ordered, (it) => !isBlank(it));
      setPendingFocusId((target ?? uncounted[0]).id);
      Toast.show({
        type: 'error',
        text1: t('eod.toast.countAllTitle'),
        text2: t('eod.toast.countAllRemaining', { count: uncounted.length }),
        position: 'bottom',
      });
      return;
    }
    // Build entries — fully-blank rows are skipped so the RPC isn't bloated.
    // Spec 171 (AC-7 / AC-16c) — `eodEntryValues` applies the row's count
    // mode: only ENABLED boxes contribute; a disabled box ships null; under the
    // default mode the result is byte-identical to the pre-spec-171 builder.
    // Spec 172 (AC-32) — a NO NEED item ships the §6.3 NO NEED shape (no
    // quantity); numeric entries are unchanged (no `no_need` key).
    // Spec 200 (R8) — reads only the OWN maps, so an untouched borrowed row is
    // omitted by construction (no on-hand write / audit row under this vendor).
    let entries: EodEntry[] = items
      .map((it): EodEntry | null => {
        const v = eodRowEntryValues(noNeed[it.id], modeFor(it), it.caseQty, caseCounts[it.id], unitCounts[it.id]);
        if (!v) return null;
        if (v.noNeed) {
          return {
            item_id: it.id,
            actual_remaining: null,
            actual_remaining_cases: null,
            actual_remaining_each: null,
            no_need: true,
          };
        }
        return {
          item_id: it.id,
          actual_remaining: v.total,
          actual_remaining_cases: v.cases,
          actual_remaining_each: v.units,
        };
      })
      .filter((x): x is EodEntry => x !== null);
    // Spec 200 (R8 exception, OQ-1a) — an ALL-BORROWED vendor (every row
    // borrowed, no own entry) would send nothing; ship VERBATIM copies of the
    // borrowed entries instead so it gets a submission (chip + reminder clear).
    // Never rebuilt through the live-mode builder (R7). Mixed lists omit.
    let allBorrowed = false;
    if (entries.length === 0 && items.length > 0) {
      const copies: EodEntry[] = [];
      for (const it of items) {
        const b = borrowedFor(it);
        if (!b) break;
        copies.push(borrowedEntryCopy(it.id, b.entry));
      }
      if (copies.length === items.length) {
        // Spec 200 (AC-20) — the writer sets on-hand from every numeric copy,
        // so only send copies whose count still equals the item's live
        // current_stock. A mismatch means stock changed after that count
        // (receiving, auto-receive, an adjustment, an admin edit) or the source
        // is a queued count not yet on the server: those items need a real
        // count. A failed read fails CLOSED (every numeric copy needs one).
        // NO NEED copies never write on-hand and are not checked.
        const numericIds = copies.filter((e) => e.no_need !== true).map((e) => e.item_id);
        let mismatched: string[] = [];
        let reason: 'changed' | 'unchecked' = 'changed';
        if (numericIds.length > 0) {
          // Double-tap guard: `submitting` is true while the stock read is in
          // flight, so a second press is ignored by the guard at the top. It is
          // reset here (`finally` runs before the early return below) and set
          // again just before the submit itself.
          setSubmitting(true);
          try {
            mismatched = stockMismatchIds(copies, await fetchCurrentStock(activeStore.id, numericIds));
          } catch (err) {
            notifyBackendError('fetchCurrentStock', err);
            mismatched = numericIds;
            reason = 'unchecked';
          } finally {
            setSubmitting(false);
          }
        }
        if (mismatched.length > 0) {
          const flagged = new Set(mismatched);
          // Spec 209 (L1) — the recount flags, search clear and keypad jump
          // describe the vendor Submit was pressed on; drop them if the user
          // has moved on. The toast below still reports the outcome.
          if (vendorCurrent()) {
            setRecountIds((prev) => {
              const next = new Map(prev);
              for (const id of flagged) next.set(id, reason);
              return next;
            });
            if (search.trim()) setSearch('');
            const ordered =
              viewMode === 'custom' ? applyCountOrder(items, savedIds, (i) => i.id) : items;
            const target = ordered.find((it) => flagged.has(it.id));
            setPendingFocusId((target ?? items.find((it) => flagged.has(it.id)))?.id ?? null);
          }
          // Round 2 — an honest message when the check couldn't run.
          Toast.show({
            type: 'error',
            text1: t(
              reason === 'unchecked' ? 'eod.toast.stockUncheckedTitle' : 'eod.toast.stockChangedTitle',
            ),
            text2: t(
              reason === 'unchecked'
                ? 'eod.toast.stockUncheckedRemaining'
                : 'eod.toast.stockChangedRemaining',
              { count: mismatched.length },
            ),
            position: 'bottom',
          });
          return;
        }
        entries = copies;
        allBorrowed = true;
      }
    }
    if (entries.length === 0) {
      Toast.show({
        type: 'error',
        text1: t('eod.toast.failed'),
        text2: t('eod.toast.noCountsEntered'),
        position: 'bottom',
      });
      return;
    }
    // Count date captured at SUBMIT time (spec §11 risk c) — wall-clock now
    // minus the selected day offset, so a session left open across midnight
    // still keys to the correct day (the `countIso` memo used for the
    // existing-submission FETCH is mount-time, matching the pre-change
    // fetch behaviour; only the write must be submit-time-fresh).
    // submitted_at stays now(), so a yesterday count is durably
    // distinguishable as late (date < submitted_at::date).
    const submitDate = new Date();
    submitDate.setDate(submitDate.getDate() - dayOffset);
    const dateIso = todayIso(submitDate);

    setSubmitting(true);
    try {
      const payload = {
        store_id: activeStore.id,
        date: dateIso,
        vendor_id: selectedVendorId,
        entries,
      };
      // Spec 200 (AC-21) — all-borrowed copies are only safe right after the
      // stock check, so they must NOT fall back to the offline queue (a later
      // drain would skip the check). Offline / network error → a `failed`
      // outcome; the screen stays unlocked and the next Submit re-checks.
      // Own-count and mixed submits queue on network failure as before.
      const outcome = allBorrowed
        ? await submit(payload, { allowQueue: false })
        : await submit(payload);
      // Spec 129 — a confirmed server write (fresh 'success' or idempotent
      // 'success-replay') enters SUBMITTED_LOCKED. Shared so the two branches
      // don't drift. Synthesize a local `existing` from the just-written
      // entries FIRST so the read-only lock engages deterministically even if
      // the confirmation refetch fails (mirrors the queued branch) — otherwise
      // a swallowed refetch error would leave a green chip with an unlocked
      // "Submit" button. The refetch then refines it (real submission_id /
      // submitted_at) when it succeeds.
      // Spec 200 (design §4) — after an all-borrowed write the copies ARE this
      // vendor's own entries: seed the own maps from them so the locked view
      // shows them as own (no "Counted under" label), exactly as a later
      // reload would. Mixed writes keep the typed inputs as-is (spec 129).
      const seedOwnFromCopies = () => {
        if (allBorrowed) seedFromExisting({ submission_id: '(local)', submitted_at: '', entries });
      };
      // Spec 209 (R2) — every landing below runs after an await, so each is
      // checked against the scope it belongs to: the chip set (L2, L5, L6) by
      // (store, count date) — it survives a vendor-only switch (R3) — and the
      // per-vendor state (L3, L4, L7) by (store, count date, vendor).
      const enterLockedAfterWrite = async () => {
        if (chipSetCurrent()) setSubmittedVendorIds((prev) => new Set(prev).add(selectedVendorId));
        if (vendorCurrent()) {
          setExisting({
            submission_id: '(local)',
            submitted_at: new Date().toISOString(),
            entries,
          });
          seedOwnFromCopies();
        }
        try {
          const fresh = await fetchExistingSubmission(
            activeStore.id,
            dateIso,
            selectedVendorId,
          );
          if (fresh && vendorCurrent()) setExisting(fresh);
        } catch {
          // keep the synthesized locked state — primary write succeeded
        }
        // Spec 200 (R9, AC-15) — refresh the borrow sources (best-effort).
        // Spec 209 (L5) — skipped once the (store, count date) has changed, so
        // it can't displace the new scope's own read via the request token.
        if (chipSetCurrent()) loadBorrowSources(activeStore.id, countIso);
        // Authoritative reconcile of the chip set (picks up OTHER vendors
        // submitted meanwhile). Union so a degraded-to-empty fetch can't wipe
        // the optimistic green.
        const ids = await fetchSubmittedVendorIds(activeStore.id, dateIso);
        if (chipSetCurrent()) setSubmittedVendorIds((prev) => new Set([...prev, ...ids]));
        if (vendorCurrent()) setEditing(false);
        // Spec 209 (L8) — unguarded: it only re-runs the yesterday-incomplete
        // read for the current store, which has its own cancel flag.
        // Re-check the yesterday-incomplete nudge (a yesterday submit clears it).
        setSubmitTick((n) => n + 1);
      };
      // Spec 208 (R1, R11) — raise the next-vendor prompt for this submit. The
      // target is derived at render from the committed chip set (R3); this
      // only records the scope. A stale token (scope changed mid-flight) opens
      // nothing.
      const openNextVendorPrompt = (kind: NextVendorOutcome, skippedCount?: number) => {
        if (promptTokenRef.current !== promptToken) return;
        setPostSubmitPrompt({
          submittedVendorId: selectedVendorId,
          storeId: activeStore.id,
          countIso,
          outcome: kind,
          ...(skippedCount ? { skippedCount } : {}),
        });
      };

      if (outcome.kind === 'success') {
        // Spec 199 (R14) — the skipped-items notice rides the SINGLE success
        // toast as text2 so nothing in this branch can overwrite it. With no
        // skips the call is byte-identical to before.
        Toast.show({
          type: 'success',
          text1: t('eod.toast.submitted'),
          position: 'bottom',
          ...(outcome.skipped_count
            ? {
                text2: t('eod.toast.skippedItems', { count: outcome.skipped_count }),
                visibilityTime: 6000,
              }
            : {}),
        });
        await enterLockedAfterWrite();
        openNextVendorPrompt('success', outcome.skipped_count);
      } else if (outcome.kind === 'success-replay') {
        Toast.show({
          type: 'success',
          text1: t('eod.toast.alreadySubmitted'),
          position: 'bottom',
        });
        await enterLockedAfterWrite();
        openNextVendorPrompt('success-replay');
      } else if (outcome.kind === 'forbidden') {
        // Spec 209 (L11) — the store gate's answer: store-scoped.
        if (storeCurrent()) setForbidden(true);
      } else if (outcome.kind === 'queued') {
        Toast.show({
          type: 'success',
          text1: t('eod.toast.queued'),
          position: 'bottom',
        });
        // Spec 129 — optimistic green + lock read-only. The confirmed refetch
        // won't return the just-queued row (not on the server yet), so
        // synthesize a local `existing` from the entries just submitted; the
        // durable queue drains + reconciles later. Do NOT clear the inputs —
        // they are the locked/submitted values now (the QueueIndicator remains
        // the authoritative "not yet synced" cue).
        // Spec 209 (L9, L10) — chip set by (store, count date); the lock and
        // seeds by (store, count date, vendor).
        if (chipSetCurrent()) setSubmittedVendorIds((prev) => new Set(prev).add(selectedVendorId));
        if (vendorCurrent()) {
          setExisting({
            submission_id: '(queued)',
            submitted_at: new Date().toISOString(),
            entries,
          });
          seedOwnFromCopies();
          setEditing(false);
        }
        // Spec 208 (R3) — no server reconcile here: the optimistic set decides.
        openNextVendorPrompt('queued');
      } else {
        Toast.show({
          type: 'error',
          text1: outcome.message,
          position: 'bottom',
        });
      }
    } finally {
      setSubmitting(false);
    }
  }, [activeStore, selectedVendorId, items, caseCounts, unitCounts, noNeed, submit, submitting, search, viewMode, savedIds, t, modeFor, isCounted, borrowedFor, loadBorrowSources, countIso, seedFromExisting, listLoading]);

  // Spec 103 — one shared row body, rendered by BOTH the default FlatList and
  // the Custom drag list, so the Custom view shows byte-identical rows (the
  // custom order is render-only). Factored out of the FlatList renderItem.
  const renderEodRow = useCallback(
    (item: EodItem) => {
      // Spec 200 — own values, or a borrowed row's recorded values + label.
      const d = rowDisplay(item);
      const hasPack = (item.caseQty ?? 0) > 1;
      const counted = isCounted(item);
      const displayName = getLocalizedName(
        { name: item.name, i18nNames: item.i18nNames },
        locale,
      );
      return (
        <StaffEodCountRow
          item={item}
          displayName={displayName}
          counted={counted}
          caseValue={d.caseRaw}
          unitValue={d.unitRaw}
          total={d.total}
          hasPack={hasPack}
          countMode={d.countMode}
          locked={inputsLocked}
          onOpenWell={openSheet}
          noNeed={d.noNeed}
          onToggleNoNeed={onToggleNoNeed}
          borrowedLabel={d.borrowedLabel}
          recountLabel={d.recountLabel}
        />
      );
    },
    [rowDisplay, isCounted, locale, inputsLocked, openSheet, onToggleNoNeed],
  );

  if (!activeStore) {
    // Shouldn't render — RootStack swaps to picker when activeStore
    // is null. Defensive empty state.
    return (
      <SafeAreaView
        style={[styles.container, { backgroundColor: c.bgAlt }]}
        edges={['top', 'bottom']}
      >
        <View style={styles.empty}>
          <ActivityIndicator color={c.primary} />
        </View>
      </SafeAreaView>
    );
  }

  const submittedTime = existing ? submittedAtHHMM(existing.submitted_at) : null;

  return (
    // Root is the recessed `bgAlt` field — the surface header/footer bars
    // and the white item cards stand off it. (spec 070 fix-pass: the
    // earlier `bg`≈`surface` pairing made the cards invisible.)
    <SafeAreaView
      style={[styles.container, { backgroundColor: c.bgAlt }]}
      edges={['top', 'bottom']}
    >
      {/* Header */}
      <View
        style={[
          styles.header,
          { backgroundColor: c.surface, borderBottomColor: c.border },
        ]}
      >
        <View style={styles.headerRow}>
          <Pressable
            onPress={onSwitchStore}
            disabled={!canSwitchStore}
            accessibilityRole={canSwitchStore ? 'button' : 'none'}
            accessibilityLabel={canSwitchStore ? t('chrome.switchStore') : undefined}
            testID="eod-store-name"
            style={({ pressed }) => [
              styles.storePressable,
              pressed && canSwitchStore ? { backgroundColor: c.surfaceAlt } : null,
            ]}
          >
            <Text
              style={[styles.storeName, { color: canSwitchStore ? c.primary : c.text }]}
              numberOfLines={1}
            >
              {activeStore.name}
            </Text>
            <Text style={[styles.todayLabel, { color: c.textSecondary }]}>
              {todayLabel}
            </Text>
          </Pressable>
          <AppReloadButton />
          <HelpButton topicId="EODCount" />
          <SettingsGear />
        </View>
        {/* Today / Yesterday count-date toggle. Yesterday lets staff catch a
            vendor whose count date was missed; the submission is flagged late
            (see the banner below + the derived-lateness note above). */}
        <View
          style={styles.dateToggle}
          accessibilityRole="radiogroup"
          accessibilityLabel={t('eod.date.aria')}
        >
          {[1, 0].map((off) => {
            const active = dayOffset === off;
            // Alert styling: yesterday's label goes red+bold when its counts
            // aren't finished and it isn't the active (selected) segment.
            const alert = off === 1 && yesterdayIncomplete && !active;
            return (
              <Pressable
                key={off}
                onPress={() => setDayOffset(off)}
                accessibilityRole="radio"
                accessibilityState={{ selected: active }}
                testID={`eod-date-${off === 0 ? 'today' : 'yesterday'}`}
                style={[
                  styles.dateSegment,
                  { borderColor: c.border, backgroundColor: active ? c.primary : 'transparent' },
                ]}
              >
                <Text
                  style={[
                    styles.dateSegmentText,
                    {
                      color: active ? c.textOnPrimary : alert ? c.error : c.textSecondary,
                      fontWeight:
                        active || alert ? T.typography.semibold : T.typography.medium,
                    },
                  ]}
                >
                  {t(off === 0 ? 'eod.date.today' : 'eod.date.yesterday')}
                </Text>
              </Pressable>
            );
          })}
        </View>
      </View>

      {/* Persistent "turn on notifications" nudge — RED, non-dismissible,
          disappears once notifications are on. */}
      <NotificationReminderBanner />

      {/* Late-submission banner — shown whenever a past (yesterday) date is
          selected so staff know this count is recorded as late. */}
      {isLate ? (
        <Banner
          tone="warning"
          text={todayHeaderLabel(t, countDate, 'eod.late.banner')}
          testID="eod-late-banner"
        />
      ) : null}

      {/* Today-view reminder — nudge to finish yesterday's outstanding counts.
          Red (error tone) to match the red "Yesterday" toggle label. */}
      {!isLate && yesterdayIncomplete ? (
        <Banner
          tone="error"
          text={t('eod.yesterday.reminder')}
          testID="eod-yesterday-reminder"
        />
      ) : null}

      {/* Forbidden banner */}
      {forbidden ? <Banner tone="error" text={t('eod.error.forbidden')} /> : null}

      {/* Pre-fill banner */}
      {existing && submittedTime ? (
        <Banner
          tone="info"
          text={t('eod.banner.lastSubmitted', { time: submittedTime })}
          testID="eod-prefill-banner"
        />
      ) : null}

      {/* Vendor indicator. >1 vendor → interactive chip switcher. Exactly 1
          vendor → a static "Vendor: <name>" label so staff always see which
          vendor they're counting for (a lone vendor is not switchable, but it
          still needs to be named). 0 vendors → nothing here; the empty pane
          below renders eod.vendor.noneToday. */}
      {vendors.length > 1 ? (
        <View
          style={[
            styles.vendorSwitcher,
            { backgroundColor: c.surface, borderBottomColor: c.border },
          ]}
        >
          <FlatList
            horizontal
            data={vendors}
            keyExtractor={(v) => v.id}
            showsHorizontalScrollIndicator={false}
            contentContainerStyle={styles.vendorChipRow}
            renderItem={({ item }) => {
              const active = item.id === selectedVendorId;
              // Spec 129 — count-status badge (distinct from the selection
              // highlight): GREEN once this vendor is submitted for the current
              // (store, date), RED while outstanding. A surface-colored ring
              // keeps it legible on the selected (green-background) chip.
              const submitted = submittedVendorIds.has(item.id);
              return (
                <Pressable
                  onPress={() => setSelectedVendorId(item.id)}
                  testID={`vendor-chip-${item.id}`}
                  accessibilityRole="button"
                  accessibilityState={{ selected: active }}
                  style={[
                    styles.vendorChip,
                    {
                      backgroundColor: active ? c.primary : c.surface,
                      borderColor: active ? c.primary : c.border,
                    },
                  ]}
                >
                  <Text
                    style={[
                      styles.vendorChipText,
                      {
                        color: active ? c.textOnPrimary : c.text,
                        fontWeight: active ? T.typography.semibold : T.typography.medium,
                      },
                    ]}
                    numberOfLines={1}
                  >
                    {item.name}
                  </Text>
                  <View
                    testID={`eod-vendor-status-${item.id}`}
                    accessible
                    accessibilityRole="image"
                    accessibilityLabel={t(
                      submitted ? 'eod.status.submitted' : 'eod.status.outstanding',
                    )}
                    style={[
                      styles.vendorStatusDot,
                      { backgroundColor: submitted ? c.success : c.error, borderColor: c.surface },
                    ]}
                  />
                </Pressable>
              );
            }}
          />
        </View>
      ) : vendors.length === 1 ? (
        <View
          style={[
            styles.vendorSwitcher,
            styles.vendorSingleRow,
            { backgroundColor: c.surface, borderBottomColor: c.border },
          ]}
        >
          <Text
            testID="eod-vendor-single"
            style={[styles.vendorLabel, { color: c.text }]}
            numberOfLines={1}
          >
            {t('eod.vendor.single', { name: vendors[0].name })}
          </Text>
          {/* Spec 129 — status badge for the lone vendor keeps the red/green
              model uniform on a one-vendor day. */}
          <View
            testID={`eod-vendor-status-${vendors[0].id}`}
            accessible
            accessibilityRole="image"
            accessibilityLabel={t(
              submittedVendorIds.has(vendors[0].id)
                ? 'eod.status.submitted'
                : 'eod.status.outstanding',
            )}
            style={[
              styles.vendorStatusDotInline,
              {
                backgroundColor: submittedVendorIds.has(vendors[0].id)
                  ? c.success
                  : c.error,
                borderColor: c.surface,
              },
            ]}
          />
        </View>
      ) : null}

      {/* Live "X of N counted" progress for the selected vendor — turns green
          once every item is counted (ties into the count-everything gate). */}
      {!listLoading && items.length > 0 ? (
        <View style={{ paddingHorizontal: T.spacing.lg, paddingTop: T.spacing.sm }}>
          <Text
            testID="eod-counted-label"
            style={{
              fontSize: T.typography.caption,
              fontWeight: T.typography.semibold,
              color: countedNum === items.length ? c.primary : c.textSecondary,
            }}
          >
            {t('eod.countedOfTotal', { counted: countedNum, total: items.length })}
          </Text>
          {/* Spec 141 (AC-10) — touch-first progress bar; same derivation. */}
          <View style={[styles.progressTrack, { backgroundColor: c.surfaceAlt }]}>
            <View
              testID="eod-progress-fill"
              style={[
                styles.progressFill,
                {
                  width: `${items.length > 0 ? Math.round((countedNum / items.length) * 100) : 0}%`,
                  backgroundColor: countedNum === items.length ? c.primary : c.textSecondary,
                },
              ]}
            />
          </View>
        </View>
      ) : null}

      {/* Ingredient-name search — view-only; shown once this vendor's items
          have loaded. */}
      {!listLoading && items.length > 0 ? (
        <View style={{ paddingHorizontal: T.spacing.lg, paddingTop: T.spacing.sm, flexDirection: 'row', alignItems: 'center', gap: T.spacing.sm }}>
          <View style={{ flex: 1 }}>
            <Input
              testID="eod-search"
              placeholder={t('eod.list.searchPlaceholder')}
              value={search}
              onChangeText={setSearch}
              autoCapitalize="none"
              autoCorrect={false}
            />
          </View>
          {search ? (
            <Pressable
              testID="eod-search-clear"
              onPress={() => setSearch('')}
              hitSlop={8}
              accessibilityRole="button"
              accessibilityLabel={t('chrome.clear')}
            >
              <Text style={{ color: c.textSecondary, fontSize: 22, paddingHorizontal: T.spacing.xs }}>✕</Text>
            </Pressable>
          ) : null}
        </View>
      ) : null}

      {/* Spec 103 — Default ⇄ Custom view toggle + per-vendor reset. Custom
          view flattens the list into the user's saved drag order; default is
          the current vendor-scoped flat list. The order is per-vendor. */}
      {!listLoading && items.length > 0 ? (
        <View style={{ paddingHorizontal: T.spacing.lg, paddingTop: T.spacing.sm, flexDirection: 'row', alignItems: 'center', gap: T.spacing.sm }}>
          <Pressable
            testID="eod-view-default"
            onPress={() => setViewMode('default')}
            accessibilityRole="button"
            accessibilityState={{ selected: viewMode === 'default' }}
            style={{
              paddingHorizontal: T.spacing.md,
              paddingVertical: T.spacing.xs,
              borderRadius: T.radius.md,
              borderWidth: 1,
              borderColor: viewMode === 'default' ? c.primary : c.border,
              backgroundColor: viewMode === 'default' ? c.primary : 'transparent',
            }}
          >
            <Text
              style={{
                fontSize: T.typography.caption,
                fontWeight: T.typography.semibold,
                color: viewMode === 'default' ? c.textOnPrimary : c.textSecondary,
              }}
            >
              {t('eod.view.default')}
            </Text>
          </Pressable>
          <Pressable
            testID="eod-view-custom"
            onPress={() => setViewMode('custom')}
            accessibilityRole="button"
            accessibilityState={{ selected: viewMode === 'custom' }}
            style={{
              paddingHorizontal: T.spacing.md,
              paddingVertical: T.spacing.xs,
              borderRadius: T.radius.md,
              borderWidth: 1,
              borderColor: viewMode === 'custom' ? c.primary : c.border,
              backgroundColor: viewMode === 'custom' ? c.primary : 'transparent',
            }}
          >
            <Text
              style={{
                fontSize: T.typography.caption,
                fontWeight: T.typography.semibold,
                color: viewMode === 'custom' ? c.textOnPrimary : c.textSecondary,
              }}
            >
              {t('eod.view.custom')}
            </Text>
          </Pressable>
          <View style={{ flex: 1 }} />
          {savedIds && savedIds.length > 0 ? (
            <Pressable
              testID="eod-reset-order"
              onPress={onResetOrder}
              hitSlop={8}
              accessibilityRole="button"
              accessibilityLabel={t('eod.view.reset')}
            >
              <Text style={{ fontSize: T.typography.caption, fontWeight: T.typography.semibold, color: c.primary }}>
                {t('eod.view.reset')}
              </Text>
            </Pressable>
          ) : null}
        </View>
      ) : null}
      {/* Items list */}
      {listLoading ? (
        <View style={styles.loadingPane} testID="eod-loading-pane">
          <ActivityIndicator size="large" color={c.primary} />
        </View>
      ) : vendors.length === 0 ? (
        <View style={styles.emptyPane}>
          <Text style={[styles.emptyText, { color: c.textSecondary }]}>
            {t(isLate ? 'eod.vendor.noneYesterday' : 'eod.vendor.noneToday')}
          </Text>
        </View>
      ) : items.length === 0 ? (
        <View style={styles.emptyPane}>
          <Text style={[styles.emptyText, { color: c.textSecondary }]}>
            {t('eod.list.empty')}
          </Text>
        </View>
      ) : viewMode === 'custom' ? (
        // Spec 103 — flat Custom view in the user's saved drag order. The
        // drag list keeps EVERY row mounted (un-windowed) inside a ScrollView
        // so the gate jump (DOM focus → scroll-into-view on web) can reach any
        // row. Drag/▲▼ reorder is disabled while a search is active (the
        // visible subset isn't the full order — re-dragging a filtered list
        // would drop the hidden ids). The shared `renderEodRow` body is
        // byte-identical to the default view.
        <ScrollView
          testID="eod-item-list"
          style={styles.itemListBody}
          contentContainerStyle={styles.itemList}
        >
          {visibleItems.length === 0 ? (
            <View style={styles.emptyPane}>
              <Text style={[styles.emptyText, { color: c.textSecondary }]}>
                {t('eod.list.noMatch')}
              </Text>
            </View>
          ) : search.trim() ? (
            // Search active → render the matching rows in custom relative
            // order, but WITHOUT the reorder affordance (reorder needs the
            // full set). Clearing the search restores drag.
            visibleItems.map((item) => (
              <View key={item.id} style={{ marginBottom: T.spacing.sm }}>
                {renderEodRow(item)}
              </View>
            ))
          ) : (
            <CountOrderDragList
              items={visibleItems}
              onReorder={onReorder}
              renderRow={renderEodRow}
              moveUpLabel={t('eod.reorder.moveUp')}
              moveDownLabel={t('eod.reorder.moveDown')}
            />
          )}
        </ScrollView>
      ) : (
        <FlatList
          ref={listRef}
          testID="eod-item-list"
          data={visibleItems}
          keyExtractor={(i) => i.id}
          // Render the WHOLE per-vendor list un-windowed (small — tens of rows,
          // mirrors WeeklyCount) so every row's counted state + custom order
          // render in one pass. The completeness-gate "jump to first uncounted"
          // now OPENS THE SHEET on that item (pendingFocusId effect) rather than
          // scrolling, so no scrollToIndex / onScrollToIndexFailed recovery is
          // needed.
          initialNumToRender={visibleItems.length + 10}
          maxToRenderPerBatch={visibleItems.length + 10}
          windowSize={Math.max(21, visibleItems.length)}
          ListEmptyComponent={
            <View style={styles.emptyPane}>
              <Text style={[styles.emptyText, { color: c.textSecondary }]}>
                {t('eod.list.noMatch')}
              </Text>
            </View>
          }
          // flex: 1 claims the leftover vertical space between the pinned
          // header (+ banners + vendor switcher) and the pinned footer
          // (queue indicator + Submit) so the list scrolls *inside* that
          // strip instead of pushing the footer below the viewport. Web
          // without this falls back to body-scroll and hides Submit;
          // native overflows the SafeAreaView. The empty/loading panes
          // above already use `flex: 1` — this restores symmetry on the
          // populated branch.
          style={styles.itemListBody}
          contentContainerStyle={styles.itemList}
          ItemSeparatorComponent={() => <View style={styles.itemSeparator} />}
          renderItem={({ item }) => renderEodRow(item)}
        />
      )}

      {/* Footer — queue indicator + submit */}
      <View
        style={[
          styles.footer,
          { backgroundColor: c.surface, borderTopColor: c.border },
        ]}
      >
        <QueueIndicator pending={pending} draining={draining} testID="eod-queue-indicator" />
        <View style={styles.submitWrap}>
          {/* Spec 211: the footer is inert while the list loads (`listLoading`).
              The state behind the pane belongs to the previous scope. */}
          {/* Spec 129 — EDITING shows a Cancel affordance above the primary
              button (revert to the last-submitted values + re-lock). */}
          {existing != null && editing ? (
            <Button
              label={t('eod.cancel')}
              variant="secondary"
              onPress={onCancelEdit}
              disabled={listLoading}
              testID="eod-cancel-edit"
            />
          ) : null}
          {/* SUBMITTED_LOCKED → "Edit" (unlock, never gated by count-complete);
              UNSUBMITTED / EDITING → "Submit". */}
          {inputsLocked ? (
            <Button
              label={t('eod.edit')}
              onPress={() => setEditing(true)}
              disabled={listLoading}
              testID="eod-submit"
            />
          ) : (
            <Button
              label={submitting ? t('eod.submitting') : t('eod.submit')}
              onPress={onSubmit}
              disabled={items.length === 0 || forbidden || listLoading}
              loading={submitting}
              testID="eod-submit"
            />
          )}
        </View>
      </View>

      {/* Spec 141 — the keypad-entry sheet. Mounted once; `visible` tracks
          whether a well has been tapped (sheetItem derived from sheetItemId). */}
      <StaffKeypadSheet
        visible={!!sheetItem}
        item={sheetItem}
        displayName={
          sheetItem
            ? getLocalizedName({ name: sheetItem.name, i18nNames: sheetItem.i18nNames }, locale)
            : ''
        }
        activeField={seatedField}
        setActiveField={setActiveField}
        caseValue={sheetDisplay?.caseRaw ?? ''}
        unitValue={sheetDisplay?.unitRaw ?? ''}
        runningTotal={sheetTotal}
        noNeed={sheetDisplay?.noNeed ?? false}
        onNoNeed={onSheetNoNeed}
        isDone={isDone}
        onKey={onKey}
        onSkip={onSkip}
        onNext={onNext}
        onClose={closeSheet}
      />

      {/* Spec 208 — post-submit "another vendor needs counting" prompt.
          Visible iff a red chip remains after the just-submitted vendor. */}
      <StaffNextVendorSheet
        visible={nextVendor !== null}
        vendorName={nextVendor?.name ?? ''}
        outcome={postSubmitPrompt?.outcome ?? null}
        skippedCount={postSubmitPrompt?.skippedCount}
        onContinue={onNextVendorContinue}
        onLater={onNextVendorLater}
      />
    </SafeAreaView>
  );
}

const makeStyles = (T: StaffTokens) => StyleSheet.create({
  container: {
    // Absolute-fill the React Navigation card (the nearest positioned
    // ancestor) instead of relying on `flex: 1` in the flow. On
    // react-native-web, RN-Navigation's screen-wrapper sets
    // `min-height: 100%` + `flex: 0 0 auto`, which lets it GROW with
    // content past the viewport — that pushes the pinned footer
    // (Submit) below the fold and turns the page into body-scroll. The
    // absoluteFillObject sizes us to the Card (≈100vh), so the inner
    // FlatList (also flex: 1) becomes the scroll container and the
    // header/footer stay pinned. Native Yoga treats the same shape
    // identically; SafeAreaView's `edges` padding still applies.
    ...StyleSheet.absoluteFillObject,
  },
  empty: {
    flex: 1,
    alignItems: 'center',
    justifyContent: 'center',
  },
  header: {
    paddingHorizontal: T.spacing.lg,
    paddingVertical: T.spacing.md,
    borderBottomWidth: 1,
  },
  headerRow: {
    flexDirection: 'row',
    alignItems: 'center',
    justifyContent: 'space-between',
    gap: T.spacing.md,
  },
  // Spec 141 (AC-8) — Today / Yesterday restyled to a full-width, touch-first
  // 2-cell day strip: still exactly two states ([1, 0] order preserved), just
  // larger targets. NOT a 7-day strip (out of scope — a wider date range would
  // change which dates staff may submit for).
  dateToggle: {
    flexDirection: 'row',
    alignSelf: 'stretch',
    marginTop: T.spacing.sm,
    borderRadius: T.radius.md,
    overflow: 'hidden',
    gap: T.spacing.xs,
  },
  dateSegment: {
    flex: 1,
    minHeight: T.touchTarget.min * 1.5,
    paddingHorizontal: T.spacing.md,
    borderWidth: 1,
    borderRadius: T.radius.md,
    alignItems: 'center',
    justifyContent: 'center',
  },
  dateSegmentText: {
    fontSize: T.typography.body,
  },
  // Spec 141 (AC-10) — thin progress bar under the "X of N counted" label.
  progressTrack: {
    height: Math.max(2, T.spacing.xs),
    borderRadius: T.radius.pill,
    marginTop: T.spacing.xs,
    overflow: 'hidden',
  },
  progressFill: {
    height: '100%',
    borderRadius: T.radius.pill,
  },
  storePressable: {
    flex: 1,
    minWidth: 0,
    paddingVertical: T.spacing.sm,
    paddingHorizontal: T.spacing.sm,
    borderRadius: T.radius.sm,
  },
  storeName: {
    fontSize: T.typography.title,
    fontWeight: T.typography.bold,
  },
  todayLabel: {
    fontSize: T.typography.caption,
    marginTop: 2,
  },
  vendorSwitcher: {
    paddingTop: T.spacing.sm,
    paddingBottom: T.spacing.sm,
    borderBottomWidth: 1,
  },
  vendorChipRow: {
    paddingHorizontal: T.spacing.lg,
    gap: T.spacing.sm,
  },
  vendorChip: {
    paddingVertical: T.spacing.sm,
    paddingHorizontal: T.spacing.md,
    borderRadius: T.radius.pill,
    borderWidth: 1,
    minHeight: 36,
    justifyContent: 'center',
  },
  vendorChipText: {
    fontSize: T.typography.body,
  },
  // Spec 129 — count-status badge in the chip's top-right corner. The
  // surface-colored ring keeps it legible on both the unselected (surface)
  // and selected (primary) chip backgrounds.
  vendorStatusDot: {
    position: 'absolute',
    top: 3,
    right: 3,
    width: 12,
    height: 12,
    borderRadius: 6,
    borderWidth: 1.5,
  },
  vendorSingleRow: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: T.spacing.sm,
  },
  // Inline (not absolute) badge for the lone-vendor label row.
  vendorStatusDotInline: {
    width: 12,
    height: 12,
    borderRadius: 6,
    borderWidth: 1.5,
  },
  vendorLabel: {
    paddingHorizontal: T.spacing.lg,
    fontSize: T.typography.body,
    fontWeight: T.typography.semibold,
  },
  loadingPane: {
    flex: 1,
    alignItems: 'center',
    justifyContent: 'center',
  },
  emptyPane: {
    flex: 1,
    alignItems: 'center',
    justifyContent: 'center',
    padding: T.spacing.xl,
  },
  emptyText: {
    fontSize: T.typography.body,
    textAlign: 'center',
  },
  itemListBody: {
    flex: 1,
  },
  itemList: {
    paddingHorizontal: T.spacing.lg,
    paddingTop: T.spacing.sm,
    paddingBottom: T.spacing.lg,
  },
  itemSeparator: {
    height: T.spacing.sm,
  },
  // Spec 141 — the count-row body (indicator + thumb + wells) now lives in
  // StaffEodCountRow; the row-content styles moved with it.
  footer: {
    paddingHorizontal: T.spacing.lg,
    paddingTop: T.spacing.md,
    paddingBottom: T.spacing.md,
    borderTopWidth: 1,
    gap: T.spacing.sm,
  },
  submitWrap: {
    width: '100%',
    gap: T.spacing.sm,
  },
});

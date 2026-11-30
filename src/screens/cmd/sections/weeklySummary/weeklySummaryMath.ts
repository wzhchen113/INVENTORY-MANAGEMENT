// src/screens/cmd/sections/weeklySummary/weeklySummaryMath.ts
//
// Spec 212 (P1) — the pure helpers behind the weekly count summary tab. They
// turn the server's row sets (`report_weekly_count_summary` +
// `report_weekly_count_lowstock`) into dollars and classifications using
// TODAY's catalog values from the `inventory` slice (OQ-3 A: both counts are
// valued at today's cost).
//
// PURE: no React, no theme, no supabase, no store. The jest suite imports this
// file directly (same posture as `countHistoryPar.ts`).
//
// Cost basis (spec 104 / 207): `costPerUnit` is per EACH, so a counted unit
// costs `costPerUnit × subUnitSize` (subUnitSize defaults to 1). This is the
// same bridge `ReconciliationSection` and `getInventoryValue` use.

import type {
  WeeklyCountSummaryEntry,
  WeeklyCountPreviousOnlyEntry,
  WeeklyCountLowStockRow,
} from '../../../../types';

// ── The minimal per-item shape the helpers read (`InventoryItem` is a
// superset). Structural so the jest fixtures stay small.
export interface SummaryItem {
  id: string;
  name: string;
  category: string;
  unit: string;
  costPerUnit: number | null;
  subUnitSize: number;
  parLevel: number;
  caseQty: number;
}

export type SummaryItemIndex = ReadonlyMap<string, SummaryItem>;

/** AC-P1-10 (OQ-7): overstock is strictly more than this multiple of par. */
export const OVERSTOCK_PAR_MULTIPLE = 2;
/** AC-P1-11 (OQ-7): "not moving" needs this many identical weekly counts. */
export const NOT_MOVING_MIN_COUNTS = 3;

/**
 * Index the store's CURRENT inventory by item id. Only rows of `storeId` are
 * kept (an item resolves from inventory by `id` AND `storeId`, D-2).
 */
export function buildItemIndex(
  inventory: readonly (SummaryItem & { storeId: string })[],
  storeId: string,
): Map<string, SummaryItem> {
  const m = new Map<string, SummaryItem>();
  for (const i of inventory) {
    if (i.storeId !== storeId) continue;
    m.set(i.id, i);
  }
  return m;
}

/** Dollar cost of ONE counted unit, or null when the item can't be valued
 *  (unresolved — AC-P1-4 — or no cost — AC-P1-3). */
export function unitCost(item: SummaryItem | undefined | null): number | null {
  if (!item) return null;
  const c = item.costPerUnit;
  if (c == null || !Number.isFinite(c) || c <= 0) return null;
  return c * (item.subUnitSize || 1);
}

/**
 * Line value = qty × costPerUnit × subUnitSize at today's cost. `null` when the
 * item is unresolved (deleted since the count) or has no cost: such lines are
 * excluded from $ totals, never valued at $0.
 */
export function lineValue(qty: number, item: SummaryItem | undefined | null): number | null {
  const u = unitCost(item);
  return u == null ? null : qty * u;
}

// ── Value on hand (AC-P1-1 / 3 / 4 / 5) ─────────────────────────────────

export interface CategoryValue {
  category: string;
  value: number;
  itemCount: number;
}

export interface ValueOnHand {
  /** Σ line value over every valued entry of THIS count. */
  total: number;
  /** Valued entries only, by the item's CURRENT category, $ descending. */
  byCategory: CategoryValue[];
  /** Entries excluded from $ (no cost, or the item no longer resolves). */
  cantValue: { count: number; itemIds: string[] };
  /** Entries that were valued. */
  valuedCount: number;
}

export const UNCATEGORIZED = 'Uncategorized';

export function valueOnHand(
  entries: readonly WeeklyCountSummaryEntry[],
  items: SummaryItemIndex,
): ValueOnHand {
  let total = 0;
  let valuedCount = 0;
  const cantValueIds: string[] = [];
  const cats = new Map<string, CategoryValue>();
  for (const e of entries) {
    const item = items.get(e.itemId);
    const v = lineValue(e.qty, item);
    if (v == null || !item) {
      cantValueIds.push(e.itemId);
      continue;
    }
    total += v;
    valuedCount += 1;
    const cat = item.category || UNCATEGORIZED;
    const row = cats.get(cat) ?? { category: cat, value: 0, itemCount: 0 };
    row.value += v;
    row.itemCount += 1;
    cats.set(cat, row);
  }
  const byCategory = Array.from(cats.values()).sort(
    (a, b) => b.value - a.value || a.category.localeCompare(b.category),
  );
  return {
    total,
    byCategory,
    cantValue: { count: cantValueIds.length, itemIds: cantValueIds },
    valuedCount,
  };
}

// ── Change vs last week (AC-P1-2, OQ-4) ─────────────────────────────────

export interface ChangeVsLast {
  /** this − previous over both-counted, valued items. */
  delta: number;
  /** delta ÷ previous × 100, or null when the previous side is 0. */
  pct: number | null;
  bothCountedPrev: number;
  bothCountedThis: number;
  /** Both-counted items that entered the comparison (valued). */
  comparedCount: number;
  /**
   * Items counted in only ONE of the two weeks, left out of the comparison.
   * `value` is Σ line value from whichever count contains the item (valued
   * items only; an unvalued one still counts toward `count`).
   */
  excluded: { count: number; value: number };
}

export function changeVsLast(
  entries: readonly WeeklyCountSummaryEntry[],
  previousOnly: readonly WeeklyCountPreviousOnlyEntry[],
  items: SummaryItemIndex,
): ChangeVsLast {
  let prevSum = 0;
  let thisSum = 0;
  let comparedCount = 0;
  let excludedCount = 0;
  let excludedValue = 0;

  for (const e of entries) {
    const item = items.get(e.itemId);
    if (e.prevQty == null) {
      // Counted this week only (null ≠ 0: never treat it as "was zero").
      excludedCount += 1;
      const v = lineValue(e.qty, item);
      if (v != null) excludedValue += v;
      continue;
    }
    const u = unitCost(item);
    if (u == null) continue; // no cost / unresolved → can't-value note
    prevSum += e.prevQty * u;
    thisSum += e.qty * u;
    comparedCount += 1;
  }
  for (const p of previousOnly) {
    excludedCount += 1;
    const v = lineValue(p.qty, items.get(p.itemId));
    if (v != null) excludedValue += v;
  }

  const delta = thisSum - prevSum;
  return {
    delta,
    pct: prevSum !== 0 ? (delta / prevSum) * 100 : null,
    bothCountedPrev: prevSum,
    bothCountedThis: thisSum,
    comparedCount,
    excluded: { count: excludedCount, value: excludedValue },
  };
}

// ── Overstock (AC-P1-10 / 12) ───────────────────────────────────────────

export interface OverstockRow {
  itemId: string;
  name: string;
  unit: string;
  qty: number;
  par: number;
  /** qty ÷ par (e.g. 3.4 → "3.4× par"). */
  multiple: number;
  /** (qty − par) × costPerUnit × subUnitSize; null when the item has no cost. */
  aboveParValue: number | null;
}

/** $ descending with unvalued rows last, then name. */
function byValueDesc<T extends { name: string }>(val: (r: T) => number | null) {
  return (a: T, b: T) => {
    const va = val(a);
    const vb = val(b);
    if (va == null && vb != null) return 1;
    if (vb == null && va != null) return -1;
    if (va != null && vb != null && va !== vb) return vb - va;
    return a.name.localeCompare(b.name);
  };
}

export function classifyOverstock(
  entries: readonly WeeklyCountSummaryEntry[],
  items: SummaryItemIndex,
): OverstockRow[] {
  const rows: OverstockRow[] = [];
  for (const e of entries) {
    const item = items.get(e.itemId);
    if (!item) continue;
    const par = item.parLevel;
    if (!(par > 0)) continue;
    if (!(e.qty > OVERSTOCK_PAR_MULTIPLE * par)) continue;
    rows.push({
      itemId: e.itemId,
      name: item.name || e.itemName || '',
      unit: item.unit,
      qty: e.qty,
      par,
      multiple: e.qty / par,
      aboveParValue: lineValue(e.qty - par, item),
    });
  }
  return rows.sort(byValueDesc((r) => r.aboveParValue));
}

// ── Not moving (AC-P1-11 / 12) ──────────────────────────────────────────

export interface NotMovingRow {
  itemId: string;
  name: string;
  unit: string;
  qty: number;
  /** Consecutive weekly counts (this one included) with the same qty. */
  streak: number;
  /** Line value at today's cost; null when the item can't be valued. */
  value: number | null;
}

export interface NotMovingResult {
  /** The store has fewer than 3 weekly counts up to and including this one. */
  needsMoreCounts: boolean;
  rows: NotMovingRow[];
}

export function classifyNotMoving(
  entries: readonly WeeklyCountSummaryEntry[],
  chainDepth: number,
  items: SummaryItemIndex,
): NotMovingResult {
  if (chainDepth < NOT_MOVING_MIN_COUNTS) return { needsMoreCounts: true, rows: [] };
  const rows: NotMovingRow[] = [];
  for (const e of entries) {
    if (!(e.unchangedStreak >= NOT_MOVING_MIN_COUNTS)) continue;
    if (!(e.qty > 0)) continue;
    const item = items.get(e.itemId);
    rows.push({
      itemId: e.itemId,
      name: item?.name || e.itemName || '',
      unit: item?.unit ?? '',
      qty: e.qty,
      streak: e.unchangedStreak,
      value: lineValue(e.qty, item),
    });
  }
  return { needsMoreCounts: false, rows: rows.sort(byValueDesc((r) => r.value)) };
}

// ── Urgent restock (AC-P1-6 … 9, D-3) ───────────────────────────────────

export interface UrgentRow {
  itemId: string;
  name: string;
  unit: string;
  onHand: number;
  par: number;
  caseQty: number;
  /** Raw case / loose split from the count entry (null when not recorded). */
  cases: number | null;
  each: number | null;
  /** onHand ÷ usagePerDay, or null = "no usage data". Unrounded. */
  daysLeft: number | null;
  nextDeliveryDate: string | null;
  nextVendorName: string | null;
  /** False = no parseable delivery day for any of the item's vendors, so
   *  `nextDeliveryDate` is the 7-day fallback (rendered "(est.)"). */
  scheduleKnown: boolean;
}

/**
 * Urgent iff today's par > 0, the COUNTED on-hand is below it, and the RPC's
 * `low_stock` (runs out before the next delivery) is true. Items with no
 * vendor link have no RPC row, so they can never be urgent (AC-P1-9). Sorted
 * by days left ascending (no-usage rows last), then name.
 */
export function classifyUrgent(
  lowStockRows: readonly WeeklyCountLowStockRow[],
  entries: readonly WeeklyCountSummaryEntry[],
  items: SummaryItemIndex,
): UrgentRow[] {
  const entryById = new Map<string, WeeklyCountSummaryEntry>();
  for (const e of entries) entryById.set(e.itemId, e);
  const rows: UrgentRow[] = [];
  for (const r of lowStockRows) {
    const item = items.get(r.itemId);
    if (!item) continue;
    const par = item.parLevel;
    if (!(par > 0)) continue;
    if (!(r.onHand < par)) continue;
    if (r.lowStock !== true) continue;
    const entry = entryById.get(r.itemId);
    rows.push({
      itemId: r.itemId,
      name: item.name || r.itemName,
      unit: item.unit || r.unit,
      onHand: r.onHand,
      par,
      caseQty: item.caseQty,
      cases: entry?.cases ?? null,
      each: entry?.each ?? null,
      daysLeft: r.usagePerDay > 0 ? r.onHand / r.usagePerDay : null,
      nextDeliveryDate: r.nextDeliveryDate,
      nextVendorName: r.nextVendorName,
      scheduleKnown: r.scheduleKnown,
    });
  }
  return rows.sort((a, b) => {
    if (a.daysLeft == null && b.daysLeft != null) return 1;
    if (b.daysLeft == null && a.daysLeft != null) return -1;
    if (a.daysLeft != null && b.daysLeft != null && a.daysLeft !== b.daysLeft) {
      return a.daysLeft - b.daysLeft;
    }
    return a.name.localeCompare(b.name);
  });
}

/** `{ itemId → counted on-hand }` for the spec 105 suggestion fetch. */
export function urgentOnHandMap(rows: readonly UrgentRow[]): Record<string, number> {
  const m: Record<string, number> = {};
  for (const r of rows) m[r.itemId] = r.onHand;
  return m;
}

// ── Formatting (pure, locale-neutral numerics) ──────────────────────────

/** Round to 1 decimal place. */
export function round1(n: number): number {
  return Math.round(n * 10) / 10;
}

/** "$1,234.56" — to the cent, with thousands separators. */
export function formatMoney(n: number): string {
  const neg = n < 0;
  const cents = Math.round(Math.abs(n) * 100);
  const whole = Math.floor(cents / 100);
  const frac = String(cents % 100).padStart(2, '0');
  const grouped = String(whole).replace(/\B(?=(\d{3})+(?!\d))/g, ',');
  return `${neg ? '−' : ''}$${grouped}.${frac}`;
}

/** "+$12.30" / "−$4.00" / "$0.00". */
export function formatSignedMoney(n: number): string {
  const cents = Math.round(n * 100);
  if (cents === 0) return '$0.00';
  return cents > 0 ? `+${formatMoney(n)}` : formatMoney(n);
}

/** "+4.2%" / "−1.0%" / "0.0%". */
export function formatSignedPct(n: number): string {
  const r = round1(n);
  if (r === 0) return '0.0%';
  return `${r > 0 ? '+' : '−'}${Math.abs(r).toFixed(1)}%`;
}

/** Quantity: up to 2 decimals, trailing zeros dropped. */
export function formatQty(n: number): string {
  if (!Number.isFinite(n)) return '0';
  const rounded = Math.round(n * 100) / 100;
  return Number.isInteger(rounded) ? String(rounded) : rounded.toFixed(2).replace(/\.?0+$/, '');
}

/**
 * Counted on-hand, matching the history detail's cases + loose split: for a
 * case item with at least one full case recorded, "2 cs + 3 lb (27 lb)";
 * otherwise just the total, "27 lb" (a "0 cs + 0 lb (0 lb)" split adds noise).
 */
export function formatCountedOnHand(
  qty: number,
  cases: number | null,
  each: number | null,
  caseQty: number,
  unit: string,
): string {
  const u = (unit || '').trim();
  const total = u ? `${formatQty(qty)} ${u}` : formatQty(qty);
  if (caseQty > 1 && cases != null && cases > 0) {
    const loose = u ? `${formatQty(each ?? 0)} ${u}` : formatQty(each ?? 0);
    return `${formatQty(cases)} cs + ${loose} (${total})`;
  }
  return total;
}

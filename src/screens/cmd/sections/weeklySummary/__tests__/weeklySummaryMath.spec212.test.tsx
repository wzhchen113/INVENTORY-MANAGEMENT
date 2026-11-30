// src/screens/cmd/sections/weeklySummary/__tests__/weeklySummaryMath.spec212.test.tsx
//
// Spec 212 (P1, section G jest) — the pure helpers behind the weekly count
// summary tab:
//   • value on hand, incl. the sub-unit bridge (AC-P1-1), no-cost and
//     unresolved items left out of $ (AC-P1-3 / 4), category breakdown
//     (AC-P1-5);
//   • change vs last week on both-counted items only, with the OQ-4 exclusion
//     note (AC-P1-2), and `prevQty: null` never read as 0;
//   • overstock at the 2× edge (AC-P1-10);
//   • not moving with chainDepth < 3 and the streak threshold (AC-P1-11);
//   • urgent classification from RPC rows (AC-P1-6 … 9, D-3);
//   • the empty states (first count → no change object; no counts).
//
// `.test.tsx` only so the jsdom `component` project (which owns
// src/screens/**) picks it up; the module under test is pure TS.

import type {
  WeeklyCountSummaryEntry,
  WeeklyCountPreviousOnlyEntry,
  WeeklyCountLowStockRow,
} from '../../../../../types';
import {
  buildItemIndex,
  lineValue,
  unitCost,
  valueOnHand,
  changeVsLast,
  classifyOverstock,
  classifyNotMoving,
  classifyUrgent,
  urgentOnHandMap,
  formatMoney,
  formatSignedMoney,
  formatSignedPct,
  formatCountedOnHand,
  UNCATEGORIZED,
  type SummaryItem,
} from '../weeklySummaryMath';

const STORE = 'store-1';

function item(over: Partial<SummaryItem> & { id: string }): SummaryItem & { storeId: string } {
  return {
    name: over.id,
    category: 'Dry goods',
    unit: 'ea',
    costPerUnit: 1,
    subUnitSize: 1,
    parLevel: 0,
    caseQty: 1,
    storeId: STORE,
    ...over,
  };
}

function entry(over: Partial<WeeklyCountSummaryEntry> & { itemId: string }): WeeklyCountSummaryEntry {
  return {
    itemName: over.itemId,
    qty: 0,
    cases: null,
    each: null,
    prevQty: null,
    unchangedStreak: 1,
    ...over,
  };
}

function lowRow(over: Partial<WeeklyCountLowStockRow> & { itemId: string }): WeeklyCountLowStockRow {
  return {
    itemName: over.itemId,
    unit: 'ea',
    onHand: 0,
    parLevel: 0,
    nextDeliveryDate: '2026-12-03',
    daysUntil: 3,
    usagePerDay: 0,
    projectedOnHand: 0,
    lowStock: false,
    nextVendorId: 'v-1',
    nextVendorName: 'Sysco',
    scheduleKnown: true,
    ...over,
  };
}

// Fixture inventory (today's catalog values).
//   cheese: per-each $0.50, 10 each per counted unit (sub-unit bridge)
//   rice:   per-each $2, plain each item
//   nocost: no cost → can't value
//   other-store: same id shape, different store → never resolves here
const INVENTORY = [
  item({ id: 'cheese', category: 'Dairy', unit: 'case', costPerUnit: 0.5, subUnitSize: 10, parLevel: 4, caseQty: 1 }),
  item({ id: 'rice', category: 'Dry goods', unit: 'lb', costPerUnit: 2, subUnitSize: 1, parLevel: 10 }),
  item({ id: 'nocost', category: 'Dry goods', costPerUnit: 0, parLevel: 5 }),
  item({ id: 'blank-cat', category: '', costPerUnit: 1, parLevel: 0 }),
  { ...item({ id: 'foreign', costPerUnit: 100 }), storeId: 'store-2' },
];
const ITEMS = buildItemIndex(INVENTORY, STORE);

describe('lineValue / unitCost — the sub-unit bridge (AC-P1-1)', () => {
  it('values qty × costPerUnit × subUnitSize, not qty × costPerUnit', () => {
    const cheese = ITEMS.get('cheese')!;
    expect(lineValue(3, cheese)).toBeCloseTo(15); // 3 × 0.5 × 10
    expect(lineValue(3, cheese)).not.toBeCloseTo(1.5); // the un-bridged figure
    expect(unitCost(cheese)).toBeCloseTo(5);
  });

  it('defaults subUnitSize to 1 when it is 0', () => {
    expect(lineValue(4, { ...ITEMS.get('rice')!, subUnitSize: 0 })).toBeCloseTo(8);
  });

  it('returns null (never $0) for no cost or an unresolved item (AC-P1-3 / 4)', () => {
    expect(lineValue(5, ITEMS.get('nocost'))).toBeNull();
    expect(lineValue(5, { ...ITEMS.get('rice')!, costPerUnit: null })).toBeNull();
    expect(lineValue(5, undefined)).toBeNull();
  });

  it('only indexes the summary store’s items', () => {
    expect(ITEMS.has('foreign')).toBe(false);
  });
});

describe('valueOnHand (AC-P1-1 / 3 / 4 / 5)', () => {
  const entries = [
    entry({ itemId: 'cheese', qty: 3 }), // $15
    entry({ itemId: 'rice', qty: 4 }), // $8
    entry({ itemId: 'blank-cat', qty: 2 }), // $2
    entry({ itemId: 'nocost', qty: 9 }), // can't value
    entry({ itemId: 'deleted', qty: 7, itemName: null }), // unresolved
    entry({ itemId: 'foreign', qty: 1 }), // another store's item → unresolved
  ];

  it('sums every valued entry to the cent', () => {
    const v = valueOnHand(entries, ITEMS);
    expect(v.total).toBeCloseTo(25);
    expect(formatMoney(v.total)).toBe('$25.00');
    expect(v.valuedCount).toBe(3);
  });

  it('lists no-cost and unresolved entries in the can’t-value note', () => {
    const v = valueOnHand(entries, ITEMS);
    expect(v.cantValue.count).toBe(3);
    expect(v.cantValue.itemIds.sort()).toEqual(['deleted', 'foreign', 'nocost']);
  });

  it('breaks down by current category, $ descending, blank → Uncategorized', () => {
    const v = valueOnHand(entries, ITEMS);
    expect(v.byCategory.map((c) => [c.category, Math.round(c.value * 100) / 100, c.itemCount])).toEqual([
      ['Dairy', 15, 1],
      ['Dry goods', 8, 1],
      [UNCATEGORIZED, 2, 1],
    ]);
  });

  it('an empty count values to $0 with nothing to note', () => {
    const v = valueOnHand([], ITEMS);
    expect(v.total).toBe(0);
    expect(v.byCategory).toEqual([]);
    expect(v.cantValue.count).toBe(0);
  });
});

describe('changeVsLast — both-counted only (AC-P1-2, OQ-4)', () => {
  it('compares both-counted items at today’s cost and notes the rest', () => {
    const entries = [
      entry({ itemId: 'cheese', qty: 3, prevQty: 2 }), // this $15, prev $10
      entry({ itemId: 'rice', qty: 4, prevQty: 5 }), // this $8, prev $10
      entry({ itemId: 'blank-cat', qty: 6, prevQty: null }), // this week only: $6
    ];
    const previousOnly: WeeklyCountPreviousOnlyEntry[] = [
      { itemId: 'rice-2', itemName: 'gone', qty: 1 }, // unresolved → counted, $0 of value
      { itemId: 'cheese', itemName: 'cheese', qty: 1 } as WeeklyCountPreviousOnlyEntry, // valued $5
    ];
    const c = changeVsLast(entries, previousOnly, ITEMS);
    expect(c.bothCountedThis).toBeCloseTo(23);
    expect(c.bothCountedPrev).toBeCloseTo(20);
    expect(c.delta).toBeCloseTo(3);
    expect(c.pct).toBeCloseTo(15);
    expect(c.comparedCount).toBe(2);
    expect(c.excluded.count).toBe(3);
    expect(c.excluded.value).toBeCloseTo(11); // $6 (this week only) + $5 (previous only)
  });

  it('treats prevQty: null as "not counted", never as 0', () => {
    const c = changeVsLast([entry({ itemId: 'rice', qty: 4, prevQty: null })], [], ITEMS);
    // A `?? 0` bug would report delta +$8 with comparedCount 1.
    expect(c.comparedCount).toBe(0);
    expect(c.delta).toBe(0);
    expect(c.excluded.count).toBe(1);
  });

  it('a counted zero last week IS compared', () => {
    const c = changeVsLast([entry({ itemId: 'rice', qty: 4, prevQty: 0 })], [], ITEMS);
    expect(c.comparedCount).toBe(1);
    expect(c.delta).toBeCloseTo(8);
    expect(c.pct).toBeNull(); // previous side is $0
  });

  it('drops no-cost items from both sides', () => {
    const c = changeVsLast([entry({ itemId: 'nocost', qty: 9, prevQty: 1 })], [], ITEMS);
    expect(c.comparedCount).toBe(0);
    expect(c.delta).toBe(0);
    expect(c.excluded.count).toBe(0);
  });

  it('N = 0 when every item was counted both weeks (the note is omitted)', () => {
    const c = changeVsLast([entry({ itemId: 'rice', qty: 4, prevQty: 4 })], [], ITEMS);
    expect(c.excluded).toEqual({ count: 0, value: 0 });
  });
});

describe('classifyOverstock — strictly more than 2× par (AC-P1-10 / 12)', () => {
  it('flags qty > 2 × par only, with multiple and $ above par', () => {
    const rows = classifyOverstock(
      [
        entry({ itemId: 'rice', qty: 20 }), // exactly 2× par 10 → NOT overstock
        entry({ itemId: 'cheese', qty: 13.6 }), // 3.4× par 4; above par 9.6 × $5 = $48
        entry({ itemId: 'nocost', qty: 11 }), // 2.2× par 5, no cost
        entry({ itemId: 'blank-cat', qty: 50 }), // par 0 → never
        entry({ itemId: 'deleted', qty: 99 }), // unresolved → never
      ],
      ITEMS,
    );
    expect(rows.map((r) => r.itemId)).toEqual(['cheese', 'nocost']); // $ desc, unvalued last
    expect(rows[0].multiple).toBeCloseTo(3.4);
    expect(rows[0].aboveParValue).toBeCloseTo(48);
    expect(rows[1].aboveParValue).toBeNull();
  });

  it('20.01 against par 10 is overstock', () => {
    expect(classifyOverstock([entry({ itemId: 'rice', qty: 20.01 })], ITEMS)).toHaveLength(1);
  });
});

describe('classifyNotMoving (AC-P1-11 / 12)', () => {
  const entries = [
    entry({ itemId: 'rice', qty: 4, unchangedStreak: 3 }), // $8
    entry({ itemId: 'cheese', qty: 2, unchangedStreak: 5 }), // $10
    entry({ itemId: 'blank-cat', qty: 7, unchangedStreak: 2 }), // streak too short
    entry({ itemId: 'nocost', qty: 0, unchangedStreak: 4 }), // qty 0 → not listed
  ];

  it('needs 3 weekly counts: chainDepth < 3 → needsMoreCounts, no rows', () => {
    expect(classifyNotMoving(entries, 2, ITEMS)).toEqual({ needsMoreCounts: true, rows: [] });
    expect(classifyNotMoving(entries, 1, ITEMS).needsMoreCounts).toBe(true);
  });

  it('lists streak ≥ 3 with qty > 0, $ descending', () => {
    const r = classifyNotMoving(entries, 3, ITEMS);
    expect(r.needsMoreCounts).toBe(false);
    expect(r.rows.map((x) => [x.itemId, x.streak])).toEqual([
      ['cheese', 5],
      ['rice', 3],
    ]);
    expect(r.rows[0].value).toBeCloseTo(10);
  });
});

describe('classifyUrgent — counted on-hand vs par vs next delivery (D-3)', () => {
  const entries = [
    entry({ itemId: 'rice', qty: 2, cases: null, each: 2 }),
    entry({ itemId: 'cheese', qty: 1, cases: 1, each: 0 }),
    entry({ itemId: 'nocost', qty: 0 }),
  ];

  it('urgent iff par > 0, onHand < par and low_stock; sorted by days left then name', () => {
    const rows = classifyUrgent(
      [
        lowRow({ itemId: 'rice', onHand: 2, usagePerDay: 1, lowStock: true }), // 2.0 days
        lowRow({ itemId: 'cheese', onHand: 1, usagePerDay: 2, lowStock: true }), // 0.5 days
        lowRow({ itemId: 'nocost', onHand: 0, usagePerDay: 0, lowStock: true }), // no usage → last
        lowRow({ itemId: 'blank-cat', onHand: 0, usagePerDay: 0, lowStock: true }), // par 0 → never
      ],
      entries,
      ITEMS,
    );
    expect(rows.map((r) => r.itemId)).toEqual(['cheese', 'rice', 'nocost']);
    expect(rows[0].daysLeft).toBeCloseTo(0.5);
    expect(rows[2].daysLeft).toBeNull();
    expect(rows[0].cases).toBe(1);
    expect(rows[0].nextVendorName).toBe('Sysco');
  });

  it('below par but NOT low_stock is not urgent (history detail covers it, AC-P1-9)', () => {
    expect(classifyUrgent([lowRow({ itemId: 'rice', onHand: 2, lowStock: false })], entries, ITEMS)).toEqual([]);
  });

  it('low_stock but at/above today’s par is not urgent', () => {
    expect(classifyUrgent([lowRow({ itemId: 'rice', onHand: 10, lowStock: true })], entries, ITEMS)).toEqual([]);
  });

  it('uses today’s inventory par, not the RPC par', () => {
    // RPC says par 1 (stale); today's par is 10 → still urgent.
    const rows = classifyUrgent([lowRow({ itemId: 'rice', onHand: 2, parLevel: 1, lowStock: true })], entries, ITEMS);
    expect(rows).toHaveLength(1);
    expect(rows[0].par).toBe(10);
  });

  it('an item with no RPC row (no vendor link) can never be urgent', () => {
    expect(classifyUrgent([], entries, ITEMS)).toEqual([]);
  });

  it('urgentOnHandMap feeds the spec 105 fetch with counted on-hand', () => {
    const rows = classifyUrgent(
      [lowRow({ itemId: 'rice', onHand: 2, usagePerDay: 1, lowStock: true })],
      entries,
      ITEMS,
    );
    expect(urgentOnHandMap(rows)).toEqual({ rice: 2 });
  });
});

describe('formatting', () => {
  it('money to the cent with separators and a real minus', () => {
    expect(formatMoney(1234.565)).toBe('$1,234.57');
    expect(formatMoney(-4)).toBe('−$4.00');
    expect(formatSignedMoney(12.3)).toBe('+$12.30');
    expect(formatSignedMoney(-0.001)).toBe('$0.00');
    expect(formatSignedPct(4.24)).toBe('+4.2%');
    expect(formatSignedPct(-1)).toBe('−1.0%');
  });

  it('counted on-hand shows cases + loose only for case items with ≥ 1 full case', () => {
    expect(formatCountedOnHand(27, 2, 3, 12, 'lb')).toBe('2 cs + 3 lb (27 lb)');
    expect(formatCountedOnHand(27, null, null, 12, 'lb')).toBe('27 lb');
    expect(formatCountedOnHand(3, 3, 0, 1, 'ea')).toBe('3 ea');
    expect(formatCountedOnHand(0, 0, 0, 200, 'each')).toBe('0 each');
  });
});

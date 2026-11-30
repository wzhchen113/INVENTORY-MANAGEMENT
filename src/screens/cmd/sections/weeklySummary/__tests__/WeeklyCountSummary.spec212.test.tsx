// src/screens/cmd/sections/weeklySummary/__tests__/WeeklyCountSummary.spec212.test.tsx
//
// Spec 212 (P1) — the summary.tsx tab body. Uses the REAL store, the REAL i18n
// catalog and the REAL pure helpers; only the db.ts boundary is mocked.
//   • AC-A2: "All stores" / no store renders the pick-a-store prompt and fires
//     no RPC at all.
//   • No weekly counts → the "No weekly counts yet" state, no toast.
//   • AC-A3: a first count shows "First weekly count: no comparison yet" and
//     "—" for the change; "not moving" shows "needs 3 weekly counts".
//   • A full fixture renders the window line, the value-on-hand total, the
//     OQ-4 exclusion note, urgent / overstock / not-moving rows and the
//     reserved "coming soon" panels.
//   • Picking another count reloads with that id; picking the newest goes
//     back to "latest" (null).
//   • Fix round: AC-P1-8 urgent-row content (rendered suggestion, next
//     delivery date + vendor, "(est.)" on a fallback date, "no usage data"),
//     and the SF-2 guard (loading state until the active store's inventory
//     has loaded; never $0.00 / "no cost" notes in the meantime).

import React from 'react';
import { render, fireEvent, waitFor, act } from '@testing-library/react-native';

jest.mock('react-native-toast-message', () => ({
  __esModule: true,
  default: { show: jest.fn(), hide: jest.fn() },
}));

jest.mock('../../../../../lib/supabase', () => ({
  __esModule: true,
  supabase: {
    auth: {
      getSession: jest.fn(() => Promise.resolve({ data: { session: null }, error: null })),
      onAuthStateChange: jest.fn(() => ({ data: { subscription: { unsubscribe: jest.fn() } } })),
    },
    from: jest.fn(),
    rpc: jest.fn(() => Promise.resolve({ data: null, error: null })),
    channel: jest.fn(() => ({ on: jest.fn().mockReturnThis(), subscribe: jest.fn(() => ({ unsubscribe: jest.fn() })) })),
    removeChannel: jest.fn(),
    functions: { invoke: jest.fn() },
  },
}));

const mockSummary = jest.fn();
const mockLow = jest.fn();
const mockReorder = jest.fn();
jest.mock('../../../../../lib/db', () => ({
  __esModule: true,
  fetchWeeklyCountSummary: (...a: unknown[]) => mockSummary(...a),
  fetchWeeklyCountLowStock: (...a: unknown[]) => mockLow(...a),
  fetchReorderForCountedOnHand: (...a: unknown[]) => mockReorder(...a),
}));

jest.mock('../../../../../theme/breakpoints', () => {
  const actual = jest.requireActual('../../../../../theme/breakpoints');
  return { ...actual, useIsPhone: () => false, useIsTablet: () => false, useIsDesktop: () => true, useIsCompact: () => false, useBreakpoint: () => 'desktop' };
});

import Toast from 'react-native-toast-message';
import WeeklyCountSummary from '../WeeklyCountSummary';
import { useStore } from '../../../../../store/useStore';
import type {
  WeeklyCountSummaryPayload,
  WeeklyCountLowStockRow,
  CountedReorderItem,
  InventoryItem,
} from '../../../../../types';

const INITIAL_STATE = useStore.getState();
const STORE = 'store-1';
const toastShow = (Toast as unknown as { show: jest.Mock }).show;

function inv(over: Partial<InventoryItem> & { id: string }): InventoryItem {
  return {
    catalogId: `cat-${over.id}`,
    name: over.id,
    category: 'Dry goods',
    unit: 'lb',
    costPerUnit: 1,
    currentStock: 0,
    parLevel: 0,
    averageDailyUsage: 0,
    safetyStock: 0,
    vendorId: 'v-1',
    vendorName: 'Sysco',
    usagePerPortion: 0,
    lastUpdatedBy: '',
    lastUpdatedAt: '',
    eodRemaining: 0,
    storeId: STORE,
    casePrice: 0,
    caseQty: 1,
    subUnitSize: 1,
    subUnitUnit: '',
    ...over,
  } as InventoryItem;
}

const REFS = [
  { id: 'c-3', countedAt: '2026-11-30T20:00:00Z', localDate: '2026-11-30' },
  { id: 'c-2', countedAt: '2026-11-23T20:00:00Z', localDate: '2026-11-23' },
  { id: 'c-1', countedAt: '2026-11-16T20:00:00Z', localDate: '2026-11-16' },
];

function full(): WeeklyCountSummaryPayload {
  return {
    storeId: STORE,
    weeklyCounts: REFS,
    count: REFS[0],
    previous: REFS[1],
    window: { startExclusive: '2026-11-23', endInclusive: '2026-11-30', days: 7 },
    chainDepth: 3,
    entries: [
      // Rice: $2/lb, below par 10, urgent
      { itemId: 'rice', itemName: 'Rice', qty: 2, cases: null, each: 2, prevQty: 6, unchangedStreak: 1 },
      // Salt: $1 × 10 sub-units, 25 > 2 × par 10 → overstock; unchanged 3 weeks
      { itemId: 'salt', itemName: 'Salt', qty: 25, cases: null, each: 25, prevQty: 25, unchangedStreak: 3 },
      // Foil: counted this week only → OQ-4 note
      { itemId: 'foil', itemName: 'Foil', qty: 4, cases: null, each: 4, prevQty: null, unchangedStreak: 1 },
    ],
    previousOnly: [],
  };
}

function seed() {
  useStore.setState({
    locale: 'en',
    // The active store's inventory has loaded (SF-2 guard), no switch in flight.
    inventoryLoadStatus: 'loaded',
    switching: null,
    inventory: [
      inv({ id: 'rice', name: 'Rice', costPerUnit: 2, parLevel: 10 }),
      inv({ id: 'salt', name: 'Salt', costPerUnit: 1, subUnitSize: 10, parLevel: 10 }),
      inv({ id: 'foil', name: 'Foil', costPerUnit: 3, parLevel: 0 }),
    ],
  });
}

beforeEach(() => {
  useStore.setState(INITIAL_STATE, true);
  seed();
  mockSummary.mockReset();
  mockLow.mockReset();
  mockReorder.mockReset();
  toastShow.mockClear();
  jest.spyOn(console, 'warn').mockImplementation(() => {});
});

afterEach(() => {
  (console.warn as jest.Mock).mockRestore?.();
});

describe('WeeklyCountSummary — AC-A2 pick-a-store prompt', () => {
  it.each([['__all__'], [''], [null]])('store %p shows the prompt and fires no RPC', (sid) => {
    const { getByText } = render(
      <WeeklyCountSummary storeId={sid} selectedCountId={null} onSelectCount={jest.fn()} refreshTick={0} />,
    );
    expect(getByText('Select a store to see its weekly count summary')).toBeTruthy();
    expect(mockSummary).not.toHaveBeenCalled();
    expect(mockLow).not.toHaveBeenCalled();
    expect(mockReorder).not.toHaveBeenCalled();
  });
});

describe('WeeklyCountSummary — empty states', () => {
  it('no weekly counts → "No weekly counts yet", no toast', async () => {
    mockSummary.mockResolvedValue({
      storeId: STORE, weeklyCounts: [], count: null, previous: null, window: null,
      chainDepth: 0, entries: [], previousOnly: [],
    });
    const { findByText } = render(
      <WeeklyCountSummary storeId={STORE} selectedCountId={null} onSelectCount={jest.fn()} refreshTick={0} />,
    );
    expect(await findByText('No weekly counts yet', {}, { timeout: 5000 })).toBeTruthy();
    expect(mockLow).not.toHaveBeenCalled();
    expect(toastShow).not.toHaveBeenCalled();
  });

  it('first weekly count → no comparison, "—" change, needs 3 counts', async () => {
    mockSummary.mockResolvedValue({
      ...full(),
      weeklyCounts: [REFS[2]],
      count: REFS[2],
      previous: null,
      window: null,
      chainDepth: 1,
      entries: full().entries.map((e) => ({ ...e, prevQty: null, unchangedStreak: 1 })),
    });
    mockLow.mockResolvedValue([]);
    const { findByText, getByTestId, getByText, queryByText } = render(
      <WeeklyCountSummary storeId={STORE} selectedCountId={null} onSelectCount={jest.fn()} refreshTick={0} />,
    );
    expect(await findByText('First weekly count: no comparison yet', {}, { timeout: 5000 })).toBeTruthy();
    expect(getByTestId('weekly-summary-change')).toHaveTextContent(/—/);
    expect(getByText('needs a previous weekly count')).toBeTruthy();
    expect(getByText('Needs 3 weekly counts (this store has 1 so far)')).toBeTruthy();
    // No OQ-4 note without a previous count.
    expect(queryByText(/counted in only one week/)).toBeNull();
    expect(toastShow).not.toHaveBeenCalled();
  });
});

describe('WeeklyCountSummary — full summary', () => {
  it('renders the window, $ totals, notes and every P1 panel', async () => {
    mockSummary.mockResolvedValue(full());
    mockLow.mockResolvedValue([
      {
        itemId: 'rice', itemName: 'Rice', unit: 'lb', onHand: 2, parLevel: 10,
        nextDeliveryDate: '2026-12-02', daysUntil: 2, usagePerDay: 4, projectedOnHand: -6,
        lowStock: true, nextVendorId: 'v-1', nextVendorName: 'Sysco', scheduleKnown: true,
      },
    ]);
    mockReorder.mockResolvedValue({});
    const { findByTestId, getByTestId, getByText } = render(
      <WeeklyCountSummary storeId={STORE} selectedCountId={null} onSelectCount={jest.fn()} refreshTick={0} />,
    );
    const urgent = await findByTestId('weekly-summary-urgent', {}, { timeout: 5000 });
    await waitFor(() => expect(urgent).toHaveTextContent(/Rice/), { timeout: 5000 });

    // "Nov 23 → Nov 30 · 7 days" (year-dependent label, so match the shape).
    expect(getByTestId('weekly-summary-window')).toHaveTextContent(/→.*· 7 days/);
    // Value: rice 2 × $2 = $4; salt 25 × $1 × 10 = $250; foil 4 × $3 = $12 → $266.
    expect(getByTestId('weekly-summary-value')).toHaveTextContent(/\$266\.00/);
    // Change on both-counted (rice + salt): this $254 vs prev 6×2 + 250 = $262 → −$8.00.
    expect(getByTestId('weekly-summary-change')).toHaveTextContent(/−\$8\.00/);
    expect(
      getByText('Items counted in only one week: 1 ($12.00), left out of the comparison'),
    ).toBeTruthy();
    // Urgent: 2 ÷ 4 = 0.5 days, vendor shown.
    expect(urgent).toHaveTextContent(/0\.5 d/);
    expect(urgent).toHaveTextContent(/Sysco/);
    // Overstock: salt 2.5× par, $ above par = 15 × $10 = $150.
    const over = getByTestId('weekly-summary-overstock');
    expect(over).toHaveTextContent(/Salt/);
    expect(over).toHaveTextContent(/2\.5× par/);
    expect(over).toHaveTextContent(/\$150\.00/);
    // Not moving: salt unchanged 3 weeks.
    expect(getByTestId('weekly-summary-not-moving')).toHaveTextContent(/3 weeks unchanged/);
    // P2 / P3 reserved.
    expect(getByTestId('weekly-summary-food-cost-soon')).toHaveTextContent(/COMING SOON/);
    expect(getByTestId('weekly-summary-gaps-soon')).toHaveTextContent(/COMING SOON/);
    // Suggestions were asked for the urgent item as of the count's date.
    expect(mockReorder).toHaveBeenCalledWith(STORE, { rice: 2 }, '2026-11-30');
  });

  it('picking an older count selects its id; picking the newest goes back to latest', async () => {
    mockSummary.mockResolvedValue(full());
    mockLow.mockResolvedValue([]);
    const onSelect = jest.fn();
    const { findByTestId, getByTestId } = render(
      <WeeklyCountSummary storeId={STORE} selectedCountId={null} onSelectCount={onSelect} refreshTick={0} />,
    );
    fireEvent.press(await findByTestId('weekly-summary-pick-c-2', {}, { timeout: 5000 }));
    expect(onSelect).toHaveBeenLastCalledWith('c-2');
    fireEvent.press(getByTestId('weekly-summary-pick-c-3'));
    expect(onSelect).toHaveBeenLastCalledWith(null);
  });

  it('a base failure shows the error state with a retry', async () => {
    mockSummary.mockRejectedValue(new Error('count x is not a weekly count of store y'));
    const { findByText } = render(
      <WeeklyCountSummary storeId={STORE} selectedCountId="c-9" onSelectCount={jest.fn()} refreshTick={0} />,
    );
    expect(await findByText("Couldn't load the weekly count summary", {}, { timeout: 5000 })).toBeTruthy();
    expect(toastShow).toHaveBeenCalledTimes(1);
  });
});

function lowRow(over: Partial<WeeklyCountLowStockRow> & { itemId: string }): WeeklyCountLowStockRow {
  return {
    itemName: over.itemId,
    unit: 'lb',
    onHand: 0,
    parLevel: 0,
    nextDeliveryDate: '2026-12-02',
    daysUntil: 2,
    usagePerDay: 0,
    projectedOnHand: 0,
    lowStock: true,
    nextVendorId: 'v-1',
    nextVendorName: 'Sysco',
    scheduleKnown: true,
    ...over,
  };
}

describe('WeeklyCountSummary — AC-P1-8 urgent row content', () => {
  it('renders the suggested quantity, next delivery + vendor, "(est.)" and "no usage data"', async () => {
    // Oil: urgent (par 4, counted 1) with no usage signal and an unscheduled
    // vendor, so its date is the 7-day fallback.
    useStore.setState({
      inventory: [
        ...useStore.getState().inventory,
        inv({ id: 'oil', name: 'Oil', costPerUnit: 1, parLevel: 4 }),
      ],
    });
    mockSummary.mockResolvedValue({
      ...full(),
      entries: [
        ...full().entries,
        { itemId: 'oil', itemName: 'Oil', qty: 1, cases: null, each: 1, prevQty: 1, unchangedStreak: 1 },
      ],
    });
    mockLow.mockResolvedValue([
      lowRow({ itemId: 'rice', onHand: 2, parLevel: 10, usagePerDay: 4, nextDeliveryDate: '2026-12-02', nextVendorName: 'Sysco', scheduleKnown: true }),
      lowRow({ itemId: 'oil', onHand: 1, parLevel: 4, usagePerDay: 0, nextDeliveryDate: '2026-12-07', nextVendorName: 'US Foods', scheduleKnown: false }),
    ]);
    const riceSuggestion: CountedReorderItem = {
      itemId: 'rice', onHand: 2, parLevel: 10, parReplacement: 8, usageForecasted: 0,
      suggestedQty: 8, caseQty: 1, suggestedCases: null, suggestedUnits: 8,
      daysUntil: 2, nextDeliveryDate: '2026-12-02', scheduleKnown: true, flags: [],
    };
    mockReorder.mockResolvedValue({ rice: riceSuggestion });

    const { findByTestId } = render(
      <WeeklyCountSummary storeId={STORE} selectedCountId={null} onSelectCount={jest.fn()} refreshTick={0} />,
    );
    const urgent = await findByTestId('weekly-summary-urgent', {}, { timeout: 5000 });
    // The suggestion lands after low-stock; wait for the rendered quantity.
    await waitFor(() => expect(urgent).toHaveTextContent(/order 8 lb · deliver 2026-12-02 \(in 2 days\)/), { timeout: 5000 });

    expect(mockReorder).toHaveBeenCalledWith(STORE, { rice: 2, oil: 1 }, '2026-11-30');
    // Rice: scheduled next delivery + vendor, no "(est.)".
    expect(urgent).toHaveTextContent(/Dec 2(, 2026)? · Sysco/);
    expect(urgent).not.toHaveTextContent(/Dec 2(, 2026)? \(est\.\)/);
    // Oil: fallback date marked "(est.)", "no usage data", no suggestion ("—").
    expect(urgent).toHaveTextContent(/Dec 7(, 2026)? \(est\.\) · US Foods/);
    expect(urgent).toHaveTextContent(/no usage data/);
    expect(urgent).toHaveTextContent(/0\.5 d/);
  });
});

describe('WeeklyCountSummary — SF-2 inventory-loaded guard', () => {
  it('shows the loading state, not $0.00 / no-cost notes, until the inventory loads', async () => {
    // Cold boot: the base lands before loadFromSupabase has written inventory.
    useStore.setState({ inventory: [], inventoryLoadStatus: 'unknown' });
    mockSummary.mockResolvedValue(full());
    mockLow.mockResolvedValue([]);
    const { findByText, queryByTestId, queryByText, findByTestId } = render(
      <WeeklyCountSummary storeId={STORE} selectedCountId={null} onSelectCount={jest.fn()} refreshTick={0} />,
    );
    await waitFor(() => expect(useStore.getState().weeklySummary.base).not.toBeNull(), { timeout: 5000 });
    expect(await findByText('loading summary…')).toBeTruthy();
    expect(queryByTestId('weekly-summary')).toBeNull();
    expect(queryByTestId('weekly-summary-value')).toBeNull();
    expect(queryByText(/\$0\.00/)).toBeNull();
    expect(queryByText(/no cost or no longer in the catalog/)).toBeNull();

    // A store switch in flight (spec 111) with the previous store's inventory
    // still in the slice: still loading.
    act(() => {
      useStore.setState({
        inventoryLoadStatus: 'loaded',
        switching: 'store',
        inventory: [inv({ id: 'rice', name: 'Rice', costPerUnit: 2, parLevel: 10, storeId: 'store-OTHER' })],
      });
    });
    expect(queryByTestId('weekly-summary')).toBeNull();
    expect(queryByText(/\$0\.00/)).toBeNull();

    // The load lands for this store → the summary values against it.
    act(() => {
      seed();
      useStore.setState({ switching: null });
    });
    const value = await findByTestId('weekly-summary-value', {}, { timeout: 5000 });
    expect(value).toHaveTextContent(/\$266\.00/);
  });
});

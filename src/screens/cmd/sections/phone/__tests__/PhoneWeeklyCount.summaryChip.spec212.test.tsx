// src/screens/cmd/sections/phone/__tests__/PhoneWeeklyCount.summaryChip.spec212.test.tsx
//
// Spec 212 AC-A6 — phone reach. The phone tier (phone web + all native)
// renders PhoneWeeklyCount with no tab strip, so the `Σ SUMMARY` chip is the
// ONLY way into the weekly count summary there.
//   • PhoneWeeklyCount renders the chip only when `onOpenSummary` is provided,
//     and pressing it calls the handler.
//   • InventoryCountSection at the phone tier: the chip swaps the worksheet
//     for the shared WeeklyCountSummary, and `← BACK TO COUNT` restores the
//     worksheet.

import React from 'react';
import { render, fireEvent } from '@testing-library/react-native';

jest.mock('react-native-safe-area-context', () => ({
  useSafeAreaInsets: () => ({ top: 0, left: 0, right: 0, bottom: 0 }),
}));

jest.mock('../../../../../lib/supabase', () => ({
  __esModule: true,
  supabase: {
    auth: {
      getSession: jest.fn(() => Promise.resolve({ data: { session: null }, error: null })),
      onAuthStateChange: jest.fn(() => ({ data: { subscription: { unsubscribe: jest.fn() } } })),
    },
    from: jest.fn(() => ({ select: jest.fn().mockReturnThis(), eq: jest.fn().mockReturnThis(), order: jest.fn().mockReturnThis(), single: jest.fn(() => Promise.resolve({ data: null, error: null })), maybeSingle: jest.fn(() => Promise.resolve({ data: null, error: null })) })),
    rpc: jest.fn(() => Promise.resolve({ data: null, error: null })),
    channel: jest.fn(() => ({ on: jest.fn().mockReturnThis(), subscribe: jest.fn(() => ({ unsubscribe: jest.fn() })) })),
    removeChannel: jest.fn(),
    functions: { invoke: jest.fn() },
  },
}));

jest.mock('react-native-toast-message', () => ({
  __esModule: true,
  default: { show: jest.fn(), hide: jest.fn() },
}));

// The summary's base RPC resolves the empty envelope (no weekly counts yet);
// every other db.ts export is a no-op resolving null (acReg pattern).
const mockSummary = jest.fn();
jest.mock('../../../../../lib/db', () =>
  new Proxy(
    { __esModule: true, fetchWeeklyCountSummary: (...a: unknown[]) => mockSummary(...a) } as Record<string, unknown>,
    { get: (t: Record<string, unknown>, p: string) => (p in t ? t[p] : jest.fn(() => Promise.resolve(null))) },
  ),
);

jest.mock('../../../../../theme/breakpoints', () => {
  const actual = jest.requireActual('../../../../../theme/breakpoints');
  return {
    ...actual,
    useIsPhone: () => true,
    useIsTablet: () => false,
    useIsDesktop: () => false,
    useIsCompact: () => true,
    useBreakpoint: () => 'phone',
  };
});

import PhoneWeeklyCount, { type PhoneWeeklyModel } from '../PhoneWeeklyCount';
import InventoryCountSection from '../../InventoryCountSection';
import { useStore } from '../../../../../store/useStore';
import type { InventoryItem } from '../../../../../types';

const STORE = 'store-1';

function mkItem(id: string, name: string): InventoryItem {
  return {
    id, catalogId: id, name, category: 'Proteins', unit: 'lbs', costPerUnit: 3, currentStock: 20,
    parLevel: 10, averageDailyUsage: 0, safetyStock: 0, vendorId: 'v', vendorName: '',
    usagePerPortion: 0, lastUpdatedBy: '', lastUpdatedAt: '', eodRemaining: 0, storeId: STORE,
    casePrice: 0, caseQty: 1, subUnitSize: 1, subUnitUnit: 'lb',
  } as InventoryItem;
}

function makeModel(onOpenSummary?: () => void): PhoneWeeklyModel {
  const items = [mkItem('i1', 'Chicken')];
  return {
    wkNum: 30,
    storeInventory: items,
    caseCounts: {},
    unitCounts: {},
    itemNotes: {},
    setCaseCounts: jest.fn(),
    setUnitCounts: jest.fn(),
    setItemNotes: jest.fn(),
    hasEntry: () => false,
    itemTotal: () => 0,
    nonBlankCount: 0,
    totalItems: items.length,
    hasNegative: false,
    submitting: false,
    isAllOrEmpty: false,
    onSubmit: jest.fn(),
    onExportCsv: jest.fn(),
    onExportPdf: jest.fn(),
    exportLocale: 'en',
    setExportLocale: jest.fn(),
    ...(onOpenSummary ? { onOpenSummary } : {}),
  };
}

beforeEach(() => {
  jest.clearAllMocks();
  mockSummary.mockResolvedValue({
    storeId: STORE, weeklyCounts: [], count: null, previous: null, window: null,
    chainDepth: 0, entries: [], previousOnly: [],
  });
  useStore.setState({
    locale: 'en',
    currentStore: { id: STORE, brandId: 'b', name: 'F', address: '', status: 'active' } as any,
    currentUser: { id: 'user-1', name: 'Admin', email: 'a@b.c', role: 'admin' } as any,
    stores: [{ id: STORE, name: 'F' } as any],
    inventory: [mkItem('i1', 'Chicken')],
    inventoryLoadStatus: 'loaded',
    switching: null,
    weeklyCountStatus: undefined,
    weeklyCountStatusLoading: false,
    loadWeeklyCountStatus: (async () => {}) as any,
    fetchStoreCountLayouts: (async () => []) as any,
  });
});

describe('PhoneWeeklyCount — Σ SUMMARY chip (AC-A6)', () => {
  it('does not render the chip when onOpenSummary is not provided', () => {
    const { queryByTestId, queryByText } = render(<PhoneWeeklyCount model={makeModel()} />);
    expect(queryByTestId('weekly-open-summary')).toBeNull();
    expect(queryByText('Σ SUMMARY')).toBeNull();
  });

  it('renders the chip when onOpenSummary is provided, and pressing it calls the handler', () => {
    const onOpen = jest.fn();
    const { getByTestId, getByText } = render(<PhoneWeeklyCount model={makeModel(onOpen)} />);
    expect(getByText('Σ SUMMARY')).toBeTruthy();
    fireEvent.press(getByTestId('weekly-open-summary'));
    expect(onOpen).toHaveBeenCalledTimes(1);
  });
});

describe('InventoryCountSection (phone tier) — summary swap (AC-A6)', () => {
  it('the chip swaps in the summary and ← BACK TO COUNT restores the worksheet', async () => {
    const { getByTestId, queryByTestId, findByText, getByText } = render(<InventoryCountSection />);
    expect(getByTestId('phone-weekly-count')).toBeTruthy();
    expect(queryByTestId('weekly-summary-back')).toBeNull();

    fireEvent.press(getByTestId('weekly-open-summary'));

    // The worksheet is replaced in place by the shared summary component.
    expect(queryByTestId('phone-weekly-count')).toBeNull();
    expect(getByTestId('weekly-summary-back')).toBeTruthy();
    expect(getByText('Weekly count summary')).toBeTruthy();
    expect(await findByText('No weekly counts yet', {}, { timeout: 5000 })).toBeTruthy();
    expect(mockSummary).toHaveBeenCalledWith(STORE, null);

    fireEvent.press(getByTestId('weekly-summary-back'));
    expect(getByTestId('phone-weekly-count')).toBeTruthy();
    expect(queryByTestId('weekly-summary-back')).toBeNull();
    expect(queryByTestId('weekly-open-summary')).toBeTruthy();
  });
});

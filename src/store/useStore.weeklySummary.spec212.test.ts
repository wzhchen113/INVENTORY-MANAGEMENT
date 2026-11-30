// src/store/useStore.weeklySummary.spec212.test.ts — spec 212 D-9 (P1).
//
// Pins the `weeklySummary` slice's load contract:
//   • "All stores" / no store is a no-op (AC-A2: no RPC);
//   • load order base → low-stock → suggestions, and the suggestion fetch is
//     handed the URGENT set's counted on-hand plus the COUNT's local date
//     (not today), and is skipped when nothing is urgent;
//   • fix round (architect SF-1): the suggestion fetch set is picked from the
//     low-stock RPC's OWN rows (its `par_level`), never from the client
//     `inventory` slice — so an empty / not-yet-loaded inventory still fetches;
//   • the empty envelope (no weekly counts) lands as ready, not error;
//   • a base failure → status 'error' + one notifyBackendError toast; a
//     low-stock failure → panelErrors.lowStock + one toast; a suggestion
//     failure is silent;
//   • the stale-landing guard: an older load's base resolving after a newer
//     load (picker switch) or after clearWeeklySummary never lands;
//   • fix round (G-1): a load in flight at logout / session loss never
//     repopulates the reset slice.
//
// Mocking follows useStore.lastCounted.spec160.test.ts.

jest.mock('react-native-toast-message', () => ({
  __esModule: true,
  default: { show: jest.fn(), hide: jest.fn() },
}));

jest.mock('../lib/supabase', () => ({
  supabase: {
    auth: {
      getSession: jest.fn(),
      signOut: jest.fn(),
      onAuthStateChange: jest.fn(() => ({
        data: { subscription: { unsubscribe: jest.fn() } },
      })),
    },
    from: jest.fn(),
    channel: jest.fn(),
    removeChannel: jest.fn(),
  },
}));

jest.mock('../lib/auth', () => ({
  deleteUser: jest.fn(),
  signOut: jest.fn().mockResolvedValue(undefined),
  hasActiveSession: jest.fn().mockResolvedValue(true),
}));

jest.mock('../lib/db', () => ({
  fetchWeeklyCountSummary: jest.fn(),
  fetchWeeklyCountLowStock: jest.fn(),
  fetchReorderForCountedOnHand: jest.fn(),
}));

import Toast from 'react-native-toast-message';
import * as db from '../lib/db';
import { useStore } from './useStore';
import type {
  WeeklyCountSummaryPayload,
  WeeklyCountLowStockRow,
  InventoryItem,
} from '../types';

const INITIAL_STATE = useStore.getState();
const mSummary = db.fetchWeeklyCountSummary as jest.Mock;
const mLow = db.fetchWeeklyCountLowStock as jest.Mock;
const mReorder = db.fetchReorderForCountedOnHand as jest.Mock;
const toastShow = (Toast as unknown as { show: jest.Mock }).show;

const STORE = 'store-1';

function payload(over: Partial<WeeklyCountSummaryPayload> = {}): WeeklyCountSummaryPayload {
  return {
    storeId: STORE,
    weeklyCounts: [
      { id: 'c-3', countedAt: '2026-11-30T20:00:00Z', localDate: '2026-11-30' },
      { id: 'c-2', countedAt: '2026-11-23T20:00:00Z', localDate: '2026-11-23' },
    ],
    count: { id: 'c-3', countedAt: '2026-11-30T20:00:00Z', localDate: '2026-11-30' },
    previous: { id: 'c-2', countedAt: '2026-11-23T20:00:00Z', localDate: '2026-11-23' },
    window: { startExclusive: '2026-11-23', endInclusive: '2026-11-30', days: 7 },
    chainDepth: 2,
    entries: [
      { itemId: 'rice', itemName: 'Rice', qty: 2, cases: null, each: 2, prevQty: 8, unchangedStreak: 1 },
      { itemId: 'salt', itemName: 'Salt', qty: 9, cases: null, each: 9, prevQty: 9, unchangedStreak: 2 },
    ],
    previousOnly: [],
    ...over,
  };
}

function low(over: Partial<WeeklyCountLowStockRow> & { itemId: string }): WeeklyCountLowStockRow {
  return {
    itemName: over.itemId,
    unit: 'lb',
    onHand: 0,
    parLevel: 0,
    nextDeliveryDate: '2026-12-02',
    daysUntil: 2,
    usagePerDay: 1,
    projectedOnHand: 0,
    lowStock: false,
    nextVendorId: 'v-1',
    nextVendorName: 'Sysco',
    scheduleKnown: true,
    ...over,
  };
}

function inv(id: string, parLevel: number): InventoryItem {
  return {
    id,
    catalogId: `cat-${id}`,
    name: id,
    category: 'Dry goods',
    unit: 'lb',
    costPerUnit: 1,
    currentStock: 0,
    parLevel,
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
  } as InventoryItem;
}

function deferred<T>() {
  let resolve!: (v: T) => void;
  let reject!: (e: unknown) => void;
  const promise = new Promise<T>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

beforeEach(() => {
  useStore.setState(INITIAL_STATE, true);
  useStore.setState({ inventory: [inv('rice', 10), inv('salt', 5)] });
  mSummary.mockReset();
  mLow.mockReset();
  mReorder.mockReset();
  toastShow.mockClear();
  jest.spyOn(console, 'warn').mockImplementation(() => {});
});

afterEach(() => {
  (console.warn as jest.Mock).mockRestore?.();
});

describe('loadWeeklySummary — guards', () => {
  it.each([[''], ['__all__']])('store %p fires no RPC (AC-A2)', async (sid) => {
    await useStore.getState().loadWeeklySummary(sid, null);
    expect(mSummary).not.toHaveBeenCalled();
    expect(mLow).not.toHaveBeenCalled();
    expect(useStore.getState().weeklySummary.status).toBe('idle');
  });

  it('starts idle', () => {
    expect(useStore.getState().weeklySummary).toEqual({
      storeId: null,
      countId: null,
      status: 'idle',
      base: null,
      lowStock: null,
      suggestions: null,
      panelErrors: {},
    });
  });
});

describe('loadWeeklySummary — load order', () => {
  it('base → low-stock → suggestions for the urgent set as of the COUNT date', async () => {
    mSummary.mockResolvedValue(payload());
    mLow.mockResolvedValue([
      low({ itemId: 'rice', onHand: 2, parLevel: 10, lowStock: true }), // RPC par 10 → urgent
      low({ itemId: 'salt', onHand: 9, parLevel: 5, lowStock: false }), // not urgent
    ]);
    mReorder.mockResolvedValue({ rice: { itemId: 'rice' } });

    await useStore.getState().loadWeeklySummary(STORE, null);

    expect(mSummary).toHaveBeenCalledWith(STORE, null);
    expect(mLow).toHaveBeenCalledWith(STORE, 'c-3');
    expect(mReorder).toHaveBeenCalledWith(STORE, { rice: 2 }, '2026-11-30');
    const ws = useStore.getState().weeklySummary;
    expect(ws.status).toBe('ready');
    expect(ws.storeId).toBe(STORE);
    expect(ws.countId).toBe('c-3');
    expect(ws.lowStock).toHaveLength(2);
    expect(ws.suggestions).toEqual({ rice: { itemId: 'rice' } });
    expect(toastShow).not.toHaveBeenCalled();
  });

  it('skips the suggestion fetch when nothing is urgent by the RPC par', async () => {
    mSummary.mockResolvedValue(payload());
    // `inventory` (beforeEach) says rice par 10 / salt par 5, which would make
    // both "urgent" by the client slice. The RPC's own par_level decides:
    mLow.mockResolvedValue([
      low({ itemId: 'rice', onHand: 2, parLevel: 0, lowStock: true }), // RPC par 0 → never urgent
      low({ itemId: 'salt', onHand: 9, parLevel: 5, lowStock: true }), // on-hand ≥ RPC par
      low({ itemId: 'oil', onHand: 1, parLevel: 4, lowStock: false }), // below par, not low
    ]);
    await useStore.getState().loadWeeklySummary(STORE, null);
    expect(mReorder).not.toHaveBeenCalled();
    expect(useStore.getState().weeklySummary.suggestions).toEqual({});
  });

  it('fetches suggestions by the RPC par even when inventory has not loaded (SF-1)', async () => {
    useStore.setState({ inventory: [] });
    mSummary.mockResolvedValue(payload());
    mLow.mockResolvedValue([
      low({ itemId: 'rice', onHand: 2, parLevel: 10, lowStock: true }),
      low({ itemId: 'salt', onHand: 9, parLevel: 5, lowStock: false }),
    ]);
    mReorder.mockResolvedValue({ rice: { itemId: 'rice' } });
    await useStore.getState().loadWeeklySummary(STORE, null);
    expect(mReorder).toHaveBeenCalledTimes(1);
    expect(mReorder).toHaveBeenCalledWith(STORE, { rice: 2 }, '2026-11-30');
    expect(useStore.getState().weeklySummary.suggestions).toEqual({ rice: { itemId: 'rice' } });
  });

  it('passes an explicit count id through', async () => {
    mSummary.mockResolvedValue(payload({ count: { id: 'c-2', countedAt: 'x', localDate: '2026-11-23' } }));
    mLow.mockResolvedValue([]);
    await useStore.getState().loadWeeklySummary(STORE, 'c-2');
    expect(mSummary).toHaveBeenCalledWith(STORE, 'c-2');
    expect(mLow).toHaveBeenCalledWith(STORE, 'c-2');
  });

  it('the empty envelope (no weekly counts) is ready, not an error, and stops there', async () => {
    mSummary.mockResolvedValue(
      payload({ weeklyCounts: [], count: null, previous: null, window: null, chainDepth: 0, entries: [] }),
    );
    await useStore.getState().loadWeeklySummary(STORE, null);
    const ws = useStore.getState().weeklySummary;
    expect(ws.status).toBe('ready');
    expect(ws.base?.count).toBeNull();
    expect(mLow).not.toHaveBeenCalled();
    expect(toastShow).not.toHaveBeenCalled();
  });
});

describe('loadWeeklySummary — failures', () => {
  it('base failure → status error + exactly one toast', async () => {
    mSummary.mockRejectedValue(new Error('Not authorized for store x'));
    await useStore.getState().loadWeeklySummary(STORE, null);
    const ws = useStore.getState().weeklySummary;
    expect(ws.status).toBe('error');
    expect(ws.base).toBeNull();
    expect(mLow).not.toHaveBeenCalled();
    expect(toastShow).toHaveBeenCalledTimes(1);
    expect(toastShow.mock.calls[0][0]).toMatchObject({ type: 'error', text1: 'Load weekly summary failed' });
  });

  it('low-stock failure → panelErrors.lowStock + one toast, base stays', async () => {
    mSummary.mockResolvedValue(payload());
    mLow.mockRejectedValue(new Error('boom'));
    await useStore.getState().loadWeeklySummary(STORE, null);
    const ws = useStore.getState().weeklySummary;
    expect(ws.status).toBe('ready');
    expect(ws.base).not.toBeNull();
    expect(ws.lowStock).toBeNull();
    expect(ws.panelErrors).toEqual({ lowStock: true });
    expect(toastShow).toHaveBeenCalledTimes(1);
    expect(mReorder).not.toHaveBeenCalled();
  });

  it('suggestion failure is silent (spec 105 posture)', async () => {
    mSummary.mockResolvedValue(payload());
    mLow.mockResolvedValue([low({ itemId: 'rice', onHand: 2, parLevel: 10, lowStock: true })]);
    mReorder.mockRejectedValue(new Error('nope'));
    await useStore.getState().loadWeeklySummary(STORE, null);
    const ws = useStore.getState().weeklySummary;
    expect(ws.suggestions).toBeNull();
    expect(ws.lowStock).toHaveLength(1);
    expect(toastShow).not.toHaveBeenCalled();
  });
});

describe('loadWeeklySummary — stale-landing guard', () => {
  it('an older count’s base resolving after a newer load never lands', async () => {
    const older = deferred<WeeklyCountSummaryPayload>();
    mSummary.mockImplementationOnce(() => older.promise);
    mSummary.mockImplementationOnce(() =>
      Promise.resolve(payload({ count: { id: 'c-2', countedAt: 'x', localDate: '2026-11-23' } })),
    );
    mLow.mockResolvedValue([]);

    const first = useStore.getState().loadWeeklySummary(STORE, null);
    await useStore.getState().loadWeeklySummary(STORE, 'c-2');
    older.resolve(payload());
    await first;

    const ws = useStore.getState().weeklySummary;
    expect(ws.countId).toBe('c-2');
    expect(ws.base?.count?.id).toBe('c-2');
    expect(mLow).toHaveBeenCalledTimes(1);
    expect(mLow).toHaveBeenCalledWith(STORE, 'c-2');
  });

  it('an older load’s FAILURE after a newer success does not flip to error', async () => {
    const older = deferred<WeeklyCountSummaryPayload>();
    mSummary.mockImplementationOnce(() => older.promise);
    mSummary.mockImplementationOnce(() => Promise.resolve(payload()));
    mLow.mockResolvedValue([]);

    const first = useStore.getState().loadWeeklySummary(STORE, 'c-1');
    await useStore.getState().loadWeeklySummary(STORE, null);
    older.reject(new Error('late'));
    await first;

    expect(useStore.getState().weeklySummary.status).toBe('ready');
    expect(toastShow).not.toHaveBeenCalled();
  });

  it('clearWeeklySummary voids an in-flight load (store switch)', async () => {
    const pending = deferred<WeeklyCountSummaryPayload>();
    mSummary.mockImplementationOnce(() => pending.promise);
    const p = useStore.getState().loadWeeklySummary(STORE, null);
    useStore.getState().clearWeeklySummary();
    pending.resolve(payload());
    await p;
    expect(useStore.getState().weeklySummary.status).toBe('idle');
    expect(useStore.getState().weeklySummary.base).toBeNull();
    expect(mLow).not.toHaveBeenCalled();
  });

  it('a late low-stock result for a superseded load is dropped', async () => {
    const lowPending = deferred<WeeklyCountLowStockRow[]>();
    mSummary.mockResolvedValueOnce(payload());
    mLow.mockImplementationOnce(() => lowPending.promise);
    const p = useStore.getState().loadWeeklySummary(STORE, null);
    // Let the first base land (its low-stock call is now in flight), then
    // supersede.
    for (let i = 0; i < 20 && mLow.mock.calls.length === 0; i++) await Promise.resolve();
    expect(mLow).toHaveBeenCalledWith(STORE, 'c-3');
    mSummary.mockResolvedValueOnce(payload({ count: { id: 'c-2', countedAt: 'x', localDate: '2026-11-23' } }));
    mLow.mockResolvedValueOnce([]);
    await useStore.getState().loadWeeklySummary(STORE, 'c-2');
    lowPending.resolve([low({ itemId: 'rice', onHand: 2, parLevel: 10, lowStock: true })]);
    await p;
    const ws = useStore.getState().weeklySummary;
    expect(ws.countId).toBe('c-2');
    expect(ws.lowStock).toEqual([]);
    expect(mReorder).not.toHaveBeenCalled();
  });

  it('a same-view refresh keeps the rows on screen while it reloads', async () => {
    mSummary.mockResolvedValueOnce(payload());
    mLow.mockResolvedValue([]);
    await useStore.getState().loadWeeklySummary(STORE, null);

    const pending = deferred<WeeklyCountSummaryPayload>();
    mSummary.mockImplementationOnce(() => pending.promise);
    const p = useStore.getState().loadWeeklySummary(STORE, null);
    const mid = useStore.getState().weeklySummary;
    expect(mid.status).toBe('loading');
    expect(mid.base?.count?.id).toBe('c-3');
    pending.resolve(payload());
    await p;
    expect(useStore.getState().weeklySummary.status).toBe('ready');
  });

  it('a different store starts empty (no cross-store rows)', async () => {
    mSummary.mockResolvedValueOnce(payload());
    mLow.mockResolvedValue([]);
    await useStore.getState().loadWeeklySummary(STORE, null);

    const pending = deferred<WeeklyCountSummaryPayload>();
    mSummary.mockImplementationOnce(() => pending.promise);
    const p = useStore.getState().loadWeeklySummary('store-2', null);
    const mid = useStore.getState().weeklySummary;
    expect(mid.storeId).toBe('store-2');
    expect(mid.base).toBeNull();
    pending.resolve(payload({ storeId: 'store-2' }));
    await p;
  });
});

describe('loadWeeklySummary — sign-out voids an in-flight load (G-1)', () => {
  it.each([['logout'], ['handleSessionLost']] as const)(
    'a base landing after %s does not repopulate the slice',
    async (action) => {
      const pending = deferred<WeeklyCountSummaryPayload>();
      mSummary.mockImplementationOnce(() => pending.promise);
      const p = useStore.getState().loadWeeklySummary(STORE, null);
      expect(useStore.getState().weeklySummary.status).toBe('loading');

      useStore.getState()[action]();
      expect(useStore.getState().weeklySummary.status).toBe('idle');

      pending.resolve(payload());
      await p;
      const ws = useStore.getState().weeklySummary;
      expect(ws.status).toBe('idle');
      expect(ws.storeId).toBeNull();
      expect(ws.base).toBeNull();
      expect(mLow).not.toHaveBeenCalled();
    },
  );

  it('a low-stock result landing after logout is dropped too', async () => {
    const lowPending = deferred<WeeklyCountLowStockRow[]>();
    mSummary.mockResolvedValueOnce(payload());
    mLow.mockImplementationOnce(() => lowPending.promise);
    const p = useStore.getState().loadWeeklySummary(STORE, null);
    for (let i = 0; i < 20 && mLow.mock.calls.length === 0; i++) await Promise.resolve();
    expect(mLow).toHaveBeenCalledWith(STORE, 'c-3');

    useStore.getState().logout();
    lowPending.resolve([low({ itemId: 'rice', onHand: 2, parLevel: 10, lowStock: true })]);
    await p;
    const ws = useStore.getState().weeklySummary;
    expect(ws.status).toBe('idle');
    expect(ws.base).toBeNull();
    expect(ws.lowStock).toBeNull();
    expect(mReorder).not.toHaveBeenCalled();
  });
});

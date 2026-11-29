// src/screens/staff/screens/EODCount.itemLoadStale.spec210.test.tsx — Spec 210.
//
// Stale-landing guard on the item-load effect. Only the CURRENT run of the
// `fetchItemsForVendor` / `fetchExistingSubmission` load may land:
//   - a superseded run's `.then` changes no state, its `.catch` changes no
//     state and reports nothing, and its `.finally` leaves the load flag (R1);
//   - the loading pane stays until the current vendor-list run AND the current
//     item-load run have both settled (R4), and never sticks after that (R5).
//
// Harness copied from EODCount.staleLandings.spec209.test.tsx (mocks at the
// useEodSubmit hook boundary; supabase.from() stubbed via a shared result
// stack whose entries may be Promises, so a test can hold one PostgREST read;
// submittedStatus / borrowSources / yesterdayStatus / stockCheck seams).
//
// Stack order (spec 209 design §5): effects call `supabase.from` in
// declaration order — the vendor-list `order_schedule` first (on a store or
// date change), then the item effect's `item_vendors` and `eod_submissions`.
//
// Racing order (design §5): make the switch, let the switched-to scope settle,
// then resolve the held superseded read. AC-3, AC-6, AC-7 and AC-8 hold
// CURRENT reads instead.

import { act, configure, fireEvent, render, waitFor } from '@testing-library/react-native';

jest.setTimeout(15000);
// RNTL's 1 s default is too short for this file's first, cold render on a slow
// runner: the schedule, item-load and render chain can take longer, and the
// first findByTestId then times out (spec 209 AC-1, CI run 46238473151).
// Passing waits still return as soon as the element appears.
configure({ asyncUtilTimeout: 5000 });

const mockSubmit = jest.fn();
jest.mock('../hooks/useEodSubmit', () => ({
  useEodSubmit: () => ({
    submit: mockSubmit,
    pending: 0,
    draining: false,
  }),
}));

jest.mock('@react-navigation/native', () => ({
  useNavigation: () => ({ navigate: jest.fn() }),
}));

type QueryResult = { data: unknown; error: unknown };
let mockNextResultStack: Array<QueryResult | Promise<QueryResult>> = [];

function mockQueryBuilder(table: string) {
  if (table === 'user_count_orders') {
    const builder: Record<string, unknown> = {
      select: () => builder,
      eq: () => builder,
      is: () => builder,
      upsert: () => Promise.resolve({ data: null, error: null }),
      delete: () => builder,
      maybeSingle: () => Promise.resolve({ data: null, error: null }),
      then: (resolve: (v: QueryResult) => unknown) => resolve({ data: null, error: null }),
    };
    return builder;
  }
  const entry = mockNextResultStack.shift() ?? { data: [], error: null };
  const builder: Record<string, unknown> = {
    select: () => builder,
    eq: () => builder,
    is: () => builder,
    order: () => builder,
    // A promise entry is adopted as-is.
    maybeSingle: () => Promise.resolve(entry),
    then: (resolve: (v: QueryResult) => unknown, reject?: (e: unknown) => unknown) =>
      entry instanceof Promise ? entry.then(resolve, reject) : resolve(entry),
  };
  return builder;
}

jest.mock('../../../lib/supabase', () => ({
  supabase: {
    from: (table: string) => mockQueryBuilder(table),
    rpc: (_fn: string) => Promise.resolve({ data: [], error: null }),
  },
}));

const mockYesterdayIncomplete = jest.fn();
jest.mock('../lib/yesterdayStatus', () => ({
  fetchYesterdayIncomplete: (...args: unknown[]) => mockYesterdayIncomplete(...args),
}));

const mockSubmittedVendorIds = jest.fn();
jest.mock('../lib/submittedStatus', () => ({
  fetchSubmittedVendorIds: (...args: unknown[]) => mockSubmittedVendorIds(...args),
}));

const mockFetchBorrowSources = jest.fn();
jest.mock('../lib/borrowSources', () => ({
  fetchBorrowSources: (...args: unknown[]) => mockFetchBorrowSources(...args),
}));

const mockFetchCurrentStock = jest.fn();
jest.mock('../lib/stockCheck', () => ({
  fetchCurrentStock: (...args: unknown[]) => mockFetchCurrentStock(...args),
}));

const mockNotify = jest.fn();
jest.mock('../lib/notifyBackendError', () => ({
  notifyBackendError: (...args: unknown[]) => mockNotify(...args),
}));

import { EODCount } from './EODCount';
import { useStaffStore } from '../store/useStaffStore';
import { todayIso } from '../lib/date';
import { t } from '../i18n';
import type { EodEntry } from '../lib/types';

const STORE = 'store-1';
const STORE_2 = 'store-2';
const USER = 'user-1';

type Api = ReturnType<typeof render>;

const NAMES: Record<string, string> = {
  'v-1': 'Sysco',
  'v-2': 'US Foods',
  'v-3': 'Restaurant Depot',
  'v-4': 'BJs',
};
// One item per vendor by default, so each vendor's list is distinguishable.
const ITEM: Record<string, { id: string; name: string }> = {
  'v-1': { id: 'item-1', name: 'Flour' },
  'v-2': { id: 'item-2', name: 'Sugar' },
  'v-3': { id: 'item-3', name: 'Salt' },
  'v-4': { id: 'item-4', name: 'Rice' },
};

const TODAY = () => todayIso(new Date());
function yesterdayIso(): string {
  const y = new Date();
  y.setDate(y.getDate() - 1);
  return todayIso(y);
}

function vendorsFixture(ids: string[]): QueryResult {
  return {
    data: ids.map((id) => ({ vendor_id: id, vendor_name: NAMES[id], vendor: { id, name: NAMES[id] } })),
    error: null,
  };
}

function itemsFixture(
  vendorId: string,
  rows: Array<{ id: string; name: string }> = [ITEM[vendorId]],
): QueryResult {
  return {
    data: rows.map((r) => ({
      vendor_id: vendorId,
      item: {
        id: r.id,
        store_id: STORE,
        catalog: { name: r.name, unit: 'lb', case_qty: 12 },
      },
    })),
    error: null,
  };
}

const NONE: QueryResult = { data: null, error: null };
// An empty `item_vendors` read (no rows for this vendor at this store).
const EMPTY: QueryResult = { data: [], error: null };
// A PostgREST failure: the fetch helpers throw from their `if (error)` branch.
const FAILED = (): QueryResult => ({ data: null, error: new Error('boom') });

function ownSubmission(itemId: string, units: number): QueryResult {
  return {
    data: {
      id: 'sub-existing',
      submitted_at: '2026-11-28T21:00:00Z',
      eod_entries: [
        {
          item_id: itemId,
          actual_remaining: units,
          actual_remaining_cases: null,
          actual_remaining_each: units,
          no_need: false,
        },
      ],
    },
    error: null,
  };
}

function units(itemId: string, n: number): EodEntry {
  return { item_id: itemId, actual_remaining: n, actual_remaining_cases: null, actual_remaining_each: n };
}

function deferred<T>() {
  let resolve!: (v: T) => void;
  const promise = new Promise<T>((r) => {
    resolve = r;
  });
  return { promise, resolve };
}

/** A held PostgREST read, placed at its stack position. */
function held() {
  return deferred<QueryResult>();
}

function pressKeys(api: Api, value: string) {
  for (const ch of value.split('')) {
    fireEvent.press(api.getByTestId(ch === '⌫' ? 'eod-key-back' : `eod-key-${ch}`));
  }
}

async function enterCount(api: Api, itemId: string, value: string) {
  fireEvent.press(await api.findByTestId(`eod-well-${itemId}-units`));
  await api.findByTestId('eod-sheet-title');
  pressKeys(api, value);
  fireEvent.press(api.getByTestId('eod-sheet-close'));
}

async function flush() {
  await act(async () => {
    await new Promise((r) => setTimeout(r, 0));
  });
}

/** Let any trailing post-submit work (refetch, reconcile, setters) land. */
async function settle(api: Api) {
  await waitFor(() => expect(api.getByTestId('eod-submit').props.accessibilityState?.busy).toBe(false));
  await flush();
}

/** The switched-to scope has finished loading and shows `itemId`'s row. */
async function loaded(api: Api, itemId: string) {
  await api.findByTestId(`eod-well-${itemId}-units`);
  await waitFor(() => expect(api.queryByTestId('eod-loading-pane')).toBeNull());
  await flush();
}

/** The mount schedule has landed and v-1 is selected. */
async function mounted(api: Api) {
  await api.findByTestId('vendor-chip-v-2');
}

function chipSelected(api: Api, vendorId: string): boolean | undefined {
  return api.getByTestId(`vendor-chip-${vendorId}`).props.accessibilityState?.selected;
}

function statusLabel(api: Api, vendorId: string): string {
  return api.getByTestId(`eod-vendor-status-${vendorId}`).props.accessibilityLabel;
}

function wellValue(api: Api, itemId: string): unknown {
  return api.getByTestId(`eod-item-units-${itemId}`).props.children;
}

/** UNSUBMITTED: Submit shows, no Edit, no pre-fill banner. */
function expectUnsubmitted(api: Api) {
  expect(api.getByText(t('eod.submit'))).toBeTruthy();
  expect(api.queryByText(t('eod.edit'))).toBeNull();
  expect(api.queryByTestId('eod-prefill-banner')).toBeNull();
}

function notifiedOps(): unknown[] {
  return mockNotify.mock.calls.map((c) => c[0]);
}

function switchToStore2() {
  act(() => {
    useStaffStore.setState({ activeStore: { id: STORE_2, name: 'Towson' } });
  });
}

async function resolveHeld(d: ReturnType<typeof held>, value: QueryResult) {
  await act(async () => {
    d.resolve(value);
  });
  await flush();
}

beforeEach(() => {
  jest.clearAllMocks();
  mockSubmit.mockReset();
  mockNextResultStack = [];
  mockYesterdayIncomplete.mockReset();
  mockYesterdayIncomplete.mockResolvedValue(false);
  mockSubmittedVendorIds.mockReset();
  mockSubmittedVendorIds.mockResolvedValue(new Set<string>());
  mockFetchBorrowSources.mockReset();
  mockFetchBorrowSources.mockResolvedValue([]);
  mockFetchCurrentStock.mockReset();
  mockFetchCurrentStock.mockResolvedValue(new Map());
  useStaffStore.setState({ locale: 'en' });
  useStaffStore.setState({
    authState: {
      kind: 'signed-in',
      userId: USER,
      stores: [
        { storeId: STORE, storeName: 'Frederick' },
        { storeId: STORE_2, storeName: 'Towson' },
      ],
    },
    activeStore: { id: STORE, name: 'Frederick' },
    eodQueue: [],
    draining: false,
  });
});

afterAll(() => {
  useStaffStore.setState({ locale: 'en' });
});

// ─── Vendor switch (A → B) ────────────────────────────────────────────
describe('EODCount — spec 210 vendor switch: a superseded item load does not land', () => {
  it("AC-1: a late v-1 response does not land on v-2, and Submit writes v-2's own entries", async () => {
    const x = held();
    mockSubmit.mockResolvedValue({ kind: 'success', submission_id: 'sub-1' });
    mockNextResultStack = [
      vendorsFixture(['v-1', 'v-2']),
      x.promise, // v-1's mount-time item_vendors (held)
      ownSubmission('item-1', 5), // v-1's eod_submissions
      itemsFixture('v-2'), // chip tap → v-2
      NONE,
      NONE, // post-submit refetch (v-2)
    ];
    const api = render(<EODCount />);
    await mounted(api);
    fireEvent.press(api.getByTestId('vendor-chip-v-2'));
    await loaded(api, 'item-2');
    await enterCount(api, 'item-2', '7');

    await resolveHeld(x, itemsFixture('v-1'));

    expect(chipSelected(api, 'v-2')).toBe(true);
    expectUnsubmitted(api);
    expect(wellValue(api, 'item-2')).toBe('7');
    expect(api.queryByTestId('eod-well-item-1-units')).toBeNull();
    expect(api.queryByTestId('eod-loading-pane')).toBeNull();

    fireEvent.press(api.getByTestId('eod-submit'));
    await waitFor(() => expect(mockSubmit).toHaveBeenCalledTimes(1));
    await settle(api);
    expect(mockSubmit).toHaveBeenCalledTimes(1);
    expect(mockSubmit.mock.calls[0][0]).toMatchObject({
      vendor_id: 'v-2',
      store_id: STORE,
      entries: [units('item-2', 7)],
    });
  });

  it('AC-2: a late v-1 rejection is silent and leaves v-2 as it is', async () => {
    const x = held();
    mockNextResultStack = [
      vendorsFixture(['v-1', 'v-2']),
      x.promise, // v-1's mount-time item_vendors (held)
      ownSubmission('item-1', 5),
      itemsFixture('v-2'),
      NONE,
    ];
    const api = render(<EODCount />);
    await mounted(api);
    fireEvent.press(api.getByTestId('vendor-chip-v-2'));
    await loaded(api, 'item-2');
    await enterCount(api, 'item-2', '7');

    await resolveHeld(x, FAILED());

    expect(notifiedOps()).not.toContain('fetchItemsForVendor');
    expect(wellValue(api, 'item-2')).toBe('7');
    expectUnsubmitted(api);
    expect(chipSelected(api, 'v-2')).toBe(true);
  });

  it("AC-3: a late v-1 `finally` does not end v-2's load", async () => {
    const x = held();
    const y = held();
    mockNextResultStack = [
      vendorsFixture(['v-1', 'v-2']),
      x.promise, // v-1's mount-time item_vendors (held)
      NONE,
      y.promise, // v-2's item_vendors (held)
      NONE,
    ];
    const api = render(<EODCount />);
    await mounted(api);
    expect(api.getByTestId('eod-loading-pane')).toBeTruthy();
    fireEvent.press(api.getByTestId('vendor-chip-v-2'));
    await flush();

    await resolveHeld(x, itemsFixture('v-1'));

    expect(api.getByTestId('eod-loading-pane')).toBeTruthy();
    expect(api.queryByTestId('eod-well-item-1-units')).toBeNull();
    expect(api.queryByTestId('eod-well-item-2-units')).toBeNull();

    await act(async () => {
      y.resolve(itemsFixture('v-2'));
    });
    await loaded(api, 'item-2');
    expect(api.queryByTestId('eod-loading-pane')).toBeNull();
  });
});

// ─── Count-date flip ──────────────────────────────────────────────────
describe('EODCount — spec 210 date flip: a superseded Today load does not land', () => {
  it("AC-4: a late Today response does not land on Yesterday", async () => {
    const x = held();
    mockNextResultStack = [
      vendorsFixture(['v-1', 'v-2']), // today's schedule
      x.promise, // today's v-1 item_vendors (held)
      ownSubmission('item-1', 5), // today's v-1 submission
      vendorsFixture(['v-1', 'v-2']), // yesterday's schedule
      itemsFixture('v-1'), // yesterday's v-1 items
      NONE, // no yesterday submission
    ];
    const api = render(<EODCount />);
    await mounted(api);
    fireEvent.press(api.getByTestId('eod-date-yesterday'));
    await api.findByTestId('eod-late-banner');
    await loaded(api, 'item-1');
    await enterCount(api, 'item-1', '3');

    await resolveHeld(x, itemsFixture('v-1'));

    expect(api.getByTestId('eod-late-banner')).toBeTruthy();
    expect(chipSelected(api, 'v-1')).toBe(true);
    expectUnsubmitted(api);
    expect(wellValue(api, 'item-1')).toBe('3');
    expect(mockSubmittedVendorIds).toHaveBeenCalledWith(STORE, yesterdayIso());
  });
});

// ─── Store change (in-mount) ──────────────────────────────────────────
describe('EODCount — spec 210 store change: a superseded store-1 load does not land', () => {
  function seed(x: Promise<QueryResult>) {
    mockNextResultStack = [
      vendorsFixture(['v-1', 'v-2']), // store-1's schedule
      x, // store-1's v-1 item_vendors (held)
      NONE,
      vendorsFixture(['v-3', 'v-4']), // store-2's schedule
      EMPTY, // item effect re-runs for (store-2, v-1)
      NONE,
      itemsFixture('v-3'), // store-2's first vendor
      NONE,
    ];
  }

  it('AC-5 (arm 1): a late store-1 response does not land on store-2', async () => {
    const x = held();
    seed(x.promise);
    const api = render(<EODCount />);
    await mounted(api);
    switchToStore2();
    await loaded(api, 'item-3');

    await resolveHeld(x, itemsFixture('v-1'));

    expect(api.getByTestId('eod-well-item-3-units')).toBeTruthy();
    expect(api.queryByTestId('eod-well-item-1-units')).toBeNull();
    expect(chipSelected(api, 'v-3')).toBe(true);
    expectUnsubmitted(api);
    expect(api.queryByTestId('eod-loading-pane')).toBeNull();
  });

  it('AC-5 (arm 2): a late store-1 rejection is silent', async () => {
    const x = held();
    seed(x.promise);
    const api = render(<EODCount />);
    await mounted(api);
    switchToStore2();
    await loaded(api, 'item-3');

    await resolveHeld(x, FAILED());

    expect(notifiedOps()).not.toContain('fetchItemsForVendor');
    expect(api.getByTestId('eod-well-item-3-units')).toBeTruthy();
    expect(chipSelected(api, 'v-3')).toBe(true);
  });
});

// ─── The `loading` variant (R4) ───────────────────────────────────────
describe('EODCount — spec 210 R4: the pane stays until both current runs settle', () => {
  it('AC-6: date flip — the (Yesterday, v-1) run settling first does not end the load', async () => {
    const s = held();
    mockNextResultStack = [
      vendorsFixture(['v-1', 'v-2']),
      itemsFixture('v-1'),
      NONE,
      s.promise, // yesterday's schedule (held)
      itemsFixture('v-1'), // (yesterday, v-1) items
      NONE,
    ];
    const api = render(<EODCount />);
    await loaded(api, 'item-1');
    fireEvent.press(api.getByTestId('eod-date-yesterday'));
    await flush();

    expect(api.getByTestId('eod-loading-pane')).toBeTruthy();
    expect(api.queryByTestId('eod-well-item-1-units')).toBeNull();
    expect(api.queryByTestId('eod-counted-label')).toBeNull();

    await act(async () => {
      s.resolve(vendorsFixture(['v-1', 'v-2']));
    });
    await loaded(api, 'item-1');
    expect(chipSelected(api, 'v-1')).toBe(true);
  });

  it('AC-6r: date flip — the schedule settling first does not end the load either', async () => {
    const i = held();
    mockNextResultStack = [
      vendorsFixture(['v-1', 'v-2']),
      itemsFixture('v-1'),
      NONE,
      vendorsFixture(['v-1', 'v-2']), // yesterday's schedule
      i.promise, // (yesterday, v-1) items (held)
      NONE,
    ];
    const api = render(<EODCount />);
    await loaded(api, 'item-1');
    fireEvent.press(api.getByTestId('eod-date-yesterday'));
    await flush();

    // Today's row is still in `items`; the pane must cover it.
    expect(api.getByTestId('eod-loading-pane')).toBeTruthy();
    expect(api.queryByTestId('eod-well-item-1-units')).toBeNull();

    await act(async () => {
      i.resolve(itemsFixture('v-1'));
    });
    await loaded(api, 'item-1');
  });

  it('AC-7: store change, different first vendor — the pane stays until v-3 settles', async () => {
    const s = held();
    const v = held();
    mockNextResultStack = [
      vendorsFixture(['v-1', 'v-2']),
      itemsFixture('v-1'),
      NONE,
      s.promise, // store-2's schedule (held)
      itemsFixture('v-1'), // (store-2, v-1) items
      NONE,
      v.promise, // store-2's v-3 item_vendors (held)
      NONE,
    ];
    const api = render(<EODCount />);
    await loaded(api, 'item-1');
    switchToStore2();
    await flush();

    expect(api.getByTestId('eod-loading-pane')).toBeTruthy();

    await resolveHeld(s, vendorsFixture(['v-3', 'v-4']));

    expect(api.getByTestId('eod-loading-pane')).toBeTruthy();

    await act(async () => {
      v.resolve(itemsFixture('v-3'));
    });
    await loaded(api, 'item-3');
    expect(api.queryByTestId('eod-well-item-1-units')).toBeNull();
    expect(chipSelected(api, 'v-3')).toBe(true);
  });
});

// ─── `loading` never sticks (R5) ──────────────────────────────────────
describe('EODCount — spec 210 R5: the pane never sticks when the vendor becomes null', () => {
  function seed(s: Promise<QueryResult>, i: Promise<QueryResult>) {
    mockNextResultStack = [
      vendorsFixture(['v-1', 'v-2']),
      itemsFixture('v-1'),
      NONE,
      s, // yesterday's schedule (held)
      i, // (yesterday, v-1) items (held)
      NONE,
    ];
  }

  it('AC-8 (arm 1): an empty Yesterday schedule hides the pane without waiting for the held item read', async () => {
    const s = held();
    const i = held();
    seed(s.promise, i.promise);
    const api = render(<EODCount />);
    await loaded(api, 'item-1');
    fireEvent.press(api.getByTestId('eod-date-yesterday'));
    await flush();

    await resolveHeld(s, vendorsFixture([]));

    expect(api.queryByTestId('eod-loading-pane')).toBeNull();
    expect(api.getByText(t('eod.vendor.noneYesterday'))).toBeTruthy();

    await resolveHeld(i, itemsFixture('v-1'));

    expect(api.queryByTestId('eod-loading-pane')).toBeNull();
    expect(api.getByText(t('eod.vendor.noneYesterday'))).toBeTruthy();
    expect(api.queryByTestId('eod-well-item-1-units')).toBeNull();
    expect(api.queryByTestId('eod-counted-label')).toBeNull();
    expect(notifiedOps()).not.toContain('fetchItemsForVendor');
  });

  it('AC-8 (arm 2): a rejected Yesterday schedule hides the pane; a later item rejection is silent', async () => {
    const s = held();
    const i = held();
    seed(s.promise, i.promise);
    const api = render(<EODCount />);
    await loaded(api, 'item-1');
    fireEvent.press(api.getByTestId('eod-date-yesterday'));
    await flush();

    await resolveHeld(s, FAILED());

    expect(mockNotify).toHaveBeenCalledWith('fetchVendorsForToday', expect.any(Error));
    expect(api.queryByTestId('eod-loading-pane')).toBeNull();
    expect(api.getByText(t('eod.vendor.noneYesterday'))).toBeTruthy();

    await resolveHeld(i, FAILED());

    expect(notifiedOps()).not.toContain('fetchItemsForVendor');
    expect(api.queryByTestId('eod-loading-pane')).toBeNull();
    expect(api.getByText(t('eod.vendor.noneYesterday'))).toBeTruthy();
    expect(api.queryByTestId('eod-counted-label')).toBeNull();
  });
});

// ─── Round trip (R1 is per run, not per scope) ────────────────────────
describe('EODCount — spec 210 round trip: an older run of the same vendor is dropped', () => {
  it('AC-9: v-1 → v-2 → v-1 (held) → v-2 → v-1; the held run lands nothing', async () => {
    const x = held();
    mockNextResultStack = [
      vendorsFixture(['v-1', 'v-2']),
      itemsFixture('v-1'),
      NONE,
      itemsFixture('v-2'), // step 1
      NONE,
      x.promise, // step 2: run X's item_vendors (held)
      ownSubmission('item-1', 5), // run X's eod_submissions
      itemsFixture('v-2'), // step 3
      NONE,
      itemsFixture('v-1'), // step 4: run Y
      NONE,
    ];
    const api = render(<EODCount />);
    await loaded(api, 'item-1');
    fireEvent.press(api.getByTestId('vendor-chip-v-2'));
    await loaded(api, 'item-2');
    fireEvent.press(api.getByTestId('vendor-chip-v-1'));
    await flush();
    fireEvent.press(api.getByTestId('vendor-chip-v-2'));
    await loaded(api, 'item-2');
    fireEvent.press(api.getByTestId('vendor-chip-v-1'));
    await loaded(api, 'item-1');
    await enterCount(api, 'item-1', '7');

    await resolveHeld(x, itemsFixture('v-1'));

    expect(chipSelected(api, 'v-1')).toBe(true);
    expectUnsubmitted(api);
    expect(wellValue(api, 'item-1')).toBe('7');
  });
});

// ─── Non-racing regression (R2, R7) ───────────────────────────────────
describe('EODCount — spec 210 non-racing item loads are unchanged', () => {
  it('AC-11: a current item_vendors failure still reports and empties the list', async () => {
    mockNextResultStack = [vendorsFixture(['v-1', 'v-2']), FAILED(), NONE];
    const api = render(<EODCount />);
    expect(await api.findByText(t('eod.list.empty'))).toBeTruthy();
    await flush();
    expect(mockNotify).toHaveBeenCalledWith('fetchItemsForVendor', expect.any(Error));
    const call = mockNotify.mock.calls.find((c) => c[0] === 'fetchItemsForVendor') ?? [];
    expect((call[1] as Error).message).toBe('boom');
    expect(api.queryByTestId('eod-well-item-1-units')).toBeNull();
    expect(api.getByText(t('eod.list.empty'))).toBeTruthy();
    expect(api.queryByTestId('eod-loading-pane')).toBeNull();
  });

  function seedTwo(...after: QueryResult[]) {
    mockNextResultStack = [vendorsFixture(['v-1', 'v-2']), itemsFixture('v-1'), NONE, ...after];
  }

  it("AC-12 (a): mount loads v-1's items with no pane after settling", async () => {
    seedTwo();
    const api = render(<EODCount />);
    await loaded(api, 'item-1');
    expect(chipSelected(api, 'v-1')).toBe(true);
    expectUnsubmitted(api);
    expect(api.getByTestId('eod-counted-label')).toBeTruthy();
    expect(api.queryByTestId('eod-loading-pane')).toBeNull();
  });

  it('AC-12 (b): an existing v-1 submission shows SUBMITTED_LOCKED, the pre-fill banner and the seed', async () => {
    mockNextResultStack = [vendorsFixture(['v-1', 'v-2']), itemsFixture('v-1'), ownSubmission('item-1', 5)];
    const api = render(<EODCount />);
    await loaded(api, 'item-1');
    expect(api.getByText(t('eod.edit'))).toBeTruthy();
    expect(api.getByTestId('eod-prefill-banner')).toBeTruthy();
    expect(wellValue(api, 'item-1')).toBe('5');
  });

  it("AC-12 (c): a vendor tap to v-2 shows v-2's items, not v-1's", async () => {
    seedTwo(itemsFixture('v-2'), NONE);
    const api = render(<EODCount />);
    await loaded(api, 'item-1');
    fireEvent.press(api.getByTestId('vendor-chip-v-2'));
    await loaded(api, 'item-2');
    expect(api.queryByTestId('eod-well-item-1-units')).toBeNull();
    expect(chipSelected(api, 'v-2')).toBe(true);
    expectUnsubmitted(api);
  });

  it("AC-12 (d): a date flip shows Yesterday's v-1 items with Yesterday's own seeds", async () => {
    seedTwo(vendorsFixture(['v-1', 'v-2']), itemsFixture('v-1'), ownSubmission('item-1', 3));
    const api = render(<EODCount />);
    await loaded(api, 'item-1');
    fireEvent.press(api.getByTestId('eod-date-yesterday'));
    await api.findByTestId('eod-late-banner');
    await loaded(api, 'item-1');
    expect(await api.findByText(t('eod.edit'))).toBeTruthy();
    expect(wellValue(api, 'item-1')).toBe('3');
    expect(api.getByTestId('eod-late-banner')).toBeTruthy();
  });

  it("AC-12 (e): a store change shows store-2's first vendor's items", async () => {
    seedTwo(vendorsFixture(['v-3', 'v-4']), EMPTY, NONE, itemsFixture('v-3'), NONE);
    const api = render(<EODCount />);
    await loaded(api, 'item-1');
    switchToStore2();
    await loaded(api, 'item-3');
    expect(api.queryByTestId('eod-well-item-1-units')).toBeNull();
    expect(chipSelected(api, 'v-3')).toBe(true);
    expect(statusLabel(api, 'v-3')).toBe(t('eod.status.outstanding'));
    expect(mockSubmittedVendorIds).toHaveBeenCalledWith(STORE_2, TODAY());
  });
});

// src/screens/staff/screens/EODCount.staleLandings.spec209.test.tsx — Spec 209.
//
// Stale-landing guards. `onSubmit`'s post-await landings and the vendor-list
// load's `fetchVendorsForToday` landings may only change the scope they were
// started for:
//   - the chip set belongs to (store, count date) and survives a vendor-only
//     switch (R3) and a same-scope round trip (R5);
//   - per-vendor state (lock, seeds, Edit, recount flags) belongs to (store,
//     count date, vendor) and drops on any change, round trips included (§3);
//   - the forbidden banner is store-scoped; toasts and `submitting` always run.
//
// Harness copied from EODCount.nextVendor.spec208.test.tsx (mocks at the
// useEodSubmit hook boundary; supabase.from() stubbed via a shared result
// stack; submittedStatus / borrowSources / yesterdayStatus / stockCheck seams)
// with one extension: a stack entry may be a Promise, so a test can hold a
// single PostgREST read (the post-submit refetch, an order_schedule read).
// Plain entries keep the synchronous `then` the other suites rely on.
//
// Racing order (design §5): every test lets the switched-to scope finish
// loading BEFORE it resolves the held submit-path await, so the unguarded
// item-load reload (FU-1) has landed first and only the submit-path guard is
// under test.

import { act, configure, fireEvent, render, waitFor } from '@testing-library/react-native';
import Toast from 'react-native-toast-message';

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
import type { EodEntry, ServerEodSource } from '../lib/types';

const STORE = 'store-1';
const STORE_2 = 'store-2';
const USER = 'user-1';
const X = 'item-x'; // shared by v-1 and v-2 (AC-9, AC-11, AC-12)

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

function source(vendorId: string, date: string, entries: EodEntry[]): ServerEodSource {
  return {
    submissionId: `aaaaaaaa-0000-4000-8000-00000000000${vendorId.slice(-1)}`,
    storeId: STORE,
    date,
    vendorId,
    vendorName: NAMES[vendorId],
    status: 'submitted',
    submittedAt: '2026-11-28T20:00:00.123456+00:00',
    entries,
  };
}

function deferred<T>() {
  let resolve!: (v: T) => void;
  const promise = new Promise<T>((r) => {
    resolve = r;
  });
  return { promise, resolve };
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

/** Count v-1's one item and press Submit; waits for the write to be issued. */
async function countAndSubmit(api: Api) {
  await enterCount(api, 'item-1', '4');
  fireEvent.press(api.getByTestId('eod-submit'));
  await waitFor(() => expect(mockSubmit).toHaveBeenCalledTimes(1));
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

function chipSelected(api: Api, vendorId: string): boolean | undefined {
  return api.getByTestId(`vendor-chip-${vendorId}`).props.accessibilityState?.selected;
}

function statusLabel(api: Api, vendorId: string): string {
  return api.getByTestId(`eod-vendor-status-${vendorId}`).props.accessibilityLabel;
}

const GREEN = () => t('eod.status.submitted');
const RED = () => t('eod.status.outstanding');

function wellValue(api: Api, itemId: string): unknown {
  return api.getByTestId(`eod-item-units-${itemId}`).props.children;
}

function borrowedLabel(api: Api, itemId: string): string | null {
  const n = api.queryByTestId(`eod-borrowed-${itemId}`);
  return n ? String(n.props.children) : null;
}

/** UNSUBMITTED: Submit shows, no Edit, no pre-fill banner. */
function expectUnsubmitted(api: Api) {
  expect(api.getByText(t('eod.submit'))).toBeTruthy();
  expect(api.queryByText(t('eod.edit'))).toBeNull();
  expect(api.queryByTestId('eod-prefill-banner')).toBeNull();
}

function toastPayloads(): unknown[] {
  return (Toast.show as jest.Mock).mock.calls.map((c) => c[0]);
}

const SUCCESS_TOAST = { type: 'success', text1: 'Submitted', position: 'bottom' };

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

// ─── Submit path: vendor-only switch ──────────────────────────────────
describe('EODCount — spec 209 vendor-only switch: the chip set applies, per-vendor state drops', () => {
  it('AC-1: a switch during the write (success) leaves v-2 UNSUBMITTED with its own 7; v-1 turns green', async () => {
    const write = deferred<unknown>();
    mockSubmit.mockImplementationOnce(() => write.promise);
    mockNextResultStack = [
      vendorsFixture(['v-1', 'v-2']),
      itemsFixture('v-1'),
      NONE,
      itemsFixture('v-2'), // chip tap → v-2
      NONE,
      NONE, // post-submit refetch (v-1)
    ];
    const api = render(<EODCount />);
    await countAndSubmit(api);
    fireEvent.press(api.getByTestId('vendor-chip-v-2'));
    await loaded(api, 'item-2');
    await enterCount(api, 'item-2', '7');
    const borrowCallsBefore = mockFetchBorrowSources.mock.calls.filter(
      (c) => c[0] === STORE && c[1] === TODAY(),
    ).length;

    await act(async () => {
      write.resolve({ kind: 'success', submission_id: 'sub-1' });
    });
    await settle(api);

    // v-2 is selected, UNSUBMITTED, and keeps the 7 typed on it.
    expect(chipSelected(api, 'v-2')).toBe(true);
    expectUnsubmitted(api);
    expect(wellValue(api, 'item-2')).toBe('7');
    // The chip set applies on a vendor-only switch (R3): the reconcile resolved
    // an EMPTY set, so v-1's green can only come from the optimistic add.
    expect(mockSubmittedVendorIds).toHaveBeenCalledTimes(2);
    expect(statusLabel(api, 'v-1')).toBe(GREEN());
    expect(statusLabel(api, 'v-2')).toBe(RED());
    expect(api.queryByTestId('eod-next-vendor-sheet')).toBeNull();
    expect(toastPayloads()).toEqual([SUCCESS_TOAST]);
    expect(api.getByTestId('eod-submit').props.accessibilityState?.busy).toBe(false);
    // L5 still runs on a vendor-only change.
    const borrowCallsAfter = mockFetchBorrowSources.mock.calls.filter(
      (c) => c[0] === STORE && c[1] === TODAY(),
    ).length;
    expect(borrowCallsAfter).toBe(borrowCallsBefore + 1);
  });

  it('AC-2: a switch during the refetch does not put v-1\'s submission on v-2', async () => {
    mockSubmit.mockResolvedValue({ kind: 'success', submission_id: 'sub-1' });
    const refetch = deferred<QueryResult>();
    mockNextResultStack = [
      vendorsFixture(['v-1', 'v-2']),
      itemsFixture('v-1'),
      NONE,
      refetch.promise, // post-submit refetch (held)
      itemsFixture('v-2'), // chip tap → v-2
      NONE,
    ];
    const api = render(<EODCount />);
    await countAndSubmit(api);
    // The synthesized lock landed before the refetch was issued.
    expect(await api.findByText(t('eod.edit'))).toBeTruthy();
    fireEvent.press(api.getByTestId('vendor-chip-v-2'));
    await loaded(api, 'item-2');

    await act(async () => {
      refetch.resolve(ownSubmission('item-1', 4));
    });
    await settle(api);

    expect(chipSelected(api, 'v-2')).toBe(true);
    expectUnsubmitted(api);
    expect(wellValue(api, 'item-2')).toBe('—');
    expect(statusLabel(api, 'v-1')).toBe(GREEN());
  });

  it('AC-3: a switch during the reconcile keeps an Edit started on v-2; the chips still reconcile', async () => {
    // Strengthened beyond the AC text (AC-22 K1): a third vendor v-3 that only
    // the reconcile turns green proves the union applies after a vendor-only
    // switch, not just the load-time set.
    mockSubmit.mockResolvedValue({ kind: 'success', submission_id: 'sub-1' });
    const reconcile = deferred<Set<string>>();
    mockSubmittedVendorIds
      .mockResolvedValueOnce(new Set(['v-2'])) // load
      .mockImplementationOnce(() => reconcile.promise); // post-submit reconcile (held)
    mockNextResultStack = [
      vendorsFixture(['v-1', 'v-2', 'v-3']),
      itemsFixture('v-1'),
      NONE,
      NONE, // post-submit refetch
      itemsFixture('v-2'), // chip tap → v-2
      ownSubmission('item-2', 3),
    ];
    const api = render(<EODCount />);
    await waitFor(() => expect(statusLabel(api, 'v-2')).toBe(GREEN()));
    await countAndSubmit(api);
    await waitFor(() => expect(mockSubmittedVendorIds).toHaveBeenCalledTimes(2));
    fireEvent.press(api.getByTestId('vendor-chip-v-2'));
    await loaded(api, 'item-2');
    await waitFor(() => expect(wellValue(api, 'item-2')).toBe('3'));
    fireEvent.press(await api.findByText(t('eod.edit')));
    await api.findByTestId('eod-cancel-edit');

    await act(async () => {
      reconcile.resolve(new Set(['v-1', 'v-2', 'v-3']));
    });
    await settle(api);

    // Still EDITING: Cancel shows, and a well opens the keypad.
    expect(api.getByTestId('eod-cancel-edit')).toBeTruthy();
    fireEvent.press(api.getByTestId('eod-well-item-2-units'));
    expect(await api.findByTestId('eod-sheet-title')).toBeTruthy();
    expect(statusLabel(api, 'v-1')).toBe(GREEN());
    expect(statusLabel(api, 'v-2')).toBe(GREEN());
    expect(statusLabel(api, 'v-3')).toBe(GREEN());
  });

  it('AC-4: a switch during the write (queued) turns v-1 green and leaves v-2 UNSUBMITTED', async () => {
    const write = deferred<unknown>();
    mockSubmit.mockImplementationOnce(() => write.promise);
    mockNextResultStack = [
      vendorsFixture(['v-1', 'v-2']),
      itemsFixture('v-1'),
      NONE,
      itemsFixture('v-2'),
      NONE,
    ];
    const api = render(<EODCount />);
    await countAndSubmit(api);
    fireEvent.press(api.getByTestId('vendor-chip-v-2'));
    await loaded(api, 'item-2');

    await act(async () => {
      write.resolve({ kind: 'queued', client_uuid: 'q-1' });
    });
    await settle(api);

    expect(statusLabel(api, 'v-1')).toBe(GREEN());
    expect(chipSelected(api, 'v-2')).toBe(true);
    expectUnsubmitted(api);
    expect(wellValue(api, 'item-2')).toBe('—');
    expect(toastPayloads()).toEqual([{ type: 'success', text1: t('eod.toast.queued'), position: 'bottom' }]);
    expect(api.queryByTestId('eod-next-vendor-sheet')).toBeNull();
  });

  it('AC-5: a switch during the write (forbidden) still shows the forbidden banner', async () => {
    const write = deferred<unknown>();
    mockSubmit.mockImplementationOnce(() => write.promise);
    mockNextResultStack = [
      vendorsFixture(['v-1', 'v-2']),
      itemsFixture('v-1'),
      NONE,
      itemsFixture('v-2'),
      NONE,
    ];
    const api = render(<EODCount />);
    await countAndSubmit(api);
    fireEvent.press(api.getByTestId('vendor-chip-v-2'));
    await loaded(api, 'item-2');

    await act(async () => {
      write.resolve({ kind: 'forbidden', message: 'nope' });
    });
    await settle(api);

    expect(api.getByText(t('eod.error.forbidden'))).toBeTruthy();
    expect(chipSelected(api, 'v-2')).toBe(true);
  });
});

// ─── Submit path: count-date switch ───────────────────────────────────
describe('EODCount — spec 209 count-date switch: everything scope-bound drops', () => {
  it("AC-6: a Today → Yesterday switch during the write leaves yesterday's chips red and v-1 UNSUBMITTED", async () => {
    const write = deferred<unknown>();
    mockSubmit.mockImplementationOnce(() => write.promise);
    mockSubmittedVendorIds
      .mockResolvedValueOnce(new Set()) // today's load
      .mockResolvedValueOnce(new Set()) // yesterday's load
      .mockResolvedValueOnce(new Set(['v-1'])); // post-submit reconcile (today's ids)
    mockNextResultStack = [
      vendorsFixture(['v-1', 'v-2']),
      itemsFixture('v-1'),
      NONE,
      vendorsFixture(['v-1', 'v-2']), // yesterday's schedule
      itemsFixture('v-1'), // item effect re-runs for the new date (v-1 still selected)
      NONE, // no yesterday submission
      ownSubmission('item-1', 4), // post-submit refetch: today's v-1 row
    ];
    const api = render(<EODCount />);
    await countAndSubmit(api);
    fireEvent.press(api.getByTestId('eod-date-yesterday'));
    await api.findByTestId('eod-late-banner');
    await waitFor(() => expect(mockSubmittedVendorIds).toHaveBeenCalledTimes(2));
    await loaded(api, 'item-1');

    await act(async () => {
      write.resolve({ kind: 'success', submission_id: 'sub-1' });
    });
    await settle(api);

    expect(mockSubmittedVendorIds).toHaveBeenCalledTimes(3);
    expect(api.getByTestId('eod-late-banner')).toBeTruthy();
    expect(statusLabel(api, 'v-1')).toBe(RED());
    expect(statusLabel(api, 'v-2')).toBe(RED());
    expectUnsubmitted(api);
    expect(api.queryByTestId('eod-next-vendor-sheet')).toBeNull();
    expect(toastPayloads()).toEqual([SUCCESS_TOAST]);
  });

  it("AC-7: a date switch during the reconcile does not fold today's ids into yesterday's, and an Edit survives", async () => {
    mockSubmit.mockResolvedValue({ kind: 'success', submission_id: 'sub-1' });
    const reconcile = deferred<Set<string>>();
    mockSubmittedVendorIds
      .mockResolvedValueOnce(new Set()) // today's load
      .mockImplementationOnce(() => reconcile.promise) // reconcile (held)
      .mockResolvedValueOnce(new Set(['v-1'])); // yesterday's load
    mockNextResultStack = [
      vendorsFixture(['v-1', 'v-2']),
      itemsFixture('v-1'),
      NONE,
      NONE, // post-submit refetch
      vendorsFixture(['v-1', 'v-2']), // yesterday's schedule
      itemsFixture('v-1'),
      ownSubmission('item-1', 3), // v-1's existing yesterday submission
    ];
    const api = render(<EODCount />);
    await countAndSubmit(api);
    await waitFor(() => expect(mockSubmittedVendorIds).toHaveBeenCalledTimes(2));
    fireEvent.press(api.getByTestId('eod-date-yesterday'));
    await waitFor(() => expect(mockSubmittedVendorIds).toHaveBeenCalledTimes(3));
    await api.findByTestId('eod-late-banner');
    await loaded(api, 'item-1');
    await waitFor(() => expect(wellValue(api, 'item-1')).toBe('3'));
    fireEvent.press(await api.findByText(t('eod.edit')));
    await api.findByTestId('eod-cancel-edit');

    await act(async () => {
      reconcile.resolve(new Set(['v-1', 'v-2']));
    });
    await settle(api);

    expect(statusLabel(api, 'v-1')).toBe(GREEN()); // from yesterday's own load
    expect(statusLabel(api, 'v-2')).toBe(RED()); // today's ids are not folded in
    expect(api.getByTestId('eod-cancel-edit')).toBeTruthy();
    fireEvent.press(api.getByTestId('eod-well-item-1-units'));
    expect(await api.findByTestId('eod-sheet-title')).toBeTruthy();
  });

  it('AC-8: a date switch during the write (queued) leaves yesterday\'s v-1 red and UNSUBMITTED', async () => {
    const write = deferred<unknown>();
    mockSubmit.mockImplementationOnce(() => write.promise);
    mockNextResultStack = [
      vendorsFixture(['v-1', 'v-2']),
      itemsFixture('v-1'),
      NONE,
      vendorsFixture(['v-1', 'v-2']), // yesterday's schedule
      itemsFixture('v-1'),
      NONE,
    ];
    const api = render(<EODCount />);
    await countAndSubmit(api);
    fireEvent.press(api.getByTestId('eod-date-yesterday'));
    await api.findByTestId('eod-late-banner');
    await waitFor(() => expect(mockSubmittedVendorIds).toHaveBeenCalledTimes(2));
    await loaded(api, 'item-1');

    await act(async () => {
      write.resolve({ kind: 'queued', client_uuid: 'q-1' });
    });
    await settle(api);

    expect(statusLabel(api, 'v-1')).toBe(RED());
    expectUnsubmitted(api);
    expect(wellValue(api, 'item-1')).toBe('—');
    expect(toastPayloads()).toEqual([{ type: 'success', text1: t('eod.toast.queued'), position: 'bottom' }]);
  });

  it("AC-9: a date switch during the write does not displace yesterday's borrow sources", async () => {
    const write = deferred<unknown>();
    mockSubmit.mockImplementationOnce(() => write.promise);
    const yIso = yesterdayIso();
    // Today: no other vendor counted X. Yesterday: v-2 (US Foods) did.
    mockFetchBorrowSources.mockImplementation((_s: string, iso: string) =>
      Promise.resolve(iso === yIso ? [source('v-2', yIso, [units(X, 5)])] : []),
    );
    const shared = [{ id: X, name: 'Flour' }];
    mockNextResultStack = [
      vendorsFixture(['v-1', 'v-2']),
      itemsFixture('v-1', shared),
      NONE,
      vendorsFixture(['v-1', 'v-2']), // yesterday's schedule
      itemsFixture('v-1', shared),
      NONE,
      NONE, // post-submit refetch
    ];
    const api = render(<EODCount />);
    await enterCount(api, X, '4');
    fireEvent.press(api.getByTestId('eod-submit'));
    await waitFor(() => expect(mockSubmit).toHaveBeenCalledTimes(1));
    fireEvent.press(api.getByTestId('eod-date-yesterday'));
    await api.findByTestId('eod-late-banner');
    await waitFor(() =>
      expect(borrowedLabel(api, X)).toBe(t('eod.borrowed.countedUnder', { vendor: 'US Foods' })),
    );
    await flush();

    await act(async () => {
      write.resolve({ kind: 'success', submission_id: 'sub-1' });
    });
    await settle(api);

    expect(borrowedLabel(api, X)).toBe(t('eod.borrowed.countedUnder', { vendor: 'US Foods' }));
    // The skipped L5 never asked for today's sources after the write.
    expect(mockFetchBorrowSources.mock.calls.filter((c) => c[1] === TODAY())).toHaveLength(1);
  });
});

// ─── Submit path: in-mount store change ───────────────────────────────
describe('EODCount — spec 209 store change during the write', () => {
  function seedStoreSwitch(refetch: QueryResult) {
    mockSubmittedVendorIds
      .mockResolvedValueOnce(new Set()) // store-1 load
      .mockResolvedValueOnce(new Set()) // store-2 load
      .mockResolvedValueOnce(new Set(['v-1'])); // post-submit reconcile (store-1's ids)
    mockNextResultStack = [
      vendorsFixture(['v-1', 'v-2']),
      itemsFixture('v-1'),
      NONE,
      vendorsFixture(['v-1', 'v-2']), // store-2's schedule
      itemsFixture('v-1'), // item effect re-runs for store-2 (v-1 still selected)
      NONE, // no store-2 submission
      refetch, // post-submit refetch (store-1's v-1 row)
    ];
  }

  async function submitThenSwitchStore(api: Api) {
    await countAndSubmit(api);
    act(() => {
      useStaffStore.setState({ activeStore: { id: STORE_2, name: 'Towson' } });
    });
    await waitFor(() => expect(mockSubmittedVendorIds).toHaveBeenCalledWith(STORE_2, TODAY()));
    await loaded(api, 'item-1');
  }

  it('AC-10: success → store-2 chips stay red, v-1 is UNSUBMITTED, no prompt', async () => {
    const write = deferred<unknown>();
    mockSubmit.mockImplementationOnce(() => write.promise);
    seedStoreSwitch(ownSubmission('item-1', 4));
    const api = render(<EODCount />);
    await submitThenSwitchStore(api);

    await act(async () => {
      write.resolve({ kind: 'success', submission_id: 'sub-1' });
    });
    await settle(api);

    expect(mockSubmittedVendorIds).toHaveBeenCalledTimes(3);
    expect(statusLabel(api, 'v-1')).toBe(RED());
    expect(statusLabel(api, 'v-2')).toBe(RED());
    expectUnsubmitted(api);
    expect(api.queryByTestId('eod-next-vendor-sheet')).toBeNull();
  });

  it('AC-10 (forbidden arm): no forbidden banner on store-2', async () => {
    const write = deferred<unknown>();
    mockSubmit.mockImplementationOnce(() => write.promise);
    seedStoreSwitch(NONE);
    const api = render(<EODCount />);
    await submitThenSwitchStore(api);

    await act(async () => {
      write.resolve({ kind: 'forbidden', message: 'nope' });
    });
    await settle(api);

    expect(api.queryByText(t('eod.error.forbidden'))).toBeNull();
    expect(api.getByText(t('eod.submit'))).toBeTruthy();
  });
});

// ─── Submit path: the all-borrowed stock check ────────────────────────
describe('EODCount — spec 209 vendor switch during the stock check', () => {
  // v-2's only item X is borrowed from v-1's submitted count (5 units).
  // v-1's own list holds X and item-1.
  function seedAllBorrowedOnV2() {
    mockFetchBorrowSources.mockResolvedValue([source('v-1', TODAY(), [units(X, 5)])]);
    mockNextResultStack = [
      vendorsFixture(['v-1', 'v-2']),
      itemsFixture('v-1', [{ id: X, name: 'Flour' }, ITEM['v-1']]),
      NONE,
      itemsFixture('v-2', [{ id: X, name: 'Flour' }]), // chip tap → v-2
      NONE,
      itemsFixture('v-1', [{ id: X, name: 'Flour' }, ITEM['v-1']]), // chip tap → back to v-1
      NONE,
      NONE, // post-submit refetch (AC-12)
    ];
  }

  async function submitOnV2ThenSwitch(api: Api, stockRead: Promise<unknown>) {
    mockFetchCurrentStock.mockImplementationOnce(() => stockRead);
    await api.findByTestId(`eod-well-${X}-units`);
    fireEvent.press(api.getByTestId('vendor-chip-v-2'));
    await waitFor(() => expect(chipSelected(api, 'v-2')).toBe(true));
    await waitFor(() =>
      expect(borrowedLabel(api, X)).toBe(t('eod.borrowed.countedUnder', { vendor: 'Sysco' })),
    );
    await flush();
    fireEvent.press(api.getByTestId('eod-submit'));
    await waitFor(() => expect(mockFetchCurrentStock).toHaveBeenCalledTimes(1));
    fireEvent.press(api.getByTestId('vendor-chip-v-1'));
    await loaded(api, 'item-1');
  }

  it('AC-11: mismatch → no write; the toast fires unchanged; v-1 gets no recount flag, no keypad, keeps its search', async () => {
    const stock = deferred<Map<string, number>>();
    seedAllBorrowedOnV2();
    const api = render(<EODCount />);
    await submitOnV2ThenSwitch(api, stock.promise);
    fireEvent.changeText(api.getByTestId('eod-search'), 'Fl');
    await waitFor(() => expect(api.getByTestId('eod-search').props.value).toBe('Fl'));

    await act(async () => {
      stock.resolve(new Map([[X, 17]]));
    });
    await settle(api);

    expect(mockSubmit).not.toHaveBeenCalled();
    expect(toastPayloads()).toEqual([
      {
        type: 'error',
        text1: t('eod.toast.stockChangedTitle'),
        text2: t('eod.toast.stockChangedRemaining', { count: 1 }),
        position: 'bottom',
      },
    ]);
    expect(chipSelected(api, 'v-1')).toBe(true);
    expect(api.queryByTestId(`eod-recount-${X}`)).toBeNull();
    expect(api.queryByText(t('eod.borrowed.stockChanged'))).toBeNull();
    expect(api.queryByTestId('eod-sheet-title')).toBeNull();
    expect(api.getByTestId('eod-search').props.value).toBe('Fl');
  });

  it('AC-12: clean → the write for v-2 still goes ahead; v-2 turns green, v-1 stays UNSUBMITTED with its own values', async () => {
    const stock = deferred<Map<string, number>>();
    mockSubmit.mockResolvedValue({ kind: 'success', submission_id: 'sub-2' });
    seedAllBorrowedOnV2();
    const api = render(<EODCount />);
    await submitOnV2ThenSwitch(api, stock.promise);
    await enterCount(api, 'item-1', '2');

    await act(async () => {
      stock.resolve(new Map([[X, 5]]));
    });
    await waitFor(() => expect(mockSubmit).toHaveBeenCalledTimes(1));
    await settle(api);

    expect(mockSubmit.mock.calls[0][0]).toMatchObject({ vendor_id: 'v-2', store_id: STORE, entries: [units(X, 5)] });
    expect(mockSubmit.mock.calls[0][1]).toEqual({ allowQueue: false });
    expect(statusLabel(api, 'v-2')).toBe(GREEN());
    expect(statusLabel(api, 'v-1')).toBe(RED());
    expect(chipSelected(api, 'v-1')).toBe(true);
    expectUnsubmitted(api);
    expect(wellValue(api, 'item-1')).toBe('2');
    expect(wellValue(api, X)).toBe('—');
  });
});

// ─── Round trips ──────────────────────────────────────────────────────
describe('EODCount — spec 209 round trips', () => {
  it('AC-13: Today → Yesterday → Today during the write → the chip update applies (v-1 green)', async () => {
    const write = deferred<unknown>();
    mockSubmit.mockImplementationOnce(() => write.promise);
    mockNextResultStack = [
      vendorsFixture(['v-1', 'v-2']),
      itemsFixture('v-1'),
      NONE,
      vendorsFixture(['v-1', 'v-2']), // yesterday's schedule
      itemsFixture('v-1'),
      NONE,
      vendorsFixture(['v-1', 'v-2']), // today's schedule again
      itemsFixture('v-1'),
      NONE,
      NONE, // post-submit refetch
    ];
    const api = render(<EODCount />);
    await countAndSubmit(api);
    fireEvent.press(api.getByTestId('eod-date-yesterday'));
    await api.findByTestId('eod-late-banner');
    await waitFor(() => expect(mockSubmittedVendorIds).toHaveBeenCalledTimes(2));
    await loaded(api, 'item-1');
    fireEvent.press(api.getByTestId('eod-date-today'));
    await waitFor(() => expect(api.queryByTestId('eod-late-banner')).toBeNull());
    await waitFor(() => expect(mockSubmittedVendorIds).toHaveBeenCalledTimes(3)); // today's reload: {}
    await loaded(api, 'item-1');
    expect(statusLabel(api, 'v-1')).toBe(RED());

    await act(async () => {
      write.resolve({ kind: 'success', submission_id: 'sub-1' });
    });
    await settle(api);

    expect(mockSubmittedVendorIds).toHaveBeenCalledTimes(4); // the reconcile resolved {}
    expect(statusLabel(api, 'v-1')).toBe(GREEN());
  });

  it('AC-14 (§3 dropped): v-1 → v-2 → v-1 during the write → v-1 is green but UNSUBMITTED', async () => {
    const write = deferred<unknown>();
    mockSubmit.mockImplementationOnce(() => write.promise);
    mockNextResultStack = [
      vendorsFixture(['v-1', 'v-2']),
      itemsFixture('v-1'),
      NONE,
      itemsFixture('v-2'), // chip tap → v-2
      NONE,
      itemsFixture('v-1'), // chip tap → back to v-1 (its reload read the server first)
      NONE,
      ownSubmission('item-1', 4), // post-submit refetch: v-1's row
    ];
    const api = render(<EODCount />);
    await countAndSubmit(api);
    fireEvent.press(api.getByTestId('vendor-chip-v-2'));
    await loaded(api, 'item-2');
    fireEvent.press(api.getByTestId('vendor-chip-v-1'));
    await loaded(api, 'item-1');

    await act(async () => {
      write.resolve({ kind: 'success', submission_id: 'sub-1' });
    });
    await settle(api);

    expect(chipSelected(api, 'v-1')).toBe(true);
    expectUnsubmitted(api);
    expect(wellValue(api, 'item-1')).toBe('—');
    expect(statusLabel(api, 'v-1')).toBe(GREEN());
  });
});

// ─── Vendor-list load (Bug 2) ─────────────────────────────────────────
describe('EODCount — spec 209 vendor-list load: only the latest run lands', () => {
  function switchToStore2() {
    act(() => {
      useStaffStore.setState({ activeStore: { id: STORE_2, name: 'Towson' } });
    });
  }

  it("AC-15: a late store-1 schedule does not replace store-2's vendors", async () => {
    const store1 = deferred<QueryResult>();
    mockNextResultStack = [
      store1.promise, // store-1's schedule (held)
      vendorsFixture(['v-3', 'v-4']), // store-2's schedule
      itemsFixture('v-3'),
      NONE,
    ];
    const api = render(<EODCount />);
    await flush();
    switchToStore2();
    await loaded(api, 'item-3');

    await act(async () => {
      store1.resolve(vendorsFixture(['v-1', 'v-2']));
    });
    await flush();

    expect(api.queryByTestId('vendor-chip-v-1')).toBeNull();
    expect(api.queryByTestId('vendor-chip-v-2')).toBeNull();
    expect(api.getByTestId('vendor-chip-v-3')).toBeTruthy();
    expect(api.getByTestId('vendor-chip-v-4')).toBeTruthy();
    expect(chipSelected(api, 'v-3')).toBe(true);
    expect(api.getByTestId('eod-well-item-3-units')).toBeTruthy();
  });

  it("AC-16: a late Today schedule does not replace Yesterday's vendors", async () => {
    const today = deferred<QueryResult>();
    mockNextResultStack = [
      today.promise, // today's schedule (held)
      vendorsFixture(['v-3', 'v-4']), // yesterday's schedule
      itemsFixture('v-3'),
      NONE,
    ];
    const api = render(<EODCount />);
    await flush();
    fireEvent.press(api.getByTestId('eod-date-yesterday'));
    await api.findByTestId('eod-late-banner');
    await loaded(api, 'item-3');

    await act(async () => {
      today.resolve(vendorsFixture(['v-1', 'v-2']));
    });
    await flush();

    expect(api.queryByTestId('vendor-chip-v-1')).toBeNull();
    expect(api.queryByTestId('vendor-chip-v-2')).toBeNull();
    expect(api.getByTestId('vendor-chip-v-3')).toBeTruthy();
    expect(api.getByTestId('vendor-chip-v-4')).toBeTruthy();
    expect(chipSelected(api, 'v-3')).toBe(true);
  });

  it('AC-17: a late store-1 rejection is silent and changes nothing', async () => {
    const store1 = deferred<QueryResult>();
    mockNextResultStack = [store1.promise, vendorsFixture(['v-3', 'v-4']), itemsFixture('v-3'), NONE];
    const api = render(<EODCount />);
    await flush();
    switchToStore2();
    await loaded(api, 'item-3');

    await act(async () => {
      store1.resolve(FAILED());
    });
    await flush();

    expect(api.getByTestId('vendor-chip-v-3')).toBeTruthy();
    expect(api.getByTestId('vendor-chip-v-4')).toBeTruthy();
    expect(chipSelected(api, 'v-3')).toBe(true);
    expect(mockNotify.mock.calls.map((c) => c[0])).not.toContain('fetchVendorsForToday');
  });

  it("AC-18: a late store-1 `finally` does not end store-2's load", async () => {
    const store1 = deferred<QueryResult>();
    const store2 = deferred<QueryResult>();
    mockNextResultStack = [store1.promise, store2.promise, itemsFixture('v-3'), NONE];
    const api = render(<EODCount />);
    await flush();
    switchToStore2();
    await flush();

    await act(async () => {
      store1.resolve(vendorsFixture(['v-1', 'v-2']));
    });
    await flush();

    expect(api.getByTestId('eod-loading-pane')).toBeTruthy();
    expect(api.queryByTestId(/^vendor-chip-/)).toBeNull();
    expect(api.queryByText(t('eod.vendor.noneToday'))).toBeNull();

    await act(async () => {
      store2.resolve(vendorsFixture(['v-3', 'v-4']));
    });
    await loaded(api, 'item-3');
    expect(api.getByTestId('vendor-chip-v-3')).toBeTruthy();
    expect(api.getByTestId('vendor-chip-v-4')).toBeTruthy();
  });

  it('AC-19: a current failure still reports and empties the list', async () => {
    mockNextResultStack = [FAILED()];
    const api = render(<EODCount />);
    expect(await api.findByText(t('eod.vendor.noneToday'))).toBeTruthy();
    expect(mockNotify).toHaveBeenCalledWith('fetchVendorsForToday', expect.any(Error));
    expect((mockNotify.mock.calls.find((c) => c[0] === 'fetchVendorsForToday') ?? [])[1]).toMatchObject({
      message: 'boom',
    });
    expect(api.queryByTestId(/^vendor-chip-/)).toBeNull();
  });
});

// ─── Non-racing regression (R7) ───────────────────────────────────────
describe('EODCount — spec 209 AC-20 non-racing outcomes are unchanged', () => {
  function seedTwo(...after: Array<QueryResult | Promise<QueryResult>>) {
    mockNextResultStack = [vendorsFixture(['v-1', 'v-2']), itemsFixture('v-1'), NONE, ...after];
  }

  it('(a) success locks (Edit), turns v-1 green and shows the pre-fill banner', async () => {
    mockSubmit.mockResolvedValue({ kind: 'success', submission_id: 'sub-1' });
    seedTwo(ownSubmission('item-1', 4));
    const api = render(<EODCount />);
    await countAndSubmit(api);
    expect(await api.findByText(t('eod.edit'))).toBeTruthy();
    await settle(api);
    expect(statusLabel(api, 'v-1')).toBe(GREEN());
    expect(api.getByTestId('eod-prefill-banner')).toBeTruthy();
    expect(wellValue(api, 'item-1')).toBe('4');
  });

  it('(b) success-replay locks the same way', async () => {
    mockSubmit.mockResolvedValue({ kind: 'success-replay', submission_id: 'sub-1' });
    seedTwo(ownSubmission('item-1', 4));
    const api = render(<EODCount />);
    await countAndSubmit(api);
    expect(await api.findByText(t('eod.edit'))).toBeTruthy();
    await settle(api);
    expect(statusLabel(api, 'v-1')).toBe(GREEN());
    expect(api.getByTestId('eod-prefill-banner')).toBeTruthy();
  });

  it('(c) success with the refetch rejected keeps the synthesized lock', async () => {
    mockSubmit.mockResolvedValue({ kind: 'success', submission_id: 'sub-1' });
    seedTwo(FAILED());
    const api = render(<EODCount />);
    await countAndSubmit(api);
    await settle(api);
    expect(api.getByText(t('eod.edit'))).toBeTruthy();
    expect(statusLabel(api, 'v-1')).toBe(GREEN());
    expect(api.getByTestId('eod-well-item-1-units').props.accessibilityState?.disabled).toBe(true);
  });

  it('(d) success with the reconcile resolving {} leaves v-1 green', async () => {
    mockSubmit.mockResolvedValue({ kind: 'success', submission_id: 'sub-1' });
    mockSubmittedVendorIds.mockResolvedValueOnce(new Set()).mockResolvedValueOnce(new Set());
    seedTwo(NONE);
    const api = render(<EODCount />);
    await countAndSubmit(api);
    await settle(api);
    expect(mockSubmittedVendorIds).toHaveBeenCalledTimes(2);
    expect(statusLabel(api, 'v-1')).toBe(GREEN());
    expect(statusLabel(api, 'v-2')).toBe(RED());
  });

  it('(e) success with the reconcile resolving {v-1, v-2} turns both green', async () => {
    mockSubmit.mockResolvedValue({ kind: 'success', submission_id: 'sub-1' });
    mockSubmittedVendorIds
      .mockResolvedValueOnce(new Set())
      .mockResolvedValueOnce(new Set(['v-1', 'v-2']));
    seedTwo(NONE);
    const api = render(<EODCount />);
    await countAndSubmit(api);
    await settle(api);
    expect(statusLabel(api, 'v-1')).toBe(GREEN());
    expect(statusLabel(api, 'v-2')).toBe(GREEN());
  });

  it('(f) queued locks and turns the chip green; the wells are not cleared; no reconcile', async () => {
    mockSubmit.mockResolvedValue({ kind: 'queued', client_uuid: 'q-1' });
    seedTwo();
    const api = render(<EODCount />);
    await countAndSubmit(api);
    expect(await api.findByText(t('eod.edit'))).toBeTruthy();
    await settle(api);
    expect(statusLabel(api, 'v-1')).toBe(GREEN());
    expect(wellValue(api, 'item-1')).toBe('4');
    expect(mockSubmittedVendorIds).toHaveBeenCalledTimes(1);
  });

  it('(g) forbidden shows the banner and stays unlocked', async () => {
    mockSubmit.mockResolvedValue({ kind: 'forbidden', message: 'nope' });
    seedTwo();
    const api = render(<EODCount />);
    await countAndSubmit(api);
    expect(await api.findByText(t('eod.error.forbidden'))).toBeTruthy();
    await settle(api);
    expect(api.getByText(t('eod.submit'))).toBeTruthy();
    expect(api.queryByText(t('eod.edit'))).toBeNull();
  });

  it('(h) failed shows the error toast, stays unlocked and leaves the chip red', async () => {
    mockSubmit.mockResolvedValue({ kind: 'failed', message: 'x' });
    seedTwo();
    const api = render(<EODCount />);
    await countAndSubmit(api);
    await settle(api);
    expect(toastPayloads()).toEqual([{ type: 'error', text1: 'x', position: 'bottom' }]);
    expectUnsubmitted(api);
    expect(statusLabel(api, 'v-1')).toBe(RED());
  });

  it('(i) an EDITING re-submit returns to SUBMITTED_LOCKED', async () => {
    mockSubmit.mockResolvedValue({ kind: 'success', submission_id: 'sub-existing' });
    mockSubmittedVendorIds.mockResolvedValue(new Set(['v-1']));
    mockNextResultStack = [
      vendorsFixture(['v-1', 'v-2']),
      itemsFixture('v-1'),
      ownSubmission('item-1', 3),
      ownSubmission('item-1', 5), // post-submit refetch
    ];
    const api = render(<EODCount />);
    fireEvent.press(await api.findByText(t('eod.edit')));
    await api.findByTestId('eod-cancel-edit');
    await enterCount(api, 'item-1', '⌫5');
    fireEvent.press(api.getByTestId('eod-submit'));
    await waitFor(() => expect(mockSubmit).toHaveBeenCalledTimes(1));
    await settle(api);
    expect(api.getByText(t('eod.edit'))).toBeTruthy();
    expect(api.queryByTestId('eod-cancel-edit')).toBeNull();
    expect(api.getByTestId('eod-well-item-1-units').props.accessibilityState?.disabled).toBe(true);
  });

  it('(j) after a confirmed submit, the borrow sources and the yesterday nudge are each read again', async () => {
    mockSubmit.mockResolvedValue({ kind: 'success', submission_id: 'sub-1' });
    seedTwo(NONE);
    const api = render(<EODCount />);
    await api.findByTestId('eod-well-item-1-units');
    await flush();
    const borrowBefore = mockFetchBorrowSources.mock.calls.length;
    const yesterdayBefore = mockYesterdayIncomplete.mock.calls.length;
    await countAndSubmit(api);
    await settle(api);
    expect(mockFetchBorrowSources.mock.calls.length).toBe(borrowBefore + 1);
    expect(mockFetchBorrowSources.mock.calls[borrowBefore]).toEqual([STORE, TODAY()]);
    expect(mockYesterdayIncomplete.mock.calls.length).toBe(yesterdayBefore + 1);
  });
});

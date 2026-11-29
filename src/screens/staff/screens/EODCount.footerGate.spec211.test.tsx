// src/screens/staff/screens/EODCount.footerGate.spec211.test.tsx — Spec 211.
//
// The footer is inert while the list loads (`listLoading`). During a load the
// previous scope's `items`, `existing` and count maps are still in state
// behind the pane, so:
//   - Submit is disabled (R1) and `onSubmit` returns early (R2);
//   - Edit and Cancel are disabled (R3);
//   - the footer stays rendered, disabled rather than hidden (R4);
//   - with the list loaded, every footer behaviour is unchanged (R5).
//
// Harness copied from EODCount.itemLoadStale.spec210.test.tsx (mocks at the
// useEodSubmit hook boundary; supabase.from() stubbed via a shared result
// stack whose entries may be Promises, so a test can hold one PostgREST read).
// Deltas (design §5.1): `mockPending` drives the queue indicator (it renders
// nothing at pending 0), plus Toast, Button and the footer helpers.
//
// Racing order (design §5.2): the held read is the CURRENT one. Each press is
// made while it is held, so the old scope's fully counted items and maps are
// still in state; then it is released and the screen settles.

import { act, configure, fireEvent, render, waitFor } from '@testing-library/react-native';
import Toast from 'react-native-toast-message';

jest.setTimeout(15000);
// RNTL's 1 s default is too short for this file's first, cold render on a slow
// runner: the schedule, item-load and render chain can take longer, and the
// first findByTestId then times out (spec 209 AC-1, CI run 46238473151).
// Passing waits still return as soon as the element appears.
configure({ asyncUtilTimeout: 5000 });

const mockSubmit = jest.fn();
let mockPending = 0;
jest.mock('../hooks/useEodSubmit', () => ({
  useEodSubmit: () => ({
    submit: mockSubmit,
    pending: mockPending,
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
import { Button } from '../components/Button';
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

function wellValue(api: Api, itemId: string): unknown {
  return api.getByTestId(`eod-item-units-${itemId}`).props.children;
}

/** UNSUBMITTED: Submit shows, no Edit, no pre-fill banner. */
function expectUnsubmitted(api: Api) {
  expect(api.getByText(t('eod.submit'))).toBeTruthy();
  expect(api.queryByText(t('eod.edit'))).toBeNull();
  expect(api.queryByTestId('eod-prefill-banner')).toBeNull();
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

// ─── Spec 211 helpers (design §5.1) ───────────────────────────────────

function toastPayloads(): unknown[] {
  return (Toast.show as jest.Mock).mock.calls.map((c) => c[0]);
}

function footerDisabled(api: Api, testID: string): boolean | undefined {
  return api.getByTestId(testID).props.accessibilityState?.disabled;
}

function footerLabel(api: Api): string {
  return api.getByTestId('eod-submit').props.accessibilityLabel;
}

/** The composite staff `Button` element carrying `testID` (exactly one). */
function footerButton(api: Api, testID: string) {
  const found = api.UNSAFE_getAllByType(Button).filter((b) => b.props.testID === testID);
  expect(found).toHaveLength(1);
  return found[0];
}

/**
 * Submit is inert. The order matters (design §5.1): with only the disabled
 * term removed, R2 masks the press, so step 4 passes and step 5 goes red;
 * with both Submit gates removed, step 4 goes red first.
 */
async function expectSubmitInert(api: Api) {
  // 1. The label is unchanged (R4).
  expect(footerLabel(api)).toBe(t('eod.submit'));
  // 2. Baseline: no keypad open.
  expect(api.queryByTestId('eod-sheet-title')).toBeNull();
  // 3. Press.
  fireEvent.press(api.getByTestId('eod-submit'));
  await flush();
  // 4. Nothing happened.
  expect(mockSubmit).not.toHaveBeenCalled();
  expect(mockFetchCurrentStock).not.toHaveBeenCalled();
  expect(Toast.show).not.toHaveBeenCalled();
  expect(api.queryByTestId('eod-sheet-title')).toBeNull();
  // 5. And the button is disabled.
  expect(footerDisabled(api, 'eod-submit')).toBe(true);
}

/** The footer stays rendered behind / beside the loading pane (R4). */
function expectFooterStays(api: Api) {
  expect(api.getByTestId('eod-loading-pane')).toBeTruthy();
  expect(api.getByTestId('eod-submit')).toBeTruthy();
  expect(api.getByTestId('eod-queue-indicator')).toBeTruthy();
}

beforeEach(() => {
  jest.clearAllMocks();
  mockSubmit.mockReset();
  mockPending = 0;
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

const SUCCESS = { kind: 'success', submission_id: 'sub-1' };

// ─── Submit during a load (R1, R4) ────────────────────────────────────
describe('EODCount — spec 211 Submit is inert while the list loads', () => {
  it("AC-1: vendor switch — Submit during v-2's load writes nothing; it works once v-2 lands", async () => {
    const h = held();
    mockPending = 1;
    mockSubmit.mockResolvedValue(SUCCESS);
    mockNextResultStack = [
      vendorsFixture(['v-1', 'v-2']),
      itemsFixture('v-1'),
      NONE,
      h.promise, // v-2's item_vendors (held)
      NONE, // v-2's eod_submissions
      NONE, // post-submit refetch (v-2)
    ];
    const api = render(<EODCount />);
    await loaded(api, 'item-1');
    await enterCount(api, 'item-1', '4');
    expect(wellValue(api, 'item-1')).toBe('4');
    expect(footerDisabled(api, 'eod-submit')).toBe(false);

    fireEvent.press(api.getByTestId('vendor-chip-v-2'));
    await flush();

    expectFooterStays(api);
    await expectSubmitInert(api);

    await resolveHeld(h, itemsFixture('v-2'));
    await loaded(api, 'item-2');

    expect(footerDisabled(api, 'eod-submit')).toBe(false);
    expect(mockSubmit).toHaveBeenCalledTimes(0);
    expectUnsubmitted(api);

    // Submit works again.
    await enterCount(api, 'item-2', '7');
    fireEvent.press(api.getByTestId('eod-submit'));
    await waitFor(() => expect(mockSubmit).toHaveBeenCalledTimes(1));
    await settle(api);
    expect(mockSubmit).toHaveBeenCalledTimes(1);
    expect(mockSubmit.mock.calls[0][0]).toMatchObject({
      store_id: STORE,
      vendor_id: 'v-2',
      date: TODAY(),
      entries: [units('item-2', 7)],
    });
  });

  it("AC-2 (a): date flip, both shares loading — Today's counts never reach Yesterday's kept record", async () => {
    const s = held();
    const i = held();
    mockPending = 1;
    mockSubmit.mockResolvedValue(SUCCESS);
    mockNextResultStack = [
      vendorsFixture(['v-1', 'v-2']), // today's schedule
      itemsFixture('v-1'),
      NONE,
      s.promise, // yesterday's schedule (held)
      i.promise, // (yesterday, v-1) item_vendors (held)
      ownSubmission('item-1', 3), // yesterday's kept v-1 submission
      NONE, // post-submit refetch
    ];
    const api = render(<EODCount />);
    await loaded(api, 'item-1');
    await enterCount(api, 'item-1', '4');
    expect(footerDisabled(api, 'eod-submit')).toBe(false);

    fireEvent.press(api.getByTestId('eod-date-yesterday'));
    await flush();

    expectFooterStays(api);
    await expectSubmitInert(api);

    await resolveHeld(s, vendorsFixture(['v-1', 'v-2']));

    // Now the item share alone keeps the list loading (arm (b)'s state).
    expectFooterStays(api);
    await expectSubmitInert(api);

    await resolveHeld(i, itemsFixture('v-1'));
    await loaded(api, 'item-1');

    expect(api.getByText(t('eod.edit'))).toBeTruthy();
    expect(wellValue(api, 'item-1')).toBe('3');
    expect(mockSubmit).toHaveBeenCalledTimes(0);

    // Submit works again.
    fireEvent.press(api.getByTestId('eod-submit')); // Edit
    await enterCount(api, 'item-1', '⌫6');
    expect(wellValue(api, 'item-1')).toBe('6');
    fireEvent.press(api.getByTestId('eod-submit'));
    await waitFor(() => expect(mockSubmit).toHaveBeenCalledTimes(1));
    await settle(api);
    expect(mockSubmit).toHaveBeenCalledTimes(1);
    expect(mockSubmit.mock.calls[0][0]).toMatchObject({
      vendor_id: 'v-1',
      date: yesterdayIso(),
      entries: [units('item-1', 6)],
    });
  });

  it('AC-2 (b): date flip, item share only — Submit is inert through `itemsLoading` alone', async () => {
    const i = held();
    mockPending = 1;
    mockSubmit.mockResolvedValue(SUCCESS);
    mockNextResultStack = [
      vendorsFixture(['v-1', 'v-2']), // today's schedule
      itemsFixture('v-1'),
      NONE,
      vendorsFixture(['v-1', 'v-2']), // yesterday's schedule (plain)
      i.promise, // (yesterday, v-1) item_vendors (held)
      ownSubmission('item-1', 3),
      NONE, // post-submit refetch
    ];
    const api = render(<EODCount />);
    await loaded(api, 'item-1');
    await enterCount(api, 'item-1', '4');
    expect(footerDisabled(api, 'eod-submit')).toBe(false);

    fireEvent.press(api.getByTestId('eod-date-yesterday'));
    await flush();

    expectFooterStays(api);
    await expectSubmitInert(api);

    await resolveHeld(i, itemsFixture('v-1'));
    await loaded(api, 'item-1');

    expect(api.getByText(t('eod.edit'))).toBeTruthy();
    expect(wellValue(api, 'item-1')).toBe('3');
    expect(mockSubmit).toHaveBeenCalledTimes(0);

    // Submit works again.
    fireEvent.press(api.getByTestId('eod-submit')); // Edit
    await enterCount(api, 'item-1', '⌫6');
    expect(wellValue(api, 'item-1')).toBe('6');
    fireEvent.press(api.getByTestId('eod-submit'));
    await waitFor(() => expect(mockSubmit).toHaveBeenCalledTimes(1));
    await settle(api);
    expect(mockSubmit).toHaveBeenCalledTimes(1);
    expect(mockSubmit.mock.calls[0][0]).toMatchObject({
      vendor_id: 'v-1',
      date: yesterdayIso(),
      entries: [units('item-1', 6)],
    });
  });

  it("AC-3: in-mount store change — store-1's counts never go under store-2", async () => {
    const s = held();
    const i = held();
    mockPending = 1;
    mockSubmit.mockResolvedValue(SUCCESS);
    mockNextResultStack = [
      vendorsFixture(['v-1', 'v-2']), // store-1's schedule
      itemsFixture('v-1'),
      NONE,
      s.promise, // store-2's schedule (held)
      i.promise, // (store-2, v-1) item_vendors (held; superseded, left held)
      NONE,
      itemsFixture('v-3'), // store-2's first vendor
      NONE,
      NONE, // post-submit refetch
    ];
    const api = render(<EODCount />);
    await loaded(api, 'item-1');
    await enterCount(api, 'item-1', '4');
    expect(footerDisabled(api, 'eod-submit')).toBe(false);

    switchToStore2();
    await flush();

    expectFooterStays(api);
    await expectSubmitInert(api);

    await resolveHeld(s, vendorsFixture(['v-3', 'v-4']));
    await loaded(api, 'item-3');

    expect(api.getByTestId('eod-well-item-3-units')).toBeTruthy();
    expect(chipSelected(api, 'v-3')).toBe(true);
    expect(mockSubmit).toHaveBeenCalledTimes(0);

    // Submit works again.
    await enterCount(api, 'item-3', '2');
    fireEvent.press(api.getByTestId('eod-submit'));
    await waitFor(() => expect(mockSubmit).toHaveBeenCalledTimes(1));
    await settle(api);
    expect(mockSubmit).toHaveBeenCalledTimes(1);
    expect(mockSubmit.mock.calls[0][0]).toMatchObject({
      store_id: STORE_2,
      vendor_id: 'v-3',
      entries: [units('item-3', 2)],
    });
  });
});

// ─── Edit and Cancel during a load (R3) ───────────────────────────────
describe('EODCount — spec 211 Edit and Cancel are inert while the list loads', () => {
  function seedLocked(h: Promise<QueryResult>) {
    mockNextResultStack = [
      vendorsFixture(['v-1', 'v-2']),
      itemsFixture('v-1'),
      ownSubmission('item-1', 5), // v-1 is SUBMITTED_LOCKED
      h, // v-2's item_vendors (held)
      ownSubmission('item-2', 9), // v-2's own submission
    ];
  }

  it("AC-4: Edit is inert during the load, so v-2 lands in its own SUBMITTED_LOCKED state", async () => {
    const h = held();
    seedLocked(h.promise);
    const api = render(<EODCount />);
    await loaded(api, 'item-1');
    expect(footerLabel(api)).toBe(t('eod.edit'));
    expect(footerDisabled(api, 'eod-submit')).toBe(false);

    fireEvent.press(api.getByTestId('vendor-chip-v-2'));
    await flush();

    expect(api.getByTestId('eod-loading-pane')).toBeTruthy();
    expect(footerLabel(api)).toBe(t('eod.edit'));
    fireEvent.press(api.getByTestId('eod-submit'));
    await flush();
    expect(api.queryByTestId('eod-cancel-edit')).toBeNull();
    expect(footerLabel(api)).toBe(t('eod.edit'));
    expect(footerDisabled(api, 'eod-submit')).toBe(true);

    await resolveHeld(h, itemsFixture('v-2'));
    await loaded(api, 'item-2');

    expect(api.getByText(t('eod.edit'))).toBeTruthy();
    expect(api.queryByText(t('eod.submit'))).toBeNull();
    expect(api.queryByTestId('eod-cancel-edit')).toBeNull();
    expect(wellValue(api, 'item-2')).toBe('9');
  });

  it('AC-5: Cancel is inert during the load (defense in depth; EDITING reached by bypassing Edit)', async () => {
    const h = held();
    seedLocked(h.promise);
    const api = render(<EODCount />);
    await loaded(api, 'item-1');

    fireEvent.press(api.getByTestId('vendor-chip-v-2'));
    await flush();
    expect(api.getByTestId('eod-loading-pane')).toBeTruthy();

    // Simulate a tap the Edit gate would block: call the composite Button's
    // `onPress` directly, which bypasses `disabled`.
    const edit = footerButton(api, 'eod-submit');
    expect(edit.props.label).toBe(t('eod.edit'));
    act(() => {
      edit.props.onPress();
    });

    expect(api.getByTestId('eod-cancel-edit')).toBeTruthy();
    fireEvent.press(api.getByTestId('eod-cancel-edit'));
    await flush();
    expect(api.getByTestId('eod-cancel-edit')).toBeTruthy();
    expect(footerDisabled(api, 'eod-cancel-edit')).toBe(true);

    // EDITING shows Submit, and R1 covers it too.
    expect(footerLabel(api)).toBe(t('eod.submit'));
    expect(footerDisabled(api, 'eod-submit')).toBe(true);
    // Nothing is asserted after release: the bypass leaves `editing` true
    // across the landing, which is exactly what the Edit gate prevents.
  });
});

// ─── `onSubmit` early return (R2) ─────────────────────────────────────
describe('EODCount — spec 211 onSubmit refuses on its own while the list loads', () => {
  async function pressSubmitHandlerDuringLoad(count: boolean) {
    const h = held();
    mockSubmit.mockResolvedValue(SUCCESS);
    mockNextResultStack = [
      vendorsFixture(['v-1', 'v-2']),
      itemsFixture('v-1'),
      NONE,
      h.promise, // v-2's item_vendors (held)
      NONE,
    ];
    const api = render(<EODCount />);
    await loaded(api, 'item-1');
    if (count) await enterCount(api, 'item-1', '4');

    fireEvent.press(api.getByTestId('vendor-chip-v-2'));
    await flush();
    expect(api.getByTestId('eod-loading-pane')).toBeTruthy();

    // Re-queried after the switch: a reference captured before the tap would
    // hold the pre-switch closure.
    const s = footerButton(api, 'eod-submit');
    expect(s.props.label).toBe(t('eod.submit'));
    await act(async () => {
      await s.props.onPress();
    });
    await flush();

    expect(mockSubmit).not.toHaveBeenCalled();
    expect(mockFetchCurrentStock).not.toHaveBeenCalled();
    expect(Toast.show).not.toHaveBeenCalled();
    expect(api.queryByTestId('eod-sheet-title')).toBeNull();
    expect(api.getByTestId('eod-submit').props.accessibilityState?.busy).toBe(false);

    await resolveHeld(h, itemsFixture('v-2'));
    await settle(api);
    expect(mockSubmit).toHaveBeenCalledTimes(0);
  }

  it('AC-6 (a): a direct handler call with v-1 fully counted sends nothing', async () => {
    await pressSubmitHandlerDuringLoad(true);
  });

  it('AC-6 (b): a direct handler call with v-1 blank returns before the completeness gate', async () => {
    await pressSubmitHandlerDuringLoad(false);
  });
});

// ─── Non-loading behaviour unchanged (R5) ─────────────────────────────
describe('EODCount — spec 211 the loaded footer is unchanged', () => {
  it('AC-7 (a): Submit is enabled once loaded and submits v-1', async () => {
    mockSubmit.mockResolvedValue(SUCCESS);
    mockNextResultStack = [vendorsFixture(['v-1', 'v-2']), itemsFixture('v-1'), NONE, NONE];
    const api = render(<EODCount />);
    await loaded(api, 'item-1');
    expect(footerDisabled(api, 'eod-submit')).toBe(false);

    await enterCount(api, 'item-1', '4');
    fireEvent.press(api.getByTestId('eod-submit'));
    await waitFor(() => expect(mockSubmit).toHaveBeenCalledTimes(1));
    await settle(api);
    expect(mockSubmit).toHaveBeenCalledTimes(1);
    expect(mockSubmit.mock.calls[0][0]).toMatchObject({
      store_id: STORE,
      vendor_id: 'v-1',
      date: TODAY(),
      entries: [units('item-1', 4)],
    });
    expect(toastPayloads()).toEqual([
      { type: 'success', text1: t('eod.toast.submitted'), position: 'bottom' },
    ]);
  });

  it('AC-7 (b): the completeness gate still blocks a blank row and opens the keypad', async () => {
    mockNextResultStack = [vendorsFixture(['v-1', 'v-2']), itemsFixture('v-1'), NONE];
    const api = render(<EODCount />);
    await loaded(api, 'item-1');

    fireEvent.press(api.getByTestId('eod-submit'));
    await flush();

    expect(mockSubmit).not.toHaveBeenCalled();
    expect(toastPayloads()).toEqual([
      {
        type: 'error',
        text1: t('eod.toast.countAllTitle'),
        text2: t('eod.toast.countAllRemaining', { count: 1 }),
        position: 'bottom',
      },
    ]);
    expect(await api.findByTestId('eod-sheet-title')).toBeTruthy();
  });

  function seedSubmitted(...after: QueryResult[]) {
    mockNextResultStack = [
      vendorsFixture(['v-1', 'v-2']),
      itemsFixture('v-1'),
      ownSubmission('item-1', 5),
      ...after,
    ];
  }

  it('AC-7 (c): Edit, then Cancel, reverts and re-locks', async () => {
    seedSubmitted();
    const api = render(<EODCount />);
    await loaded(api, 'item-1');
    expect(footerLabel(api)).toBe(t('eod.edit'));
    expect(footerDisabled(api, 'eod-submit')).toBe(false);

    fireEvent.press(api.getByTestId('eod-submit'));
    expect(footerLabel(api)).toBe(t('eod.submit'));
    expect(api.getByTestId('eod-cancel-edit')).toBeTruthy();
    expect(footerDisabled(api, 'eod-submit')).toBe(false);
    expect(footerDisabled(api, 'eod-cancel-edit')).toBe(false);

    await enterCount(api, 'item-1', '⌫8');
    expect(wellValue(api, 'item-1')).toBe('8');
    fireEvent.press(api.getByTestId('eod-cancel-edit'));
    await flush();

    expect(wellValue(api, 'item-1')).toBe('5');
    expect(footerLabel(api)).toBe(t('eod.edit'));
    expect(api.queryByTestId('eod-cancel-edit')).toBeNull();
  });

  it('AC-7 (d): Edit, then Submit, writes the edited count', async () => {
    mockSubmit.mockResolvedValue(SUCCESS);
    seedSubmitted(NONE);
    const api = render(<EODCount />);
    await loaded(api, 'item-1');

    fireEvent.press(api.getByTestId('eod-submit'));
    await enterCount(api, 'item-1', '⌫8');
    fireEvent.press(api.getByTestId('eod-submit'));
    await waitFor(() => expect(mockSubmit).toHaveBeenCalledTimes(1));
    await settle(api);
    expect(mockSubmit).toHaveBeenCalledTimes(1);
    expect(mockSubmit.mock.calls[0][0]).toMatchObject({
      vendor_id: 'v-1',
      entries: [units('item-1', 8)],
    });
  });

  it('AC-7 (e): an empty list keeps Submit disabled', async () => {
    mockNextResultStack = [vendorsFixture(['v-1', 'v-2']), EMPTY, NONE];
    const api = render(<EODCount />);
    expect(await api.findByText(t('eod.list.empty'))).toBeTruthy();
    await waitFor(() => expect(api.queryByTestId('eod-loading-pane')).toBeNull());
    await flush();
    expect(footerDisabled(api, 'eod-submit')).toBe(true);
    expect(api.getByText(t('eod.list.empty'))).toBeTruthy();
  });
});

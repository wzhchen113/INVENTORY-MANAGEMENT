// src/screens/staff/screens/EODCount.nextVendor.spec208.test.tsx — Spec 208.
//
// After a vendor's EOD count is written (success / success-replay / queued),
// a bottom-sheet prompt names the next vendor whose chip is still red, with
// "Continue" (switch to it, exactly like a chip tap) and "Count later"
// (dismiss). Never on open, on a switch, on forbidden / failed, on an early
// return, with one vendor, or when every vendor is green.
//
// Harness copied from EODCount.borrowed.spec200.test.tsx (mocks at the
// useEodSubmit hook boundary; supabase.from() stubbed via a shared result
// stack; submittedStatus / borrowSources / yesterdayStatus / stockCheck seams).
//
// `fetchSubmittedVendorIds` is called (1) by the load effect for the count
// date and (2) by the post-submit reconcile in `enterLockedAfterWrite` — the
// decision depends on both, so arms script them in that order.

import { act, fireEvent, render, waitFor, within } from '@testing-library/react-native';
import Toast from 'react-native-toast-message';

jest.setTimeout(15000);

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
let mockNextResultStack: QueryResult[] = [];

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
  const result = mockNextResultStack.shift() ?? { data: [], error: null };
  const builder: Record<string, unknown> = {
    select: () => builder,
    eq: () => builder,
    is: () => builder,
    order: () => builder,
    maybeSingle: () => Promise.resolve(result),
    then: (resolve: (v: QueryResult) => unknown) => resolve(result),
  };
  return builder;
}

jest.mock('../../../lib/supabase', () => ({
  supabase: {
    from: (table: string) => mockQueryBuilder(table),
    rpc: (_fn: string) => Promise.resolve({ data: [], error: null }),
  },
}));

jest.mock('../lib/yesterdayStatus', () => ({
  fetchYesterdayIncomplete: () => Promise.resolve(false),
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

const STORE = 'store-1';
const USER = 'user-1';

type Api = ReturnType<typeof render>;

const NAMES: Record<string, string> = {
  'v-1': 'Sysco',
  'v-2': 'US Foods',
  'v-3': 'Restaurant Depot',
  'v-4': 'BJs',
};
// One item per vendor, so each vendor's list is distinguishable.
const ITEM: Record<string, { id: string; name: string }> = {
  'v-1': { id: 'item-1', name: 'Flour' },
  'v-2': { id: 'item-2', name: 'Sugar' },
  'v-3': { id: 'item-3', name: 'Salt' },
  'v-4': { id: 'item-4', name: 'Rice' },
};

function vendorsFixture(ids: string[]): QueryResult {
  return {
    data: ids.map((id) => ({ vendor_id: id, vendor_name: NAMES[id], vendor: { id, name: NAMES[id] } })),
    error: null,
  };
}

function itemsFixture(vendorId: string, extra: Array<{ id: string; name: string }> = []): QueryResult {
  return {
    data: [ITEM[vendorId], ...extra].map((r) => ({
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

/** Count the selected vendor's one item and press Submit. */
async function countAndSubmit(api: Api, vendorId: string) {
  await enterCount(api, ITEM[vendorId].id, '4');
  fireEvent.press(api.getByTestId('eod-submit'));
  await waitFor(() => expect(mockSubmit).toHaveBeenCalledTimes(1));
}

/** Let any trailing post-submit work (reconcile, setters) land. */
async function settle(api: Api) {
  await waitFor(() => expect(api.getByTestId('eod-submit').props.accessibilityState?.busy).toBe(false));
  await act(async () => {
    await new Promise((r) => setTimeout(r, 0));
  });
}

function bodyText(api: Api): string {
  return String(api.getByTestId('eod-next-vendor-body').props.children);
}

function chipSelected(api: Api, vendorId: string): boolean | undefined {
  return api.getByTestId(`vendor-chip-${vendorId}`).props.accessibilityState?.selected;
}

function statusLabel(api: Api, vendorId: string): string {
  return api.getByTestId(`eod-vendor-status-${vendorId}`).props.accessibilityLabel;
}

function yesterdayIso(): string {
  const y = new Date();
  y.setDate(y.getDate() - 1);
  return todayIso(y);
}

beforeEach(() => {
  jest.clearAllMocks();
  mockSubmit.mockReset();
  mockNextResultStack = [];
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
      stores: [{ storeId: STORE, storeName: 'Frederick' }],
    },
    activeStore: { id: STORE, name: 'Frederick' },
    eodQueue: [],
    draining: false,
  });
});

afterAll(() => {
  useStaffStore.setState({ locale: 'en' });
});

describe('EODCount — spec 208 next-vendor prompt: when it appears', () => {
  it('AC-1: success with two vendors → prompt after the reconcile, naming v-2; the toast is unchanged', async () => {
    mockSubmit.mockResolvedValue({ kind: 'success', submission_id: 'sub-1' });
    const reconcile = deferred<Set<string>>();
    mockSubmittedVendorIds
      .mockResolvedValueOnce(new Set()) // load effect
      .mockImplementationOnce(() => reconcile.promise); // post-submit reconcile
    mockNextResultStack = [vendorsFixture(['v-1', 'v-2']), itemsFixture('v-1'), NONE, NONE];
    const api = render(<EODCount />);
    await countAndSubmit(api, 'v-1');
    // The write landed (locked, chip green) but the reconcile is still out:
    // no prompt yet (R3 — the check runs after enterLockedAfterWrite).
    await waitFor(() => expect(mockSubmittedVendorIds).toHaveBeenCalledTimes(2));
    expect(statusLabel(api, 'v-1')).toBe(t('eod.status.submitted'));
    expect(api.queryByTestId('eod-next-vendor-sheet')).toBeNull();
    await act(async () => {
      reconcile.resolve(new Set());
    });
    expect(await api.findByTestId('eod-next-vendor-sheet')).toBeTruthy();
    expect(api.getByTestId('eod-next-vendor-title').props.children).toBe(t('eod.nextVendor.title'));
    expect(bodyText(api)).toContain('US Foods');
    expect(bodyText(api)).toBe(t('eod.nextVendor.body', { vendor: 'US Foods' }));
    // §6 — the outcome line repeats the toast's text.
    expect(within(api.getByTestId('eod-next-vendor-notice')).getByText(t('eod.toast.submitted'))).toBeTruthy();
    // R13 — the toast call is byte-identical to before.
    expect((Toast.show as jest.Mock).mock.calls).toHaveLength(1);
    expect((Toast.show as jest.Mock).mock.calls[0][0]).toEqual({
      type: 'success',
      text1: 'Submitted',
      position: 'bottom',
    });
    // The reconcile was keyed to today's date.
    expect(mockSubmittedVendorIds.mock.calls[1]).toEqual([STORE, todayIso(new Date())]);
  });

  it('AC-1 (spec 199): a success with skipped items shows both lines in the sheet; the toast payload is unchanged', async () => {
    mockSubmit.mockResolvedValue({ kind: 'success', submission_id: 'sub-1', skipped_count: 2 });
    mockNextResultStack = [vendorsFixture(['v-1', 'v-2']), itemsFixture('v-1'), NONE, NONE];
    const api = render(<EODCount />);
    await countAndSubmit(api, 'v-1');
    const notice = within(await api.findByTestId('eod-next-vendor-notice'));
    expect(notice.getByText(t('eod.toast.submitted'))).toBeTruthy();
    expect(notice.getByText(t('eod.toast.skippedItems', { count: 2 }))).toBeTruthy();
    expect((Toast.show as jest.Mock).mock.calls[0][0]).toEqual({
      type: 'success',
      text1: 'Submitted',
      position: 'bottom',
      text2: t('eod.toast.skippedItems', { count: 2 }),
      visibilityTime: 6000,
    });
  });

  it('AC-2: success-replay → the prompt names v-2', async () => {
    mockSubmit.mockResolvedValue({ kind: 'success-replay', submission_id: 'sub-1' });
    mockNextResultStack = [vendorsFixture(['v-1', 'v-2']), itemsFixture('v-1'), NONE, NONE];
    const api = render(<EODCount />);
    await countAndSubmit(api, 'v-1');
    await api.findByTestId('eod-next-vendor-sheet');
    expect(bodyText(api)).toBe(t('eod.nextVendor.body', { vendor: 'US Foods' }));
    expect(
      within(api.getByTestId('eod-next-vendor-notice')).getByText(t('eod.toast.alreadySubmitted')),
    ).toBeTruthy();
    expect((Toast.show as jest.Mock).mock.calls[0][0]).toEqual({
      type: 'success',
      text1: t('eod.toast.alreadySubmitted'),
      position: 'bottom',
    });
  });

  it('AC-3: queued → the prompt names v-2 against the optimistic set (no reconcile)', async () => {
    mockSubmit.mockResolvedValue({ kind: 'queued', client_uuid: 'q-1' });
    mockNextResultStack = [vendorsFixture(['v-1', 'v-2']), itemsFixture('v-1'), NONE];
    const api = render(<EODCount />);
    await countAndSubmit(api, 'v-1');
    await api.findByTestId('eod-next-vendor-sheet');
    expect(bodyText(api)).toBe(t('eod.nextVendor.body', { vendor: 'US Foods' }));
    expect(within(api.getByTestId('eod-next-vendor-notice')).getByText(t('eod.toast.queued'))).toBeTruthy();
    expect(mockSubmittedVendorIds).toHaveBeenCalledTimes(1); // load only
    expect((Toast.show as jest.Mock).mock.calls[0][0]).toEqual({
      type: 'success',
      text1: t('eod.toast.queued'),
      position: 'bottom',
    });
  });

  it('AC-12 (R10) edit-mode re-submit: Edit → change → submit success → prompt names v-2', async () => {
    mockSubmit.mockResolvedValue({ kind: 'success', submission_id: 'sub-existing' });
    mockSubmittedVendorIds.mockResolvedValue(new Set(['v-1']));
    mockNextResultStack = [
      vendorsFixture(['v-1', 'v-2']),
      itemsFixture('v-1'),
      ownSubmission('item-1', 3),
      NONE, // post-submit refetch
    ];
    const api = render(<EODCount />);
    expect(await api.findByText('Edit')).toBeTruthy();
    // SUBMITTED_LOCKED on load: no prompt.
    expect(api.queryByTestId('eod-next-vendor-sheet')).toBeNull();
    fireEvent.press(api.getByTestId('eod-submit')); // Edit
    await api.findByTestId('eod-cancel-edit');
    await enterCount(api, 'item-1', '⌫5');
    fireEvent.press(api.getByTestId('eod-submit'));
    await waitFor(() => expect(mockSubmit).toHaveBeenCalledTimes(1));
    expect(mockSubmit.mock.calls[0][0].entries[0].actual_remaining_each).toBe(5);
    await api.findByTestId('eod-next-vendor-sheet');
    expect(bodyText(api)).toBe(t('eod.nextVendor.body', { vendor: 'US Foods' }));
  });
});

describe('EODCount — spec 208 next-vendor prompt: when it never appears', () => {
  it('AC-4: forbidden → no prompt (the forbidden banner still renders)', async () => {
    mockSubmit.mockResolvedValue({ kind: 'forbidden', message: 'nope' });
    mockNextResultStack = [vendorsFixture(['v-1', 'v-2']), itemsFixture('v-1'), NONE];
    const api = render(<EODCount />);
    await countAndSubmit(api, 'v-1');
    expect(await api.findByText(t('eod.error.forbidden'))).toBeTruthy();
    await settle(api);
    expect(api.queryByTestId('eod-next-vendor-sheet')).toBeNull();
  });

  it('AC-4: failed → no prompt (the error toast still fires)', async () => {
    mockSubmit.mockResolvedValue({ kind: 'failed', message: 'x' });
    mockNextResultStack = [vendorsFixture(['v-1', 'v-2']), itemsFixture('v-1'), NONE];
    const api = render(<EODCount />);
    await countAndSubmit(api, 'v-1');
    await waitFor(() =>
      expect((Toast.show as jest.Mock).mock.calls.map((c) => c[0])).toContainEqual({
        type: 'error',
        text1: 'x',
        position: 'bottom',
      }),
    );
    await settle(api);
    expect(api.queryByTestId('eod-next-vendor-sheet')).toBeNull();
    expect(api.getByText('Submit')).toBeTruthy();
  });

  it('AC-5: count gate blocks (an item left uncounted) → submit not called, no prompt', async () => {
    mockSubmit.mockResolvedValue({ kind: 'success', submission_id: 'sub-1' });
    mockNextResultStack = [
      vendorsFixture(['v-1', 'v-2']),
      itemsFixture('v-1', [{ id: 'item-1b', name: 'Yeast' }]),
      NONE,
    ];
    const api = render(<EODCount />);
    await enterCount(api, 'item-1', '4');
    fireEvent.press(api.getByTestId('eod-submit'));
    await waitFor(() => expect(Toast.show).toHaveBeenCalled());
    expect((Toast.show as jest.Mock).mock.calls[0][0].text1).toBe(t('eod.toast.countAllTitle'));
    // The gate jump opens the keypad sheet on the uncounted row instead.
    expect((await api.findByTestId('eod-sheet-title')).props.children).toBe('Yeast');
    expect(mockSubmit).not.toHaveBeenCalled();
    expect(api.queryByTestId('eod-next-vendor-sheet')).toBeNull();
  });

  it('AC-5: no entries at all → submit not called, no prompt', async () => {
    mockSubmit.mockResolvedValue({ kind: 'success', submission_id: 'sub-1' });
    mockNextResultStack = [vendorsFixture(['v-1', 'v-2']), itemsFixture('v-1'), NONE];
    const api = render(<EODCount />);
    await api.findByTestId('eod-well-item-1-units');
    fireEvent.press(api.getByTestId('eod-submit'));
    await waitFor(() => expect(Toast.show).toHaveBeenCalled());
    expect(mockSubmit).not.toHaveBeenCalled();
    expect(api.queryByTestId('eod-next-vendor-sheet')).toBeNull();
  });

  it('AC-6: no prompt on open, on a chip tap, or on Today → Yesterday (both vendors red)', async () => {
    mockNextResultStack = [
      vendorsFixture(['v-1', 'v-2']),
      itemsFixture('v-1'),
      NONE,
      itemsFixture('v-2'), // chip tap → v-2
      NONE,
      vendorsFixture(['v-1', 'v-2']), // yesterday's schedule
      itemsFixture('v-2'), // item effect re-runs for the new date (v-2 still selected)
      NONE,
      itemsFixture('v-1'), // load effect re-selects vendors[0]
      NONE,
    ];
    const api = render(<EODCount />);
    await api.findByTestId('eod-well-item-1-units');
    await act(async () => {
      await new Promise((r) => setTimeout(r, 0));
    });
    expect(api.queryByTestId('eod-next-vendor-sheet')).toBeNull();

    fireEvent.press(api.getByTestId('vendor-chip-v-2'));
    await api.findByTestId('eod-well-item-2-units');
    expect(chipSelected(api, 'v-2')).toBe(true);
    expect(api.queryByTestId('eod-next-vendor-sheet')).toBeNull();

    fireEvent.press(api.getByTestId('eod-date-yesterday'));
    await waitFor(() =>
      expect(api.getByTestId('eod-date-yesterday').props.accessibilityState?.selected).toBe(true),
    );
    await api.findByTestId('eod-late-banner');
    await waitFor(() => expect(chipSelected(api, 'v-1')).toBe(true));
    await api.findByTestId('eod-well-item-1-units');
    expect(api.queryByTestId('eod-next-vendor-sheet')).toBeNull();
    expect(mockSubmit).not.toHaveBeenCalled();
  });

  it('AC-7: one vendor → a success submit shows no prompt', async () => {
    mockSubmit.mockResolvedValue({ kind: 'success', submission_id: 'sub-1' });
    mockNextResultStack = [vendorsFixture(['v-1']), itemsFixture('v-1'), NONE, NONE];
    const api = render(<EODCount />);
    await countAndSubmit(api, 'v-1');
    expect(await api.findByText('Edit')).toBeTruthy();
    await waitFor(() => expect(mockSubmittedVendorIds).toHaveBeenCalledTimes(2));
    await settle(api);
    expect(api.queryByTestId('eod-next-vendor-sheet')).toBeNull();
    expect(api.queryByTestId('staff-sheet-scrim')).toBeNull();
  });

  it('AC-8: the other vendor already green on load → no prompt', async () => {
    mockSubmit.mockResolvedValue({ kind: 'success', submission_id: 'sub-1' });
    mockSubmittedVendorIds.mockResolvedValue(new Set(['v-2']));
    mockNextResultStack = [vendorsFixture(['v-1', 'v-2']), itemsFixture('v-1'), NONE, NONE];
    const api = render(<EODCount />);
    await waitFor(() => expect(statusLabel(api, 'v-2')).toBe(t('eod.status.submitted')));
    await countAndSubmit(api, 'v-1');
    expect(await api.findByText('Edit')).toBeTruthy();
    await waitFor(() => expect(mockSubmittedVendorIds).toHaveBeenCalledTimes(2));
    await settle(api);
    expect(api.queryByTestId('eod-next-vendor-sheet')).toBeNull();
  });

  it('AC-8: another staffer counted v-2 meanwhile (reconcile returns {v-1, v-2}) → no prompt', async () => {
    mockSubmit.mockResolvedValue({ kind: 'success', submission_id: 'sub-1' });
    mockSubmittedVendorIds
      .mockResolvedValueOnce(new Set()) // load: both red
      .mockResolvedValueOnce(new Set(['v-1', 'v-2'])); // reconcile
    mockNextResultStack = [vendorsFixture(['v-1', 'v-2']), itemsFixture('v-1'), NONE, NONE];
    const api = render(<EODCount />);
    await waitFor(() => expect(statusLabel(api, 'v-2')).toBe(t('eod.status.outstanding')));
    await countAndSubmit(api, 'v-1');
    await waitFor(() => expect(statusLabel(api, 'v-2')).toBe(t('eod.status.submitted')));
    await settle(api);
    expect(api.queryByTestId('eod-next-vendor-sheet')).toBeNull();
  });

  it('AC-12: edit-mode re-submit while v-2 is green → no prompt', async () => {
    mockSubmit.mockResolvedValue({ kind: 'success', submission_id: 'sub-existing' });
    mockSubmittedVendorIds.mockResolvedValue(new Set(['v-1', 'v-2']));
    mockNextResultStack = [
      vendorsFixture(['v-1', 'v-2']),
      itemsFixture('v-1'),
      ownSubmission('item-1', 3),
      NONE,
    ];
    const api = render(<EODCount />);
    expect(await api.findByText('Edit')).toBeTruthy();
    fireEvent.press(api.getByTestId('eod-submit')); // Edit
    await api.findByTestId('eod-cancel-edit');
    await enterCount(api, 'item-1', '⌫5');
    fireEvent.press(api.getByTestId('eod-submit'));
    await waitFor(() => expect(mockSubmit).toHaveBeenCalledTimes(1));
    expect(await api.findByText('Edit')).toBeTruthy();
    await settle(api);
    expect(api.queryByTestId('eod-next-vendor-sheet')).toBeNull();
  });
});

describe('EODCount — spec 208 next-vendor prompt: the buttons', () => {
  function seedTwoWithNext() {
    mockSubmit.mockResolvedValue({ kind: 'success', submission_id: 'sub-1' });
    mockNextResultStack = [
      vendorsFixture(['v-1', 'v-2']),
      itemsFixture('v-1'),
      NONE,
      NONE, // post-submit refetch
      itemsFixture('v-2'), // Continue → v-2's list
      NONE,
    ];
  }

  it('AC-9: Continue closes the prompt and switches to v-2 like a chip tap; the date is unchanged', async () => {
    seedTwoWithNext();
    const api = render(<EODCount />);
    await countAndSubmit(api, 'v-1');
    await api.findByTestId('eod-next-vendor-sheet');
    fireEvent.press(api.getByTestId('eod-next-vendor-continue'));
    await waitFor(() => expect(api.queryByTestId('eod-next-vendor-sheet')).toBeNull());
    await waitFor(() => expect(chipSelected(api, 'v-2')).toBe(true));
    expect(chipSelected(api, 'v-1')).toBe(false);
    // v-2's items load in its own UNSUBMITTED state.
    expect(await api.findByTestId('eod-well-item-2-units')).toBeTruthy();
    expect(api.queryByTestId('eod-well-item-1-units')).toBeNull();
    expect(await api.findByText('Submit')).toBeTruthy();
    // Count date unchanged; v-1 stays green, v-2 stays red.
    expect(api.getByTestId('eod-date-today').props.accessibilityState?.selected).toBe(true);
    expect(statusLabel(api, 'v-1')).toBe(t('eod.status.submitted'));
    expect(statusLabel(api, 'v-2')).toBe(t('eod.status.outstanding'));
  });

  it('AC-10: Count later closes the prompt; v-1 stays selected + locked; v-2 stays red; no reopen', async () => {
    seedTwoWithNext();
    const api = render(<EODCount />);
    await countAndSubmit(api, 'v-1');
    await api.findByTestId('eod-next-vendor-sheet');
    fireEvent.press(api.getByTestId('eod-next-vendor-later'));
    await waitFor(() => expect(api.queryByTestId('eod-next-vendor-sheet')).toBeNull());
    expect(chipSelected(api, 'v-1')).toBe(true);
    expect(api.getByText('Edit')).toBeTruthy();
    expect(api.getByTestId('eod-well-item-1-units').props.accessibilityState?.disabled).toBe(true);
    expect(statusLabel(api, 'v-2')).toBe(t('eod.status.outstanding'));
    // R12 — it does not reopen by itself.
    await settle(api);
    expect(api.queryByTestId('eod-next-vendor-sheet')).toBeNull();
  });

  it('AC-10: a scrim tap behaves exactly like Count later', async () => {
    seedTwoWithNext();
    const api = render(<EODCount />);
    await countAndSubmit(api, 'v-1');
    await api.findByTestId('eod-next-vendor-sheet');
    // One-sheet invariant: the keypad sheet is closed, so the scrim is unique.
    expect(api.getAllByTestId('staff-sheet-scrim')).toHaveLength(1);
    fireEvent.press(api.getByTestId('staff-sheet-scrim'));
    await waitFor(() => expect(api.queryByTestId('eod-next-vendor-sheet')).toBeNull());
    expect(chipSelected(api, 'v-1')).toBe(true);
    expect(api.getByText('Edit')).toBeTruthy();
    expect(statusLabel(api, 'v-2')).toBe(t('eod.status.outstanding'));
  });
});

describe('EODCount — spec 208 AC-11 next vendor with three or more (wrap)', () => {
  async function submitFrom(vendorId: string, submitted: string[]): Promise<Api> {
    mockSubmit.mockResolvedValue({ kind: 'success', submission_id: 'sub-1' });
    mockSubmittedVendorIds.mockResolvedValue(new Set(submitted));
    mockNextResultStack = [vendorsFixture(['v-1', 'v-2', 'v-3']), itemsFixture('v-1'), NONE];
    if (vendorId !== 'v-1') mockNextResultStack.push(itemsFixture(vendorId), NONE);
    mockNextResultStack.push(NONE); // post-submit refetch
    const api = render(<EODCount />);
    await api.findByTestId('eod-well-item-1-units');
    if (vendorId !== 'v-1') {
      fireEvent.press(api.getByTestId(`vendor-chip-${vendorId}`));
      await api.findByTestId(`eod-well-${ITEM[vendorId].id}-units`);
    }
    await countAndSubmit(api, vendorId);
    expect(await api.findByText('Edit')).toBeTruthy();
    return api;
  }

  it('{} submitted, v-1 submitted → names v-2', async () => {
    const api = await submitFrom('v-1', []);
    await api.findByTestId('eod-next-vendor-sheet');
    expect(bodyText(api)).toBe(t('eod.nextVendor.body', { vendor: NAMES['v-2'] }));
  });

  it('{v-1} submitted, v-2 submitted → names v-3', async () => {
    const api = await submitFrom('v-2', ['v-1']);
    await api.findByTestId('eod-next-vendor-sheet');
    expect(bodyText(api)).toBe(t('eod.nextVendor.body', { vendor: NAMES['v-3'] }));
  });

  it('{v-2} submitted, v-3 submitted → names v-1 (wrap)', async () => {
    const api = await submitFrom('v-3', ['v-2']);
    await api.findByTestId('eod-next-vendor-sheet');
    expect(bodyText(api)).toBe(t('eod.nextVendor.body', { vendor: NAMES['v-1'] }));
  });

  it('{v-1, v-3} submitted, v-2 submitted → no prompt', async () => {
    const api = await submitFrom('v-2', ['v-1', 'v-3']);
    await waitFor(() => expect(mockSubmittedVendorIds).toHaveBeenCalledTimes(2));
    await settle(api);
    expect(api.queryByTestId('eod-next-vendor-sheet')).toBeNull();
  });
});

describe('EODCount — spec 208 AC-13 yesterday mode', () => {
  it("follows yesterday's vendors and yesterday's submitted set", async () => {
    mockSubmit.mockResolvedValue({ kind: 'success', submission_id: 'sub-1' });
    const yIso = yesterdayIso();
    mockNextResultStack = [
      vendorsFixture(['v-1', 'v-2']), // today
      itemsFixture('v-1'),
      NONE,
      vendorsFixture(['v-3', 'v-4']), // yesterday's schedule
      itemsFixture('v-1'), // item effect re-runs for the new date with v-1 still selected
      NONE,
      itemsFixture('v-3'), // load effect selects yesterday's vendors[0]
      NONE,
      NONE, // post-submit refetch
    ];
    const api = render(<EODCount />);
    await api.findByTestId('eod-well-item-1-units');
    fireEvent.press(api.getByTestId('eod-date-yesterday'));
    await waitFor(() => expect(chipSelected(api, 'v-3')).toBe(true));
    await api.findByTestId('eod-well-item-3-units');
    expect(api.queryByTestId('eod-next-vendor-sheet')).toBeNull();
    await countAndSubmit(api, 'v-3');
    expect(mockSubmit.mock.calls[0][0].date).toBe(yIso);
    await api.findByTestId('eod-next-vendor-sheet');
    expect(bodyText(api)).toBe(t('eod.nextVendor.body', { vendor: NAMES['v-4'] }));
    // The calls the decision relies on — yesterday's load + the reconcile —
    // use yesterday's ISO date.
    const calls = mockSubmittedVendorIds.mock.calls;
    expect(calls).toHaveLength(3);
    expect(calls[1]).toEqual([STORE, yIso]);
    expect(calls[2]).toEqual([STORE, yIso]);
  });
});

describe('EODCount — spec 208 AC-14 stale guard', () => {
  it('a chip tap while the reconcile is in flight → no prompt for that submit', async () => {
    mockSubmit.mockResolvedValue({ kind: 'success', submission_id: 'sub-1' });
    const reconcile = deferred<Set<string>>();
    mockSubmittedVendorIds
      .mockResolvedValueOnce(new Set())
      .mockImplementationOnce(() => reconcile.promise);
    mockNextResultStack = [
      vendorsFixture(['v-1', 'v-2']),
      itemsFixture('v-1'),
      NONE,
      NONE, // post-submit refetch
      itemsFixture('v-2'), // chip tap
      NONE,
    ];
    const api = render(<EODCount />);
    await countAndSubmit(api, 'v-1');
    await waitFor(() => expect(mockSubmittedVendorIds).toHaveBeenCalledTimes(2));
    fireEvent.press(api.getByTestId('vendor-chip-v-2'));
    await api.findByTestId('eod-well-item-2-units');
    await act(async () => {
      reconcile.resolve(new Set());
    });
    await settle(api);
    expect(api.queryByTestId('eod-next-vendor-sheet')).toBeNull();
    expect(chipSelected(api, 'v-2')).toBe(true);
  });

  it('a Today → Yesterday switch while the reconcile is in flight → no prompt for that submit', async () => {
    mockSubmit.mockResolvedValue({ kind: 'success', submission_id: 'sub-1' });
    const reconcile = deferred<Set<string>>();
    mockSubmittedVendorIds
      .mockResolvedValueOnce(new Set()) // today's load
      .mockImplementationOnce(() => reconcile.promise) // reconcile (held)
      .mockResolvedValueOnce(new Set()); // yesterday's load
    mockNextResultStack = [
      vendorsFixture(['v-1', 'v-2']),
      itemsFixture('v-1'),
      NONE,
      NONE, // post-submit refetch
      vendorsFixture(['v-1', 'v-2']), // yesterday's schedule (v-1 stays selected)
      itemsFixture('v-1'),
      NONE,
    ];
    const api = render(<EODCount />);
    await countAndSubmit(api, 'v-1');
    await waitFor(() => expect(mockSubmittedVendorIds).toHaveBeenCalledTimes(2));
    fireEvent.press(api.getByTestId('eod-date-yesterday'));
    await waitFor(() => expect(mockSubmittedVendorIds).toHaveBeenCalledTimes(3));
    await api.findByTestId('eod-late-banner');
    await act(async () => {
      reconcile.resolve(new Set());
    });
    await settle(api);
    expect(api.queryByTestId('eod-next-vendor-sheet')).toBeNull();
  });

  it('an open prompt closes on a count-date change (R11)', async () => {
    mockSubmit.mockResolvedValue({ kind: 'queued', client_uuid: 'q-1' });
    mockNextResultStack = [
      vendorsFixture(['v-1', 'v-2']),
      itemsFixture('v-1'),
      NONE,
      vendorsFixture(['v-1', 'v-2']),
      itemsFixture('v-1'),
      NONE,
    ];
    const api = render(<EODCount />);
    await countAndSubmit(api, 'v-1');
    await api.findByTestId('eod-next-vendor-sheet');
    // The scrim covers the toggle on device; the handler path is what R11 pins.
    fireEvent.press(api.getByTestId('eod-date-yesterday'));
    await waitFor(() => expect(api.queryByTestId('eod-next-vendor-sheet')).toBeNull());
  });

  it('an open prompt closes on a store change (R11)', async () => {
    mockSubmit.mockResolvedValue({ kind: 'queued', client_uuid: 'q-1' });
    mockNextResultStack = [
      vendorsFixture(['v-1', 'v-2']),
      itemsFixture('v-1'),
      NONE,
      vendorsFixture(['v-1', 'v-2']), // store-2's schedule
      itemsFixture('v-1'),
      NONE,
    ];
    const api = render(<EODCount />);
    await countAndSubmit(api, 'v-1');
    await api.findByTestId('eod-next-vendor-sheet');
    act(() => {
      useStaffStore.setState({ activeStore: { id: 'store-2', name: 'Towson' } });
    });
    await waitFor(() => expect(api.queryByTestId('eod-next-vendor-sheet')).toBeNull());
  });

  it('an equal replacement store object (same id) is not a scope change', async () => {
    mockSubmit.mockResolvedValue({ kind: 'queued', client_uuid: 'q-1' });
    mockNextResultStack = [
      vendorsFixture(['v-1', 'v-2']),
      itemsFixture('v-1'),
      NONE,
      // The object swap re-runs the load effects (keyed on the object), which
      // re-read the schedule + this vendor's list; the prompt survives.
      vendorsFixture(['v-1', 'v-2']),
      itemsFixture('v-1'),
      NONE,
    ];
    const api = render(<EODCount />);
    await countAndSubmit(api, 'v-1');
    await api.findByTestId('eod-next-vendor-sheet');
    act(() => {
      useStaffStore.setState({ activeStore: { id: STORE, name: 'Frederick' } });
    });
    await act(async () => {
      await new Promise((r) => setTimeout(r, 0));
    });
    expect(api.getByTestId('eod-next-vendor-sheet')).toBeTruthy();
  });
});

describe('EODCount — spec 208 AC-15 locales', () => {
  const literals = {
    es: {
      title: 'Falta contar otro proveedor',
      body: 'US Foods todavía no se ha contado.',
      continue: 'Continuar',
      later: 'Contar después',
    },
    'zh-CN': {
      title: '还有供应商需要盘点',
      body: 'US Foods 尚未盘点。',
      continue: '继续',
      later: '稍后盘点',
    },
  } as const;

  it.each(['es', 'zh-CN'] as const)('%s: the prompt renders from that locale catalog', async (locale) => {
    useStaffStore.setState({ locale });
    mockSubmit.mockResolvedValue({ kind: 'success', submission_id: 'sub-1' });
    mockNextResultStack = [vendorsFixture(['v-1', 'v-2']), itemsFixture('v-1'), NONE, NONE];
    const api = render(<EODCount />);
    await countAndSubmit(api, 'v-1');
    await api.findByTestId('eod-next-vendor-sheet');
    const title = api.getByTestId('eod-next-vendor-title').props.children;
    const cont = api.getByTestId('eod-next-vendor-continue').props.accessibilityLabel;
    const later = api.getByTestId('eod-next-vendor-later').props.accessibilityLabel;
    // Through t(...) with the store locale set…
    expect(title).toBe(t('eod.nextVendor.title'));
    expect(bodyText(api)).toBe(t('eod.nextVendor.body', { vendor: 'US Foods' }));
    expect(cont).toBe(t('eod.nextVendor.continue'));
    expect(later).toBe(t('eod.nextVendor.later'));
    // …and spot-checked against the R8 literals.
    expect(title).toBe(literals[locale].title);
    expect(bodyText(api)).toBe(literals[locale].body);
    expect(cont).toBe(literals[locale].continue);
    expect(later).toBe(literals[locale].later);
  });
});

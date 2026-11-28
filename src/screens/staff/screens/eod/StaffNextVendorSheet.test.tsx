// src/screens/staff/screens/eod/StaffNextVendorSheet.test.tsx — Spec 208 §5 / §6.
//
// Presentational next-vendor prompt: title, body naming the vendor, the two
// buttons, and the outcome line that repeats the submit toast with the SAME
// catalog keys. The decision + wiring is exercised end-to-end in
// EODCount.nextVendor.spec208.test.tsx.

import { fireEvent, render, within } from '@testing-library/react-native';
import { StaffNextVendorSheet, type StaffNextVendorSheetProps } from './StaffNextVendorSheet';
import { t } from '../../i18n';

function setup(overrides: Partial<StaffNextVendorSheetProps> = {}) {
  const props: StaffNextVendorSheetProps = {
    visible: true,
    vendorName: 'US Foods',
    outcome: 'success',
    onContinue: jest.fn(),
    onLater: jest.fn(),
    ...overrides,
  };
  return { props, ...render(<StaffNextVendorSheet {...props} />) };
}

describe('StaffNextVendorSheet', () => {
  it('renders the title, the body naming the vendor, and both buttons', () => {
    const { getByTestId } = setup();
    expect(getByTestId('eod-next-vendor-sheet')).toBeTruthy();
    expect(getByTestId('eod-next-vendor-title').props.children).toBe(t('eod.nextVendor.title'));
    expect(getByTestId('eod-next-vendor-title').props.accessibilityRole).toBe('header');
    expect(getByTestId('eod-next-vendor-body').props.children).toBe(
      t('eod.nextVendor.body', { vendor: 'US Foods' }),
    );
    expect(getByTestId('eod-next-vendor-continue').props.accessibilityLabel).toBe(
      t('eod.nextVendor.continue'),
    );
    expect(getByTestId('eod-next-vendor-later').props.accessibilityLabel).toBe(
      t('eod.nextVendor.later'),
    );
  });

  it('renders nothing when not visible', () => {
    const { queryByTestId } = setup({ visible: false });
    expect(queryByTestId('eod-next-vendor-sheet')).toBeNull();
    expect(queryByTestId('staff-sheet-scrim')).toBeNull();
  });

  it('Continue calls onContinue; Count later and the scrim call onLater', () => {
    const { props, getByTestId } = setup();
    fireEvent.press(getByTestId('eod-next-vendor-continue'));
    expect(props.onContinue).toHaveBeenCalledTimes(1);
    expect(props.onLater).not.toHaveBeenCalled();
    fireEvent.press(getByTestId('eod-next-vendor-later'));
    fireEvent.press(getByTestId('staff-sheet-scrim'));
    expect(props.onLater).toHaveBeenCalledTimes(2);
    expect(props.onContinue).toHaveBeenCalledTimes(1);
  });

  describe('outcome line (same keys as the toast)', () => {
    const notice = (api: ReturnType<typeof setup>) => within(api.getByTestId('eod-next-vendor-notice'));

    it('success → eod.toast.submitted, no second line', () => {
      const api = setup({ outcome: 'success' });
      expect(notice(api).getByText(t('eod.toast.submitted'))).toBeTruthy();
      expect(notice(api).queryByText(t('eod.toast.skippedItems', { count: 2 }))).toBeNull();
    });

    it('success with skipped items → adds eod.toast.skippedItems', () => {
      const api = setup({ outcome: 'success', skippedCount: 2 });
      expect(notice(api).getByText(t('eod.toast.submitted'))).toBeTruthy();
      expect(notice(api).getByText(t('eod.toast.skippedItems', { count: 2 }))).toBeTruthy();
    });

    it('success-replay → eod.toast.alreadySubmitted', () => {
      const api = setup({ outcome: 'success-replay' });
      expect(notice(api).getByText(t('eod.toast.alreadySubmitted'))).toBeTruthy();
    });

    it('queued → eod.toast.queued', () => {
      const api = setup({ outcome: 'queued' });
      expect(notice(api).getByText(t('eod.toast.queued'))).toBeTruthy();
    });

    it('null outcome → no outcome line', () => {
      const api = setup({ outcome: null });
      expect(api.queryByTestId('eod-next-vendor-notice')).toBeNull();
      expect(api.getByTestId('eod-next-vendor-title')).toBeTruthy();
    });
  });
});

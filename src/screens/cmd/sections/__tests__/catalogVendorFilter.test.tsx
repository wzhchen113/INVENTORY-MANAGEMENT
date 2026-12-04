// Catalog vendor filter — pure helpers behind the vendor chips in
// InventoryCatalogMode.
import { NO_VENDOR, groupVendorIds, matchesVendorFilter } from '../catalogVendorFilter';

describe('groupVendorIds', () => {
  it('unions vendorIds, link rows and the primary pointer across every store row', () => {
    const ids = groupVendorIds([
      { vendorId: 'bj', vendorIds: ['bj', 'sams'], vendors: [] },
      { vendorId: '', vendorIds: undefined, vendors: [{ vendorId: 'sysco' } as any] },
      { vendorId: 'restaurant-depot' } as any,
    ]);
    expect(Array.from(ids).sort()).toEqual(['bj', 'restaurant-depot', 'sams', 'sysco']);
  });
  it('is empty when no row has a vendor', () => {
    expect(groupVendorIds([{ vendorId: '', vendorIds: [], vendors: [] }]).size).toBe(0);
  });
});

describe('matchesVendorFilter', () => {
  const both = new Set(['bj', 'sams']);
  const none = new Set<string>();
  it('no filter matches everything', () => {
    expect(matchesVendorFilter(both, null)).toBe(true);
    expect(matchesVendorFilter(none, null)).toBe(true);
  });
  it('an item bought from two vendors shows under both', () => {
    expect(matchesVendorFilter(both, 'bj')).toBe(true);
    expect(matchesVendorFilter(both, 'sams')).toBe(true);
    expect(matchesVendorFilter(both, 'sysco')).toBe(false);
  });
  it('"no vendor" matches only items with no vendor anywhere', () => {
    expect(matchesVendorFilter(none, NO_VENDOR)).toBe(true);
    expect(matchesVendorFilter(both, NO_VENDOR)).toBe(false);
  });
});

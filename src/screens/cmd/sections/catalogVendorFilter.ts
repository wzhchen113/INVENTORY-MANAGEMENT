import type { InventoryItem } from '../../../types';

// Catalog vendor filter. A catalog ingredient (one group of per-store rows)
// belongs to a vendor when that vendor is linked to it at ANY store — the
// full item_vendors link set (spec 102), not only the primary pointer. So an
// item bought from two vendors shows under both.

/** Sentinel filter value for "items with no vendor linked anywhere". */
export const NO_VENDOR = '__none__';

type VendorRow = Pick<InventoryItem, 'vendorId' | 'vendorIds' | 'vendors'>;

/** Every vendor id linked to any of the rows. Empty set = no vendor. */
export function groupVendorIds(rows: VendorRow[]): Set<string> {
  const ids = new Set<string>();
  for (const r of rows) {
    // `vendorIds` / `vendors` may be absent on in-memory rows created before a
    // fetch (treat as []); the scalar primary pointer covers those.
    for (const id of r.vendorIds ?? []) if (id) ids.add(id);
    for (const v of r.vendors ?? []) if (v.vendorId) ids.add(v.vendorId);
    if (r.vendorId) ids.add(r.vendorId);
  }
  return ids;
}

/** Does a group with these vendor ids pass the filter? null = no filter. */
export function matchesVendorFilter(vendorIds: Set<string>, filter: string | null): boolean {
  if (!filter) return true;
  if (filter === NO_VENDOR) return vendorIds.size === 0;
  return vendorIds.has(filter);
}

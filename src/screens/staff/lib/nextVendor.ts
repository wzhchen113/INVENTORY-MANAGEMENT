// src/screens/staff/lib/nextVendor.ts — Spec 208 §4.
//
// After a vendor's EOD count is written, the screen offers the NEXT vendor
// that still needs counting. "Needs counting" is exactly a red chip: the
// vendor is not in the screen's `submittedVendorIds` set (R3). "Next" is the
// first such vendor AFTER the just-submitted one in chip order, wrapping to
// the start (R4). The just-submitted vendor is never the target, even before
// its optimistic add is visible in the set.
//
// Pure + total: no React, no store, no supabase. The search itself reuses the
// keypad's `advanceUncounted` (forward from `fromIndex + 1`, wrap, visit
// `fromIndex` last), the same helper the item sheet's NEXT ITEM uses.

import { advanceUncounted } from './eodKeypad';

/**
 * Returns the caller's own vendor object for the next uncounted vendor after
 * `justSubmittedId` (wrapping), or `null` when:
 *   - fewer than two vendors are scheduled (R2);
 *   - `justSubmittedId` is not on the list (no anchor for "after");
 *   - every other vendor is already in `submittedIds` (R2).
 */
export function nextUncountedVendor<V extends { id: string }>(
  vendors: readonly V[],
  submittedIds: ReadonlySet<string>,
  justSubmittedId: string,
): V | null {
  if (vendors.length < 2) return null;
  const idx = vendors.findIndex((v) => v.id === justSubmittedId);
  if (idx < 0) return null;
  return (
    advanceUncounted(vendors, idx, (v) => v.id === justSubmittedId || submittedIds.has(v.id))
      ?.item ?? null
  );
}

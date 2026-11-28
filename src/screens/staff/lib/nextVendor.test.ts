// src/screens/staff/lib/nextVendor.test.ts — Spec 208 §4 (R2, R3, R4).

import { nextUncountedVendor } from './nextVendor';

type V = { id: string; name: string };
const v1: V = { id: 'v-1', name: 'Sysco' };
const v2: V = { id: 'v-2', name: 'US Foods' };
const v3: V = { id: 'v-3', name: 'Restaurant Depot' };
const three = [v1, v2, v3];

describe('nextUncountedVendor', () => {
  // AC-11 rows.
  it('{} submitted, v-1 just submitted → v-2', () => {
    expect(nextUncountedVendor(three, new Set(), 'v-1')).toBe(v2);
  });

  it('{v-1} submitted, v-2 just submitted → v-3', () => {
    expect(nextUncountedVendor(three, new Set(['v-1']), 'v-2')).toBe(v3);
  });

  it('{v-2} submitted, v-3 just submitted → v-1 (wrap)', () => {
    expect(nextUncountedVendor(three, new Set(['v-2']), 'v-3')).toBe(v1);
  });

  it('{v-1, v-3} submitted, v-2 just submitted → null', () => {
    expect(nextUncountedVendor(three, new Set(['v-1', 'v-3']), 'v-2')).toBeNull();
  });

  it('skips a green vendor between the submitted one and the target', () => {
    expect(nextUncountedVendor(three, new Set(['v-2']), 'v-1')).toBe(v3);
  });

  it('never returns the just-submitted vendor, even when it is not yet in the set', () => {
    // Every other vendor green; the submitted one is still "red" in the set.
    expect(nextUncountedVendor(three, new Set(['v-2', 'v-3']), 'v-1')).toBeNull();
    expect(nextUncountedVendor([v1, v2], new Set(['v-2']), 'v-1')).toBeNull();
  });

  it('two vendors, the other red → the other', () => {
    expect(nextUncountedVendor([v1, v2], new Set(['v-1']), 'v-1')).toBe(v2);
    expect(nextUncountedVendor([v1, v2], new Set(), 'v-2')).toBe(v1);
  });

  it('one vendor → null', () => {
    expect(nextUncountedVendor([v1], new Set(), 'v-1')).toBeNull();
  });

  it('zero vendors → null', () => {
    expect(nextUncountedVendor([], new Set(), 'v-1')).toBeNull();
  });

  it('all others green → null', () => {
    expect(nextUncountedVendor(three, new Set(['v-1', 'v-2', 'v-3']), 'v-1')).toBeNull();
  });

  it('submitted id not on the chip list → null (no anchor)', () => {
    expect(nextUncountedVendor(three, new Set(), 'v-gone')).toBeNull();
  });

  it("returns the caller's own vendor object (identity), not a copy", () => {
    const got = nextUncountedVendor(three, new Set(), 'v-2');
    expect(got).toBe(v3);
    expect(got).toBe(three[2]);
  });
});

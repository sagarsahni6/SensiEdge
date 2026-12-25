import { describe, expect, it } from 'vitest';
import { DEFAULT_FREEZE_QTY_MAP, sliceOrderByFreezeQty } from '../engine/order-slice';

describe('2026 NSE/BSE Freeze-Qty Order Slicing', () => {
  it('keeps small orders as a single slice', () => {
    const res = sliceOrderByFreezeQty('NIFTY', 10, 65, DEFAULT_FREEZE_QTY_MAP);
    expect(res.requiresSplit).toBe(false);
    expect(res.slices).toEqual([{ lots: 10, qty: 650 }]);
  });

  it('splits large NIFTY orders into 27-lot (1755 qty) slices', () => {
    const res = sliceOrderByFreezeQty('NIFTY', 60, 65, DEFAULT_FREEZE_QTY_MAP);
    expect(res.requiresSplit).toBe(true);
    expect(res.maxLotsPerSlice).toBe(27);
    expect(res.slices).toEqual([
      { lots: 27, qty: 1755 },
      { lots: 27, qty: 1755 },
      { lots: 6, qty: 390 },
    ]);
    expect(res.label).toBe('2×27L + 6L');
  });

  it('handles BANKNIFTY (600 freeze / 30 lot = 20L) and SENSEX (1000 / 20 = 50L)', () => {
    const bn = sliceOrderByFreezeQty('BANKNIFTY', 45, 30);
    expect(bn.slices).toEqual([
      { lots: 20, qty: 600 },
      { lots: 20, qty: 600 },
      { lots: 5, qty: 150 },
    ]);
    const sx = sliceOrderByFreezeQty('SENSEX', 50, 20);
    expect(sx.requiresSplit).toBe(false);
    const sx2 = sliceOrderByFreezeQty('SENSEX', 55, 20);
    expect(sx2.slices).toEqual([
      { lots: 50, qty: 1000 },
      { lots: 5, qty: 100 },
    ]);
  });
});

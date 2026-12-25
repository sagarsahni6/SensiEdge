import { describe, expect, it } from 'vitest';
import { calculateStrategyCharges, DEFAULT_CHARGES_CONFIG } from '../engine/charges';
import type { StrategyLeg } from '../types/strategy';

describe('2026 NSE Options Charges', () => {
  it('matches hand-calculated single-lot entry & round-trip charges', () => {
    const legs: StrategyLeg[] = [
      {
        id: '1',
        underlying: 'NIFTY',
        expiry: '2026-12-29',
        strike: 25300,
        optionType: 'CE',
        action: 'BUY',
        lots: 1,
        lotSize: 100,
        entryPrice: 100, // ₹10,000 buy entry
        currentLtp: 100,
        iv: 0.12,
        forwardPrice: 25300,
      },
      {
        id: '2',
        underlying: 'NIFTY',
        expiry: '2026-12-29',
        strike: 25500,
        optionType: 'CE',
        action: 'SELL',
        lots: 1,
        lotSize: 100,
        entryPrice: 50, // ₹5,000 sell entry
        currentLtp: 50,
        iv: 0.12,
        forwardPrice: 25300,
      },
    ];

    const res = calculateStrategyCharges(legs, { ...DEFAULT_CHARGES_CONFIG, includeRoundTrip: false });
    // Entry: 2 orders * ₹20 = 40
    // Buy turnover = 10000, Sell turnover = 5000, Total = 15000
    // STT = 5000 * 0.0015 = 7.50
    // Exchange = 15000 * 0.0003553 = 5.3295
    // SEBI = 15000 / 1e7 * 10 = 0.015
    // Stamp = 10000 * 0.00003 = 0.30
    // GST = (40 + 5.3295 + 0.015) * 0.18 = 8.16201
    expect(res.brokerage).toBeCloseTo(40, 4);
    expect(res.stt).toBeCloseTo(7.5, 4);
    expect(res.exchangeTxn).toBeCloseTo(5.3295, 4);
    expect(res.sebi).toBeCloseTo(0.015, 4);
    expect(res.stampDuty).toBeCloseTo(0.3, 4);
    expect(res.gst).toBeCloseTo(8.16201, 4);
    expect(res.entryOnlyTotal).toBeCloseTo(61.30651, 3);

    const rt = calculateStrategyCharges(legs, DEFAULT_CHARGES_CONFIG);
    // Round trip reverses buy/sell on exit so STT also hits ₹10,000 exit sell = +15.00
    expect(rt.brokerage).toBeCloseTo(80, 4);
    expect(rt.stt).toBeCloseTo(22.5, 4);
    expect(rt.total).toBeGreaterThan(rt.entryOnlyTotal * 2);
  });
});

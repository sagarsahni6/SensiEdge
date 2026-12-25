import { describe, expect, it } from 'vitest';
import { priceBlack76, solveImpliedVolatility } from '../engine/black76';
import { DEFAULT_CHARGES_CONFIG } from '../engine/charges';
import { getExpiryTimestampMs } from '../engine/dte';
import { DEFAULT_MARGIN_CONFIG, estimateStrategyMargin } from '../engine/margin';
import { sliceOrderByFreezeQty } from '../engine/order-slice';
import { analyzeStrategy, DEFAULT_PRICING_CONFIG } from '../engine/payoff';
import { computePositionSizing, DEFAULT_SIZING_CONFIG } from '../engine/position-sizer';
import { exportGenericStrategyCsv } from '../exports/csv-export';
import { parseStrategyJson } from '../exports/json-export';
import type { StrategyLeg } from '../types/strategy';

const zeroCharges = {
  ...DEFAULT_CHARGES_CONFIG,
  brokeragePerOrder: 0,
  sttSellPct: 0,
  exchangeTxnPct: 0,
  sebiPerCrore: 0,
  stampDutyBuyPct: 0,
  gstPct: 0,
};

function mkLeg(
  strike: number,
  type: 'CE' | 'PE',
  action: 'BUY' | 'SELL',
  price: number,
  expiry = '2026-12-29',
  lots = 1,
  lotSize = 75,
  forwardPrice = 25080,
): StrategyLeg {
  return {
    id: `${expiry}-${strike}-${type}-${action}`,
    underlying: 'NIFTY',
    expiry,
    strike,
    optionType: type,
    action,
    lots,
    lotSize,
    entryPrice: price,
    currentLtp: price,
    iv: 0.12,
    forwardPrice,
  };
}

describe('Audit fixes 2026-12-25 (regressions)', () => {
  const nowMs = Date.UTC(2026, 11, 24, 10, 0, 0);

  it('C1: naked short put max loss is structural (spot -> 0), not grid-bounded', () => {
    const legs = [mkLeg(24000, 'PE', 'SELL', 100)];
    const a = analyzeStrategy(legs, 25000, 25080, true, DEFAULT_PRICING_CONFIG, zeroCharges, DEFAULT_MARGIN_CONFIG, { nowMs });
    // True max loss at spot 0: (24000 - 100) * 75 = 17,92,500
    expect(a.maxLoss).toBeCloseTo(1_792_500, -2);
  });

  it('C1: reverse calendar is unlimited loss (naked short after near expiry)', () => {
    const legs = [
      mkLeg(25000, 'CE', 'BUY', 150, '2026-12-29'),
      mkLeg(25000, 'CE', 'SELL', 220, '2027-01-05'),
    ];
    const a = analyzeStrategy(legs, 25000, 25080, true, DEFAULT_PRICING_CONFIG, zeroCharges, DEFAULT_MARGIN_CONFIG, { nowMs });
    expect(a.isUnlimitedLoss).toBe(true);
    expect(a.maxLoss).toBeNull();
  });

  it('C2: model-priced long option EV is ~0 (basis not double-counted, EV discounted)', () => {
    const tYears = 5 / 365;
    const model = priceBlack76(25080, 25000, tYears, 0.12, 0.07, 'CE').price;
    const legs = [mkLeg(25000, 'CE', 'BUY', model, '2026-12-29')];
    const a = analyzeStrategy(legs, 25000, 25080, true, DEFAULT_PRICING_CONFIG, zeroCharges, DEFAULT_MARGIN_CONFIG, {
      nowMs: Date.UTC(2026, 11, 24, 10, 0, 0),
    });
    // Was +Rs3,686 on ~Rs14,912 premium before the fix.
    expect(Math.abs(a.expectedValue)).toBeLessThan(400);
  });

  it('C2: expiry breakeven settles on spot, not scaled forward', () => {
    const legs = [mkLeg(24000, 'PE', 'SELL', 100)];
    const a = analyzeStrategy(legs, 25000, 25080, true, DEFAULT_PRICING_CONFIG, zeroCharges, DEFAULT_MARGIN_CONFIG, { nowMs });
    expect(a.breakevens[0]).toBeCloseTo(23900, 0);
  });

  it('H1: IV solver returns null deep ITM instead of fabricated 0.20', () => {
    const mkt = priceBlack76(25000, 20000, 7 / 365, 0.12, 0.07, 'CE').price;
    expect(solveImpliedVolatility(mkt, 25000, 20000, 7 / 365, 0.07, 'CE')).toBeNull();
  });

  it('H12: invalid expiry throws instead of silently meaning now', () => {
    expect(() => getExpiryTimestampMs('31-12-2026')).toThrow(RangeError);
    expect(getExpiryTimestampMs('2026-12-31')).toBe(Date.UTC(2026, 11, 31, 10, 0, 0));
  });

  it('H9: freeze slicing rejects 0 lots and flags lot > freeze limit', () => {
    expect(sliceOrderByFreezeQty('NIFTY', 0, 65).slices).toEqual([]);
    expect(sliceOrderByFreezeQty('NIFTY', 0, 65).totalLots).toBe(0);
    const over = sliceOrderByFreezeQty('NIFTY', 1, 2000);
    expect(over.exceedsFreezeLimit).toBe(true);
    expect(over.slices).toEqual([]);
    expect(sliceOrderByFreezeQty('RELIANCE', 100, 250).label).toContain('freeze limit unknown');
  });

  it('H6: sizer recommends 0 lots when 1 lot breaches caps', () => {
    const legs = [mkLeg(24000, 'PE', 'SELL', 100)];
    const a = analyzeStrategy(legs, 25000, 25080, true, DEFAULT_PRICING_CONFIG, zeroCharges, DEFAULT_MARGIN_CONFIG, { nowMs });
    const res = computePositionSizing(legs, a, DEFAULT_SIZING_CONFIG);
    expect(res.exceedsOneLotRisk).toBe(true);
    expect(res.recommendedLots).toBe(0);
    expect(res.kellyPct).toBeNull();
    expect(res.riskOfRuinPct).toBeNull();
  });

  it('H5: margin distinguishes calendar / diagonal / reverse calendar; condor near width', () => {
    const cal = estimateStrategyMargin(
      [mkLeg(25000, 'CE', 'SELL', 100, '2026-12-29'), mkLeg(25000, 'CE', 'BUY', 180, '2027-01-05')],
      true, 25080, DEFAULT_MARGIN_CONFIG,
    );
    const diag = estimateStrategyMargin(
      [mkLeg(25000, 'CE', 'SELL', 100, '2026-12-29'), mkLeg(27000, 'CE', 'BUY', 20, '2027-01-05')],
      true, 25080, DEFAULT_MARGIN_CONFIG,
    );
    const rev = estimateStrategyMargin(
      [mkLeg(25000, 'CE', 'BUY', 100, '2026-12-29'), mkLeg(25000, 'CE', 'SELL', 180, '2027-01-05')],
      true, 25080, DEFAULT_MARGIN_CONFIG,
    );
    expect(diag.estimated).toBeGreaterThan(cal.estimated);
    expect(rev.estimated).toBeGreaterThanOrEqual(diag.estimated);
    expect(rev.estimated).toBeGreaterThan(cal.estimated * 2);

    const condor = estimateStrategyMargin(
      [
        mkLeg(24000, 'PE', 'BUY', 15), mkLeg(24500, 'PE', 'SELL', 45),
        mkLeg(25500, 'CE', 'SELL', 45), mkLeg(26000, 'CE', 'BUY', 15),
      ],
      true, 25080, DEFAULT_MARGIN_CONFIG,
    );
    // Width 500 x 75 = 37,500 max loss; estimate must be in that neighbourhood, not 2.3x.
    expect(condor.estimated).toBeLessThan(60_000);
  });

  it('H6-import: JSON import validates lots/prices and strips unknown fields', () => {
    const good = JSON.stringify({
      schema: 'sensiedge-v1', underlying: 'NIFTY', name: 'X', family: 'custom',
      legs: [{ ...mkLeg(25000, 'CE', 'BUY', 100), evil: 'x' }],
    });
    const parsed = parseStrategyJson(good);
    expect(parsed.legs[0].lots).toBe(1);
    expect((parsed.legs[0] as unknown as Record<string, unknown>).evil).toBeUndefined();

    const badLots = JSON.stringify({
      schema: 'sensiedge-v1', legs: [{ ...mkLeg(25000, 'CE', 'BUY', 100), lots: 100 }],
    });
    expect(() => parseStrategyJson(badLots)).toThrow(/lots/);
    const badPrice = JSON.stringify({
      schema: 'sensiedge-v1', legs: [{ ...mkLeg(25000, 'CE', 'BUY', -5) }],
    });
    expect(() => parseStrategyJson(badPrice)).toThrow(/entryPrice/);
  });

  it('CSV export neutralises formula injection', () => {
    const legs = [mkLeg(25000, 'CE', 'BUY', 100)];
    const a = analyzeStrategy(legs, 25000, 25080, true, DEFAULT_PRICING_CONFIG, zeroCharges, DEFAULT_MARGIN_CONFIG, { nowMs });
    const csv = exportGenericStrategyCsv('=cmd|calc', legs, a);
    expect(csv).toContain("'=cmd|calc");
  });
});

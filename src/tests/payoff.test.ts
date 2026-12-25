import { describe, expect, it } from 'vitest';
import { analyzeStrategy, DEFAULT_PRICING_CONFIG } from '../engine/payoff';
import { DEFAULT_CHARGES_CONFIG } from '../engine/charges';
import { DEFAULT_MARGIN_CONFIG } from '../engine/margin';
import type { StrategyLeg } from '../types/strategy';

const zeroCharges = { ...DEFAULT_CHARGES_CONFIG, brokeragePerOrder: 0, sttSellPct: 0, exchangeTxnPct: 0, sebiPerCrore: 0, stampDutyBuyPct: 0, gstPct: 0 };

function mkLeg(strike: number, type: 'CE' | 'PE', action: 'BUY' | 'SELL', price: number, expiry = '2026-12-29', lots = 1): StrategyLeg {
  return {
    id: `${expiry}-${strike}-${type}-${action}`,
    underlying: 'NIFTY',
    expiry,
    strike,
    optionType: type,
    action,
    lots,
    lotSize: 50,
    entryPrice: price,
    currentLtp: price,
    iv: 0.14,
    forwardPrice: 25300,
  };
}

describe('Payoff, breakevens, POP & unlimited risk detection', () => {
  const nowMs = Date.UTC(2026, 11, 24, 10, 0, 0);

  it('computes exact Bull Call Spread metrics', () => {
    const legs = [mkLeg(25200, 'CE', 'BUY', 180), mkLeg(25400, 'CE', 'SELL', 80)];
    const a = analyzeStrategy(legs, 25300, 25300, true, DEFAULT_PRICING_CONFIG, zeroCharges, DEFAULT_MARGIN_CONFIG, { nowMs });
    // Debit = 100 * 50 = 5000, Max Profit = (200 - 100) * 50 = 5000, Breakeven = 25300
    expect(a.isUnlimitedLoss).toBe(false);
    expect(a.isUnlimitedProfit).toBe(false);
    expect(a.maxLoss).toBeCloseTo(5000, -1);
    expect(a.maxProfit).toBeCloseTo(5000, -1);
    expect(a.breakevens.length).toBe(1);
    expect(a.breakevens[0]).toBeCloseTo(25300, 0);
    expect(a.popPct).toBeGreaterThan(20);
    expect(a.popPct).toBeLessThan(80);
  });

  it('computes exact Iron Condor metrics and dual breakevens', () => {
    const legs = [
      mkLeg(24800, 'PE', 'BUY', 15),
      mkLeg(25000, 'PE', 'SELL', 45),
      mkLeg(25600, 'CE', 'SELL', 45),
      mkLeg(25800, 'CE', 'BUY', 15),
    ];
    const a = analyzeStrategy(legs, 25300, 25300, true, DEFAULT_PRICING_CONFIG, zeroCharges, DEFAULT_MARGIN_CONFIG, { nowMs });
    // Net credit = 60 * 50 = 3000; wing width = 200; Max Loss = 140 * 50 = 7000
    expect(a.netPremium).toBeCloseTo(3000, 1);
    expect(a.maxProfit).toBeCloseTo(3000, -1);
    expect(a.maxLoss).toBeCloseTo(7000, -1);
    expect(a.breakevens.length).toBe(2);
    expect(a.breakevens[0]).toBeCloseTo(24940, 0);
    expect(a.breakevens[1]).toBeCloseTo(25660, 0);
    // Margin should recognize one-side dominant spread offset
    expect(a.margin.estimated).toBeLessThan(60000);
  });

  it('flags unlimited upside loss on 1:2 Call Ratio Spread', () => {
    const legs = [mkLeg(25300, 'CE', 'BUY', 120, '2026-12-29', 1), mkLeg(25500, 'CE', 'SELL', 50, '2026-12-29', 2)];
    const a = analyzeStrategy(legs, 25300, 25300, true, DEFAULT_PRICING_CONFIG, zeroCharges, DEFAULT_MARGIN_CONFIG, { nowMs });
    expect(a.isUnlimitedLoss).toBe(true);
    expect(a.maxLoss).toBeNull();
  });

  it('evaluates multi-expiry Call Calendar using Black-76 remaining value', () => {
    const legs = [
      mkLeg(25300, 'CE', 'SELL', 110, '2026-12-29'),
      mkLeg(25300, 'CE', 'BUY', 195, '2027-01-05'),
    ];
    const a = analyzeStrategy(legs, 25300, 25300, true, DEFAULT_PRICING_CONFIG, zeroCharges, DEFAULT_MARGIN_CONFIG, { nowMs });
    expect(a.isMultiExpiry).toBe(true);
    expect(a.evalExpiry).toBe('2026-12-29');
    expect(a.maxProfit).not.toBeNull();
    expect(a.maxProfit!).toBeGreaterThan(0);
    expect(a.popPct).toBeGreaterThan(5);
  });
});

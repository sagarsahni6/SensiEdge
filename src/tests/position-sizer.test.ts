import { describe, expect, it } from 'vitest';
import { computePositionSizing, DEFAULT_SIZING_CONFIG } from '../engine/position-sizer';
import type { StrategyAnalytics, StrategyLeg } from '../types/strategy';

function mockLeg(lots = 1): StrategyLeg {
  return {
    id: 'l1',
    underlying: 'NIFTY',
    expiry: '2026-12-29',
    strike: 25300,
    optionType: 'CE',
    action: 'BUY',
    lots,
    lotSize: 65,
    entryPrice: 100,
    currentLtp: 100,
    iv: 0.12,
    forwardPrice: 25300,
  };
}

function mockAnalytics(maxLoss: number | null, margin: number, popPct = 65, rr = 1.5): StrategyAnalytics {
  return {
    netPremium: -5000,
    netPremiumPerUnit: -75,
    maxProfit: 7500,
    maxLoss,
    isUnlimitedProfit: false,
    isUnlimitedLoss: maxLoss === null,
    breakevens: [25400],
    popPct,
    popLognormalPct: popPct,
    popModel: 'PDF',
    expectedMove1Sd: 250,
    expectedMove2Sd: 500,
    expectedValue: 1200,
    riskReward: rr,
    romPct: 20,
    netGreeks: { delta: 10, gamma: 0.01, theta: -50, vega: 100, iv: 0.12 },
    thetaGammaRatio: null,
    charges: { brokerage: 40, stt: 10, exchangeTxn: 5, sebi: 0.1, stampDuty: 0.3, gst: 8, total: 63.4, entryOnlyTotal: 30, roundTripTotal: 63.4 },
    margin: { estimated: margin, source: 'EST', spanApprox: margin, exposureApprox: 0, hedgeBenefit: 0, peakRisk: margin },
    curve: [],
    greekCurves: [],
    evalExpiry: '2026-12-29',
    isMultiExpiry: false,
    daysToEvalExpiry: 4,
    spotRef: 25300,
    forwardRef: 25300,
  };
}

describe('Position Sizer & Risk-of-Ruin', () => {
  it('enforces ₹5L / 1% risk budget, 35% margin cap, and keeps strategy locked to 1 lot', () => {
    // Risk budget = ₹5,000, per-lot risk = ₹2,500 => still locked to 1 lot only
    const res = computePositionSizing([mockLeg(1)], mockAnalytics(2500, 40000), DEFAULT_SIZING_CONFIG);
    expect(res.riskBudgetInr).toBe(5000);
    expect(res.marginBudgetInr).toBe(175000);
    expect(res.recommendedLots).toBe(1);
    expect(res.exceedsOneLotRisk).toBe(false);
    // Kelly / risk-of-ruin were fabricated from RN POP: now honestly null.
    expect(res.kellyPct).toBeNull();
    expect(res.riskOfRuinPct).toBeNull();
  });

  it('warns when 1 lot exceeds max risk % cap', () => {
    const res = computePositionSizing([mockLeg(1)], mockAnalytics(12000, 35000), DEFAULT_SIZING_CONFIG);
    expect(res.exceedsOneLotRisk).toBe(true);
    expect(res.warnings.length).toBeGreaterThan(0);
  });
});

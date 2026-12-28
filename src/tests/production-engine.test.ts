import { describe, expect, it } from 'vitest';
import { readFileSync, readdirSync } from 'node:fs';
import { join } from 'node:path';
import { priceBlack76, normCdf } from '../engine/black76';
import { DEFAULT_CHARGES_CONFIG } from '../engine/charges';
import { DEFAULT_MARGIN_CONFIG, estimateStrategyMargin } from '../engine/margin';
import { analyzeStrategy, DEFAULT_PRICING_CONFIG } from '../engine/payoff';
import { generateRankedStrategies, DEFAULT_GENERATOR_FILTERS } from '../engine/generator';
import {
  normalizeScoreWeights,
  rankOpportunities,
  scoreOpportunityFactors,
  selectWinnerCategories,
} from '../engine/balanced-ranking';
import { classifyMarketRegimeFromSignals } from '../engine/market-intelligence';
import { parseHistoricalChainCsv, backtestHistoricalChains } from '../engine/calibration';
import { DEFAULT_SCORE_WEIGHTS, type RankedStrategy, type StrategyLeg } from '../types/strategy';
import type { ExpiryChainData, OptionContract, UnderlyingMarketState } from '../types/market';

const NOW = Date.UTC(2026, 11, 24, 10, 0, 0);
const EXP = '2026-12-29';
const zeroCharges = {
  ...DEFAULT_CHARGES_CONFIG,
  brokeragePerOrder: 0, sttSellPct: 0, exchangeTxnPct: 0,
  sebiPerCrore: 0, stampDutyBuyPct: 0, gstPct: 0,
};

function leg(partial: Partial<StrategyLeg>): StrategyLeg {
  return {
    id: 'l', underlying: 'NIFTY', expiry: EXP, strike: 25300, optionType: 'CE',
    action: 'BUY', lots: 1, lotSize: 65, entryPrice: 100, currentLtp: 100,
    iv: 0.12, ivSource: 'MARKET', forwardPrice: 25300,
    bid: 99, ask: 101, spreadPct: 2, priceSource: 'EXECUTABLE',
    quoteUpdatedAt: NOW, oi: 2_000_000, volume: 500_000,
    ...partial,
  };
}

function mkChain(expiry: string, T: number, fwd: number, iv: number): ExpiryChainData {
  const calls: Record<number, OptionContract> = {};
  const puts: Record<number, OptionContract> = {};
  for (let k = fwd - 800; k <= fwd + 800; k += 100) {
    const c = priceBlack76(fwd, k, T, iv, 0.07, 'CE');
    const p = priceBlack76(fwd, k, T, iv, 0.07, 'PE');
    const mk = (type: 'CE' | 'PE', price: number, greeks: typeof c): OptionContract => ({
      underlying: 'NIFTY', expiry, strike: k, optionType: type, lotSize: 65,
      ltp: Math.max(0.5, price), bid: Math.max(0.05, price - 1), ask: price + 1,
      quoteUpdatedAt: NOW, oi: 2_000_000, oiChange: 100_000, volume: 500_000,
      iv, greeks, isLiquid: true, liquidityWarnings: [], source: 'API', updatedAt: NOW,
    });
    calls[k] = mk('CE', c.price, c);
    puts[k] = mk('PE', p.price, p);
  }
  return { expiry, atmStrike: fwd, atmIv: iv, futurePrice: fwd, calls, puts, source: 'API', updatedAt: NOW };
}

function mkMarket(updatedAt = NOW): UnderlyingMarketState {
  const chain = mkChain(EXP, 5 / 365, 25300, 0.12);
  chain.updatedAt = updatedAt;
  return {
    underlying: 'NIFTY', isIndex: true,
    spotPrice: { value: 25300, source: 'API', updatedAt },
    spotChangePct: { value: 0.4, source: 'API', updatedAt },
    lotSize: 65, selectedExpiry: EXP, availableExpiries: [EXP, '2027-01-05'],
    chains: { [EXP]: chain, '2027-01-05': mkChain('2027-01-05', 12 / 365, 25320, 0.13) },
    metrics: { ivp: { value: 40, source: 'API', updatedAt }, pcr: { value: 1.0, source: 'API', updatedAt } },
    oiProfile: [], sources: [], tickCount: 1, lastUpdatedAt: updatedAt,
  };
}

function fakeCandidate(partial: {
  id: string;
  popPct?: number;
  riskReward?: number | null;
  expectedValue?: number;
  roiPct?: number | null;
  liquidityScore?: number | null;
  regimeFitScore?: number | null;
  stale?: boolean;
  unlimitedLoss?: boolean;
}): RankedStrategy {
  const analytics = analyzeStrategy(
    [leg({})], 25300, 25300, true, DEFAULT_PRICING_CONFIG, zeroCharges, DEFAULT_MARGIN_CONFIG, { nowMs: NOW },
  );
  return {
    id: partial.id,
    name: partial.id,
    family: 'long_call',
    category: 'BULLISH',
    legs: [leg({ id: partial.id, strike: 24000 + [...partial.id].reduce((a, ch) => a + ch.charCodeAt(0), 0) })],
    analytics: {
      ...analytics,
      popPct: partial.popPct ?? 50,
      riskReward: partial.riskReward === undefined ? 1 : partial.riskReward,
      rewardRiskLabel: partial.riskReward === null ? 'undefined' : 'finite',
      expectedValue: partial.expectedValue ?? 0,
      expectedRoiPct: (partial.expectedValue ?? 0) / 100,
      roiPct: partial.roiPct === undefined ? 20 : partial.roiPct,
      liquidityScore: partial.liquidityScore === undefined ? 80 : partial.liquidityScore,
      isUnlimitedLoss: partial.unlimitedLoss ?? false,
      maxLoss: partial.unlimitedLoss ? null : analytics.maxLoss,
    },
    score: {
      total: 0, pop: null, rewardRisk: null, expectedValue: null, roi: null,
      regimeFit: null, liquidity: null, historicalAccuracy: null, notes: [],
    },
    generatedAt: NOW,
    rationale: '',
    underlying: 'NIFTY',
    expiry: EXP,
    stale: partial.stale ?? false,
    labels: partial.unlimitedLoss ? ['Undefined (unlimited) max loss'] : [],
    regimeFitScore: partial.regimeFitScore === undefined ? 60 : partial.regimeFitScore,
    historicalAccuracyScore: null,
  };
}

describe('balanced ranking contracts', () => {
  it('default weights are 25/20/20/10/10/10/5 and normalize to 100', () => {
    expect(DEFAULT_SCORE_WEIGHTS).toEqual({
      pop: 25, rewardRisk: 20, expectedValue: 20, roi: 10,
      regimeFit: 10, liquidity: 10, historicalAccuracy: 5,
    });
    const n = normalizeScoreWeights({ pop: 50, rewardRisk: 50 });
    expect(n.pop + n.rewardRisk).toBeCloseTo(100, 5);
    expect(normalizeScoreWeights({ pop: -5 })).toEqual(DEFAULT_SCORE_WEIGHTS);
  });

  it('missing factors are excluded, renormalized and labelled', () => {
    const c = fakeCandidate({ id: 'a', riskReward: null, roiPct: null, liquidityScore: null, regimeFitScore: null });
    const score = scoreOpportunityFactors(c, DEFAULT_SCORE_WEIGHTS);
    expect(score.rewardRisk).toBeNull();
    expect(score.unavailableFactors).toContain('historicalAccuracy');
    const used = Object.values(score.weightsUsed ?? {}).reduce((a, b) => a + b, 0);
    expect(used).toBeCloseTo(100, 0);
    expect(score.notes.join(' ')).toMatch(/renormalized/);
  });

  it('winner categories are independent from the full set; stale excluded', () => {
    const candidates = rankOpportunities([
      fakeCandidate({ id: 'pop-king', popPct: 95, riskReward: 0.2, expectedValue: -500, roiPct: 5, liquidityScore: 40, regimeFitScore: 40 }),
      fakeCandidate({ id: 'rr-king', popPct: 40, riskReward: 5, expectedValue: 100, roiPct: 90, liquidityScore: 50, regimeFitScore: 50 }),
      fakeCandidate({ id: 'ev-king', popPct: 55, riskReward: 1, expectedValue: 5000, roiPct: 30, liquidityScore: 60, regimeFitScore: 55 }),
      fakeCandidate({ id: 'liq-king', popPct: 50, riskReward: 1, expectedValue: 0, roiPct: 20, liquidityScore: 99, regimeFitScore: 95 }),
      fakeCandidate({ id: 'stale-king', popPct: 99, riskReward: 9, expectedValue: 9999, roiPct: 99, liquidityScore: 100, regimeFitScore: 100, stale: true }),
    ]);
    const winners = selectWinnerCategories(candidates);
    const byCategory = Object.fromEntries(winners.map((w) => [w.category, w.strategyId]));
    expect(byCategory['Highest POP']).toBe('pop-king');
    expect(byCategory['Best Reward-to-Risk']).toBe('rr-king');
    expect(byCategory['Highest Expected Value']).toBe('ev-king');
    expect(byCategory['Best Liquidity']).toBe('liq-king');
    expect(byCategory['Best Market Fit']).toBe('liq-king');
    expect(winners.every((w) => w.strategyId !== 'stale-king')).toBe(true);
    // Stale candidate remains in the ranked list, labelled.
    expect(candidates.some((c) => c.id === 'stale-king')).toBe(true);
  });

  it('undefined-risk candidate is ranked and labelled, not excluded', () => {
    const ranked = rankOpportunities([
      fakeCandidate({ id: 'defined', popPct: 60 }),
      fakeCandidate({ id: 'undefined', popPct: 80, riskReward: null, unlimitedLoss: true }),
    ]);
    expect(ranked).toHaveLength(2);
    const undef = ranked.find((c) => c.id === 'undefined')!;
    expect(undef.labels?.join(' ')).toMatch(/Undefined/);
    expect(undef.score.rewardRisk).toBeNull();
  });
});

describe('generator breadth and honesty', () => {
  it('generates long call and long put by default with 1-leg minimum', () => {
    const res = generateRankedStrategies({
      market: mkMarket(),
      filters: { ...DEFAULT_GENERATOR_FILTERS, enabledFamilies: ['long_call', 'long_put'], maxResults: 50 },
      pricing: DEFAULT_PRICING_CONFIG, charges: DEFAULT_CHARGES_CONFIG, margin: DEFAULT_MARGIN_CONFIG,
      nowMs: NOW,
    });
    expect(res.strategies.some((s) => s.family === 'long_call' && s.legs.length === 1)).toBe(true);
    expect(res.strategies.some((s) => s.family === 'long_put' && s.legs.length === 1)).toBe(true);
    expect(res.strategies[0].underlying).toBe('NIFTY');
    expect(res.strategies[0].expiry).toBe(EXP);
  });

  it('all families default-selected; budget pruning is disclosed', () => {
    expect(DEFAULT_GENERATOR_FILTERS.minLegs).toBe(1);
    expect(DEFAULT_GENERATOR_FILTERS.enabledFamilies).toContain('long_call');
    expect(DEFAULT_GENERATOR_FILTERS.enabledFamilies).toContain('reverse_jade_lizard');
    const res = generateRankedStrategies({
      market: mkMarket(),
      filters: { ...DEFAULT_GENERATOR_FILTERS, maxResults: 10, candidateBudget: 60 },
      pricing: DEFAULT_PRICING_CONFIG, charges: DEFAULT_CHARGES_CONFIG, margin: DEFAULT_MARGIN_CONFIG,
      nowMs: NOW,
    });
    expect(res.budget).toBe(60);
    expect(res.prunedCount).toBeGreaterThan(0);
    expect(res.notes.join(' ')).toMatch(/budget 60/);
    expect(res.evaluatedCount).toBeLessThanOrEqual(60);
  });

  it('stale chain returns labelled candidates, winners excluded', () => {
    const res = generateRankedStrategies({
      market: mkMarket(NOW - 10 * 60_000),
      filters: { ...DEFAULT_GENERATOR_FILTERS, enabledFamilies: ['iron_condor', 'long_call'], maxResults: 10 },
      pricing: DEFAULT_PRICING_CONFIG, charges: DEFAULT_CHARGES_CONFIG, margin: DEFAULT_MARGIN_CONFIG,
      nowMs: NOW,
    });
    expect(res.stale).toBe(true);
    expect(res.strategies.length).toBeGreaterThan(0);
    expect(res.strategies.every((s) => s.stale)).toBe(true);
    expect(res.winnerCategories).toHaveLength(0);
  });

  it('undefined families appear by default (no defined-risk gate)', () => {
    const res = generateRankedStrategies({
      market: mkMarket(),
      filters: { ...DEFAULT_GENERATOR_FILTERS, enabledFamilies: ['short_strangle'], maxResults: 10 },
      pricing: DEFAULT_PRICING_CONFIG, charges: DEFAULT_CHARGES_CONFIG, margin: DEFAULT_MARGIN_CONFIG,
      nowMs: NOW,
    });
    expect(res.strategies.length).toBeGreaterThan(0);
    expect(res.strategies.every((s) => s.analytics.isUnlimitedLoss)).toBe(true);
    expect(res.strategies[0].labels?.join(' ')).toMatch(/Undefined/);
  });
});

describe('margin, ROI and R:R semantics', () => {
  it('debit spread margin is debit, not width; ROI denominator is max loss', () => {
    const legs = [
      leg({ strike: 25200, entryPrice: 180, currentLtp: 180 }),
      leg({ strike: 25400, action: 'SELL', entryPrice: 80, currentLtp: 80 }),
    ];
    const m = estimateStrategyMargin(legs, true, 25300, DEFAULT_MARGIN_CONFIG);
    expect(m.estimated).toBeCloseTo(100 * 65, -1);
    const a = analyzeStrategy(legs, 25300, 25300, true, DEFAULT_PRICING_CONFIG, zeroCharges, DEFAULT_MARGIN_CONFIG, { nowMs: NOW });
    expect(a.roiDenominator).toBeCloseTo(a.maxLoss!, 0);
    expect(a.roiDenominatorLabel).toMatch(/defined max loss/);
    expect(a.roiPct).toBeCloseTo(((a.maxProfit ?? 0) / (a.maxLoss ?? 1)) * 100, 0);
    expect(a.riskReward).not.toBeNull();
  });

  it('calendar margin is debit-based, far below naked span', () => {
    const cal = estimateStrategyMargin(
      [
        leg({ action: 'SELL', entryPrice: 110, currentLtp: 110 }),
        leg({ entryPrice: 195, currentLtp: 195, expiry: '2027-01-05' }),
      ],
      true, 25300, DEFAULT_MARGIN_CONFIG,
    );
    expect(cal.estimated).toBeLessThan(85 * 65 * 2);
    expect(cal.label).toMatch(/Calendar/);
  });

  it('finite profit / unlimited loss: R:R null with honest label, never infinity', () => {
    const legs = [
      leg({ strike: 25300, entryPrice: 120, currentLtp: 120 }),
      leg({ strike: 25500, action: 'SELL', lots: 2, entryPrice: 50, currentLtp: 50 }),
    ];
    const a = analyzeStrategy(legs, 25300, 25300, true, DEFAULT_PRICING_CONFIG, zeroCharges, DEFAULT_MARGIN_CONFIG, { nowMs: NOW });
    expect(a.isUnlimitedLoss).toBe(true);
    expect(a.riskReward).toBeNull();
    expect(a.rewardRiskLabel).toMatch(/not infinity/);
    expect(a.roiDenominatorLabel).toMatch(/margin estimate/);
  });

  it('long call: unbounded profit, ROI null, R:R labelled not finite', () => {
    const a = analyzeStrategy([leg({})], 25300, 25300, true, DEFAULT_PRICING_CONFIG, zeroCharges, DEFAULT_MARGIN_CONFIG, { nowMs: NOW });
    expect(a.isUnlimitedProfit).toBe(true);
    expect(a.roiPct).toBeNull();
    expect(a.rewardRiskLabel).toMatch(/not a finite number/);
    expect(a.expectedRoiPct).not.toBeNull();
  });
});

describe('POP and EV reference checks', () => {
  it('long call POP matches analytic lognormal breakeven probability', () => {
    const T = 5 / 365;
    const model = priceBlack76(25300, 25300, T, 0.12, 0.07, 'CE').price;
    const a = analyzeStrategy(
      [leg({ entryPrice: model, currentLtp: model })],
      25300, 25300, true, DEFAULT_PRICING_CONFIG, zeroCharges, DEFAULT_MARGIN_CONFIG, { nowMs: NOW },
    );
    const breakeven = 25300 + model;
    const d2 =
      (Math.log(25300 / breakeven) - 0.5 * 0.12 * 0.12 * T) / (0.12 * Math.sqrt(T));
    const analyticPop = normCdf(d2) * 100;
    expect(Math.abs(a.popLognormalPct - analyticPop)).toBeLessThan(2.5);
    expect(a.popModelLabel).toMatch(/complete-payoff/);
    expect(a.popAssumptions.length).toBeGreaterThan(0);
    expect(a.popLimitations.join(' ')).toMatch(/Risk-neutral/);
  });

  it('fair-priced trade EV is approximately minus charges', () => {
    const T = 5 / 365;
    const model = priceBlack76(25300, 25300, T, 0.12, 0.07, 'CE').price;
    const a = analyzeStrategy(
      [leg({ entryPrice: model, currentLtp: model })],
      25300, 25300, true, DEFAULT_PRICING_CONFIG, DEFAULT_CHARGES_CONFIG, DEFAULT_MARGIN_CONFIG, { nowMs: NOW },
    );
    expect(Math.abs(a.expectedValue + a.charges.total)).toBeLessThan(400);
    expect(a.expectedValueLabel).toMatch(/risk-neutral/);
  });

  it('assumed IV and LTP-only quotes are labelled with low confidence', () => {
    const a = analyzeStrategy(
      [leg({ iv: 0, ivSource: 'UNAVAILABLE', bid: null, ask: null, spreadPct: null, priceSource: 'LTP', quoteUpdatedAt: undefined })],
      25300, 25300, true, DEFAULT_PRICING_CONFIG, zeroCharges, DEFAULT_MARGIN_CONFIG,
      { nowMs: NOW, atmIvOverride: null },
    );
    expect(a.ivSource).toBe('ASSUMED');
    expect(a.quoteQuality).toBe('LTP_ONLY');
    expect(a.popConfidence).toBe('LOW');
  });
});

describe('market intelligence', () => {
  it('classifies regimes with reasons, conflicts, uncertainty and caveats', () => {
    const bull = classifyMarketRegimeFromSignals({ trendPct: 1.5, ivp: 40, pcr: 1.1 });
    expect(bull.regime).toBe('strong bullish');
    expect(bull.fitForFamily('long_call')).toBeGreaterThan(bull.fitForFamily('long_put') ?? 0);
    expect(bull.caveats.join(' ')).toMatch(/PCR/);

    const unclear = classifyMarketRegimeFromSignals({});
    expect(unclear.regime).toBe('unclear');
    expect(unclear.uncertainty).toBe('HIGH');
    expect(unclear.fitForFamily('iron_condor')).toBeNull();

    const conflict = classifyMarketRegimeFromSignals({ trendPct: 1.0, pcr: 0.6 });
    expect(conflict.conflictingSignals.length).toBeGreaterThan(0);

    const expansion = classifyMarketRegimeFromSignals({ trendPct: 0.1, ivChangePts: 2.5 });
    expect(expansion.regime).toBe('volatility expansion');
    expect(expansion.fitForFamily('long_straddle')).toBeGreaterThan(expansion.fitForFamily('short_straddle') ?? 0);
  });
});

describe('historical chain calibration', () => {
  it('parses chain CSV and walk-forward settles with costs and segments', () => {
    const header = 'date,symbol,expiry,strike,option_type,lot_size,ltp,bid,ask,iv_pct,oi,volume,spot,forward,regime';
    const lines = [header];
    const sessions: Array<{ date: string; expiry: string; spot: number; settle: number }> = [
      { date: '2026-12-01', expiry: '2026-12-08', spot: 25300, settle: 25500 },
      { date: '2026-12-08', expiry: '2026-12-15', spot: 25500, settle: 25400 },
      { date: '2026-12-15', expiry: '2026-12-22', spot: 25400, settle: 25600 },
      { date: '2026-12-22', expiry: '2026-12-29', spot: 25600, settle: 25600 },
      { date: '2026-12-29', expiry: '2027-01-05', spot: 25600, settle: 25600 },
    ];
    for (const s of sessions) {
      for (let k = s.spot - 400; k <= s.spot + 400; k += 100) {
        for (const type of ['CE', 'PE'] as const) {
          const price = priceBlack76(s.spot, k, 7 / 365, 0.12, 0.07, type).price;
          lines.push(
            `${s.date},NIFTY,${s.expiry},${k},${type},65,${Math.max(0.5, price).toFixed(2)},${Math.max(0.05, price - 1).toFixed(2)},${(price + 1).toFixed(2)},12,2000000,500000,${s.spot},${s.spot},neutral`,
          );
        }
      }
      // Settlement spot row on expiry date is the next session's spot;
      // the final expiry needs its own row.
      if (s.expiry === '2027-01-05') {
        lines.push(`2027-01-05,NIFTY,2027-01-12,25600,CE,65,100,99,101,12,2000000,500000,25600,25600,neutral`);
      }
    }
    const parsed = parseHistoricalChainCsv(lines.join('\n'));
    expect(parsed.errors).toHaveLength(0);
    expect(parsed.rows.length).toBeGreaterThan(50);
    const result = backtestHistoricalChains({
      rows: parsed.rows,
      pricing: DEFAULT_PRICING_CONFIG,
      charges: DEFAULT_CHARGES_CONFIG,
      margin: DEFAULT_MARGIN_CONFIG,
      filters: { enabledFamilies: ['iron_condor', 'long_call', 'bull_call_spread'] },
    });
    expect(result.trades.length).toBeGreaterThan(0);
    expect(result.summary.sufficient).toBe(false);
    expect(result.limitations.join(' ')).toMatch(/Insufficient/);
    expect(result.bySegment.calibration.trades + result.bySegment['out-of-sample'].trades)
      .toBe(result.trades.length);
    expect(result.summary.brierScore).not.toBeNull();
  });

  it('rejects malformed chain CSV', () => {
    const bad = parseHistoricalChainCsv('date,symbol\n2026-12-01,NIFTY');
    expect(bad.errors.join(' ')).toMatch(/Missing column/);
  });
});

describe('removal guard (engine + strategy types)', () => {
  it('no sizing/Kelly/kill/freeze/alerts-pause code in owned sources', () => {
    const roots = ['src/engine', 'src/types'];
    const excluded = new Set(['auto-open.ts', 'overlay-gate.ts', 'smart-alerts.ts']);
    const banned = /kelly|killSwitch|alertsPaused|sizingConfig|freezeQty|position-sizer|risk-heat|exit-manager|basket-execution|target-solver|order-slice|roll-simulator/i;
    const hits: string[] = [];
    for (const root of roots) {
      for (const file of readdirSync(join(process.cwd(), root))) {
        if (excluded.has(file)) continue;
        if (!file.endsWith('.ts')) continue;
        const text = readFileSync(join(process.cwd(), root, file), 'utf8');
        if (banned.test(text)) hits.push(`${root}/${file}`);
      }
    }
    expect(hits).toEqual([]);
  });
});

describe('family breadth details', () => {
  it('put broken-wing, straddle bodies and jade labels are generated', () => {
    const bwb = generateRankedStrategies({
      market: mkMarket(),
      filters: { ...DEFAULT_GENERATOR_FILTERS, enabledFamilies: ['broken_wing_butterfly'], maxResults: 100 },
      pricing: DEFAULT_PRICING_CONFIG, charges: DEFAULT_CHARGES_CONFIG, margin: DEFAULT_MARGIN_CONFIG,
      nowMs: NOW,
    });
    expect(bwb.strategies.some((s) => s.name.startsWith('Put BWB'))).toBe(true);
    expect(bwb.strategies.some((s) => s.name.includes('broken downside'))).toBe(true);

    const straddles = generateRankedStrategies({
      market: mkMarket(),
      filters: { ...DEFAULT_GENERATOR_FILTERS, enabledFamilies: ['long_straddle'], maxResults: 100 },
      pricing: DEFAULT_PRICING_CONFIG, charges: DEFAULT_CHARGES_CONFIG, margin: DEFAULT_MARGIN_CONFIG,
      nowMs: NOW,
    });
    const bodies = new Set(straddles.strategies.map((s) => s.legs[0].strike));
    expect(bodies.size).toBeGreaterThanOrEqual(3);

    const jade = generateRankedStrategies({
      market: mkMarket(),
      filters: { ...DEFAULT_GENERATOR_FILTERS, enabledFamilies: ['jade_lizard'], maxResults: 100 },
      pricing: DEFAULT_PRICING_CONFIG, charges: DEFAULT_CHARGES_CONFIG, margin: DEFAULT_MARGIN_CONFIG,
      nowMs: NOW,
    });
    expect(jade.strategies.length).toBeGreaterThan(0);
    expect(jade.strategies.every((s) => (s.labels ?? []).some((l) => /upside risk/i.test(l)))).toBe(true);
  });

  it('charges count distinct contracts, not legs', async () => {
    const { calculateStrategyCharges } = await import('../engine/charges');
    const butterfly = [
      leg({ strike: 25100, entryPrice: 50 }),
      leg({ strike: 25300, action: 'SELL', lots: 2, entryPrice: 80 }),
      leg({ strike: 25500, entryPrice: 40 }),
    ];
    const res = calculateStrategyCharges(butterfly, { ...DEFAULT_CHARGES_CONFIG, includeRoundTrip: false });
    expect(res.orderCount).toBe(3);
    expect(res.brokerage).toBe(60);
    expect(res.exitBasis).toMatch(/approximated at entry prices/);
  });
});

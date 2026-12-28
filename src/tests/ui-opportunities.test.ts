import { describe, expect, it } from 'vitest';
import {
  DEFAULT_OPPORTUNITY_FILTERS,
  DEFAULT_SCORE_WEIGHTS,
  assignWinnerCategories,
  balancedScore,
  compactRewardRiskLabel,
  buildOpportunityCsv,
  configuredSymbols,
  dedupeOpportunities,
  filterSortOpportunities,
  formatIst,
  normalizeWeights,
  rerankOpportunities,
  rewardRiskLabel,
  snapshotOpportunity,
  toOpportunityRow,
  toggleCompareSelection,
  validateWeightInput,
  weightsSum,
  type EnrichedStrategy,
  type OpportunityRow,
} from '../ui/utils/opportunities';
import { migratePersistedState, normalizeActiveTab, sanitizeScannerConfig } from '../store/useAppStore';
import { builderGate } from '../exports/builder-bridge';
import { exportGenericStrategyCsv, exportOpportunitiesCsv } from '../exports/csv-export';
import { parseStrategyJson, serializeStrategyJson } from '../exports/json-export';
import { formatStrategySummary } from '../exports/trade-ticket';

function makeStrategy(patch: Partial<EnrichedStrategy> = {}, analyticsPatch: Record<string, unknown> = {}): EnrichedStrategy {
  const base = {
    id: 's1',
    name: 'Iron Condor',
    family: 'iron_condor',
    category: 'NEUTRAL',
    legs: [
      {
        id: 'l1', underlying: 'NIFTY', expiry: '2027-01-07', strike: 25000, optionType: 'PE',
        action: 'SELL', lots: 1, lotSize: 65, entryPrice: 40, currentLtp: 40, iv: 0.12, forwardPrice: 25200,
      },
      {
        id: 'l2', underlying: 'NIFTY', expiry: '2027-01-07', strike: 24800, optionType: 'PE',
        action: 'BUY', lots: 1, lotSize: 65, entryPrice: 18, currentLtp: 18, iv: 0.13, forwardPrice: 25200,
      },
    ],
    analytics: {
      netPremium: 1430, netPremiumPerUnit: 22, maxProfit: 1430, maxLoss: 11570,
      isUnlimitedProfit: false, isUnlimitedLoss: false, breakevens: [24978],
      popPct: 72, popLognormalPct: 70, popModel: 'PDF', expectedMove1Sd: 180, expectedMove2Sd: 360,
      expectedValue: 420, riskReward: 0.124, romPct: 12.4,
      netGreeks: { delta: 1, gamma: 0.001, theta: -20, vega: 30 },
      thetaGammaRatio: null,
      charges: { brokerage: 40, stt: 10, exchangeTxn: 5, sebi: 0.1, stampDuty: 1, gst: 8, total: 64, entryOnlyTotal: 32, roundTripTotal: 64 },
      margin: { estimated: 11570, source: 'EST', spanApprox: 9000, exposureApprox: 2570, hedgeBenefit: 0, peakRisk: 11570 },
      curve: [], greekCurves: [], evalExpiry: '2027-01-07', isMultiExpiry: false,
      daysToEvalExpiry: 10, spotRef: 25200, forwardRef: 25250,
      execution: { grade: 'A', executableCoveragePct: 100, avgSpreadPct: 2, slippageInr: 10, label: 'tight' },
      ...analyticsPatch,
    },
    score: { total: 60, pop: 72, romEv: 50, oiSafety: 50, greeksQuality: 50, liquidityCost: 50, notes: [] },
    generatedAt: Date.UTC(2026, 11, 28, 10, 0, 0),
    rationale: 'Range regime.',
  };
  return { ...base, ...patch } as unknown as EnrichedStrategy;
}

function row(symbol: string, patch: Partial<EnrichedStrategy> = {}, analyticsPatch: Record<string, unknown> = {}): OpportunityRow {
  return toOpportunityRow(symbol, makeStrategy(patch, analyticsPatch), DEFAULT_SCORE_WEIGHTS, {
    dataUpdatedAt: Date.UTC(2026, 11, 28, 10, 0, 0),
    nowMs: Date.UTC(2026, 11, 28, 10, 0, 10),
    regimeLabel: 'Neutral / Range',
  });
}

describe('balanced weights', () => {
  it('defaults are 25/20/20/10/10/10/5 and sum to 100', () => {
    expect(DEFAULT_SCORE_WEIGHTS).toEqual({
      pop: 25, rewardRisk: 20, expectedValue: 20, roi: 10,
      regimeFit: 10, liquidity: 10, historicalAccuracy: 5,
    });
    expect(weightsSum(DEFAULT_SCORE_WEIGHTS)).toBe(100);
  });

  it('normalizes arbitrary weights to 100 and falls back on zero sum', () => {
    const n = normalizeWeights({ pop: 50, rewardRisk: 50 });
    expect(n.pop).toBeCloseTo(50);
    expect(n.rewardRisk).toBeCloseTo(50);
    expect(weightsSum(n)).toBeCloseTo(100);
    expect(normalizeWeights({ pop: 0 })).toEqual(DEFAULT_SCORE_WEIGHTS);
    expect(normalizeWeights(null)).toEqual(DEFAULT_SCORE_WEIGHTS);
  });

  it('validates weight input', () => {
    expect(validateWeightInput('25').ok).toBe(true);
    expect(validateWeightInput('-1').ok).toBe(false);
    expect(validateWeightInput('101').ok).toBe(false);
    expect(validateWeightInput('abc').ok).toBe(false);
    expect(validateWeightInput('').ok).toBe(false);
  });

  it('excludes unavailable factors and renormalises instead of fabricating', () => {
    const b = balancedScore(
      { pop: 80, rewardRisk: null, expectedValue: 60, roi: null, regimeFit: null, liquidity: 90, historicalAccuracy: null },
      DEFAULT_SCORE_WEIGHTS,
    );
    // (80*25 + 60*20 + 90*10) / 55
    expect(b.total).toBeCloseTo((2000 + 1200 + 900) / 55, 1);
    expect(b.unavailableFactors).toContain('regimeFit');
    expect(b.notes.join(' ')).toMatch(/renormalised/);
  });

  it('reranks cached rows instantly when weights change', () => {
    const highPop = row('NIFTY', { id: 'a', score: { total: 60, pop: 95, notes: [] } as never }, { popPct: 95, expectedValue: -500 });
    const highEv = row('BANKNIFTY', { id: 'b', score: { total: 60, pop: 40, notes: [] } as never }, { popPct: 40, expectedValue: 4000 });
    const popFirst = rerankOpportunities([highEv, highPop], { ...DEFAULT_SCORE_WEIGHTS, pop: 90, expectedValue: 0 });
    expect(popFirst[0].symbol).toBe('NIFTY');
    const evFirst = rerankOpportunities([highPop, highEv], { ...DEFAULT_SCORE_WEIGHTS, pop: 0, expectedValue: 90 });
    expect(evFirst[0].symbol).toBe('BANKNIFTY');
  });
});

describe('opportunity rows, winners, filter/sort', () => {
  it('labels undefined risk and never renders null R:R as infinity', () => {
    const undef = row('NIFTY', {}, { isUnlimitedLoss: true, maxLoss: null, riskReward: null, maxProfit: 2000 });
    expect(rewardRiskLabel(undef)).toMatch(/Undefined/);
    expect(compactRewardRiskLabel(undef)).toBe('Undefined');
    const finite = row('NIFTY', {}, {
      riskReward: 1.28,
      rewardRiskLabel: '1.28 : 1 (finite max profit / defined max loss)',
    });
    expect(compactRewardRiskLabel(finite)).toBe('1.28 : 1');
    expect(rewardRiskLabel(finite)).toContain('finite max profit / defined max loss');
    expect(undef.factors.rewardRisk).toBeNull();
    const csv = buildOpportunityCsv([undef]);
    expect(csv).toContain('Undefined (unlimited)');
    expect(csv).not.toContain('∞');
  });

  it('assigns winner categories independently and fabricates none', () => {
    const rows = assignWinnerCategories([
      row('NIFTY', { id: 'a' }, { popPct: 90, expectedValue: 100 }),
      row('RELIANCE', { id: 'b' }, { popPct: 50, expectedValue: 9000, riskReward: 2.5 }),
    ]);
    const byId = Object.fromEntries(rows.map((r) => [r.id, r.winnerCategories]));
    expect(byId['NIFTY::a']).toContain('Highest POP');
    expect(byId['RELIANCE::b']).toContain('Highest EV');
    expect(byId['RELIANCE::b']).toContain('Best Reward-to-Risk');
    expect(assignWinnerCategories([])).toEqual([]);
  });

  it('filters and sorts with nulls last', () => {
    const rows = [
      row('NIFTY', { id: 'a' }, { popPct: 80 }),
      row('RELIANCE', { id: 'b' }, { popPct: 40, isUnlimitedLoss: true, maxLoss: null, riskReward: null }),
      row('TCS', { id: 'c' }, { popPct: 60 }),
    ];
    const defined = filterSortOpportunities(rows, { ...DEFAULT_OPPORTUNITY_FILTERS, risk: 'defined' });
    expect(defined.map((r) => r.symbol)).not.toContain('RELIANCE');
    const byRr = filterSortOpportunities(rows, { ...DEFAULT_OPPORTUNITY_FILTERS, sortKey: 'rewardRisk' });
    expect(byRr[byRr.length - 1].symbol).toBe('RELIANCE');
    const searched = filterSortOpportunities(rows, { ...DEFAULT_OPPORTUNITY_FILTERS, query: 'reli' });
    expect(searched).toHaveLength(1);
    const minPop = filterSortOpportunities(rows, { ...DEFAULT_OPPORTUNITY_FILTERS, minPopPct: 70 });
    expect(minPop.map((r) => r.symbol)).toEqual(['NIFTY']);
  });

  it('dedupes by symbol/expiry/family/legs', () => {
    const a = row('NIFTY', { id: 'a' });
    const b = row('NIFTY', { id: 'b' });
    expect(dedupeOpportunities([a, b])).toHaveLength(1);
  });

  it('derives configured count from indices+stocks, never hardcoded', () => {
    expect(configuredSymbols(['NIFTY', 'nifty', ' BANKNIFTY '], ['RELIANCE', 'NIFTY'])).toEqual([
      'NIFTY', 'BANKNIFTY', 'RELIANCE',
    ]);
  });

  it('marks stale rows from data timestamp', () => {
    const stale = toOpportunityRow('NIFTY', makeStrategy(), DEFAULT_SCORE_WEIGHTS, {
      dataUpdatedAt: 1000, nowMs: 1000 + 120_000, freshnessMaxAgeSec: 30,
    });
    expect(stale.stale).toBe(true);
    const unknown = toOpportunityRow('NIFTY', makeStrategy(), DEFAULT_SCORE_WEIGHTS, { dataUpdatedAt: null });
    expect(unknown.stale).toBe(true);
  });
});

describe('save/compare/export helpers', () => {
  it('snapshots legs, metrics, weights and source age', () => {
    const snap = snapshotOpportunity(row('NIFTY'), Date.UTC(2026, 11, 28, 10, 1, 0));
    expect(snap.symbol).toBe('NIFTY');
    expect(snap.legs).toHaveLength(2);
    expect(snap.weights.pop).toBe(25);
    expect(snap.sourceAgeSec).toBe(60);
    expect(snap.metrics.popModelLabel).toBeTruthy();
  });

  it('compare selection caps at 4', () => {
    let ids: string[] = [];
    for (const id of ['1', '2', '3', '4']) ids = toggleCompareSelection(ids, id).ids;
    const fifth = toggleCompareSelection(ids, '5');
    expect(fifth.error).toMatch(/at most 4/);
    expect(fifth.ids).toHaveLength(4);
    expect(toggleCompareSelection(ids, '2').ids).toEqual(['1', '3', '4']);
  });

  it('opportunity CSV carries metrics, model, IST timestamps and weights; escapes formulas', () => {
    const csv = exportOpportunitiesCsv([row('NIFTY')]);
    expect(csv.split('\n')[0]).toContain('BalancedScore');
    expect(csv).toContain('IST');
    expect(csv).toContain('pop=25');
    const evil = row('NIFTY', { name: '=HYPERLINK("x")' });
    expect(buildOpportunityCsv([evil])).toContain("'=HYPERLINK");
  });

  it('strategy CSV/JSON/summary include metrics and round-trip legs', () => {
    const strat = makeStrategy();
    const csv = exportGenericStrategyCsv(strat.name, strat.legs, strat.analytics, {
      symbol: 'NIFTY', generatedAt: strat.generatedAt, weightsLabel: 'pop=25',
    });
    expect(csv).toContain('POPModel');
    expect(csv).toContain('Decision-support only');
    const json = serializeStrategyJson('NIFTY', strat.name, strat.family, strat.legs, 'note', {
      weights: DEFAULT_SCORE_WEIGHTS, generatedAt: strat.generatedAt,
    });
    const parsed = parseStrategyJson(json);
    expect(parsed.legs).toHaveLength(2);
    expect(parsed.weights?.pop).toBe(25);
    const summary = formatStrategySummary(strat.name, 'NIFTY', strat.legs, strat.analytics, 'note', {
      generatedAt: strat.generatedAt, weights: DEFAULT_SCORE_WEIGHTS,
    });
    expect(summary).toContain('Decision-support only');
    expect(summary).toContain('IST');
  });

  it('formats absolute IST timestamps', () => {
    expect(formatIst(Date.UTC(2026, 11, 28, 10, 0, 0))).toContain('IST');
    expect(formatIst(null)).toBe('unavailable');
  });
});

describe('builder gate', () => {
  it('blocks only on missing selection; stale data warns', () => {
    expect(builderGate({ hasSelection: false }).ok).toBe(false);
    const stale = builderGate({ hasSelection: true, dataUpdatedAt: 1000, nowMs: 1000 + 120_000 });
    expect(stale.ok).toBe(true);
    expect(stale.warning).toMatch(/stale/i);
    const fresh = builderGate({ hasSelection: true, dataUpdatedAt: 100_000, nowMs: 110_000 });
    expect(fresh.warning).toBeUndefined();
  });
});

describe('store migration and config', () => {
  it('strips legacy risk/sizing keys by allowlist and keeps universe', () => {
    const migrated = migratePersistedState({
      legacySettings: {
        profit: {
          freshnessMaxAgeSec: 45, alertsEnabled: false,
          dailyLossLimitPct: 3, maxPositions: 4, drawdownStopPct: 10,
          autoOpen: { mode: 'off', optionChain: true, liveCharts: true, openInterest: false, positions: true, pinTabs: true },
        },
        pricing: { riskFreeRate: 0.06 },
        freezeQtyMap: { NIFTY: 1800 },
      },
      legacyPrefs: {
        sizingConfig: { accountCapital: 500000, kellyFraction: 0.25 },
        watchlist: { indices: ['NIFTY'], stocks: ['RELIANCE'], eventFlags: [] },
        customPlaybooks: [],
      },
    });
    const blob = JSON.stringify(migrated);
    for (const banned of ['dailyLoss', 'maxPositions', 'drawdown', 'freezeQty', 'sizingConfig', 'kelly', 'accountCapital', '"positions"']) {
      expect(blob).not.toContain(banned);
    }
    expect(migrated.settings.profit.freshnessMaxAgeSec).toBe(45);
    expect(migrated.settings.profit.autoOpen.mode).toBe('off');
    expect(migrated.watchlist.stocks).toEqual(['RELIANCE']);
    expect(migrated.filters.weights).toEqual(DEFAULT_SCORE_WEIGHTS);
    expect(migrated.version).toBe(2);
  });

  it('clamps scanner pool to 8-12 and maps legacy tabs', () => {
    expect(sanitizeScannerConfig({ poolSize: 99 }).poolSize).toBe(12);
    expect(sanitizeScannerConfig({ poolSize: 2 }).poolSize).toBe(8);
    expect(normalizeActiveTab('universe')).toBe('dashboard');
    expect(normalizeActiveTab('solver')).toBe('dashboard');
    expect(normalizeActiveTab('exit')).toBe('dashboard');
    expect(normalizeActiveTab('compare')).toBe('compare');
  });
});

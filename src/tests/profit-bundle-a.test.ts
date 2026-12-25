import { describe, expect, it } from 'vitest';
import { priceBlack76 } from '../engine/black76';
import { DEFAULT_CHARGES_CONFIG } from '../engine/charges';
import {
  basketExecutionQuality,
  executableEntryPrice,
  extractBidAsk,
  suggestedLimitPrice,
} from '../engine/executable-pricing';
import { assessFreshness } from '../engine/freshness';
import { rankGlobalTopStrategies } from '../engine/global-ranking';
import { computeJournalStats, familyDemotions, type JournalEntry } from '../engine/journal';
import { DEFAULT_MARGIN_CONFIG } from '../engine/margin';
import { DEFAULT_PRICING_CONFIG } from '../engine/payoff';
import { solveTargetSpec } from '../engine/target-solver';
import { DEFAULT_INDEX_WATCHLIST, DEFAULT_STOCK_WATCHLIST } from '../engine/watchlist';
import { DEFAULT_FILTERS } from '../store/useAppStore';
import type { ExpiryChainData, OptionContract, UnderlyingMarketState } from '../types/market';
import type { StrategyLeg } from '../types/strategy';

const NOW = Date.UTC(2026, 11, 25, 10, 0, 0);

function mkChain(symbol: string, fwd: number, lotSize: number, withBidAsk = true): ExpiryChainData {
  const calls: Record<number, OptionContract> = {};
  const puts: Record<number, OptionContract> = {};
  const step = fwd > 5000 ? 100 : 20;
  for (let k = fwd - step * 5; k <= fwd + step * 5; k += step) {
    const c = priceBlack76(fwd, k, 4 / 365, 0.14, 0.07, 'CE');
    const p = priceBlack76(fwd, k, 4 / 365, 0.14, 0.07, 'PE');
    const mk = (type: 'CE' | 'PE', price: number, greeks: typeof c): OptionContract => ({
      underlying: symbol, expiry: '2026-12-29', strike: k, optionType: type, lotSize,
      ltp: Math.max(1, price),
      bid: withBidAsk ? Math.max(0.05, price - 1) : null,
      ask: withBidAsk ? price + 1 : null,
      quoteUpdatedAt: NOW,
      oi: 2_000_000, oiChange: 100_000, volume: 500_000, iv: 0.14, greeks,
      isLiquid: true, liquidityWarnings: [], source: 'API', updatedAt: NOW,
    });
    calls[k] = mk('CE', c.price, c);
    puts[k] = mk('PE', p.price, p);
  }
  return { expiry: '2026-12-29', atmStrike: fwd, atmIv: 0.14, futurePrice: fwd, calls, puts, source: 'API', updatedAt: NOW };
}

function mkMarket(symbol: string, fwd: number, lotSize: number, isIndex = true): UnderlyingMarketState {
  return {
    underlying: symbol, isIndex,
    spotPrice: { value: fwd, source: 'API', updatedAt: NOW },
    spotChangePct: { value: 0.2, source: 'API', updatedAt: NOW },
    lotSize, selectedExpiry: '2026-12-29', availableExpiries: ['2026-12-29'],
    chains: { '2026-12-29': mkChain(symbol, fwd, lotSize) },
    metrics: { ivp: { value: 78, source: 'API', updatedAt: NOW }, pcr: { value: 1.0, source: 'API', updatedAt: NOW } },
    oiProfile: [], sources: [], tickCount: 1, lastUpdatedAt: NOW,
  };
}

describe('Bundle A — executable pricing', () => {
  it('extracts bid/ask from flat and depth shapes; crossed/one-sided = unavailable', () => {
    expect(extractBidAsk({ bid_price: 10, ask_price: 11 })).toEqual({ bid: 10, ask: 11, bidQty: null, askQty: null });
    expect(extractBidAsk({ depth: { buy: [{ price: 9.5, quantity: 75 }], sell: [{ price: 10.5, quantity: 50 }] } }))
      .toEqual({ bid: 9.5, ask: 10.5, bidQty: 75, askQty: 50 });
    expect(extractBidAsk({ bid: 11, ask: 10 }).bid).toBeNull();
    expect(extractBidAsk({ last_price: 10 }).bid).toBeNull();
    expect(extractBidAsk(null).ask).toBeNull();
  });

  it('BUY pays ask, SELL receives bid; LTP fallback labelled; limit walks from mid', () => {
    const c = { bid: 10, ask: 12, ltp: 11, tickSize: 0.05 };
    expect(executableEntryPrice(c, 'BUY')).toMatchObject({ price: 12, source: 'EXECUTABLE', slippagePerUnit: 1 });
    expect(executableEntryPrice(c, 'SELL').price).toBe(10);
    expect(executableEntryPrice({ bid: null, ask: null, ltp: 11 }, 'BUY').source).toBe('LTP');
    expect(suggestedLimitPrice(c, 'BUY')).toBeCloseTo(11.05);
    expect(suggestedLimitPrice(c, 'SELL')).toBeCloseTo(10.95);
  });

  it('basket quality grades spread and sums slippage vs mid', () => {
    const leg = (spreadPct: number): StrategyLeg => ({
      id: 'x', underlying: 'NIFTY', expiry: '2026-12-29', strike: 25000, optionType: 'CE',
      action: 'BUY', lots: 1, lotSize: 65, entryPrice: 101, currentLtp: 100, iv: 0.12,
      forwardPrice: 25000, bid: 99, ask: 101, midPrice: 100, spreadPct, priceSource: 'EXECUTABLE',
    });
    const q = basketExecutionQuality([leg(2), leg(2)]);
    expect(q.grade).toBe('B');
    expect(q.slippageInr).toBe(130);
    expect(basketExecutionQuality([{ ...leg(2), priceSource: 'LTP', spreadPct: null }]).grade).toBe('N/A');
  });
});

describe('Bundle A — freshness gate', () => {
  it('blocks stale chain and cross-symbol fusion; passes fresh', () => {
    const m = mkMarket('NIFTY', 25300, 65);
    expect(assessFreshness(m, NOW, 30).ok).toBe(true);
    expect(assessFreshness(m, NOW + 60_000, 30).ok).toBe(false);
    const foreign = mkMarket('NIFTY', 25300, 65);
    foreign.chains['2026-12-29'].calls[25300].underlying = 'BANKNIFTY';
    const r = assessFreshness(foreign, NOW, 30);
    expect(r.ok).toBe(false);
    expect(r.reasons.join(' ')).toContain('fusion');
  });
});

describe('Bundle A — journal calibration & demotion', () => {
  const entry = (i: number, pnl: number, family: JournalEntry['family'] = 'iron_condor'): JournalEntry => ({
    key: `k${i}`, ts: NOW + i, symbol: 'NIFTY', expiry: '2026-12-29', family, name: 'IC',
    score: 80, popPct: 70, expectedValue: 100, maxProfit: 1000, maxLoss: 2000, margin: 40000,
    netPremium: 1000, regime: 'HIGH_IV_SELLING', ivp: 80, spotAtEntry: 25300, legsJson: '[]',
    outcome: pnl > 0 ? 'TP' : 'SL', realisedPnl: pnl,
  });
  it('computes expectancy and calibration error', () => {
    const stats = computeJournalStats([entry(1, 500), entry(2, -300), entry(3, 500), entry(4, -300)]);
    expect(stats.overall.expectancyInr).toBe(100);
    expect(stats.overall.winRatePct).toBe(50);
    expect(stats.overall.calibrationErrorPts).toBe(-20);
  });
  it('demotes only at >=30 closed with negative expectancy', () => {
    const few = Array.from({ length: 29 }, (_, i) => entry(i, -100));
    expect(familyDemotions(few).size).toBe(0);
    const many = Array.from({ length: 30 }, (_, i) => entry(i, -100));
    expect(familyDemotions(many).get('iron_condor')?.n).toBe(30);
  });
});

describe('Bundle A — target solver + global ranking + watchlist', () => {
  it('watchlist is top-50 stocks + 6 indices incl BANKEX', () => {
    expect(DEFAULT_STOCK_WATCHLIST.length).toBe(50);
    expect(new Set(DEFAULT_STOCK_WATCHLIST).size).toBe(50);
    expect(DEFAULT_INDEX_WATCHLIST).toContain('BANKEX');
    expect(DEFAULT_INDEX_WATCHLIST.length).toBe(6);
  });

  it('solver returns Pareto + honest note; capital % beside margin %', () => {
    const res = solveTargetSpec({
      market: mkMarket('NIFTY', 25300, 65),
      baseFilters: DEFAULT_FILTERS,
      pricing: DEFAULT_PRICING_CONFIG, charges: DEFAULT_CHARGES_CONFIG, margin: DEFAULT_MARGIN_CONFIG,
      spec: { capital: 500_000, maxLossPctCapital: 3, targetProfitPctCapital: 8, popFloorPct: 20 },
      nowMs: NOW,
    });
    expect(res.pareto.length).toBeGreaterThan(0);
    expect(res.note.length).toBeGreaterThan(10);
    for (const c of res.feasible) {
      expect(c.maxLossPctCapital).toBeLessThanOrEqual(3.01);
      expect(c.popPct).toBeGreaterThanOrEqual(20);
    }
  });

  it('global ranking spans indices+stocks, skips stale with reason', () => {
    const stale = mkMarket('FINNIFTY', 26000, 60);
    stale.chains['2026-12-29'].updatedAt = NOW - 120_000;
    const res = rankGlobalTopStrategies({
      underlyings: {
        NIFTY: mkMarket('NIFTY', 25300, 65),
        RELIANCE: mkMarket('RELIANCE', 1300, 500, false),
        FINNIFTY: stale,
      },
      baseFilters: DEFAULT_FILTERS,
      pricing: DEFAULT_PRICING_CONFIG, charges: DEFAULT_CHARGES_CONFIG, margin: DEFAULT_MARGIN_CONFIG,
      capital: 500_000, nowMs: NOW,
    });
    expect(res.top.length).toBeGreaterThan(0);
    expect(res.top.length).toBeLessThanOrEqual(5);
    expect(res.skipped.some((s) => s.symbol === 'FINNIFTY')).toBe(true);
    for (const p of res.top) expect(p.maxLossPctCapital).not.toBeNull();
  });
});

import { fingerprint, liveStatus, rollingScanQueue, shouldRecompute } from '../engine/realtime';

describe('Real-time architecture', () => {
  it('tick-driven rerank: material move fast, otherwise throttled, unchanged never', () => {
    const m = mkMarket('NIFTY', 25300, 65);
    const fp0 = fingerprint(m);
    expect(shouldRecompute(null, fp0, 0, NOW)).toBe(true);
    expect(shouldRecompute(fp0, fp0, NOW, NOW + 5000)).toBe(false);
    const moved = { ...fp0, spot: fp0.spot * 1.001, chainUpdatedAt: NOW + 600, tickCount: 2 };
    expect(shouldRecompute(fp0, moved, NOW, NOW + 600)).toBe(true);
    const tiny = { ...fp0, spot: fp0.spot * 1.0001, chainUpdatedAt: NOW + 600, tickCount: 2 };
    expect(shouldRecompute(fp0, tiny, NOW, NOW + 600)).toBe(false);
    expect(shouldRecompute(fp0, tiny, NOW, NOW + 2000)).toBe(true);
  });
  it('LIVE/STALE labelling with age; stale excluded from global top', () => {
    const m = mkMarket('NIFTY', 25300, 65);
    expect(liveStatus(m, NOW + 5000, 30).status).toBe('LIVE');
    expect(liveStatus(m, NOW + 60_000, 30).status).toBe('STALE');
    expect(liveStatus(null, NOW, 30).status).toBe('NO_DATA');
  });
  it('rolling queue respects 5m cache', () => {
    const fresh = mkMarket('NIFTY', 25300, 65);
    const q = rollingScanQueue(['NIFTY', 'RELIANCE'], { NIFTY: fresh }, NOW + 60_000);
    expect(q.cached).toEqual(['NIFTY']);
    expect(q.queue).toEqual(['RELIANCE']);
  });
});

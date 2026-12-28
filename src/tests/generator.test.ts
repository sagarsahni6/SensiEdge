import { describe, expect, it } from 'vitest';
import { priceBlack76 } from '../engine/black76';
import { DEFAULT_CHARGES_CONFIG } from '../engine/charges';
import { generateRankedStrategies } from '../engine/generator';
import { DEFAULT_MARGIN_CONFIG } from '../engine/margin';
import { DEFAULT_PRICING_CONFIG } from '../engine/payoff';
import { DEFAULT_GENERATOR_FILTERS as DEFAULT_FILTERS } from '../engine/generator';
import type { ExpiryChainData, OptionContract, UnderlyingMarketState } from '../types/market';

function buildSyntheticChain(expiry: string, T: number, forward: number, atmIv: number, baseStrike = 25300): ExpiryChainData {
  const calls: Record<number, OptionContract> = {};
  const puts: Record<number, OptionContract> = {};
  for (let k = baseStrike - 600; k <= baseStrike + 600; k += 100) {
    const c = priceBlack76(forward, k, T, atmIv, 0.07, 'CE');
    const p = priceBlack76(forward, k, T, atmIv, 0.07, 'PE');
    const illiquid = k === baseStrike + 600;
    calls[k] = {
      underlying: 'NIFTY',
      expiry,
      strike: k,
      optionType: 'CE',
      lotSize: 65,
      ltp: Math.max(0.2, c.price),
      oi: k === baseStrike + 300 ? 15_000_000 : 2_000_000,
      oiChange: k === baseStrike + 300 ? 2_500_000 : 300_000,
      volume: 500_000,
      iv: atmIv,
      greeks: c,
      isLiquid: !illiquid,
      liquidityWarnings: illiquid ? ['Wide spread'] : [],
      source: 'API',
      updatedAt: Date.UTC(2026, 11, 24, 10, 0, 0),
    };
    puts[k] = {
      underlying: 'NIFTY',
      expiry,
      strike: k,
      optionType: 'PE',
      lotSize: 65,
      ltp: Math.max(0.2, p.price),
      oi: k === baseStrike - 300 ? 16_000_000 : 2_100_000,
      oiChange: k === baseStrike - 300 ? 2_000_000 : 200_000,
      volume: 500_000,
      iv: atmIv,
      greeks: p,
      isLiquid: true,
      liquidityWarnings: [],
      source: 'API',
      updatedAt: Date.UTC(2026, 11, 24, 10, 0, 0),
    };
  }
  return {
    expiry,
    atmStrike: baseStrike,
    atmIv,
    futurePrice: forward,
    calls,
    puts,
    source: 'API',
    updatedAt: Date.UTC(2026, 11, 24, 10, 0, 0),
  };
}

function makeMarket(): UnderlyingMarketState {
  return {
    underlying: 'NIFTY',
    isIndex: true,
    spotPrice: { value: 25300, source: 'API', updatedAt: Date.UTC(2026, 11, 24, 10, 0, 0) },
    spotChangePct: { value: -0.5, source: 'API', updatedAt: Date.UTC(2026, 11, 24, 10, 0, 0) },
    lotSize: 65,
    selectedExpiry: '2026-12-29',
    availableExpiries: ['2026-12-29', '2027-01-05'],
    chains: {
      '2026-12-29': buildSyntheticChain('2026-12-29', 5 / 365, 25300, 0.12),
      '2027-01-05': buildSyntheticChain('2027-01-05', 12 / 365, 25320, 0.13),
    },
    metrics: {
      pcr: { value: 0.95, source: 'API', updatedAt: Date.UTC(2026, 11, 24, 10, 0, 0) },
      ivp: { value: 18, source: 'API', updatedAt: Date.UTC(2026, 11, 24, 10, 0, 0) },
      maxPain: { value: 25300, source: 'API', updatedAt: Date.UTC(2026, 11, 24, 10, 0, 0) },
    },
    oiProfile: [],
    sources: [],
    tickCount: 1,
    lastUpdatedAt: 1,
  };
}

describe('Strategy Generator & Ranker', () => {
  const nowMs = Date.UTC(2026, 11, 24, 10, 0, 0);

  it('explicit user filters only: illiquid/maxLoss/POP/leg constraints when set', () => {
    const market = makeMarket();
    const res = generateRankedStrategies({
      market,
      filters: {
        ...DEFAULT_FILTERS,
        maxLossCap: 25000,
        minPopPct: 40,
        maxLegs: 4,
        enforceLiquidity: true,
        minLtp: 0.5,
      },
      pricing: DEFAULT_PRICING_CONFIG,
      charges: DEFAULT_CHARGES_CONFIG,
      margin: DEFAULT_MARGIN_CONFIG,
      nowMs,
    });

    expect(res.strategies.length).toBeGreaterThan(0);
    for (const s of res.strategies) {
      expect(s.legs.length).toBeLessThanOrEqual(4);
      expect(s.analytics.isUnlimitedLoss).toBe(false);
      expect(s.analytics.maxLoss!).toBeLessThanOrEqual(25000);
      expect(s.analytics.popPct).toBeGreaterThanOrEqual(40);
      // Should never use the flagged illiquid 25900CE strike
      expect(s.legs.some((l) => l.strike === 25900 && l.optionType === 'CE')).toBe(false);
    }
  });

  it('generates multi-expiry calendar and diagonal candidates when 2 expiries exist', () => {
    const market = makeMarket();
    const res = generateRankedStrategies({
      market,
      filters: {
        ...DEFAULT_FILTERS,
        enabledFamilies: ['call_calendar', 'put_calendar', 'double_calendar', 'call_diagonal'],
        enforceLiquidity: true,
        minLtp: 0.5,
      },
      pricing: DEFAULT_PRICING_CONFIG,
      charges: DEFAULT_CHARGES_CONFIG,
      margin: DEFAULT_MARGIN_CONFIG,
      nowMs,
    });

    expect(res.strategies.length).toBeGreaterThan(0);
    expect(res.strategies.some((s) => s.analytics.isMultiExpiry)).toBe(true);
  });

  it('skips broker-blocked strikes when skipBlockedStrikes is enabled', () => {
    const market = makeMarket();
    market.chains['2026-12-29'].calls[25400].isBlocked = true;
    const res = generateRankedStrategies({
      market,
      filters: {
        ...DEFAULT_FILTERS,
        skipBlockedStrikes: true,
        enabledFamilies: ['bull_call_spread', 'bear_call_spread', 'short_strangle', 'iron_condor'],
      },
      pricing: DEFAULT_PRICING_CONFIG,
      charges: DEFAULT_CHARGES_CONFIG,
      margin: DEFAULT_MARGIN_CONFIG,
      nowMs,
    });

    expect(res.strategies.length).toBeGreaterThan(0);
    for (const s of res.strategies) {
      expect(s.legs.some((l) => l.strike === 25400 && l.optionType === 'CE')).toBe(false);
    }
  });

  it('always builds strategies for base 1 lot even if higher lots are requested', () => {
    const market = makeMarket();
    const res = generateRankedStrategies({
      market,
      filters: {
        ...DEFAULT_FILTERS,
        lots: 5,
        enabledFamilies: ['iron_condor', 'bull_call_spread', 'bear_put_spread', 'short_strangle'],
      },
      pricing: DEFAULT_PRICING_CONFIG,
      charges: DEFAULT_CHARGES_CONFIG,
      margin: DEFAULT_MARGIN_CONFIG,
      nowMs,
    });

    expect(res.strategies.length).toBeGreaterThan(0);
    for (const s of res.strategies) {
      expect(s.legs.every((l) => l.lots === 1)).toBe(true);
    }
  });
});

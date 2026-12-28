import { describe, expect, it } from 'vitest';
import { priceBlack76 } from '../engine/black76';
import { scoreUnderlyingOpportunity } from '../engine/opportunity-ranker';
import { DEFAULT_PRICING_CONFIG } from '../engine/payoff';
import type { ExpiryChainData, OptionContract, UnderlyingMarketState } from '../types/market';

function mkChain(expiry: string, T: number, fwd: number, atmIv: number, ceOiBase = 2_000_000, peOiBase = 2_000_000): ExpiryChainData {
  const calls: Record<number, OptionContract> = {};
  const puts: Record<number, OptionContract> = {};
  for (let k = fwd - 600; k <= fwd + 600; k += 100) {
    const c = priceBlack76(fwd, k, T, atmIv, 0.07, 'CE');
    const p = priceBlack76(fwd, k, T, atmIv, 0.07, 'PE');
    calls[k] = {
      underlying: 'NIFTY',
      expiry,
      strike: k,
      optionType: 'CE',
      lotSize: 65,
      ltp: Math.max(1, c.price),
      oi: k === fwd + 300 ? ceOiBase * 5 : ceOiBase,
      oiChange: 100_000,
      volume: 400_000,
      iv: atmIv,
      greeks: c,
      isLiquid: true,
      liquidityWarnings: [],
      source: 'API',
      updatedAt: 1,
    };
    puts[k] = {
      underlying: 'NIFTY',
      expiry,
      strike: k,
      optionType: 'PE',
      lotSize: 65,
      ltp: Math.max(1, p.price),
      oi: k === fwd - 300 ? peOiBase * 5 : peOiBase,
      oiChange: 100_000,
      volume: 400_000,
      iv: atmIv,
      greeks: p,
      isLiquid: true,
      liquidityWarnings: [],
      source: 'API',
      updatedAt: 1,
    };
  }
  return { expiry, atmStrike: fwd, atmIv, futurePrice: fwd, calls, puts, source: 'API', updatedAt: 1 };
}

function baseMarket(overrides: Partial<UnderlyingMarketState>): UnderlyingMarketState {
  return {
    underlying: 'NIFTY',
    isIndex: true,
    spotPrice: { value: 25300, source: 'API', updatedAt: 1 },
    spotChangePct: { value: 0.2, source: 'API', updatedAt: 1 },
    lotSize: 65,
    selectedExpiry: '2026-12-29',
    availableExpiries: ['2026-12-29'],
    chains: { '2026-12-29': mkChain('2026-12-29', 4 / 365, 25300, 0.14) },
    metrics: {},
    oiProfile: [],
    sources: [],
    tickCount: 1,
    lastUpdatedAt: 1,
    ...overrides,
  };
}

describe('Opportunity Ranker', () => {
  const nowMs = Date.UTC(2026, 11, 25, 10, 0, 0);

  it('classifies HIGH_IV_SELLING; HIGH event is a label, not a score penalty', () => {
    const m = baseMarket({ metrics: { ivp: { value: 82, source: 'API', updatedAt: nowMs }, pcr: { value: 1.0, source: 'API', updatedAt: nowMs } } });
    const clean = scoreUnderlyingOpportunity(m, DEFAULT_PRICING_CONFIG, [], nowMs)!;
    expect(clean.archetype).toBe('HIGH_IV_SELLING');
    expect(clean.score ?? 0).toBeGreaterThanOrEqual(80);

    const flagged = scoreUnderlyingOpportunity(
      m,
      DEFAULT_PRICING_CONFIG,
      [{ id: '1', symbol: 'NIFTY', label: 'RBI MPC', dateIso: '2026-12-26', severity: 'HIGH', skipNakedShortVol: true }],
      nowMs,
    )!;
    expect(flagged.hasHighEventRisk).toBe(true);
    expect(flagged.score).toBe(clean.score);
    expect(flagged.warnings.join(' ')).toMatch(/context label only/);
  });

  it('classifies LOW_IV_CALENDAR on low IVP + steep contango', () => {
    const m = baseMarket({
      availableExpiries: ['2026-12-29', '2027-01-25'],
      chains: {
        '2026-12-29': mkChain('2026-12-29', 4 / 365, 25300, 0.10),
        '2027-01-25': mkChain('2027-01-25', 31 / 365, 25300, 0.15),
      },
      metrics: { ivp: { value: 15, source: 'API', updatedAt: nowMs }, pcr: { value: 1.0, source: 'API', updatedAt: nowMs } },
    });
    const opp = scoreUnderlyingOpportunity(m, DEFAULT_PRICING_CONFIG, [], nowMs)!;
    expect(opp.archetype).toBe('LOW_IV_CALENDAR');
    expect(opp.score ?? 0).toBeGreaterThanOrEqual(80);
  });

  it('classifies EXPIRY_PIN when DTE <= 1 and spot is near Max Pain', () => {
    const m = baseMarket({
      selectedExpiry: '2026-12-26',
      chains: { '2026-12-26': mkChain('2026-12-26', 1 / 365, 25300, 0.13) },
      metrics: { maxPain: { value: 25300, source: 'API', updatedAt: nowMs }, ivp: { value: 40, source: 'API', updatedAt: nowMs } },
    });
    const opp = scoreUnderlyingOpportunity(m, DEFAULT_PRICING_CONFIG, [], nowMs)!;
    expect(opp.archetype).toBe('EXPIRY_PIN');
    expect(opp.score ?? 0).toBeGreaterThanOrEqual(85);
  });
});

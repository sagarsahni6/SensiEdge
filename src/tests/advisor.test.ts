import { describe, expect, it } from 'vitest';
import { priceBlack76 } from '../engine/black76';
import { DEFAULT_CHARGES_CONFIG } from '../engine/charges';
import { DEFAULT_MARGIN_CONFIG } from '../engine/margin';
import { DEFAULT_PRICING_CONFIG } from '../engine/payoff';
import { buildAutoSuggestReport } from '../engine/advisor';
import { DEFAULT_GENERATOR_FILTERS as DEFAULT_FILTERS } from '../engine/generator';
import type { ExpiryChainData, OptionContract, UnderlyingMarketState } from '../types/market';

function mkChain(expiry: string, T: number, fwd: number, atmIv: number): ExpiryChainData {
  const calls: Record<number, OptionContract> = {};
  const puts: Record<number, OptionContract> = {};
  for (let k = fwd - 500; k <= fwd + 500; k += 100) {
    const c = priceBlack76(fwd, k, T, atmIv, 0.07, 'CE');
    const p = priceBlack76(fwd, k, T, atmIv, 0.07, 'PE');
    calls[k] = {
      underlying: 'NIFTY',
      expiry,
      strike: k,
      optionType: 'CE',
      lotSize: 65,
      ltp: Math.max(1, c.price),
      oi: k === fwd + 300 ? 15_000_000 : 2_000_000,
      oiChange: 200_000,
      volume: 500_000,
      iv: atmIv,
      greeks: c,
      isLiquid: true,
      liquidityWarnings: [],
      source: 'API',
      updatedAt: Date.UTC(2026, 11, 25, 10, 0, 0),
    };
    puts[k] = {
      underlying: 'NIFTY',
      expiry,
      strike: k,
      optionType: 'PE',
      lotSize: 65,
      ltp: Math.max(1, p.price),
      oi: k === fwd - 300 ? 15_000_000 : 2_000_000,
      oiChange: 200_000,
      volume: 500_000,
      iv: atmIv,
      greeks: p,
      isLiquid: true,
      liquidityWarnings: [],
      source: 'API',
      updatedAt: Date.UTC(2026, 11, 25, 10, 0, 0),
    };
  }
  return { expiry, atmStrike: fwd, atmIv, futurePrice: fwd, calls, puts, source: 'API', updatedAt: Date.UTC(2026, 11, 25, 10, 0, 0) };
}

describe('Auto-Suggest Advisor & Guardrails', () => {
  const nowMs = Date.UTC(2026, 11, 25, 10, 0, 0);

  it('produces Best Index + Best Stock + winner-category cards with thesis, no sizing/exit', () => {
    const nifty: UnderlyingMarketState = {
      underlying: 'NIFTY',
      isIndex: true,
      spotPrice: { value: 25300, source: 'API', updatedAt: nowMs },
      spotChangePct: { value: 0.2, source: 'API', updatedAt: nowMs },
      lotSize: 65,
      selectedExpiry: '2026-12-29',
      availableExpiries: ['2026-12-29', '2027-01-05'],
      chains: {
        '2026-12-29': mkChain('2026-12-29', 4 / 365, 25300, 0.14),
        '2027-01-05': mkChain('2027-01-05', 11 / 365, 25300, 0.16),
      },
      metrics: { ivp: { value: 78, source: 'API', updatedAt: nowMs }, pcr: { value: 1.0, source: 'API', updatedAt: nowMs } },
      oiProfile: [],
      sources: [],
      tickCount: 1,
      lastUpdatedAt: nowMs,
    };
    const rel: UnderlyingMarketState = {
      ...nifty,
      underlying: 'RELIANCE',
      isIndex: false,
      spotPrice: { value: 1300, source: 'API', updatedAt: nowMs },
      lotSize: 500,
      chains: { '2026-12-29': mkChain('2026-12-29', 4 / 365, 1300, 0.24) },
    };

    const report = buildAutoSuggestReport(
      { NIFTY: nifty, RELIANCE: rel },
      'NIFTY',
      DEFAULT_FILTERS,
      DEFAULT_PRICING_CONFIG,
      DEFAULT_CHARGES_CONFIG,
      DEFAULT_MARGIN_CONFIG,
      undefined,
      [],
      {},
      undefined,
      nowMs,
    );

    expect(report.bestIndex?.symbol).toBe('NIFTY');
    expect(report.bestStock?.symbol).toBe('RELIANCE');
    expect(report.status).toBe('RANKED');
    expect(report.recommendations.length).toBeGreaterThanOrEqual(3);
    expect(report.recommendations[0].thesis.length).toBeGreaterThan(0);
    expect(report.winnerCategories.length).toBeGreaterThan(0);
    expect(report.recommendations[0]).not.toHaveProperty('sizing');
    expect(report.recommendations[0]).not.toHaveProperty('exitPlan');
  });

  it('labels HIGH event flags without stripping families', () => {
    const nifty: UnderlyingMarketState = {
      underlying: 'NIFTY',
      isIndex: true,
      spotPrice: { value: 25300, source: 'API', updatedAt: nowMs },
      spotChangePct: { value: 0.1, source: 'API', updatedAt: nowMs },
      lotSize: 65,
      selectedExpiry: '2026-12-29',
      availableExpiries: ['2026-12-29'],
      chains: { '2026-12-29': mkChain('2026-12-29', 4 / 365, 25300, 0.16) },
      metrics: { ivp: { value: 72, source: 'API', updatedAt: nowMs } },
      oiProfile: [],
      sources: [],
      tickCount: 1,
      lastUpdatedAt: nowMs,
    };

    const report = buildAutoSuggestReport(
      { NIFTY: nifty },
      'NIFTY',
      DEFAULT_FILTERS,
      DEFAULT_PRICING_CONFIG,
      DEFAULT_CHARGES_CONFIG,
      DEFAULT_MARGIN_CONFIG,
      undefined,
      [{ id: 'ev1', symbol: 'NIFTY', label: 'Budget', dateIso: '2026-12-26', severity: 'HIGH', skipNakedShortVol: true }],
      {},
      undefined,
      nowMs,
    );

    expect(report.reasons.join(' ')).toMatch(/Event within 5d: Budget/);
    expect(report.recommendations.length).toBeGreaterThan(0);
  });
});

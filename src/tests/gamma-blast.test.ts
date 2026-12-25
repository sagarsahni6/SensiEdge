import { describe, expect, it } from 'vitest';
import { priceBlack76 } from '../engine/black76';
import { DEFAULT_CHARGES_CONFIG } from '../engine/charges';
import { predictGammaBlast } from '../engine/gamma-blast';
import { DEFAULT_MARGIN_CONFIG } from '../engine/margin';
import { DEFAULT_PRICING_CONFIG } from '../engine/payoff';
import type { ExpiryChainData, IntradaySnapshotRow, OptionContract, UnderlyingMarketState } from '../types/market';

function buildExpiryChain(expiry: string, T: number, spot: number, callWallK: number, putWallK: number, volMult = 1): ExpiryChainData {
  const calls: Record<number, OptionContract> = {};
  const puts: Record<number, OptionContract> = {};
  for (let k = spot - 500; k <= spot + 500; k += 100) {
    const c = priceBlack76(spot, k, T, 0.12, 0.07, 'CE');
    const p = priceBlack76(spot, k, T, 0.12, 0.07, 'PE');
    const ceOi = k === callWallK ? 20_000_000 : 2_500_000;
    const peOi = k === putWallK ? 18_000_000 : 2_200_000;
    calls[k] = {
      underlying: 'NIFTY',
      expiry,
      strike: k,
      optionType: 'CE',
      lotSize: 65,
      ltp: Math.max(0.5, c.price),
      oi: ceOi,
      oiChange: k === callWallK ? -1_500_000 : 100_000,
      volume: Math.round(ceOi * 1.5 * volMult),
      iv: 0.12,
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
      ltp: Math.max(0.5, p.price),
      oi: peOi,
      oiChange: 600_000,
      volume: Math.round(peOi * 1.4 * volMult),
      iv: 0.12,
      greeks: p,
      isLiquid: true,
      liquidityWarnings: [],
      source: 'API',
      updatedAt: 1,
    };
  }
  return { expiry, atmStrike: Math.round(spot / 100) * 100, atmIv: 0.12, futurePrice: spot, calls, puts, source: 'API', updatedAt: 1 };
}

describe('Gamma Blast Predictor & GEX Engine', () => {
  it('triggers UP blast on expiry-day Call unwinding + tight wall break with LIVE-SERIES confidence', () => {
    // 25 Dec 2026 09:00 UTC (14:30 IST) — 1 hour before expiry!
    const nowMs = Date.UTC(2026, 11, 25, 9, 0, 0);
    const market: UnderlyingMarketState = {
      underlying: 'NIFTY',
      isIndex: true,
      spotPrice: { value: 25290, source: 'API', updatedAt: nowMs },
      spotChangePct: { value: 0.6, source: 'API', updatedAt: nowMs },
      lotSize: 65,
      selectedExpiry: '2026-12-25',
      availableExpiries: ['2026-12-25'],
      chains: { '2026-12-25': buildExpiryChain('2026-12-25', 1 / (24 * 365), 25300, 25300, 25000, 2.5) },
      metrics: { pcr: { value: 1.15, source: 'API', updatedAt: nowMs } },
      oiProfile: [],
      sources: [],
      tickCount: 10,
      lastUpdatedAt: nowMs,
    };

    const snaps: IntradaySnapshotRow[] = [
      { underlying: 'NIFTY', ts: nowMs - 20 * 60_000, spot: 25250, fut: 25252, vix: 12, atmIv: 11.2, ivp: 20, pcr: 0.9, maxPain: 25200, totalCallOi: 50_000_000, totalPutOi: 45_000_000, callOiChg: 0, putOiChg: 0, atmStraddleLtp: 110, callWallStrike: 25300, putWallStrike: 25000 },
      { underlying: 'NIFTY', ts: nowMs - 10 * 60_000, spot: 25270, fut: 25271, vix: 12, atmIv: 11.6, ivp: 22, pcr: 1.02, maxPain: 25200, totalCallOi: 47_000_000, totalPutOi: 48_000_000, callOiChg: 0, putOiChg: 0, atmStraddleLtp: 100, callWallStrike: 25300, putWallStrike: 25000 },
      { underlying: 'NIFTY', ts: nowMs, spot: 25290, fut: 25291, vix: 12.4, atmIv: 12.2, ivp: 25, pcr: 1.15, maxPain: 25250, totalCallOi: 44_000_000, totalPutOi: 51_000_000, callOiChg: 0, putOiChg: 0, atmStraddleLtp: 95, callWallStrike: 25300, putWallStrike: 25000 },
    ];

    const report = predictGammaBlast(market, snaps, DEFAULT_PRICING_CONFIG, DEFAULT_CHARGES_CONFIG, DEFAULT_MARGIN_CONFIG, { nowMs })!;
    expect(report.dataMode).toBe('LIVE-SERIES');
    expect(report.direction).toBe('UP');
    expect(report.blastScore).toBeGreaterThanOrEqual(76);
    expect(report.phase).toBe('TRIGGERED_UP');
    expect(report.suggestedBlastPlay).not.toBeNull();
    expect(report.gexByStrike.length).toBeGreaterThan(0);
  });

  it('suppresses false positives on far DTE & two-sided simultaneous unwinding', () => {
    const nowMs = Date.UTC(2026, 11, 25, 9, 0, 0);
    const market: UnderlyingMarketState = {
      underlying: 'NIFTY',
      isIndex: true,
      spotPrice: { value: 25300, source: 'API', updatedAt: nowMs },
      spotChangePct: { value: 0.0, source: 'API', updatedAt: nowMs },
      lotSize: 65,
      selectedExpiry: '2027-01-25',
      availableExpiries: ['2027-01-25'],
      chains: { '2027-01-25': buildExpiryChain('2027-01-25', 31 / 365, 25300, 25600, 25000, 0.1) },
      metrics: { pcr: { value: 1.0, source: 'API', updatedAt: nowMs } },
      oiProfile: [],
      sources: [],
      tickCount: 5,
      lastUpdatedAt: nowMs,
    };

    const snaps: IntradaySnapshotRow[] = [
      { underlying: 'NIFTY', ts: nowMs - 20 * 60_000, spot: 25300, fut: 25300, vix: 12, atmIv: 12, ivp: 20, pcr: 1, maxPain: 25300, totalCallOi: 50_000_000, totalPutOi: 50_000_000, callOiChg: 0, putOiChg: 0, atmStraddleLtp: 400, callWallStrike: 25600, putWallStrike: 25000 },
      { underlying: 'NIFTY', ts: nowMs - 10 * 60_000, spot: 25310, fut: 25310, vix: 12, atmIv: 12, ivp: 20, pcr: 1, maxPain: 25300, totalCallOi: 46_000_000, totalPutOi: 46_000_000, callOiChg: 0, putOiChg: 0, atmStraddleLtp: 400, callWallStrike: 25600, putWallStrike: 25000 },
      { underlying: 'NIFTY', ts: nowMs, spot: 25305, fut: 25305, vix: 12, atmIv: 12, ivp: 20, pcr: 1, maxPain: 25300, totalCallOi: 44_000_000, totalPutOi: 44_000_000, callOiChg: 0, putOiChg: 0, atmStraddleLtp: 400, callWallStrike: 25600, putWallStrike: 25000 },
    ];

    const report = predictGammaBlast(market, snaps, DEFAULT_PRICING_CONFIG, DEFAULT_CHARGES_CONFIG, DEFAULT_MARGIN_CONFIG, { nowMs })!;
    expect(report.phase).toBe('DORMANT');
    expect(report.suppressionNotes.length).toBeGreaterThanOrEqual(2);
    expect(report.blastScore).toBeLessThan(40);
  });
});

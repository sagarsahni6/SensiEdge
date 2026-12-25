import { describe, expect, it } from 'vitest';
import { priceBlack76 } from '../engine/black76';
import {
  estimateBeta,
  eventPlaybook,
  mispricingRow,
  realisedVolPct,
  relativeValue,
} from '../engine/edge-scanner';
import { classifyRegime, replaySnapshots, zeroDteReport } from '../engine/regime';
import type { ExpiryChainData, IntradaySnapshotRow, OptionContract, UnderlyingMarketState } from '../types/market';

const NOW = Date.UTC(2026, 11, 25, 10, 0, 0); // 15:30 IST
const EXP = '2026-12-29';

function mkMarket(symbol: string, fwd: number, iv: number, expiry = EXP, isIndex = true): UnderlyingMarketState {
  const calls: Record<number, OptionContract> = {};
  const puts: Record<number, OptionContract> = {};
  const step = fwd > 5000 ? 100 : 20;
  for (let k = fwd - step * 8; k <= fwd + step * 8; k += step) {
    const c = priceBlack76(fwd, k, 4 / 365, iv, 0.07, 'CE');
    const p = priceBlack76(fwd, k, 4 / 365, iv + (k < fwd ? 0.03 : 0), 0.07, 'PE');
    const mk = (type: 'CE' | 'PE', price: number, greeks: typeof c, legIv: number): OptionContract => ({
      underlying: symbol, expiry, strike: k, optionType: type, lotSize: 65,
      ltp: Math.max(0.5, price), bid: Math.max(0.05, price - 1), ask: price + 1,
      oi: 1_000_000, oiChange: 0, volume: 100_000, iv: legIv, greeks,
      isLiquid: true, liquidityWarnings: [], source: 'API', updatedAt: NOW,
    });
    calls[k] = mk('CE', c.price, c, iv);
    puts[k] = mk('PE', p.price, p, iv + (k < fwd ? 0.03 : 0));
  }
  const chain: ExpiryChainData = {
    expiry, atmStrike: fwd, atmIv: iv, futurePrice: fwd, calls, puts, source: 'API', updatedAt: NOW,
  };
  return {
    underlying: symbol, isIndex,
    spotPrice: { value: fwd, source: 'API', updatedAt: NOW },
    spotChangePct: { value: 0.1, source: 'API', updatedAt: NOW },
    lotSize: 65, selectedExpiry: expiry, availableExpiries: [expiry],
    chains: { [expiry]: chain },
    metrics: { ivp: { value: 80, source: 'API', updatedAt: NOW } },
    oiProfile: [], sources: [], tickCount: 1, lastUpdatedAt: NOW,
  };
}

function snaps(symbol: string, start: number, driftPctPerStep: number, n = 20, iv = 14): IntradaySnapshotRow[] {
  return Array.from({ length: n }, (_, i) => ({
    underlying: symbol,
    ts: NOW - (n - i) * 5 * 60_000,
    spot: start * (1 + (driftPctPerStep / 100) * i) * (1 + (i % 2 === 0 ? 0.0004 : -0.0004)),
    fut: start, vix: 13, atmIv: iv, ivp: 70, pcr: 1, maxPain: start,
    totalCallOi: 0, totalPutOi: 0, callOiChg: 0, putOiChg: 0,
    atmStraddleLtp: 200, callWallStrike: null, putWallStrike: null,
  }));
}

describe('Bundle C — mispricing', () => {
  it('RV needs >=8 snapshots; vol edge = IV - RV; skew/term/parity labelled', () => {
    expect(realisedVolPct(snaps('NIFTY', 25300, 0.01, 5))).toBeNull();
    const rv = realisedVolPct(snaps('NIFTY', 25300, 0.01, 30));
    expect(rv).not.toBeNull();
    expect(rv!).toBeGreaterThan(0);
    const m = mkMarket('NIFTY', 25300, 0.16);
    const row = mispricingRow(m, snaps('NIFTY', 25300, 0.01, 30));
    expect(row.atmIvPct).toBe(16);
    expect(row.volEdgePts).toBeCloseTo(16 - (rv ?? 0), 0);
    expect(row.skewPts).not.toBeNull();
    expect(row.termLabel).toMatch(/unavailable/);
    expect(row.parityBasisPts).not.toBeNull();
    const noSnap = mispricingRow(m, []);
    expect(noSnap.volEdgePts).toBeNull();
    expect(noSnap.notes.join(' ')).toMatch(/RV unavailable/);
  });

  it('event playbook: HIGH event blocks naked short vol, crush labelled heuristic', () => {
    const m = mkMarket('NIFTY', 25300, 0.18);
    const pb = eventPlaybook(m, [
      { id: '1', symbol: 'ALL', label: 'RBI MPC', dateIso: '2026-12-29', severity: 'HIGH', skipNakedShortVol: true },
    ], NOW);
    expect(pb.activeEvents).toHaveLength(1);
    expect(pb.straddlePct).toBeGreaterThan(0);
    expect(pb.expectedMovePct).toBeGreaterThan(0);
    expect(pb.suggestion).toMatch(/no naked short vol/);
    expect(pb.suggestion).toMatch(/heuristic/);
    const none = eventPlaybook(m, [], NOW);
    expect(none.suggestion).toMatch(/user-maintained/);
  });

  it('relative value: index spread + stock beta unavailable without aligned snapshots', () => {
    const underlyings = {
      NIFTY: mkMarket('NIFTY', 25300, 0.12),
      BANKNIFTY: mkMarket('BANKNIFTY', 54000, 0.16),
      RELIANCE: mkMarket('RELIANCE', 3000, 0.22, EXP, false),
    };
    const rows = relativeValue(underlyings, {});
    expect(rows.some((r) => r.pair === 'BANKNIFTY − NIFTY' && r.ivSpreadPts === 4)).toBe(true);
    const stock = rows.find((r) => r.pair.startsWith('RELIANCE'));
    expect(stock?.beta).toBeNull();
    expect(stock?.hedgeNote).toMatch(/Beta unavailable/);
    expect(estimateBeta(snaps('RELIANCE', 3000, 0.02, 30), snaps('NIFTY', 25300, 0.01, 30))).not.toBeNull();
  });
});

describe('Bundle C — regime, replay, 0DTE', () => {
  it('trend up blocks neutral short vol; range allows condor', () => {
    const m = mkMarket('NIFTY', 25300, 0.14);
    const up = classifyRegime(m, snaps('NIFTY', 24800, 0.1, 20));
    expect(up.regime).toBe('TREND_UP');
    expect(up.blockedFamilies).toContain('iron_condor');
    const range = classifyRegime(
      { ...m, spotChangePct: { value: 0.05, source: 'API', updatedAt: NOW } },
      snaps('NIFTY', 25300, 0, 20),
    );
    expect(range.regime).toBe('RANGE');
    expect(range.allowedFamilies).toContain('iron_condor');
  });

  it('replay walk-forward with honest summary-only note', () => {
    const m = mkMarket('NIFTY', 25300, 0.14);
    const { steps, note } = replaySnapshots(m, snaps('NIFTY', 25000, 0.05, 12));
    expect(steps).toHaveLength(12);
    expect(note).toMatch(/not full historical chains/);
  });

  it('0DTE gates: expiry day window, cut-off, non-expiry idle', () => {
    const expiryDay = mkMarket('NIFTY', 25300, 0.14, '2026-12-25');
    const morningIst = Date.UTC(2026, 11, 25, 5, 0, 0); // 10:30 IST
    const open = zeroDteReport(expiryDay, morningIst);
    expect(open.isExpiryDay).toBe(true);
    expect(open.entryAllowed).toBe(true);
    expect(open.pinStrike).not.toBeNull();
    const late = zeroDteReport(expiryDay, Date.UTC(2026, 11, 25, 9, 30, 0)); // 15:00 IST
    expect(late.entryAllowed).toBe(false);
    expect(late.gateReason).toMatch(/cut-off/);
    const notExpiry = zeroDteReport(mkMarket('NIFTY', 25300, 0.14, EXP), morningIst);
    expect(notExpiry.entryAllowed).toBe(false);
    expect(notExpiry.gateReason).toMatch(/idle/);
  });
});

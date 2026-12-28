import { describe, expect, it } from 'vitest';
import { backtestHistory, parseHistoryCsv } from '../engine/backtest';
import { DEFAULT_CHARGES_CONFIG } from '../engine/charges';
import { evaluateSmartAlerts } from '../engine/smart-alerts';
import type { IntradaySnapshotRow, UnderlyingMarketState } from '../types/market';

const NOW = Date.UTC(2026, 11, 25, 10, 0, 0);


describe('Tier 3 — smart alerts', () => {
  const market = (updatedAt: number, spot: number): UnderlyingMarketState => ({
    underlying: 'NIFTY', isIndex: true,
    spotPrice: { value: spot, source: 'API', updatedAt },
    spotChangePct: { value: 0, source: 'API', updatedAt },
    lotSize: 65, selectedExpiry: '2026-12-29', availableExpiries: ['2026-12-29'],
    chains: {
      '2026-12-29': {
        expiry: '2026-12-29', atmStrike: 25300, atmIv: 0.14, futurePrice: spot,
        calls: {}, puts: {}, source: 'API', updatedAt,
      },
    },
    metrics: {}, oiProfile: [], sources: [], tickCount: 1, lastUpdatedAt: updatedAt,
  });
  const snap = (ts: number, spot: number, atmIv: number): IntradaySnapshotRow => ({
    underlying: 'NIFTY', ts, spot, fut: spot, vix: 13, atmIv, ivp: 50, pcr: 1,
    maxPain: 25300, totalCallOi: 0, totalPutOi: 0, callOiChg: 0, putOiChg: 0,
    atmStraddleLtp: 200, callWallStrike: 25500, putWallStrike: 25000,
  });

  it('stale, wall break and IV spike alerts', () => {
    expect(evaluateSmartAlerts(market(NOW - 120_000, 25300), [], NOW).some((a) => a.key.startsWith('stale'))).toBe(true);
    const alerts = evaluateSmartAlerts(
      market(NOW, 25600),
      [snap(NOW - 300_000, 25400, 13), snap(NOW, 25600, 15.5)],
      NOW,
    );
    expect(alerts.some((a) => a.key.startsWith('wall-break-call'))).toBe(true);
    expect(alerts.some((a) => a.key.startsWith('iv-spike'))).toBe(true);
    expect(evaluateSmartAlerts(market(NOW, 25300), [snap(NOW - 300_000, 25300, 13), snap(NOW, 25310, 13.2)], NOW)).toHaveLength(0);
  });
});

describe('Tier 3 — CSV backtest', () => {
  const csv = [
    'date,symbol,spot,atm_iv_pct,straddle',
    '2026-12-01,NIFTY,25200,13.5,210',
    '2026-12-02,NIFTY,25310,13.1,205',
    '2026-12-03,NIFTY,25180,14.0,220',
    '2026-12-04,NIFTY,25450,13.8,215',
    '2027-01-04,NIFTY,25500,13.0,200',
  ].join('\n');

  it('strict parse: bad rows, duplicates, missing columns rejected', () => {
    const ok = parseHistoryCsv(csv);
    expect(ok.errors).toHaveLength(0);
    expect(ok.rows).toHaveLength(5);
    expect(parseHistoryCsv('date,symbol,spot\n2026-12-01,NIFTY,1').errors.join(' ')).toMatch(/Missing column/);
    const bad = parseHistoryCsv(csv + '\n2026-12-01,NIFTY,25200,13,210\nnot-a-date,NIFTY,-5,13,210');
    expect(bad.errors.join(' ')).toMatch(/duplicate/);
    expect(bad.errors.join(' ')).toMatch(/bad date/);
  });

  it('backtest deducts charges+slippage, walk-forward by month, limitations stated', () => {
    const { rows } = parseHistoryCsv(csv);
    const res = backtestHistory(rows, 'iron_condor', 65, DEFAULT_CHARGES_CONFIG);
    expect(res.trades).toBe(4);
    expect(res.walkForward.map((w) => w.period)).toEqual(['2026-12', '2027-01']);
    expect(res.limitations.join(' ')).toMatch(/Survivorship/);
    expect(res.kind).toMatch(/NOT_GENUINE/);
    expect(res.sufficient).toBe(false);
    expect(res.maxDrawdown).toBeGreaterThanOrEqual(0);
    const long = backtestHistory(rows, 'long_straddle', 65, DEFAULT_CHARGES_CONFIG);
    expect(long.trades).toBe(4);
  });
});

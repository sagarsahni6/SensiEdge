import { describe, expect, it } from 'vitest';
import { backtestHistory, parseHistoryCsv } from '../engine/backtest';
import { exactMarginUsable, planBasket, strategyKey } from '../engine/basket-execution';
import { DEFAULT_CHARGES_CONFIG } from '../engine/charges';
import { DEFAULT_FREEZE_QTY_MAP } from '../engine/order-slice';
import { evaluateSmartAlerts } from '../engine/smart-alerts';
import type { StrategyLeg } from '../types/strategy';
import type { IntradaySnapshotRow, UnderlyingMarketState } from '../types/market';

const NOW = Date.UTC(2026, 11, 25, 10, 0, 0);

function leg(partial: Partial<StrategyLeg>): StrategyLeg {
  return {
    id: 'l', underlying: 'NIFTY', expiry: '2026-12-29', strike: 25300, optionType: 'CE',
    action: 'SELL', lots: 1, lotSize: 65, entryPrice: 80, currentLtp: 78, iv: 0.14,
    forwardPrice: 25300, bid: 77, ask: 79, priceSource: 'EXECUTABLE', ...partial,
  };
}

describe('Tier 3 — basket execution', () => {
  it('buy wings first, limit prices, freeze-slice charges', () => {
    const legs = [
      leg({ id: 'short-ce', strike: 25500 }),
      leg({ id: 'wing-ce', strike: 25700, action: 'BUY', entryPrice: 40, currentLtp: 38, bid: 37, ask: 39 }),
      leg({ id: 'short-pe', strike: 25100, optionType: 'PE' }),
      leg({ id: 'wing-pe', strike: 24900, optionType: 'PE', action: 'BUY', entryPrice: 40, currentLtp: 38, bid: 37, ask: 39 }),
    ];
    const plan = planBasket(legs, DEFAULT_CHARGES_CONFIG, DEFAULT_FREEZE_QTY_MAP);
    expect(plan.steps.slice(0, 2).every((s) => s.action === 'BUY')).toBe(true);
    expect(plan.steps.every((s) => s.limitPrice !== null)).toBe(true);
    expect(plan.totalOrders).toBe(4);

    const big = planBasket(
      [leg({ id: 'big', lots: 40 })], // 40*65=2600 > freeze 1800
      DEFAULT_CHARGES_CONFIG, DEFAULT_FREEZE_QTY_MAP,
    );
    expect(big.totalOrders).toBeGreaterThan(1);
    expect(big.slicedCharges).toBeGreaterThan(big.unslicedCharges);
  });

  it('exact margin identity + TTL gate', () => {
    const legs = [leg({})];
    const rec = { strategyKey: strategyKey(legs), total: 120000, fetchedAt: NOW };
    expect(exactMarginUsable(rec, legs, NOW + 5000).usable).toBe(true);
    expect(exactMarginUsable(rec, legs, NOW + 60_000).usable).toBe(false);
    expect(exactMarginUsable(rec, [leg({ strike: 25400 })], NOW).usable).toBe(false);
    expect(exactMarginUsable(null, legs, NOW).usable).toBe(false);
  });
});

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
    expect(res.maxDrawdown).toBeGreaterThanOrEqual(0);
    const long = backtestHistory(rows, 'long_straddle', 65, DEFAULT_CHARGES_CONFIG);
    expect(long.trades).toBe(4);
  });
});

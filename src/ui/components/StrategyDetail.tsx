import { useState } from 'react';
import { Copy, Download, ExternalLink, Pin, ShieldCheck, Wrench } from 'lucide-react';
import { getActiveMarket, useAppStore } from '../../store/useAppStore';
import { analyzeMarketBias } from '../../engine/bias';
import { computeDaysToExpiry } from '../../engine/dte';
import { sliceOrderByFreezeQty } from '../../engine/order-slice';
import { analyzeStrategy } from '../../engine/payoff';
import { PayoffChart } from '../charts/PayoffChart';
import { GreekCurveChart, type GreekCurveMetric } from '../charts/GreekCurveChart';
import { exportGenericStrategyCsv, exportZerodhaBasketCsv, triggerDownload } from '../../exports/csv-export';
import { serializeStrategyJson } from '../../exports/json-export';
import { formatTradeTicket } from '../../exports/trade-ticket';
import { openInSensibullBuilder } from '../../exports/builder-bridge';
import type { VolModel } from '../../types/strategy';
import { fmtInr } from '../utils/format';
import { planBasket } from '../../engine/basket-execution';

export function StrategyDetail() {
  const hub = useAppStore((s) => s.hub);
  const strategies = useAppStore((s) => s.strategies);
  const selectedStrategyId = useAppStore((s) => s.selectedStrategyId);
  const pinnedIds = useAppStore((s) => s.pinnedStrategyIds);
  const exactMarginById = useAppStore((s) => s.exactMarginByStrategyId);
  const settings = useAppStore((s) => s.settings);
  const filters = useAppStore((s) => s.filters);
  const setToast = useAppStore((s) => s.setToast);
  const updateSettings = useAppStore((s) => s.updateSettings);
  const togglePinStrategy = useAppStore((s) => s.togglePinStrategy);
  const setExactMargin = useAppStore((s) => s.setExactMargin);
  const setActiveTab = useAppStore((s) => s.setActiveTab);
  const loadStrategyIntoBuilder = useAppStore((s) => s.loadStrategyIntoBuilder);

  const [isBuilding, setIsBuilding] = useState(false);
  const [isFetchingMargin, setIsFetchingMargin] = useState(false);
  const [chartView, setChartView] = useState<'payoff' | 'greeks'>('payoff');
  const [greekMetric, setGreekMetric] = useState<GreekCurveMetric>('delta');
  const [scrubPct, setScrubPct] = useState<number>(0); // 0% = Now, 100% = Eval Expiry
  const [scrubIvShift, setScrubIvShift] = useState<number>(0);

  const market = getActiveMarket(hub);
  const strat = strategies.find((s) => s.id === selectedStrategyId) ?? strategies[0];

  if (!strat || !market) {
    return (
      <div className="card empty-state">
        <div style={{ fontWeight: 600 }}>No strategy selected</div>
        <div className="dim" style={{ fontSize: 11 }}>
          Generate strategies in Scan or jump to Auto Brief to inspect payoff, Greeks, and charges.
        </div>
        <div style={{ display: 'flex', gap: 6 }}>
          <button className="btn btn-primary" onClick={() => setActiveTab('auto')}>Open Auto Brief</button>
          <button className="btn" onClick={() => setActiveTab('scan')}>Open Scan</button>
        </div>
      </div>
    );
  }

  const liveLegs = strat.legs.map((leg) => {
    const ch = market.chains[leg.expiry];
    const c = ch ? (leg.optionType === 'CE' ? ch.calls[leg.strike] : ch.puts[leg.strike]) : undefined;
    return c && c.ltp > 0 ? { ...leg, currentLtp: c.ltp, iv: c.iv ?? leg.iv } : leg;
  });

  const primaryExp = liveLegs[0]?.expiry ?? market.selectedExpiry ?? '';
  const chain = market.chains[primaryExp];
  const spotRef = market.spotPrice?.value ?? chain?.futurePrice ?? strat.analytics.spotRef;
  const fwdRef = chain?.futurePrice || spotRef;
  const nowMs = Date.now();
  const evalExpiryMs = Date.parse(`${primaryExp}T10:00:00Z`) || nowMs;
  const totalSpanMs = Math.max(0, evalExpiryMs - nowMs);
  const scrubTargetMs = scrubPct > 0 ? nowMs + (totalSpanMs * scrubPct) / 100 : null;
  const totalDteHours = computeDaysToExpiry(primaryExp, nowMs, settings.pricing.dayCountBasis) * 24;
  const scrubbedRemainingHrs = Math.max(0, totalDteHours * (1 - scrubPct / 100));

  const exactV4 = exactMarginById[strat.id];
  const analytics = analyzeStrategy(
    liveLegs,
    spotRef,
    fwdRef,
    market.isIndex,
    settings.pricing,
    settings.charges,
    settings.margin,
    {
      nowMs,
      targetDateIso: scrubTargetMs ? null : filters.targetDateIso,
      targetDateMs: scrubTargetMs,
      targetIvShiftPts: scrubIvShift !== 0 ? scrubIvShift : filters.targetIvShiftPts,
      builderExactMargin: exactV4?.total ?? market.builderState?.exactMargin,
      exactMarginSource: exactV4 ? 'EXACT_V4' : 'BUILDER',
      atmIvOverride: chain?.atmIv,
      chainsByExpiry: market.chains,
    },
  );
  const bias = analyzeMarketBias(market, primaryExp);
  const isPinned = pinnedIds.includes(strat.id);

  const handleCopyTicket = async () => {
    const ticket = formatTradeTicket(strat.name, market.underlying, liveLegs, analytics, strat.rationale, settings.freezeQtyMap);
    await navigator.clipboard.writeText(ticket);
    setToast('Trade ticket copied to clipboard.');
  };

  const handleOpenBuilder = async () => {
    if (isBuilding) return;
    setIsBuilding(true);
    try {
      const res = await openInSensibullBuilder(strat.name, market.underlying, liveLegs, analytics, strat.rationale);
      setToast(res.message);
    } finally {
      setIsBuilding(false);
    }
  };

  const handleFetchExactMargin = () => {
    if (isFetchingMargin) return;
    setIsFetchingMargin(true);
    chrome.runtime.sendMessage(
      {
        type: 'FETCH_EXACT_MARGIN',
        underlying: market.underlying,
        legs: liveLegs.map((l) => ({
          tradingsymbol: l.tradingsymbol,
          expiry: l.expiry,
          strike: l.strike,
          optionType: l.optionType,
          action: l.action,
          lots: l.lots,
          lotSize: l.lotSize,
          entryPrice: l.entryPrice,
          iv: l.iv,
        })),
      },
      (resp) => {
        setIsFetchingMargin(false);
        if (resp?.ok && resp.margin) {
          setExactMargin(strat.id, resp.margin);
          setToast(`Exact Exchange Margin: ${fmtInr(resp.margin.total)}`);
        } else {
          setToast(resp?.error ?? 'Could not fetch exact margin.');
        }
      },
    );
  };

  const slug = strat.name.toLowerCase().replace(/[^a-z0-9]+/g, '-').slice(0, 40);

  return (
    <div style={{ display: 'flex', flexDirection: 'column', gap: 10 }}>
      <div className="card">
        <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', gap: 6, marginBottom: 6, flexWrap: 'wrap' }}>
          <div>
            <div style={{ fontWeight: 700, fontSize: 13 }}>{strat.name}</div>
            <div className="dim" style={{ fontSize: 10 }}>
              {market.underlying} • DTE {analytics.daysToEvalExpiry.toFixed(1)}d • 1σ ±{Math.round(analytics.expectedMove1Sd)} pts • Score {strat.score.total.toFixed(1)}
            </div>
          </div>
          <div style={{ display: 'flex', gap: 4, flexWrap: 'wrap' }}>
            <button
              className={`btn btn-xs ${isPinned ? 'btn-primary' : ''}`}
              onClick={() => togglePinStrategy(strat.id)}
              title="Pin to Compare (max 4)"
            >
              <Pin size={11} /> {isPinned ? 'Pinned' : 'Pin'}
            </button>
            <button
              className="btn btn-xs"
              onClick={() => loadStrategyIntoBuilder(strat.name, liveLegs)}
            >
              <Wrench size={11} /> Roll
            </button>
          </div>
        </div>

        <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', gap: 6, marginBottom: 4, flexWrap: 'wrap' }}>
          <div style={{ display: 'flex', gap: 3 }}>
            <button className={`chip ${chartView === 'payoff' ? 'active' : ''}`} onClick={() => setChartView('payoff')}>
              Payoff
            </button>
            <button className={`chip ${chartView === 'greeks' ? 'active' : ''}`} onClick={() => setChartView('greeks')}>
              Greek Curves
            </button>
          </div>
          <select
            value={settings.pricing.volModel}
            onChange={(e) => updateSettings({ pricing: { ...settings.pricing, volModel: e.target.value as VolModel } })}
            style={{ fontSize: 10, padding: '1px 5px' }}
            title="Volatility Smile Dynamics"
          >
            <option value="sticky_delta">Sticky-Δ Smile</option>
            <option value="sticky_strike">Sticky-Strike</option>
            <option value="flat">Flat ATM IV</option>
          </select>
        </div>

        {chartView === 'payoff' ? (
          <PayoffChart
            curve={analytics.curve}
            spot={spotRef}
            breakevens={analytics.breakevens}
            callWall={bias.callWallStrike}
            putWall={bias.putWallStrike}
            maxPain={bias.maxPain}
            expectedMove1Sd={analytics.expectedMove1Sd}
            height={235}
          />
        ) : (
          <>
            <div className="chip-grid" style={{ marginBottom: 4 }}>
              {(['delta', 'gamma', 'theta', 'vega', 'vanna', 'charm'] as GreekCurveMetric[]).map((m) => (
                <button key={m} className={`chip ${greekMetric === m ? 'active' : ''}`} onClick={() => setGreekMetric(m)}>
                  {m.toUpperCase()}
                </button>
              ))}
            </div>
            <GreekCurveChart
              points={analytics.greekCurves}
              metric={greekMetric}
              spot={spotRef}
              height={215}
            />
          </>
        )}

        {/* Interactive Time-Decay & IV Scrubbing Sliders */}
        <div className="grid-2" style={{ marginTop: 6, gap: 8, fontSize: 10 }}>
          <label className="field">
            <span className="muted mono">
              Time Scrub: {scrubPct === 0 ? 'Now' : scrubPct === 100 ? 'Expiry' : `+${scrubPct}% (${scrubbedRemainingHrs.toFixed(0)}h left)`}
            </span>
            <input
              type="range"
              min={0}
              max={100}
              step={5}
              value={scrubPct}
              onChange={(e) => setScrubPct(Number(e.target.value))}
            />
          </label>
          <label className="field">
            <span className="muted mono">
              IV Shift: {scrubIvShift >= 0 ? `+${scrubIvShift}` : scrubIvShift} pts
            </span>
            <input
              type="range"
              min={-10}
              max={10}
              step={0.5}
              value={scrubIvShift}
              onChange={(e) => setScrubIvShift(Number(e.target.value))}
            />
          </label>
        </div>

        <div className="grid-3 mono" style={{ marginTop: 9, gap: 6 }}>
          <div className={`kpi-tile ${analytics.netPremium >= 0 ? 'accent-bull' : 'accent-bear'}`}>
            <span className="kpi-label">Net {analytics.netPremium >= 0 ? 'Credit' : 'Debit'}</span>
            <strong className={analytics.netPremium >= 0 ? 'pos' : 'neg'}>
              {fmtInr(Math.abs(analytics.netPremium))}
            </strong>
          </div>
          <div className="kpi-tile accent-bull">
            <span className="kpi-label">Max Profit</span>
            <strong className="pos">{analytics.isUnlimitedProfit ? 'Unlimited' : fmtInr(analytics.maxProfit)}</strong>
          </div>
          <div className="kpi-tile accent-bear">
            <span className="kpi-label">Max Loss</span>
            <strong className="neg">{analytics.isUnlimitedLoss ? 'Unlimited' : fmtInr(analytics.maxLoss)}</strong>
          </div>
          <div className="kpi-tile accent-info">
            <span className="kpi-label">POP ({analytics.popModel})</span>
            <strong>
              {analytics.popPct.toFixed(1)}%
              <span className="dim" style={{ fontSize: 9 }}> (LN {analytics.popLognormalPct.toFixed(0)}%)</span>
            </strong>
          </div>
          <div className="kpi-tile accent-warn">
            <span className="kpi-label">Margin ({analytics.margin.source})</span>
            <strong>{fmtInr(analytics.margin.estimated)}</strong>
          </div>
          <div className="kpi-tile">
            <span className="kpi-label">ROM / R:R</span>
            <strong>
              {analytics.romPct !== null ? `${analytics.romPct.toFixed(1)}%` : '∞'} /{' '}
              {analytics.riskReward !== null ? analytics.riskReward.toFixed(2) : '∞'}
            </strong>
          </div>
        </div>

        <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', marginTop: 8, gap: 6, flexWrap: 'wrap' }}>
          <span className="mono muted" style={{ fontSize: 11 }}>
            BE: <strong style={{ color: 'var(--text)' }}>{analytics.breakevens.length > 0 ? analytics.breakevens.map((b) => b.toFixed(1)).join(' • ') : 'None'}</strong>
          </span>
          <button className="btn btn-xs" onClick={handleFetchExactMargin} disabled={isFetchingMargin}>
            <ShieldCheck size={11} /> {isFetchingMargin ? 'Checking...' : 'Fetch Exact Margin'}
          </button>
        </div>
      </div>

      <div className="card">
        <div className="card-title">
          <span>Legs & Greeks (1st + 2nd Order)</span>
          <span className="mono" style={{ fontSize: 10 }}>
            Δ {analytics.netGreeks.delta.toFixed(2)} • Θ {analytics.netGreeks.theta.toFixed(0)}/d • ν {analytics.netGreeks.vega.toFixed(0)} • Γ {analytics.netGreeks.gamma.toFixed(4)}
          </span>
        </div>
        <div className="mono" style={{ display: 'grid', gridTemplateColumns: 'repeat(4,1fr)', gap: 4, marginBottom: 6, fontSize: 10 }}>
          <div className="kpi-pill">Vanna <strong>{(analytics.netGreeks.vanna ?? 0).toFixed(2)}</strong></div>
          <div className="kpi-pill">Charm <strong>{(analytics.netGreeks.charm ?? 0).toFixed(2)}</strong></div>
          <div className="kpi-pill">Vomma <strong>{(analytics.netGreeks.vomma ?? 0).toFixed(2)}</strong></div>
          <div className="kpi-pill">Speed <strong>{(analytics.netGreeks.speed ?? 0).toExponential(1)}</strong></div>
        </div>
        <table className="table mono">
          <thead>
            <tr>
              <th>Side</th>
              <th>Exp</th>
              <th>Strike</th>
              <th>Lots</th>
              <th>Entry</th>
              <th>LTP</th>
              <th>IV%</th>
            </tr>
          </thead>
          <tbody>
            {liveLegs.map((l) => {
              const sl = sliceOrderByFreezeQty(l.underlying, l.lots, l.lotSize, settings.freezeQtyMap);
              return (
                <tr key={l.id}>
                  <td><span className={`tag ${l.action === 'BUY' ? 'bull' : 'bear'}`}>{l.action}</span></td>
                  <td>{l.expiryLabel ?? l.expiry.slice(5)}</td>
                  <td>{l.strike}{l.optionType}</td>
                  <td>
                    {l.lots}x
                    {sl.requiresSplit && (
                      <span className="tag warn" style={{ marginLeft: 3, fontSize: 8 }} title={`Freeze split: ${sl.label}`}>
                        SPLIT
                      </span>
                    )}
                  </td>
                  <td>₹{l.entryPrice.toFixed(2)}</td>
                  <td>₹{l.currentLtp.toFixed(2)}</td>
                  <td>{(l.iv * 100).toFixed(1)}</td>
                </tr>
              );
            })}
          </tbody>
        </table>
      </div>

      <div className="card">
        <div className="card-title">
          <span>NSE Charges & Taxes ({settings.charges.includeRoundTrip ? 'Round-Trip' : 'Entry'})</span>
          <strong className="mono">{fmtInr(analytics.charges.total)}</strong>
        </div>
        <div className="grid-3 mono" style={{ fontSize: 10 }}>
          <div>Brokerage: <strong>₹{analytics.charges.brokerage.toFixed(1)}</strong></div>
          <div>STT: <strong>₹{analytics.charges.stt.toFixed(1)}</strong></div>
          <div>NSE Txn: <strong>₹{analytics.charges.exchangeTxn.toFixed(1)}</strong></div>
          <div>SEBI: <strong>₹{analytics.charges.sebi.toFixed(2)}</strong></div>
          <div>Stamp: <strong>₹{analytics.charges.stampDuty.toFixed(2)}</strong></div>
          <div>GST (18%): <strong>₹{analytics.charges.gst.toFixed(1)}</strong></div>
        </div>
      </div>

      <div className="card">
        <div className="card-title"><span>Basket Execution Plan (wings first)</span></div>
        {(() => {
          const plan = planBasket(liveLegs, settings.charges, settings.freezeQtyMap);
          return (
            <div style={{ fontSize: 11 }}>
              {plan.steps.map((s) => (
                <div key={s.legId} className="mono" style={{ display: 'flex', gap: 6, flexWrap: 'wrap' }}>
                  <span>{s.order}. {s.label}</span>
                  <span>limit {s.limitPrice !== null ? `₹${s.limitPrice}` : '—'} ({s.priceSource})</span>
                  <span>{s.slices} order{s.slices > 1 ? 's' : ''}</span>
                  <span className="text-muted">{s.reason}</span>
                </div>
              ))}
              <div className="mono" style={{ marginTop: 5 }}>
                Orders/side {plan.totalOrders} • Charges incl. freeze slicing {fmtInr(plan.slicedCharges)}
                {plan.slicedCharges !== plan.unslicedCharges ? ` (unsliced ${fmtInr(plan.unslicedCharges)})` : ''}
              </div>
              {plan.warnings.map((w) => (
                <div key={w} className="text-muted" style={{ fontSize: 10 }}>{w}</div>
              ))}
            </div>
          );
        })()}
      </div>

      <div className="card">
        <div className="card-title"><span>Exports & Sensibull Bridge</span></div>
        <div className="grid-2" style={{ gap: 6 }}>
          <button className="btn btn-primary" onClick={handleOpenBuilder} disabled={isBuilding}>
            <ExternalLink size={12} /> {isBuilding ? 'Building...' : 'Open in Sensibull Builder'}
          </button>
          <button className="btn" onClick={handleCopyTicket}>
            <Copy size={12} /> Copy Trade Ticket
          </button>
          <button
            className="btn"
            onClick={() => {
              triggerDownload(`${slug}.csv`, exportGenericStrategyCsv(strat.name, liveLegs, analytics), 'text/csv');
              setToast('Exported Generic Strategy CSV.');
            }}
          >
            <Download size={12} /> Strategy CSV
          </button>
          <button
            className="btn"
            onClick={() => {
              triggerDownload(`${slug}-kite-basket.csv`, exportZerodhaBasketCsv(liveLegs, 'NRML', settings.freezeQtyMap), 'text/csv');
              setToast('Exported Freeze-Sliced Zerodha CSV.');
            }}
          >
            <Download size={12} /> Zerodha Basket CSV
          </button>
          <button
            className="btn"
            style={{ gridColumn: '1 / -1' }}
            onClick={() => {
              triggerDownload(
                `${slug}.json`,
                serializeStrategyJson(market.underlying, strat.name, strat.family, liveLegs, strat.rationale),
                'application/json',
              );
              setToast('Exported sensiedge-v1 JSON.');
            }}
          >
            <Download size={12} /> Export Strategy JSON
          </button>
        </div>
      </div>
    </div>
  );
}

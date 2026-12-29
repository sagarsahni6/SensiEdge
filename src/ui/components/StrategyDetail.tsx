import { useState } from 'react';
import { Copy, Download, ExternalLink, Pin, ShieldCheck, Wrench } from 'lucide-react';
import { getActiveMarket, useAppStore } from '../../store/useAppStore';
import { analyzeMarketBias } from '../../engine/bias';
import { computeDaysToExpiry } from '../../engine/dte';
import { analyzeStrategy } from '../../engine/payoff';
import { PayoffChart } from '../charts/PayoffChart';
import { GreekCurveChart, type GreekCurveMetric } from '../charts/GreekCurveChart';
import { exportGenericStrategyCsv, triggerDownload } from '../../exports/csv-export';
import { serializeStrategyJson } from '../../exports/json-export';
import { copyStrategySummary, openInSensibullBuilder } from '../../exports/builder-bridge';
import { snapshotOpportunity, timestampWithAge, toOpportunityRow, type EnrichedStrategy } from '../utils/opportunities';
import type { VolModel } from '../../types/strategy';
import { fmtInr } from '../utils/format';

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
  const weights = useAppStore((s) => s.filters.weights);
  const compareIds = useAppStore((s) => s.compareIds);
  const saveOpportunity = useAppStore((s) => s.saveOpportunity);
  const toggleCompare = useAppStore((s) => s.toggleCompare);

  const [isBuilding, setIsBuilding] = useState(false);
  const [isFetchingMargin, setIsFetchingMargin] = useState(false);
  const [chartView, setChartView] = useState<'payoff' | 'greeks'>('payoff');
  const [greekMetric, setGreekMetric] = useState<GreekCurveMetric>('delta');
  const [scrubPct, setScrubPct] = useState<number>(0); // 0% = Now, 100% = Eval Expiry
  const [scrubIvShift, setScrubIvShift] = useState<number>(0);

  const market = getActiveMarket(hub);
  const rawStrat = strategies.find((s) => s.id === selectedStrategyId) ?? strategies[0];
  const strat =
    rawStrat && market && rawStrat.legs.every((l) => l.underlying.toUpperCase() === market.underlying.toUpperCase())
      ? rawStrat
      : undefined;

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

  const chainUpdatedAt = chain?.updatedAt && chain.updatedAt > 0 ? chain.updatedAt : market.lastUpdatedAt;

  const handleCopySummary = async () => {
    const res = await copyStrategySummary(strat.name, market.underlying, liveLegs, analytics, strat.rationale, {
      generatedAt: strat.generatedAt,
      dataUpdatedAt: chainUpdatedAt,
      weights,
      balancedScore: strat.score.total,
    });
    setToast(res.message);
  };

  const handleOpenBuilder = async () => {
    if (isBuilding) return;
    setIsBuilding(true);
    try {
      const opts = { dataUpdatedAt: chainUpdatedAt, freshnessMaxAgeSec: settings.profit.freshnessMaxAgeSec };
      const first = await openInSensibullBuilder(strat.name, market.underlying, liveLegs, analytics, strat.rationale, opts);
      if (first.needsStaleAck) {
        if (window.confirm(`${first.warning}

Open Sensibull Builder anyway (manual hand-off, no order placed)?`)) {
          const second = await openInSensibullBuilder(strat.name, market.underlying, liveLegs, analytics, strat.rationale, { ...opts, acknowledgeStale: true });
          setToast(second.message);
        }
        return;
      }
      setToast(first.message);
    } finally {
      setIsBuilding(false);
    }
  };

  const handleFetchExactMargin = () => {
    if (isFetchingMargin) return;
    setIsFetchingMargin(true);
    const reqStratId = strat.id;
    const reqSymbol = market.underlying;
    chrome.runtime.sendMessage(
      {
        type: 'FETCH_EXACT_MARGIN',
        underlying: reqSymbol,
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
        if (chrome.runtime?.lastError) {
          setToast(chrome.runtime.lastError.message ?? 'Could not reach extension worker.');
          return;
        }
        if (resp?.ok && resp.margin) {
          setExactMargin(reqStratId, resp.margin);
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
              {market.underlying} • DTE {analytics.daysToEvalExpiry.toFixed(1)}d • 1σ ±{Math.round(analytics.expectedMove1Sd)} pts • Balanced {strat.score.total.toFixed(1)} • generated {timestampWithAge(strat.generatedAt)} • data {timestampWithAge(market.lastUpdatedAt)}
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
            aria-label="Volatility smile dynamics model"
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
            <span className="kpi-label">ROI / R:R</span>
            <strong>
              {(analytics.roiPct ?? analytics.romPct) !== null ? `${(analytics.roiPct ?? analytics.romPct)!.toFixed(1)}%` : '—'} /{' '}
              {analytics.riskReward !== null ? analytics.riskReward.toFixed(2) : analytics.isUnlimitedLoss ? 'Undefined' : '—'}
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
        <div className="mono" style={{ display: 'grid', gridTemplateColumns: 'repeat(auto-fit, minmax(72px, 1fr))', gap: 4, marginBottom: 6, fontSize: 10 }}>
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
              return (
                <tr key={l.id}>
                  <td><span className={`tag ${l.action === 'BUY' ? 'bull' : 'bear'}`}>{l.action}</span></td>
                  <td>{l.expiryLabel ?? l.expiry.slice(5)}</td>
                  <td>{l.strike}{l.optionType}</td>
                  <td>{l.lots}x</td>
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
        <div className="card-title"><span>Exports & Sensibull Bridge</span></div>
        <div className="grid-2" style={{ gap: 6 }}>
          <button className="btn btn-primary" onClick={handleOpenBuilder} disabled={isBuilding}>
            <ExternalLink size={12} /> {isBuilding ? 'Building...' : 'Open in Sensibull Builder'}
          </button>
          <button className="btn" onClick={handleCopySummary}>
            <Copy size={12} /> Copy Summary (explicit)
          </button>
          <button
            className="btn"
            onClick={() => {
              triggerDownload(`${slug}.csv`, exportGenericStrategyCsv(strat.name, liveLegs, analytics, { symbol: market.underlying, generatedAt: strat.generatedAt, dataUpdatedAt: market.lastUpdatedAt, balancedScore: strat.score.total, weightsLabel: Object.entries(weights).map(([k, v]) => `${k}=${v}`).join(';') }), 'text/csv');
              setToast('Exported Generic Strategy CSV.');
            }}
          >
            <Download size={12} /> Strategy CSV
          </button>
          <button
            className="btn"
            style={{ gridColumn: '1 / -1' }}
            onClick={() => {
              triggerDownload(
                `${slug}.json`,
                serializeStrategyJson(market.underlying, strat.name, strat.family, liveLegs, strat.rationale, { generatedAt: strat.generatedAt, dataUpdatedAt: market.lastUpdatedAt, weights }),
                'application/json',
              );
              setToast('Exported sensiedge-v1 JSON.');
            }}
          >
            <Download size={12} /> Export Strategy JSON
          </button>
          <button
            className="btn"
            onClick={() => {
              const row = toOpportunityRow(market.underlying, strat as EnrichedStrategy, weights, {
                dataUpdatedAt: market.lastUpdatedAt,
                freshnessMaxAgeSec: settings.profit.freshnessMaxAgeSec,
              });
              saveOpportunity(snapshotOpportunity(row));
              setToast('Saved opportunity snapshot.');
            }}
          >
            Save Snapshot
          </button>
          <button
            className="btn"
            onClick={() => {
              if (compareIds.length >= 4) {
                setToast('Compare holds at most 4 snapshots. Remove one before adding another.');
                setActiveTab('compare');
                return;
              }
              const row = toOpportunityRow(market.underlying, strat as EnrichedStrategy, weights, {
                dataUpdatedAt: chainUpdatedAt,
                freshnessMaxAgeSec: settings.profit.freshnessMaxAgeSec,
              });
              const snap = snapshotOpportunity(row);
              saveOpportunity(snap);
              toggleCompare(snap.id);
              setActiveTab('compare');
            }}
          >
            Compare Snapshot
          </button>
        </div>
      </div>
    </div>
  );
}

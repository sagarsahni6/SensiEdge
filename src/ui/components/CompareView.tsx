import { X } from 'lucide-react';
import { getActiveMarket, useAppStore } from '../../store/useAppStore';
import { PayoffChart } from '../charts/PayoffChart';
import { evaluatePortfolioPnlAt } from '../../engine/payoff';
import { calculateStrategyCharges } from '../../engine/charges';
import { fmtInr } from '../utils/format';
import { timestampWithAge } from '../utils/opportunities';
import { exportSavedOpportunitiesCsv, triggerDownload } from '../../exports/csv-export';
import { AiPanel } from './AiPanel';
import { compareSnapshot, savedCompareSnapshot } from '../../ai/snapshot-builder';
import { toOpportunityRow, type EnrichedStrategy } from '../utils/opportunities';

function SavedSnapshotCompare() {
  const saved = useAppStore((s) => s.savedOpportunities);
  const compareIds = useAppStore((s) => s.compareIds);
  const toggleCompare = useAppStore((s) => s.toggleCompare);
  const clearCompare = useAppStore((s) => s.clearCompare);
  const removeSaved = useAppStore((s) => s.removeSavedOpportunity);
  const setToast = useAppStore((s) => s.setToast);
  const selected = compareIds
    .map((id) => saved.find((x) => x.id === id))
    .filter((x): x is NonNullable<typeof x> => Boolean(x));
  if (saved.length === 0) return null;
  const rows: Array<[string, (x: (typeof saved)[number]) => string]> = [
    ['Symbol / Strategy', (x) => `${x.symbol} — ${x.name}`],
    ['Expiry / Regime', (x) => `${x.expiry} / ${x.regimeLabel}`],
    ['Balanced', (x) => x.breakdown.total.toFixed(1)],
    ['POP', (x) => `${x.metrics.popPct.toFixed(1)}% (${x.metrics.popModelLabel})`],
    ['R:R', (x) => x.metrics.rewardRiskLabel],
    ['EV', (x) => fmtInr(x.metrics.expectedValue, true)],
    ['ROI', (x) => `${x.metrics.roiPct === null ? '—' : `${x.metrics.roiPct.toFixed(1)}%`} (${x.metrics.roiDenominatorLabel})`],
    ['Max Profit', (x) => (x.metrics.isUnlimitedProfit ? 'Unlimited' : fmtInr(x.metrics.maxProfit))],
    ['Max Loss (display)', (x) => (x.metrics.isUnlimitedLoss ? 'Undefined' : fmtInr(x.metrics.maxLoss))],
    ['Liquidity', (x) => (x.metrics.liquidityScore === null ? 'unavailable' : x.metrics.liquidityScore.toFixed(0))],
    ['Saved', (x) => timestampWithAge(x.savedAt)],
    ['Generated', (x) => timestampWithAge(x.generatedAt)],
    ['Source age at save', (x) => (x.sourceAgeSec === null ? 'unavailable' : `${x.sourceAgeSec}s`)],
  ];
  return (
    <div className="card" style={{ overflowX: 'auto' }}>
      <div className="card-title">
        <span>Saved Snapshot Compare ({selected.length}/4, cross-symbol)</span>
        <span style={{ display: 'flex', gap: 4 }}>
          <button className="btn btn-xs" disabled={selected.length === 0}
            onClick={() => {
              triggerDownload('sensiedge-compare.csv', exportSavedOpportunitiesCsv(selected), 'text/csv');
              setToast('Exported compare CSV.');
            }}>
            Export CSV
          </button>
          <button className="btn btn-xs btn-danger" onClick={clearCompare}>Clear compare</button>
        </span>
      </div>
      <div style={{ display: 'flex', gap: 4, flexWrap: 'wrap', marginBottom: 6 }}>
        {saved.map((x) => (
          <span key={x.id} style={{ display: 'inline-flex', gap: 2, alignItems: 'center' }}>
            <button
              className={`chip ${compareIds.includes(x.id) ? 'active' : ''}`}
              aria-pressed={compareIds.includes(x.id)}
              aria-label={`${compareIds.includes(x.id) ? 'Remove' : 'Add'} ${x.symbol} ${x.name} ${compareIds.includes(x.id) ? 'from' : 'to'} compare`}
              onClick={() => toggleCompare(x.id)}
            >
              {x.symbol} {x.name} ({x.breakdown.total.toFixed(0)})
            </button>
            <button className="btn btn-xs btn-icon" aria-label={`Delete saved ${x.symbol} ${x.name}`}
              onClick={() => removeSaved(x.id)}>
              <X size={10} aria-hidden="true" />
            </button>
          </span>
        ))}
      </div>
      {selected.length === 0 ? (
        <div className="dim" style={{ fontSize: 11 }}>Select up to 4 saved snapshots to compare side-by-side.</div>
      ) : (
        <table className="table mono">
          <thead>
            <tr><th>Metric</th>{selected.map((x) => <th key={x.id}>{x.symbol}</th>)}</tr>
          </thead>
          <tbody>
            {rows.map(([label, get]) => (
              <tr key={label}>
                <td className="muted">{label}</td>
                {selected.map((x) => <td key={x.id}>{get(x)}</td>)}
              </tr>
            ))}
          </tbody>
        </table>
      )}
      {selected.length >= 2 && (
        <div style={{ marginTop: 10 }}>
          <AiPanel
            title="Compare with AI (saved snapshots)"
            buttonLabel="Compare saved with AI"
            resultKey="ai-compare-saved"
            snapshot={() => savedCompareSnapshot(selected)}
          />
        </div>
      )}
    </div>
  );
}

const COMPARE_COLORS = ['#10d98a', '#38bdf8', '#fbbf24', '#c084fc'];

export function CompareView() {
  const hub = useAppStore((s) => s.hub);
  const strategies = useAppStore((s) => s.strategies);
  const pinnedIds = useAppStore((s) => s.pinnedStrategyIds);
  const exactMarginById = useAppStore((s) => s.exactMarginByStrategyId);
  const settings = useAppStore((s) => s.settings);
  const weights = useAppStore((s) => s.filters.weights);
  const togglePin = useAppStore((s) => s.togglePinStrategy);
  const clearPinned = useAppStore((s) => s.clearPinnedStrategies);
  const setActiveTab = useAppStore((s) => s.setActiveTab);

  const market = getActiveMarket(hub);
  const pinned = strategies.filter(
    (s) =>
      pinnedIds.includes(s.id) &&
      (!market || s.legs.every((l) => l.underlying.toUpperCase() === market.underlying.toUpperCase())),
  );

  if (pinned.length === 0) {
    return (
      <div style={{ display: 'flex', flexDirection: 'column', gap: 10 }}>
        <SavedSnapshotCompare />
      <div className="card empty-state">
        <div style={{ fontWeight: 600 }}>No strategies pinned yet</div>
        <div className="dim" style={{ fontSize: 11 }}>
          Pin 2–4 strategies from <strong>Scan</strong> or <strong>Payoff</strong> to overlay payoff curves &amp; compare Greeks side-by-side.
        </div>
        <button className="btn btn-primary" onClick={() => setActiveTab('dashboard')}>
          Browse Dashboard Opportunities
        </button>
      </div>
      </div>
    );
  }

  const spotRef = market?.spotPrice?.value ?? pinned[0].analytics.spotRef;
  const baseCurve = pinned[0].analytics.curve;

  // Resample every pinned strategy onto the same X-axis spots for clean overlay
  const overlays = pinned.map((s, idx) => {
    const evalMs = Date.parse(`${s.analytics.evalExpiry}T10:00:00Z`) || Date.now();
    const charges = calculateStrategyCharges(s.legs, settings.charges).total;
    const curve = baseCurve.map((pt) => {
      const gross = evaluatePortfolioPnlAt(s.legs, pt.spot, s.analytics.spotRef, evalMs, settings.pricing, 0);
      return { ...pt, expiryGross: gross, expiryNet: gross - charges };
    });
    return { name: s.name.slice(0, 24), color: COMPARE_COLORS[idx % COMPARE_COLORS.length], curve };
  });

  const bestPop = Math.max(...pinned.map((s) => s.analytics.popPct));
  const bestEv = Math.max(...pinned.map((s) => s.analytics.expectedValue));
  const bestScore = Math.max(...pinned.map((s) => s.score.total));

  return (
    <div style={{ display: 'flex', flexDirection: 'column', gap: 10 }}>
      <SavedSnapshotCompare />
      {pinned.length >= 2 && (
        <AiPanel
          title="Compare with AI (pinned strategies)"
          buttonLabel="Compare pinned with AI"
          resultKey="ai-compare-pinned"
          snapshot={() => compareSnapshot(pinned.map((strat) => toOpportunityRow(
            market?.underlying ?? 'UNKNOWN', strat as unknown as EnrichedStrategy, weights,
            { dataUpdatedAt: market?.lastUpdatedAt ?? null },
          )))}
        />
      )}
      <div className="card">
        <div className="card-title">
          <span>Overlay Comparison ({pinned.length}/4)</span>
          <button className="btn btn-xs btn-danger" onClick={clearPinned}>Clear All</button>
        </div>

        <PayoffChart
          curve={baseCurve}
          overlayCurves={overlays}
          spot={spotRef}
          breakevens={[]}
          height={240}
        />

        <div className="chip-grid" style={{ marginTop: 8 }}>
          {pinned.map((s, idx) => (
            <span
              key={s.id}
              className="chip active"
              style={{ borderColor: COMPARE_COLORS[idx % COMPARE_COLORS.length], color: COMPARE_COLORS[idx % COMPARE_COLORS.length], display: 'inline-flex', alignItems: 'center', gap: 4 }}
            >
              {s.name}
              <button type="button" className="btn btn-xs btn-icon" aria-label={`Unpin ${s.name}`}
                onClick={() => togglePin(s.id)}>
                <X size={10} aria-hidden="true" />
              </button>
            </span>
          ))}
        </div>
      </div>

      <div className="card" style={{ overflowX: 'auto' }}>
        <div className="card-title"><span>Side-by-Side Metrics</span></div>
        <table className="table mono">
          <thead>
            <tr>
              <th>Metric</th>
              {pinned.map((s, idx) => (
                <th key={s.id} style={{ color: COMPARE_COLORS[idx % COMPARE_COLORS.length] }}>
                  {s.name.slice(0, 14)}
                </th>
              ))}
            </tr>
          </thead>
          <tbody>
            <tr>
              <td className="muted">Score</td>
              {pinned.map((s) => (
                <td key={s.id} className={s.score.total === bestScore ? 'pos' : ''}>
                  <strong>{s.score.total.toFixed(1)}</strong>
                </td>
              ))}
            </tr>
            <tr>
              <td className="muted">Max Profit</td>
              {pinned.map((s) => (
                <td key={s.id} className="pos">{s.analytics.isUnlimitedProfit ? 'Unlimited' : fmtInr(s.analytics.maxProfit)}</td>
              ))}
            </tr>
            <tr>
              <td className="muted">Max Loss</td>
              {pinned.map((s) => (
                <td key={s.id} className="neg">{s.analytics.isUnlimitedLoss ? 'Undefined' : fmtInr(s.analytics.maxLoss)}</td>
              ))}
            </tr>
            <tr>
              <td className="muted">POP ({pinned[0].analytics.popModel})</td>
              {pinned.map((s) => (
                <td key={s.id} className={s.analytics.popPct === bestPop ? 'pos' : ''}>
                  <strong>{s.analytics.popPct.toFixed(1)}%</strong>
                  <span className="dim"> ({s.analytics.popLognormalPct.toFixed(0)}%)</span>
                </td>
              ))}
            </tr>
            <tr>
              <td className="muted">Exp Value</td>
              {pinned.map((s) => (
                <td key={s.id} className={s.analytics.expectedValue === bestEv ? 'pos' : ''}>
                  {fmtInr(s.analytics.expectedValue, true)}
                </td>
              ))}
            </tr>
            <tr>
              <td className="muted">Margin</td>
              {pinned.map((s) => {
                const ex = exactMarginById[s.id];
                const m = ex?.total ?? s.analytics.margin.estimated;
                return (
                  <td key={s.id}>
                    {fmtInr(m)} <span className="dim">{ex ? 'V4' : s.analytics.margin.source}</span>
                  </td>
                );
              })}
            </tr>
            <tr>
              <td className="muted">ROI (margin)</td>
              {pinned.map((s) => {
                const ex = exactMarginById[s.id];
                const m = ex?.total ?? s.analytics.margin.estimated;
                const rom = s.analytics.maxProfit !== null && m > 0 ? (s.analytics.maxProfit / m) * 100 : null;
                return <td key={s.id}>{rom !== null ? `${rom.toFixed(1)}%` : '—'}</td>;
              })}
            </tr>
            <tr>
              <td className="muted">Net Δ / Θ</td>
              {pinned.map((s) => (
                <td key={s.id}>
                  {s.analytics.netGreeks.delta.toFixed(1)} / {s.analytics.netGreeks.theta.toFixed(0)}
                </td>
              ))}
            </tr>
            <tr>
              <td className="muted">Vega / Vanna</td>
              {pinned.map((s) => (
                <td key={s.id}>
                  {s.analytics.netGreeks.vega.toFixed(0)} / {(s.analytics.netGreeks.vanna ?? 0).toFixed(2)}
                </td>
              ))}
            </tr>
            <tr>
              <td className="muted">Charm / day</td>
              {pinned.map((s) => (
                <td key={s.id}>{(s.analytics.netGreeks.charm ?? 0).toFixed(2)}</td>
              ))}
            </tr>
            <tr>
              <td className="muted">Charges</td>
              {pinned.map((s) => (
                <td key={s.id}>{fmtInr(s.analytics.charges.total)}</td>
              ))}
            </tr>
            <tr>
              <td className="muted">Breakevens</td>
              {pinned.map((s) => (
                <td key={s.id}>{s.analytics.breakevens.map((b) => Math.round(b)).join(', ') || '—'}</td>
              ))}
            </tr>
          </tbody>
        </table>
      </div>
    </div>
  );
}

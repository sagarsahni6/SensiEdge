import { X } from 'lucide-react';
import { getActiveMarket, useAppStore } from '../../store/useAppStore';
import { PayoffChart } from '../charts/PayoffChart';
import { evaluatePortfolioPnlAt } from '../../engine/payoff';
import { calculateStrategyCharges } from '../../engine/charges';
import { fmtInr } from '../utils/format';

const COMPARE_COLORS = ['#10d98a', '#38bdf8', '#fbbf24', '#c084fc'];

export function CompareView() {
  const hub = useAppStore((s) => s.hub);
  const strategies = useAppStore((s) => s.strategies);
  const pinnedIds = useAppStore((s) => s.pinnedStrategyIds);
  const exactMarginById = useAppStore((s) => s.exactMarginByStrategyId);
  const settings = useAppStore((s) => s.settings);
  const togglePin = useAppStore((s) => s.togglePinStrategy);
  const clearPinned = useAppStore((s) => s.clearPinnedStrategies);
  const setActiveTab = useAppStore((s) => s.setActiveTab);

  const market = getActiveMarket(hub);
  const pinned = strategies.filter((s) => pinnedIds.includes(s.id));

  if (pinned.length === 0) {
    return (
      <div className="card empty-state">
        <div style={{ fontWeight: 600 }}>No strategies pinned yet</div>
        <div className="dim" style={{ fontSize: 11 }}>
          Pin 2–4 strategies from <strong>Scan</strong> or <strong>Payoff</strong> to overlay payoff curves &amp; compare Greeks side-by-side.
        </div>
        <button className="btn btn-primary" onClick={() => setActiveTab('scan')}>
          Browse Strategies
        </button>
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
          isLight={settings.theme === 'light'}
        />

        <div className="chip-grid" style={{ marginTop: 8 }}>
          {pinned.map((s, idx) => (
            <span
              key={s.id}
              className="chip active"
              style={{ borderColor: COMPARE_COLORS[idx % COMPARE_COLORS.length], color: COMPARE_COLORS[idx % COMPARE_COLORS.length], display: 'inline-flex', alignItems: 'center', gap: 4 }}
            >
              {s.name}
              <X size={10} onClick={() => togglePin(s.id)} style={{ cursor: 'pointer' }} />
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
                <td key={s.id} className="pos">{s.analytics.isUnlimitedProfit ? '∞' : fmtInr(s.analytics.maxProfit)}</td>
              ))}
            </tr>
            <tr>
              <td className="muted">Max Loss</td>
              {pinned.map((s) => (
                <td key={s.id} className="neg">{s.analytics.isUnlimitedLoss ? '∞' : fmtInr(s.analytics.maxLoss)}</td>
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
              <td className="muted">ROM</td>
              {pinned.map((s) => {
                const ex = exactMarginById[s.id];
                const m = ex?.total ?? s.analytics.margin.estimated;
                const rom = s.analytics.maxProfit !== null && m > 0 ? (s.analytics.maxProfit / m) * 100 : null;
                return <td key={s.id}>{rom !== null ? `${rom.toFixed(1)}%` : '∞'}</td>;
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

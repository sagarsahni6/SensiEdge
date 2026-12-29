import { useState } from 'react';
import { getActiveMarket, useAppStore } from '../../store/useAppStore';
import { computeDaysToExpiry } from '../../engine/dte';
import { buildScenarioMatrix } from '../../engine/scenarios';
import { buildTermStructure } from '../../engine/vol-surface';
import { OiProfileChart } from '../charts/OiProfileChart';
import { IvSkewChart } from '../charts/IvSkewChart';
import { IvTermChart } from '../charts/IvTermChart';
import { fmtInr } from '../utils/format';

export function MatrixView() {
  const hub = useAppStore((s) => s.hub);
  const strategies = useAppStore((s) => s.strategies);
  const selectedStrategyId = useAppStore((s) => s.selectedStrategyId);
  const builderLegs = useAppStore((s) => s.builderLegs);
  const settings = useAppStore((s) => s.settings);
  const filters = useAppStore((s) => s.filters);
  const [oiMode, setOiMode] = useState<'oi' | 'change'>('oi');

  const market = getActiveMarket(hub);
  if (!market) {
    return <div className="card empty-state">Waiting for Sensibull data...</div>;
  }

  const primaryExp = filters.primaryExpiry ?? market.selectedExpiry ?? Object.keys(market.chains).sort()[0];
  const chain = primaryExp ? market.chains[primaryExp] : undefined;
  const spotRef = market.spotPrice?.value ?? chain?.futurePrice ?? 0;

  const sameSym = (legs: typeof builderLegs) =>
    legs.length > 0 && legs.every((l) => l.underlying.toUpperCase() === market.underlying.toUpperCase());
  const selectedStrat = strategies.find((s) => s.id === selectedStrategyId);
  const activeLegs =
    selectedStrat && sameSym(selectedStrat.legs)
      ? selectedStrat.legs
      : sameSym(builderLegs)
        ? builderLegs
        : strategies[0] && sameSym(strategies[0].legs)
          ? strategies[0].legs
          : [];

  const targetDateIso = filters.targetDateIso ?? primaryExp ?? new Date().toISOString().slice(0, 10);
  const matrix =
    activeLegs.length > 0 && spotRef > 0
      ? buildScenarioMatrix(
          activeLegs,
          spotRef,
          targetDateIso,
          settings.pricing,
          settings.charges,
          [-5, -3, -2, -1, 0, 1, 2, 3, 5],
          [-5, -2, 0, 2, 5],
          market.chains,
        )
      : null;

  const term = buildTermStructure(market.chains, (exp) =>
    computeDaysToExpiry(exp, Date.now(), settings.pricing.dayCountBasis),
  );

  const maxAbs = matrix
    ? Math.max(1, ...matrix.cells.flat().map((v) => Math.abs(v)))
    : 1;

  return (
    <div style={{ display: 'flex', flexDirection: 'column', gap: 10 }}>
      <div className="card">
        <div className="card-title">
          <span>Spot × IV Scenario Matrix ({targetDateIso})</span>
        </div>
        {matrix ? (
          <div style={{ overflowX: 'auto' }}>
            <table className="matrix-table mono">
              <thead>
                <tr>
                  <th style={{ textAlign: 'left' }}>IV \ Spot</th>
                  {matrix.spotShiftsPct.map((pct, i) => (
                    <th key={pct}>
                      {pct >= 0 ? `+${pct}%` : `${pct}%`}
                      <div className="dim" style={{ fontSize: 9 }}>{Math.round(matrix.spotPrices[i])}</div>
                    </th>
                  ))}
                </tr>
              </thead>
              <tbody>
                {matrix.ivShiftsPts.map((ivShift, r) => (
                  <tr key={ivShift}>
                    <td style={{ textAlign: 'left', fontWeight: 700 }}>
                      {ivShift >= 0 ? `+${ivShift}` : ivShift} IV
                    </td>
                    {matrix.cells[r].map((val, c) => {
                      const intensity = Math.min(0.65, Math.abs(val) / maxAbs);
                      const bg =
                        val >= 0
                          ? `rgba(16, 217, 138, ${0.12 + intensity * 0.45})`
                          : `rgba(248, 113, 113, ${0.12 + intensity * 0.45})`;
                      return (
                        <td key={c} style={{ background: bg }}>
                          {fmtInr(val, true)}
                        </td>
                      );
                    })}
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        ) : (
          <div className="muted" style={{ fontSize: 11 }}>
            Generate or build a strategy to populate the P&L shock heatmap.
          </div>
        )}
      </div>

      <div className="card">
        <div className="card-title">
          <span>OI Profile ({market.underlying})</span>
          <div style={{ display: 'flex', gap: 4 }}>
            <button className={`chip ${oiMode === 'oi' ? 'active' : ''}`} onClick={() => setOiMode('oi')}>
              Total OI
            </button>
            <button className={`chip ${oiMode === 'change' ? 'active' : ''}`} onClick={() => setOiMode('change')}>
              OI Change
            </button>
          </div>
        </div>
        <OiProfileChart data={market.oiProfile} spot={spotRef} mode={oiMode} height={220} />
      </div>

      <div className="card">
        <div className="card-title"><span>IV Smile / Skew</span></div>
        <IvSkewChart chain={chain} spot={spotRef} height={200} />
      </div>

      <div className="card">
        <div className="card-title">
          <span>IV Term Structure</span>
          <span className={`tag ${term.regime === 'CONTANGO' ? 'bull' : term.regime === 'BACKWARDATION' ? 'bear' : 'warn'}`}>
            {term.regime}
            {term.slopePts !== null ? ` (${term.slopePts >= 0 ? '+' : ''}${term.slopePts.toFixed(1)}%)` : ''}
          </span>
        </div>
        <IvTermChart term={term} height={175} />
      </div>
    </div>
  );
}

import { useMemo, useState } from 'react';
import { Target } from 'lucide-react';
import { getActiveMarket, useAppStore } from '../../store/useAppStore';
import { DEFAULT_TARGET_SPEC, solveTargetSpec, type SolverCandidate } from '../../engine/target-solver';
import { fmtInr } from '../utils/format';

function CandidateRow({ c, capital }: { c: SolverCandidate; capital: number }) {
  const a = c.strategy.analytics;
  return (
    <div style={{ fontSize: 10.5, padding: '5px 0', borderTop: '1px solid var(--border)' }}>
      <div style={{ display: 'flex', justifyContent: 'space-between', gap: 6, flexWrap: 'wrap' }}>
        <strong>{c.strategy.name}</strong>
        <span className="mono">
          POP {c.popPct.toFixed(0)}% • profit{' '}
          {c.maxProfitPctCapital === null ? '∞' : `+${c.maxProfitPctCapital.toFixed(1)}% capital`}
          {c.maxProfitPctMargin !== null && ` (+${c.maxProfitPctMargin.toFixed(1)}% margin)`} • loss −
          {c.maxLossPctCapital.toFixed(1)}% capital
        </span>
      </div>
      <div className="dim mono" style={{ fontSize: 9.5 }}>
        Max P {a.isUnlimitedProfit ? '∞' : fmtInr((a.maxProfit ?? 0) * c.lotsNeeded)} / Max L {fmtInr((a.maxLoss ?? 0) * c.lotsNeeded)} on ₹{capital.toLocaleString('en-IN')} • EV {fmtInr(a.expectedValue)} • {a.execution?.label ?? ''}
        {c.shortfall.length > 0 && <span className="neg"> • {c.shortfall.join('; ')}</span>}
      </div>
    </div>
  );
}

export function SolverView() {
  const hub = useAppStore((s) => s.hub);
  const filters = useAppStore((s) => s.filters);
  const settings = useAppStore((s) => s.settings);
  const sizingConfig = useAppStore((s) => s.sizingConfig);
  const [capital, setCapital] = useState(DEFAULT_TARGET_SPEC.capital);
  const [maxLossPct, setMaxLossPct] = useState(DEFAULT_TARGET_SPEC.maxLossPctCapital);
  const [targetPct, setTargetPct] = useState(DEFAULT_TARGET_SPEC.targetProfitPctCapital);
  const [popFloor, setPopFloor] = useState(DEFAULT_TARGET_SPEC.popFloorPct);
  const [ran, setRan] = useState(0);

  const market = getActiveMarket(hub);
  const result = useMemo(() => {
    if (!market || ran === 0) return null;
    return solveTargetSpec({
      market,
      baseFilters: {
        ...filters,
        freshnessMaxAgeSec: settings.profit.freshnessMaxAgeSec,
        maxSpreadPct: settings.profit.maxSpreadPct,
        maxQuoteAgeSec: settings.profit.maxQuoteAgeSec,
      },
      pricing: settings.pricing,
      charges: settings.charges,
      margin: settings.margin,
      spec: { capital, maxLossPctCapital: maxLossPct, targetProfitPctCapital: targetPct, popFloorPct: popFloor },
    });
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [ran]);

  return (
    <div className="card">
      <div className="card-title">
        <span style={{ display: 'inline-flex', alignItems: 'center', gap: 5 }}>
          <Target size={13} aria-hidden="true" /> Target-Spec Solver {market ? `(${market.underlying})` : ''}
        </span>
      </div>
      <div className="dim" style={{ fontSize: 10.5 }}>
        Defined-risk search for your spec. % on <strong>capital</strong> first, margin second; POP (risk-neutral) beside every payoff.
        1-base-lot lock preserved — anything needing more lots is flagged, not applied. Sizing capital currently ₹{sizingConfig.accountCapital.toLocaleString('en-IN')}.
      </div>
      <div className="grid-2" style={{ marginTop: 8 }}>
        <div className="field"><label>Capital (₹)</label>
          <input type="number" value={capital} onChange={(e) => setCapital(Math.max(1000, Number(e.target.value) || 0))} /></div>
        <div className="field"><label>Max loss % of capital</label>
          <input type="number" step="0.5" value={maxLossPct} onChange={(e) => setMaxLossPct(Math.max(0.1, Number(e.target.value) || 0))} /></div>
        <div className="field"><label>Target profit % of capital</label>
          <input type="number" step="0.5" value={targetPct} onChange={(e) => setTargetPct(Math.max(0.1, Number(e.target.value) || 0))} /></div>
        <div className="field"><label>POP floor %</label>
          <input type="number" step="5" value={popFloor} onChange={(e) => setPopFloor(Math.min(95, Math.max(0, Number(e.target.value) || 0)))} /></div>
      </div>
      <button className="btn btn-primary" style={{ marginTop: 8 }} disabled={!market} onClick={() => setRan((r) => r + 1)}>
        Solve {market ? `on ${market.underlying}` : '(load a chain first)'}
      </button>
      {result && (
        <div style={{ marginTop: 8 }}>
          <div className="alert-row"><span>{result.note}</span></div>
          {result.feasible.length > 0 && (
            <>
              <div style={{ fontWeight: 700, fontSize: 11, marginTop: 8 }}>Meets spec ({result.feasible.length})</div>
              {result.feasible.slice(0, 8).map((c) => <CandidateRow key={c.strategy.id} c={c} capital={capital} />)}
            </>
          )}
          {result.feasible.length === 0 && result.closest && (
            <>
              <div style={{ fontWeight: 700, fontSize: 11, marginTop: 8 }}>Closest feasible</div>
              <CandidateRow c={result.closest} capital={capital} />
            </>
          )}
          <div style={{ fontWeight: 700, fontSize: 11, marginTop: 8 }}>Pareto frontier (POP vs profit% vs loss%)</div>
          {result.pareto.map((c) => <CandidateRow key={`p-${c.strategy.id}`} c={c} capital={capital} />)}
        </div>
      )}
    </div>
  );
}

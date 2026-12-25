import { getActiveMarket, useAppStore } from '../../store/useAppStore';
import { analyzeMarketBias } from '../../engine/bias';
import { fmtCompactIn } from '../utils/format';

export function BiasPanel() {
  const hub = useAppStore((s) => s.hub);
  const filters = useAppStore((s) => s.filters);
  const market = getActiveMarket(hub);
  if (!market) return null;

  const bias = analyzeMarketBias(market, filters.primaryExpiry);
  const dirClass = bias.direction === 'BULLISH' ? 'bull' : bias.direction === 'BEARISH' ? 'bear' : 'warn';

  return (
    <div className="card">
      <div className="card-title">
        <span>Auto-Bias & OI Confluence</span>
        <span className={`tag ${dirClass}`}>
          {bias.direction} • {bias.confidence}%
        </span>
      </div>

      <div className="grid-3 mono" style={{ marginBottom: 8 }}>
        <div className="kpi-tile accent-bear">
          <span className="kpi-label">Call Wall</span>
          <strong className="neg">{bias.callWallStrike ?? '—'}</strong>
          <span className="dim" style={{ fontSize: 9.5 }}>{fmtCompactIn(bias.callWallOi)}</span>
        </div>
        <div className="kpi-tile accent-bull">
          <span className="kpi-label">Put Wall</span>
          <strong className="pos">{bias.putWallStrike ?? '—'}</strong>
          <span className="dim" style={{ fontSize: 9.5 }}>{fmtCompactIn(bias.putWallOi)}</span>
        </div>
        <div className="kpi-tile accent-warn">
          <span className="kpi-label">Vol Regime</span>
          <strong>{bias.volRegime.replace('_IV', '')}</strong>
          <span className="dim" style={{ fontSize: 9.5 }}>
            IV {bias.atmIvPct ? `${bias.atmIvPct.toFixed(1)}%` : '—'}
          </span>
        </div>
      </div>

      <div className="chip-grid">
        {bias.signals.map((sig) => (
          <span
            key={sig.label}
            className={`tag ${sig.lean === 'BULL' ? 'bull' : sig.lean === 'BEAR' ? 'bear' : sig.lean === 'VOL' ? 'warn' : ''}`}
          >
            {sig.label}: {sig.value}
          </span>
        ))}
      </div>
    </div>
  );
}

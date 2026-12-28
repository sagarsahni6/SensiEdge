import { RefreshCw, ArrowRight, Pin } from 'lucide-react';
import { getActiveMarket, useAppStore } from '../../store/useAppStore';
import { fmtInr } from '../utils/format';
import { deriveFactors, timestampWithAge, type EnrichedStrategy } from '../utils/opportunities';

export function StrategyList() {
  const hub = useAppStore((s) => s.hub);
  const strategies = useAppStore((s) => s.strategies);
  const selectedStrategyId = useAppStore((s) => s.selectedStrategyId);
  const pinnedIds = useAppStore((s) => s.pinnedStrategyIds);
  const evaluatedCount = useAppStore((s) => s.evaluatedCount);
  const filteredOutCount = useAppStore((s) => s.filteredOutCount);
  const lastScanTickCount = useAppStore((s) => s.lastScanTickCount);
  const settings = useAppStore((s) => s.settings);
  const selectStrategy = useAppStore((s) => s.selectStrategy);
  const togglePinStrategy = useAppStore((s) => s.togglePinStrategy);
  const runGeneration = useAppStore((s) => s.runGeneration);
  const updateSettings = useAppStore((s) => s.updateSettings);
  const loadStrategyIntoBuilder = useAppStore((s) => s.loadStrategyIntoBuilder);

  const market = getActiveMarket(hub);
  const ticksSinceScan = market ? Math.max(0, market.tickCount - lastScanTickCount) : 0;

  return (
    <div style={{ display: 'flex', flexDirection: 'column', gap: 8 }}>
      <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', gap: 6, flexWrap: 'wrap' }}>
        <div className="muted" style={{ fontSize: 11 }}>
          {strategies.length > 0 ? (
            <>
              Top <strong>{strategies.length}</strong> ranked ({evaluatedCount} scanned, {filteredOutCount} filtered)
            </>
          ) : (
            'Click Generate & Rank Strategies'
          )}
        </div>

        <div style={{ display: 'flex', alignItems: 'center', gap: 4 }}>
          {ticksSinceScan > 0 && strategies.length > 0 && (
            <span className="tag warn" title="List is frozen while live metrics tick">
              {ticksSinceScan} ticks since scan
            </span>
          )}
          <label htmlFor="strategy-auto-refresh" className="dim" style={{ fontSize: 10 }}>Auto-refresh</label>
          <select
            id="strategy-auto-refresh"
            aria-label="Auto-refresh interval"
            value={settings.autoRefreshSec}
            onChange={(e) => updateSettings({ autoRefreshSec: Number(e.target.value) as 0 | 15 | 30 })}
            style={{ fontSize: 10, padding: '2px 4px' }}
            title="Optional auto-refresh interval"
          >
            <option value={0}>Frozen</option>
            <option value={15}>Auto 15s</option>
            <option value={30}>Auto 30s</option>
          </select>
          <button className="btn btn-xs" onClick={runGeneration} title="Re-rank strategies now">
            <RefreshCw size={11} /> Regenerate
          </button>
        </div>
      </div>

      {strategies.length === 0 ? (
        <div className="card empty-state">
          <div style={{ fontWeight: 600 }}>No strategies generated yet</div>
          <div className="dim" style={{ fontSize: 11 }}>
            Configure your view or pick a Playbook above, then scan open Sensibull data.
          </div>
          <button className="btn btn-primary" onClick={runGeneration}>
            <RefreshCw size={12} aria-hidden="true" /> Generate &amp; Rank Strategies
          </button>
        </div>
      ) : (
        strategies.map((s) => {
          const isSel = s.id === selectedStrategyId;
          const isPinned = pinnedIds.includes(s.id);
          const a = s.analytics;
          const scoreCls = s.score.total >= 70 ? '' : s.score.total >= 55 ? 'mid' : 'low';
          return (
            <div key={s.id} className={`strategy-card ${isSel ? 'selected' : ''}`}>
              <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'flex-start', gap: 8 }}>
                <div style={{ minWidth: 0 }}>
                  <button type="button" className="btn btn-xs" style={{ fontWeight: 700, fontSize: 12.5 }}
                    aria-label={`View ${s.name} detail`} onClick={() => selectStrategy(s.id, true)}>
                    {s.name}
                  </button>
                  <div className="dim" style={{ fontSize: 9.5 }}>generated {timestampWithAge(s.generatedAt)}</div>
                  <div style={{ display: 'flex', gap: 4, marginTop: 3, flexWrap: 'wrap' }}>
                    <span className={`tag ${s.category === 'BULLISH' ? 'bull' : s.category === 'BEARISH' ? 'bear' : 'warn'}`}>
                      {s.category}
                    </span>
                    <span className="tag">{s.legs.length} legs</span>
                    <span className="tag info">{a.popModel}</span>
                    <span className="tag">{a.margin.source}</span>
                  </div>
                </div>
                <div style={{ display: 'flex', alignItems: 'center', gap: 4 }}>
                  <button
                    className={`btn btn-icon ${isPinned ? 'btn-primary' : ''}`}
                    style={{ width: 24, height: 24 }}
                    aria-label={isPinned ? `Unpin ${s.name}` : `Pin ${s.name} for comparison`}
                    aria-pressed={isPinned}
                    onClick={(e) => {
                      e.stopPropagation();
                      togglePinStrategy(s.id);
                    }}
                    title="Pin to Compare (max 4)"
                  >
                    <Pin size={11} aria-hidden="true" />
                  </button>
                  <div className={`score-badge mono ${scoreCls}`} title={(() => { const f = deriveFactors(s as EnrichedStrategy); const fmt = (v: number | null) => (v === null ? 'unavailable' : v.toFixed(0)); return `Balanced factors — POP ${fmt(f.pop)}, R:R ${fmt(f.rewardRisk)}, EV ${fmt(f.expectedValue)}, ROI ${fmt(f.roi)}, Regime ${fmt(f.regimeFit)}, Liquidity ${fmt(f.liquidity)}, History ${fmt(f.historicalAccuracy)}`; })()}>
                    {s.score.total.toFixed(0)}
                  </div>
                </div>
              </div>

              <div className="grid-3 mono" style={{ fontSize: 10 }}>
                <div>
                  <div className="dim">Max P / L</div>
                  <div>
                    <span className="pos">{a.isUnlimitedProfit ? 'Unlimited' : fmtInr(a.maxProfit)}</span>
                    {' / '}
                    <span className="neg">{a.isUnlimitedLoss ? 'Undefined' : fmtInr(a.maxLoss)}</span>
                  </div>
                </div>
                <div>
                  <div className="dim">POP / R:R</div>
                  <div>
                    <strong>{a.popPct.toFixed(1)}%</strong>
                    {' / '}
                    {a.riskReward !== null ? a.riskReward.toFixed(2) : a.isUnlimitedLoss ? 'Undefined' : '—'}
                  </div>
                </div>
                <div>
                  <div className="dim">Margin / ROI</div>
                  <div>
                    {fmtInr(a.margin.estimated)}
                    {' / '}
                    <span className="pos">{a.romPct !== null ? `${a.romPct.toFixed(1)}%` : '—'}</span>
                  </div>
                </div>
              </div>

              <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', fontSize: 10 }}>
                <span className="muted" title={s.rationale} style={{ overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap', maxWidth: '72%', minWidth: 0 }}>
                  {s.rationale}
                </span>
                <button
                  className="btn btn-xs"
                  onClick={(e) => {
                    e.stopPropagation();
                    loadStrategyIntoBuilder(s.name, s.legs);
                  }}
                >
                  Edit <ArrowRight size={10} aria-hidden="true" />
                </button>
              </div>
            </div>
          );
        })
      )}
    </div>
  );
}

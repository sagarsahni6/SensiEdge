import { useEffect, useMemo, useState } from 'react';
import { AlertTriangle, CalendarPlus, ExternalLink, Sparkles, Trash2, Wrench, Zap } from 'lucide-react';
import { getActiveMarket, useAppStore } from '../../store/useAppStore';
import { openInSensibullBuilder } from '../../exports/builder-bridge';
import { fmtInr } from '../utils/format';
import { entryFromRecommendation } from '../../engine/journal';
import { ensurePages } from '../auto-open-client';
import {
  rerankOpportunities,
  rewardRiskLabel,
  timestampWithAge,
  type OpportunityRow,
} from '../utils/opportunities';
import { generateOpportunities } from './DashboardView';

/**
 * Auto Brief: top balanced opportunities for the focused symbol, drawn
 * from the same dashboard evaluation. Decision-support only — POP, R:R,
 * EV, ROI and max loss (display only) with timestamps; no sizing, no
 * exit plan, no verdict gate hiding candidates.
 */
export function AutoSuggestView() {
  const hub = useAppStore((s) => s.hub);
  const settings = useAppStore((s) => s.settings);
  const watchlist = useAppStore((s) => s.watchlist);
  const weights = useAppStore((s) => s.filters.weights);
  const opportunities = useAppStore((s) => s.opportunities);
  const setOpportunities = useAppStore((s) => s.setOpportunities);
  const addEventFlag = useAppStore((s) => s.addEventFlag);
  const removeEventFlag = useAppStore((s) => s.removeEventFlag);
  const setActiveUnderlying = useAppStore((s) => s.setActiveUnderlying);
  const setActiveTab = useAppStore((s) => s.setActiveTab);
  const loadStrategyIntoBuilder = useAppStore((s) => s.loadStrategyIntoBuilder);
  const selectOpportunity = useAppStore((s) => s.selectOpportunity);
  const setToast = useAppStore((s) => s.setToast);

  const [showEvents, setShowEvents] = useState(false);
  const [evSymbol, setEvSymbol] = useState('NIFTY');
  const [evLabel, setEvLabel] = useState('');
  const [evDate, setEvDate] = useState(new Date().toISOString().slice(0, 10));
  const [evSeverity, setEvSeverity] = useState<'HIGH' | 'MEDIUM'>('HIGH');

  const market = getActiveMarket(hub);
  const symbol = market?.underlying;
  const hubLoaded = hub ? Object.keys(hub.underlyings).length : 0;

  useEffect(() => {
    if (hubLoaded === 0) void ensurePages({ trigger: 'auto' });
  }, [hubLoaded]);

  // Evaluate once when hub data exists but the dashboard has not run yet.
  useEffect(() => {
    if (hubLoaded > 0 && opportunities.length === 0) {
      const { rows, generatedAt } = generateOpportunities();
      if (rows.length > 0) setOpportunities(rows, generatedAt);
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [hubLoaded]);

  const ranked = useMemo(() => rerankOpportunities(opportunities, weights), [opportunities, weights]);
  const focused = useMemo(
    () => (symbol ? ranked.filter((r) => r.symbol === symbol) : []),
    [ranked, symbol],
  );
  const recommendations = (focused.length > 0 ? focused : ranked).slice(0, 4);
  const bestIndex = ranked.find((r) => watchlist.indices.includes(r.symbol)) ?? null;
  const bestStock = ranked.find((r) => !watchlist.indices.includes(r.symbol)) ?? null;

  // Log recommendations to expectancy journal (worker dedupes by daily key).
  const recKey = recommendations.map((r) => r.id).join('|');
  useEffect(() => {
    if (recommendations.length === 0) return;
    const entries = recommendations.map((rec) =>
      entryFromRecommendation({
        symbol: rec.symbol,
        strategy: rec.strategy,
        profile: rec.winnerCategories[0] ?? 'balanced',
        regime: rec.regimeLabel,
        ivp: null,
        spot: rec.strategy.analytics.spotRef,
        ts: rec.generatedAt,
      }),
    );
    try {
      chrome.runtime?.sendMessage?.({ type: 'LOG_JOURNAL', entries });
    } catch { /* outside extension */ }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [recKey]);

  if (!market || recommendations.length === 0) {
    return (
      <div className="card empty-state">
        <div className="empty-icon"><Sparkles size={18} aria-hidden="true" /></div>
        <div style={{ fontWeight: 600 }}>Ready for Daily Brief</div>
        <div className="dim" style={{ fontSize: 11 }}>
          Open a Sensibull Option Chain tab or start the scanner to evaluate the
          configured universe ({watchlist.indices.length} indices + {watchlist.stocks.length} stocks).
          No candidates are fabricated when data is missing.
        </div>
        <div style={{ display: 'flex', gap: 6, flexWrap: 'wrap', justifyContent: 'center' }}>
          <button className="btn btn-primary" onClick={() => {
            void ensurePages({ trigger: 'scan', waitForLiveMs: 15_000, toast: true });
            setActiveTab('dashboard');
          }}>
            Open Live Dashboard
          </button>
          <button className="btn" onClick={() => void ensurePages({ trigger: 'manual', manual: true, toast: true })}>
            Open missing now
          </button>
        </div>
      </div>
    );
  }

  const handleAddEvent = () => {
    if (!evLabel.trim() || !evDate) return;
    addEventFlag({
      id: `evt-${Date.now()}`,
      symbol: evSymbol.trim().toUpperCase() || 'ALL',
      label: evLabel.trim(),
      dateIso: evDate,
      severity: evSeverity,
      skipNakedShortVol: evSeverity === 'HIGH',
    });
    setEvLabel('');
    setToast('Added Event Risk flag.');
  };

  const handlePush = async (rec: OpportunityRow) => {
    const first = await openInSensibullBuilder(
      rec.strategy.name, rec.symbol, rec.strategy.legs, rec.strategy.analytics, rec.strategy.rationale,
      { dataUpdatedAt: rec.dataUpdatedAt, freshnessMaxAgeSec: settings.profit.freshnessMaxAgeSec },
    );
    if (first.needsStaleAck) {
      if (window.confirm(`${first.warning}\n\nOpen Sensibull Builder anyway (manual hand-off, no order placed)?`)) {
        const second = await openInSensibullBuilder(
          rec.strategy.name, rec.symbol, rec.strategy.legs, rec.strategy.analytics, rec.strategy.rationale,
          {
            dataUpdatedAt: rec.dataUpdatedAt,
            freshnessMaxAgeSec: settings.profit.freshnessMaxAgeSec,
            acknowledgeStale: true,
          },
        );
        setToast(second.message);
      }
      return;
    }
    setToast(first.message);
  };

  const symbolTile = (label: string, row: OpportunityRow | null, empty: string) => (
    <button
      type="button"
      className="kpi-tile clickable"
      style={{ textAlign: 'left', font: 'inherit', color: 'var(--text)' }}
      disabled={!row}
      aria-label={row ? `Focus ${row.symbol}` : `${label}: ${empty}`}
      onClick={() => row && setActiveUnderlying(row.symbol)}
    >
      <span className="kpi-label">{label}</span>
      <strong style={{ fontSize: 13 }}>
        {row ? `${row.symbol} (${row.breakdown.total.toFixed(0)})` : '—'}
      </strong>
      <span className="dim" style={{ fontSize: 9.5 }}>{row ? row.regimeLabel : empty}</span>
    </button>
  );

  return (
    <div style={{ display: 'flex', flexDirection: 'column', gap: 10 }}>
      <div className="card">
        <div className="card-title">
          <span style={{ display: 'inline-flex', alignItems: 'center', gap: 5 }}>
            <Sparkles size={13} aria-hidden="true" /> Daily Brief ({symbol})
          </span>
          <span className="tag">Decision support</span>
        </div>
        <div className="grid-2 mono" style={{ marginBottom: 8, gap: 6 }}>
          {symbolTile('Best Index', bestIndex, 'Run scanner')}
          {symbolTile('Best F&O Stock', bestStock, 'Scan configured stocks')}
        </div>
        <div style={{ display: 'flex', gap: 5, marginTop: 8, flexWrap: 'wrap' }}>
          <button className="btn btn-xs btn-primary" onClick={() => setActiveTab('dashboard')}>
            Live Dashboard ({ranked.length} evaluated)
          </button>
          <button className="btn btn-xs" onClick={() => setActiveTab('blast')}>
            <Zap size={11} aria-hidden="true" /> Gamma Blast View
          </button>
          <button className="btn btn-xs" aria-expanded={showEvents} onClick={() => setShowEvents((v) => !v)}>
            <CalendarPlus size={11} aria-hidden="true" /> Events ({watchlist.eventFlags.length})
          </button>
        </div>
        {showEvents && (
          <div style={{ marginTop: 8, paddingTop: 8, borderTop: '1px solid var(--border)' }}>
            <div className="grid-2" style={{ gap: 4, marginBottom: 4 }}>
              <div className="field">
                <label htmlFor="event-symbol">Symbol / ALL</label>
                <input id="event-symbol" value={evSymbol} onChange={(e) => setEvSymbol(e.target.value)} />
              </div>
              <div className="field">
                <label htmlFor="event-date">Date</label>
                <input id="event-date" type="date" value={evDate} onChange={(e) => setEvDate(e.target.value)} />
              </div>
              <div className="field">
                <label htmlFor="event-label">Event</label>
                <input id="event-label" value={evLabel} onChange={(e) => setEvLabel(e.target.value)} placeholder="Q3 Earnings / RBI MPC" />
              </div>
              <div className="field">
                <label htmlFor="event-severity">Severity</label>
                <select id="event-severity" value={evSeverity} onChange={(e) => setEvSeverity(e.target.value as 'HIGH' | 'MEDIUM')}>
                  <option value="HIGH">HIGH (warn on naked short vol)</option>
                  <option value="MEDIUM">MEDIUM (warn)</option>
                </select>
              </div>
            </div>
            <button className="btn btn-xs btn-primary" onClick={handleAddEvent}>Add Event Flag</button>
            {watchlist.eventFlags.map((f) => (
              <div key={f.id} style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', fontSize: 10, marginTop: 4 }}>
                <span>
                  <span className={`tag ${f.severity === 'HIGH' ? 'bear' : 'warn'}`}>{f.symbol}</span> {f.label} ({f.dateIso})
                </span>
                <button className="btn btn-xs btn-danger" aria-label={`Remove event ${f.label}`} onClick={() => removeEventFlag(f.id)}>
                  <Trash2 size={9} aria-hidden="true" />
                </button>
              </div>
            ))}
          </div>
        )}
      </div>

      {recommendations.map((rec) => {
        const a = rec.strategy.analytics;
        const roi = a.roiPct ?? a.romPct;
        return (
          <div key={rec.id} className="card" style={{ display: 'flex', flexDirection: 'column', gap: 6 }}>
            <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'flex-start', gap: 6 }}>
              <div>
                <span className="tag bull" style={{ marginBottom: 3, display: 'inline-block' }}>
                  {rec.winnerCategories[0] ?? rec.regimeLabel}
                </span>
                <div style={{ fontWeight: 700, fontSize: 12 }}>{rec.symbol} — {rec.strategy.name}</div>
                <div className="dim" style={{ fontSize: 10 }}>
                  {rec.expiry} • generated {timestampWithAge(rec.generatedAt)} • data {timestampWithAge(rec.dataUpdatedAt)}
                  {rec.stale ? ' • STALE' : ''}
                  {a.isUnlimitedLoss ? ' • UNDEFINED RISK' : ''}
                </div>
              </div>
              <div className="score-badge mono" aria-label={`Balanced score ${rec.breakdown.total.toFixed(0)}`}>
                {rec.breakdown.total.toFixed(0)}
              </div>
            </div>
            <div className="grid-3 mono" style={{ fontSize: 10 }}>
              <div>
                <div className="dim">Max P / L (display)</div>
                <div>
                  <span className="pos">{a.isUnlimitedProfit ? 'Unlimited' : fmtInr(a.maxProfit)}</span> /{' '}
                  <span className="neg">{a.isUnlimitedLoss ? 'Undefined' : fmtInr(a.maxLoss)}</span>
                </div>
              </div>
              <div>
                <div className="dim">POP ({a.popModelLabel ?? a.popModel})</div>
                <strong>{a.popPct.toFixed(1)}%</strong>
              </div>
              <div>
                <div className="dim">R:R / EV / ROI</div>
                <strong>
                  {rewardRiskLabel(rec)} / {fmtInr(a.expectedValue, true)} /{' '}
                  {roi === null || roi === undefined ? '—' : `${roi.toFixed(1)}%`}
                </strong>
              </div>
            </div>
            {a.execution && <div className="dim" style={{ fontSize: 9.5 }}>Quote quality: {a.execution.label}</div>}
            {rec.breakdown.notes.length > 0 && (
              <div className="alert-row">
                <AlertTriangle size={11} aria-hidden="true" style={{ flexShrink: 0, marginTop: 1 }} />
                <span>{rec.breakdown.notes[0]}</span>
              </div>
            )}
            <div style={{ display: 'flex', gap: 5, flexWrap: 'wrap' }}>
              <button className="btn btn-xs btn-primary" style={{ flex: 1 }} onClick={() => void handlePush(rec)}>
                <ExternalLink size={10} aria-hidden="true" /> Build in Sensibull (manual)
              </button>
              <button className="btn btn-xs" onClick={() => { selectOpportunity(rec.id); setActiveTab('dashboard'); }}>
                Detail
              </button>
              <button className="btn btn-xs" onClick={() => loadStrategyIntoBuilder(rec.strategy.name, rec.strategy.legs)}>
                <Wrench size={10} aria-hidden="true" /> Edit
              </button>
            </div>
          </div>
        );
      })}
    </div>
  );
}

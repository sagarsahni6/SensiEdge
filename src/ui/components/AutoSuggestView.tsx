import { useEffect, useMemo, useState } from 'react';
import { AlertTriangle, CalendarPlus, ExternalLink, Sparkles, Trash2, Wrench, Zap } from 'lucide-react';
import { getActiveMarket, useAppStore } from '../../store/useAppStore';
import { buildAutoSuggestReport, type StrategyRecommendation } from '../../engine/advisor';
import { openInSensibullBuilder } from '../../exports/builder-bridge';
import type { IntradaySnapshotRow } from '../../types/market';
import { fmtInr } from '../utils/format';
import { entryFromRecommendation, type JournalEntry } from '../../engine/journal';
import { killSwitchGate } from '../../engine/risk-heat';
import { ensurePages } from '../auto-open-client';

export function AutoSuggestView() {
  const hub = useAppStore((s) => s.hub);
  const filters = useAppStore((s) => s.filters);
  const settings = useAppStore((s) => s.settings);
  const sizingConfig = useAppStore((s) => s.sizingConfig);
  const watchlist = useAppStore((s) => s.watchlist);
  const addEventFlag = useAppStore((s) => s.addEventFlag);
  const removeEventFlag = useAppStore((s) => s.removeEventFlag);
  const setActiveUnderlying = useAppStore((s) => s.setActiveUnderlying);
  const setActiveTab = useAppStore((s) => s.setActiveTab);
  const loadStrategyIntoBuilder = useAppStore((s) => s.loadStrategyIntoBuilder);
  const setToast = useAppStore((s) => s.setToast);

  const [showEvents, setShowEvents] = useState(false);
  const [evSymbol, setEvSymbol] = useState('NIFTY');
  const [evLabel, setEvLabel] = useState('');
  const [evDate, setEvDate] = useState(new Date().toISOString().slice(0, 10));
  const [evSeverity, setEvSeverity] = useState<'HIGH' | 'MEDIUM'>('HIGH');
  const [snapMap, setSnapMap] = useState<Record<string, IntradaySnapshotRow[]>>({});
  const [journalEntries, setJournalEntries] = useState<JournalEntry[]>([]);
  useEffect(() => {
    chrome.runtime?.sendMessage?.({ type: 'GET_JOURNAL', limit: 500 }, (resp) => {
      if (resp?.ok && Array.isArray(resp.journalEntries)) setJournalEntries(resp.journalEntries);
    });
  }, []);

  const market = getActiveMarket(hub);
  const symbol = market?.underlying;

  // Auto/Top-5 trigger: ensure important pages when no brief can be built.
  const hubLoaded = hub ? Object.keys(hub.underlyings).length : 0;
  useEffect(() => {
    if (hubLoaded === 0) void ensurePages({ trigger: 'auto' });
  }, [hubLoaded]);

  useEffect(() => {
    if (!symbol) return;
    chrome.runtime.sendMessage({ type: 'GET_SNAPSHOTS', underlying: symbol, limit: 120 }, (resp) => {
      if (resp?.ok && Array.isArray(resp.snapshots)) {
        setSnapMap((prev) => ({ ...prev, [symbol]: resp.snapshots }));
      }
    });
  }, [symbol]);

  const report = useMemo(() => {
    if (!hub) return null;
    return buildAutoSuggestReport(
      hub.underlyings,
      hub.activeUnderlying,
      {
        ...filters,
        freshnessMaxAgeSec: settings.profit.freshnessMaxAgeSec,
        maxSpreadPct: settings.profit.maxSpreadPct,
        maxQuoteAgeSec: settings.profit.maxQuoteAgeSec,
      },
      settings.pricing,
      settings.charges,
      settings.margin,
      sizingConfig,
      watchlist.eventFlags,
      snapMap,
      settings.freezeQtyMap,
      Date.now(),
      journalEntries,
      killSwitchGate(
        { capital: 0, dailyPnl: 0, openPositions: 0, drawdownPct: 0, manuallyPaused: settings.profit.alertsPaused },
        settings.profit,
      ),
    );
  }, [hub, filters, settings, sizingConfig, watchlist.eventFlags, snapMap, journalEntries]);

  // Log recommendations to expectancy journal (server dedupes by daily key).
  useEffect(() => {
    if (!report || report.verdict === 'NO_TRADE' || report.recommendations.length === 0 || !report.opportunity) return;
    const entries = report.recommendations.map((rec) =>
      entryFromRecommendation({
        symbol: report.focusedSymbol,
        strategy: rec.strategy,
        profile: rec.profile,
        regime: report.opportunity?.archetype ?? 'UNKNOWN',
        ivp: report.opportunity?.ivp ?? null,
        spot: report.opportunity?.spot ?? 0,
        ts: report.generatedAt,
      }),
    );
    chrome.runtime?.sendMessage?.({ type: 'LOG_JOURNAL', entries });
  }, [report]);

  if (!report || !report.opportunity) {
    return (
      <div className="card empty-state">
        <div className="empty-icon"><Sparkles size={18} aria-hidden="true" /></div>
        <div style={{ fontWeight: 600 }}>Ready for Daily Trade Brief</div>
        <div className="dim" style={{ fontSize: 11 }}>
          Open a Sensibull Option Chain tab or scan indices and stocks to surface top setups.
        </div>
        <div style={{ display: 'flex', gap: 6, flexWrap: 'wrap', justifyContent: 'center' }}>
          <button className="btn btn-primary" onClick={() => {
            void ensurePages({ trigger: 'scan', waitForLiveMs: 15_000, toast: true });
            setActiveTab('universe');
          }}>
            Open Universe Scanner
          </button>
          <button className="btn" onClick={() => void ensurePages({ trigger: 'manual', manual: true, toast: true })}>
            Open missing now
          </button>
        </div>
      </div>
    );
  }

  const verdictClass =
    report.verdict === 'HIGH_CONVICTION' ? 'bull' : report.verdict === 'NO_TRADE' ? 'bear' : 'warn';
  const verdictStatus =
    report.verdict === 'HIGH_CONVICTION' ? 'status-bull' : report.verdict === 'NO_TRADE' ? 'status-bear' : 'status-warn';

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

  const handlePush = async (rec: StrategyRecommendation) => {
    const res = await openInSensibullBuilder(
      rec.strategy.name,
      rec.strategy.legs[0]?.underlying ?? report.focusedSymbol,
      rec.strategy.legs,
      rec.strategy.analytics,
      rec.thesis.join(' | '),
    );
    setToast(res.message);
  };

  const gb = report.gammaBlast;

  return (
    <div style={{ display: 'flex', flexDirection: 'column', gap: 10 }}>
      {/* Executive Daily Brief Banner */}
      <div className={`card ${verdictStatus}`}>
        <div className="card-title">
          <span style={{ display: 'inline-flex', alignItems: 'center', gap: 5 }}>
            <Sparkles size={13} aria-hidden="true" /> Daily Trade Brief ({report.focusedSymbol})
          </span>
          <span className={`tag ${verdictClass}`}>{report.verdict.replace('_', ' ')}</span>
        </div>

        <div className="grid-2 mono" style={{ marginBottom: 8, gap: 6 }}>
          <div
            className={`kpi-tile accent-bull ${report.bestIndex ? 'clickable' : ''}`}
            onClick={() => report.bestIndex && setActiveUnderlying(report.bestIndex.symbol)}
          >
            <span className="kpi-label">Best Index</span>
            <strong style={{ fontSize: 13 }}>{report.bestIndex ? `${report.bestIndex.symbol} (${report.bestIndex.score})` : '—'}</strong>
            <span className="dim" style={{ fontSize: 9.5 }}>{report.bestIndex?.archetype.replace(/_/g, ' ') ?? 'Run Universe scan'}</span>
          </div>
          <div
            className={`kpi-tile accent-info ${report.bestStock ? 'clickable' : ''}`}
            onClick={() => report.bestStock && setActiveUnderlying(report.bestStock.symbol)}
          >
            <span className="kpi-label">Best F&amp;O Stock</span>
            <strong style={{ fontSize: 13 }}>{report.bestStock ? `${report.bestStock.symbol} (${report.bestStock.score})` : '—'}</strong>
            <span className="dim" style={{ fontSize: 9.5 }}>{report.bestStock?.archetype.replace(/_/g, ' ') ?? 'Scan Top 25 stocks'}</span>
          </div>
        </div>

        {gb && (
          <button
            className="kpi-tile accent-warn clickable"
            style={{ width: '100%', flexDirection: 'row', alignItems: 'center', justifyContent: 'space-between', marginBottom: 7, font: 'inherit', color: 'var(--text)' }}
            onClick={() => setActiveTab('blast')}
          >
            <span style={{ display: 'inline-flex', alignItems: 'center', gap: 6, fontSize: 11 }}>
              <Zap size={13} aria-hidden="true" className={gb.blastScore >= 68 ? 'neg' : 'text-accent'} />
              <span><strong>Gamma Blast:</strong> {gb.phase.replace('_', ' ')} ({gb.direction})</span>
            </span>
            <span className={`tag ${gb.blastScore >= 68 ? 'bear' : gb.blastScore >= 50 ? 'warn' : ''}`}>
              {gb.blastScore}/100
            </span>
          </button>
        )}

        {report.verdictReasons.length > 0 && (
          <div style={{ display: 'flex', flexDirection: 'column', gap: 4, marginTop: 4 }}>
            {report.verdictReasons.map((r, i) => (
              <div key={i} className={`alert-row ${report.verdict === 'NO_TRADE' ? 'bear' : ''}`}>
                <AlertTriangle size={12} aria-hidden="true" style={{ flexShrink: 0, marginTop: 1 }} />
                <span>{r}</span>
              </div>
            ))}
          </div>
        )}

        <div style={{ display: 'flex', gap: 5, marginTop: 8, flexWrap: 'wrap' }}>
          <button className="btn btn-xs btn-primary" onClick={() => {
            void ensurePages({ trigger: 'scan', underlying: report.focusedSymbol });
            setActiveTab('universe');
          }}>
            Scan Indices &amp; Stocks
          </button>
          <button className="btn btn-xs" onClick={() => setActiveTab('blast')}>
            <Zap size={11} /> Gamma Blast View
          </button>
          <button className="btn btn-xs" onClick={() => setShowEvents((v) => !v)}>
            <CalendarPlus size={11} /> Events ({watchlist.eventFlags.length})
          </button>
        </div>

        {showEvents && (
          <div style={{ marginTop: 8, paddingTop: 8, borderTop: '1px solid var(--border)' }}>
            <div className="grid-2" style={{ gap: 4, marginBottom: 4 }}>
              <input value={evSymbol} onChange={(e) => setEvSymbol(e.target.value)} placeholder="Symbol / ALL" />
              <input type="date" value={evDate} onChange={(e) => setEvDate(e.target.value)} />
              <input value={evLabel} onChange={(e) => setEvLabel(e.target.value)} placeholder="Q3 Earnings / RBI MPC" />
              <select value={evSeverity} onChange={(e) => setEvSeverity(e.target.value as 'HIGH' | 'MEDIUM')}>
                <option value="HIGH">HIGH (Block Naked Short)</option>
                <option value="MEDIUM">MEDIUM (Warn)</option>
              </select>
            </div>
            <button className="btn btn-xs btn-primary" onClick={handleAddEvent}>Add Event Flag</button>
            {watchlist.eventFlags.map((f) => (
              <div key={f.id} style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', fontSize: 10, marginTop: 4 }}>
                <span>
                  <span className={`tag ${f.severity === 'HIGH' ? 'bear' : 'warn'}`}>{f.symbol}</span> {f.label} ({f.dateIso})
                </span>
                <button className="btn btn-xs btn-danger" onClick={() => removeEventFlag(f.id)}><Trash2 size={9} /></button>
              </div>
            ))}
          </div>
        )}
      </div>

      {/* 4 Strategy Profile Recommendation Cards */}
      {report.recommendations.map((rec) => {
        const a = rec.strategy.analytics;
        const sz = rec.sizing;
        return (
          <div key={rec.profile} className="card" style={{ display: 'flex', flexDirection: 'column', gap: 6 }}>
            <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'flex-start', gap: 6 }}>
              <div>
                <span className="tag bull" style={{ marginBottom: 3, display: 'inline-block' }}>
                  {rec.profileTitle}
                </span>
                <div style={{ fontWeight: 700, fontSize: 12 }}>{rec.strategy.name}</div>
              </div>
              <div className="score-badge mono">{rec.strategy.score.total.toFixed(0)}</div>
            </div>

            <div className="grid-3 mono" style={{ fontSize: 10 }}>
              <div>
                <div className="dim">Max P / L</div>
                <div>
                  <span className="pos">{a.isUnlimitedProfit ? '∞' : fmtInr(a.maxProfit)}</span> /{' '}
                  <span className="neg">{a.isUnlimitedLoss ? '∞' : fmtInr(a.maxLoss)}</span>
                </div>
              </div>
              <div>
                <div className="dim">POP ({a.popModel})</div>
                <strong>{a.popPct.toFixed(1)}%</strong>
              </div>
              <div>
                <div className="dim">Auto Size</div>
                <strong>{sz.recommendedLots}L</strong>
                {sz.riskOfRuinPct !== null && <span className="dim"> (RoR {sz.riskOfRuinPct.toFixed(0)}%)</span>}
              </div>
            </div>

            {a.execution && (
              <div className="dim" style={{ fontSize: 9.5 }}>Execution: {a.execution.label}</div>
            )}
            <ul className="thesis-list">
              {rec.thesis.map((b, i) => (
                <li key={i}>{b}</li>
              ))}
            </ul>

            <div className="exit-strip mono">
              <span className="pos">TP: {rec.exitPlan.takeProfitLabel} ({fmtInr(rec.exitPlan.takeProfitInr)})</span>
              <span className="neg">SL: {rec.exitPlan.stopLossLabel} ({fmtInr(rec.exitPlan.stopLossInr)})</span>
              <span className="muted">{rec.exitPlan.timeExitLabel}</span>
            </div>

            {sz.warnings.length > 0 && (
              <div className="alert-row">
                <AlertTriangle size={11} aria-hidden="true" style={{ flexShrink: 0, marginTop: 1 }} />
                <span>{sz.warnings[0]}</span>
              </div>
            )}

            <div style={{ display: 'flex', gap: 5 }}>
              <button className="btn btn-xs btn-primary" style={{ flex: 1 }} onClick={() => void handlePush(rec)}>
                <ExternalLink size={10} /> Build in Sensibull
              </button>
              <button
                className="btn btn-xs"
                onClick={() => loadStrategyIntoBuilder(rec.strategy.name, rec.strategy.legs)}
              >
                <Wrench size={10} /> Edit
              </button>
            </div>
          </div>
        );
      })}
    </div>
  );
}

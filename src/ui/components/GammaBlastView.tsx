import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { AlertTriangle, ExternalLink, RefreshCw, Wrench, Zap } from 'lucide-react';
import { getActiveMarket, useAppStore } from '../../store/useAppStore';
import { predictGammaBlast, type BlastSignalLogRow } from '../../engine/gamma-blast';
import { analyzeStrategy } from '../../engine/payoff';
import { openInSensibullBuilder } from '../../exports/builder-bridge';
import type { IntradaySnapshotRow } from '../../types/market';
import { GexChart } from '../charts/GexChart';
import { fmtInr } from '../utils/format';

export function GammaBlastView() {
  const hub = useAppStore((s) => s.hub);
  const settings = useAppStore((s) => s.settings);
  const filters = useAppStore((s) => s.filters);
  const loadStrategyIntoBuilder = useAppStore((s) => s.loadStrategyIntoBuilder);
  const setToast = useAppStore((s) => s.setToast);

  const [snapshots, setSnapshots] = useState<IntradaySnapshotRow[]>([]);
  const [logRows, setLogRows] = useState<BlastSignalLogRow[]>([]);
  const [hitStats, setHitStats] = useState<{ evaluated: number; hits: number; rate: number | null }>({
    evaluated: 0,
    hits: 0,
    rate: null,
  });

  const market = getActiveMarket(hub);
  const symbol = market?.underlying;
  const symbolRef = useRef<string | undefined>(symbol);
  symbolRef.current = symbol;

  const refreshData = useCallback(() => {
    if (!symbol) return;
    const reqSym = symbol;
    try {
      chrome.runtime.sendMessage({ type: 'GET_SNAPSHOTS', underlying: reqSym, limit: 120 }, (r1) => {
        if (chrome.runtime.lastError || symbolRef.current !== reqSym) return;
        if (r1?.ok && Array.isArray(r1.snapshots)) setSnapshots(r1.snapshots);
      });
      chrome.runtime.sendMessage({ type: 'GET_BLAST_SIGNALS', underlying: reqSym, limit: 25 }, (r2) => {
        if (chrome.runtime.lastError || symbolRef.current !== reqSym) return;
        if (r2?.ok) {
          setLogRows(r2.blastRows ?? []);
          setHitStats({
            evaluated: r2.evaluatedCount ?? 0,
            hits: r2.hits ?? 0,
            rate: r2.hitRatePct ?? null,
          });
        }
      });
    } catch { /* outside extension */ }
  }, [symbol]);

  useEffect(() => {
    setSnapshots([]);
    setLogRows([]);
    setHitStats({ evaluated: 0, hits: 0, rate: null });
    refreshData();
  }, [symbol, refreshData]);

  const report = useMemo(() => {
    if (!market) return null;
    return predictGammaBlast(market, snapshots, settings.pricing, settings.charges, settings.margin, {
      primaryExpiry: filters.primaryExpiry,
    });
  }, [market, snapshots, settings, filters.primaryExpiry]);

  // Automatically log PRIMED / TRIGGERED calls (service worker deduplicates per 15m)
  useEffect(() => {
    if (!report) return;
    if (report.phase === 'PRIMED' || report.phase === 'TRIGGERED_UP' || report.phase === 'TRIGGERED_DOWN') {
      chrome.runtime.sendMessage({
        type: 'LOG_BLAST_SIGNAL',
        row: {
          underlying: report.underlying,
          expiry: report.expiry,
          ts: report.generatedAt,
          phase: report.phase,
          direction: report.direction,
          blastScore: report.blastScore,
          spotAtSignal: report.spot,
          projectedMovePts: report.projectedMovePts,
        },
      });
    }
  }, [report?.phase, report?.underlying, report?.expiry]);

  if (!report || !market) {
    return <div className="card empty-state">Load a Sensibull Option Chain tab to run the Gamma Blast Predictor.</div>;
  }

  const phaseClass =
    report.phase === 'TRIGGERED_UP'
      ? 'bull'
      : report.phase === 'TRIGGERED_DOWN'
        ? 'bear'
        : report.phase === 'PRIMED' || report.phase === 'COILING'
          ? 'warn'
          : '';

  const handleBuildPlay = async () => {
    if (!report.suggestedBlastPlay) return;
    const play = report.suggestedBlastPlay;
    const analytics = analyzeStrategy(
      play.legs,
      report.spot,
      market.chains[report.expiry]?.futurePrice || report.spot,
      market.isIndex,
      settings.pricing,
      settings.charges,
      settings.margin,
    );
    const opts = {
      dataUpdatedAt: market.chains[report.expiry]?.updatedAt ?? market.lastUpdatedAt,
      freshnessMaxAgeSec: settings.profit.freshnessMaxAgeSec,
    };
    const first = await openInSensibullBuilder(play.name, report.underlying, play.legs, analytics, play.rationale, opts);
    if (first.needsStaleAck) {
      if (window.confirm(`${first.warning}\n\nOpen Sensibull Builder anyway (manual hand-off, no order placed)?`)) {
        const second = await openInSensibullBuilder(
          play.name,
          report.underlying,
          play.legs,
          analytics,
          play.rationale,
          { ...opts, acknowledgeStale: true },
        );
        setToast(second.message);
      }
      return;
    }
    setToast(first.message);
  };

  return (
    <div style={{ display: 'flex', flexDirection: 'column', gap: 10 }}>
      <div className="card">
        <div className="card-title">
          <span style={{ display: 'inline-flex', alignItems: 'center', gap: 5 }}>
            <Zap size={13} /> Gamma Blast Predictor ({report.underlying})
          </span>
          <div style={{ display: 'flex', gap: 4 }}>
            <span className={`tag ${phaseClass}`}>{report.phase.replace('_', ' ')}</span>
            <button className="btn btn-xs" aria-label="Refresh gamma blast data" onClick={refreshData}><RefreshCw size={10} /></button>
          </div>
        </div>

        <div className="grid-3 mono" style={{ marginBottom: 8 }}>
          <div className="kpi-pill" style={{ flexDirection: 'column', alignItems: 'flex-start', padding: 6 }}>
            <span className="kpi-label">Blast Score</span>
            <strong style={{ fontSize: 16 }}>{report.blastScore}/100</strong>
            <span className="dim" style={{ fontSize: 9 }}>{report.confidenceTier} • {report.dataMode}</span>
          </div>
          <div className="kpi-pill" style={{ flexDirection: 'column', alignItems: 'flex-start', padding: 6 }}>
            <span className="kpi-label">Direction / Move</span>
            <strong className={report.direction === 'UP' ? 'pos' : report.direction === 'DOWN' ? 'neg' : ''}>
              {report.direction}
            </strong>
            <span className="dim" style={{ fontSize: 9 }}>Proj {report.projectedMovePts === null ? 'unavailable' : `±${report.projectedMovePts} pts`}</span>
          </div>
          <div className="kpi-pill" style={{ flexDirection: 'column', alignItems: 'flex-start', padding: 6 }}>
            <span className="kpi-label">Zero-Gamma Flip</span>
            <strong>{report.zeroGammaLevel ?? '—'}</strong>
            <span className="dim" style={{ fontSize: 9 }}>Peak Γ: {report.peakGammaStrike ?? '—'}</span>
          </div>
        </div>

        <div className="grid-2 mono" style={{ fontSize: 10, marginBottom: 8 }}>
          <div className="kpi-pill">UP Trigger: <strong className="pos">{report.triggerLevelUp ?? '—'}</strong></div>
          <div className="kpi-pill">DN Trigger: <strong className="neg">{report.triggerLevelDown ?? '—'}</strong></div>
        </div>

        {/* 6-Factor Confluence Bars */}
        <div style={{ display: 'flex', flexDirection: 'column', gap: 6 }}>
          {report.factors.map((f) => {
            const color = f.score === null ? 'var(--text-dim)' : f.score >= 72 ? 'var(--bull)' : f.score >= 50 ? 'var(--warn)' : 'var(--text-dim)';
            return (
              <div key={f.name} style={{ fontSize: 10.5 }}>
                <div style={{ display: 'flex', justifyContent: 'space-between', marginBottom: 3 }}>
                  <span><strong>{f.name}</strong> <span className="dim">({f.weightPct}%)</span></span>
                  <span className="mono">{f.score === null ? 'unavailable' : `${f.score}/100`}</span>
                </div>
                <div className="meter-track">
                  <div className="meter-fill" style={{ width: `${f.score ?? 0}%`, background: color }} />
                </div>
                <div className="dim" style={{ fontSize: 9.5, marginTop: 1 }}>{f.detail}</div>
              </div>
            );
          })}
        </div>

        {report.suppressionNotes.length > 0 && (
          <div style={{ marginTop: 9, display: 'flex', flexDirection: 'column', gap: 4 }}>
            {report.suppressionNotes.map((n, i) => (
              <div key={i} className="alert-row">
                <AlertTriangle size={11} aria-hidden="true" style={{ flexShrink: 0, marginTop: 1 }} />
                <span>{n}</span>
              </div>
            ))}
          </div>
        )}
      </div>

      <div className="card">
        <div className="card-title">
          <span>Gamma Exposure (GEX) Profile</span>
          <span className="mono muted" style={{ fontSize: 10 }}>
            Net {(report.netGexTotal / 1e7).toFixed(1)}Cr
          </span>
        </div>
        <GexChart
          points={report.gexByStrike}
          spot={report.spot}
          zeroGammaLevel={report.zeroGammaLevel}
          callWall={report.callWallStrike}
          putWall={report.putWallStrike}
          height={210}
        />
      </div>

      {report.suggestedBlastPlay && (
        <div className="card">
          <div className="card-title">
            <span>Auto-Linked Blast Play</span>
            <span className="tag warn">{report.suggestedBlastPlay.targetMovePts} pt move</span>
          </div>
          <div style={{ fontWeight: 700, fontSize: 12 }}>{report.suggestedBlastPlay.name}</div>
          <div className="muted" style={{ fontSize: 10, margin: '4px 0 6px' }}>{report.suggestedBlastPlay.rationale}</div>
          <div className="mono" style={{ fontSize: 10, marginBottom: 6 }}>
            Est Debit: <strong>{fmtInr(report.suggestedBlastPlay.estDebit)}</strong> • Max Loss:{' '}
            <strong className="neg">{fmtInr(report.suggestedBlastPlay.maxLoss)}</strong>
          </div>
          <div style={{ display: 'flex', gap: 5 }}>
            <button className="btn btn-xs btn-primary" style={{ flex: 1 }} onClick={() => void handleBuildPlay()}>
              <ExternalLink size={10} /> Open in Sensibull Builder
            </button>
            <button
              className="btn btn-xs"
              onClick={() => loadStrategyIntoBuilder(report.suggestedBlastPlay!.name, report.suggestedBlastPlay!.legs)}
            >
              <Wrench size={10} /> Edit
            </button>
          </div>
        </div>
      )}

      <div className="card">
        <div className="card-title">
          <span>Signal Log &amp; Empirical Hit-Rate</span>
          <span className="mono" style={{ fontSize: 10 }}>
            {hitStats.rate !== null ? `${hitStats.hits}/${hitStats.evaluated} (${hitStats.rate}%)` : 'Logging signals'}
          </span>
        </div>
        {logRows.length === 0 ? (
          <div className="dim" style={{ fontSize: 10 }}>
            Keep Sensibull open during expiry sessions — every PRIMED / TRIGGERED call logs automatically here to track real hit-rate.
          </div>
        ) : (
          <table className="table mono" style={{ fontSize: 10 }}>
            <thead>
              <tr>
                <th>Time</th>
                <th>Phase</th>
                <th>Dir</th>
                <th>Score</th>
                <th>Outcome</th>
              </tr>
            </thead>
            <tbody>
              {logRows.slice(0, 8).map((r, i) => (
                <tr key={r.id ?? i}>
                  <td>{new Date(r.ts).toLocaleTimeString('en-IN', { hour: '2-digit', minute: '2-digit', hour12: false })}</td>
                  <td>{r.phase.replace('_', ' ')}</td>
                  <td>{r.direction}</td>
                  <td>{r.blastScore}</td>
                  <td>
                    {r.evaluated ? (
                      <span className={r.hit ? 'pos' : 'neg'}>
                        {r.hit ? 'HIT' : 'MISS'} ({r.maxFavMovePts ?? 0}pt)
                      </span>
                    ) : (
                      <span className="dim">Pending</span>
                    )}
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
        )}
      </div>
    </div>
  );
}

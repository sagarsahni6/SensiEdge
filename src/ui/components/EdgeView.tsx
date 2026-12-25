import { useEffect, useMemo, useState } from 'react';
import { Crosshair } from 'lucide-react';
import { getActiveMarket, useAppStore } from '../../store/useAppStore';
import type { IntradaySnapshotRow } from '../../types/market';
import { eventPlaybook, relativeValue, scanMispricing } from '../../engine/edge-scanner';
import { classifyRegime, replaySnapshots, zeroDteReport } from '../../engine/regime';

/**
 * Edge Scanner (Bundle C): mispricing, event/IV-crush, regime + replay,
 * 0DTE, relative value. Unavailable inputs are labelled, never fabricated.
 */
export function EdgeView() {
  const hub = useAppStore((s) => s.hub);
  const watchlist = useAppStore((s) => s.watchlist);
  const market = getActiveMarket(hub);
  const [snapMap, setSnapMap] = useState<Record<string, IntradaySnapshotRow[]>>({});

  const symbols = hub ? Object.keys(hub.underlyings) : [];
  useEffect(() => {
    let alive = true;
    for (const sym of symbols.slice(0, 20)) {
      chrome.runtime?.sendMessage?.(
        { type: 'GET_SNAPSHOTS', underlying: sym, limit: 200 },
        (resp: { ok?: boolean; snapshots?: IntradaySnapshotRow[] } | undefined) => {
          if (alive && resp?.ok && Array.isArray(resp.snapshots)) {
            setSnapMap((prev) => ({ ...prev, [sym]: resp.snapshots as IntradaySnapshotRow[] }));
          }
        },
      );
    }
    return () => { alive = false; };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [symbols.join(',')]);

  const mispricing = useMemo(
    () => (hub ? scanMispricing(hub.underlyings, snapMap) : []),
    [hub, snapMap],
  );
  const relVal = useMemo(
    () => (hub ? relativeValue(hub.underlyings, snapMap) : []),
    [hub, snapMap],
  );
  const regime = market ? classifyRegime(market, snapMap[market.underlying] ?? []) : null;
  const replay = market ? replaySnapshots(market, snapMap[market.underlying] ?? []) : null;
  const event = market ? eventPlaybook(market, watchlist.eventFlags) : null;
  const zero = market ? zeroDteReport(market) : null;

  if (!hub || symbols.length === 0) {
    return (
      <div className="card">
        <div className="card-title"><Crosshair size={13} /> Edge Scanner</div>
        <div className="text-muted" style={{ fontSize: 11 }}>
          No chains loaded. Open Sensibull tabs or run Universe scan first.
        </div>
      </div>
    );
  }

  return (
    <div style={{ display: 'flex', flexDirection: 'column', gap: 10 }}>
      <div className="card">
        <div className="card-title"><Crosshair size={13} /> Mispricing Scanner (ranked by vol edge)</div>
        <table className="data-table">
          <thead>
            <tr><th>Symbol</th><th>ATM IV</th><th>RV</th><th>IV−RV</th><th>IVP</th><th>Skew</th><th>Term</th><th>Parity</th><th>Score</th></tr>
          </thead>
          <tbody>
            {mispricing.slice(0, 15).map((r) => (
              <tr key={r.symbol} title={`${r.skewLabel}; ${r.termLabel}; ${r.parityLabel}; ${r.notes.join(' ')}`}>
                <td><strong>{r.symbol}</strong></td>
                <td className="mono">{r.atmIvPct ?? '—'}</td>
                <td className="mono">{r.realisedVolPct ?? 'n/a'}</td>
                <td className="mono">{r.volEdgePts !== null ? `${r.volEdgePts > 0 ? '+' : ''}${r.volEdgePts}` : 'n/a'}</td>
                <td className="mono">{r.ivp ?? '—'}</td>
                <td className="mono">{r.skewPts ?? '—'}</td>
                <td className="mono">{r.termSlopePts ?? '—'}</td>
                <td className="mono">{r.parityBasisPts !== null ? `${r.parityBasisPts}bp` : '—'}</td>
                <td className="mono">{r.score}</td>
              </tr>
            ))}
          </tbody>
        </table>
        <div className="text-muted" style={{ fontSize: 10, marginTop: 5 }}>
          RV from recorded snapshots (≥8 needed). Parity uses LTP — verify executable quotes. Hover a row for labels.
        </div>
      </div>

      {market && regime && event && zero && (
        <div className="card">
          <div className="card-title">Regime, Event & 0DTE — {market.underlying}</div>
          <div style={{ fontSize: 11 }}>
            <strong>Regime {regime.regime}</strong>
            {regime.trendPct !== null ? ` • trend ${regime.trendPct}%` : ''}
            {regime.ivChangePts !== null ? ` • IV ${regime.ivChangePts > 0 ? '+' : ''}${regime.ivChangePts}pts` : ''}
            <div className="text-muted">{regime.note}</div>
            <div className="text-muted">Allowed: {regime.allowedFamilies.join(', ') || '—'}</div>
          </div>
          <div style={{ fontSize: 11, marginTop: 7 }}>
            <strong>Event playbook</strong>
            {event.straddlePct !== null ? ` • straddle ${event.straddlePct}% of spot` : ''}
            {event.expectedMovePct !== null ? ` • expected move ±${event.expectedMovePct}%` : ''}
            <div className="text-muted">{event.suggestion}</div>
          </div>
          <div style={{ fontSize: 11, marginTop: 7 }}>
            <strong>0DTE</strong> • IST {zero.istTime} • {zero.entryAllowed ? 'ENTRY WINDOW OPEN' : 'entries blocked'}
            {zero.pinStrike !== null ? ` • pin ${zero.pinStrike}${zero.pinProbabilityPct !== null ? ` (~${zero.pinProbabilityPct}% heuristic)` : ''}` : ''}
            <div className="text-muted">{zero.gateReason} {zero.thetaClockNote}</div>
          </div>
          {replay && replay.steps.length > 0 && (
            <div style={{ fontSize: 11, marginTop: 7 }}>
              <strong>Snapshot replay</strong> ({replay.steps.length} steps)
              <div className="mono text-muted" style={{ fontSize: 10 }}>
                {replay.steps.slice(-6).map((s) =>
                  `${new Date(s.ts).toLocaleTimeString('en-IN', { hour: '2-digit', minute: '2-digit' })} ${Math.round(s.spot)} ${s.regimeAtStep}`,
                ).join(' → ')}
              </div>
              <div className="text-muted" style={{ fontSize: 10 }}>{replay.note}</div>
            </div>
          )}
        </div>
      )}

      <div className="card">
        <div className="card-title">Relative Value (IV spreads)</div>
        {relVal.length === 0 ? (
          <div className="text-muted" style={{ fontSize: 11 }}>
            No wide IV spreads among loaded symbols (need NIFTY + others captured; stock rows show at ≥3pts).
          </div>
        ) : (
          <table className="data-table">
            <thead><tr><th>Pair</th><th>IV spread</th><th>Beta</th><th>Note</th></tr></thead>
            <tbody>
              {relVal.slice(0, 12).map((r) => (
                <tr key={r.pair}>
                  <td><strong>{r.pair}</strong></td>
                  <td className="mono">{r.ivSpreadPts > 0 ? '+' : ''}{r.ivSpreadPts}pts</td>
                  <td className="mono">{r.beta ?? 'n/a'}</td>
                  <td style={{ fontSize: 10 }}>{r.label}. {r.hedgeNote}</td>
                </tr>
              ))}
            </tbody>
          </table>
        )}
      </div>
    </div>
  );
}

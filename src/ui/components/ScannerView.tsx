import { useMemo, useRef, useState } from 'react';
import { Radar, Square } from 'lucide-react';
import { useAppStore } from '../../store/useAppStore';
import { scoreUnderlyingOpportunity } from '../../engine/opportunity-ranker';
import { predictGammaBlast } from '../../engine/gamma-blast';

type Scope = 'indices' | 'all';

export function ScannerView() {
  const hub = useAppStore((s) => s.hub);
  const settings = useAppStore((s) => s.settings);
  const watchlist = useAppStore((s) => s.watchlist);
  const setActiveUnderlying = useAppStore((s) => s.setActiveUnderlying);
  const setActiveTab = useAppStore((s) => s.setActiveTab);
  const setToast = useAppStore((s) => s.setToast);

  const [scope, setScope] = useState<Scope>('indices');
  const [isScanning, setIsScanning] = useState(false);
  const [progress, setProgress] = useState({ done: 0, total: 0, current: '' });
  const cancelRef = useRef(false);

  const rows = useMemo(() => {
    if (!hub) return [];
    return Object.values(hub.underlyings)
      .map((m) => {
        const opp = scoreUnderlyingOpportunity(m, settings.pricing, watchlist.eventFlags);
        if (!opp) return null;
        const gb = predictGammaBlast(m, [], settings.pricing, settings.charges, settings.margin);
        return { opp, blastScore: gb?.blastScore ?? 0, blastPhase: gb?.phase ?? 'DORMANT' };
      })
      .filter((x): x is NonNullable<typeof x> => x !== null)
      .sort((a, b) => b.opp.score - a.opp.score);
  }, [hub, settings, watchlist.eventFlags]);

  const startScan = async () => {
    const symbols =
      scope === 'indices'
        ? watchlist.indices
        : Array.from(new Set([...watchlist.indices, ...watchlist.stocks]));

    cancelRef.current = false;
    setIsScanning(true);
    setProgress({ done: 0, total: symbols.length, current: symbols[0] ?? '' });
    let okCount = 0;

    for (let i = 0; i < symbols.length; i++) {
      if (cancelRef.current) break;
      const sym = symbols[i];
      setProgress({ done: i, total: symbols.length, current: sym });

      // Skip symbols refreshed within the last 5 minutes unless user only scans indices
      const existing = hub?.underlyings[sym];
      const fresh = existing && Date.now() - existing.lastUpdatedAt < 5 * 60_000 && Object.keys(existing.chains).length > 0;
      if (fresh && scope === 'all') {
        okCount += 1;
        continue;
      }

      const ok = await new Promise<boolean>((resolve) => {
        chrome.runtime.sendMessage({ type: 'SCAN_SYMBOL', underlying: sym }, (resp) => {
          resolve(Boolean(resp?.ok));
        });
      });
      if (ok) okCount += 1;

      // Polite ~500ms sequential pacing
      if (i < symbols.length - 1 && !cancelRef.current) {
        await new Promise((r) => setTimeout(r, 500));
      }
    }

    setIsScanning(false);
    setProgress({ done: symbols.length, total: symbols.length, current: '' });
    setToast(cancelRef.current ? 'Scan cancelled.' : `Scanned ${okCount}/${symbols.length} symbols.`);
  };

  return (
    <div style={{ display: 'flex', flexDirection: 'column', gap: 10 }}>
      <div className="card">
        <div className="card-title">
          <span style={{ display: 'inline-flex', alignItems: 'center', gap: 5 }}>
            <Radar size={13} /> Universe Scanner
          </span>
          <span className="dim mono" style={{ fontSize: 10 }}>{rows.length} loaded</span>
        </div>

        <div style={{ display: 'flex', gap: 6, alignItems: 'center', flexWrap: 'wrap', marginBottom: 6 }}>
          <button className={`chip ${scope === 'indices' ? 'active' : ''}`} onClick={() => setScope('indices')}>
            Indices ({watchlist.indices.length})
          </button>
          <button className={`chip ${scope === 'all' ? 'active' : ''}`} onClick={() => setScope('all')}>
            Indices + Stocks ({watchlist.indices.length + watchlist.stocks.length})
          </button>
        </div>

        {isScanning ? (
          <div style={{ display: 'flex', flexDirection: 'column', gap: 6 }}>
            <div className="mono" style={{ fontSize: 10 }}>
              Scanning <strong>{progress.current}</strong> ({progress.done}/{progress.total}) • ~500ms pacing
            </div>
            <div className="progress-track">
              <div
                className="progress-fill"
                style={{ width: `${progress.total ? (progress.done / progress.total) * 100 : 0}%` }}
              />
            </div>
            <button className="btn btn-xs btn-danger" onClick={() => (cancelRef.current = true)}>
              <Square size={10} /> Cancel
            </button>
          </div>
        ) : (
          <button className="btn btn-primary" style={{ width: '100%' }} onClick={() => void startScan()}>
            <Radar size={12} /> Run Polite Sequential Scan
          </button>
        )}
      </div>

      <div className="card" style={{ padding: 4, overflowX: 'auto' }}>
        {rows.length === 0 ? (
          <div className="empty-state" style={{ fontSize: 11 }}>
            Click <strong>Run Polite Sequential Scan</strong> (with a live Sensibull tab open) to rank indices &amp; stocks.
          </div>
        ) : (
          <table className="table mono" style={{ fontSize: 10 }}>
            <thead>
              <tr>
                <th>Symbol</th>
                <th>Edge</th>
                <th>IVP</th>
                <th>PCR</th>
                <th>Blast</th>
                <th style={{ textAlign: 'right' }}>Score</th>
              </tr>
            </thead>
            <tbody>
              {rows.map(({ opp, blastScore, blastPhase }) => (
                <tr
                  key={opp.symbol}
                  style={{ cursor: 'pointer' }}
                  onClick={() => {
                    setActiveUnderlying(opp.symbol);
                    setActiveTab('auto');
                  }}
                >
                  <td>
                    <strong>{opp.symbol}</strong>
                    {opp.hasHighEventRisk && <span className="tag bear" style={{ marginLeft: 3, fontSize: 8 }}>EVT</span>}
                  </td>
                  <td>
                    <span className="tag" style={{ fontSize: 8 }}>
                      {opp.archetype.replace('_SELLING', '').replace('_BREAKOUT', '').replace('_CALENDAR', ' CAL').replace('_', ' ')}
                    </span>
                  </td>
                  <td>{opp.ivp !== null ? opp.ivp.toFixed(0) : '—'}</td>
                  <td>{opp.pcr !== null ? opp.pcr.toFixed(2) : '—'}</td>
                  <td>
                    <span className={blastPhase.startsWith('TRIGGERED') || blastScore >= 68 ? 'neg' : 'muted'}>
                      {blastScore}
                    </span>
                  </td>
                  <td style={{ textAlign: 'right' }}>
                    <span className={`tag ${opp.score >= 70 ? 'bull' : opp.score >= 55 ? 'warn' : 'bear'}`}>
                      {opp.score}
                    </span>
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

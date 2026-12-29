import { useCallback, useEffect, useRef } from 'react';
import { Trash2, RefreshCw } from 'lucide-react';
import { getActiveMarket, useAppStore } from '../../store/useAppStore';
import { IntradayTrendChart } from '../charts/IntradayTrendChart';
import { fmtCompactIn } from '../utils/format';

export function SnapshotsView() {
  const hub = useAppStore((s) => s.hub);
  const snapshots = useAppStore((s) => s.snapshots);
  const deltas = useAppStore((s) => s.deltas);
  const setSnapshotsData = useAppStore((s) => s.setSnapshotsData);
  const setToast = useAppStore((s) => s.setToast);

  const market = getActiveMarket(hub);
  const symbol = market?.underlying;
  const symbolRef = useRef<string | undefined>(symbol);
  symbolRef.current = symbol;

  const refresh = useCallback(() => {
    if (!symbol) return;
    const reqSym = symbol;
    try {
      chrome.runtime.sendMessage({ type: 'GET_SNAPSHOTS', underlying: reqSym, limit: 300 }, (r1) => {
        if (chrome.runtime.lastError || symbolRef.current !== reqSym) return;
        chrome.runtime.sendMessage({ type: 'GET_DELTAS', underlying: reqSym }, (r2) => {
          if (chrome.runtime.lastError || symbolRef.current !== reqSym) return;
          if (r1?.ok && r2?.ok) {
            setSnapshotsData(r1.snapshots ?? [], r2.deltas ?? []);
          }
        });
      });
    } catch { /* outside extension */ }
  }, [symbol, setSnapshotsData]);

  useEffect(() => {
    setSnapshotsData([], []);
    refresh();
  }, [symbol, refresh, setSnapshotsData]);

  const handleClear = () => {
    if (!symbol) return;
    chrome.runtime.sendMessage({ type: 'CLEAR_SNAPSHOTS', underlying: symbol }, (r) => {
      if (r?.ok) {
        setSnapshotsData([], []);
        setToast(`Cleared intraday snapshots for ${symbol}.`);
      }
    });
  };

  if (!symbol) {
    return <div className="card empty-state">No active symbol yet.</div>;
  }

  return (
    <div style={{ display: 'flex', flexDirection: 'column', gap: 10 }}>
      <div className="card">
        <div className="card-title">
          <span>Intraday Deltas ({symbol})</span>
          <div style={{ display: 'flex', gap: 4 }}>
            <button className="btn btn-xs" aria-label="Refresh snapshots" onClick={refresh}><RefreshCw size={11} /></button>
            <button className="btn btn-xs btn-danger" onClick={handleClear}>
              <Trash2 size={11} /> Clear History
            </button>
          </div>
        </div>
        <table className="table mono">
          <thead>
            <tr>
              <th>Window</th>
              <th>Spot Δ</th>
              <th>PCR Δ</th>
              <th>IV Δ</th>
              <th>Call OI Δ</th>
              <th>Put OI Δ</th>
            </tr>
          </thead>
          <tbody>
            {deltas.map((d) => (
              <tr key={d.label}>
                <td><strong>{d.label}</strong></td>
                <td>{d.available && d.spotDelta !== undefined ? d.spotDelta.toFixed(1) : '—'}</td>
                <td>{d.available && d.pcrDelta !== undefined ? d.pcrDelta.toFixed(3) : '—'}</td>
                <td>{d.available && d.ivDelta !== undefined ? `${d.ivDelta.toFixed(2)}%` : '—'}</td>
                <td>{d.available && d.callOiDelta !== undefined ? fmtCompactIn(d.callOiDelta, true) : '—'}</td>
                <td>{d.available && d.putOiDelta !== undefined ? fmtCompactIn(d.putOiDelta, true) : '—'}</td>
              </tr>
            ))}
          </tbody>
        </table>
        <div className="dim" style={{ fontSize: 10, marginTop: 6 }}>
          Stored locally in IndexedDB ({snapshots.length} snapshots, max 1/min, auto-pruned after ~3 sessions).
        </div>
      </div>

      {snapshots.length >= 2 ? (
        <>
          <div className="card">
            <IntradayTrendChart rows={snapshots} metric="pcr" title="PCR Intraday Trend" color="#10d98a" />
          </div>
          <div className="card">
            <IntradayTrendChart rows={snapshots} metric="atmIv" title="ATM IV (%) Trend" color="#fbbf24" />
          </div>
          <div className="card">
            <IntradayTrendChart rows={snapshots} metric="maxPain" title="Max Pain Shift" color="#38bdf8" />
          </div>
          <div className="card">
            <IntradayTrendChart rows={snapshots} metric="atmStraddleLtp" title="ATM Straddle LTP" color="#c084fc" />
          </div>
        </>
      ) : (
        <div className="card empty-state" style={{ fontSize: 11 }}>
          Keep Sensibull open — snapshots record automatically every minute to unlock trend charts and 5m/15m/30m OI deltas.
        </div>
      )}
    </div>
  );
}

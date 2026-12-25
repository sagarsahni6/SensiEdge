import { useCallback, useEffect, useMemo, useState } from 'react';
import { BookOpen, RefreshCw } from 'lucide-react';
import { computeJournalStats, type JournalEntry, type JournalOutcome } from '../../engine/journal';
import { fmtInr } from '../utils/format';

function BucketTable({ title, rows }: { title: string; rows: ReturnType<typeof computeJournalStats>['byFamily'] }) {
  if (rows.length === 0) return null;
  return (
    <div style={{ marginTop: 8 }}>
      <div style={{ fontWeight: 700, fontSize: 11 }}>{title}</div>
      <table className="mono" style={{ width: '100%', fontSize: 10, borderCollapse: 'collapse' }}>
        <thead>
          <tr className="dim">
            <th style={{ textAlign: 'left' }}>Bucket</th><th>n</th><th>Win%</th><th>Expectancy</th><th>Total</th><th>Avg POP</th><th>Calib err</th>
          </tr>
        </thead>
        <tbody>
          {rows.map((b) => (
            <tr key={b.label}>
              <td>{b.label}</td>
              <td style={{ textAlign: 'center' }}>{b.n}</td>
              <td style={{ textAlign: 'center' }}>{b.winRatePct ?? '—'}</td>
              <td style={{ textAlign: 'center' }} className={(b.expectancyInr ?? 0) >= 0 ? 'pos' : 'neg'}>
                {b.expectancyInr === null ? '—' : fmtInr(b.expectancyInr)}
              </td>
              <td style={{ textAlign: 'center' }}>{fmtInr(b.totalPnl)}</td>
              <td style={{ textAlign: 'center' }}>{b.avgPopPct ?? '—'}</td>
              <td style={{ textAlign: 'center' }}>{b.calibrationErrorPts === null ? '—' : `${b.calibrationErrorPts > 0 ? '+' : ''}${b.calibrationErrorPts} pts`}</td>
            </tr>
          ))}
        </tbody>
      </table>
    </div>
  );
}

export function JournalView() {
  const [entries, setEntries] = useState<JournalEntry[]>([]);
  const [pnlInputs, setPnlInputs] = useState<Record<number, string>>({});

  const load = useCallback(() => {
    chrome.runtime?.sendMessage?.({ type: 'GET_JOURNAL', limit: 500 }, (resp) => {
      if (resp?.ok && Array.isArray(resp.journalEntries)) setEntries(resp.journalEntries);
    });
  }, []);
  useEffect(load, [load]);

  const stats = useMemo(() => computeJournalStats(entries), [entries]);
  const open = entries.filter((e) => e.outcome === 'OPEN').slice(-20).reverse();

  const close = (e: JournalEntry, outcome: Exclude<JournalOutcome, 'OPEN'>) => {
    if (!e.id) return;
    const pnl = Number(pnlInputs[e.id]);
    if (!Number.isFinite(pnl)) return;
    chrome.runtime?.sendMessage?.(
      { type: 'CLOSE_JOURNAL', id: e.id, realisedPnl: pnl, outcome },
      () => load(),
    );
  };

  return (
    <div className="card">
      <div className="card-title">
        <span style={{ display: 'inline-flex', alignItems: 'center', gap: 5 }}>
          <BookOpen size={13} aria-hidden="true" /> Expectancy Journal & Calibration
        </span>
        <button className="btn btn-xs" onClick={load}><RefreshCw size={10} /> Refresh</button>
      </div>
      <div className="dim" style={{ fontSize: 10.5 }}>
        Auto recommendations are logged (deduped daily). Close them with realised P&L after charges.
        Families are demoted in ranking only after ≥30 closed trades with negative expectancy — never on tiny samples.
        POP is risk-neutral; calibration error = realised win% − predicted POP.
      </div>
      <div className="grid-3 mono" style={{ fontSize: 10, marginTop: 8 }}>
        <div><div className="dim">Closed / Open</div><strong>{stats.closedCount} / {stats.openCount}</strong></div>
        <div><div className="dim">Expectancy / trade</div><strong>{stats.overall.expectancyInr === null ? '— (no closed yet)' : fmtInr(stats.overall.expectancyInr)}</strong></div>
        <div><div className="dim">Win% vs avg POP</div><strong>{stats.overall.winRatePct ?? '—'} vs {stats.overall.avgPopPct ?? '—'}</strong></div>
      </div>
      <BucketTable title="By family" rows={stats.byFamily} />
      <BucketTable title="By regime" rows={stats.byRegime} />
      <BucketTable title="By score bucket" rows={stats.byScoreBucket} />
      <BucketTable title="By POP bucket" rows={stats.byPopBucket} />
      {open.length > 0 && (
        <div style={{ marginTop: 10 }}>
          <div style={{ fontWeight: 700, fontSize: 11 }}>Open entries — close with realised P&L (₹, after charges)</div>
          {open.map((e) => (
            <div key={e.id} style={{ display: 'flex', gap: 4, alignItems: 'center', fontSize: 10.5, marginTop: 4, flexWrap: 'wrap' }}>
              <span style={{ flex: 1, minWidth: 140 }}>
                {e.symbol} {e.name} <span className="dim">POP {e.popPct.toFixed(0)}% • score {e.score.toFixed(0)} • {e.expiry}</span>
              </span>
              <input
                type="number" placeholder="P&L ₹" style={{ width: 90 }}
                value={e.id ? pnlInputs[e.id] ?? '' : ''}
                onChange={(ev) => e.id && setPnlInputs((p) => ({ ...p, [e.id as number]: ev.target.value }))}
              />
              <button className="btn btn-xs" onClick={() => close(e, 'TP')}>TP</button>
              <button className="btn btn-xs" onClick={() => close(e, 'SL')}>SL</button>
              <button className="btn btn-xs" onClick={() => close(e, 'EXPIRY')}>Expiry</button>
              <button className="btn btn-xs" onClick={() => close(e, 'MANUAL')}>Manual</button>
            </div>
          ))}
        </div>
      )}
      {entries.length === 0 && (
        <div className="dim" style={{ fontSize: 11, marginTop: 8 }}>
          No journal entries yet — open Auto Brief with a live chain and recommendations will be logged.
        </div>
      )}
    </div>
  );
}

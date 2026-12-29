import { useCallback, useEffect, useMemo, useState } from 'react';
import { BookOpen, RefreshCw } from 'lucide-react';
import { computeJournalStats, type JournalEntry, type JournalOutcome } from '../../engine/journal';
import { fmtInr } from '../utils/format';
import { AiPanel } from './AiPanel';
import { AiLearningCard } from './AiLearningCard';
import { journalCoachSnapshot } from '../../ai/snapshot-builder';
import { useAppStore } from '../../store/useAppStore';

function BucketTable({ title, rows }: { title: string; rows: ReturnType<typeof computeJournalStats>['byFamily'] }) {
  if (rows.length === 0) return null;
  return (
    <div style={{ marginTop: 8 }}>
      <div style={{ fontWeight: 700, fontSize: 11 }}>{title}</div>
      <table className="mono" style={{ width: '100%', fontSize: 10, borderCollapse: 'collapse' }}>
        <thead>
          <tr className="dim">
            <th style={{ textAlign: 'left' }}>Bucket</th><th>n (sample)</th><th>Win%</th><th>Expectancy</th><th>Total</th><th>Avg POP</th><th>Calibration error</th>
          </tr>
        </thead>
        <tbody>
          {rows.map((b) => (
            <tr key={b.label}>
              <td>{b.label}</td>
              <td style={{ textAlign: 'center' }}>{b.n}{b.n < 30 ? ' (insufficient)' : ''}</td>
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
  const aiReviews = useAppStore((s) => s.aiReviews);
  const updateAiReviewOutcome = useAppStore((s) => s.updateAiReviewOutcome);
  const setToast = useAppStore((s) => s.setToast);
  const [entries, setEntries] = useState<JournalEntry[]>([]);
  const [pnlInputs, setPnlInputs] = useState<Record<number, string>>({});

  const load = useCallback(() => {
    chrome.runtime?.sendMessage?.({ type: 'GET_JOURNAL', limit: 500 }, (resp) => {
      if (resp?.ok && Array.isArray(resp.journalEntries)) setEntries(resp.journalEntries);
    });
  }, []);
  useEffect(load, [load]);

  const stats = useMemo(() => computeJournalStats(entries), [entries]);
  const brier = useMemo(() => {
    const closed = entries.filter((e) => e.outcome !== 'OPEN' && e.realisedPnl !== undefined);
    if (closed.length === 0) return null;
    const mean = closed.reduce((acc, e) => {
      const p = Math.max(0, Math.min(1, e.popPct / 100));
      const outcome = (e.realisedPnl as number) > 0 ? 1 : 0;
      return acc + (p - outcome) ** 2;
    }, 0) / closed.length;
    return { value: Math.round(mean * 1000) / 1000, n: closed.length };
  }, [entries]);
  const open = entries.filter((e) => e.outcome === 'OPEN').slice(-20).reverse();

  const close = (e: JournalEntry, outcome: Exclude<JournalOutcome, 'OPEN'>) => {
    if (!e.id) return;
    const raw = (pnlInputs[e.id] ?? '').trim();
    const pnl = Number(raw);
    if (!raw || !Number.isFinite(pnl)) {
      setToast('Enter realised P&L in ₹ before closing.');
      return;
    }
    chrome.runtime?.sendMessage?.(
      { type: 'CLOSE_JOURNAL', id: e.id, realisedPnl: pnl, outcome },
      (resp) => {
        if (chrome.runtime?.lastError || !resp?.ok) {
          setToast(resp?.error ?? chrome.runtime?.lastError?.message ?? 'Could not close journal entry.');
          return;
        }
        // Strict outcome linking: match journalKey when populated (or same symbol/family/name/IST day for legacy records).
        const entryDay = new Date(e.ts + 5.5 * 3600_000).toISOString().slice(0, 10);
        for (const review of aiReviews) {
          if (review.outcomeWin !== undefined) continue;
          const strictMatch = Boolean(review.journalKey && review.journalKey === e.key);
          const legacyMatch =
            !review.journalKey &&
            review.symbol === e.symbol &&
            review.family === e.family &&
            review.strategyName === e.name &&
            new Date(review.createdAt + 5.5 * 3600_000).toISOString().slice(0, 10) === entryDay;
          if (strictMatch || legacyMatch) {
            updateAiReviewOutcome(review.id, pnl);
          }
        }
        load();
      },
    );
  };

  return (
    <div style={{ display: 'flex', flexDirection: 'column', gap: 10 }}>
    <AiPanel
      title="AI Journal Coach"
      buttonLabel="Coach my journal with AI"
      resultKey="journal-coach"
      disabledReason={entries.length ? null : 'No journal entries yet.'}
      snapshot={() => journalCoachSnapshot(entries)}
    />
    <AiLearningCard entries={entries} />
    <div className="card">
      <div className="card-title">
        <span style={{ display: 'inline-flex', alignItems: 'center', gap: 5 }}>
          <BookOpen size={13} aria-hidden="true" /> Expectancy Journal & Calibration
        </span>
        <button className="btn btn-xs" onClick={load}><RefreshCw size={10} /> Refresh</button>
      </div>
      <div className="dim" style={{ fontSize: 10.5 }}>
        Auto recommendations are logged (deduped daily). Close them with realised P&L after charges.
        Calibration is only meaningful with sufficient samples: buckets with n&lt;30 are labelled
        insufficient-data and must not drive ranking changes. POP is a risk-neutral model estimate;
        calibration error = realised win% − predicted POP (pts). Brier score is shown when closed
        entries exist (lower is better; 0.25 = coin-flip at POP 50%).
      </div>
      <div className="grid-3 mono" style={{ fontSize: 10, marginTop: 8 }}>
        <div><div className="dim">Closed / Open</div><strong>{stats.closedCount} / {stats.openCount}</strong></div>
        <div><div className="dim">Expectancy / trade</div><strong>{stats.overall.expectancyInr === null ? '— (no closed yet)' : fmtInr(stats.overall.expectancyInr)}</strong></div>
        <div><div className="dim">Win% vs avg POP</div><strong>{stats.overall.winRatePct ?? '—'} vs {stats.overall.avgPopPct ?? '—'}</strong></div>
        <div><div className="dim">Brier score (POP calibration)</div><strong>{brier ? `${brier.value} (n=${brier.n}${brier.n < 30 ? ', insufficient-data' : ''})` : '— (no closed yet)'}</strong></div>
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
                aria-label={`Realised P&L in rupees for ${e.symbol} ${e.name}`}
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
    </div>
  );
}

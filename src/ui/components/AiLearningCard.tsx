import { useMemo, useState } from 'react';
import { aiCalibrationReport, localKnowledgeSearch } from '../../ai/calibration';
import type { JournalEntry } from '../../engine/journal';
import { useAppStore } from '../../store/useAppStore';

const BUILT_IN_DOCS = [
  {
    id: 'doc-pop', title: 'POP meaning', source: 'doc' as const,
    text: 'POP is a risk-neutral model estimate of profit probability, not a realised win rate or guarantee. Check assumptions, IV source, quote quality and stale flags.',
  },
  {
    id: 'doc-ranking', title: 'Balanced ranking', source: 'doc' as const,
    text: 'Balanced ranking weights POP 25, reward risk 20, EV 20, ROI 10, regime 10, liquidity 10, history 5. AI Review is separate and does not change ranking in v1.',
  },
  {
    id: 'doc-risk', title: 'Undefined risk and max loss', source: 'doc' as const,
    text: 'Undefined risk strategies are labelled, not excluded. Max loss is display only; SensiEdge does no position sizing, orders, or automated exits.',
  },
  {
    id: 'doc-ai-privacy', title: 'AI privacy', source: 'doc' as const,
    text: 'Optional NVIDIA NIM AI sends minimized snapshots only when enabled and run. Cookies, tokens, device ID, account identity, positions and full raw chains are excluded.',
  },
];

export function AiLearningCard({ entries }: { entries: JournalEntry[] }) {
  const aiReviews = useAppStore((s) => s.aiReviews);
  const saved = useAppStore((s) => s.savedOpportunities);
  const [query, setQuery] = useState('');
  const report = useMemo(() => aiCalibrationReport(aiReviews), [aiReviews]);
  const hits = useMemo(() => localKnowledgeSearch(query, [
    ...BUILT_IN_DOCS,
    ...aiReviews.map((r) => ({
      id: r.id,
      title: `${r.symbol} ${r.strategyName} AI review ${r.aiReviewScore}`,
      text: `${r.summary} Main risk: ${r.mainRisk} Verdict ${r.verdict} agreement ${r.agreementLevel}`,
      source: 'ai-review' as const,
    })),
    ...entries.map((e, i) => ({
      id: `journal-${e.id ?? i}`,
      title: `${e.symbol} ${e.name} journal`,
      text: `${e.family} ${e.regime} POP ${e.popPct} score ${e.score} outcome ${e.outcome} realised ${e.realisedPnl ?? 'open'}`,
      source: 'journal' as const,
    })),
    ...saved.map((s) => ({
      id: `saved-${s.id}`,
      title: `${s.symbol} ${s.name} saved snapshot`,
      text: `${s.family} ${s.regimeLabel} balanced ${s.breakdown.total} ${s.rationale ?? ''}`,
      source: 'doc' as const,
    })),
  ]), [query, aiReviews, entries, saved]);

  const bucketRows = [...report.byScoreBucket, ...report.byAgreement];
  return (
    <div className="card" aria-label="AI calibration and local knowledge">
      <div className="card-title"><span>AI Review Calibration</span></div>
      <div className="grid-3 mono" style={{ fontSize: 10 }}>
        <div><div className="dim">AI reviews / closed</div><strong>{report.totalReviews} / {report.closedReviews}</strong></div>
        <div><div className="dim">Win% (closed)</div><strong>{report.overall.winRatePct ?? '—'}</strong></div>
        <div><div className="dim">Brier (AI score)</div><strong>{report.overall.brierScore ?? '—'}</strong></div>
      </div>
      <div className="dim" style={{ fontSize: 10, marginTop: 6 }} role="status">{report.note}</div>
      {bucketRows.length > 0 && (
        <table className="table mono" style={{ fontSize: 10, marginTop: 8 }}>
          <thead><tr><th>Bucket</th><th>Closed n</th><th>Win%</th><th>Avg AI</th><th>Brier</th></tr></thead>
          <tbody>
            {bucketRows.map((b) => (
              <tr key={b.label}>
                <td>{b.label}{b.sufficient ? '' : ' (insufficient)'}</td>
                <td>{b.n}</td><td>{b.winRatePct ?? '—'}</td>
                <td>{b.avgAiScore ?? '—'}</td><td>{b.brierScore ?? '—'}</td>
              </tr>
            ))}
          </tbody>
        </table>
      )}
      <div style={{ marginTop: 10 }}>
        <label htmlFor="ai-knowledge" className="dim" style={{ fontSize: 10 }}>
          Local knowledge search (journal, AI reviews, saved snapshots, docs — no egress)
        </label>
        <input
          id="ai-knowledge"
          value={query}
          placeholder="iron condor IV risk"
          onChange={(e) => setQuery(e.target.value)}
          style={{ width: '100%', marginTop: 4 }}
        />
        {hits.map((hit) => (
          <div key={hit.id} style={{ fontSize: 10.5, marginTop: 6 }}>
            <strong>{hit.title}</strong> <span className="dim">({hit.source})</span>
            <div className="dim">{hit.snippet}</div>
          </div>
        ))}
        {query.trim() && hits.length === 0 && (
          <div className="dim" style={{ fontSize: 10, marginTop: 6 }}>No local matches.</div>
        )}
      </div>
    </div>
  );
}

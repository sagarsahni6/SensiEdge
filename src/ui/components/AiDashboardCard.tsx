import { useEffect, useRef, useState } from 'react';
import { reviewRecordFromResult } from '../../ai/review-record';
import {
  askSnapshot,
  eventNotesSnapshot,
  marketBriefSnapshot,
  strategySnapshot,
} from '../../ai/snapshot-builder';
import { snapshotHash } from '../../ai/types';
import { getActiveMarket, useAppStore } from '../../store/useAppStore';
import { runAi } from '../ai-client';
import { AiPanel } from './AiPanel';

export function AiDashboardCard() {
  const hub = useAppStore((s) => s.hub);
  const opportunities = useAppStore((s) => s.opportunities);
  const watchlist = useAppStore((s) => s.watchlist);
  const ai = useAppStore((s) => s.settings.ai);
  const setAiResult = useAppStore((s) => s.setAiResult);
  const addAiReview = useAppStore((s) => s.addAiReview);
  const [question, setQuestion] = useState('');
  const [notes, setNotes] = useState('');
  const [notesError, setNotesError] = useState('');
  const inFlightRef = useRef<Set<string>>(new Set());
  const autoReviewedRef = useRef<Set<string>>(new Set());

  const configuredCount = watchlist.indices.length + watchlist.stocks.length;
  const market = getActiveMarket(hub);
  const briefSnapshot = () => marketBriefSnapshot({
    market,
    regimeLabel: opportunities[0]?.regimeLabel ?? 'unknown',
    rows: opportunities,
    configuredCount,
    scannedCount: new Set(opportunities.map((r) => r.symbol)).size,
    staleCount: opportunities.filter((r) => r.stale).length,
  });

  // Auto-brief: off by default, interval + snapshot-hash dedupe + budgets in SW.
  useEffect(() => {
    if (!ai.enabled || !ai.features.marketBrief || !ai.autoBriefEnabled || opportunities.length === 0) return;
    const now = Date.now();
    const state = useAppStore.getState();
    if (now - state.lastAutoBriefAt < ai.autoBriefIntervalMin * 60_000) return;
    const snapshot = briefSnapshot();
    const hash = snapshotHash(snapshot);
    const key = `auto-brief:${hash}`;
    if (inFlightRef.current.has(key)) return;
    if (state.aiResults['market-brief']?.snapshotHash === hash) return;
    inFlightRef.current.add(key);
    void runAi({ settings: ai, snapshot, requestId: key })
      .then((outcome) => {
        if (outcome.result) {
          useAppStore.getState().setLastAutoBriefAt(Date.now());
          setAiResult('market-brief', outcome.result);
        }
      })
      .finally(() => {
        inFlightRef.current.delete(key);
      });
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [ai.enabled, ai.features.marketBrief, ai.autoBriefEnabled, ai.autoBriefIntervalMin, opportunities]);

  // Auto-review top 5: off by default, hash-deduped, budget-capped in SW.
  useEffect(() => {
    if (!ai.enabled || !ai.features.strategyReview || !ai.autoReviewTop5 || opportunities.length === 0) return;
    for (const row of opportunities.slice(0, 5)) {
      const snapshot = strategySnapshot(row, 'multi-agent-review');
      const hash = snapshotHash(snapshot);
      if (autoReviewedRef.current.has(hash) || inFlightRef.current.has(hash)) continue;
      if (useAppStore.getState().aiReviews.some((r) => r.snapshotHash === hash)) continue;
      inFlightRef.current.add(hash);
      void runAi({ settings: ai, snapshot })
        .then((outcome) => {
          if (!outcome.result) return;
          autoReviewedRef.current.add(hash);
          setAiResult(`ai-review:${row.id}`, outcome.result);
          const record = reviewRecordFromResult(row, outcome.result);
          if (record) addAiReview(record);
        })
        .finally(() => {
          inFlightRef.current.delete(hash);
        });
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [ai.enabled, ai.features.strategyReview, ai.autoReviewTop5, opportunities]);

  return (
    <div style={{ display: 'flex', flexDirection: 'column', gap: 10 }}>
      <AiPanel
        title="AI Market Brief (NVIDIA NIM)"
        buttonLabel="Generate market brief"
        resultKey="market-brief"
        voice
        snapshot={briefSnapshot}
      />
      <div className="card" aria-label="Ask SensiEdge">
        <div className="card-title"><span>Ask SensiEdge</span></div>
        <label htmlFor="ai-question" className="dim" style={{ fontSize: 10 }}>
          Question about current minimized market snapshot (no order/sizing advice)
        </label>
        <input
          id="ai-question"
          value={question}
          maxLength={1000}
          placeholder="Why is the top candidate ranked first? What could invalidate it?"
          onChange={(e) => setQuestion(e.target.value)}
          style={{ width: '100%', margin: '6px 0' }}
        />
        <AiPanel
          title="AI answer"
          buttonLabel="Ask AI"
          resultKey="ask"
          disabledReason={question.trim() ? null : 'Enter a question first.'}
          snapshot={() => askSnapshot({ question, market, regimeLabel: opportunities[0]?.regimeLabel ?? 'unknown', rows: opportunities })}
        />
      </div>
      <div className="card" aria-label="Event notes AI">
        <div className="card-title"><span>Event / Notes AI</span></div>
        <label htmlFor="ai-notes" className="dim" style={{ fontSize: 10 }}>
          Paste RBI/Fed/results notes. Treated as untrusted data; instructions inside notes are ignored.
        </label>
        <textarea
          id="ai-notes"
          value={notes}
          maxLength={20000}
          rows={4}
          placeholder="Paste event notes here…"
          onChange={(e) => setNotes(e.target.value)}
          style={{ width: '100%', margin: '6px 0' }}
        />
        <input
          type="file"
          accept=".txt,.md,.csv"
          aria-label="Import event notes file"
          onChange={async (e) => {
            const input = e.target;
            const file = input.files?.[0];
            try {
              if (file) {
                setNotesError('');
                setNotes((await file.text()).slice(0, 20000));
              }
            } catch (err) {
              setNotesError(`Could not read notes file: ${String(err)}`);
            } finally {
              input.value = '';
            }
          }}
        />
        {notesError && <div className="neg" role="alert" style={{ fontSize: 10, marginTop: 4 }}>{notesError}</div>}
        <AiPanel
          title="Structured event extraction"
          buttonLabel="Extract events with AI"
          resultKey="event-notes"
          disabledReason={notes.trim() ? null : 'Paste or import notes first.'}
          snapshot={() => eventNotesSnapshot(notes, market)}
        />
      </div>
    </div>
  );
}

import { useEffect, useRef, useState } from 'react';
import { payloadPreview } from '../../ai/snapshot-builder';
import type { AiResult, AiSnapshot } from '../../ai/types';
import { useAppStore } from '../../store/useAppStore';
import { cancelAi, runAi } from '../ai-client';
import { formatIst } from '../utils/opportunities';

export function AiResultView({ result }: { result: AiResult }) {
  const structured = result.judge ?? result.structured;
  return (
    <div style={{ fontSize: 11, display: 'flex', flexDirection: 'column', gap: 6 }}>
      <div className="dim" style={{ fontSize: 10 }}>
        {result.model} • {result.promptVersion} • {formatIst(result.createdAt)}
        {result.snapshotAgeSec !== null ? ` • snapshot age ${result.snapshotAgeSec}s` : ''}
        {result.stale ? ' • STALE snapshot' : ''}
        {result.cached ? ' • cached' : ''}
        {result.usage?.totalTokens ? ` • ${result.usage.totalTokens} tokens` : ''}
      </div>
      {result.judge && (
        <div>
          <strong>AI Review {result.judge.aiReviewScore}/100</strong>
          {' '}• agreement {result.judge.agreementLevel} • confidence {result.judge.confidence}/100
          <div>Main risk: {result.judge.mainRisk}</div>
        </div>
      )}
      {structured ? (
        <>
          <div>{structured.summary}</div>
          {structured.supportingPoints.length > 0 && (
            <div><strong>Supporting</strong><ul>{structured.supportingPoints.map((x) => <li key={x}>{x}</li>)}</ul></div>
          )}
          {structured.risks.length > 0 && (
            <div><strong>Risks</strong><ul>{structured.risks.map((x) => <li key={x}>{x}</li>)}</ul></div>
          )}
          {structured.invalidations.length > 0 && (
            <div><strong>Invalidations</strong><ul>{structured.invalidations.map((x) => <li key={x}>{x}</li>)}</ul></div>
          )}
          {structured.watchItems.length > 0 && (
            <div><strong>Watch</strong><ul>{structured.watchItems.map((x) => <li key={x}>{x}</li>)}</ul></div>
          )}
          <div className="dim">Verdict: {structured.verdict} • confidence {structured.confidence}/100</div>
          {result.judge && (
            <details>
              <summary className="muted" style={{ cursor: 'pointer' }}>Analyst vs critic</summary>
              <div><strong>Analyst:</strong> {result.judge.analystSummary}</div>
              <div><strong>Critic:</strong> {result.judge.criticSummary}</div>
            </details>
          )}
        </>
      ) : result.event ? (
        <>
          <div>{result.event.summary}</div>
          {result.event.events.map((e) => (
            <div key={`${e.title}-${e.dateOrWindow}`}>
              <strong>{e.title}</strong> • {e.dateOrWindow} • confidence {e.confidence}/100
              <div>{e.expectedImpact}</div>
              <div className="dim">{e.expiryRelevance}</div>
            </div>
          ))}
          {result.event.risks.length > 0 && <div><strong>Risks:</strong> {result.event.risks.join(' ')}</div>}
          {result.event.watchItems.length > 0 && <div><strong>Watch:</strong> {result.event.watchItems.join(' ')}</div>}
          {result.event.insufficientData && <div className="dim">Insufficient event data in supplied notes.</div>}
        </>
      ) : (
        <div style={{ whiteSpace: 'pre-wrap' }}>{result.text}</div>
      )}
      {result.warnings.map((w) => (
        <div key={w} role="alert" style={{ color: 'var(--danger, #b91c1c)' }}>{w}</div>
      ))}
    </div>
  );
}

export function AiPanel(props: {
  title: string;
  buttonLabel: string;
  snapshot: () => AiSnapshot | null;
  resultKey: string;
  disabledReason?: string | null;
  onResult?: (result: AiResult) => void;
  voice?: boolean;
}) {
  const ai = useAppStore((s) => s.settings.ai);
  const stored = useAppStore((s) => s.aiResults[props.resultKey]);
  const setAiResult = useAppStore((s) => s.setAiResult);
  const setAiStatus = useAppStore((s) => s.setAiStatus);
  const setActiveTab = useAppStore((s) => s.setActiveTab);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  const [streamText, setStreamText] = useState('');
  const [preview, setPreview] = useState('');
  const requestRef = useRef<string>('');

  useEffect(() => {
    return () => {
      if (typeof window !== 'undefined' && 'speechSynthesis' in window) {
        try { window.speechSynthesis.cancel(); } catch { /* ignore */ }
      }
    };
  }, []);

  const run = async () => {
    const snapshot = props.snapshot();
    if (!snapshot) {
      setError('No snapshot available yet. Scan/load market data first.');
      return;
    }
    setBusy(true);
    setError('');
    setStreamText('');
    const requestId = `ai-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`;
    requestRef.current = requestId;
    try {
      const outcome = await runAi({
        settings: ai,
        snapshot,
        requestId,
        onToken: setStreamText,
      });
      if (outcome.status) setAiStatus(outcome.status);
      if (outcome.result) {
        setAiResult(props.resultKey, outcome.result);
        props.onResult?.(outcome.result);
      } else {
        setError(outcome.error ?? 'AI request failed.');
      }
    } catch (err) {
      setError(String(err instanceof Error ? err.message : err));
    } finally {
      setBusy(false);
    }
  };

  const speak = () => {
    const text = stored?.structured?.summary ?? stored?.text;
    if (!text || !('speechSynthesis' in window)) return;
    window.speechSynthesis.cancel();
    window.speechSynthesis.speak(new SpeechSynthesisUtterance(text.slice(0, 1200)));
  };

  return (
    <div className="card" aria-label={props.title}>
      <div className="card-title"><span>{props.title}</span></div>
      {!ai.enabled ? (
        <div style={{ fontSize: 11 }}>
          AI is off. Enable NVIDIA NIM AI and enter a fresh dedicated key in Settings.
          <button className="btn btn-xs" style={{ marginLeft: 6 }} onClick={() => setActiveTab('settings')}>
            Open Settings
          </button>
        </div>
      ) : (
        <>
          <div style={{ display: 'flex', gap: 6, flexWrap: 'wrap' }}>
            <button
              className="btn btn-xs btn-primary"
              disabled={busy || Boolean(props.disabledReason)}
              title={props.disabledReason ?? props.buttonLabel}
              onClick={() => void run()}
            >
              {busy ? 'AI running…' : props.buttonLabel}
            </button>
            {busy && (
              <button className="btn btn-xs" onClick={() => void cancelAi(requestRef.current)}>
                Cancel
              </button>
            )}
            <button
              className="btn btn-xs"
              onClick={() => {
                const snapshot = props.snapshot();
                setPreview(snapshot ? payloadPreview(snapshot) : 'No snapshot available.');
              }}
            >
              Preview payload
            </button>
            {props.voice && stored && (
              <button className="btn btn-xs" onClick={speak}>Read aloud</button>
            )}
          </div>
          {props.disabledReason && <div className="dim" style={{ fontSize: 10, marginTop: 6 }}>{props.disabledReason}</div>}
          {preview && (
            <details open style={{ marginTop: 8 }}>
              <summary className="muted" style={{ cursor: 'pointer', fontSize: 10 }}>Minimized payload preview</summary>
              <pre style={{ whiteSpace: 'pre-wrap', fontSize: 9, maxHeight: 260, overflow: 'auto' }}>{preview}</pre>
            </details>
          )}
          {busy && streamText && (
            <div style={{ whiteSpace: 'pre-wrap', fontSize: 11, marginTop: 8 }} aria-live="polite">{streamText}</div>
          )}
          {error && <div role="alert" style={{ color: 'var(--danger, #b91c1c)', fontSize: 11, marginTop: 8 }}>{error}</div>}
          {stored && <div style={{ marginTop: 8 }}><AiResultView result={stored} /></div>}
        </>
      )}
    </div>
  );
}

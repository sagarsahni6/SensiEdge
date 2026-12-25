import { CheckCircle2, Circle } from 'lucide-react';
import { getActiveMarket, useAppStore } from '../../store/useAppStore';
import { liveStatus } from '../../engine/realtime';
import { autoOpenSummary, ensurePages } from '../auto-open-client';

/** First-run checklist: 3 Tabs → LIVE → Scan → Top 5. Honest states. */
export function FirstRunChecklist() {
  const hub = useAppStore((s) => s.hub);
  const setActiveTab = useAppStore((s) => s.setActiveTab);
  const setToast = useAppStore((s) => s.setToast);
  const settings = useAppStore((s) => s.settings);
  const autoOpenStatus = useAppStore((s) => s.autoOpenStatus);
  const market = getActiveMarket(hub);
  const live = liveStatus(market, Date.now());
  const loaded = hub ? Object.keys(hub.underlyings).length : 0;
  const steps = [
    { label: 'Open 3 Sensibull tabs (Option Chain, Live Charts, OI)', done: loaded > 0 },
    { label: `Feed LIVE (now: ${live.label})`, done: live.status === 'LIVE' },
    { label: `Scan universe — indices + top 50 F&O stocks (${loaded} loaded)`, done: loaded >= 6 },
    { label: 'Review Global Top 5 with POP + max loss % capital', done: false },
  ];
  if (steps.slice(0, 3).every((s) => s.done)) return null;
  return (
    <div className="card" role="region" aria-label="Getting started checklist">
      <div className="card-title">Getting Started</div>
      {steps.map((s) => (
        <div key={s.label} style={{ display: 'flex', gap: 6, alignItems: 'center', fontSize: 11, marginTop: 4 }}>
          {s.done
            ? <CheckCircle2 size={13} aria-label="done" />
            : <Circle size={13} aria-label="pending" />}
          <span>{s.label}</span>
        </div>
      ))}
      <div style={{ display: 'flex', gap: 6, marginTop: 8, flexWrap: 'wrap' }}>
        <button className="btn btn-primary btn-xs" onClick={() => {
          chrome.runtime.sendMessage(
            { type: 'OPEN_SENSIBULL_SUITE', underlying: market?.underlying ?? 'NIFTY' },
            (resp) => setToast(resp?.message ?? resp?.error ?? 'Opened Sensibull tabs.'),
          );
        }}>Open 3 Tabs</button>
        <button className="btn btn-xs" onClick={() => void ensurePages({ trigger: 'manual', manual: true, underlying: market?.underlying ?? 'NIFTY', toast: true })}>
          Open missing now
        </button>
        <button className="btn btn-xs" onClick={() => setActiveTab('universe')}>Scan Universe / Top 5</button>
        <button className="btn btn-xs" onClick={() => setActiveTab('auto')}>Auto Brief</button>
      </div>
      <div className="text-muted" style={{ fontSize: 10, marginTop: 6 }}>
        {autoOpenSummary(autoOpenStatus, settings.profit.autoOpen.mode)}. Real-time = Sensibull feed via open tabs. Stale feed = NO-TRADE. Educational only, no orders placed.
      </div>
    </div>
  );
}

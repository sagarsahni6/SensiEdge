import { CheckCircle2, Circle, X } from 'lucide-react';
import { getActiveMarket, useAppStore } from '../../store/useAppStore';
import { liveStatus } from '../../engine/realtime';
import { autoOpenSummary, ensurePages } from '../auto-open-client';
import { configuredSymbols } from '../utils/opportunities';

/**
 * First-run checklist with real completion state: steps check off from
 * live hub/scanner/opportunity evidence, the whole card can be dismissed
 * (persisted), and it disappears once every step is genuinely done.
 */
export function FirstRunChecklist() {
  const hub = useAppStore((s) => s.hub);
  const setActiveTab = useAppStore((s) => s.setActiveTab);
  const setToast = useAppStore((s) => s.setToast);
  const settings = useAppStore((s) => s.settings);
  const watchlist = useAppStore((s) => s.watchlist);
  const autoOpenStatus = useAppStore((s) => s.autoOpenStatus);
  const scannerStatus = useAppStore((s) => s.scannerStatus);
  const opportunities = useAppStore((s) => s.opportunities);
  const dismissed = useAppStore((s) => s.firstRunDismissed);
  const dismiss = useAppStore((s) => s.dismissFirstRun);
  const market = getActiveMarket(hub);
  const live = liveStatus(market, Date.now());
  const loaded = hub ? Object.keys(hub.underlyings).length : 0;
  const configuredCount = configuredSymbols(watchlist.indices, watchlist.stocks).length;
  const scannerRunning = scannerStatus?.state === 'running' || scannerStatus?.state === 'paused';
  const steps = [
    { label: 'Open Sensibull tabs (Option Chain, Live Charts, OI)', done: loaded > 0 },
    { label: `Feed LIVE (now: ${live.label})`, done: live.status === 'LIVE' },
    {
      label: `Start scanner for configured universe (${configuredCount} symbols, ${loaded} loaded)`,
      done: scannerRunning || loaded >= Math.min(6, configuredCount),
    },
    {
      label: `Review dashboard opportunities with POP, R:R, EV, ROI (${opportunities.length} evaluated)`,
      done: opportunities.length > 0,
    },
  ];
  if (dismissed || steps.every((s) => s.done)) return null;
  return (
    <div className="card" role="region" aria-label="Getting started checklist">
      <div className="card-title">
        <span>Getting Started</span>
        <button className="btn btn-xs btn-icon" aria-label="Dismiss getting started checklist" onClick={dismiss}>
          <X size={11} aria-hidden="true" />
        </button>
      </div>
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
        <button className="btn btn-xs" onClick={() => setActiveTab('dashboard')}>Live Dashboard</button>
        <button className="btn btn-xs" onClick={() => setActiveTab('settings')}>Configure universe &amp; weights</button>
      </div>
      <div className="text-muted" style={{ fontSize: 10, marginTop: 6 }}>
        {autoOpenSummary(autoOpenStatus, settings.profit.autoOpen.mode)}. Decision-support only,
        no orders placed. Stale data is labelled, never hidden.
      </div>
    </div>
  );
}

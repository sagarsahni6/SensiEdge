import { useEffect, useState } from 'react';
import {
  ChevronDown, LayoutGrid, Pause, Play, Radar, RefreshCw, Settings, Sparkles, Trophy, Wrench,
} from 'lucide-react';
import { getActiveMarket, useAppStore } from '../../store/useAppStore';
import { liveStatus } from '../../engine/realtime';
import { builderGate, openInSensibullBuilder } from '../../exports/builder-bridge';
import { autoOpenSummary, ensurePages } from '../auto-open-client';
import { pauseScanner, resumeScanner } from '../scanner-client';
import { configuredSymbols, rerankOpportunities } from '../utils/opportunities';

/**
 * Floating action dock (side panel + dashboard), integrated with the
 * managed scanner: Pause/Resume controls the scanner only and never
 * gates recommendations. Builder uses the single freshness/selection
 * gate with a stale warning.
 *
 * Inside SensiEdge's own dashboard/side panel the dock starts collapsed:
 * every dock action is already reachable from the page itself, and an
 * expanded dock obscures primary content (charges/exports, AI panels).
 * Expanding still works for the session. The dock over Sensibull pages
 * is the separate content-script overlay and is unaffected.
 */
export function FloatingDock() {
  const hub = useAppStore((s) => s.hub);
  const settings = useAppStore((s) => s.settings);
  const watchlist = useAppStore((s) => s.watchlist);
  const updateSettings = useAppStore((s) => s.updateSettings);
  const setActiveTab = useAppStore((s) => s.setActiveTab);
  const setToast = useAppStore((s) => s.setToast);
  const scannerStatus = useAppStore((s) => s.scannerStatus);
  const opportunities = useAppStore((s) => s.opportunities);
  const weights = useAppStore((s) => s.filters.weights);
  const selectedOpportunityId = useAppStore((s) => s.selectedOpportunityId);
  const autoOpenStatus = useAppStore((s) => s.autoOpenStatus);
  const market = getActiveMarket(hub);
  const [nowMs, setNowMs] = useState(Date.now());
  useEffect(() => {
    const id = window.setInterval(() => setNowMs(Date.now()), 1000);
    return () => window.clearInterval(id);
  }, []);
  const live = liveStatus(market, nowMs, settings.profit.freshnessMaxAgeSec);
  const ranked = rerankOpportunities(opportunities, weights);
  const selected = ranked.find((o) => o.id === selectedOpportunityId) ?? ranked[0] ?? null;
  const gate = builderGate({
    hasSelection: Boolean(selected),
    dataUpdatedAt: selected?.dataUpdatedAt,
    freshnessMaxAgeSec: settings.profit.freshnessMaxAgeSec,
    nowMs,
  });
  const scannerState = scannerStatus?.state ?? 'idle';
  const configuredCount = configuredSymbols(watchlist.indices, watchlist.stocks).length;

  const [collapsed, setCollapsed] = useState(true);
  const corner = settings.profit.dockCorner;
  const pos: React.CSSProperties = {
    position: 'fixed',
    zIndex: 60,
    ...(corner.includes('bottom') ? { bottom: 14 } : { top: 54 }),
    ...(corner.includes('right') ? { right: 12 } : { left: 12 }),
  };
  const corners = ['bottom-right', 'bottom-left', 'top-left', 'top-right'] as const;

  const btn = (
    label: string,
    icon: React.ReactNode,
    onClick: () => void,
    disabledReason?: string | null,
  ) => (
    <button
      className="btn btn-xs"
      aria-label={label}
      title={disabledReason ?? label}
      disabled={Boolean(disabledReason)}
      onClick={onClick}
      style={{ justifyContent: 'flex-start', minWidth: 0, padding: '3px 5px', fontSize: 10 }}
    >
      {icon} {label}
    </button>
  );

  return (
    <div
      role="toolbar"
      aria-label="SensiEdge floating actions"
      style={{
        ...pos,
        background: 'var(--surface, #ffffff)',
        border: '1px solid var(--border, #d0dae8)',
        borderRadius: 12,
        padding: 7,
        boxShadow: '0 10px 28px rgba(0,0,0,.3)',
        width: collapsed ? 'auto' : 'min(198px, calc(100vw - 24px))',
        maxWidth: 'calc(100vw - 24px)',
      }}
    >
      <div style={{ display: 'flex', alignItems: 'center', gap: 6 }}>
        <span
          aria-hidden="true"
          style={{
            width: 8, height: 8, borderRadius: '50%', flex: 'none',
            background: live.status === 'LIVE' ? '#22c55e' : '#ef4444',
          }}
        />
        <strong style={{ fontSize: 10, whiteSpace: 'nowrap' }}>
          {live.status}{live.ageSec !== null ? ` ${live.ageSec}s` : ''} • scanner {scannerState}
        </strong>
        <span style={{ flex: 1 }} />
        <button
          className="btn btn-xs btn-icon"
          aria-label="Move dock to next corner"
          title="Move dock corner"
          onClick={() =>
            updateSettings({
              profit: { ...settings.profit, dockCorner: corners[(corners.indexOf(corner) + 1) % corners.length] },
            })
          }
        >
          <LayoutGrid size={11} aria-hidden="true" />
        </button>
        <button
          className="btn btn-xs btn-icon"
          aria-label={collapsed ? 'Expand dock' : 'Collapse dock'}
          aria-expanded={!collapsed}
          title={collapsed ? 'Expand' : 'Collapse'}
          onClick={() => setCollapsed(!collapsed)}
        >
          <ChevronDown size={11} aria-hidden="true" style={{ transform: collapsed ? 'rotate(-90deg)' : undefined }} />
        </button>
      </div>
      {!collapsed && (
        <>
          <div className="dim" style={{ fontSize: 9, marginTop: 5 }} role="status" title={autoOpenStatus?.lastMessage}>
            {autoOpenSummary(autoOpenStatus, settings.profit.autoOpen.mode)}
            {scannerStatus
              ? ` • ${scannerStatus.scannedCount}/${scannerStatus.configuredCount} scanned`
              : ` • ${configuredCount} configured`}
          </div>
          <div style={{ display: 'grid', gridTemplateColumns: '1fr 1fr', gap: 4, marginTop: 6 }}>
            {btn('3 Tabs', <LayoutGrid size={11} aria-hidden="true" />, () => {
              chrome.runtime.sendMessage(
                { type: 'OPEN_SENSIBULL_SUITE', underlying: market?.underlying ?? 'NIFTY' },
                (resp) => setToast(resp?.message ?? resp?.error ?? 'Opened Sensibull tabs.'),
              );
            })}
            {btn('Dashboard', <Radar size={11} aria-hidden="true" />, () => setActiveTab('dashboard'))}
            {btn('Top picks', <Trophy size={11} aria-hidden="true" />, () => setActiveTab('dashboard'))}
            {btn('AI Brief', <Sparkles size={11} aria-hidden="true" />, () => setActiveTab('dashboard'))}
            {btn('Refresh', <RefreshCw size={11} aria-hidden="true" />, async () => {
              const ensured = await ensurePages({ trigger: 'refresh', underlying: market?.underlying });
              chrome.runtime.sendMessage({ type: 'GET_STATE' }, (resp) => {
                void chrome.runtime.lastError;
                if (resp?.ok && resp.state) useAppStore.getState().setHub(resp.state);
                setToast(ensured?.message ?? 'Resynced from Sensibull tabs.');
              });
            })}
            {btn(
              'Builder',
              <Wrench size={11} aria-hidden="true" />,
              async () => {
                if (!selected) return;
                const first = await openInSensibullBuilder(
                  selected.strategy.name, selected.symbol, selected.strategy.legs,
                  selected.strategy.analytics, selected.strategy.rationale,
                  { dataUpdatedAt: selected.dataUpdatedAt, freshnessMaxAgeSec: settings.profit.freshnessMaxAgeSec },
                );
                if (first.needsStaleAck) {
                  if (window.confirm(`${first.warning}\n\nOpen Sensibull Builder anyway (manual hand-off, no order placed)?`)) {
                    const second = await openInSensibullBuilder(
                      selected.strategy.name, selected.symbol, selected.strategy.legs,
                      selected.strategy.analytics, selected.strategy.rationale,
                      {
                        dataUpdatedAt: selected.dataUpdatedAt,
                        freshnessMaxAgeSec: settings.profit.freshnessMaxAgeSec,
                        acknowledgeStale: true,
                      },
                    );
                    setToast(second.message);
                  }
                  return;
                }
                setToast(first.message);
              },
              gate.ok ? null : gate.reason,
            )}
            {btn(
              scannerState === 'paused' ? 'Resume scan' : 'Pause scan',
              scannerState === 'paused'
                ? <Play size={11} aria-hidden="true" />
                : <Pause size={11} aria-hidden="true" />,
              async () => {
                const resp = scannerState === 'paused' ? await resumeScanner() : await pauseScanner();
                setToast(
                  resp?.message ??
                    resp?.error ??
                    (scannerState === 'paused' ? 'Scanner resume sent.' : 'Scanner pause sent.'),
                );
              },
            )}
            {btn('Settings', <Settings size={11} aria-hidden="true" />, () => setActiveTab('settings'))}
            {btn('Missing', <LayoutGrid size={11} aria-hidden="true" />, () => {
              void ensurePages({ trigger: 'manual', manual: true, underlying: market?.underlying ?? 'NIFTY', toast: true });
            })}
          </div>
          {gate.warning && (
            <div className="dim" style={{ fontSize: 9, marginTop: 5 }} role="status">{gate.warning}</div>
          )}
        </>
      )}
    </div>
  );
}

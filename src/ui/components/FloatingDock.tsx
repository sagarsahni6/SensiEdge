import { useEffect, useState } from 'react';
import {
  ChevronDown, LayoutGrid, Pause, Play, Radar, RefreshCw, Settings, Trophy, Wrench,
} from 'lucide-react';
import { getActiveMarket, useAppStore } from '../../store/useAppStore';
import { liveStatus } from '../../engine/realtime';
import { openInSensibullBuilder } from '../../exports/builder-bridge';
import { autoOpenSummary, ensurePages } from '../auto-open-client';

/**
 * Floating action dock inside extension UI (side panel + dashboard).
 * Same actions as the Sensibull-page overlay; corner-anchored,
 * collapsible, persisted in profit settings. Builder gated on
 * freshness + selection + kill switch.
 */
export function FloatingDock() {
  const hub = useAppStore((s) => s.hub);
  const settings = useAppStore((s) => s.settings);
  const updateSettings = useAppStore((s) => s.updateSettings);
  const setActiveTab = useAppStore((s) => s.setActiveTab);
  const setToast = useAppStore((s) => s.setToast);
  const scanProgress = useAppStore((s) => s.scanProgress);
  const strategies = useAppStore((s) => s.strategies);
  const selectedStrategyId = useAppStore((s) => s.selectedStrategyId);
  const autoOpenStatus = useAppStore((s) => s.autoOpenStatus);
  const market = getActiveMarket(hub);
  const [nowMs, setNowMs] = useState(Date.now());
  useEffect(() => {
    const id = window.setInterval(() => setNowMs(Date.now()), 1000);
    return () => window.clearInterval(id);
  }, []);
  const live = liveStatus(market, nowMs, settings.profit.freshnessMaxAgeSec);
  const selected = strategies.find((s) => s.id === selectedStrategyId) ?? null;
  const builderDisabledReason = !selected
    ? 'Select a strategy first'
    : live.status !== 'LIVE'
      ? `Data ${live.status} — NO-TRADE`
      : settings.profit.alertsPaused
        ? 'Kill switch paused — NO-TRADE'
        : null;

  const collapsed = settings.profit.dockCollapsed;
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
      style={{ justifyContent: 'flex-start' }}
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
        width: collapsed ? 'auto' : 168,
      }}
    >
      <div style={{ display: 'flex', alignItems: 'center', gap: 6 }}>
        <span
          aria-label={live.label}
          title={live.label}
          style={{
            width: 8, height: 8, borderRadius: '50%', flex: 'none',
            background: live.status === 'LIVE' ? '#22c55e' : '#ef4444',
          }}
        />
        <strong style={{ fontSize: 10 }}>{live.status}{live.ageSec !== null ? ` ${live.ageSec}s` : ''}</strong>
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
          <LayoutGrid size={11} />
        </button>
        <button
          className="btn btn-xs btn-icon"
          aria-label={collapsed ? 'Expand dock' : 'Collapse dock'}
          title={collapsed ? 'Expand' : 'Collapse'}
          onClick={() => updateSettings({ profit: { ...settings.profit, dockCollapsed: !collapsed } })}
        >
          <ChevronDown size={11} style={{ transform: collapsed ? 'rotate(-90deg)' : undefined }} />
        </button>
      </div>
      {!collapsed && (
        <>
        <div className="dim" style={{ fontSize: 9, marginTop: 5 }} role="status" title={autoOpenStatus?.lastMessage}>
          {autoOpenSummary(autoOpenStatus, settings.profit.autoOpen.mode)}
        </div>
        <div style={{ display: 'grid', gridTemplateColumns: '1fr 1fr', gap: 4, marginTop: 6 }}>
          {btn('3 Tabs', <LayoutGrid size={11} />, () => {
            chrome.runtime.sendMessage(
              { type: 'OPEN_SENSIBULL_SUITE', underlying: market?.underlying ?? 'NIFTY' },
              (resp) => setToast(resp?.message ?? resp?.error ?? 'Opened Sensibull tabs.'),
            );
          })}
          {btn(
            scanProgress.scanning ? `${scanProgress.done}/${scanProgress.total}` : 'Scan',
            <Radar size={11} />,
            () => { void ensurePages({ trigger: 'scan', underlying: market?.underlying }); setActiveTab('universe'); },
          )}
          {btn('Top 5', <Trophy size={11} />, () => {
            void ensurePages({ trigger: 'top5', underlying: market?.underlying });
            setActiveTab('universe');
          })}
          {btn('Refresh', <RefreshCw size={11} />, async () => {
            const ensured = await ensurePages({ trigger: 'refresh', underlying: market?.underlying });
            chrome.runtime.sendMessage({ type: 'GET_STATE' }, (resp) => {
              if (resp?.ok && resp.state) useAppStore.getState().setHub(resp.state);
              setToast(ensured?.message ?? 'Resynced from Sensibull tabs.');
            });
          })}
          {btn('Builder', <Wrench size={11} />, async () => {
            if (!selected || !market) return;
            const res = await openInSensibullBuilder(
              selected.name, market.underlying, selected.legs, selected.analytics, selected.rationale,
            );
            setToast(res.message);
          }, builderDisabledReason)}
          {btn(
            settings.profit.alertsPaused ? 'Resume' : 'Pause',
            settings.profit.alertsPaused ? <Play size={11} /> : <Pause size={11} />,
            () =>
              updateSettings({
                profit: { ...settings.profit, alertsPaused: !settings.profit.alertsPaused },
              }),
          )}
          {btn('Settings', <Settings size={11} />, () => setActiveTab('settings'))}
          {btn('Missing', <LayoutGrid size={11} />, () => {
            void ensurePages({ trigger: 'manual', manual: true, underlying: market?.underlying ?? 'NIFTY', toast: true });
          })}
        </div>
        </>
      )}
    </div>
  );
}

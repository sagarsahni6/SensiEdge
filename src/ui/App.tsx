import { Suspense, lazy, useEffect, useRef } from 'react';
import {
  Activity, BarChart3, BookOpen, Compass, Crosshair, FlaskConical, Grid3X3,
  History, Layers, LineChart, Radar, Settings, Sparkles, Table2, Wrench, Zap,
} from 'lucide-react';
import { STORAGE_V2_KEY, getActiveMarket, normalizeActiveTab, useAppStore, type ActiveTab } from '../store/useAppStore';
import type { PortBroadcastMessage } from '../types/messages';
import { MarketBar } from './components/MarketBar';
import { DashboardView } from './components/DashboardView';
import { FloatingDock } from './components/FloatingDock';
import { FirstRunChecklist } from './components/FirstRunChecklist';

// Code-split heavy views (ECharts etc.) out of the initial dashboard bundle.
const BiasPanel = lazy(() => import('./components/BiasPanel').then((m) => ({ default: m.BiasPanel })));
const PlaybooksBar = lazy(() => import('./components/PlaybooksBar').then((m) => ({ default: m.PlaybooksBar })));
const FilterBar = lazy(() => import('./components/FilterBar').then((m) => ({ default: m.FilterBar })));
const AutoSuggestView = lazy(() => import('./components/AutoSuggestView').then((m) => ({ default: m.AutoSuggestView })));
const GammaBlastView = lazy(() => import('./components/GammaBlastView').then((m) => ({ default: m.GammaBlastView })));
const StrategyList = lazy(() => import('./components/StrategyList').then((m) => ({ default: m.StrategyList })));
const StrategyDetail = lazy(() => import('./components/StrategyDetail').then((m) => ({ default: m.StrategyDetail })));
const CompareView = lazy(() => import('./components/CompareView').then((m) => ({ default: m.CompareView })));
const ChainExplorer = lazy(() => import('./components/ChainExplorer').then((m) => ({ default: m.ChainExplorer })));
const BuilderView = lazy(() => import('./components/BuilderView').then((m) => ({ default: m.BuilderView })));
const MatrixView = lazy(() => import('./components/MatrixView').then((m) => ({ default: m.MatrixView })));
const SnapshotsView = lazy(() => import('./components/SnapshotsView').then((m) => ({ default: m.SnapshotsView })));
const SettingsView = lazy(() => import('./components/SettingsView').then((m) => ({ default: m.SettingsView })));
const JournalView = lazy(() => import('./components/JournalView').then((m) => ({ default: m.JournalView })));
const EdgeView = lazy(() => import('./components/EdgeView').then((m) => ({ default: m.EdgeView })));
const BacktestView = lazy(() => import('./components/BacktestView').then((m) => ({ default: m.BacktestView })));
import { evaluateSmartAlerts } from '../engine/smart-alerts';
import { notifyOnce } from './notify';
import { liveStatus } from '../engine/realtime';
import { ensurePages } from './auto-open-client';
import { getScannerStatus } from './scanner-client';
import type { AutoOpenStatus } from '../engine/auto-open';
import { rerankOpportunities, type ScannerStatus } from './utils/opportunities';

type NavGroupId = 'discover' | 'strategies' | 'build' | 'analytics' | 'settings';

interface NavGroup {
  id: NavGroupId;
  label: string;
  icon: typeof Sparkles;
  tabs: Array<{ id: ActiveTab; label: string; icon: typeof Sparkles }>;
}

const NAV_GROUPS: NavGroup[] = [
  {
    id: 'discover', label: 'Discover', icon: Compass,
    tabs: [
      { id: 'dashboard', label: 'Live Dashboard', icon: Radar },
      { id: 'auto', label: 'Auto Brief', icon: Sparkles },
      { id: 'blast', label: 'Gamma Blast', icon: Zap },
      { id: 'edge', label: 'Edge Scanner', icon: Crosshair },
    ],
  },
  {
    id: 'strategies', label: 'Strategies', icon: BarChart3,
    tabs: [
      { id: 'scan', label: 'Scan', icon: BarChart3 },
      { id: 'detail', label: 'Payoff', icon: LineChart },
      { id: 'compare', label: 'Compare', icon: Layers },
    ],
  },
  {
    id: 'build', label: 'Build', icon: Wrench,
    tabs: [
      { id: 'chain', label: 'Chain', icon: Table2 },
      { id: 'builder', label: 'Builder', icon: Wrench },
    ],
  },
  {
    id: 'analytics', label: 'Analytics', icon: Activity,
    tabs: [
      { id: 'matrix', label: 'Matrix & OI', icon: Grid3X3 },
      { id: 'trends', label: 'Trends', icon: History },
      { id: 'journal', label: 'Journal', icon: BookOpen },
      { id: 'backtest', label: 'Backtest', icon: FlaskConical },
    ],
  },
  {
    id: 'settings', label: 'Settings', icon: Settings,
    tabs: [{ id: 'settings', label: 'Settings', icon: Settings }],
  },
];

function groupForTab(tab: ActiveTab): NavGroup {
  return NAV_GROUPS.find((g) => g.tabs.some((t) => t.id === tab)) ?? NAV_GROUPS[0];
}

function requestStateAndScanner(): void {
  try {
    chrome.runtime.sendMessage({ type: 'GET_STATE' }, (resp) => {
      void chrome.runtime.lastError;
      if (resp?.ok && resp.state) useAppStore.getState().setHub(resp.state);
      const scanner = (resp as { scanner?: ScannerStatus } | undefined)?.scanner;
      if (scanner) useAppStore.getState().setScannerStatus(scanner);
    });
    void getScannerStatus();
  } catch { /* outside extension */ }
}

export function App({ isDashboard }: { isDashboard: boolean }) {
  const activeTab = useAppStore((s) => s.activeTab);
  const compareCount = useAppStore((s) => s.compareIds.length + s.pinnedStrategyIds.length);
  const setActiveTab = useAppStore((s) => s.setActiveTab);
  const settings = useAppStore((s) => s.settings);
  const toast = useAppStore((s) => s.toast);
  const hydrateSettings = useAppStore((s) => s.hydrateSettings);
  const runGeneration = useAppStore((s) => s.runGeneration);
  const reconnectRef = useRef<{ attempts: number; timer: number | null }>({ attempts: 0, timer: null });

  useEffect(() => {
    void (async () => {
      await hydrateSettings();
      void ensurePages({ trigger: 'ui-load' });
      requestStateAndScanner();
    })();
    let onStorage:
      | ((changes: Record<string, chrome.storage.StorageChange>, area: string) => void)
      | null = null;
    try {
      chrome.runtime.sendMessage({ type: 'GET_AUTO_OPEN_STATUS' }, (resp) => {
        void chrome.runtime.lastError;
        if (resp?.autoOpen) useAppStore.getState().setAutoOpenStatus(resp.autoOpen as AutoOpenStatus);
      });
      onStorage = (changes, area) => {
        if (area !== 'local') return;
        const nextAuto = changes['sensiedge-auto-open-status']?.newValue as AutoOpenStatus | undefined;
        if (nextAuto) useAppStore.getState().setAutoOpenStatus(nextAuto);
        const scanner = changes['sensiedge-scanner-status']?.newValue as ScannerStatus | undefined;
        if (scanner) useAppStore.getState().setScannerStatus(scanner);
        const pendingTab = changes['sensiedge-pending-tab']?.newValue as string | undefined;
        if (pendingTab) {
          useAppStore.getState().setActiveTab(normalizeActiveTab(pendingTab));
          void chrome.storage?.local?.remove?.('sensiedge-pending-tab');
        }
        const nextV2 = changes[STORAGE_V2_KEY]?.newValue;
        if (nextV2) {
          useAppStore.getState().applyExternalStorageState(nextV2);
        }
      };
      chrome.storage?.onChanged?.addListener(onStorage);
    } catch { /* outside extension */ }

    // Port with reconnect + exponential backoff; on every (re)connect we
    // resync hub state and scanner status so MV3 worker restarts heal.
    let port: chrome.runtime.Port | null = null;
    let disposed = false;
    const connect = () => {
      if (disposed) return;
      try {
        port = chrome.runtime.connect({ name: 'sensiedge-ui' });
        reconnectRef.current.attempts = 0;
        port.onMessage.addListener((msg: PortBroadcastMessage & { scanner?: ScannerStatus }) => {
          if (msg?.type === 'STATE_UPDATE' && msg.state) {
            useAppStore.getState().setHub(msg.state);
          }
          if (msg?.scanner) useAppStore.getState().setScannerStatus(msg.scanner);
        });
        port.onDisconnect.addListener(() => {
          void chrome.runtime.lastError;
          if (disposed) return;
          const attempts = reconnectRef.current.attempts + 1;
          reconnectRef.current.attempts = attempts;
          const delay = Math.min(30_000, 500 * 2 ** Math.min(attempts, 6));
          reconnectRef.current.timer = window.setTimeout(() => {
            connect();
          }, delay);
        });
        requestStateAndScanner();
      } catch {
        /* outside extension runtime */
      }
    };
    connect();
    return () => {
      disposed = true;
      if (reconnectRef.current.timer) window.clearTimeout(reconnectRef.current.timer);
      if (onStorage) {
        try {
          chrome.storage?.onChanged?.removeListener(onStorage);
        } catch { /* ignore */ }
      }
      try {
        port?.disconnect();
      } catch { /* ignore */ }
    };
  }, [hydrateSettings]);

  useEffect(() => {
    try {
      void chrome.storage?.local?.get?.('sensiedge-pending-tab').then((res) => {
        const tab = res?.['sensiedge-pending-tab'] as string | undefined;
        if (tab) {
          setActiveTab(normalizeActiveTab(tab));
          void chrome.storage?.local?.remove?.('sensiedge-pending-tab');
        }
      }).catch(() => {});
    } catch { /* outside extension */ }
  }, [setActiveTab]);

  // Publish honest dock/overlay state: freshness + selection only.
  // Notifications and scanner pause never gate recommendations here.
  const hub = useAppStore((s) => s.hub);
  const opportunities = useAppStore((s) => s.opportunities);
  const selectedOpportunityId = useAppStore((s) => s.selectedOpportunityId);
  const scannerStatus = useAppStore((s) => s.scannerStatus);
  const weights = useAppStore((s) => s.filters.weights);
  useEffect(() => {
    const market = getActiveMarket(hub);
    const now = Date.now();
    const live = liveStatus(market, now, settings.profit.freshnessMaxAgeSec);
    const reranked = rerankOpportunities(opportunities, weights);
    const top = reranked.find((o) => !o.stale) ?? reranked[0] ?? null;
    const selected = reranked.find((o) => o.id === selectedOpportunityId) ?? top;
    const gatesPass = Boolean(selected && !selected.stale && live.status === 'LIVE');
    const gateReason = !selected
      ? 'No strategy selected.'
      : selected.stale || live.status !== 'LIVE'
        ? 'Data stale — refresh before manual Builder hand-off.'
        : `Open ${selected.strategy.name} in Sensibull Builder (no order placed).`;
    const verdict = !selected
      ? 'NO_TRADE'
      : selected.breakdown.total >= 70 && !selected.stale
        ? 'HIGH_CONVICTION'
        : 'MODERATE';
    const dataAgeSec =
      selected?.dataUpdatedAt != null ? Math.max(0, (now - selected.dataUpdatedAt) / 1000) : live.ageSec;
    try {
      void chrome.storage?.local?.set?.({
        'sensiedge-dock-state': {
          updatedAt: now,
          verdict,
          dataStatus: live.status,
          scannerState: scannerStatus?.state ?? 'idle',
          topPickLabel: top ? `${top.symbol} ${top.strategy.name}` : null,
          topBalancedScore: top ? top.breakdown.total : null,
          validStrategyCount: reranked.length,
          selected: selected
            ? {
                name: selected.strategy.name,
                underlying: selected.symbol,
                generatedAt: selected.generatedAt,
                dataUpdatedAt: selected.dataUpdatedAt,
                stale: selected.stale,
                legs: selected.strategy.legs.map((l) => ({
                  expiry: l.expiry, strike: l.strike, optionType: l.optionType,
                  action: l.action, lots: l.lots, lotSize: l.lotSize,
                  entryPrice: l.entryPrice, tradingsymbol: l.tradingsymbol,
                })),
              }
            : null,
          gatesPass,
          gateReason,
          dataUpdatedAt: selected?.dataUpdatedAt ?? undefined,
          dataAgeSec,
          builderWarning: gatesPass ? '' : gateReason,
        },
      });
    } catch { /* outside extension */ }
  }, [hub, opportunities, selectedOpportunityId, scannerStatus, settings.profit.freshnessMaxAgeSec, weights]);

  // Smart alerts: stale feed / wall break / IV spike (per-type toggles in notify).
  const snapshots = useAppStore((s) => s.snapshots);
  useEffect(() => {
    if (!hub || !settings.profit.alertsEnabled) return;
    const market = getActiveMarket(hub);
    if (!market) return;
    const symSnaps = snapshots.filter((r) => r.underlying.toUpperCase() === market.underlying.toUpperCase());
    for (const a of evaluateSmartAlerts(market, symSnaps, Date.now(), settings.profit.freshnessMaxAgeSec)) {
      notifyOnce(a.key, a.title, a.message, true);
    }
  }, [hub, snapshots, settings.profit]);

  useEffect(() => {
    if (!settings.autoRefreshSec) return;
    const id = window.setInterval(() => runGeneration(), settings.autoRefreshSec * 1000);
    return () => window.clearInterval(id);
  }, [settings.autoRefreshSec, runGeneration]);

  const activeGroup = groupForTab(activeTab);

  const renderView = (tab: ActiveTab) => {
    switch (tab) {
      case 'dashboard': return <DashboardView />;
      case 'auto': return <AutoSuggestView />;
      case 'blast': return <GammaBlastView />;
      case 'edge': return <EdgeView />;
      case 'scan':
        return (
          <div style={{ display: 'flex', flexDirection: 'column', gap: 10 }}>
            <BiasPanel />
            <PlaybooksBar />
            <FilterBar />
            <StrategyList />
          </div>
        );
      case 'detail': return <StrategyDetail />;
      case 'compare': return <CompareView />;
      case 'journal': return <JournalView />;
      case 'backtest': return <BacktestView />;
      case 'chain': return <ChainExplorer />;
      case 'builder': return <BuilderView />;
      case 'matrix': return <MatrixView />;
      case 'trends': return <SnapshotsView />;
      case 'settings': return <SettingsView />;
    }
  };

  return (
    <div className="app-shell">
      <MarketBar isDashboard={isDashboard} />
      {!isDashboard ? (
        <>
          <nav className="nav-dock" aria-label="Primary sections">
            {NAV_GROUPS.map((grp) => {
              const Icon = grp.icon;
              const isSelected = grp.id === activeGroup.id;
              return (
                <button
                  key={grp.id}
                  aria-current={isSelected ? 'page' : undefined}
                  className={`dock-btn ${isSelected ? 'active' : ''}`}
                  onClick={() => setActiveTab(grp.tabs[0].id)}
                >
                  <Icon size={15} strokeWidth={2} aria-hidden="true" />
                  <span>{grp.label}</span>
                </button>
              );
            })}
          </nav>
          {activeGroup.tabs.length > 1 && (
            <nav className="sub-nav" aria-label={`${activeGroup.label} views`}>
              {activeGroup.tabs.map(({ id, label, icon: Icon }) => {
                const isActive = activeTab === id;
                const badge = id === 'compare' && compareCount > 0 ? ` (${compareCount})` : '';
                return (
                  <button
                    key={id}
                    aria-current={isActive ? 'page' : undefined}
                    className={`seg-btn ${isActive ? 'active' : ''}`}
                    onClick={() => setActiveTab(id)}
                  >
                    <Icon size={12} aria-hidden="true" />
                    <span>{label}{badge}</span>
                  </button>
                );
              })}
            </nav>
          )}
          <main className="main-scroll">
            <FirstRunChecklist />
            <Suspense fallback={<div className="card" role="status">Loading view…</div>}>
              {activeTab === 'settings' || activeTab === 'detail' || activeTab === 'matrix' ? (
                <div className="card dim" style={{ fontSize: 11 }}>
                  {activeTab === 'settings'
                    ? 'Settings are displayed in the left column.'
                    : activeTab === 'detail'
                      ? 'Payoff & Strategy Detail are displayed in the right column.'
                      : 'Scenario Matrix & OI Charts are displayed in the right column.'}
                </div>
              ) : (
                renderView(activeTab)
              )}
            </Suspense>
          </main>
        </>
      ) : (
        <main className="dashboard-grid"><Suspense fallback={<div className="card" role="status">Loading dashboard…</div>}>
          <div className="dash-col">
            <FirstRunChecklist />
            <BiasPanel />
            <PlaybooksBar />
            <FilterBar />
            <SettingsView />
          </div>
          <div className="dash-col">
            <nav className="card" style={{ padding: '7px 9px' }} aria-label="Workbench views">
              <div className="chip-grid">
                {NAV_GROUPS.flatMap((g) => g.tabs).map(({ id, label, icon: Icon }) => (
                  <button
                    key={id}
                    aria-current={activeTab === id ? 'page' : undefined}
                    className={`chip ${activeTab === id ? 'active' : ''}`}
                    onClick={() => setActiveTab(id)}
                  >
                    <Icon size={11} aria-hidden="true" /> {label}
                    {id === 'compare' && compareCount > 0 ? ` (${compareCount})` : ''}
                  </button>
                ))}
              </div>
            </nav>
            <Suspense fallback={<div className="card" role="status">Loading view…</div>}>
              {activeTab === 'settings' || activeTab === 'detail' || activeTab === 'matrix' ? (
                <div className="card dim" style={{ fontSize: 11 }}>
                  {activeTab === 'settings'
                    ? 'Settings are displayed in the left column.'
                    : activeTab === 'detail'
                      ? 'Payoff & Strategy Detail are displayed in the right column.'
                      : 'Scenario Matrix & OI Charts are displayed in the right column.'}
                </div>
              ) : (
                renderView(activeTab)
              )}
            </Suspense>
          </div>
          <div className="dash-col">
            <StrategyDetail />
            <MatrixView />
          </div>
        </Suspense></main>
      )}
      <FloatingDock />
      {toast && (
        <div className="toast" role="status" aria-live="polite" aria-atomic="true">
          {toast}
        </div>
      )}
    </div>
  );
}

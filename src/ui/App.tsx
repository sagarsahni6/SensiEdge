import { useEffect } from 'react';
import {
  Activity,
  BarChart3,
  Compass,
  Crosshair,
  FlaskConical,
  Grid3X3,
  History,
  Layers,
  LineChart,
  Radar,
  Settings,
  Sparkles,
  Table2,
  Target,
  BookOpen,
  ShieldAlert,
  Wrench,
  Zap,
} from 'lucide-react';
import { useAppStore, type ActiveTab } from '../store/useAppStore';
import type { PortBroadcastMessage } from '../types/messages';
import { MarketBar } from './components/MarketBar';
import { BiasPanel } from './components/BiasPanel';
import { PlaybooksBar } from './components/PlaybooksBar';
import { FilterBar } from './components/FilterBar';
import { AutoSuggestView } from './components/AutoSuggestView';
import { GammaBlastView } from './components/GammaBlastView';
import { ScannerView } from './components/ScannerView';
import { StrategyList } from './components/StrategyList';
import { StrategyDetail } from './components/StrategyDetail';
import { CompareView } from './components/CompareView';
import { ChainExplorer } from './components/ChainExplorer';
import { BuilderView } from './components/BuilderView';
import { MatrixView } from './components/MatrixView';
import { SnapshotsView } from './components/SnapshotsView';
import { SettingsView } from './components/SettingsView';
import { SolverView } from './components/SolverView';
import { JournalView } from './components/JournalView';
import { ExitRiskView } from './components/ExitRiskView';
import { FloatingDock } from './components/FloatingDock';
import { EdgeView } from './components/EdgeView';
import { BacktestView } from './components/BacktestView';
import { FirstRunChecklist } from './components/FirstRunChecklist';
import { evaluateSmartAlerts } from '../engine/smart-alerts';
import { notifyOnce } from './notify';
import { getActiveMarket } from '../store/useAppStore';
import { liveStatus } from '../engine/realtime';
import { ensurePages } from './auto-open-client';
import type { AutoOpenStatus } from '../engine/auto-open';

type NavGroupId = 'discover' | 'strategies' | 'build' | 'analytics' | 'settings';

interface NavGroup {
  id: NavGroupId;
  label: string;
  icon: typeof Sparkles;
  tabs: Array<{ id: ActiveTab; label: string; icon: typeof Sparkles }>;
}

const NAV_GROUPS: NavGroup[] = [
  {
    id: 'discover',
    label: 'Discover',
    icon: Compass,
    tabs: [
      { id: 'auto', label: 'Auto Brief', icon: Sparkles },
      { id: 'blast', label: 'Gamma Blast', icon: Zap },
      { id: 'universe', label: 'Universe', icon: Radar },
      { id: 'edge', label: 'Edge Scanner', icon: Crosshair },
    ],
  },
  {
    id: 'strategies',
    label: 'Strategies',
    icon: BarChart3,
    tabs: [
      { id: 'scan', label: 'Scan', icon: BarChart3 },
      { id: 'detail', label: 'Payoff', icon: LineChart },
      { id: 'compare', label: 'Compare', icon: Layers },
      { id: 'solver', label: 'Target Solver', icon: Target },
    ],
  },
  {
    id: 'build',
    label: 'Build',
    icon: Wrench,
    tabs: [
      { id: 'chain', label: 'Chain', icon: Table2 },
      { id: 'builder', label: 'Builder', icon: Wrench },
    ],
  },
  {
    id: 'analytics',
    label: 'Analytics',
    icon: Activity,
    tabs: [
      { id: 'matrix', label: 'Matrix & OI', icon: Grid3X3 },
      { id: 'trends', label: 'Trends', icon: History },
      { id: 'journal', label: 'Journal', icon: BookOpen },
      { id: 'exit', label: 'Exit & Risk', icon: ShieldAlert },
      { id: 'backtest', label: 'Backtest', icon: FlaskConical },
    ],
  },
  {
    id: 'settings',
    label: 'Settings',
    icon: Settings,
    tabs: [{ id: 'settings', label: 'Settings', icon: Settings }],
  },
];

function groupForTab(tab: ActiveTab): NavGroup {
  return NAV_GROUPS.find((g) => g.tabs.some((t) => t.id === tab)) ?? NAV_GROUPS[0];
}

export function App({ isDashboard }: { isDashboard: boolean }) {
  const activeTab = useAppStore((s) => s.activeTab);
  const pinnedCount = useAppStore((s) => s.pinnedStrategyIds.length);
  const setActiveTab = useAppStore((s) => s.setActiveTab);
  const setHub = useAppStore((s) => s.setHub);
  const settings = useAppStore((s) => s.settings);
  const toast = useAppStore((s) => s.toast);
  const hydrateSettings = useAppStore((s) => s.hydrateSettings);
  const runGeneration = useAppStore((s) => s.runGeneration);

  useEffect(() => {
    void (async () => {
      await hydrateSettings();
      try {
        const res = await chrome.storage?.local?.get?.('sensiedge-alerts-paused');
        const paused = res?.['sensiedge-alerts-paused'];
        if (typeof paused === 'boolean') {
          const cur = useAppStore.getState().settings;
          if (cur.profit.alertsPaused !== paused) {
            useAppStore.setState({
              settings: { ...cur, profit: { ...cur.profit, alertsPaused: paused } },
            });
          }
        }
      } catch { /* outside extension */ }
      // When-needed auto-open on first load (mode/cooldown enforced in SW).
      void ensurePages({ trigger: 'ui-load' });
    })();
    let onStorage:
      | ((changes: Record<string, chrome.storage.StorageChange>, area: string) => void)
      | null = null;
    try {
      chrome.runtime.sendMessage({ type: 'GET_AUTO_OPEN_STATUS' }, (resp) => {
        if (resp?.autoOpen) useAppStore.getState().setAutoOpenStatus(resp.autoOpen as AutoOpenStatus);
      });
      onStorage = (changes, area) => {
        if (area !== 'local') return;
        const nextAuto = changes['sensiedge-auto-open-status']?.newValue as AutoOpenStatus | undefined;
        if (nextAuto) useAppStore.getState().setAutoOpenStatus(nextAuto);
        const pendingTab = changes['sensiedge-pending-tab']?.newValue as ActiveTab | undefined;
        if (pendingTab) {
          useAppStore.getState().setActiveTab(pendingTab);
          void chrome.storage?.local?.remove?.('sensiedge-pending-tab');
        }
        if ('sensiedge-alerts-paused' in changes) {
          const paused = changes['sensiedge-alerts-paused']?.newValue;
          if (typeof paused === 'boolean') {
            const cur = useAppStore.getState().settings;
            if (cur.profit.alertsPaused !== paused) {
              useAppStore.setState({
                settings: { ...cur, profit: { ...cur.profit, alertsPaused: paused } },
              });
            }
          }
        }
      };
      chrome.storage?.onChanged?.addListener(onStorage);
    } catch { /* outside extension */ }
    let port: chrome.runtime.Port | null = null;
    try {
      port = chrome.runtime.connect({ name: 'sensiedge-ui' });
      port.onMessage.addListener((msg: PortBroadcastMessage) => {
        if (msg?.type === 'STATE_UPDATE' && msg.state) {
          setHub(msg.state);
        }
      });
      chrome.runtime.sendMessage({ type: 'GET_STATE' }, (resp) => {
        if (resp?.ok && resp.state) setHub(resp.state);
      });
    } catch {
      // ignore outside extension runtime
    }
    return () => {
      if (onStorage) {
        try {
          chrome.storage?.onChanged?.removeListener(onStorage);
        } catch { /* ignore */ }
      }
      port?.disconnect();
    };
  }, [hydrateSettings, setHub]);

  // Overlay integration: consume pending tab requested from Sensibull-page dock.
  useEffect(() => {
    try {
      void chrome.storage?.local?.get?.('sensiedge-pending-tab').then((res) => {
        const tab = res?.['sensiedge-pending-tab'] as ActiveTab | undefined;
        if (tab) {
          setActiveTab(tab);
          void chrome.storage?.local?.remove?.('sensiedge-pending-tab');
        }
      }).catch(() => {});
    } catch { /* outside extension */ }
  }, [setActiveTab]);

  // Publish real gate state for the overlay (never fabricated there).
  const hub = useAppStore((s) => s.hub);
  const strategies = useAppStore((s) => s.strategies);
  const selectedStrategyId = useAppStore((s) => s.selectedStrategyId);
  useEffect(() => {
    const market = getActiveMarket(hub);
    const live = liveStatus(market, Date.now(), settings.profit.freshnessMaxAgeSec);
    const selected = strategies.find((s) => s.id === selectedStrategyId) ?? null;
    const score = selected?.score?.total ?? null;
    const verdict: 'HIGH_CONVICTION' | 'MODERATE' | 'NO_TRADE' | null =
      live.status !== 'LIVE' || settings.profit.alertsPaused
        ? 'NO_TRADE'
        : score === null
          ? null
          : score >= 70
            ? 'HIGH_CONVICTION'
            : score >= 55
              ? 'MODERATE'
              : 'NO_TRADE';
    const gatesPass =
      Boolean(selected) &&
      live.status === 'LIVE' &&
      !settings.profit.alertsPaused &&
      verdict !== 'NO_TRADE';
    try {
      void chrome.storage?.local?.set?.({
        'sensiedge-dock-state': {
          updatedAt: Date.now(),
          verdict,
          topPickLabel: selected && market ? `${market.underlying} ${selected.name}` : null,
          selected: selected && market
            ? {
                name: selected.name,
                underlying: market.underlying,
                legs: selected.legs.map((l) => ({
                  expiry: l.expiry, strike: l.strike, optionType: l.optionType,
                  action: l.action, lots: l.lots, lotSize: l.lotSize,
                  entryPrice: l.entryPrice, tradingsymbol: l.tradingsymbol,
                })),
              }
            : null,
          gatesPass,
          gateReason: !selected
            ? 'No strategy selected.'
            : live.status !== 'LIVE'
              ? `Data ${live.status}.`
              : settings.profit.alertsPaused
                ? 'Kill switch paused.'
                : verdict === 'NO_TRADE'
                  ? `Score ${Math.round(score ?? 0)} < 55 (NO-TRADE).`
                  : '',
          alertsPaused: settings.profit.alertsPaused,
          killSwitchBlocked: settings.profit.alertsPaused,
        },
      });
    } catch { /* outside extension */ }
  }, [hub, strategies, selectedStrategyId, settings.profit]);

  // Smart alerts: stale feed / wall break / IV spike (Chrome notifications).
  const snapshots = useAppStore((s) => s.snapshots);
  useEffect(() => {
    if (!hub || !settings.profit.alertsEnabled || settings.profit.alertsPaused) return;
    const market = getActiveMarket(hub);
    if (!market) return;
    for (const a of evaluateSmartAlerts(market, snapshots, Date.now(), settings.profit.freshnessMaxAgeSec)) {
      notifyOnce(a.key, a.title, a.message, true);
    }
  }, [hub, snapshots, settings.profit]);

  useEffect(() => {
    if (!settings.autoRefreshSec) return;
    const id = window.setInterval(() => {
      runGeneration();
    }, settings.autoRefreshSec * 1000);
    return () => window.clearInterval(id);
  }, [settings.autoRefreshSec, runGeneration]);

  const activeGroup = groupForTab(activeTab);

  return (
    <div className="app-shell">
      <MarketBar isDashboard={isDashboard} />

      {!isDashboard ? (
        <>
          <nav className="nav-dock" role="tablist" aria-label="Primary sections">
            {NAV_GROUPS.map((grp) => {
              const Icon = grp.icon;
              const isSelected = grp.id === activeGroup.id;
              return (
                <button
                  key={grp.id}
                  role="tab"
                  aria-selected={isSelected}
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
            <div className="sub-nav" role="tablist" aria-label={`${activeGroup.label} views`}>
              {activeGroup.tabs.map(({ id, label, icon: Icon }) => {
                const isActive = activeTab === id;
                const badge = id === 'compare' && pinnedCount > 0 ? ` (${pinnedCount})` : '';
                return (
                  <button
                    key={id}
                    role="tab"
                    aria-selected={isActive}
                    className={`seg-btn ${isActive ? 'active' : ''}`}
                    onClick={() => setActiveTab(id)}
                  >
                    <Icon size={12} aria-hidden="true" />
                    <span>{label}{badge}</span>
                  </button>
                );
              })}
            </div>
          )}

          <main className="main-scroll">
            <FirstRunChecklist />
            {activeTab === 'auto' && <AutoSuggestView />}
            {activeTab === 'blast' && <GammaBlastView />}
            {activeTab === 'universe' && <ScannerView />}
            {activeTab === 'edge' && <EdgeView />}
            {activeTab === 'scan' && (
              <div style={{ display: 'flex', flexDirection: 'column', gap: 10 }}>
                <BiasPanel />
                <PlaybooksBar />
                <FilterBar />
                <StrategyList />
              </div>
            )}
            {activeTab === 'detail' && <StrategyDetail />}
            {activeTab === 'compare' && <CompareView />}
            {activeTab === 'solver' && <SolverView />}
            {activeTab === 'journal' && <JournalView />}
            {activeTab === 'exit' && <ExitRiskView />}
            {activeTab === 'backtest' && <BacktestView />}
            {activeTab === 'chain' && <ChainExplorer />}
            {activeTab === 'builder' && <BuilderView />}
            {activeTab === 'matrix' && <MatrixView />}
            {activeTab === 'trends' && <SnapshotsView />}
            {activeTab === 'settings' && <SettingsView />}
          </main>
        </>
      ) : (
        <main className="dashboard-grid">
          <div className="dash-col">
            <BiasPanel />
            <PlaybooksBar />
            <FilterBar />
            <SettingsView />
          </div>
          <div className="dash-col">
            <div className="card" style={{ padding: '7px 9px' }}>
              <div className="chip-grid" role="tablist" aria-label="Workbench views">
                <button role="tab" aria-selected={activeTab === 'auto'} className={`chip ${activeTab === 'auto' ? 'active' : ''}`} onClick={() => setActiveTab('auto')}>
                  <Sparkles size={11} aria-hidden="true" /> Auto
                </button>
                <button role="tab" aria-selected={activeTab === 'blast'} className={`chip ${activeTab === 'blast' ? 'active' : ''}`} onClick={() => setActiveTab('blast')}>
                  <Zap size={11} aria-hidden="true" /> Blast
                </button>
                <button role="tab" aria-selected={activeTab === 'universe'} className={`chip ${activeTab === 'universe' ? 'active' : ''}`} onClick={() => setActiveTab('universe')}>
                  <Radar size={11} aria-hidden="true" /> Universe
                </button>
                <button role="tab" aria-selected={activeTab === 'edge'} className={`chip ${activeTab === 'edge' ? 'active' : ''}`} onClick={() => setActiveTab('edge')}>
                  <Crosshair size={11} aria-hidden="true" /> Edge
                </button>
                <button role="tab" aria-selected={activeTab === 'scan' || activeTab === 'detail' || activeTab === 'matrix'} className={`chip ${activeTab === 'scan' || activeTab === 'detail' || activeTab === 'matrix' ? 'active' : ''}`} onClick={() => setActiveTab('scan')}>
                  <BarChart3 size={11} aria-hidden="true" /> Ranked
                </button>
                <button role="tab" aria-selected={activeTab === 'compare'} className={`chip ${activeTab === 'compare' ? 'active' : ''}`} onClick={() => setActiveTab('compare')}>
                  <Layers size={11} aria-hidden="true" /> Compare{pinnedCount > 0 ? ` (${pinnedCount})` : ''}
                </button>
                <button role="tab" aria-selected={activeTab === 'solver'} className={`chip ${activeTab === 'solver' ? 'active' : ''}`} onClick={() => setActiveTab('solver')}>
                  <Target size={11} aria-hidden="true" /> Solver
                </button>
                <button role="tab" aria-selected={activeTab === 'chain'} className={`chip ${activeTab === 'chain' ? 'active' : ''}`} onClick={() => setActiveTab('chain')}>
                  <Table2 size={11} aria-hidden="true" /> Chain
                </button>
                <button role="tab" aria-selected={activeTab === 'builder'} className={`chip ${activeTab === 'builder' ? 'active' : ''}`} onClick={() => setActiveTab('builder')}>
                  <Wrench size={11} aria-hidden="true" /> Builder
                </button>
                <button role="tab" aria-selected={activeTab === 'trends'} className={`chip ${activeTab === 'trends' ? 'active' : ''}`} onClick={() => setActiveTab('trends')}>
                  <History size={11} aria-hidden="true" /> Trends
                </button>
                <button role="tab" aria-selected={activeTab === 'journal'} className={`chip ${activeTab === 'journal' ? 'active' : ''}`} onClick={() => setActiveTab('journal')}>
                  <BookOpen size={11} aria-hidden="true" /> Journal
                </button>
                <button role="tab" aria-selected={activeTab === 'exit'} className={`chip ${activeTab === 'exit' ? 'active' : ''}`} onClick={() => setActiveTab('exit')}>
                  <ShieldAlert size={11} aria-hidden="true" /> Exit & Risk
                </button>
                <button role="tab" aria-selected={activeTab === 'backtest'} className={`chip ${activeTab === 'backtest' ? 'active' : ''}`} onClick={() => setActiveTab('backtest')}>
                  <FlaskConical size={11} aria-hidden="true" /> Backtest
                </button>
              </div>
            </div>
            {activeTab === 'auto' ? (
              <AutoSuggestView />
            ) : activeTab === 'blast' ? (
              <GammaBlastView />
            ) : activeTab === 'universe' ? (
              <ScannerView />
            ) : activeTab === 'edge' ? (
              <EdgeView />
            ) : activeTab === 'builder' ? (
              <BuilderView />
            ) : activeTab === 'trends' ? (
              <SnapshotsView />
            ) : activeTab === 'chain' ? (
              <ChainExplorer />
            ) : activeTab === 'compare' ? (
              <CompareView />
            ) : activeTab === 'solver' ? (
              <SolverView />
            ) : activeTab === 'journal' ? (
              <JournalView />
            ) : activeTab === 'exit' ? (
              <ExitRiskView />
            ) : activeTab === 'backtest' ? (
              <BacktestView />
            ) : (
              <StrategyList />
            )}
          </div>
          <div className="dash-col">
            <StrategyDetail />
            <MatrixView />
          </div>
        </main>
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

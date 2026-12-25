import { useEffect } from 'react';
import {
  Activity,
  BarChart3,
  Compass,
  Grid3X3,
  History,
  Layers,
  LineChart,
  Radar,
  Settings,
  Sparkles,
  Table2,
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
    void hydrateSettings();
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
      port?.disconnect();
    };
  }, [hydrateSettings, setHub]);

  useEffect(() => {
    document.documentElement.setAttribute('data-theme', settings.theme);
  }, [settings.theme]);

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
            {activeTab === 'auto' && <AutoSuggestView />}
            {activeTab === 'blast' && <GammaBlastView />}
            {activeTab === 'universe' && <ScannerView />}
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
                <button role="tab" aria-selected={activeTab === 'scan' || activeTab === 'detail' || activeTab === 'matrix'} className={`chip ${activeTab === 'scan' || activeTab === 'detail' || activeTab === 'matrix' ? 'active' : ''}`} onClick={() => setActiveTab('scan')}>
                  <BarChart3 size={11} aria-hidden="true" /> Ranked
                </button>
                <button role="tab" aria-selected={activeTab === 'compare'} className={`chip ${activeTab === 'compare' ? 'active' : ''}`} onClick={() => setActiveTab('compare')}>
                  <Layers size={11} aria-hidden="true" /> Compare{pinnedCount > 0 ? ` (${pinnedCount})` : ''}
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
              </div>
            </div>
            {activeTab === 'auto' ? (
              <AutoSuggestView />
            ) : activeTab === 'blast' ? (
              <GammaBlastView />
            ) : activeTab === 'universe' ? (
              <ScannerView />
            ) : activeTab === 'builder' ? (
              <BuilderView />
            ) : activeTab === 'trends' ? (
              <SnapshotsView />
            ) : activeTab === 'chain' ? (
              <ChainExplorer />
            ) : activeTab === 'compare' ? (
              <CompareView />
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

      {toast && (
        <div className="toast" role="status" aria-live="polite" aria-atomic="true">
          {toast}
        </div>
      )}
    </div>
  );
}

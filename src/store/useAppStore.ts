import { create } from 'zustand';
import type {
  HubStateSnapshot,
  IntradaySnapshotRow,
  SnapshotDeltaWindow,
  UnderlyingMarketState,
} from '../types/market';
import type {
  ExtensionSettings,
  GeneratorFilters,
  MarketBiasReport,
  RankedStrategy,
  StrategyLeg,
} from '../types/strategy';
import { DEFAULT_CHARGES_CONFIG } from '../engine/charges';
import { DEFAULT_MARGIN_CONFIG } from '../engine/margin';
import { DEFAULT_FREEZE_QTY_MAP } from '../engine/order-slice';
import { DEFAULT_PRICING_CONFIG } from '../engine/payoff';
import { DEFAULT_SIZING_CONFIG, type SizingConfig } from '../engine/position-sizer';
import { BUILTIN_PLAYBOOKS, applyPlaybook, type StrategyPlaybook } from '../engine/playbooks';
import { DEFAULT_WATCHLIST_CONFIG, type EventRiskFlag, type WatchlistConfig } from '../engine/watchlist';
import { STRATEGY_FAMILIES } from '../engine/templates';
import { generateRankedStrategies } from '../engine/generator';
import { normalizeAutoOpenSettings, type AutoOpenStatus } from '../engine/auto-open';
import { DEFAULT_PROFIT_SETTINGS } from '../types/strategy';

export type ActiveTab = 'auto' | 'blast' | 'universe' | 'scan' | 'detail' | 'compare' | 'solver' | 'chain' | 'builder' | 'matrix' | 'trends' | 'journal' | 'exit' | 'edge' | 'backtest' | 'settings';

export const DEFAULT_FILTERS: GeneratorFilters = {
  mode: 'auto',
  manualDirection: 'NEUTRAL',
  targetPriceLow: null,
  targetPriceHigh: null,
  targetDateIso: null,
  targetIvShiftPts: 0,
  enabledFamilies: STRATEGY_FAMILIES.filter((f) => f.defaultSelected).map((f) => f.id),
  primaryExpiry: null,
  secondaryExpiry: null,
  minLegs: 2,
  maxLegs: 6,
  lots: 1,
  maxLossCap: null,
  maxMarginCap: null,
  minPopPct: 0,
  minRiskReward: 0,
  enforceLiquidity: true,
  skipBlockedStrikes: true,
  minLtp: 0.5,
  minOi: 0,
  minVolume: 0,
  maxResults: 24,
  maxSpreadPct: 20,
  maxQuoteAgeSec: 120,
  freshnessMaxAgeSec: 30,
  weights: {
    pop: 25,
    romEv: 25,
    oiSafety: 20,
    greeksQuality: 15,
    liquidityCost: 15,
  },
};

export const DEFAULT_SETTINGS: ExtensionSettings = {
  profit: { ...DEFAULT_PROFIT_SETTINGS, autoOpen: { ...DEFAULT_PROFIT_SETTINGS.autoOpen } },
  pricing: DEFAULT_PRICING_CONFIG,
  charges: DEFAULT_CHARGES_CONFIG,
  margin: DEFAULT_MARGIN_CONFIG,
  freezeQtyMap: DEFAULT_FREEZE_QTY_MAP,
  throttleMs: 1000,
  autoRefreshSec: 0,
};

interface AppStore {
  hub: HubStateSnapshot | null;
  activeTab: ActiveTab;
  isGenerating: boolean;
  scanProgress: { scanning: boolean; done: number; total: number };
  setScanProgress: (p: { scanning: boolean; done: number; total: number }) => void;
  lastScanTickCount: number;
  lastScanAt: number | null;
  evaluatedCount: number;
  filteredOutCount: number;
  bias: MarketBiasReport | null;
  strategies: RankedStrategy[];
  selectedStrategyId: string | null;
  pinnedStrategyIds: string[];
  exactMarginByStrategyId: Record<string, { total: number; span: number; exposure: number; hedgeBenefit: number }>;
  builderLegs: StrategyLeg[];
  builderName: string;
  filters: GeneratorFilters;
  settings: ExtensionSettings;
  snapshots: IntradaySnapshotRow[];
  deltas: SnapshotDeltaWindow[];
  sizingConfig: SizingConfig;
  watchlist: WatchlistConfig;
  customPlaybooks: StrategyPlaybook[];
  activePlaybookId: string | null;
  toast: string | null;
  autoOpenStatus: AutoOpenStatus | null;
  setAutoOpenStatus: (s: AutoOpenStatus | null) => void;

  setHub: (hub: HubStateSnapshot) => void;
  setActiveTab: (tab: ActiveTab) => void;
  setActiveUnderlying: (symbol: string) => void;
  updateFilters: (patch: Partial<GeneratorFilters>) => void;
  updateSettings: (patch: Partial<ExtensionSettings>) => void;
  updateSizingConfig: (patch: Partial<SizingConfig>) => void;
  updateWatchlist: (patch: Partial<WatchlistConfig>) => void;
  addEventFlag: (flag: EventRiskFlag) => void;
  removeEventFlag: (id: string) => void;
  applyPlaybookById: (id: string) => void;
  saveCustomPlaybook: (name: string, description: string) => void;
  deleteCustomPlaybook: (id: string) => void;
  selectStrategy: (id: string | null, switchToDetail?: boolean) => void;
  togglePinStrategy: (id: string) => void;
  clearPinnedStrategies: () => void;
  setExactMargin: (id: string, margin: { total: number; span: number; exposure: number; hedgeBenefit: number }) => void;
  loadStrategyIntoBuilder: (name: string, legs: StrategyLeg[]) => void;
  setBuilderLegs: (legs: StrategyLeg[], name?: string) => void;
  setToast: (msg: string | null) => void;
  runGeneration: () => void;
  setSnapshotsData: (snapshots: IntradaySnapshotRow[], deltas: SnapshotDeltaWindow[]) => void;
  hydrateSettings: () => Promise<void>;
  persistSettings: (settings: ExtensionSettings) => void;
}

const STORAGE_SETTINGS_KEY = 'sensiedge_settings_v1';
const STORAGE_V3_PREFS_KEY = 'sensiedge_v3_prefs_v1';
let genWorker: Worker | null = null;
let genReqSeq = 0;

function getWorker(): Worker | null {
  if (genWorker) return genWorker;
  try {
    genWorker = new Worker(new URL('../engine/worker.ts', import.meta.url), { type: 'module' });
    return genWorker;
  } catch {
    return null;
  }
}

export function getActiveMarket(hub: HubStateSnapshot | null): UnderlyingMarketState | null {
  if (!hub) return null;
  if (hub.activeUnderlying && hub.underlyings[hub.activeUnderlying]) {
    return hub.underlyings[hub.activeUnderlying];
  }
  const firstKey = Object.keys(hub.underlyings)[0];
  return firstKey ? hub.underlyings[firstKey] : null;
}

export const useAppStore = create<AppStore>((set, get) => ({
  hub: null,
  activeTab: 'auto',
  isGenerating: false,
  scanProgress: { scanning: false, done: 0, total: 0 },
  setScanProgress: (scanProgress) => set({ scanProgress }),
  lastScanTickCount: 0,
  lastScanAt: null,
  evaluatedCount: 0,
  filteredOutCount: 0,
  bias: null,
  strategies: [],
  selectedStrategyId: null,
  pinnedStrategyIds: [],
  exactMarginByStrategyId: {},
  builderLegs: [],
  builderName: 'Custom Strategy',
  filters: DEFAULT_FILTERS,
  settings: DEFAULT_SETTINGS,
  snapshots: [],
  deltas: [],
  sizingConfig: DEFAULT_SIZING_CONFIG,
  watchlist: DEFAULT_WATCHLIST_CONFIG,
  customPlaybooks: [],
  activePlaybookId: null,
  toast: null,
  autoOpenStatus: null,
  setAutoOpenStatus: (autoOpenStatus) => set({ autoOpenStatus }),

  setHub: (hub) => set({ hub }),
  setActiveTab: (activeTab) => set({ activeTab }),
  setActiveUnderlying: (symbol) => {
    chrome.runtime?.sendMessage?.({ type: 'SET_ACTIVE_UNDERLYING', underlying: symbol });
    set((s) => ({
      hub: s.hub ? { ...s.hub, activeUnderlying: symbol } : s.hub,
      filters: { ...s.filters, primaryExpiry: null, secondaryExpiry: null },
    }));
  },
  updateFilters: (patch) => set((s) => ({ filters: { ...s.filters, ...patch, lots: 1 } })),
  updateSizingConfig: (patch) =>
    set((s) => {
      const next = { ...s.sizingConfig, ...patch };
      void chrome.storage?.local?.set?.({ [STORAGE_V3_PREFS_KEY]: { sizingConfig: next, watchlist: s.watchlist, customPlaybooks: s.customPlaybooks } });
      return { sizingConfig: next };
    }),
  updateWatchlist: (patch) =>
    set((s) => {
      const next = { ...s.watchlist, ...patch };
      void chrome.storage?.local?.set?.({ [STORAGE_V3_PREFS_KEY]: { sizingConfig: s.sizingConfig, watchlist: next, customPlaybooks: s.customPlaybooks } });
      return { watchlist: next };
    }),
  addEventFlag: (flag) =>
    set((s) => {
      const next = { ...s.watchlist, eventFlags: [...s.watchlist.eventFlags, flag] };
      void chrome.storage?.local?.set?.({ [STORAGE_V3_PREFS_KEY]: { sizingConfig: s.sizingConfig, watchlist: next, customPlaybooks: s.customPlaybooks } });
      return { watchlist: next };
    }),
  removeEventFlag: (id) =>
    set((s) => {
      const next = { ...s.watchlist, eventFlags: s.watchlist.eventFlags.filter((f) => f.id !== id) };
      void chrome.storage?.local?.set?.({ [STORAGE_V3_PREFS_KEY]: { sizingConfig: s.sizingConfig, watchlist: next, customPlaybooks: s.customPlaybooks } });
      return { watchlist: next };
    }),
  applyPlaybookById: (id) =>
    set((s) => {
      const pb = [...BUILTIN_PLAYBOOKS, ...s.customPlaybooks].find((p) => p.id === id);
      if (!pb) return s;
      return { filters: { ...applyPlaybook(s.filters, pb), lots: 1 }, activePlaybookId: id };
    }),
  saveCustomPlaybook: (name, description) =>
    set((s) => {
      const pb: StrategyPlaybook = {
        id: `custom-${Date.now()}`,
        name: name.trim(),
        description: description.trim() || 'Saved filter profile',
        isBuiltin: false,
        patch: { ...s.filters },
      };
      const next = [...s.customPlaybooks, pb];
      void chrome.storage?.local?.set?.({ [STORAGE_V3_PREFS_KEY]: { sizingConfig: s.sizingConfig, watchlist: s.watchlist, customPlaybooks: next } });
      return { customPlaybooks: next, activePlaybookId: pb.id };
    }),
  deleteCustomPlaybook: (id) =>
    set((s) => {
      const next = s.customPlaybooks.filter((p) => p.id !== id);
      void chrome.storage?.local?.set?.({ [STORAGE_V3_PREFS_KEY]: { sizingConfig: s.sizingConfig, watchlist: s.watchlist, customPlaybooks: next } });
      return { customPlaybooks: next, activePlaybookId: s.activePlaybookId === id ? null : s.activePlaybookId };
    }),
  updateSettings: (patch) =>
    set((s) => {
      const next: ExtensionSettings = {
        ...s.settings,
        ...patch,
        pricing: patch.pricing ? { ...s.settings.pricing, ...patch.pricing } : s.settings.pricing,
        charges: patch.charges ? { ...s.settings.charges, ...patch.charges } : s.settings.charges,
        margin: patch.margin ? { ...s.settings.margin, ...patch.margin } : s.settings.margin,
        profit: patch.profit
          ? { ...s.settings.profit, ...patch.profit, autoOpen: normalizeAutoOpenSettings({ ...s.settings.profit.autoOpen, ...(patch.profit.autoOpen ?? {}) }) }
          : s.settings.profit,
      };
      get().persistSettings(next);
      return { settings: next };
    }),
  selectStrategy: (id, switchToDetail = false) =>
    set((s) => ({
      selectedStrategyId: id,
      activeTab: switchToDetail && id ? 'detail' : s.activeTab,
    })),
  togglePinStrategy: (id) =>
    set((s) => {
      if (s.pinnedStrategyIds.includes(id)) {
        return { pinnedStrategyIds: s.pinnedStrategyIds.filter((x) => x !== id) };
      }
      if (s.pinnedStrategyIds.length >= 4) {
        s.setToast('You can compare up to 4 strategies at once.');
        return s;
      }
      return { pinnedStrategyIds: [...s.pinnedStrategyIds, id] };
    }),
  clearPinnedStrategies: () => set({ pinnedStrategyIds: [] }),
  setExactMargin: (id, margin) =>
    set((s) => ({
      exactMarginByStrategyId: { ...s.exactMarginByStrategyId, [id]: margin },
    })),
  loadStrategyIntoBuilder: (name, legs) =>
    set({
      builderName: name,
      builderLegs: legs.map((l) => ({ ...l })),
      activeTab: 'builder',
    }),
  setBuilderLegs: (legs, name) =>
    set((s) => ({ builderLegs: legs, builderName: name ?? s.builderName })),
  setToast: (toast) => {
    set({ toast });
    if (toast) {
      setTimeout(() => {
        if (get().toast === toast) set({ toast: null });
      }, 3200);
    }
  },
  setSnapshotsData: (snapshots, deltas) => set({ snapshots, deltas }),

  runGeneration: () => {
    const market = getActiveMarket(get().hub);
    if (!market || Object.keys(market.chains).length === 0) {
      get().setToast('No Option Chain loaded yet. Open Sensibull Option Chain tab.');
      return;
    }
    const { filters, settings } = get();
    const reqId = ++genReqSeq;
    set({ isGenerating: true });

    const payload = {
      market,
      filters: {
        ...filters,
        freshnessMaxAgeSec: settings.profit.freshnessMaxAgeSec,
        maxSpreadPct: settings.profit.maxSpreadPct,
        maxQuoteAgeSec: settings.profit.maxQuoteAgeSec,
      },
      pricing: settings.pricing,
      charges: settings.charges,
      margin: settings.margin,
      nowMs: Date.now(),
    };

    const worker = getWorker();
    if (worker) {
      const onMsg = (ev: MessageEvent<{ requestId: number; ok: boolean; result?: ReturnType<typeof generateRankedStrategies>; error?: string }>) => {
        if (ev.data.requestId !== reqId) return;
        worker.removeEventListener('message', onMsg);
        if (ev.data.ok && ev.data.result) {
          const r = ev.data.result;
          set({
            isGenerating: false,
            bias: r.bias,
            strategies: r.strategies,
            evaluatedCount: r.evaluatedCount,
            filteredOutCount: r.filteredOutCount,
            lastScanTickCount: market.tickCount,
            lastScanAt: r.generatedAt,
            selectedStrategyId: r.strategies[0]?.id ?? null,
          });
        } else {
          set({ isGenerating: false });
          get().setToast(ev.data.error ?? 'Strategy scan failed.');
        }
      };
      worker.addEventListener('message', onMsg);
      worker.postMessage({ requestId: reqId, payload });
      return;
    }

    // Synchronous fallback
    try {
      const r = generateRankedStrategies(payload);
      set({
        isGenerating: false,
        bias: r.bias,
        strategies: r.strategies,
        evaluatedCount: r.evaluatedCount,
        filteredOutCount: r.filteredOutCount,
        lastScanTickCount: market.tickCount,
        lastScanAt: r.generatedAt,
        selectedStrategyId: r.strategies[0]?.id ?? null,
      });
    } catch (err) {
      set({ isGenerating: false });
      get().setToast(String(err));
    }
  },

  hydrateSettings: async () => {
    try {
      const res = await chrome.storage?.local?.get?.([STORAGE_SETTINGS_KEY, STORAGE_V3_PREFS_KEY]);
      const saved = res?.[STORAGE_SETTINGS_KEY] as Partial<ExtensionSettings> | undefined;
      const v3 = res?.[STORAGE_V3_PREFS_KEY] as
        | { sizingConfig?: Partial<SizingConfig>; watchlist?: Partial<WatchlistConfig>; customPlaybooks?: StrategyPlaybook[] }
        | undefined;
      set((s) => ({
        settings: saved
          ? {
              ...s.settings,
              ...saved,
              pricing: { ...s.settings.pricing, ...saved.pricing },
              charges: { ...s.settings.charges, ...saved.charges },
              margin: { ...s.settings.margin, ...saved.margin },
              freezeQtyMap: { ...s.settings.freezeQtyMap, ...saved.freezeQtyMap },
              profit: {
                ...s.settings.profit,
                ...(saved.profit ?? {}),
                autoOpen: normalizeAutoOpenSettings((saved.profit as { autoOpen?: unknown } | undefined)?.autoOpen),
              },
            }
          : s.settings,
        sizingConfig: v3?.sizingConfig ? { ...s.sizingConfig, ...v3.sizingConfig } : s.sizingConfig,
        watchlist: v3?.watchlist ? { ...s.watchlist, ...v3.watchlist } : s.watchlist,
        customPlaybooks: Array.isArray(v3?.customPlaybooks) ? v3.customPlaybooks : s.customPlaybooks,
      }));
    } catch {
      // ignore outside extension
    }
  },

  persistSettings: (settings) => {
    try {
      void chrome.storage?.local?.set?.({
        [STORAGE_SETTINGS_KEY]: settings,
        'sensiedge-alerts-paused': settings.profit.alertsPaused,
      });
    } catch {
      // ignore
    }
  },
}));

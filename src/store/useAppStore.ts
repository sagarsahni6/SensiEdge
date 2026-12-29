import { create } from 'zustand';
import type {
  HubStateSnapshot,
  IntradaySnapshotRow,
  SnapshotDeltaWindow,
  UnderlyingMarketState,
} from '../types/market';
import type {
  AutoOpenSettings,
  ChargesConfig,
  GeneratorFilters,
  MarginConfig,
  MarketBiasReport,
  PricingConfig,
  RankedStrategy,
  StrategyLeg,
} from '../types/strategy';
import { DEFAULT_CHARGES_CONFIG } from '../engine/charges';
import { DEFAULT_MARGIN_CONFIG } from '../engine/margin';
import { DEFAULT_PRICING_CONFIG } from '../engine/payoff';
import { BUILTIN_PLAYBOOKS, applyPlaybook, type StrategyPlaybook } from '../engine/playbooks';
import { DEFAULT_WATCHLIST_CONFIG, type EventRiskFlag, type WatchlistConfig } from '../engine/watchlist';
import { STRATEGY_FAMILIES } from '../engine/templates';
import { generateRankedStrategies } from '../engine/generator';
import { normalizeAutoOpenSettings, type AutoOpenStatus } from '../engine/auto-open';
import {
  DEFAULT_AI_SETTINGS,
  sanitizeAiSettings,
  type AiResult,
  type AiReviewRecord,
  type AiSettings,
  type AiStatus,
} from '../ai/types';
import {
  DEFAULT_OPPORTUNITY_FILTERS,
  DEFAULT_SCORE_WEIGHTS,
  normalizeWeights,
  toggleCompareSelection,
  type OpportunityFilters,
  type OpportunityRow,
  type SavedOpportunity,
  type ScannerStatus,
  type ScoreWeights,
} from '../ui/utils/opportunities';

/**
 * Decision-support store. There is deliberately no capital, sizing,
 * risk-limit, or execution state here: maximum loss is display-only and
 * undefined risk is labelled, never used to exclude a recommendation.
 */

export type ActiveTab =
  | 'dashboard' | 'auto' | 'blast' | 'edge' | 'scan' | 'detail' | 'compare'
  | 'chain' | 'builder' | 'matrix' | 'trends' | 'journal' | 'backtest' | 'settings';

/** Map legacy tab ids (removed views / renamed dashboard) to live tabs. */
export function normalizeActiveTab(tab: string): ActiveTab {
  switch (tab) {
    case 'dashboard':
    case 'universe':
      return 'dashboard';
    case 'auto': case 'blast': case 'edge': case 'scan': case 'detail':
    case 'compare': case 'chain': case 'builder': case 'matrix':
    case 'trends': case 'journal': case 'backtest': case 'settings':
      return tab;
    default:
      return 'dashboard';
  }
}

/** Generator filters with the balanced weights contract. */
export type UiFilters = Omit<GeneratorFilters, 'weights' | 'maxLossCap' | 'maxMarginCap'> & {
  weights: ScoreWeights;
};

export const DEFAULT_FILTERS: UiFilters = {
  mode: 'auto',
  manualDirection: 'NEUTRAL',
  targetPriceLow: null,
  targetPriceHigh: null,
  targetDateIso: null,
  targetIvShiftPts: 0,
  enabledFamilies: STRATEGY_FAMILIES.filter((f) => f.defaultSelected).map((f) => f.id),
  primaryExpiry: null,
  secondaryExpiry: null,
  minLegs: 1,
  maxLegs: 6,
  lots: 1,
  minPopPct: 0,
  minRiskReward: 0,
  enforceLiquidity: false,
  skipBlockedStrikes: true,
  minLtp: 0.5,
  minOi: 0,
  minVolume: 0,
  maxResults: 24,
  maxSpreadPct: 20,
  maxQuoteAgeSec: 120,
  freshnessMaxAgeSec: 30,
  weights: { ...DEFAULT_SCORE_WEIGHTS },
};

export type UiAutoOpenSettings = Omit<AutoOpenSettings, 'positions'>;

export interface NotificationPrefs {
  staleFeed: boolean;
  wallBreak: boolean;
  ivSpike: boolean;
  scanner: boolean;
  opportunity: boolean;
}

export const DEFAULT_NOTIFICATION_PREFS: NotificationPrefs = {
  staleFeed: true, wallBreak: true, ivSpike: true, scanner: false, opportunity: false,
};

export interface UiProfitSettings {
  autoOpen: UiAutoOpenSettings;
  freshnessMaxAgeSec: number;
  maxSpreadPct: number;
  maxQuoteAgeSec: number;
  /** Master notification switch only — never gates recommendations. */
  alertsEnabled: boolean;
  notifications: NotificationPrefs;
  dockCollapsed: boolean;
  dockCorner: 'bottom-right' | 'bottom-left' | 'top-right' | 'top-left';
}

export interface UiSettings {
  ai: AiSettings;
  profit: UiProfitSettings;
  pricing: PricingConfig;
  charges: ChargesConfig;
  margin: MarginConfig;
  throttleMs: number;
  autoRefreshSec: 0 | 15 | 30;
}

export const DEFAULT_SETTINGS: UiSettings = {
  ai: { ...DEFAULT_AI_SETTINGS, features: { ...DEFAULT_AI_SETTINGS.features } },
  profit: {
    autoOpen: { mode: 'when-needed', optionChain: true, liveCharts: true, openInterest: true, pinTabs: false },
    freshnessMaxAgeSec: 30,
    maxSpreadPct: 20,
    maxQuoteAgeSec: 120,
    alertsEnabled: true,
    notifications: { ...DEFAULT_NOTIFICATION_PREFS },
    dockCollapsed: false,
    dockCorner: 'bottom-right',
  },
  pricing: DEFAULT_PRICING_CONFIG,
  charges: DEFAULT_CHARGES_CONFIG,
  margin: DEFAULT_MARGIN_CONFIG,
  throttleMs: 1000,
  autoRefreshSec: 0,
};

export interface ScannerConfig {
  poolSize: number; // 8-12
  intervalSec: number;
  scope: 'all' | 'indices';
}

export const DEFAULT_SCANNER_CONFIG: ScannerConfig = { poolSize: 8, intervalSec: 60, scope: 'all' };

export interface NotificationLogEntry {
  id: string;
  ts: number;
  type: keyof NotificationPrefs | 'info';
  title: string;
  message: string;
}

export const STORAGE_VERSION = 2;
export const STORAGE_V2_KEY = 'sensiedge_ui_v2';
const LEGACY_SETTINGS_KEY = 'sensiedge_settings_v1';
const LEGACY_PREFS_KEY = 'sensiedge_v3_prefs_v1';
const LEGACY_PAUSED_KEY = 'sensiedge-alerts-paused';

export interface PersistedUiState {
  version: number;
  settings: UiSettings;
  filters: UiFilters;
  watchlist: WatchlistConfig;
  customPlaybooks: StrategyPlaybook[];
  opportunityFilters: OpportunityFilters;
  scannerConfig: ScannerConfig;
  savedOpportunities: SavedOpportunity[];
  compareIds: string[];
  firstRunDismissed: boolean;
  notificationLog: NotificationLogEntry[];
  aiReviews: AiReviewRecord[];
}

function isRecord(v: unknown): v is Record<string, unknown> {
  return typeof v === 'object' && v !== null && !Array.isArray(v);
}

function pickAutoOpen(raw: unknown): UiAutoOpenSettings {
  const n = normalizeAutoOpenSettings(raw);
  return {
    mode: n.mode,
    optionChain: n.optionChain,
    liveCharts: n.liveCharts,
    openInterest: n.openInterest,
    pinTabs: n.pinTabs,
  };
}

function sanitizeSettings(raw: unknown): UiSettings {
  const s = isRecord(raw) ? raw : {};
  const profit = isRecord(s.profit) ? s.profit : {};
  const notifications = isRecord(profit.notifications) ? profit.notifications : {};
  const num = (v: unknown, fallback: number) => (typeof v === 'number' && Number.isFinite(v) ? v : fallback);
  const bool = (v: unknown, fallback: boolean) => (typeof v === 'boolean' ? v : fallback);
  // Allowlist construction: legacy risk/sizing/execution keys in older
  // persisted settings are dropped here, not carried forward.
  return {
    ai: sanitizeAiSettings(s.ai),
    profit: {
      autoOpen: pickAutoOpen(profit.autoOpen),
      freshnessMaxAgeSec: num(profit.freshnessMaxAgeSec, DEFAULT_SETTINGS.profit.freshnessMaxAgeSec),
      maxSpreadPct: num(profit.maxSpreadPct, DEFAULT_SETTINGS.profit.maxSpreadPct),
      maxQuoteAgeSec: num(profit.maxQuoteAgeSec, DEFAULT_SETTINGS.profit.maxQuoteAgeSec),
      alertsEnabled: bool(profit.alertsEnabled, true),
      notifications: {
        staleFeed: bool(notifications.staleFeed, DEFAULT_NOTIFICATION_PREFS.staleFeed),
        wallBreak: bool(notifications.wallBreak, DEFAULT_NOTIFICATION_PREFS.wallBreak),
        ivSpike: bool(notifications.ivSpike, DEFAULT_NOTIFICATION_PREFS.ivSpike),
        scanner: bool(notifications.scanner, DEFAULT_NOTIFICATION_PREFS.scanner),
        opportunity: bool(notifications.opportunity, DEFAULT_NOTIFICATION_PREFS.opportunity),
      },
      dockCollapsed: bool(profit.dockCollapsed, false),
      dockCorner:
        profit.dockCorner === 'bottom-left' || profit.dockCorner === 'top-right' || profit.dockCorner === 'top-left'
          ? profit.dockCorner
          : 'bottom-right',
    },
    pricing: { ...DEFAULT_SETTINGS.pricing, ...(isRecord(s.pricing) ? s.pricing : {}) } as PricingConfig,
    charges: { ...DEFAULT_SETTINGS.charges, ...(isRecord(s.charges) ? s.charges : {}) } as ChargesConfig,
    margin: { ...DEFAULT_SETTINGS.margin, ...(isRecord(s.margin) ? s.margin : {}) } as MarginConfig,
    throttleMs: num(s.throttleMs, DEFAULT_SETTINGS.throttleMs),
    autoRefreshSec: s.autoRefreshSec === 15 || s.autoRefreshSec === 30 ? s.autoRefreshSec : 0,
  };
}

function sanitizeFilters(raw: unknown): UiFilters {
  const f = isRecord(raw) ? raw : {};
  const m = { ...DEFAULT_FILTERS, ...f } as UiFilters;
  const fin = (v: unknown, fallback: number) =>
    typeof v === 'number' && Number.isFinite(v) ? v : fallback;
  const validDirections = new Set(['BULLISH', 'BEARISH', 'NEUTRAL', 'VOLATILE']);
  const validFamilies = new Set(STRATEGY_FAMILIES.map((sf) => sf.id));
  const cleanFamilies = Array.isArray(m.enabledFamilies)
    ? m.enabledFamilies.filter((id) => typeof id === 'string' && validFamilies.has(id))
    : [];
  return {
    mode: m.mode === 'manual' ? 'manual' : 'auto',
    manualDirection: validDirections.has(m.manualDirection) ? m.manualDirection : 'NEUTRAL',
    targetPriceLow: typeof m.targetPriceLow === 'number' && Number.isFinite(m.targetPriceLow) ? m.targetPriceLow : null,
    targetPriceHigh: typeof m.targetPriceHigh === 'number' && Number.isFinite(m.targetPriceHigh) ? m.targetPriceHigh : null,
    targetDateIso: typeof m.targetDateIso === 'string' ? m.targetDateIso : null,
    targetIvShiftPts: fin(m.targetIvShiftPts, 0),
    enabledFamilies: cleanFamilies.length > 0 ? cleanFamilies : DEFAULT_FILTERS.enabledFamilies,
    primaryExpiry: typeof m.primaryExpiry === 'string' ? m.primaryExpiry : null,
    secondaryExpiry: typeof m.secondaryExpiry === 'string' ? m.secondaryExpiry : null,
    minLegs: 1,
    maxLegs: Math.max(1, Math.min(6, Math.round(fin(m.maxLegs, 6)))),
    lots: 1,
    minPopPct: Math.max(0, Math.min(100, fin(m.minPopPct, 0))),
    minRiskReward: Math.max(0, fin(m.minRiskReward, 0)),
    enforceLiquidity: m.enforceLiquidity !== false,
    skipBlockedStrikes: m.skipBlockedStrikes !== false,
    minLtp: Math.max(0, fin(m.minLtp, 0.5)),
    minOi: Math.max(0, fin(m.minOi, 0)),
    minVolume: Math.max(0, fin(m.minVolume, 0)),
    maxResults: Math.max(1, Math.min(200, Math.round(fin(m.maxResults, 24)))),
    maxSpreadPct: Math.max(0, fin(m.maxSpreadPct, 20)),
    maxQuoteAgeSec: Math.max(0, fin(m.maxQuoteAgeSec, 120)),
    freshnessMaxAgeSec: Math.max(0, fin(m.freshnessMaxAgeSec, 30)),
    weights: normalizeWeights(isRecord(f.weights) ? (f.weights as Partial<ScoreWeights>) : DEFAULT_SCORE_WEIGHTS),
  };
}

function sanitizeWatchlist(raw: unknown): WatchlistConfig {
  const w = isRecord(raw) ? raw : {};
  const list = (v: unknown, fallback: string[]) =>
    Array.isArray(v) && v.length > 0
      ? [...new Set(v.map((x) => String(x).trim().toUpperCase()).filter(Boolean))]
      : fallback;
  return {
    indices: list(w.indices, DEFAULT_WATCHLIST_CONFIG.indices),
    stocks: list(w.stocks, DEFAULT_WATCHLIST_CONFIG.stocks),
    eventFlags: Array.isArray(w.eventFlags) ? (w.eventFlags as EventRiskFlag[]) : [],
  };
}

export function sanitizeScannerConfig(raw: unknown): ScannerConfig {
  const c = isRecord(raw) ? raw : {};
  const pool = typeof c.poolSize === 'number' && Number.isFinite(c.poolSize) ? Math.round(c.poolSize) : 8;
  const interval = typeof c.intervalSec === 'number' && Number.isFinite(c.intervalSec) ? Math.round(c.intervalSec) : 60;
  return {
    poolSize: Math.max(8, Math.min(12, pool)),
    intervalSec: Math.max(15, Math.min(600, interval)),
    scope: c.scope === 'indices' ? 'indices' : 'all',
  };
}

/**
 * Versioned migration. Reads the v2 blob when present; otherwise builds
 * v2 from legacy settings/prefs through allowlists so removed
 * risk/sizing/execution keys never survive into the new persisted shape.
 */
export function migratePersistedState(input: {
  v2?: unknown;
  legacySettings?: unknown;
  legacyPrefs?: unknown;
}): PersistedUiState {
  if (isRecord(input.v2) && input.v2.version === STORAGE_VERSION) {
    const v = input.v2;
    return {
      version: STORAGE_VERSION,
      settings: sanitizeSettings(v.settings),
      filters: sanitizeFilters(v.filters),
      watchlist: sanitizeWatchlist(v.watchlist),
      customPlaybooks: Array.isArray(v.customPlaybooks) ? (v.customPlaybooks as StrategyPlaybook[]) : [],
      opportunityFilters: {
        ...DEFAULT_OPPORTUNITY_FILTERS,
        ...(isRecord(v.opportunityFilters) ? v.opportunityFilters : {}),
      },
      scannerConfig: sanitizeScannerConfig(v.scannerConfig),
      savedOpportunities: Array.isArray(v.savedOpportunities) ? (v.savedOpportunities as SavedOpportunity[]) : [],
      compareIds: Array.isArray(v.compareIds)
        ? v.compareIds.filter((x): x is string => typeof x === 'string').slice(0, 4)
        : [],
      firstRunDismissed: v.firstRunDismissed === true,
      notificationLog: Array.isArray(v.notificationLog)
        ? (v.notificationLog as NotificationLogEntry[]).slice(0, 50)
        : [],
      aiReviews: Array.isArray(v.aiReviews) ? (v.aiReviews as AiReviewRecord[]).slice(0, 200) : [],
    };
  }
  const prefs = isRecord(input.legacyPrefs) ? input.legacyPrefs : {};
  return {
    version: STORAGE_VERSION,
    settings: sanitizeSettings(input.legacySettings),
    filters: sanitizeFilters(undefined),
    watchlist: sanitizeWatchlist(prefs.watchlist),
    customPlaybooks: Array.isArray(prefs.customPlaybooks) ? (prefs.customPlaybooks as StrategyPlaybook[]) : [],
    opportunityFilters: { ...DEFAULT_OPPORTUNITY_FILTERS },
    scannerConfig: { ...DEFAULT_SCANNER_CONFIG },
    savedOpportunities: [],
    compareIds: [],
    firstRunDismissed: false,
    notificationLog: [],
    aiReviews: [],
  };
}

/**
 * Boundary cast for the engine generator: the UI already sends the new
 * balanced weights; the old GeneratorFilters type is replaced by the
 * coordinator when the engine track lands.
 */
export function toEngineFilters(filters: UiFilters, settings: UiSettings): GeneratorFilters {
  return {
    ...filters,
    weights: normalizeWeights(filters.weights),
    freshnessMaxAgeSec: settings.profit.freshnessMaxAgeSec,
    maxSpreadPct: settings.profit.maxSpreadPct,
    maxQuoteAgeSec: settings.profit.maxQuoteAgeSec,
    lots: 1,
    minLegs: 1,
  } as unknown as GeneratorFilters;
}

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
  filters: UiFilters;
  settings: UiSettings;
  snapshots: IntradaySnapshotRow[];
  deltas: SnapshotDeltaWindow[];
  watchlist: WatchlistConfig;
  customPlaybooks: StrategyPlaybook[];
  activePlaybookId: string | null;
  toast: string | null;
  autoOpenStatus: AutoOpenStatus | null;
  setAutoOpenStatus: (s: AutoOpenStatus | null) => void;
  scannerStatus: ScannerStatus | null;
  setScannerStatus: (s: ScannerStatus | null) => void;
  scannerConfig: ScannerConfig;
  updateScannerConfig: (patch: Partial<ScannerConfig>) => void;
  opportunityFilters: OpportunityFilters;
  updateOpportunityFilters: (patch: Partial<OpportunityFilters>) => void;
  opportunities: OpportunityRow[];
  opportunitiesGeneratedAt: number | null;
  setOpportunities: (rows: OpportunityRow[], generatedAt: number | null) => void;
  selectedOpportunityId: string | null;
  selectOpportunity: (id: string | null) => void;
  savedOpportunities: SavedOpportunity[];
  saveOpportunity: (snap: SavedOpportunity) => void;
  removeSavedOpportunity: (id: string) => void;
  clearSavedOpportunities: () => void;
  compareIds: string[];
  toggleCompare: (id: string) => void;
  clearCompare: () => void;
  firstRunDismissed: boolean;
  dismissFirstRun: () => void;
  notificationLog: NotificationLogEntry[];
  addNotificationLog: (entry: Omit<NotificationLogEntry, 'id' | 'ts'>) => void;
  storageError: string | null;
  aiStatus: AiStatus | null;
  setAiStatus: (status: AiStatus | null) => void;
  aiResults: Record<string, AiResult>;
  setAiResult: (key: string, result: AiResult) => void;
  aiReviews: AiReviewRecord[];
  lastAutoBriefAt: number;
  setLastAutoBriefAt: (ts: number) => void;
  addAiReview: (review: AiReviewRecord) => void;
  updateAiReviewOutcome: (id: string, pnl: number) => void;
  clearAiReviews: () => void;
  applyExternalStorageState: (v2: unknown) => void;
  setHub: (hub: HubStateSnapshot) => void;
  setActiveTab: (tab: ActiveTab | string) => void;
  setActiveUnderlying: (symbol: string) => void;
  updateFilters: (patch: Partial<UiFilters>) => void;
  updateWeights: (weights: ScoreWeights) => void;
  updateSettings: (patch: Partial<UiSettings>) => void;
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
  persistUiState: () => void;
}

let genWorker: Worker | null = null;
let genReqSeq = 0;
let notifSeq = 0;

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
  activeTab: 'dashboard',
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
  watchlist: DEFAULT_WATCHLIST_CONFIG,
  customPlaybooks: [],
  activePlaybookId: null,
  toast: null,
  autoOpenStatus: null,
  setAutoOpenStatus: (autoOpenStatus) => set({ autoOpenStatus }),
  scannerStatus: null,
  setScannerStatus: (scannerStatus) => set({ scannerStatus }),
  scannerConfig: { ...DEFAULT_SCANNER_CONFIG },
  updateScannerConfig: (patch) => {
    set((s) => ({ scannerConfig: sanitizeScannerConfig({ ...s.scannerConfig, ...patch }) }));
    get().persistUiState();
  },
  opportunityFilters: { ...DEFAULT_OPPORTUNITY_FILTERS },
  updateOpportunityFilters: (patch) => {
    set((s) => ({ opportunityFilters: { ...s.opportunityFilters, ...patch } }));
    get().persistUiState();
  },
  opportunities: [],
  opportunitiesGeneratedAt: null,
  setOpportunities: (opportunities, opportunitiesGeneratedAt) => set({ opportunities, opportunitiesGeneratedAt }),
  selectedOpportunityId: null,
  selectOpportunity: (selectedOpportunityId) => set({ selectedOpportunityId }),
  savedOpportunities: [],
  saveOpportunity: (snap) => {
    set((s) => ({
      savedOpportunities: [snap, ...s.savedOpportunities.filter((x) => x.id !== snap.id)].slice(0, 100),
    }));
    get().persistUiState();
  },
  removeSavedOpportunity: (id) => {
    set((s) => ({
      savedOpportunities: s.savedOpportunities.filter((x) => x.id !== id),
      compareIds: s.compareIds.filter((x) => x !== id),
    }));
    get().persistUiState();
  },
  clearSavedOpportunities: () => {
    set({ savedOpportunities: [], compareIds: [] });
    get().persistUiState();
  },
  compareIds: [],
  toggleCompare: (id) => {
    const { ids, error } = toggleCompareSelection(get().compareIds, id, 4);
    if (error) {
      get().setToast(error);
      return;
    }
    set({ compareIds: ids });
    get().persistUiState();
  },
  clearCompare: () => {
    set({ compareIds: [] });
    get().persistUiState();
  },
  firstRunDismissed: false,
  dismissFirstRun: () => {
    set({ firstRunDismissed: true });
    get().persistUiState();
  },
  notificationLog: [],
  addNotificationLog: (entry) => {
    set((s) => ({
      notificationLog: [
        { ...entry, id: `n-${Date.now()}-${++notifSeq}`, ts: Date.now() },
        ...s.notificationLog,
      ].slice(0, 50),
    }));
    get().persistUiState();
  },
  storageError: null,
  aiStatus: null,
  setAiStatus: (aiStatus) => set({ aiStatus }),
  aiResults: {},
  setAiResult: (key, result) => set((s) => ({ aiResults: { ...s.aiResults, [key]: result } })),
  aiReviews: [],
  lastAutoBriefAt: 0,
  setLastAutoBriefAt: (lastAutoBriefAt) => set({ lastAutoBriefAt }),
  applyExternalStorageState: (v2) => {
    if (!isRecord(v2) || v2.version !== STORAGE_VERSION) return;
    const migrated = migratePersistedState({ v2 });
    set({
      settings: migrated.settings,
      filters: migrated.filters,
      watchlist: migrated.watchlist,
      customPlaybooks: migrated.customPlaybooks,
      opportunityFilters: migrated.opportunityFilters,
      scannerConfig: migrated.scannerConfig,
      savedOpportunities: migrated.savedOpportunities,
      compareIds: migrated.compareIds,
      firstRunDismissed: migrated.firstRunDismissed,
      notificationLog: migrated.notificationLog,
      aiReviews: migrated.aiReviews,
      storageError: null,
    });
  },
  addAiReview: (review) => {
    set((s) => ({
      aiReviews: [review, ...s.aiReviews.filter((r) => r.id !== review.id)].slice(0, 200),
    }));
    get().persistUiState();
  },
  updateAiReviewOutcome: (id, pnl) => {
    set((s) => ({
      aiReviews: s.aiReviews.map((r) =>
        r.id === id ? { ...r, outcomePnl: pnl, outcomeWin: pnl > 0, outcomeAt: Date.now() } : r,
      ),
    }));
    get().persistUiState();
  },
  clearAiReviews: () => {
    set({ aiReviews: [], aiResults: {} });
    get().persistUiState();
  },
  setHub: (hub) => set({ hub }),
  setActiveTab: (tab) => set({ activeTab: normalizeActiveTab(tab) }),
  setActiveUnderlying: (symbol) => {
    try {
      chrome.runtime?.sendMessage?.({ type: 'SET_ACTIVE_UNDERLYING', underlying: symbol });
    } catch { /* outside extension */ }
    set((s) => {
      if (s.hub?.activeUnderlying === symbol) return s;
      return {
        hub: s.hub ? { ...s.hub, activeUnderlying: symbol } : s.hub,
        filters: { ...s.filters, primaryExpiry: null, secondaryExpiry: null },
        strategies: [],
        selectedStrategyId: null,
        pinnedStrategyIds: [],
        exactMarginByStrategyId: {},
        bias: null,
        evaluatedCount: 0,
        filteredOutCount: 0,
        lastScanTickCount: 0,
        lastScanAt: null,
        snapshots: [],
        deltas: [],
      };
    });
  },
  updateFilters: (patch) => {
    set((s) => ({ filters: { ...s.filters, ...patch, lots: 1, minLegs: 1 } }));
    get().persistUiState();
  },
  updateWeights: (weights) => {
    set((s) => ({ filters: { ...s.filters, weights: { ...weights } } }));
    get().persistUiState();
  },
  updateWatchlist: (patch) => {
    set((s) => ({ watchlist: sanitizeWatchlist({ ...s.watchlist, ...patch }) }));
    get().persistUiState();
  },
  addEventFlag: (flag) => {
    set((s) => ({ watchlist: { ...s.watchlist, eventFlags: [...s.watchlist.eventFlags, flag] } }));
    get().persistUiState();
  },
  removeEventFlag: (id) => {
    set((s) => ({ watchlist: { ...s.watchlist, eventFlags: s.watchlist.eventFlags.filter((f) => f.id !== id) } }));
    get().persistUiState();
  },
  applyPlaybookById: (id) => {
    set((s) => {
      const pb = [...BUILTIN_PLAYBOOKS, ...s.customPlaybooks].find((p) => p.id === id);
      if (!pb) return s;
      const applied = applyPlaybook(
        s.filters as unknown as GeneratorFilters,
        pb,
      ) as unknown as Record<string, unknown>;
      return { filters: sanitizeFilters(applied), activePlaybookId: id };
    });
    get().persistUiState();
  },
  saveCustomPlaybook: (name, description) => {
    set((s) => {
      const { primaryExpiry: _pe, secondaryExpiry: _se, ...reusable } = s.filters;
      const pb: StrategyPlaybook = {
        id: `custom-${Date.now()}`,
        name: name.trim(),
        description: description.trim() || 'Saved filter profile',
        isBuiltin: false,
        patch: reusable as unknown as StrategyPlaybook['patch'],
      };
      return { customPlaybooks: [...s.customPlaybooks, pb], activePlaybookId: pb.id };
    });
    get().persistUiState();
  },
  deleteCustomPlaybook: (id) => {
    set((s) => ({
      customPlaybooks: s.customPlaybooks.filter((p) => p.id !== id),
      activePlaybookId: s.activePlaybookId === id ? null : s.activePlaybookId,
    }));
    get().persistUiState();
  },
  updateSettings: (patch) => {
    set((s) => ({
      settings: {
        ...s.settings,
        ...patch,
        pricing: patch.pricing ? { ...s.settings.pricing, ...patch.pricing } : s.settings.pricing,
        charges: patch.charges ? { ...s.settings.charges, ...patch.charges } : s.settings.charges,
        margin: patch.margin ? { ...s.settings.margin, ...patch.margin } : s.settings.margin,
        ai: patch.ai
          ? sanitizeAiSettings({
              ...s.settings.ai,
              ...patch.ai,
              features: { ...s.settings.ai.features, ...(patch.ai.features ?? {}) },
            })
          : s.settings.ai,
        profit: patch.profit
          ? {
              ...s.settings.profit,
              ...patch.profit,
              autoOpen: pickAutoOpen({ ...s.settings.profit.autoOpen, ...(patch.profit.autoOpen ?? {}) }),
              notifications: { ...s.settings.profit.notifications, ...(patch.profit.notifications ?? {}) },
            }
          : s.settings.profit,
      },
    }));
    get().persistUiState();
  },
  selectStrategy: (id, switchToDetail = false) =>
    set((s) => ({ selectedStrategyId: id, activeTab: switchToDetail && id ? 'detail' : s.activeTab })),
  togglePinStrategy: (id) => {
    const current = get().pinnedStrategyIds;
    if (current.includes(id)) {
      set({ pinnedStrategyIds: current.filter((x) => x !== id) });
      return;
    }
    if (current.length >= 4) {
      get().setToast('You can compare up to 4 strategies at once.');
      return;
    }
    set({ pinnedStrategyIds: [...current, id] });
  },
  clearPinnedStrategies: () => set({ pinnedStrategyIds: [] }),
  setExactMargin: (id, margin) =>
    set((s) => ({ exactMarginByStrategyId: { ...s.exactMarginByStrategyId, [id]: margin } })),
  loadStrategyIntoBuilder: (name, legs) =>
    set({ builderName: name, builderLegs: legs.map((l) => ({ ...l })), activeTab: 'builder' }),
  setBuilderLegs: (legs, name) => set((s) => ({ builderLegs: legs, builderName: name ?? s.builderName })),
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
    const hub = get().hub;
    const market = getActiveMarket(hub);
    if (!market || Object.keys(market.chains).length === 0) {
      const detail = hub?.lastIngestError ? ` (${hub.lastIngestError})` : '';
      get().setToast(`No Option Chain loaded yet. Open Sensibull Option Chain tab.${detail}`);
      return;
    }
    const { filters, settings } = get();
    const reqId = ++genReqSeq;
    set({ isGenerating: true });
    const payload = {
      market,
      filters: toEngineFilters(filters, settings),
      pricing: settings.pricing,
      charges: settings.charges,
      margin: settings.margin,
      nowMs: Date.now(),
    };
    const worker = getWorker();
    if (worker) {
      const reqSymbol = market.underlying;
      const cleanup = () => {
        worker.removeEventListener('message', onMsg);
        worker.removeEventListener('error', onErr);
        worker.removeEventListener('messageerror', onMsgErr);
      };
      const onErr = (err: ErrorEvent) => {
        cleanup();
        if (reqId !== genReqSeq) return;
        set({ isGenerating: false });
        get().setToast(`Strategy worker error: ${err.message || 'unknown error'}`);
      };
      const onMsgErr = () => {
        cleanup();
        if (reqId !== genReqSeq) return;
        set({ isGenerating: false });
        get().setToast('Strategy worker returned unreadable data.');
      };
      const onMsg = (ev: MessageEvent<{ requestId: number; ok: boolean; result?: ReturnType<typeof generateRankedStrategies>; error?: string }>) => {
        if (ev.data.requestId !== reqId) return;
        cleanup();
        // Discard stale responses after a newer request or symbol switch.
        if (reqId !== genReqSeq || getActiveMarket(get().hub)?.underlying !== reqSymbol) return;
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
      worker.addEventListener('error', onErr);
      worker.addEventListener('messageerror', onMsgErr);
      try {
        worker.postMessage({ requestId: reqId, payload });
      } catch (err) {
        cleanup();
        set({ isGenerating: false });
        get().setToast(`Could not start strategy worker: ${String(err)}`);
      }
      return;
    }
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
      const res = await chrome.storage?.local?.get?.([STORAGE_V2_KEY, LEGACY_SETTINGS_KEY, LEGACY_PREFS_KEY]);
      const migrated = migratePersistedState({
        v2: res?.[STORAGE_V2_KEY],
        legacySettings: res?.[LEGACY_SETTINGS_KEY],
        legacyPrefs: res?.[LEGACY_PREFS_KEY],
      });
      set({
        settings: migrated.settings,
        filters: migrated.filters,
        watchlist: migrated.watchlist,
        customPlaybooks: migrated.customPlaybooks,
        opportunityFilters: migrated.opportunityFilters,
        scannerConfig: migrated.scannerConfig,
        savedOpportunities: migrated.savedOpportunities,
        compareIds: migrated.compareIds,
        firstRunDismissed: migrated.firstRunDismissed,
        notificationLog: migrated.notificationLog,
        aiReviews: migrated.aiReviews,
        storageError: null,
      });
      get().persistUiState();
      try {
        await chrome.storage?.local?.remove?.(LEGACY_PAUSED_KEY);
      } catch { /* non-fatal */ }
    } catch (err) {
      if (typeof chrome !== 'undefined' && chrome.storage?.local) {
        set({ storageError: `Could not load saved settings: ${String(err)}` });
      }
    }
  },
  persistUiState: () => {
    const s = get();
    const blob: PersistedUiState = {
      version: STORAGE_VERSION,
      settings: s.settings,
      filters: s.filters,
      watchlist: s.watchlist,
      customPlaybooks: s.customPlaybooks,
      opportunityFilters: s.opportunityFilters,
      scannerConfig: s.scannerConfig,
      savedOpportunities: s.savedOpportunities,
      compareIds: s.compareIds,
      firstRunDismissed: s.firstRunDismissed,
      notificationLog: s.notificationLog,
      aiReviews: s.aiReviews,
    };
    try {
      const maybePromise = chrome.storage?.local?.set?.({ [STORAGE_V2_KEY]: blob }) as Promise<void> | undefined;
      if (maybePromise && typeof maybePromise.catch === 'function') {
        void maybePromise
          .then(() => {
            if (get().storageError) set({ storageError: null });
          })
          .catch((err: unknown) => {
            const message = `Could not save settings (storage full or unavailable): ${String(err)}`;
            set({ storageError: message });
            get().setToast(message);
          });
      }
    } catch (err) {
      if (typeof chrome !== 'undefined' && chrome.storage?.local) {
        const message = `Could not save settings: ${String(err)}`;
        set({ storageError: message });
        get().setToast(message);
      }
    }
  },
}));

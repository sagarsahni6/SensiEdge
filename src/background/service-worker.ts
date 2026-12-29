import type { AiPortEvent, AiPortMessage, PortBroadcastMessage, RuntimeRequest, RuntimeResponse } from '../types/messages';
import { AiService, type AiStorageArea } from '../ai/ai-service';
import { NVIDIA_NIM_ORIGIN, redactSecrets, sanitizeAiSettings } from '../ai/types';
import { builderGate, isOverlayAction, isSensibullSenderUrl, overlayStatusLabel, validateBuilderLegs, type DockState } from '../engine/overlay-gate';
import { MultiTabStateHub } from './state-hub';
import {
  AUTO_OPEN_COOLDOWN_MS,
  AUTO_OPEN_PAGE_LABELS,
  cooldownKey,
  dedupeInFlight,
  emptyAutoOpenStatus,
  normalizeAutoOpenSettings,
  planAutoOpen,
  resyncCooldownKey,
  sanitizeSymbol,
  type AutoOpenCooldowns,
  type AutoOpenPageKind,
  type AutoOpenStatus,
  type AutoOpenTabLike,
  type AutoOpenTrigger,
  type ManagedAutoOpenTab,
} from '../engine/auto-open';
import type { AutoOpenSettings } from '../types/strategy';
import {
  assignScannerWork,
  completeScannerSymbol,
  createScannerState,
  failScannerSymbol,
  pauseScanner,
  recoverScannerState,
  refreshSymbol as queueRefreshSymbol,
  resumeScanner,
  scannerStatus,
  setManagedTabs,
  setScannerPoolSize,
  startScanner,
  stopScanner,
  type ScannerControllerState,
} from '../engine/scanner-controller';
import { isSensibullHttpsUrl, redactLogMessage, validateActiveFetchUrl, validateBuilderRedirectUrl, validateIngestEvent } from '../engine/security-validation';
import { buildAutoOpenUrl, isAllowedAutoOpenUrl } from '../engine/auto-open';
import { configuredUniverseFromConfig, DEFAULT_WATCHLIST_CONFIG } from '../engine/watchlist';
import {
  clearSnapshots,
  computeDeltas,
  getBlastSignalStats,
  getSnapshots,
  logBlastSignal,
  logJournalEntries,
  getJournalEntries,
  closeJournalEntry,
  recordMarketSnapshot,
  updateBlastOutcomes,
} from './snapshot-db';

const hub = new MultiTabStateHub();

function aiStorageArea(area: chrome.storage.StorageArea): AiStorageArea {
  return {
    get: (keys) => area.get(keys) as Promise<Record<string, unknown>>,
    set: (items) => area.set(items),
    remove: (keys) => area.remove(keys),
  };
}

function memoryAiStorageArea(): AiStorageArea {
  const map = new Map<string, unknown>();
  return {
    get: async (keys) => {
      const list = typeof keys === 'string' ? [keys] : keys;
      const out: Record<string, unknown> = {};
      for (const k of list) {
        if (map.has(k)) out[k] = map.get(k);
      }
      return out;
    },
    set: async (items) => {
      for (const [k, v] of Object.entries(items)) map.set(k, v);
    },
    remove: async (keys) => {
      const list = typeof keys === 'string' ? [keys] : keys;
      for (const k of list) map.delete(k);
    },
  };
}

const chromeSessionArea = (chrome.storage as unknown as { session?: chrome.storage.StorageArea }).session;

const aiService = new AiService({
  // Never silently fall back session-only API keys to persistent chrome.storage.local.
  sessionStorage: chromeSessionArea ? aiStorageArea(chromeSessionArea) : memoryAiStorageArea(),
  localStorage: aiStorageArea(chrome.storage.local),
  hasPermission: async () => {
    try {
      return await chrome.permissions.contains({ origins: [NVIDIA_NIM_ORIGIN] });
    } catch {
      return false;
    }
  },
});
const ports = new Set<chrome.runtime.Port>();
let broadcastTimer: ReturnType<typeof setTimeout> | null = null;
let persistHubTimer: ReturnType<typeof setTimeout> | null = null;
let lastBrokerId = '1';
const THROTTLE_MS = 1000;
const HUB_SNAPSHOT_KEY = 'sensiedge-hub-snapshot';
const BROKER_ID_KEY = 'sensiedge-last-broker-id';

// Enable clicking toolbar icon to open Side Panel immediately
chrome.sidePanel?.setPanelBehavior?.({ openPanelOnActionClick: true }).catch(() => {});

function lightweightHubSnapshot() {
  const snap = hub.getSnapshot();
  // Persist recovery metadata, not every chain for every symbol. Chains are
  // revalidated by live ingest after restart and must not blow session quota.
  const underlyings = Object.fromEntries(Object.entries(snap.underlyings).map(([sym, state]) => [sym, {
    ...state,
    chains: {},
    availableExpiries: [],
    selectedExpiry: null,
    observedExpiry: null,
    sources: [],
    oiProfile: [],
  }]));
  return { ...snap, underlyings, connectedTabs: [] };
}
function schedulePersistHub(): void {
  if (persistHubTimer !== null) return;
  persistHubTimer = setTimeout(() => {
    persistHubTimer = null;
    sessionStorage().set({
      [HUB_SNAPSHOT_KEY]: lightweightHubSnapshot(),
      [BROKER_ID_KEY]: lastBrokerId,
    }).catch((err) => {
      hub.recordInvalidIngest(`Hub recovery persistence failed: ${redactLogMessage(String(err))}`);
    });
  }, 2000);
}

const hubReady: Promise<void> = (async () => {
  try {
    const res = await sessionStorage().get([HUB_SNAPSHOT_KEY, BROKER_ID_KEY]);
    const savedBroker = res?.[BROKER_ID_KEY];
    if (typeof savedBroker === 'string' && /^\d+$/.test(savedBroker)) {
      lastBrokerId = savedBroker;
    }
    const savedHub = res?.[HUB_SNAPSHOT_KEY] as Parameters<typeof hub.hydrate>[0];
    if (savedHub) hub.hydrate(savedHub);
  } catch {
    // ignore storage errors on wake
  }
})();

function flushBroadcast(): void {
  broadcastTimer = null;
  if (ports.size === 0) return;
  const msg: PortBroadcastMessage = {
    type: 'STATE_UPDATE',
    state: hub.getSnapshot(),
    scanner: scannerStatus(scannerState),
  };
  for (const port of ports) {
    try {
      port.postMessage(msg);
    } catch {
      ports.delete(port);
    }
  }
}

function scheduleBroadcast(): void {
  schedulePersistHub();
  if (broadcastTimer !== null) return;
  broadcastTimer = setTimeout(flushBroadcast, THROTTLE_MS);
}


// ---------------------------------------------------------------------------
// Auto-open important Sensibull pages (ensure-pages engine)
// Background tabs only, exact allowlist via engine/auto-open planner,
// extension-managed tab reuse, 5m anti-spam cooldowns, in-flight dedupe.
// Builder is never auto-opened. No new permissions (tabs + storage exist).
// ---------------------------------------------------------------------------
const AUTO_OPEN_MANAGED_KEY = 'sensiedge-auto-open-managed';
const AUTO_OPEN_COOLDOWN_KEY = 'sensiedge-auto-open-cooldowns';
const AUTO_OPEN_STATUS_KEY = 'sensiedge-auto-open-status';
const SETTINGS_KEY = 'sensiedge_settings_v1';
const UI_V2_KEY = 'sensiedge_ui_v2';
const SENSIBULL_TAB_URLS = [
  'https://web.sensibull.com/*',
  'https://sensibull.zerodha.com/*',
  'https://sensibull.angelbroking.com/*',
  'https://sensibull.upstox.com/*',
  'https://sensibull.icicidirect.com/*',
];
const autoOpenInFlight = new Map<string, Promise<{ status: AutoOpenStatus; message: string }>>();
let managedTabsLock: Promise<void> = Promise.resolve();
function withManagedTabsLock<T>(fn: () => Promise<T>): Promise<T> {
  const next = managedTabsLock.then(fn, fn);
  managedTabsLock = next.then(() => undefined, () => undefined);
  return next;
}

function sessionStorage(): chrome.storage.StorageArea {
  // Managed tab IDs are session-scoped when available; local fallback is
  // pruned against live tabs on every ensure run.
  return (chrome.storage as unknown as { session?: chrome.storage.StorageArea }).session ?? chrome.storage.local;
}

async function readAutoOpenConfig(): Promise<{ autoOpen: AutoOpenSettings; freshnessMaxAgeSec: number }> {
  try {
    const res = await chrome.storage.local.get([UI_V2_KEY, SETTINGS_KEY]);
    const v2 = res?.[UI_V2_KEY] as { settings?: { profit?: { autoOpen?: unknown; freshnessMaxAgeSec?: number } } } | undefined;
    const saved = v2?.settings ?? (res?.[SETTINGS_KEY] as { profit?: { autoOpen?: unknown; freshnessMaxAgeSec?: number } } | undefined);
    return {
      autoOpen: normalizeAutoOpenSettings(saved?.profit?.autoOpen),
      freshnessMaxAgeSec:
        typeof saved?.profit?.freshnessMaxAgeSec === 'number' ? saved.profit.freshnessMaxAgeSec : 30,
    };
  } catch {
    return { autoOpen: normalizeAutoOpenSettings(undefined), freshnessMaxAgeSec: 30 };
  }
}

async function loadManagedTabs(): Promise<ManagedAutoOpenTab[]> {
  try {
    const res = await sessionStorage().get(AUTO_OPEN_MANAGED_KEY);
    const raw = res?.[AUTO_OPEN_MANAGED_KEY];
    return Array.isArray(raw) ? (raw as ManagedAutoOpenTab[]) : [];
  } catch {
    return [];
  }
}
async function saveManagedTabs(managed: ManagedAutoOpenTab[]): Promise<void> {
  try {
    await sessionStorage().set({ [AUTO_OPEN_MANAGED_KEY]: managed });
  } catch { /* storage unavailable */ }
}
async function loadCooldowns(): Promise<AutoOpenCooldowns> {
  try {
    const res = await chrome.storage.local.get(AUTO_OPEN_COOLDOWN_KEY);
    const raw = res?.[AUTO_OPEN_COOLDOWN_KEY];
    return raw && typeof raw === 'object' ? (raw as AutoOpenCooldowns) : {};
  } catch {
    return {};
  }
}
async function saveCooldowns(cooldowns: AutoOpenCooldowns): Promise<void> {
  try {
    await chrome.storage.local.set({ [AUTO_OPEN_COOLDOWN_KEY]: cooldowns });
  } catch { /* ignore */ }
}
async function saveAutoOpenStatus(status: AutoOpenStatus): Promise<void> {
  try {
    await chrome.storage.local.set({ [AUTO_OPEN_STATUS_KEY]: status });
  } catch { /* ignore */ }
}
async function loadAutoOpenStatus(): Promise<AutoOpenStatus | null> {
  try {
    const res = await chrome.storage.local.get(AUTO_OPEN_STATUS_KEY);
    const raw = res?.[AUTO_OPEN_STATUS_KEY] as AutoOpenStatus | undefined;
    return raw && typeof raw === 'object' ? raw : null;
  } catch {
    return null;
  }
}

async function querySensibullTabs(): Promise<AutoOpenTabLike[]> {
  const tabs = await chrome.tabs.query({ url: SENSIBULL_TAB_URLS });
  const hubTabs = new Map(hub.getSnapshot().connectedTabs.map((t) => [t.tabId, t]));
  return tabs.map((t) => ({
    id: t.id,
    windowId: t.windowId,
    url: t.url,
    active: t.active,
    discarded: t.discarded,
    status: t.status,
    detectedSymbol: t.id ? hubTabs.get(t.id)?.underlying ?? null : null,
    detectedKind: t.id ? hubTabs.get(t.id)?.page ?? null : null,
  }));
}

function stalePageKinds(symbol: string, freshnessMaxAgeSec: number): AutoOpenPageKind[] {
  if (freshnessMaxAgeSec <= 0) return [];
  const snap = hub.getSnapshot();
  const market = snap.underlyings[symbol];
  const kinds: AutoOpenPageKind[] = ['option-chain', 'live-options-charts', 'open-interest'];
  return kinds.filter((kind) => {
    const src = market?.sources.find((x) => x.page === kind);
    // Positions capture is sparse; only resync when we have seen it before.
    if (!src) return true;
    return Date.now() - src.lastUpdatedAt > freshnessMaxAgeSec * 1000;
  });
}

function hubChainIsLive(symbol: string, freshnessMaxAgeSec: number): boolean {
  const market = hub.getSnapshot().underlyings[symbol];
  if (!market) return false;
  const maxAgeMs = (freshnessMaxAgeSec > 0 ? freshnessMaxAgeSec : 30) * 1000;
  return Object.values(market.chains).some((c) => Date.now() - c.updatedAt <= maxAgeMs);
}

function hubMetricsAreFresh(symbol: string, freshnessMaxAgeSec: number): boolean {
  const market = hub.getSnapshot().underlyings[symbol];
  if (!market) return false;
  const maxAgeMs = (freshnessMaxAgeSec > 0 ? freshnessMaxAgeSec : 30) * 1000;
  const now = Date.now();
  const ivpOk = market.metrics.ivp ? now - market.metrics.ivp.updatedAt <= maxAgeMs : false;
  const pcrOk = market.metrics.pcr ? now - market.metrics.pcr.updatedAt <= maxAgeMs : false;
  const mpOk = market.metrics.maxPain ? now - market.metrics.maxPain.updatedAt <= maxAgeMs : false;
  return ivpOk || pcrOk || mpOk;
}

interface EnsureOptions {
  underlying?: string;
  trigger: AutoOpenTrigger;
  manual?: boolean;
  manualScope?: 'configured' | 'core-suite';
  waitForLiveMs?: number;
  keepSeparate?: boolean;
  waitForMetrics?: boolean;
  windowId?: number;
}

async function ensureSensibullPagesInner(
  opts: EnsureOptions,
): Promise<{ status: AutoOpenStatus; message: string }> {
  return withManagedTabsLock(async () => {
  const { autoOpen, freshnessMaxAgeSec } = await readAutoOpenConfig();
  const symbol = sanitizeSymbol(opts.underlying) ?? sanitizeSymbol(hub.getSnapshot().activeUnderlying);
  if (!symbol) {
    const status = { ...emptyAutoOpenStatus(autoOpen), symbol: null, lastMessage: 'Auto-open unavailable: no symbol identity; no default symbol invented.', updatedAt: Date.now() };
    await saveAutoOpenStatus(status);
    return { status, message: status.lastMessage };
  }
  const now = Date.now();
  const tabs = await querySensibullTabs();
  const liveTabIds = new Set(tabs.map((t) => t.id).filter((id): id is number => typeof id === 'number'));
  let managed = (await loadManagedTabs()).filter((m) => liveTabIds.has(m.tabId));
  const cooldowns = await loadCooldowns();
  for (const [k, until] of Object.entries(cooldowns)) {
    if (until <= now) delete cooldowns[k];
  }

  const plan = planAutoOpen({
    settings: autoOpen,
    symbol,
    tabs,
    managed,
    cooldowns,
    nowMs: now,
    trigger: opts.trigger,
    manual: opts.manual,
    manualScope: opts.manualScope,
    staleKinds: stalePageKinds(symbol, freshnessMaxAgeSec),
    keepSeparate: opts.keepSeparate,
  });

  const status: AutoOpenStatus = {
    ...emptyAutoOpenStatus(autoOpen),
    symbol,
    updatedAt: now,
    lastMessage: plan.message,
  };

  if (!plan.enabled || plan.desired.length === 0) {
    // Still report what is missing for UX, without opening anything.
    const dry = planAutoOpen({
      settings: autoOpen, symbol, tabs, managed, cooldowns, nowMs: now,
      trigger: 'manual', manual: true, manualScope: opts.manualScope,
      });
    status.missing = dry.missing;
    status.missingLabels = dry.missing.map((k) => AUTO_OPEN_PAGE_LABELS[k]);
    await saveManagedTabs(managed);
    await saveCooldowns(cooldowns);
    await saveAutoOpenStatus(status);
    return { status, message: status.lastMessage };
  }

  const openedKinds = new Set<AutoOpenPageKind>();
  let didWork = false;

  for (const action of plan.actions) {
    const label = AUTO_OPEN_PAGE_LABELS[action.kind];
    try {
      if (action.type === 'reuse') {
        status.reused.push(label);
      } else if (action.type === 'suppressed' || action.type === 'disabled') {
        status.suppressed.push(`${label}: ${action.reason}`);
      } else if (action.type === 'resync') {
        didWork = true;
        cooldowns[resyncCooldownKey(action.kind, symbol)] = now + AUTO_OPEN_COOLDOWN_MS;
        if (action.discarded) {
          await chrome.tabs.reload(action.tabId);
          status.reused.push(`${label} (discarded tab reloaded)`);
        } else {
          const ok = await new Promise<boolean>((resolve) => {
            chrome.tabs.sendMessage(action.tabId, { type: 'FORCE_DOM_SNAPSHOT' }, () => {
              resolve(!chrome.runtime.lastError);
            });
          });
          if (ok) status.reused.push(`${label} (resync requested)`);
          else {
            status.lastError = `${label} tab did not answer resync; data remains STALE/UNAVAILABLE.`;
            status.suppressed.push(`${label}: resync unanswered`);
          }
        }
      } else if (action.type === 'open') {
        didWork = true;
        let created: chrome.tabs.Tab;
        try {
          created = await chrome.tabs.create({
            url: action.url, active: false, pinned: action.pinned,
            ...(opts.windowId ? { windowId: opts.windowId } : {}),
          });
        } catch {
          created = await chrome.tabs.create({ url: action.url, active: false, pinned: action.pinned });
        }
        if (created.id) {
          managed = [
            ...managed.filter((m) => m.tabId !== created.id),
            { tabId: created.id, kind: action.kind, symbol, openedAt: Date.now() },
          ];
        }
        openedKinds.add(action.kind);
        status.opened.push(label);
      } else if (action.type === 'navigate-managed') {
        didWork = true;
        await chrome.tabs.update(action.tabId, { url: action.url, pinned: action.pinned });
        managed = managed.map((m) =>
          m.tabId === action.tabId ? { ...m, kind: action.kind, symbol, openedAt: Date.now() } : m,
        );
        openedKinds.add(action.kind);
        status.opened.push(`${label} (managed tab reused)`);
      }
    } catch (err) {
      cooldowns[cooldownKey(action.kind, symbol)] = Date.now() + AUTO_OPEN_COOLDOWN_MS;
      status.lastError = `${label}: ${String(err instanceof Error ? err.message : err)}`;
      status.suppressed.push(`${label}: open failed, cooling down 5m`);
    }
  }

  status.missing = plan.missing.filter((k) => !openedKinds.has(k));
  status.missingLabels = status.missing.map((k) => AUTO_OPEN_PAGE_LABELS[k]);
  status.lastMessage =
    status.opened.length > 0
      ? `Opening ${status.opened.join(', ')} for ${symbol} in background tab(s)…`
      : plan.message;
  status.updatedAt = Date.now();
  await saveManagedTabs(managed);
  await saveCooldowns(cooldowns);
  await saveAutoOpenStatus(status);

  const waitMs = Math.max(0, Math.min(opts.waitForLiveMs ?? 0, 20_000));
  const wantMetrics = Boolean(opts.waitForMetrics && (autoOpen.liveCharts || autoOpen.openInterest));
  const isReady = () =>
    hubChainIsLive(symbol, freshnessMaxAgeSec) && (!wantMetrics || hubMetricsAreFresh(symbol, freshnessMaxAgeSec));
  if (waitMs > 0 && didWork && !isReady()) {
    status.waitingForLive = true;
    status.lastMessage = `${status.lastMessage} Waiting for LIVE ${symbol} data…`;
    status.updatedAt = Date.now();
    await saveAutoOpenStatus(status);
    const deadline = Date.now() + waitMs;
    while (Date.now() < deadline && !isReady()) {
      await new Promise((r) => setTimeout(r, 500));
    }
    status.waitingForLive = false;
    status.lastMessage = hubChainIsLive(symbol, freshnessMaxAgeSec)
      ? wantMetrics && !hubMetricsAreFresh(symbol, freshnessMaxAgeSec)
        ? `${symbol} chain is LIVE (chart metrics still loading).`
        : `${symbol} feed is LIVE.`
      : `Opened pages, but ${symbol} data is still STALE/UNAVAILABLE — refresh before relying on it. Check Sensibull login/tabs.`;
    status.updatedAt = Date.now();
    await saveAutoOpenStatus(status);
  }

  autoOpenSnapshotCache = null;
  return { status, message: status.lastMessage };
  });
}

function ensureSensibullPages(
  opts: EnsureOptions,
): Promise<{ status: AutoOpenStatus; message: string }> {
  const symbol = sanitizeSymbol(opts.underlying) ?? sanitizeSymbol(hub.getSnapshot().activeUnderlying) ?? 'UNAVAILABLE';
  const key = [
    symbol,
    opts.manual || opts.trigger === 'manual' || opts.trigger === 'open-suite' ? 'manual' : 'auto',
    opts.manualScope ?? 'configured',
    'core',
    opts.keepSeparate ? 'sep' : 'rot',
  ].join(':');
  return dedupeInFlight(autoOpenInFlight, key, () => ensureSensibullPagesInner(opts));
}

let autoOpenSnapshotCache: { at: number; symbol: string; status: AutoOpenStatus } | null = null;
async function autoOpenStatusSnapshot(underlying?: string): Promise<AutoOpenStatus> {
  const cacheSymbol = sanitizeSymbol(underlying) ?? sanitizeSymbol(hub.getSnapshot().activeUnderlying) ?? 'UNAVAILABLE';
  if (
    autoOpenSnapshotCache &&
    autoOpenSnapshotCache.symbol === cacheSymbol &&
    Date.now() - autoOpenSnapshotCache.at < 5_000
  ) {
    return autoOpenSnapshotCache.status;
  }
  const { autoOpen } = await readAutoOpenConfig();
  const persisted = await loadAutoOpenStatus();
  const symbol = sanitizeSymbol(underlying) ?? sanitizeSymbol(hub.getSnapshot().activeUnderlying);
  if (!symbol) return { ...(persisted ?? emptyAutoOpenStatus(autoOpen)), symbol: null, lastMessage: 'Auto-open status unavailable: no symbol identity.' };
  try {
    const tabs = await querySensibullTabs();
    const managed = await loadManagedTabs();
    const dry = planAutoOpen({
      settings: autoOpen, symbol, tabs, managed, cooldowns: {}, nowMs: Date.now(),
      trigger: 'manual', manual: true,
    });
    const snapshot: AutoOpenStatus = {
      ...(persisted ?? emptyAutoOpenStatus(autoOpen)),
      mode: autoOpen.mode,
      enabled: autoOpen.mode !== 'off',
      symbol,
      missing: dry.missing,
      missingLabels: dry.missing.map((k) => AUTO_OPEN_PAGE_LABELS[k]),
      updatedAt: persisted?.updatedAt ?? Date.now(),
    };
    autoOpenSnapshotCache = { at: Date.now(), symbol, status: snapshot };
    return snapshot;
  } catch {
    return persisted ?? { ...emptyAutoOpenStatus(autoOpen), symbol };
  }
}

// ---------------------------------------------------------------------------
// Managed scanner pool (service-worker owned)
// Pool tabs are extension-managed Sensibull option-chain tabs. Token-based
// chain fetch can run from any healthy worker tab, so tabs are not navigated
// per symbol and unrelated user tabs are never closed or hijacked.
// ---------------------------------------------------------------------------
const SCANNER_STATE_KEY = 'sensiedge-scanner-state-v1';
const SCANNER_ALARM = 'sensiedge-scanner-cycle';
let scannerState: ScannerControllerState = createScannerState();
let scannerCycleInFlight: Promise<void> | null = null;
let scannerTimer: ReturnType<typeof setTimeout> | null = null;
const blastOutcomeLastRun = new Map<string, number>();

async function persistScannerState(): Promise<void> {
  try {
    await sessionStorage().set({ [SCANNER_STATE_KEY]: scannerState });
  } catch (err) {
    scannerState = { ...scannerState, message: `Scanner state persistence failed: ${redactLogMessage(String(err))}` };
  }
}

const scannerReady: Promise<void> = (async () => {
  try {
    const [stored, tabs] = await Promise.all([
      sessionStorage().get(SCANNER_STATE_KEY),
      chrome.tabs.query({ url: SENSIBULL_TAB_URLS }).catch(() => [] as chrome.tabs.Tab[]),
    ]);
    const liveIds = tabs.map((t) => t.id).filter((id): id is number => typeof id === 'number');
    scannerState = recoverScannerState(stored?.[SCANNER_STATE_KEY], liveIds);
    if (scannerState.state === 'running') scheduleScannerCycle(1000);
  } catch {
    scannerState = createScannerState();
  }
})();

function clearScannerAlarm(): void {
  if (scannerTimer !== null) {
    clearTimeout(scannerTimer);
    scannerTimer = null;
  }
  try {
    void chrome.alarms?.clear(SCANNER_ALARM);
  } catch { /* ignore */ }
}

function scheduleScannerCycle(delayMs = 0): void {
  if (scannerState.state !== 'running') {
    clearScannerAlarm();
    return;
  }
  if (scannerTimer !== null) clearTimeout(scannerTimer);
  scannerTimer = setTimeout(() => {
    scannerTimer = null;
    void runScannerCycle().catch(() => {});
  }, Math.max(0, Math.min(delayMs, 60_000)));
  try {
    chrome.alarms?.create(SCANNER_ALARM, { periodInMinutes: 1 });
  } catch { /* alarms permission unavailable in some test contexts */ }
}

async function ensureScannerPool(windowId?: number): Promise<void> {
  await scannerReady;
  await withManagedTabsLock(async () => {
    const tabs = await querySensibullTabs();
    const liveIds = new Set(tabs.map((t) => t.id).filter((id): id is number => typeof id === 'number'));
    let managed = (await loadManagedTabs()).filter((m) => liveIds.has(m.tabId));
    let pool = managed.filter((m) => m.kind === 'option-chain');
    const symbols = scannerState.symbols.map((x) => x.symbol);
    let cursor = pool.length;
    while (pool.length < scannerState.poolSize && symbols.length > 0) {
      const symbol = symbols[cursor % symbols.length];
      cursor += 1;
      const url = buildAutoOpenUrl('option-chain', symbol);
      if (!url || !isAllowedAutoOpenUrl(url)) break;
      try {
        const created = await chrome.tabs.create({
          url,
          active: false,
          ...(windowId ? { windowId } : {}),
        });
        if (!created.id) break;
        const entry = { tabId: created.id, kind: 'option-chain' as const, symbol, openedAt: Date.now() };
        managed = [...managed.filter((m) => m.tabId !== created.id), entry];
        pool = [...pool, entry];
      } catch {
        break;
      }
    }
    await saveManagedTabs(managed);
    scannerState = setManagedTabs(scannerState, pool.slice(0, scannerState.poolSize).map((m) => ({
      tabId: m.tabId,
      symbol: m.symbol,
      kind: m.kind,
      state: 'idle',
      lastSeenAt: Date.now(),
    })));
    await persistScannerState();
  });
}

function parseScanFailure(error: string): { authRequired: boolean; rateLimited: boolean; retryAfterMs?: number } {
  const authRequired = /\bHTTP (401|403)\b|login|captcha|access denied/i.test(error);
  const rateLimited = /\bHTTP 429\b|rate limit/i.test(error);
  const retry = /Retry-After\s+(\d+)/i.exec(error);
  return {
    authRequired,
    rateLimited,
    retryAfterMs: retry ? Number(retry[1]) * 1000 : undefined,
  };
}

function sendTabCommand(tabId: number, message: unknown, timeoutMs = 20_000): Promise<RuntimeResponse> {
  return new Promise((resolve) => {
    const timer = setTimeout(() => resolve({ ok: false, error: `Tab command timed out after ${timeoutMs}ms.` }), timeoutMs);
    try {
      chrome.tabs.sendMessage(tabId, message, (resp: RuntimeResponse | undefined) => {
        clearTimeout(timer);
        if (chrome.runtime.lastError) {
          resolve({ ok: false, error: chrome.runtime.lastError.message ?? 'Tab unavailable.' });
          return;
        }
        resolve(resp ?? { ok: false, error: 'Empty response from Sensibull tab.' });
      });
    } catch (err) {
      clearTimeout(timer);
      resolve({ ok: false, error: String(err instanceof Error ? err.message : err) });
    }
  });
}

async function runScannerCycle(windowId?: number): Promise<void> {
  await scannerReady;
  await hubReady;
  if (scannerState.state !== 'running') return;
  if (scannerCycleInFlight) return scannerCycleInFlight;
  scannerCycleInFlight = (async () => {
    await ensureScannerPool(windowId);
    const assigned = assignScannerWork(scannerState);
    scannerState = assigned.state;
    await persistScannerState();
    if (assigned.assignments.length === 0) {
      const nextAt = scannerState.nextRefreshAt;
      if (nextAt) scheduleScannerCycle(Math.max(1000, nextAt - Date.now()));
      return;
    }
    await Promise.all(assigned.assignments.map(async ({ symbol, tabId }, index) => {
      // Small stagger is the request governor; pool size caps concurrency.
      if (index > 0) await new Promise((r) => setTimeout(r, index * 150));
      if (scannerState.state !== 'running') return;
      let resp = await sendTabCommand(tabId, { type: 'SCAN_SYMBOL', underlying: symbol }, 25_000);
      if (!resp.ok) {
        // Fail over once to another idle managed worker; never double-hit on 401/403/429.
        const initialFailure = parseScanFailure(resp.error);
        const alternate = scannerState.managedTabs.find((t) => t.tabId !== tabId && t.state === 'idle');
        if (alternate && !initialFailure.authRequired && !initialFailure.rateLimited) {
          resp = await sendTabCommand(alternate.tabId, { type: 'SCAN_SYMBOL', underlying: symbol }, 25_000);
        }
      }
      if (scannerState.state !== 'running') return;
      if (resp.ok) {
        scannerState = completeScannerSymbol(scannerState, symbol);
      } else {
        const failure = parseScanFailure(resp.error);
        scannerState = failScannerSymbol(scannerState, symbol, resp.error, failure);
      }
      await persistScannerState();
      scheduleBroadcast();
    }));
    if (scannerState.state === 'running') {
      const nextAt = scannerState.nextRefreshAt;
      scheduleScannerCycle(nextAt ? Math.max(1000, Math.min(60_000, nextAt - Date.now())) : 1000);
    } else {
      clearScannerAlarm();
    }
  })().finally(() => {
    scannerCycleInFlight = null;
  });
  return scannerCycleInFlight;
}

async function configuredUniverseSymbols(): Promise<string[]> {
  try {
    const res = await chrome.storage.local.get([UI_V2_KEY, 'sensiedge_v3_prefs_v1']);
    const v2 = res?.[UI_V2_KEY] as { watchlist?: unknown } | undefined;
    const prefs = res?.['sensiedge_v3_prefs_v1'] as { watchlist?: unknown } | undefined;
    const rawWatchlist = v2?.watchlist ?? prefs?.watchlist;
    const watchlist = rawWatchlist && typeof rawWatchlist === 'object'
      ? rawWatchlist as { indices?: string[]; stocks?: string[] }
      : DEFAULT_WATCHLIST_CONFIG;
    return configuredUniverseFromConfig(watchlist).symbols;
  } catch {
    return configuredUniverseFromConfig(DEFAULT_WATCHLIST_CONFIG).symbols;
  }
}

async function scannerCommand(
  action: 'start' | 'pause' | 'resume' | 'stop' | 'refresh' | 'pool' | 'close-managed' | 'status',
  opts: { symbols?: string[]; poolSize?: number; intervalSec?: number; symbol?: string; windowId?: number } = {},
) {
  await scannerReady;
  if (action === 'start') {
    const symbols = opts.symbols && opts.symbols.length > 0 ? opts.symbols : await configuredUniverseSymbols();
    scannerState = startScanner(scannerState, symbols, { poolSize: opts.poolSize, intervalSec: opts.intervalSec });
    await persistScannerState();
    scheduleScannerCycle(0);
  } else if (action === 'pause') {
    scannerState = pauseScanner(scannerState);
    clearScannerAlarm();
    await persistScannerState();
    scheduleBroadcast();
  } else if (action === 'resume') {
    scannerState = resumeScanner(scannerState);
    await persistScannerState();
    scheduleScannerCycle(0);
    scheduleBroadcast();
  } else if (action === 'stop') {
    scannerState = stopScanner(scannerState);
    clearScannerAlarm();
    await persistScannerState();
    scheduleBroadcast();
  } else if (action === 'refresh' && opts.symbol) {
    scannerState = queueRefreshSymbol(scannerState, opts.symbol);
    await persistScannerState();
    scheduleScannerCycle(0);
    scheduleBroadcast();
  } else if (action === 'pool') {
    scannerState = setScannerPoolSize(scannerState, opts.poolSize);
    await persistScannerState();
    if (scannerState.state === 'running') scheduleScannerCycle(0);
    scheduleBroadcast();
  } else if (action === 'close-managed') {
    await withManagedTabsLock(async () => {
      const managed = await loadManagedTabs();
      const live = await querySensibullTabs();
      const liveIds = new Set(live.map((t) => t.id));
      for (const tab of managed) {
        if (liveIds.has(tab.tabId)) await chrome.tabs.remove(tab.tabId).catch(() => {});
      }
      await saveManagedTabs([]);
      scannerState = stopScanner(setManagedTabs(scannerState, []));
      clearScannerAlarm();
      scannerState = { ...scannerState, message: 'Closed SensiEdge-managed tabs only. Unrelated user tabs were not touched.' };
      await persistScannerState();
    });
    scheduleBroadcast();
  }
  return scannerStatus(scannerState);
}

try {
  chrome.alarms?.onAlarm.addListener((alarm) => {
    if (alarm.name === SCANNER_ALARM) {
      void scannerReady.then(() => {
        if (scannerState.state === 'running') scheduleScannerCycle(0);
        else clearScannerAlarm();
      });
    }
  });
} catch { /* ignore */ }


chrome.runtime.onConnect.addListener((port) => {
  if (port.name === 'sensiedge-ai') {
    const senderUrl = port.sender?.url ?? '';
    const ownPage = port.sender?.id === chrome.runtime.id &&
      (senderUrl === chrome.runtime.getURL('sidepanel.html') || senderUrl === chrome.runtime.getURL('dashboard.html'));
    if (!ownPage) {
      try { port.disconnect(); } catch { /* ignore */ }
      return;
    }
    const activeIds = new Set<string>();
    port.onDisconnect.addListener(() => {
      for (const id of activeIds) aiService.cancel(id);
      activeIds.clear();
    });
    port.onMessage.addListener((raw: AiPortMessage) => {
      if (!raw || typeof raw !== 'object') return;
      if (raw.type === 'AI_CANCEL') {
        activeIds.delete(raw.requestId);
        aiService.cancel(raw.requestId);
        return;
      }
      if (raw.type !== 'AI_RUN_STREAM') return;
      activeIds.add(raw.requestId);
      const safeSettings = sanitizeAiSettings(raw.settings);
      void aiService.run({
        requestId: raw.requestId,
        settings: safeSettings,
        snapshot: raw.snapshot,
        onToken: (delta, text) => {
          try {
            port.postMessage({ type: 'AI_TOKEN', requestId: raw.requestId, delta, text } satisfies AiPortEvent);
          } catch { /* port closed */ }
        },
      }).then(async (result) => {
        const status = await aiService.status(safeSettings).catch(() => undefined);
        try {
          port.postMessage({ type: 'AI_DONE', requestId: raw.requestId, result, status } satisfies AiPortEvent);
        } catch { /* port closed */ }
      }).catch(async (err: unknown) => {
        const status = await aiService.status(safeSettings).catch(() => undefined);
        try {
          port.postMessage({
            type: 'AI_ERROR',
            requestId: raw.requestId,
            error: redactSecrets(err instanceof Error ? err.message : String(err)),
            status,
          } satisfies AiPortEvent);
        } catch { /* port closed */ }
      }).finally(() => {
        activeIds.delete(raw.requestId);
      });
    });
    return;
  }
  if (port.name !== 'sensiedge-ui') return;
  const senderUrl = port.sender?.url ?? '';
  const ownPage = port.sender?.id === chrome.runtime.id &&
    (senderUrl === chrome.runtime.getURL('sidepanel.html') || senderUrl === chrome.runtime.getURL('dashboard.html'));
  if (!ownPage) {
    try { port.disconnect(); } catch { /* ignore */ }
    return;
  }
  let disconnected = false;
  ports.add(port);
  port.onDisconnect.addListener(() => {
    disconnected = true;
    ports.delete(port);
  });
  // Send hydrated snapshot immediately once ready
  void Promise.all([hubReady, scannerReady]).then(() => {
    if (disconnected) return;
    try {
      port.postMessage({
        type: 'STATE_UPDATE',
        state: hub.getSnapshot(),
        scanner: scannerStatus(scannerState),
      } satisfies PortBroadcastMessage);
    } catch {
      ports.delete(port);
    }
  });
});

chrome.tabs.onRemoved.addListener((tabId) => {
  void (async () => {
    await Promise.all([hubReady, scannerReady]);
    hub.removeTab(tabId);
    scheduleBroadcast();
    await withManagedTabsLock(async () => {
      const managed = await loadManagedTabs();
      const closed = managed.find((m) => m.tabId === tabId);
      if (!closed) return;
      await saveManagedTabs(managed.filter((m) => m.tabId !== tabId));
      scannerState = setManagedTabs(scannerState, scannerState.managedTabs.filter((t) => t.tabId !== tabId));
      await persistScannerState();
      if (scannerState.state === 'running') scheduleScannerCycle(1000);
      const cooldowns = await loadCooldowns();
      cooldowns[cooldownKey(closed.kind, closed.symbol)] = Date.now() + AUTO_OPEN_COOLDOWN_MS;
      await saveCooldowns(cooldowns);
    });
  })().catch(() => {});
});

chrome.runtime.onInstalled.addListener(() => {
  // Do not open tabs on install. Scanner/auto-open start only from explicit
  // user action or a previously saved startup setting handled on browser startup.
});
chrome.runtime.onStartup?.addListener(() => {
  void ensureSensibullPages({ trigger: 'startup' }).catch(() => {});
});

chrome.runtime.onMessage.addListener((rawMsg: RuntimeRequest, sender, sendResponse) => {
  if (!rawMsg || typeof rawMsg !== 'object' || !('type' in rawMsg)) return false;

  // Trust boundary: INGEST comes only from our content script in an HTTPS
  // Sensibull tab; privileged commands only from our sidepanel/dashboard.
  const senderUrl = sender.url ?? sender.tab?.url ?? '';
  const fromExtensionPage = sender.id === chrome.runtime.id &&
    (senderUrl === chrome.runtime.getURL('sidepanel.html') || senderUrl === chrome.runtime.getURL('dashboard.html'));
  const fromOverlay =
    (rawMsg.type === 'OVERLAY_STATUS' || rawMsg.type === 'OVERLAY_ACTION') &&
    sender.id === chrome.runtime.id &&
    !!sender.tab?.id &&
    isSensibullSenderUrl(senderUrl);
  if (rawMsg.type === 'INGEST') {
    if (sender.id !== chrome.runtime.id || !sender.tab?.id || !isSensibullHttpsUrl(senderUrl)) {
      hub.recordInvalidIngest('INGEST rejected: sender is not our content script in an HTTPS Sensibull tab.');
      sendResponse({ ok: false, error: 'INGEST rejected: invalid sender.' } satisfies RuntimeResponse);
      return false;
    }
  } else if (rawMsg.type === 'OVERLAY_STATUS' || rawMsg.type === 'OVERLAY_ACTION') {
    if (!fromOverlay && !fromExtensionPage) {
      sendResponse({ ok: false, error: 'Overlay command rejected: sender is not a Sensibull tab.' } satisfies RuntimeResponse);
      return false;
    }
  } else if (!fromExtensionPage) {
    sendResponse({ ok: false, error: 'Command rejected: not from a SensiEdge extension page.' } satisfies RuntimeResponse);
    return false;
  }

  if (rawMsg.type === 'INGEST') {
    const tabId = sender.tab?.id ?? -1;
    void (async () => {
      await hubReady;
      const validation = validateIngestEvent(rawMsg);
      if (!validation.ok) {
        hub.recordInvalidIngest(validation.reason ?? 'Invalid INGEST.');
        sendResponse({ ok: false, error: validation.reason ?? 'Invalid INGEST.' } satisfies RuntimeResponse);
        return;
      }
      try {
        if (typeof rawMsg.brokerId === 'string' && /^\d+$/.test(rawMsg.brokerId)) {
          lastBrokerId = rawMsg.brokerId;
        }
        const updated = hub.ingest(tabId, rawMsg);
        void recordMarketSnapshot(updated).catch(() => {});
        const lastBlast = blastOutcomeLastRun.get(updated.underlying) ?? 0;
        if (updated.spotPrice?.value && updated.spotPrice.value > 0 && updated.spotPrice.updatedAt > 0 && Date.now() - lastBlast > 30_000) {
          blastOutcomeLastRun.set(updated.underlying, Date.now());
          void updateBlastOutcomes(updated.underlying, updated.spotPrice.value, updated.spotPrice.updatedAt).catch(() => {});
        }
        scheduleBroadcast();
        sendResponse({ ok: true } satisfies RuntimeResponse);
      } catch (err) {
        const reason = redactLogMessage(String(err instanceof Error ? err.message : err));
        hub.recordInvalidIngest(reason);
        sendResponse({ ok: false, error: `INGEST failed: ${reason}` } satisfies RuntimeResponse);
      }
    })();
    return true;
  }

  if (rawMsg.type === 'GET_STATE') {
    void hubReady.then(() => {
      sendResponse({ ok: true, state: hub.getSnapshot() } satisfies RuntimeResponse);
    });
    return true;
  }

  if (rawMsg.type === 'SET_ACTIVE_UNDERLYING') {
    void hubReady.then(() => {
      hub.setActiveUnderlying(rawMsg.underlying);
      void ensureSensibullPages({
        underlying: rawMsg.underlying, trigger: 'symbol-change', windowId: sender.tab?.windowId,
      }).catch(() => {});
      scheduleBroadcast();
      sendResponse({ ok: true, state: hub.getSnapshot() } satisfies RuntimeResponse);
    });
    return true;
  }

  if (
    rawMsg.type === 'GET_SCANNER_STATUS' || rawMsg.type === 'START_SCANNER' ||
    rawMsg.type === 'PAUSE_SCANNER' || rawMsg.type === 'RESUME_SCANNER' ||
    rawMsg.type === 'STOP_SCANNER' || rawMsg.type === 'REFRESH_SYMBOL' ||
    rawMsg.type === 'SET_SCANNER_POOL_SIZE' || rawMsg.type === 'CLOSE_MANAGED_TABS'
  ) {
    const action = rawMsg.type === 'GET_SCANNER_STATUS' ? 'status'
      : rawMsg.type === 'START_SCANNER' ? 'start'
      : rawMsg.type === 'PAUSE_SCANNER' ? 'pause'
      : rawMsg.type === 'RESUME_SCANNER' ? 'resume'
      : rawMsg.type === 'STOP_SCANNER' ? 'stop'
      : rawMsg.type === 'REFRESH_SYMBOL' ? 'refresh'
      : rawMsg.type === 'SET_SCANNER_POOL_SIZE' ? 'pool'
      : 'close-managed';
    scannerCommand(action, {
      symbols: rawMsg.type === 'START_SCANNER' ? rawMsg.symbols : undefined,
      poolSize: rawMsg.type === 'START_SCANNER' || rawMsg.type === 'SET_SCANNER_POOL_SIZE' ? rawMsg.poolSize : undefined,
      intervalSec: rawMsg.type === 'START_SCANNER' ? rawMsg.intervalSec : undefined,
      symbol: rawMsg.type === 'REFRESH_SYMBOL' ? rawMsg.symbol : undefined,
      windowId: sender.tab?.windowId,
    }).then((scanner) => sendResponse({ ok: true, scanner, message: scanner.message } satisfies RuntimeResponse))
      .catch((err) => sendResponse({ ok: false, error: redactLogMessage(String(err instanceof Error ? err.message : err)) } satisfies RuntimeResponse));
    return true;
  }

  if (rawMsg.type === 'GET_SNAPSHOTS') {
    getSnapshots(rawMsg.underlying, rawMsg.limit ?? 500)
      .then((snapshots) => sendResponse({ ok: true, snapshots } satisfies RuntimeResponse))
      .catch((err) => sendResponse({ ok: false, error: String(err) } satisfies RuntimeResponse));
    return true;
  }

  if (rawMsg.type === 'GET_DELTAS') {
    computeDeltas(rawMsg.underlying)
      .then((deltas) => sendResponse({ ok: true, deltas } satisfies RuntimeResponse))
      .catch((err) => sendResponse({ ok: false, error: String(err) } satisfies RuntimeResponse));
    return true;
  }

  if (rawMsg.type === 'CLEAR_SNAPSHOTS') {
    clearSnapshots(rawMsg.underlying)
      .then(() => sendResponse({ ok: true } satisfies RuntimeResponse))
      .catch((err) => sendResponse({ ok: false, error: String(err) } satisfies RuntimeResponse));
    return true;
  }

  if (rawMsg.type === 'LOG_JOURNAL') {
    logJournalEntries(rawMsg.entries)
      .then((saved) => sendResponse({ ok: true, saved } satisfies RuntimeResponse))
      .catch((err) => sendResponse({ ok: false, error: String(err) } satisfies RuntimeResponse));
    return true;
  }
  if (rawMsg.type === 'GET_JOURNAL') {
    getJournalEntries(rawMsg.limit ?? 500)
      .then((journalEntries) => sendResponse({ ok: true, journalEntries } satisfies RuntimeResponse))
      .catch((err) => sendResponse({ ok: false, error: String(err) } satisfies RuntimeResponse));
    return true;
  }
  if (rawMsg.type === 'CLOSE_JOURNAL') {
    closeJournalEntry(rawMsg.id, rawMsg.realisedPnl, rawMsg.outcome, rawMsg.exitSpot)
      .then((fetched) => sendResponse({ ok: true, fetched } satisfies RuntimeResponse))
      .catch((err) => sendResponse({ ok: false, error: String(err) } satisfies RuntimeResponse));
    return true;
  }
  if (
    rawMsg.type === 'AI_GET_STATUS' || rawMsg.type === 'AI_SAVE_KEY' ||
    rawMsg.type === 'AI_REMOVE_KEY' || rawMsg.type === 'AI_TEST_CONNECTION' ||
    rawMsg.type === 'AI_RUN' || rawMsg.type === 'AI_CANCEL' ||
    rawMsg.type === 'AI_CLEAR_CACHE'
  ) {
    void (async () => {
      try {
        if (rawMsg.type === 'AI_CANCEL') {
          const cancelled = aiService.cancel(rawMsg.requestId);
          sendResponse({ ok: true, message: cancelled ? 'AI request cancelled.' : 'No active AI request to cancel.' } satisfies RuntimeResponse);
          return;
        }
        if (rawMsg.type === 'AI_SAVE_KEY') {
          if (typeof rawMsg.apiKey !== 'string') {
            sendResponse({ ok: false, error: 'API key must be a string.' } satisfies RuntimeResponse);
            return;
          }
          const safeSettings = sanitizeAiSettings(rawMsg.settings);
          await aiService.saveKey(rawMsg.apiKey, safeSettings);
          sendResponse({ ok: true, message: 'NVIDIA API key saved.', aiStatus: await aiService.status(safeSettings) } satisfies RuntimeResponse);
          return;
        }
        if (rawMsg.type === 'AI_REMOVE_KEY') {
          await aiService.removeKey();
          sendResponse({ ok: true, message: 'NVIDIA API key removed.', aiStatus: await aiService.status(rawMsg.settings) } satisfies RuntimeResponse);
          return;
        }
        if (rawMsg.type === 'AI_CLEAR_CACHE') {
          await aiService.clearCacheAndUsage();
          sendResponse({ ok: true, message: 'AI cache and usage cleared.', aiStatus: await aiService.status(rawMsg.settings) } satisfies RuntimeResponse);
          return;
        }
        if (rawMsg.type === 'AI_TEST_CONNECTION') {
          const tested = await aiService.testConnection(rawMsg.settings);
          sendResponse({ ok: true, message: tested.message, aiStatus: await aiService.status(rawMsg.settings) } satisfies RuntimeResponse);
          return;
        }
        if (rawMsg.type === 'AI_RUN') {
          const aiResult = await aiService.run({
            requestId: rawMsg.requestId,
            settings: rawMsg.settings,
            snapshot: rawMsg.snapshot,
          });
          sendResponse({ ok: true, aiResult, aiStatus: await aiService.status(rawMsg.settings) } satisfies RuntimeResponse);
          return;
        }
        sendResponse({ ok: true, aiStatus: await aiService.status(rawMsg.settings) } satisfies RuntimeResponse);
      } catch (err) {
        const settings = 'settings' in rawMsg ? rawMsg.settings : undefined;
        sendResponse({
          ok: false,
          error: redactSecrets(err instanceof Error ? err.message : String(err)),
          aiStatus: settings ? await aiService.status(settings).catch(() => undefined) : undefined,
        } satisfies RuntimeResponse);
      }
    })();
    return true;
  }

  if (rawMsg.type === 'OPEN_DASHBOARD') {
    const url = chrome.runtime.getURL('dashboard.html');
    chrome.tabs.create({ url }, () => {
      sendResponse({ ok: true, url } satisfies RuntimeResponse);
    });
    return true;
  }

  if (rawMsg.type === 'OPEN_SENSIBULL_SUITE') {
    // Explicit 3 Tabs: same deduped ensure engine, manual core-suite scope
    // (bypasses mode/cooldown, never duplicates, background tabs).
    ensureSensibullPages({
      underlying: rawMsg.underlying, trigger: 'open-suite', manual: true,
      manualScope: 'core-suite', windowId: sender.tab?.windowId,
    })
      .then(({ status, message }) =>
        sendResponse({ ok: true, message, autoOpen: status } satisfies RuntimeResponse),
      )
      .catch((err) =>
        sendResponse({ ok: false, error: String(err instanceof Error ? err.message : err) } satisfies RuntimeResponse),
      );
    return true;
  }

  if (rawMsg.type === 'ENSURE_SENSIBULL_PAGES') {
    const triggers: AutoOpenTrigger[] = [
      'ui-load', 'scan', 'auto', 'top5', 'refresh', 'symbol-change',
      'startup', 'manual', 'open-suite',
    ];
    if (!triggers.includes(rawMsg.trigger)) {
      sendResponse({ ok: false, error: 'Unknown auto-open trigger.' } satisfies RuntimeResponse);
      return false;
    }
    ensureSensibullPages({
      underlying: rawMsg.underlying,
      trigger: rawMsg.trigger,
      manual: rawMsg.manual,
      manualScope: rawMsg.manualScope,
      waitForLiveMs: rawMsg.waitForLiveMs,
      keepSeparate: rawMsg.keepSeparate,
      waitForMetrics: rawMsg.waitForMetrics,
      windowId: sender.tab?.windowId,
    })
      .then(({ status, message }) =>
        sendResponse({ ok: true, message, autoOpen: status } satisfies RuntimeResponse),
      )
      .catch((err) =>
        sendResponse({ ok: false, error: String(err instanceof Error ? err.message : err) } satisfies RuntimeResponse),
      );
    return true;
  }

  if (rawMsg.type === 'GET_AUTO_OPEN_STATUS') {
    autoOpenStatusSnapshot(rawMsg.underlying)
      .then((status) => sendResponse({ ok: true, autoOpen: status } satisfies RuntimeResponse))
      .catch((err) =>
        sendResponse({ ok: false, error: String(err instanceof Error ? err.message : err) } satisfies RuntimeResponse),
      );
    return true;
  }

  if (rawMsg.type === 'REQUEST_ACTIVE_FETCH') {
    void (async () => {
      await hubReady;
      let targetTabId = rawMsg.tabId ?? hub.findTabForSymbol(rawMsg.underlying)?.tabId;
      if (!targetTabId || targetTabId < 0) {
        const openTabs = await chrome.tabs.query({ url: SENSIBULL_TAB_URLS });
        targetTabId = openTabs.find((t) => t.id)?.id;
      }
      if (!targetTabId || targetTabId < 0) {
        sendResponse({
          ok: false,
          error: `No open Sensibull tab found for ${rawMsg.underlying}. Open web.sensibull.com/option-chain first.`,
        } satisfies RuntimeResponse);
        return;
      }
      if (rawMsg.action === 'fetch_chain' && !rawMsg.url) {
        const resp = await sendTabCommand(targetTabId, { type: 'SCAN_SYMBOL', underlying: rawMsg.underlying }, 20_000);
        sendResponse(resp);
        return;
      }
      const encSym = encodeURIComponent(rawMsg.underlying);
      const broker = /^\d+$/.test(lastBrokerId) ? lastBrokerId : '1';
      const url = validateActiveFetchUrl(rawMsg.url ?? `https://oxide.sensibull.com/v1/compute/${broker}/get_expiries?underlying_symbol=${encSym}&feature=builder_oi`);
      if (!url) {
        sendResponse({ ok: false, error: 'Active fetch URL is not in the exact Sensibull allowlist.' } satisfies RuntimeResponse);
        return;
      }
      const resp = await sendTabCommand(targetTabId, { type: 'EXECUTE_ACTIVE_FETCH', url, underlying: rawMsg.underlying, action: rawMsg.action }, 15_000);
      sendResponse(resp);
    })().catch((err) => sendResponse({ ok: false, error: redactLogMessage(String(err instanceof Error ? err.message : err)) } satisfies RuntimeResponse));
    return true;
  }

  if (rawMsg.type === 'LOG_BLAST_SIGNAL') {
    logBlastSignal(rawMsg.row)
      .then((saved) => sendResponse({ ok: true, fetched: saved } satisfies RuntimeResponse))
      .catch((err) => sendResponse({ ok: false, error: String(err) } satisfies RuntimeResponse));
    return true;
  }

  if (rawMsg.type === 'GET_BLAST_SIGNALS') {
    getBlastSignalStats(rawMsg.underlying, rawMsg.limit ?? 60)
      .then((res) =>
        sendResponse({
          ok: true,
          blastRows: res.rows,
          evaluatedCount: res.evaluatedCount,
          hits: res.hits,
          hitRatePct: res.hitRatePct,
        } satisfies RuntimeResponse),
      )
      .catch((err) => sendResponse({ ok: false, error: String(err) } satisfies RuntimeResponse));
    return true;
  }

  if (rawMsg.type === 'SCAN_SYMBOL') {
    void (async () => {
      await hubReady;
      await scannerReady;
      const symbol = sanitizeSymbol(rawMsg.underlying);
      if (!symbol) {
        sendResponse({ ok: false, error: 'Scan symbol identity is invalid.' } satisfies RuntimeResponse);
        return;
      }
      // Explicit user single-symbol scan: prioritize directly on an idle tab
      // when a cycle is already running or many symbols are queued.
      scannerState = queueRefreshSymbol(scannerState, symbol);
      await persistScannerState();
      if (!scannerCycleInFlight) {
        await runScannerCycle(sender.tab?.windowId);
      }
      let row = scannerState.symbols.find((x) => x.symbol === symbol);
      if (row?.state !== 'ok' && scannerState.state === 'running') {
        await ensureScannerPool(sender.tab?.windowId);
        const directTabId =
          scannerState.managedTabs.find((t) => t.state === 'idle')?.tabId ??
          scannerState.managedTabs[0]?.tabId ??
          (await chrome.tabs.query({ url: SENSIBULL_TAB_URLS })).find((t) => t.id)?.id;
        if (directTabId) {
          const directResp = await sendTabCommand(directTabId, { type: 'SCAN_SYMBOL', underlying: symbol }, 25_000);
          if (directResp.ok) {
            scannerState = completeScannerSymbol(scannerState, symbol);
          } else {
            scannerState = failScannerSymbol(scannerState, symbol, directResp.error, parseScanFailure(directResp.error));
          }
          await persistScannerState();
          scheduleBroadcast();
          row = scannerState.symbols.find((x) => x.symbol === symbol);
        }
      }
      if (row?.state === 'ok') {
        sendResponse({ ok: true, fetched: true, scanner: scannerStatus(scannerState) } satisfies RuntimeResponse);
      } else {
        sendResponse({ ok: false, error: row?.reason ?? scannerState.message ?? `Scan unavailable for ${symbol}. Check Sensibull login/tabs.`, scanner: scannerStatus(scannerState) } satisfies RuntimeResponse);
      }
    })().catch((err) => sendResponse({ ok: false, error: redactLogMessage(String(err instanceof Error ? err.message : err)) } satisfies RuntimeResponse));
    return true;
  }

  if (rawMsg.type === 'FETCH_EXACT_MARGIN') {
    void (async () => {
      await hubReady;
      await scannerReady;
      const managedTab = scannerState.managedTabs[0]?.tabId;
      let targetTabId: number | undefined = hub.findTabForSymbol(rawMsg.underlying)?.tabId ?? managedTab;
      if (!targetTabId || targetTabId < 0) {
        const openTabs = await chrome.tabs.query({ url: SENSIBULL_TAB_URLS });
        targetTabId = openTabs.find((t) => t.id)?.id;
      }
      if (!targetTabId || targetTabId < 0) {
        sendResponse({ ok: false, error: 'Open a live Sensibull tab or start the scanner to fetch exact margin (display only).' } satisfies RuntimeResponse);
        return;
      }
      let resp = await sendTabCommand(targetTabId, { type: 'FETCH_EXACT_MARGIN', underlying: rawMsg.underlying, legs: rawMsg.legs }, 20_000);
      if (!resp.ok && managedTab && managedTab !== targetTabId) {
        resp = await sendTabCommand(managedTab, { type: 'FETCH_EXACT_MARGIN', underlying: rawMsg.underlying, legs: rawMsg.legs }, 20_000);
      }
      sendResponse(resp);
    })();
    return true;
  }

  if (rawMsg.type === 'FETCH_BLOCKED_STRIKES') {
    void (async () => {
      await hubReady;
      await scannerReady;
      let targetTabId: number | undefined = hub.findTabForSymbol()?.tabId ?? scannerState.managedTabs[0]?.tabId;
      if (!targetTabId || targetTabId < 0) {
        const openTabs = await chrome.tabs.query({ url: SENSIBULL_TAB_URLS });
        targetTabId = openTabs.find((t) => t.id)?.id;
      }
      if (!targetTabId || targetTabId < 0) {
        sendResponse({ ok: false, error: 'No live Sensibull tab open.' } satisfies RuntimeResponse);
        return;
      }
      sendResponse(await sendTabCommand(targetTabId, { type: 'FETCH_BLOCKED_STRIKES' }, 15_000));
    })();
    return true;
  }

  if (rawMsg.type === 'SEND_TO_BUILDER') {
    if (!validateBuilderLegs(rawMsg.legs)) {
      sendResponse({ ok: false, error: 'Invalid Builder legs (check expiry, strike, finite price/lotSize, and 1–4 lots).' } satisfies RuntimeResponse);
      return false;
    }
    const fallbackUrl = `https://web.sensibull.com/option-strategy-builder?instrument_symbol=${encodeURIComponent(rawMsg.underlying)}`;
    const liveUrls = [
      'https://web.sensibull.com/*',
      'https://sensibull.zerodha.com/*',
      'https://sensibull.angelbroking.com/*',
      'https://sensibull.upstox.com/*',
      'https://sensibull.icicidirect.com/*',
    ];

    const waitTabComplete = (tabId: number): Promise<void> =>
      new Promise((resolve) => {
        const timer = setTimeout(() => {
          chrome.tabs.onUpdated.removeListener(listener);
          resolve();
        }, 12000);
        const listener = (id: number, info: chrome.tabs.TabChangeInfo) => {
          if (id === tabId && info.status === 'complete') {
            clearTimeout(timer);
            chrome.tabs.onUpdated.removeListener(listener);
            setTimeout(resolve, 1400);
          }
        };
        chrome.tabs.onUpdated.addListener(listener);
      });

    (async () => {
      const tabs = await chrome.tabs.query({ url: liveUrls });
      const builderTab = tabs.find((t) => t.id && (t.url ?? '').includes('/option-strategy-builder'));
      let targetTab = builderTab ?? tabs.find((t) => t.id && t.active) ?? tabs.find((t) => t.id);

      if (!targetTab?.id) {
        const created = await chrome.tabs.create({ url: fallbackUrl, active: true });
        if (!created.id) {
          sendResponse({ ok: false, error: 'Could not open Sensibull tab.', fallbackUrl } satisfies RuntimeResponse);
          return;
        }
        await waitTabComplete(created.id);
        targetTab = created;
      }

      const resp = await new Promise<RuntimeResponse>((resolve) => {
        chrome.tabs.sendMessage(
          targetTab!.id!,
          { type: 'BUILD_IN_SENSIBULL', underlying: rawMsg.underlying, legs: rawMsg.legs },
          (r: RuntimeResponse | undefined) => {
            if (chrome.runtime.lastError) {
              resolve({ ok: false, error: chrome.runtime.lastError.message ?? 'Content script unavailable. Reload the Sensibull tab once.' });
              return;
            }
            resolve(r ?? { ok: false, error: 'No response from Sensibull tab.' });
          },
        );
      });

      const validatedRedirect = resp.ok && 'url' in resp ? validateBuilderRedirectUrl(resp.url) : null;
      if (validatedRedirect) {
        const redirectUrl = validatedRedirect;
        if (builderTab?.id) {
          await chrome.tabs.update(builderTab.id, { url: redirectUrl, active: true });
        } else {
          await chrome.tabs.create({ url: redirectUrl, active: true });
        }
        sendResponse({
          ok: true,
          url: redirectUrl,
          message: `Opened ${rawMsg.legs.length} legs in Sensibull Strategy Builder for manual review. No order placed.`,
        } satisfies RuntimeResponse);
        return;
      }

      // Clean fallback if API rejects (e.g. logged out or token missing)
      if (!builderTab?.id) {
        await chrome.tabs.create({ url: fallbackUrl, active: true });
      }
      sendResponse({
        ok: false,
        fallbackUrl,
        error: !resp.ok ? resp.error : 'Builder redirect URL failed validation; no tab opened.',
      } satisfies RuntimeResponse);
    })().catch((err) => {
      sendResponse({
        ok: false,
        fallbackUrl,
        error: String(err instanceof Error ? err.message : err),
      } satisfies RuntimeResponse);
    });
    return true;
  }

  if (rawMsg.type === 'OVERLAY_STATUS' || rawMsg.type === 'OVERLAY_ACTION') {
    (async () => {
      await hubReady;
      await scannerReady;
      const stored = await chrome.storage.local.get(['sensiedge-dock-state']);
      const dock = (stored['sensiedge-dock-state'] as DockState | undefined) ?? null;
      const scanner = scannerStatus(scannerState);
      const snap = hub.getSnapshot();
      const active = snap.activeUnderlying ? snap.underlyings[snap.activeUnderlying] : undefined;
      const exp = active?.selectedExpiry ?? (active ? Object.keys(active.chains).sort()[0] : undefined);
      const chainTs = exp && active ? active.chains[exp]?.updatedAt : undefined;
      const chainAgeSec = chainTs ? Math.max(0, (Date.now() - chainTs) / 1000) : null;
      const gate = builderGate(dock, Date.now());
      const status = {
        label: overlayStatusLabel({
          chainAgeSec,
          verdict: dock && Date.now() - dock.updatedAt <= 60_000 ? dock.verdict : null,
          topPickLabel: dock && Date.now() - dock.updatedAt <= 60_000 ? dock.topPickLabel : null,
        }),
        live: chainAgeSec !== null && chainAgeSec <= 30,
        chainAgeSec,
        symbol: snap.activeUnderlying,
        builderEnabled: gate.enabled,
        builderReason: gate.reason,
        scanner,
        scan: { scanning: scanner.state === 'running', done: scanner.scannedCount, total: scanner.configuredCount },
        autoOpen: await autoOpenStatusSnapshot(snap.activeUnderlying ?? undefined),
      };

      if (rawMsg.type === 'OVERLAY_STATUS') {
        sendResponse({ ok: true, overlay: status } satisfies RuntimeResponse);
        return;
      }
      if (!isOverlayAction(rawMsg.action)) {
        sendResponse({ ok: false, error: 'Unknown overlay action.' } satisfies RuntimeResponse);
        return;
      }
      const tabId = sender.tab?.id;
      const openUiTab = async (pendingTab: string) => {
        await chrome.storage.local.set({ 'sensiedge-pending-tab': pendingTab });
        try {
          if (tabId) await chrome.sidePanel.open({ tabId });
          return 'Opened SensiEdge side panel.';
        } catch {
          await chrome.tabs.create({ url: chrome.runtime.getURL('dashboard.html') });
          return 'Opened SensiEdge dashboard (side panel needs toolbar click in this Chrome).';
        }
      };
      switch (rawMsg.action) {
        case 'open-sidepanel':
          sendResponse({ ok: true, message: await openUiTab('auto'), overlay: status } satisfies RuntimeResponse);
          return;
        case 'open-dashboard':
          await chrome.tabs.create({ url: chrome.runtime.getURL('dashboard.html') });
          sendResponse({ ok: true, message: 'Opened dashboard.', overlay: status } satisfies RuntimeResponse);
          return;
        case 'scan-universe':
        case 'start-scan': {
          const scanner = await scannerCommand('start', { windowId: sender.tab?.windowId });
          sendResponse({
            ok: true,
            message: `${scanner.message ?? 'Managed scanner started.'} ${await openUiTab('universe')}`.trim(),
            overlay: { ...status, scanner },
            scanner,
          } satisfies RuntimeResponse);
          return;
        }
        case 'pause-scan': {
          const scanner = await scannerCommand('pause');
          sendResponse({ ok: true, message: scanner.message, overlay: { ...status, scanner }, scanner } satisfies RuntimeResponse);
          return;
        }
        case 'resume-scan': {
          const scanner = await scannerCommand('resume', { windowId: sender.tab?.windowId });
          sendResponse({ ok: true, message: scanner.message, overlay: { ...status, scanner }, scanner } satisfies RuntimeResponse);
          return;
        }
        case 'stop-scan':
        case 'cancel-scan': {
          const scanner = await scannerCommand('stop');
          sendResponse({ ok: true, message: scanner.message, overlay: { ...status, scanner }, scanner } satisfies RuntimeResponse);
          return;
        }
        case 'top5': {
          sendResponse({
            ok: true,
            message: await openUiTab('universe'),
            overlay: status,
            scanner: status.scanner,
          } satisfies RuntimeResponse);
          return;
        }
        case 'settings':
          sendResponse({ ok: true, message: await openUiTab('settings'), overlay: status } satisfies RuntimeResponse);
          return;
        case 'ai-brief':
          // Navigation only: overlay/content script never sees the key or calls NVIDIA.
          sendResponse({ ok: true, message: await openUiTab('dashboard'), overlay: status } satisfies RuntimeResponse);
          return;
        case 'refresh': {
          const symbol = snap.activeUnderlying;
          const scanner = symbol ? await scannerCommand('refresh', { symbol, windowId: sender.tab?.windowId }) : status.scanner;
          sendResponse({
            ok: true,
            message: symbol ? `Refresh queued for ${symbol}.` : 'Refresh unavailable: no active symbol identity.',
            overlay: { ...status, scanner },
            scanner,
          } satisfies RuntimeResponse);
          return;
        }
        case 'open-suite': {
          const ensured = await ensureSensibullPages({
            trigger: 'open-suite', manual: true, manualScope: 'core-suite',
            windowId: sender.tab?.windowId,
          });
          sendResponse({
            ok: true, message: ensured.message,
            overlay: { ...status, autoOpen: ensured.status }, autoOpen: ensured.status,
          } satisfies RuntimeResponse);
          return;
        }
        case 'open-missing': {
          const ensured = await ensureSensibullPages({
            trigger: 'manual', manual: true, manualScope: 'configured',
            windowId: sender.tab?.windowId,
          });
          sendResponse({
            ok: true, message: ensured.message,
            overlay: { ...status, autoOpen: ensured.status }, autoOpen: ensured.status,
          } satisfies RuntimeResponse);
          return;
        }
        case 'open-builder': {
          if (!gate.enabled || !dock?.selected || !validateBuilderLegs(dock.selected.legs)) {
            sendResponse({ ok: false, error: gate.reason } satisfies RuntimeResponse);
            return;
          }
          // Reuse SEND_TO_BUILDER path by forwarding to bridge in a Sensibull tab.
          const fallbackUrl = `https://web.sensibull.com/option-strategy-builder?instrument_symbol=${encodeURIComponent(dock.selected.underlying)}`;
          const targetTabId = tabId;
          if (!targetTabId) {
            await chrome.tabs.create({ url: fallbackUrl, active: true });
            sendResponse({ ok: false, error: 'No Sensibull tab to build in.', fallbackUrl } satisfies RuntimeResponse);
            return;
          }
          chrome.tabs.sendMessage(
            targetTabId,
            { type: 'BUILD_IN_SENSIBULL', underlying: dock.selected.underlying, legs: dock.selected.legs },
            (r: RuntimeResponse | undefined) => {
              if (chrome.runtime.lastError || !r) {
                sendResponse({ ok: false, error: 'Builder bridge unavailable — reload Sensibull tab once.', fallbackUrl } satisfies RuntimeResponse);
                return;
              }
              const validated = r.ok && 'url' in r ? validateBuilderRedirectUrl(r.url) : null;
              if (validated) {
                void chrome.tabs.create({ url: validated, active: true });
                sendResponse({ ok: true, url: validated, message: 'Opened in Sensibull Builder for manual review (no order placed).' } satisfies RuntimeResponse);
              } else {
                sendResponse({ ok: false, error: !r.ok ? r.error : 'Builder redirect URL failed validation; no tab opened.', fallbackUrl } satisfies RuntimeResponse);
              }
            },
          );
          return;
        }
      }
    })().catch((err) => {
      sendResponse({ ok: false, error: String(err instanceof Error ? err.message : err) } satisfies RuntimeResponse);
    });
    return true;
  }

  return false;
});

import type { PortBroadcastMessage, RuntimeRequest, RuntimeResponse } from '../types/messages';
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
const ports = new Set<chrome.runtime.Port>();
let broadcastTimer: ReturnType<typeof setTimeout> | null = null;
let persistHubTimer: ReturnType<typeof setTimeout> | null = null;
let lastBrokerId = '1';
const THROTTLE_MS = 1000;
const HUB_SNAPSHOT_KEY = 'sensiedge-hub-snapshot';
const BROKER_ID_KEY = 'sensiedge-last-broker-id';

// Enable clicking toolbar icon to open Side Panel immediately
chrome.sidePanel?.setPanelBehavior?.({ openPanelOnActionClick: true }).catch(() => {});

function schedulePersistHub(): void {
  if (persistHubTimer !== null) return;
  persistHubTimer = setTimeout(() => {
    persistHubTimer = null;
    try {
      void sessionStorage().set({
        [HUB_SNAPSHOT_KEY]: hub.getSnapshot(),
        [BROKER_ID_KEY]: lastBrokerId,
      });
    } catch {
      // Ignore storage quota or shutdown errors
    }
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
const SENSIBULL_TAB_URLS = [
  'https://web.sensibull.com/*',
  'https://sensibull.zerodha.com/*',
  'https://sensibull.angelbroking.com/*',
  'https://sensibull.upstox.com/*',
  'https://sensibull.icicidirect.com/*',
];
const autoOpenInFlight = new Map<string, Promise<{ status: AutoOpenStatus; message: string }>>();

function sessionStorage(): chrome.storage.StorageArea {
  // Managed tab IDs are session-scoped when available; local fallback is
  // pruned against live tabs on every ensure run.
  return (chrome.storage as unknown as { session?: chrome.storage.StorageArea }).session ?? chrome.storage.local;
}

async function readAutoOpenConfig(): Promise<{ autoOpen: AutoOpenSettings; freshnessMaxAgeSec: number }> {
  try {
    const res = await chrome.storage.local.get(SETTINGS_KEY);
    const saved = res?.[SETTINGS_KEY] as { profit?: { autoOpen?: unknown; freshnessMaxAgeSec?: number } } | undefined;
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
  const kinds: AutoOpenPageKind[] = ['option-chain', 'live-options-charts', 'open-interest', 'positions'];
  return kinds.filter((kind) => {
    const src = market?.sources.find((x) => x.page === kind);
    // Positions capture is sparse; only resync when we have seen it before.
    if (!src) return kind !== 'positions';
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
  includePositions?: boolean;
  waitForLiveMs?: number;
  keepSeparate?: boolean;
  waitForMetrics?: boolean;
  windowId?: number;
}

async function ensureSensibullPagesInner(
  opts: EnsureOptions,
): Promise<{ status: AutoOpenStatus; message: string }> {
  const { autoOpen, freshnessMaxAgeSec } = await readAutoOpenConfig();
  const symbol =
    sanitizeSymbol(opts.underlying) ?? sanitizeSymbol(hub.getSnapshot().activeUnderlying) ?? 'NIFTY';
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
    includePositions: opts.includePositions,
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
      includePositions: opts.includePositions,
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
      : `Opened pages, but ${symbol} data is still STALE/UNAVAILABLE — NO-TRADE until the feed arrives. Check Sensibull login/tabs.`;
    status.updatedAt = Date.now();
    await saveAutoOpenStatus(status);
  }

  autoOpenSnapshotCache = null;
  return { status, message: status.lastMessage };
}

function ensureSensibullPages(
  opts: EnsureOptions,
): Promise<{ status: AutoOpenStatus; message: string }> {
  const symbol =
    sanitizeSymbol(opts.underlying) ?? sanitizeSymbol(hub.getSnapshot().activeUnderlying) ?? 'NIFTY';
  const key = [
    symbol,
    opts.manual || opts.trigger === 'manual' || opts.trigger === 'open-suite' ? 'manual' : 'auto',
    opts.manualScope ?? 'configured',
    opts.includePositions || opts.trigger === 'exit-risk' ? 'positions' : 'core',
    opts.keepSeparate ? 'sep' : 'rot',
  ].join(':');
  return dedupeInFlight(autoOpenInFlight, key, () => ensureSensibullPagesInner(opts));
}

let autoOpenSnapshotCache: { at: number; symbol: string; status: AutoOpenStatus } | null = null;
async function autoOpenStatusSnapshot(underlying?: string): Promise<AutoOpenStatus> {
  const cacheSymbol =
    sanitizeSymbol(underlying) ?? sanitizeSymbol(hub.getSnapshot().activeUnderlying) ?? 'NIFTY';
  if (
    autoOpenSnapshotCache &&
    autoOpenSnapshotCache.symbol === cacheSymbol &&
    Date.now() - autoOpenSnapshotCache.at < 5_000
  ) {
    return autoOpenSnapshotCache.status;
  }
  const { autoOpen } = await readAutoOpenConfig();
  const persisted = await loadAutoOpenStatus();
  const symbol =
    sanitizeSymbol(underlying) ?? sanitizeSymbol(hub.getSnapshot().activeUnderlying) ?? 'NIFTY';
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

chrome.runtime.onConnect.addListener((port) => {
  if (port.name !== 'sensiedge-ui') return;
  ports.add(port);
  // Send immediate snapshot on connect
  try {
    port.postMessage({ type: 'STATE_UPDATE', state: hub.getSnapshot() } satisfies PortBroadcastMessage);
  } catch {
    ports.delete(port);
  }
  port.onDisconnect.addListener(() => {
    ports.delete(port);
  });
});

chrome.tabs.onRemoved.addListener((tabId) => {
  hub.removeTab(tabId);
  scheduleBroadcast();
  void (async () => {
    const managed = await loadManagedTabs();
    const closed = managed.find((m) => m.tabId === tabId);
    if (!closed) return;
    await saveManagedTabs(managed.filter((m) => m.tabId !== tabId));
    const cooldowns = await loadCooldowns();
    cooldowns[cooldownKey(closed.kind, closed.symbol)] = Date.now() + AUTO_OPEN_COOLDOWN_MS;
    await saveCooldowns(cooldowns);
  })().catch(() => {});
});

async function refreshAllSensibullTabs(): Promise<void> {
  const tabs = await chrome.tabs.query({
    url: [
      'https://web.sensibull.com/*',
      'https://sensibull.zerodha.com/*',
      'https://sensibull.angelbroking.com/*',
      'https://sensibull.upstox.com/*',
      'https://sensibull.icicidirect.com/*',
      'file:///*Sensibull*.html',
    ],
  });
  for (const tab of tabs) {
    if (!tab.id) continue;
    chrome.tabs.sendMessage(tab.id, { type: 'FORCE_DOM_SNAPSHOT' }, () => {
      void chrome.runtime.lastError;
    });
  }
}

chrome.runtime.onInstalled.addListener(() => {
  void refreshAllSensibullTabs();
  void ensureSensibullPages({ trigger: 'startup' }).catch(() => {});
});
chrome.runtime.onStartup?.addListener(() => {
  void ensureSensibullPages({ trigger: 'startup' }).catch(() => {});
});

chrome.runtime.onMessage.addListener((rawMsg: RuntimeRequest, sender, sendResponse) => {
  if (!rawMsg || typeof rawMsg !== 'object' || !('type' in rawMsg)) return false;

  // Trust boundary: INGEST comes from content scripts in Sensibull tabs;
  // every other command (builder, margin, snapshots, tabs) is privileged
  // and must come from an extension page (side panel / dashboard), never
  // from a web/file page context.
  const fromExtensionPage = (sender.url ?? '').startsWith('chrome-extension://');
  const fromOverlay =
    (rawMsg.type === 'OVERLAY_STATUS' || rawMsg.type === 'OVERLAY_ACTION') &&
    !!sender.tab?.id &&
    isSensibullSenderUrl(sender.url ?? sender.tab?.url);
  if (rawMsg.type === 'INGEST') {
    if (!sender.tab?.id) return false;
  } else if (rawMsg.type === 'OVERLAY_STATUS' || rawMsg.type === 'OVERLAY_ACTION') {
    if (!fromOverlay && !fromExtensionPage) {
      sendResponse({ ok: false, error: 'Overlay command rejected: sender is not a Sensibull tab.' } satisfies RuntimeResponse);
      return false;
    }
  } else if (!fromExtensionPage) {
    sendResponse({ ok: false, error: 'Command rejected: not from an extension page.' } satisfies RuntimeResponse);
    return false;
  }

  if (rawMsg.type === 'INGEST') {
    const tabId = sender.tab?.id ?? -1;
    if (typeof rawMsg.brokerId === 'string' && /^\d+$/.test(rawMsg.brokerId)) {
      lastBrokerId = rawMsg.brokerId;
    }
    const updated = hub.ingest(tabId, rawMsg);
    void recordMarketSnapshot(updated).catch(() => {});
    if (updated.spotPrice?.value && updated.spotPrice.value > 0) {
      void updateBlastOutcomes(updated.underlying, updated.spotPrice.value, updated.lastUpdatedAt || Date.now()).catch(() => {});
    }
    scheduleBroadcast();
    sendResponse({ ok: true } satisfies RuntimeResponse);
    return false;
  }

  if (rawMsg.type === 'GET_STATE') {
    void hubReady.then(() => {
      void refreshAllSensibullTabs();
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
      'exit-risk', 'startup', 'manual', 'open-suite',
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
      includePositions: rawMsg.includePositions,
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
    const targetTab = rawMsg.tabId
      ? { tabId: rawMsg.tabId }
      : hub.findTabForSymbol(rawMsg.underlying);
    if (!targetTab?.tabId || targetTab.tabId < 0) {
      sendResponse({
        ok: false,
        error: `No open Sensibull tab found for ${rawMsg.underlying}. Open web.sensibull.com/option-chain first.`,
      } satisfies RuntimeResponse);
      return false;
    }
    if (rawMsg.action === 'fetch_chain' && !rawMsg.url) {
      chrome.tabs.sendMessage(
        targetTab.tabId,
        { type: 'SCAN_SYMBOL', underlying: rawMsg.underlying },
        (resp: RuntimeResponse | undefined) => {
          if (chrome.runtime.lastError) {
            sendResponse({
              ok: false,
              error: chrome.runtime.lastError.message ?? 'Tab communication failed.',
            } satisfies RuntimeResponse);
            return;
          }
          sendResponse(resp ?? { ok: false, error: 'Empty response from tab.' });
        },
      );
      return true;
    }
    const encSym = encodeURIComponent(rawMsg.underlying);
    const broker = /^\d+$/.test(lastBrokerId) ? lastBrokerId : '1';
    const url =
      rawMsg.url ??
      `https://oxide.sensibull.com/v1/compute/${broker}/get_expiries?underlying_symbol=${encSym}&feature=builder_oi`;

    chrome.tabs.sendMessage(
      targetTab.tabId,
      { type: 'EXECUTE_ACTIVE_FETCH', url, underlying: rawMsg.underlying, action: rawMsg.action },
      (resp: RuntimeResponse | undefined) => {
        if (chrome.runtime.lastError) {
          sendResponse({
            ok: false,
            error: chrome.runtime.lastError.message ?? 'Tab communication failed.',
          } satisfies RuntimeResponse);
          return;
        }
        sendResponse(resp ?? { ok: false, error: 'Empty response from tab.' });
      },
    );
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
    void hubReady.then(() => {
      const targetTab = hub.findTabForSymbol();
      if (!targetTab?.tabId || targetTab.tabId < 0) {
        // Explicit scan with no Sensibull tab: auto-open core pages (mode
        // permitting) and wait bounded time for capture, then retry once.
        ensureSensibullPages({ trigger: 'scan', waitForLiveMs: 15_000, windowId: sender.tab?.windowId })
          .catch(() => null)
          .then(() => {
            const retryTab = hub.findTabForSymbol();
            if (!retryTab?.tabId || retryTab.tabId < 0) {
              sendResponse({
                ok: false,
                error: 'No live Sensibull tab yet (auto-open may be OFF/cooling down, or login needed). Open Option Chain or use “Open missing now”.',
              } satisfies RuntimeResponse);
              return;
            }
            chrome.tabs.sendMessage(
              retryTab.tabId,
              { type: 'SCAN_SYMBOL', underlying: rawMsg.underlying },
              (resp: RuntimeResponse | undefined) => {
                if (chrome.runtime.lastError) {
                  sendResponse({ ok: false, error: chrome.runtime.lastError.message ?? 'Tab unavailable.' } satisfies RuntimeResponse);
                  return;
                }
                sendResponse(resp ?? { ok: false, error: 'Empty scan response.' });
              },
            );
          });
        return;
      }
      chrome.tabs.sendMessage(
        targetTab.tabId,
        { type: 'SCAN_SYMBOL', underlying: rawMsg.underlying },
        (resp: RuntimeResponse | undefined) => {
          if (chrome.runtime.lastError) {
            sendResponse({ ok: false, error: chrome.runtime.lastError.message ?? 'Tab unavailable.' } satisfies RuntimeResponse);
            return;
          }
          sendResponse(resp ?? { ok: false, error: 'Empty scan response.' });
        },
      );
    });
    return true;
  }

  if (rawMsg.type === 'FETCH_EXACT_MARGIN') {
    const targetTab = hub.findTabForSymbol(rawMsg.underlying);
    if (!targetTab?.tabId || targetTab.tabId < 0) {
      sendResponse({ ok: false, error: 'Open a live Sensibull tab to fetch exact exchange margin.' } satisfies RuntimeResponse);
      return false;
    }
    chrome.tabs.sendMessage(
      targetTab.tabId,
      { type: 'FETCH_EXACT_MARGIN', underlying: rawMsg.underlying, legs: rawMsg.legs },
      (resp: RuntimeResponse | undefined) => {
        if (chrome.runtime.lastError) {
          sendResponse({ ok: false, error: chrome.runtime.lastError.message ?? 'Tab unavailable.' } satisfies RuntimeResponse);
          return;
        }
        sendResponse(resp ?? { ok: false, error: 'Empty response from Sensibull tab.' });
      },
    );
    return true;
  }

  if (rawMsg.type === 'FETCH_BLOCKED_STRIKES') {
    const targetTab = hub.findTabForSymbol();
    if (!targetTab?.tabId || targetTab.tabId < 0) {
      sendResponse({ ok: false, error: 'No live Sensibull tab open.' } satisfies RuntimeResponse);
      return false;
    }
    chrome.tabs.sendMessage(targetTab.tabId, { type: 'FETCH_BLOCKED_STRIKES' }, (resp: RuntimeResponse | undefined) => {
      if (chrome.runtime.lastError) {
        sendResponse({ ok: false, error: chrome.runtime.lastError.message ?? 'Tab unavailable.' } satisfies RuntimeResponse);
        return;
      }
      sendResponse(resp ?? { ok: false, error: 'Empty response.' });
    });
    return true;
  }

  if (rawMsg.type === 'SEND_TO_BUILDER') {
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

      if (resp.ok && 'url' in resp && resp.url) {
        const redirectUrl = resp.url;
        if (builderTab?.id) {
          await chrome.tabs.update(builderTab.id, { url: redirectUrl, active: true });
        } else {
          await chrome.tabs.create({ url: redirectUrl, active: true });
        }
        sendResponse({
          ok: true,
          url: redirectUrl,
          message: `Built ${rawMsg.legs.length} legs natively in Sensibull Strategy Builder!`,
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
        error: `${!resp.ok ? resp.error : 'Builder redirect failed'} (Ticket copied to clipboard.)`,
      } satisfies RuntimeResponse);
    })().catch((err) => {
      sendResponse({
        ok: false,
        fallbackUrl,
        error: `${String(err instanceof Error ? err.message : err)} (Ticket copied to clipboard.)`,
      } satisfies RuntimeResponse);
    });
    return true;
  }

  if (rawMsg.type === 'OVERLAY_STATUS' || rawMsg.type === 'OVERLAY_ACTION') {
    (async () => {
      await hubReady;
      const stored = await chrome.storage.local.get([
        'sensiedge-dock-state',
        'sensiedge-scan-progress',
        'sensiedge-alerts-paused',
      ]);
      const dock = (stored['sensiedge-dock-state'] as DockState | undefined) ?? null;
      const scan = stored['sensiedge-scan-progress'] as
        | { scanning: boolean; done: number; total: number; updatedAt: number }
        | undefined;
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
        alertsPaused: Boolean(stored['sensiedge-alerts-paused'] ?? dock?.alertsPaused),
        killSwitchBlocked: Boolean(dock?.killSwitchBlocked),
        scan:
          scan && Date.now() - scan.updatedAt < 120_000
            ? { scanning: scan.scanning, done: scan.done, total: scan.total }
            : { scanning: false, done: 0, total: 0 },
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
        case 'scan-universe': {
          const ensured = await ensureSensibullPages({
            trigger: 'scan', waitForLiveMs: 15_000, windowId: sender.tab?.windowId,
          }).catch(() => null);
          sendResponse({
            ok: true,
            message: `${ensured?.message ?? ''} ${await openUiTab('universe')}`.trim(),
            overlay: { ...status, autoOpen: ensured?.status ?? status.autoOpen },
            autoOpen: ensured?.status,
          } satisfies RuntimeResponse);
          return;
        }
        case 'cancel-scan':
          await chrome.storage.local.set({ 'sensiedge-scan-cancel': Date.now() });
          sendResponse({ ok: true, message: 'Scan cancel requested.', overlay: status } satisfies RuntimeResponse);
          return;
        case 'top5': {
          const ensured = await ensureSensibullPages({
            trigger: 'top5', waitForLiveMs: 15_000, windowId: sender.tab?.windowId,
          }).catch(() => null);
          sendResponse({
            ok: true,
            message: `${ensured?.message ?? ''} ${await openUiTab('universe')}`.trim(),
            overlay: { ...status, autoOpen: ensured?.status ?? status.autoOpen },
            autoOpen: ensured?.status,
          } satisfies RuntimeResponse);
          return;
        }
        case 'settings':
          sendResponse({ ok: true, message: await openUiTab('settings'), overlay: status } satisfies RuntimeResponse);
          return;
        case 'refresh': {
          const ensured = await ensureSensibullPages({
            trigger: 'refresh', windowId: sender.tab?.windowId,
          }).catch(() => null);
          await refreshAllSensibullTabs();
          sendResponse({
            ok: true,
            message: ensured?.message ?? 'Resync requested from Sensibull tabs.',
            overlay: { ...status, autoOpen: ensured?.status ?? status.autoOpen },
            autoOpen: ensured?.status,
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
        case 'toggle-alerts-pause': {
          const next = !status.alertsPaused;
          const settingsRes = await chrome.storage.local.get(SETTINGS_KEY);
          const savedSettings =
            settingsRes?.[SETTINGS_KEY] && typeof settingsRes[SETTINGS_KEY] === 'object'
              ? (settingsRes[SETTINGS_KEY] as Record<string, unknown>)
              : {};
          const savedProfit =
            savedSettings.profit && typeof savedSettings.profit === 'object'
              ? (savedSettings.profit as Record<string, unknown>)
              : {};
          await chrome.storage.local.set({
            'sensiedge-alerts-paused': next,
            [SETTINGS_KEY]: { ...savedSettings, profit: { ...savedProfit, alertsPaused: next } },
          });
          sendResponse({
            ok: true,
            message: next ? 'Alerts paused (kill switch).' : 'Alerts resumed.',
            overlay: { ...status, alertsPaused: next },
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
              if (r.ok && 'url' in r && r.url) {
                void chrome.tabs.create({ url: r.url, active: true });
                sendResponse({ ok: true, url: r.url, message: 'Built in Sensibull Builder (no order placed).' } satisfies RuntimeResponse);
              } else {
                sendResponse({ ok: false, error: !r.ok ? r.error : 'Builder redirect failed.', fallbackUrl } satisfies RuntimeResponse);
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

import {
  DEFAULT_AUTO_OPEN_SETTINGS,
  type AutoOpenMode,
  type AutoOpenSettings,
} from '../types/strategy';

/**
 * Auto-open important Sensibull pages (pure planner, unit-tested).
 *
 * Safety rules encoded here:
 * - Builder is NEVER planned; it stays explicit + gated elsewhere.
 * - Existing user tabs are reused only on exact page-kind + symbol match
 *   (Positions is symbol-agnostic). Wrong-symbol tabs are never hijacked;
 *   only extension-managed tabs may be navigated to a new symbol.
 * - URLs are built from an exact host/path allowlist with a sanitised,
 *   encoded symbol. No credentials, no orders, no third-party egress.
 */

export type AutoOpenPageKind =
  | 'option-chain'
  | 'live-options-charts'
  | 'open-interest'
  | 'positions';

export type AutoOpenTrigger =
  | 'ui-load'
  | 'scan'
  | 'auto'
  | 'top5'
  | 'refresh'
  | 'symbol-change'
  | 'exit-risk'
  | 'startup'
  | 'manual'
  | 'open-suite';

export const AUTO_OPEN_COOLDOWN_MS = 5 * 60_000;

export const AUTO_OPEN_PAGE_LABELS: Record<AutoOpenPageKind, string> = {
  'option-chain': 'Option Chain',
  'live-options-charts': 'Live Options Charts',
  'open-interest': 'Open Interest',
  positions: 'Positions',
};

const PAGE_PATHS: Record<AutoOpenPageKind, string> = {
  'option-chain': '/option-chain',
  'live-options-charts': '/live-options-charts',
  'open-interest': '/open-interest/oi-change-vs-strike',
  // Parser-supported route (detectPageKind accepts /positions,
  // /virtual-portfolios, /papertrade). Exact live route still needs
  // verification in Sagar's Chrome; labelled as such in Settings/README.
  positions: '/positions',
};

export const SENSIBULL_HOSTS = new Set([
  'web.sensibull.com',
  'sensibull.zerodha.com',
  'sensibull.angelbroking.com',
  'sensibull.upstox.com',
  'sensibull.icicidirect.com',
]);

const CORE_KINDS: AutoOpenPageKind[] = ['option-chain', 'live-options-charts', 'open-interest'];

export function normalizeAutoOpenSettings(raw: unknown): AutoOpenSettings {
  const o = raw && typeof raw === 'object' ? (raw as Record<string, unknown>) : {};
  const mode: AutoOpenMode =
    o.mode === 'off' || o.mode === 'when-needed' || o.mode === 'startup-and-needed'
      ? o.mode
      : DEFAULT_AUTO_OPEN_SETTINGS.mode;
  const bool = (v: unknown, fallback: boolean) => (typeof v === 'boolean' ? v : fallback);
  return {
    mode,
    optionChain: bool(o.optionChain, DEFAULT_AUTO_OPEN_SETTINGS.optionChain),
    liveCharts: bool(o.liveCharts, DEFAULT_AUTO_OPEN_SETTINGS.liveCharts),
    openInterest: bool(o.openInterest, DEFAULT_AUTO_OPEN_SETTINGS.openInterest),
    positions: bool(o.positions, DEFAULT_AUTO_OPEN_SETTINGS.positions),
    pinTabs: bool(o.pinTabs, DEFAULT_AUTO_OPEN_SETTINGS.pinTabs),
  };
}

/** Symbols like NIFTY, BANKNIFTY, M&M, BAJAJ-AUTO. Rejects path/query injection. */
export function sanitizeSymbol(raw: string | null | undefined): string | null {
  if (!raw) return null;
  const sym = raw.trim().toUpperCase();
  if (!/^[A-Z0-9&._-]{1,32}$/.test(sym)) return null;
  if (sym.includes('..')) return null;
  return sym;
}

export function buildAutoOpenUrl(
  kind: AutoOpenPageKind,
  symbol: string,
  origin = 'https://web.sensibull.com',
): string | null {
  const sym = sanitizeSymbol(symbol);
  if (!sym) return null;
  let base: URL;
  try {
    base = new URL(origin);
  } catch {
    return null;
  }
  if (base.protocol !== 'https:' || !SENSIBULL_HOSTS.has(base.hostname)) return null;
  const url = new URL(PAGE_PATHS[kind], base.origin);
  if (kind !== 'positions') url.searchParams.set('tradingsymbol', sym);
  return url.toString();
}

export interface ParsedSensibullTab {
  kind: AutoOpenPageKind | 'builder' | 'other';
  symbol: string | null;
  host: string;
}

export function parseSensibullTabUrl(rawUrl: string | undefined | null): ParsedSensibullTab | null {
  if (!rawUrl) return null;
  let url: URL;
  try {
    url = new URL(rawUrl);
  } catch {
    return null;
  }
  if (url.protocol !== 'https:' || !SENSIBULL_HOSTS.has(url.hostname)) return null;
  const path = url.pathname.replace(/\/+$/, '') || '/';
  const symbol = sanitizeSymbol(
    url.searchParams.get('tradingsymbol') ??
      url.searchParams.get('instrument_symbol') ??
      url.searchParams.get('symbol') ??
      url.searchParams.get('underlying'),
  );
  let kind: ParsedSensibullTab['kind'] = 'other';
  if (path === '/option-chain') kind = 'option-chain';
  else if (path === '/live-options-charts') kind = 'live-options-charts';
  else if (path === '/open-interest' || path.startsWith('/open-interest/')) kind = 'open-interest';
  else if (path === '/positions' || path === '/virtual-portfolios' || path === '/papertrade') kind = 'positions';
  else if (path.includes('option-strategy-builder') || path === '/builder') kind = 'builder';
  return { kind, symbol, host: url.hostname };
}

/** Exact allowlist check for any URL the ensure engine may open/navigate to. */
export function isAllowedAutoOpenUrl(rawUrl: string): boolean {
  const parsed = parseSensibullTabUrl(rawUrl);
  if (!parsed || parsed.kind === 'builder' || parsed.kind === 'other') return false;
  const url = new URL(rawUrl);
  const expectedPath = PAGE_PATHS[parsed.kind];
  if (parsed.kind === 'open-interest') {
    if (url.pathname !== '/open-interest' && url.pathname !== expectedPath) return false;
  } else if (parsed.kind === 'positions') {
    if (!['/positions', '/virtual-portfolios', '/papertrade'].includes(url.pathname)) return false;
  } else if (url.pathname !== expectedPath) {
    return false;
  }
  if (parsed.kind !== 'positions' && !parsed.symbol) return false;
  return true;
}

export interface AutoOpenTabLike {
  id?: number;
  windowId?: number;
  url?: string;
  active?: boolean;
  discarded?: boolean;
  status?: string;
  /** Symbol/page identity from captured hub state, when URL has none. */
  detectedSymbol?: string | null;
  detectedKind?: string | null;
}

export interface ManagedAutoOpenTab {
  tabId: number;
  kind: AutoOpenPageKind;
  symbol: string;
  openedAt: number;
}

export type AutoOpenCooldowns = Record<string, number>; // key -> until epoch ms

export function cooldownKey(kind: AutoOpenPageKind, symbol: string): string {
  return `${kind}:${kind === 'positions' ? '*' : symbol}`;
}
export function resyncCooldownKey(kind: AutoOpenPageKind, symbol: string): string {
  return `resync:${cooldownKey(kind, symbol)}`;
}

export type AutoOpenAction =
  | { type: 'reuse'; kind: AutoOpenPageKind; tabId: number; reason: string }
  | { type: 'resync'; kind: AutoOpenPageKind; tabId: number; discarded: boolean; reason: string }
  | { type: 'open'; kind: AutoOpenPageKind; url: string; pinned: boolean; reason: string }
  | { type: 'navigate-managed'; kind: AutoOpenPageKind; tabId: number; url: string; pinned: boolean; reason: string }
  | { type: 'suppressed'; kind: AutoOpenPageKind; until: number; reason: string }
  | { type: 'disabled'; kind: AutoOpenPageKind; reason: string };

export interface AutoOpenPlan {
  symbol: string | null;
  enabled: boolean;
  desired: AutoOpenPageKind[];
  missing: AutoOpenPageKind[];
  actions: AutoOpenAction[];
  message: string;
}

export interface AutoOpenPlanInput {
  settings: AutoOpenSettings;
  symbol: string;
  tabs: AutoOpenTabLike[];
  managed: ManagedAutoOpenTab[];
  cooldowns: AutoOpenCooldowns;
  nowMs: number;
  trigger: AutoOpenTrigger;
  /** Explicit user action: bypasses mode + cooldown, still dedupes. */
  manual?: boolean;
  /** Manual scope: configured toggles (default) or the classic core 3. */
  manualScope?: 'configured' | 'core-suite';
  /** Contextual Positions request (Exit & Risk); still needs its toggle unless manual. */
  includePositions?: boolean;
  /** Page kinds whose captured data is stale/missing despite an open tab. */
  staleKinds?: AutoOpenPageKind[];
  /** When true, open separate background tabs instead of rotating extension-managed tabs. */
  keepSeparate?: boolean;
}

function desiredKinds(input: AutoOpenPlanInput): AutoOpenPageKind[] {
  const { settings, trigger, manual, manualScope, includePositions } = input;
  if (manual && manualScope === 'core-suite') return [...CORE_KINDS];
  if (trigger === 'exit-risk' && !manual) {
    return settings.positions ? ['positions'] : [];
  }
  const kinds: AutoOpenPageKind[] = [];
  if (settings.optionChain) kinds.push('option-chain');
  if (settings.liveCharts) kinds.push('live-options-charts');
  if (settings.openInterest) kinds.push('open-interest');
  if ((includePositions && (settings.positions || manual)) || (manual && settings.positions)) kinds.push('positions');
  return kinds;
}

function tabKindSymbol(tab: AutoOpenTabLike): { kind: string | null; symbol: string | null } {
  const parsed = parseSensibullTabUrl(tab.url);
  return {
    kind: parsed?.kind ?? tab.detectedKind ?? null,
    symbol: parsed?.symbol ?? sanitizeSymbol(tab.detectedSymbol),
  };
}

export function planAutoOpen(input: AutoOpenPlanInput): AutoOpenPlan {
  const settings = normalizeAutoOpenSettings(input.settings);
  const symbol = sanitizeSymbol(input.symbol) ?? 'NIFTY';
  const manual = Boolean(input.manual || input.trigger === 'manual' || input.trigger === 'open-suite');
  const desired = desiredKinds({ ...input, settings, manual });

  if (!manual) {
    if (settings.mode === 'off') {
      return {
        symbol, enabled: false, desired, missing: [],
        actions: desired.map((kind) => ({ type: 'disabled', kind, reason: 'Auto-open is OFF in Settings.' })),
        message: 'Auto-open OFF.',
      };
    }
    if (input.trigger === 'startup' && settings.mode !== 'startup-and-needed') {
      return {
        symbol, enabled: false, desired, missing: [],
        actions: desired.map((kind) => ({ type: 'disabled', kind, reason: 'Startup auto-open not enabled.' })),
        message: 'Auto-open: startup mode not enabled.',
      };
    }
  }

  const stale = new Set(input.staleKinds ?? []);
  const actions: AutoOpenAction[] = [];
  const missing: AutoOpenPageKind[] = [];

  for (const kind of desired) {
    const label = AUTO_OPEN_PAGE_LABELS[kind];
    const exact = input.tabs.find((tab) => {
      if (!tab.id) return false;
      const info = tabKindSymbol(tab);
      if (info.kind !== kind) return false;
      return kind === 'positions' || info.symbol === symbol;
    });

    if (exact?.id) {
      if (stale.has(kind)) {
        const until = input.cooldowns[resyncCooldownKey(kind, symbol)] ?? 0;
        if (!manual && until > input.nowMs) {
          actions.push({
            type: 'suppressed', kind, until,
            reason: `${label} is stale; resync cooling down to avoid spam.`,
          });
        } else {
          actions.push({
            type: 'resync', kind, tabId: exact.id, discarded: Boolean(exact.discarded),
            reason: `${label} tab exists but data is stale — resync instead of duplicating.`,
          });
        }
      } else {
        actions.push({ type: 'reuse', kind, tabId: exact.id, reason: `${label} already open for ${symbol}.` });
      }
      continue;
    }

    missing.push(kind);

    // Navigate an extension-managed tab of the same kind (never a user tab) unless keepSeparate is set.
    const managedCandidate = input.keepSeparate
      ? undefined
      : [...input.managed]
          .filter((m) => m.kind === kind)
          .sort((a, b) => b.openedAt - a.openedAt)
          .find((m) => {
            const tab = input.tabs.find((t) => t.id === m.tabId);
            if (!tab) return false;
            const info = tabKindSymbol(tab);
            return info.kind === kind; // user navigated it elsewhere -> hands off
          });
    const url = buildAutoOpenUrl(kind, symbol);
    if (!url || !isAllowedAutoOpenUrl(url)) {
      actions.push({ type: 'disabled', kind, reason: `Could not build an allowlisted ${label} URL.` });
      continue;
    }
    if (managedCandidate) {
      actions.push({
        type: 'navigate-managed', kind, tabId: managedCandidate.tabId, url,
        pinned: settings.pinTabs,
        reason: `Reusing SensiEdge-managed ${label} tab for ${symbol}.`,
      });
      continue;
    }

    const until = input.cooldowns[cooldownKey(kind, symbol)] ?? 0;
    if (!manual && until > input.nowMs) {
      actions.push({
        type: 'suppressed', kind, until,
        reason: `${label} was closed/failed recently; auto-open cooling down. Use “Open missing now” to override.`,
      });
      continue;
    }
    actions.push({
      type: 'open', kind, url, pinned: settings.pinTabs,
      reason: `Opening ${label} for ${symbol} in a background tab.`,
    });
  }

  const opening = actions.filter((a) => a.type === 'open' || a.type === 'navigate-managed');
  const suppressed = actions.filter((a) => a.type === 'suppressed');
  const message =
    opening.length > 0
      ? `Opening ${opening.map((a) => AUTO_OPEN_PAGE_LABELS[a.kind]).join(', ')}…`
      : suppressed.length > 0
        ? suppressed.map((a) => a.reason).join(' ')
        : desired.length === 0
          ? 'No auto-open pages enabled.'
          : `Important pages already open for ${symbol}.`;
  return { symbol, enabled: true, desired, missing, actions, message };
}

export interface AutoOpenStatus {
  mode: AutoOpenMode;
  enabled: boolean;
  symbol: string | null;
  missing: AutoOpenPageKind[];
  missingLabels: string[];
  opened: string[];
  reused: string[];
  suppressed: string[];
  lastMessage: string;
  lastError: string | null;
  waitingForLive: boolean;
  updatedAt: number;
}

export function emptyAutoOpenStatus(settings: AutoOpenSettings): AutoOpenStatus {
  const s = normalizeAutoOpenSettings(settings);
  return {
    mode: s.mode,
    enabled: s.mode !== 'off',
    symbol: null,
    missing: [],
    missingLabels: [],
    opened: [],
    reused: [],
    suppressed: [],
    lastMessage: s.mode === 'off' ? 'Auto-open OFF.' : 'Auto-open ready.',
    lastError: null,
    waitingForLive: false,
    updatedAt: 0,
  };
}

/** In-flight dedupe: simultaneous triggers for the same key share one run. */
export function dedupeInFlight<T>(
  registry: Map<string, Promise<T>>,
  key: string,
  run: () => Promise<T>,
): Promise<T> {
  const existing = registry.get(key);
  if (existing) return existing;
  const promise = run().finally(() => {
    if (registry.get(key) === promise) registry.delete(key);
  });
  registry.set(key, promise);
  return promise;
}

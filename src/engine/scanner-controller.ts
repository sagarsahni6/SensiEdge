/**
 * Pure managed-scanner state machine.
 *
 * The service worker owns Chrome tabs and network calls; this module owns
 * queueing, rotation, retry/backoff, pause/resume, stale accounting and
 * restart recovery so those rules are unit-testable without Chrome.
 * Decision-support only: scanning collects data, it never places orders.
 */

export type ScannerState =
  | 'idle'
  | 'running'
  | 'paused'
  | 'stopping'
  | 'error'
  | 'auth_required';

export type ScannerSymbolState =
  | 'pending'
  | 'scanning'
  | 'ok'
  | 'stale'
  | 'failed'
  | 'skipped'
  | 'unavailable';

export interface ScannerManagedTab {
  tabId: number;
  symbol?: string;
  kind: string;
  state: string;
  lastSeenAt?: number;
}

export interface ScannerSymbolStatus {
  symbol: string;
  state: ScannerSymbolState;
  updatedAt?: number;
  nextRefreshAt?: number;
  reason?: string;
  attempts: number;
  assignedTabId?: number;
  startedAt?: number;
}

export interface ScannerStatus {
  state: ScannerState;
  configuredCount: number;
  scannedCount: number;
  staleCount: number;
  failedCount: number;
  poolSize: number;
  managedTabs: ScannerManagedTab[];
  symbols: Array<Omit<ScannerSymbolStatus, 'attempts' | 'assignedTabId' | 'startedAt'>>;
  startedAt?: number;
  lastRefreshAt?: number;
  nextRefreshAt?: number;
  message?: string;
}

export interface ScannerControllerState {
  version: 1;
  state: ScannerState;
  poolSize: number;
  intervalSec: number;
  symbols: ScannerSymbolStatus[];
  managedTabs: ScannerManagedTab[];
  startedAt?: number;
  lastRefreshAt?: number;
  nextRefreshAt?: number;
  message?: string;
  consecutiveFailures: number;
  circuitOpenUntil?: number;
}

export const DEFAULT_SCANNER_POOL_SIZE = 8;
export const MIN_SCANNER_POOL_SIZE = 8;
export const MAX_SCANNER_POOL_SIZE = 12;
export const DEFAULT_SCANNER_INTERVAL_SEC = 60;
export const SCANNER_STALE_AFTER_MS = 90_000;
export const SCANNER_MAX_ATTEMPTS = 3;

export function clampScannerPoolSize(value: unknown): number {
  const n = typeof value === 'number' && Number.isFinite(value) ? Math.round(value) : DEFAULT_SCANNER_POOL_SIZE;
  return Math.min(MAX_SCANNER_POOL_SIZE, Math.max(MIN_SCANNER_POOL_SIZE, n));
}

export function normalizeScannerSymbols(symbols: readonly string[]): string[] {
  const seen = new Set<string>();
  const out: string[] = [];
  for (const raw of symbols) {
    if (typeof raw !== 'string') continue;
    const symbol = raw.trim().toUpperCase();
    if (!/^[A-Z0-9&._-]{1,32}$/.test(symbol) || symbol.includes('..') || seen.has(symbol)) continue;
    seen.add(symbol);
    out.push(symbol);
  }
  return out;
}

export function createScannerState(
  symbols: readonly string[] = [],
  poolSize: unknown = DEFAULT_SCANNER_POOL_SIZE,
  intervalSec = DEFAULT_SCANNER_INTERVAL_SEC,
): ScannerControllerState {
  return {
    version: 1,
    state: 'idle',
    poolSize: clampScannerPoolSize(poolSize),
    intervalSec: Math.min(3600, Math.max(15, Math.round(intervalSec) || DEFAULT_SCANNER_INTERVAL_SEC)),
    symbols: normalizeScannerSymbols(symbols).map((symbol) => ({ symbol, state: 'pending', attempts: 0 })),
    managedTabs: [],
    consecutiveFailures: 0,
  };
}

function clone(state: ScannerControllerState): ScannerControllerState {
  return {
    ...state,
    symbols: state.symbols.map((s) => ({ ...s })),
    managedTabs: state.managedTabs.map((t) => ({ ...t })),
  };
}

export function startScanner(
  state: ScannerControllerState,
  symbols: readonly string[],
  opts: { poolSize?: unknown; intervalSec?: number; now?: number } = {},
): ScannerControllerState {
  const now = opts.now ?? Date.now();
  const next = createScannerState(symbols, opts.poolSize ?? state.poolSize, opts.intervalSec ?? state.intervalSec);
  const previous = new Map(state.symbols.map((s) => [s.symbol, s]));
  next.symbols = next.symbols.map((s) => {
    const old = previous.get(s.symbol);
    return old?.updatedAt
      ? { ...s, updatedAt: old.updatedAt, state: now - old.updatedAt > SCANNER_STALE_AFTER_MS ? 'stale' : 'ok', nextRefreshAt: now }
      : { ...s, nextRefreshAt: now };
  });
  next.managedTabs = state.managedTabs.map((t) => ({ ...t }));
  next.state = next.symbols.length > 0 ? 'running' : 'error';
  next.startedAt = now;
  next.nextRefreshAt = now;
  next.message = next.symbols.length > 0
    ? `Scanning ${next.symbols.length} configured symbols with a managed pool of ${next.poolSize} tabs.`
    : 'No configured symbols to scan.';
  return next;
}

export function pauseScanner(state: ScannerControllerState, now = Date.now()): ScannerControllerState {
  const next = clone(state);
  if (next.state === 'running') {
    next.state = 'paused';
    next.message = 'Scanner paused. Existing data is retained and ages normally.';
    next.nextRefreshAt = undefined;
    for (const s of next.symbols) {
      if (s.state === 'scanning') {
        s.state = s.updatedAt ? 'stale' : 'pending';
        s.assignedTabId = undefined;
        s.startedAt = undefined;
        s.nextRefreshAt = now;
      }
    }
    next.managedTabs = next.managedTabs.map((t) => ({ ...t, state: 'paused', symbol: undefined }));
  }
  return next;
}

export function resumeScanner(state: ScannerControllerState, now = Date.now()): ScannerControllerState {
  const next = clone(state);
  if (next.state === 'paused' || next.state === 'auth_required' || next.state === 'error') {
    next.state = next.symbols.length > 0 ? 'running' : 'error';
    next.message = 'Scanner resumed.';
    next.nextRefreshAt = now;
    next.circuitOpenUntil = undefined;
    next.consecutiveFailures = 0;
    for (const s of next.symbols) {
      if (s.state === 'failed' || s.state === 'unavailable') {
        s.state = s.updatedAt ? 'stale' : 'pending';
        s.attempts = 0;
        s.reason = undefined;
      }
      if (s.state === 'pending' || s.state === 'stale') s.nextRefreshAt = Math.min(s.nextRefreshAt ?? now, now);
    }
  }
  return next;
}

export function stopScanner(state: ScannerControllerState): ScannerControllerState {
  const next = clone(state);
  next.state = 'idle';
  next.message = 'Scanner stopped. Managed tabs are left open unless you explicitly close them.';
  next.nextRefreshAt = undefined;
  next.circuitOpenUntil = undefined;
  next.consecutiveFailures = 0;
  for (const s of next.symbols) {
    if (s.state === 'scanning') s.state = s.updatedAt ? 'stale' : 'pending';
    s.assignedTabId = undefined;
    s.startedAt = undefined;
  }
  next.managedTabs = next.managedTabs.map((t) => ({ ...t, state: 'idle', symbol: undefined }));
  return next;
}

export function setScannerPoolSize(state: ScannerControllerState, poolSize: unknown): ScannerControllerState {
  const next = clone(state);
  next.poolSize = clampScannerPoolSize(poolSize);
  next.message = `Managed scanner pool set to ${next.poolSize} tabs (allowed range 8–12).`;
  return next;
}

export function setManagedTabs(
  state: ScannerControllerState,
  tabs: readonly ScannerManagedTab[],
): ScannerControllerState {
  const next = clone(state);
  const seen = new Set<number>();
  next.managedTabs = tabs
    .filter((t) => Number.isInteger(t.tabId) && t.tabId > 0 && !seen.has(t.tabId) && seen.add(t.tabId))
    .slice(0, next.poolSize)
    .map((t) => ({ ...t }));
  const liveIds = new Set(next.managedTabs.map((t) => t.tabId));
  for (const s of next.symbols) {
    if (s.state === 'scanning' && s.assignedTabId !== undefined && !liveIds.has(s.assignedTabId)) {
      s.state = s.updatedAt ? 'stale' : 'pending';
      s.assignedTabId = undefined;
      s.startedAt = undefined;
      s.nextRefreshAt = Date.now();
    }
  }
  return next;
}

export function refreshSymbol(
  state: ScannerControllerState,
  symbolRaw: string,
  now = Date.now(),
): ScannerControllerState {
  const symbol = normalizeScannerSymbols([symbolRaw])[0];
  const next = clone(state);
  if (!symbol) return next;
  let row = next.symbols.find((s) => s.symbol === symbol);
  if (!row) {
    row = { symbol, state: 'pending', attempts: 0 };
    next.symbols.push(row);
  }
  if (row.state !== 'scanning') {
    row.state = row.updatedAt ? 'stale' : 'pending';
    row.attempts = 0;
    row.reason = undefined;
  }
  row.nextRefreshAt = now;
  if (next.state === 'idle' || next.state === 'paused') next.state = 'running';
  next.nextRefreshAt = now;
  next.message = `Refresh queued for ${symbol}.`;
  return next;
}

/** Assign due symbols to idle managed tabs. Returns assignments; state is updated in the returned copy. */
export function assignScannerWork(
  state: ScannerControllerState,
  now = Date.now(),
): { state: ScannerControllerState; assignments: Array<{ symbol: string; tabId: number }> } {
  const next = clone(state);
  const assignments: Array<{ symbol: string; tabId: number }> = [];
  if (next.state !== 'running') return { state: next, assignments };
  if (next.circuitOpenUntil && next.circuitOpenUntil > now) {
    next.nextRefreshAt = next.circuitOpenUntil;
    return { state: next, assignments };
  }
  const busyTabs = new Set(next.symbols.filter((s) => s.state === 'scanning').map((s) => s.assignedTabId));
  const idleTabs = next.managedTabs.filter((t) => !busyTabs.has(t.tabId) && t.state !== 'dead');
  const due = next.symbols
    .filter((s) => (s.state === 'pending' || s.state === 'stale' || s.state === 'failed') && (s.nextRefreshAt ?? 0) <= now)
    .sort((a, b) => (a.nextRefreshAt ?? 0) - (b.nextRefreshAt ?? 0) || a.symbol.localeCompare(b.symbol));
  for (const tab of idleTabs) {
    const row = due.shift();
    if (!row) break;
    row.state = 'scanning';
    row.assignedTabId = tab.tabId;
    row.startedAt = now;
    row.attempts += 1;
    tab.symbol = row.symbol;
    tab.state = 'scanning';
    tab.lastSeenAt = now;
    assignments.push({ symbol: row.symbol, tabId: tab.tabId });
  }
  const upcoming = next.symbols
    .filter((s) => s.state !== 'scanning')
    .map((s) => s.nextRefreshAt)
    .filter((v): v is number => typeof v === 'number')
    .sort((a, b) => a - b)[0];
  next.nextRefreshAt = assignments.length > 0 ? now : upcoming;
  return { state: next, assignments };
}

export function completeScannerSymbol(
  state: ScannerControllerState,
  symbolRaw: string,
  now = Date.now(),
): ScannerControllerState {
  const symbol = normalizeScannerSymbols([symbolRaw])[0];
  const next = clone(state);
  const row = next.symbols.find((s) => s.symbol === symbol);
  if (!row) return next;
  row.state = 'ok';
  row.updatedAt = now;
  row.nextRefreshAt = now + next.intervalSec * 1000;
  row.reason = undefined;
  row.attempts = 0;
  const tabId = row.assignedTabId;
  row.assignedTabId = undefined;
  row.startedAt = undefined;
  next.lastRefreshAt = now;
  // Do not let a sibling in-flight tab clear an active rate-limit circuit breaker.
  if (!next.circuitOpenUntil || next.circuitOpenUntil <= now) {
    next.consecutiveFailures = 0;
    next.circuitOpenUntil = undefined;
  }
  next.managedTabs = next.managedTabs.map((t) =>
    t.tabId === tabId ? { ...t, state: 'idle', symbol: undefined, lastSeenAt: now } : t,
  );
  return next;
}

export function failScannerSymbol(
  state: ScannerControllerState,
  symbolRaw: string,
  reason: string,
  opts: { now?: number; authRequired?: boolean; rateLimited?: boolean; retryAfterMs?: number } = {},
): ScannerControllerState {
  const now = opts.now ?? Date.now();
  const symbol = normalizeScannerSymbols([symbolRaw])[0];
  const next = clone(state);
  const row = next.symbols.find((s) => s.symbol === symbol);
  if (!row) return next;
  const tabId = row.assignedTabId;
  row.assignedTabId = undefined;
  row.startedAt = undefined;
  row.reason = reason.slice(0, 240);
  next.consecutiveFailures += 1;
  next.managedTabs = next.managedTabs.map((t) =>
    t.tabId === tabId ? { ...t, state: 'idle', symbol: undefined, lastSeenAt: now } : t,
  );
  if (opts.authRequired) {
    row.state = 'unavailable';
    row.nextRefreshAt = undefined;
    next.state = 'auth_required';
    next.message = 'Sensibull login or access check required. Scanner paused; log in manually, then resume. No CAPTCHA/auth bypass is attempted.';
    next.nextRefreshAt = undefined;
    return next;
  }
  const backoffMs = opts.retryAfterMs && opts.retryAfterMs > 0
    ? Math.min(opts.retryAfterMs, 15 * 60_000)
    : Math.min(45_000, 5_000 * 2 ** Math.max(0, row.attempts - 1));
  if (opts.rateLimited || next.consecutiveFailures >= next.poolSize) {
    next.circuitOpenUntil = now + Math.max(backoffMs, 30_000);
    next.message = `Scanner backing off until ${new Date(next.circuitOpenUntil).toISOString()} after failures/rate limiting.`;
  }
  if (row.attempts >= SCANNER_MAX_ATTEMPTS) {
    row.state = row.updatedAt ? 'stale' : 'failed';
    row.nextRefreshAt = now + Math.max(backoffMs, next.intervalSec * 1000);
    row.attempts = 0;
  } else {
    row.state = row.updatedAt ? 'stale' : 'pending';
    row.nextRefreshAt = now + backoffMs;
  }
  if (next.circuitOpenUntil && next.circuitOpenUntil > now) {
    next.nextRefreshAt = next.circuitOpenUntil;
  } else {
    next.nextRefreshAt = Math.min(...next.symbols.map((s) => s.nextRefreshAt ?? Number.POSITIVE_INFINITY));
    if (!Number.isFinite(next.nextRefreshAt)) next.nextRefreshAt = undefined;
  }
  return next;
}

export function markScannerStale(state: ScannerControllerState, now = Date.now()): ScannerControllerState {
  const next = clone(state);
  for (const row of next.symbols) {
    if (row.state === 'ok' && row.updatedAt && now - row.updatedAt > SCANNER_STALE_AFTER_MS) {
      row.state = 'stale';
      row.reason = 'Data is older than the freshness window.';
      row.nextRefreshAt = Math.min(row.nextRefreshAt ?? now, now);
    }
    if (row.state === 'scanning' && row.startedAt && now - row.startedAt > 45_000) {
      // Timeout recovery is handled by failScannerSymbol in the SW; this
      // pure marker makes the condition visible in status/tests.
      row.reason = 'Scan timed out; awaiting retry.';
    }
  }
  return next;
}

export function scannerStatus(state: ScannerControllerState, now = Date.now()): ScannerStatus {
  const marked = markScannerStale(state, now);
  const symbols = marked.symbols.map(({ symbol, state: symbolState, updatedAt, nextRefreshAt, reason }) => ({
    symbol,
    state: symbolState,
    updatedAt,
    nextRefreshAt,
    reason,
  }));
  return {
    state: marked.state,
    configuredCount: symbols.length,
    scannedCount: symbols.filter((s) => s.state === 'ok' || s.state === 'stale').length,
    staleCount: symbols.filter((s) => s.state === 'stale').length,
    failedCount: symbols.filter((s) => s.state === 'failed' || s.state === 'unavailable').length,
    poolSize: marked.poolSize,
    managedTabs: marked.managedTabs.map((t) => ({ ...t })),
    symbols,
    startedAt: marked.startedAt,
    lastRefreshAt: marked.lastRefreshAt,
    nextRefreshAt: marked.nextRefreshAt,
    message: marked.message,
  };
}

export function serializeScannerState(state: ScannerControllerState): ScannerControllerState {
  return clone(state);
}

export function recoverScannerState(
  raw: unknown,
  liveTabIds: readonly number[] = [],
  now = Date.now(),
): ScannerControllerState {
  if (!raw || typeof raw !== 'object') return createScannerState();
  const o = raw as Partial<ScannerControllerState>;
  if (o.version !== 1 || !Array.isArray(o.symbols)) return createScannerState();
  const base = createScannerState(
    o.symbols.map((s) => (s && typeof s === 'object' ? String((s as ScannerSymbolStatus).symbol ?? '') : '')),
    o.poolSize,
    typeof o.intervalSec === 'number' ? o.intervalSec : DEFAULT_SCANNER_INTERVAL_SEC,
  );
  const saved = new Map(
    o.symbols
      .filter((s): s is ScannerSymbolStatus => Boolean(s && typeof s === 'object'))
      .map((s) => [String(s.symbol).toUpperCase(), s]),
  );
  const circuitOpenUntil =
    typeof o.circuitOpenUntil === 'number' && Number.isFinite(o.circuitOpenUntil) && o.circuitOpenUntil > now
      ? o.circuitOpenUntil
      : undefined;
  base.symbols = base.symbols.map((row) => {
    const old = saved.get(row.symbol);
    if (!old) return row;
    const updatedAt = typeof old.updatedAt === 'number' && Number.isFinite(old.updatedAt) ? old.updatedAt : undefined;
    const isFresh = Boolean(updatedAt && now - updatedAt <= SCANNER_STALE_AFTER_MS);
    const baseNext = isFresh && updatedAt ? updatedAt + base.intervalSec * 1000 : now;
    return {
      symbol: row.symbol,
      state: updatedAt ? (isFresh ? 'ok' : 'stale') : 'pending',
      updatedAt,
      nextRefreshAt: circuitOpenUntil ? Math.max(baseNext, circuitOpenUntil) : baseNext,
      reason: typeof old.reason === 'string' ? old.reason.slice(0, 240) : undefined,
      attempts: 0,
    };
  });
  const live = new Set(liveTabIds);
  base.managedTabs = Array.isArray(o.managedTabs)
    ? o.managedTabs
        .filter((t): t is ScannerManagedTab => Boolean(t && typeof t === 'object' && live.has((t as ScannerManagedTab).tabId)))
        .slice(0, base.poolSize)
        .map((t) => ({ ...t, state: 'idle', symbol: undefined, lastSeenAt: now }))
    : [];
  base.state = o.state === 'running' || o.state === 'paused' || o.state === 'auth_required' ? o.state : 'idle';
  base.startedAt = typeof o.startedAt === 'number' ? o.startedAt : undefined;
  base.lastRefreshAt = typeof o.lastRefreshAt === 'number' ? o.lastRefreshAt : undefined;
  base.circuitOpenUntil = circuitOpenUntil;
  const upcoming = base.symbols
    .map((s) => s.nextRefreshAt)
    .filter((v): v is number => typeof v === 'number')
    .sort((a, b) => a - b)[0];
  base.nextRefreshAt = base.state === 'running' ? (circuitOpenUntil ?? upcoming ?? now) : undefined;
  base.message = base.state === 'running'
    ? 'Scanner state recovered after service-worker restart; in-flight symbols were re-queued.'
    : typeof o.message === 'string' ? o.message : undefined;
  base.consecutiveFailures =
    circuitOpenUntil && typeof o.consecutiveFailures === 'number' && Number.isFinite(o.consecutiveFailures) && o.consecutiveFailures > 0
      ? Math.floor(o.consecutiveFailures)
      : 0;
  return base;
}

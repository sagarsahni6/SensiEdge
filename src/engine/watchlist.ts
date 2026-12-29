export const DEFAULT_INDEX_WATCHLIST: string[] = [
  'NIFTY',
  'BANKNIFTY',
  'FINNIFTY',
  'MIDCPNIFTY',
  'SENSEX',
  'BANKEX', // BFO capture supported (exchange/lot maps); lot size from capture
];

export const DEFAULT_STOCK_WATCHLIST: string[] = [
  'RELIANCE',
  'HDFCBANK',
  'ICICIBANK',
  'INFY',
  'TCS',
  'SBIN',
  'AXISBANK',
  'KOTAKBANK',
  'ITC',
  'LT',
  'BHARTIARTL',
  'BAJFINANCE',
  'TATAMOTORS',
  'TATASTEEL',
  'MARUTI',
  'SUNPHARMA',
  'M&M',
  'HINDUNILVR',
  'NTPC',
  'POWERGRID',
  'ADANIENT',
  'ADANIPORTS',
  'HCLTECH',
  'WIPRO',
  'INDUSINDBK',
  // Next 25 liquid NSE F&O names (top ~50 total; editable in Settings).
  // Lot sizes are NOT hardcoded here — they come from captured instrument data.
  'ULTRACEMCO',
  'ASIANPAINT',
  'TITAN',
  'NESTLEIND',
  'BAJAJFINSV',
  'ONGC',
  'COALINDIA',
  'JSWSTEEL',
  'HINDALCO',
  'TATAPOWER',
  'GRASIM',
  'DRREDDY',
  'CIPLA',
  'DIVISLAB',
  'EICHERMOT',
  'HEROMOTOCO',
  'BAJAJ-AUTO',
  'BPCL',
  'IOC',
  'GAIL',
  'VEDL',
  'DLF',
  'TRENT',
  'BEL',
  'HAL',
];

export interface EventRiskFlag {
  id: string;
  symbol: string; // e.g. 'RELIANCE' or 'ALL' or 'NIFTY'
  label: string; // e.g. 'Q3 Earnings', 'RBI MPC', 'Union Budget'
  dateIso: string; // YYYY-MM-DD
  severity: 'HIGH' | 'MEDIUM';
  skipNakedShortVol: boolean;
}

export interface WatchlistConfig {
  indices: string[];
  stocks: string[];
  eventFlags: EventRiskFlag[];
}

export const DEFAULT_WATCHLIST_CONFIG: WatchlistConfig = {
  indices: DEFAULT_INDEX_WATCHLIST,
  stocks: DEFAULT_STOCK_WATCHLIST,
  eventFlags: [],
};

/**
 * Returns active event risk flags affecting `symbol` within the next `windowDays` days.
 */
export function getActiveEventFlags(
  symbol: string,
  flags: EventRiskFlag[],
  nowMs = Date.now(),
  windowDays = 5,
): EventRiskFlag[] {
  const sym = symbol.toUpperCase();
  const istNow = new Date(nowMs + 5.5 * 3600_000);
  const todayMs = Date.UTC(
    istNow.getUTCFullYear(),
    istNow.getUTCMonth(),
    istNow.getUTCDate(),
  );
  const indexSet = new Set(DEFAULT_INDEX_WATCHLIST);
  const maxMs = todayMs + windowDays * 86400_000;
  return flags.filter((f) => {
    const fs = f.symbol.toUpperCase();
    if (fs !== sym && fs !== 'ALL' && !(fs === 'INDEX' && indexSet.has(sym))) return false;
    const dMs = Date.parse(`${f.dateIso}T00:00:00Z`);
    if (!Number.isFinite(dMs)) return false;
    return dMs >= todayMs - 86400_000 && dMs <= maxMs;
  });
}

export interface ConfiguredUniverse {
  indices: string[];
  stocks: string[];
  symbols: string[];
  configuredCount: number;
}

function normalizeUniversePart(values: readonly string[]): string[] {
  const seen = new Set<string>();
  const out: string[] = [];
  for (const raw of values) {
    if (typeof raw !== 'string') continue;
    const symbol = raw.trim().toUpperCase();
    if (!/^[A-Z0-9&._-]{1,32}$/.test(symbol) || symbol.includes('..') || seen.has(symbol)) continue;
    seen.add(symbol);
    out.push(symbol);
  }
  return out;
}

/** Dynamic configured universe; actual count is derived, never hardcoded. */
export function normalizeConfiguredUniverse(
  indices: readonly string[] = DEFAULT_INDEX_WATCHLIST,
  stocks: readonly string[] = DEFAULT_STOCK_WATCHLIST,
): ConfiguredUniverse {
  const cleanIndices = normalizeUniversePart(indices);
  const indexSet = new Set(cleanIndices);
  const cleanStocks = normalizeUniversePart(stocks).filter((s) => !indexSet.has(s));
  const symbols = [...cleanIndices, ...cleanStocks];
  return { indices: cleanIndices, stocks: cleanStocks, symbols, configuredCount: symbols.length };
}

export function configuredUniverseFromConfig(config?: Partial<WatchlistConfig> | null): ConfiguredUniverse {
  return normalizeConfiguredUniverse(config?.indices ?? DEFAULT_INDEX_WATCHLIST, config?.stocks ?? DEFAULT_STOCK_WATCHLIST);
}

import type { ExpiryChainData, OptionContract, UnderlyingMarketState } from '../types/market';
import type {
  ChargesConfig,
  GeneratorFilters,
  MarginConfig,
  PricingConfig,
  StrategyFamilyId,
} from '../types/strategy';
import { parseCsvLine } from './backtest';
import { calculateStrategyCharges } from './charges';
import { generateRankedStrategies, DEFAULT_GENERATOR_FILTERS } from './generator';
import { isValidCalendarExpiry } from './security-validation';
import { sanitizeSymbol } from './auto-open';

/**
 * Historical option-chain import and walk-forward evaluation.
 *
 * CSV (one row per contract per session):
 * date,symbol,expiry,strike,option_type,lot_size,ltp,bid,ask,iv_pct,oi,volume,spot,forward
 * bid/ask/iv_pct/oi/volume/forward may be blank (unavailable, labelled).
 * Optional regime column is carried through for calibration splits.
 *
 * Evaluation is walk-forward: on each date the generator sees only that
 * date's chain, the top balanced candidate is taken, and it is settled
 * intrinsically at the expiry-date spot found in the same file. Costs
 * and slippage are deducted. The first half of trades is the
 * calibration segment, the second half out-of-sample; both are
 * reported, and <30 trades is labelled insufficient.
 */

export interface HistoricalChainRow {
  date: string;
  symbol: string;
  expiry: string;
  strike: number;
  optionType: 'CE' | 'PE';
  lotSize: number;
  ltp: number;
  bid: number | null;
  ask: number | null;
  ivPct: number | null;
  oi: number;
  volume: number;
  spot: number;
  forward: number | null;
  regime?: string;
}

const REQUIRED = [
  'date', 'symbol', 'expiry', 'strike', 'option_type', 'lot_size',
  'ltp', 'bid', 'ask', 'iv_pct', 'oi', 'volume', 'spot', 'forward',
];

export function parseHistoricalChainCsv(text: string): {
  rows: HistoricalChainRow[];
  errors: string[];
} {
  const errors: string[] = [];
  const rows: HistoricalChainRow[] = [];
  const lines = text.split(/\r?\n/).map((l) => l.trim()).filter(Boolean);
  if (lines.length < 2) return { rows, errors: ['CSV needs a header plus at least one data row.'] };
  const header = parseCsvLine(lines[0]).map((h) => h.toLowerCase());
  for (const col of REQUIRED) {
    if (!header.includes(col)) errors.push(`Missing column: ${col}`);
  }
  if (errors.length) return { rows, errors };
  const idx = Object.fromEntries(header.map((h, i) => [h, i]));
  const num = (v: string): number | null => {
    if (v === '' || v === undefined) return null;
    const n = Number(v);
    return Number.isFinite(n) ? n : null;
  };
  const seen = new Set<string>();
  lines.slice(1).forEach((line, i) => {
    const parts = parseCsvLine(line);
    const rowNo = i + 2;
    if (parts.length !== header.length) {
      errors.push(`Row ${rowNo}: expected ${header.length} fields, got ${parts.length}.`);
      return;
    }
    const date = parts[idx.date];
    const expiry = parts[idx.expiry];
    const symbol = sanitizeSymbol(parts[idx.symbol]);
    const optionType = parts[idx.option_type].toUpperCase();
    const strike = num(parts[idx.strike]);
    const lotSize = num(parts[idx.lot_size]);
    const ltp = num(parts[idx.ltp]);
    const spot = num(parts[idx.spot]);
    const bid = num(parts[idx.bid]);
    const ask = num(parts[idx.ask]);
    const ivPct = num(parts[idx.iv_pct]);
    const oi = num(parts[idx.oi]) ?? 0;
    const volume = num(parts[idx.volume]) ?? 0;
    const forward = num(parts[idx.forward]);
    if (!isValidCalendarExpiry(date) || !isValidCalendarExpiry(expiry)) {
      errors.push(`Row ${rowNo}: bad date/expiry (want valid YYYY-MM-DD).`);
      return;
    }
    if (!symbol || symbol.includes('|')) {
      errors.push(`Row ${rowNo}: bad symbol "${parts[idx.symbol]}".`);
      return;
    }
    if (optionType !== 'CE' && optionType !== 'PE') {
      errors.push(`Row ${rowNo}: option_type must be CE or PE.`);
      return;
    }
    if (!strike || strike <= 0 || !lotSize || lotSize <= 0 || ltp === null || ltp < 0 || !spot || spot <= 0) {
      errors.push(`Row ${rowNo}: strike/lot_size/ltp/spot must be valid positive numbers (ltp >= 0).`);
      return;
    }
    if (
      (bid !== null && bid < 0) ||
      (ask !== null && ask < 0) ||
      (ivPct !== null && (ivPct <= 0 || ivPct >= 300)) ||
      (forward !== null && forward <= 0) ||
      oi < 0 ||
      volume < 0
    ) {
      errors.push(`Row ${rowNo}: optional bid/ask/oi/volume must be non-negative and iv_pct/forward positive.`);
      return;
    }
    const key = `${date}|${symbol}|${expiry}|${strike}|${optionType}`;
    if (seen.has(key)) {
      errors.push(`Row ${rowNo}: duplicate contract ${key}.`);
      return;
    }
    seen.add(key);
    rows.push({
      date,
      symbol,
      expiry,
      strike,
      optionType,
      lotSize,
      ltp,
      bid,
      ask,
      ivPct,
      oi,
      volume,
      spot,
      forward,
      regime: idx.regime !== undefined ? parts[idx.regime] || undefined : undefined,
    });
  });
  rows.sort((a, b) => a.date.localeCompare(b.date) || a.symbol.localeCompare(b.symbol));
  return { rows, errors };
}

export interface HistoricalTrade {
  date: string;
  symbol: string;
  expiry: string;
  family: StrategyFamilyId;
  name: string;
  predictedPopPct: number;
  expectedValue: number;
  realisedPnl: number;
  win: boolean;
  regime: string;
  segment: 'calibration' | 'out-of-sample';
}

export interface HistoricalBacktestResult {
  trades: HistoricalTrade[];
  skipped: Array<{ date: string; symbol: string; reason: string }>;
  summary: {
    trades: number;
    winPct: number | null;
    totalPnl: number;
    expectancyPerTrade: number | null;
    brierScore: number | null;
    calibrationErrorPts: number | null;
    sufficient: boolean;
  };
  bySegment: Record<'calibration' | 'out-of-sample', { trades: number; totalPnl: number; winPct: number | null }>;
  byFamily: Array<{ family: string; trades: number; totalPnl: number; winPct: number | null }>;
  bySymbol: Array<{ symbol: string; trades: number; totalPnl: number; winPct: number | null }>;
  byRegime: Array<{ regime: string; trades: number; totalPnl: number; winPct: number | null }>;
  popBuckets: Array<{ label: string; trades: number; avgPredictedPopPct: number | null; realisedWinPct: number | null; calibrationErrorPts: number | null }>;
  limitations: string[];
}

function marketFromRows(
  symbol: string,
  date: string,
  rows: HistoricalChainRow[],
): UnderlyingMarketState {
  const ts = Date.parse(`${date}T10:00:00Z`);
  const chains: Record<string, ExpiryChainData> = {};
  for (const expiry of [...new Set(rows.map((r) => r.expiry))].sort()) {
    const expRows = rows.filter((r) => r.expiry === expiry);
    const spot = expRows[0].spot;
    const forward = expRows.find((r) => r.forward !== null && r.forward > 0)?.forward ?? spot;
    const calls: Record<number, OptionContract> = {};
    const puts: Record<number, OptionContract> = {};
    for (const r of expRows) {
      const contract: OptionContract = {
        underlying: symbol,
        expiry,
        strike: r.strike,
        optionType: r.optionType,
        lotSize: r.lotSize,
        ltp: r.ltp,
        bid: r.bid,
        ask: r.ask,
        quoteUpdatedAt: ts,
        oi: r.oi,
        oiChange: 0,
        volume: r.volume,
        iv: r.ivPct !== null && r.ivPct > 0 ? r.ivPct / 100 : null,
        greeks: null,
        isLiquid: r.oi > 0 || r.volume > 0,
        liquidityWarnings: r.bid === null || r.ask === null ? ['Bid/ask unavailable in import'] : [],
        source: 'API',
        updatedAt: ts,
      };
      if (r.optionType === 'CE') calls[r.strike] = contract;
      else puts[r.strike] = contract;
    }
    const strikes = [...new Set(expRows.map((r) => r.strike))].sort((a, b) => a - b);
    const atmStrike = strikes.reduce(
      (best, k) => (Math.abs(k - spot) < Math.abs(best - spot) ? k : best),
      strikes[0] ?? spot,
    );
    const atmIvRow = expRows.find((r) => r.strike === atmStrike && r.ivPct !== null && r.ivPct > 0);
    chains[expiry] = {
      expiry,
      atmStrike,
      atmIv: atmIvRow?.ivPct && atmIvRow.ivPct > 0 ? atmIvRow.ivPct / 100 : null,
      futurePrice: forward,
      calls,
      puts,
      source: 'API',
      updatedAt: ts,
    };
  }
  const expiries = Object.keys(chains).sort();
  const spot = rows[0].spot;
  return {
    underlying: symbol,
    isIndex: ['NIFTY', 'BANKNIFTY', 'FINNIFTY', 'MIDCPNIFTY', 'SENSEX', 'BANKEX'].includes(symbol),
    spotPrice: { value: spot, source: 'API', updatedAt: ts },
    spotChangePct: null,
    lotSize: rows[0].lotSize,
    selectedExpiry: expiries[0] ?? null,
    availableExpiries: expiries,
    chains,
    metrics: {},
    oiProfile: [],
    sources: [],
    tickCount: 1,
    lastUpdatedAt: ts,
  };
}

export function backtestHistoricalChains(args: {
  rows: HistoricalChainRow[];
  pricing: PricingConfig;
  charges: ChargesConfig;
  margin: MarginConfig;
  filters?: Partial<GeneratorFilters>;
  slippagePctOfPremium?: number;
}): HistoricalBacktestResult {
  const slippagePct = args.slippagePctOfPremium ?? 1.5;
  const filters: GeneratorFilters = {
    ...DEFAULT_GENERATOR_FILTERS,
    ...args.filters,
    maxResults: 1,
    candidateBudget: args.filters?.candidateBudget ?? 300,
  };
  // Settlement spot per symbol+date from the file itself.
  const spotBySymbolDate = new Map<string, number>();
  for (const r of args.rows) spotBySymbolDate.set(`${r.symbol}|${r.date}`, r.spot);

  const groups = new Map<string, HistoricalChainRow[]>();
  for (const r of args.rows) {
    const key = `${r.date}|${r.symbol}`;
    groups.set(key, [...(groups.get(key) ?? []), r]);
  }

  const rawTrades: Array<Omit<HistoricalTrade, 'segment'>> = [];
  const skipped: HistoricalBacktestResult['skipped'] = [];
  for (const [key, rows] of [...groups.entries()].sort()) {
    const [date, symbol] = key.split('|');
    const market = marketFromRows(symbol, date, rows);
    const expiry = market.selectedExpiry;
    if (!expiry || expiry <= date) {
      skipped.push({ date, symbol, reason: 'no future expiry chain on this date' });
      continue;
    }
    const settlementSpot = spotBySymbolDate.get(`${symbol}|${expiry}`);
    if (settlementSpot === undefined) {
      skipped.push({ date, symbol, reason: `no settlement spot row on expiry ${expiry}` });
      continue;
    }
    const gen = generateRankedStrategies({
      market,
      filters: { ...filters, primaryExpiry: expiry, maxResults: Number.MAX_SAFE_INTEGER },
      pricing: args.pricing,
      charges: args.charges,
      margin: args.margin,
      nowMs: Date.parse(`${date}T10:00:00Z`),
    });
    const top = gen.strategies.find((s) => !s.analytics.isMultiExpiry);
    if (!top) {
      skipped.push({
        date,
        symbol,
        reason: gen.strategies.length > 0
          ? 'only multi-expiry candidates available; intrinsic settlement not applicable'
          : (gen.notes[0] ?? 'no candidate evaluated'),
      });
      continue;
    }
    let gross = 0;
    let premiumTurnover = 0;
    const exitPrices: number[] = [];
    for (const leg of top.legs) {
      const intrinsic =
        leg.optionType === 'CE'
          ? Math.max(0, settlementSpot - leg.strike)
          : Math.max(0, leg.strike - settlementSpot);
      exitPrices.push(intrinsic);
      const qty = (leg.action === 'BUY' ? 1 : -1) * leg.lots * leg.lotSize;
      gross += (intrinsic - leg.entryPrice) * qty;
      premiumTurnover += leg.entryPrice * leg.lots * leg.lotSize;
    }
    const charges = calculateStrategyCharges(top.legs, args.charges, exitPrices, settlementSpot).total;
    const slippage = (premiumTurnover * slippagePct) / 100;
    const realisedPnl = Math.round(gross - charges - slippage);
    rawTrades.push({
      date,
      symbol,
      expiry,
      family: top.family,
      name: top.name,
      predictedPopPct: Math.round(top.analytics.popPct * 10) / 10,
      expectedValue: Math.round(top.analytics.expectedValue),
      realisedPnl,
      win: realisedPnl > 0,
      regime: rows.find((r) => r.regime)?.regime ?? top.regimeLabel ?? 'unclear',
    });
  }

  const splitAt = Math.floor(rawTrades.length / 2);
  const trades: HistoricalTrade[] = rawTrades.map((t, i) => ({
    ...t,
    segment: i < splitAt ? 'calibration' : 'out-of-sample',
  }));

  const summarise = (list: HistoricalTrade[]) => ({
    trades: list.length,
    totalPnl: list.reduce((s, t) => s + t.realisedPnl, 0),
    winPct: list.length
      ? Math.round((list.filter((t) => t.win).length / list.length) * 1000) / 10
      : null,
  });
  const groupSummary = (keyOf: (t: HistoricalTrade) => string) => {
    const map = new Map<string, HistoricalTrade[]>();
    for (const t of trades) map.set(keyOf(t), [...(map.get(keyOf(t)) ?? []), t]);
    return [...map.entries()].map(([k, list]) => ({ key: k, ...summarise(list) }));
  };

  const wins = trades.filter((t) => t.win).length;
  const winPct = trades.length ? (wins / trades.length) * 100 : null;
  const avgPop = trades.length
    ? trades.reduce((s, t) => s + t.predictedPopPct, 0) / trades.length
    : null;

  return {
    trades,
    skipped,
    summary: {
      trades: trades.length,
      winPct: winPct === null ? null : Math.round(winPct * 10) / 10,
      totalPnl: trades.reduce((s, t) => s + t.realisedPnl, 0),
      expectancyPerTrade: trades.length
        ? Math.round(trades.reduce((s, t) => s + t.realisedPnl, 0) / trades.length)
        : null,
      brierScore: trades.length
        ? Math.round(
            (trades.reduce((s, t) => s + (t.predictedPopPct / 100 - (t.win ? 1 : 0)) ** 2, 0) /
              trades.length) * 10000,
          ) / 10000
        : null,
      calibrationErrorPts:
        winPct === null || avgPop === null ? null : Math.round((winPct - avgPop) * 10) / 10,
      sufficient: trades.length >= 30,
    },
    bySegment: {
      calibration: summarise(trades.filter((t) => t.segment === 'calibration')),
      'out-of-sample': summarise(trades.filter((t) => t.segment === 'out-of-sample')),
    },
    byFamily: groupSummary((t) => t.family).map((g) => ({
      family: g.key, trades: g.trades, totalPnl: g.totalPnl, winPct: g.winPct,
    })),
    bySymbol: groupSummary((t) => t.symbol).map((g) => ({
      symbol: g.key, trades: g.trades, totalPnl: g.totalPnl, winPct: g.winPct,
    })),
    byRegime: groupSummary((t) => t.regime).map((g) => ({
      regime: g.key, trades: g.trades, totalPnl: g.totalPnl, winPct: g.winPct,
    })),
    popBuckets: [[0,50],[50,60],[60,70],[70,80],[80,90],[90,101]].map(([lo,hi]) => {
      const list = trades.filter((t) => t.predictedPopPct >= lo && t.predictedPopPct < hi);
      const avg = list.length ? list.reduce((sum,t)=>sum+t.predictedPopPct,0)/list.length : null;
      const win = list.length ? (list.filter((t)=>t.win).length/list.length)*100 : null;
      return {
        label: `${lo}-${Math.min(hi,100)}% POP`, trades: list.length,
        avgPredictedPopPct: avg === null ? null : Math.round(avg*10)/10,
        realisedWinPct: win === null ? null : Math.round(win*10)/10,
        calibrationErrorPts: avg === null || win === null ? null : Math.round((win-avg)*10)/10,
      };
    }),
    limitations: [
      'Walk-forward on imported chains only: each date uses only that date\'s chain; settlement is intrinsic at the expiry-date spot in the file.',
      'Entry at bid/ask when imported, otherwise LTP; charges plus slippage deducted, but real fills/liquidity may differ.',
      trades.length >= 30
        ? '>=30 trades: calibration segment and out-of-sample segment reported separately.'
        : `Insufficient trades (${trades.length}/30): results are descriptive, not evidence of edge.`,
      'Survivorship/lookahead: results are only as honest as the imported file.',
    ],
  };
}

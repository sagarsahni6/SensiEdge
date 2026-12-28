import type { ActionSide, OptionContract } from '../types/market';
import type { StrategyLeg } from '../types/strategy';

/**
 * Executable bid/ask pricing (Bundle A #1).
 *
 * Sensibull payloads handled today do not reliably carry bid/ask, so
 * extraction is opportunistic across plausible field names and depth
 * shapes. When no valid two-sided quote exists we return nulls and the
 * leg is honestly labelled LTP-priced — never fabricate a spread.
 */

export interface BidAsk {
  bid: number | null;
  ask: number | null;
  bidQty: number | null;
  askQty: number | null;
}

function num(v: unknown): number | null {
  const n = typeof v === 'number' ? v : typeof v === 'string' ? Number(v) : NaN;
  return Number.isFinite(n) && n > 0 ? n : null;
}

function depthPrice(depth: unknown, side: 'buy' | 'sell'): { price: number | null; qty: number | null } {
  if (!depth || typeof depth !== 'object') return { price: null, qty: null };
  const arr = (depth as Record<string, unknown>)[side];
  if (!Array.isArray(arr) || arr.length === 0) return { price: null, qty: null };
  const top = arr[0] as Record<string, unknown> | null;
  if (!top || typeof top !== 'object') return { price: null, qty: null };
  return { price: num(top.price), qty: num(top.quantity ?? top.qty) };
}

/** Extract bid/ask from a raw Sensibull/Kite-style option entry, if present. */
export function extractBidAsk(raw: unknown): BidAsk {
  const empty: BidAsk = { bid: null, ask: null, bidQty: null, askQty: null };
  if (!raw || typeof raw !== 'object') return empty;
  const r = raw as Record<string, unknown>;
  const depthBuy = depthPrice(r.depth ?? r.market_depth, 'buy');
  const depthSell = depthPrice(r.depth ?? r.market_depth, 'sell');
  const bid =
    num(r.bid) ?? num(r.bid_price) ?? num(r.best_bid) ?? num(r.buy_price) ?? depthBuy.price;
  const ask =
    num(r.ask) ?? num(r.ask_price) ?? num(r.best_ask) ?? num(r.sell_price) ?? depthSell.price;
  const bidQty = num(r.bid_qty) ?? num(r.bid_quantity) ?? num(r.buy_quantity) ?? depthBuy.qty;
  const askQty = num(r.ask_qty) ?? num(r.ask_quantity) ?? num(r.sell_quantity) ?? depthSell.qty;
  // A crossed or one-sided quote is not an executable two-sided market.
  if (bid === null || ask === null || ask < bid) return empty;
  return { bid, ask, bidQty, askQty };
}

export function hasExecutableQuote(c: Pick<OptionContract, 'bid' | 'ask'>): boolean {
  return c.bid != null && c.ask != null && c.bid > 0 && c.ask >= c.bid;
}

export function midPrice(c: Pick<OptionContract, 'bid' | 'ask' | 'ltp'>): number {
  return hasExecutableQuote(c) ? ((c.bid as number) + (c.ask as number)) / 2 : c.ltp;
}

/** Spread as % of mid; null when no two-sided quote. */
export function spreadPct(c: Pick<OptionContract, 'bid' | 'ask' | 'ltp'>): number | null {
  if (!hasExecutableQuote(c)) return null;
  const mid = midPrice(c);
  return mid > 0 ? (((c.ask as number) - (c.bid as number)) / mid) * 100 : null;
}

export interface ExecutableEntry {
  price: number;
  source: 'EXECUTABLE' | 'LTP';
  mid: number;
  spreadPct: number | null;
  /** Slippage vs mid per unit (>= 0 when executable). */
  slippagePerUnit: number;
}

/** BUY pays the ask, SELL receives the bid; LTP fallback is labelled. */
export function executableEntryPrice(
  c: Pick<OptionContract, 'bid' | 'ask' | 'ltp'>,
  action: ActionSide,
): ExecutableEntry {
  const mid = midPrice(c);
  if (hasExecutableQuote(c)) {
    const price = action === 'BUY' ? (c.ask as number) : (c.bid as number);
    return {
      price,
      source: 'EXECUTABLE',
      mid,
      spreadPct: spreadPct(c),
      slippagePerUnit: Math.abs(price - mid),
    };
  }
  return { price: c.ltp, source: 'LTP', mid, spreadPct: null, slippagePerUnit: 0 };
}

function roundToTick(price: number, tick: number): number {
  const t = tick > 0 ? tick : 0.05;
  return Math.round(Math.round(price / t) * t * 100) / 100;
}

/**
 * Suggested limit price: start at mid walked one tick toward the
 * executable side, never worse than ask (BUY) / bid (SELL).
 */
export function suggestedLimitPrice(
  c: Pick<OptionContract, 'bid' | 'ask' | 'ltp' | 'tickSize'>,
  action: ActionSide,
): number {
  const tick = c.tickSize && c.tickSize > 0 ? c.tickSize : 0.05;
  if (!hasExecutableQuote(c)) return roundToTick(c.ltp, tick);
  const mid = midPrice(c);
  if (action === 'BUY') return roundToTick(Math.min(c.ask as number, mid + tick), tick);
  return roundToTick(Math.max(c.bid as number, mid - tick), tick);
}

export interface QuoteExecutionQuality {
  grade: 'A' | 'B' | 'C' | 'D' | 'F' | 'N/A';
  /** % of legs with a real two-sided quote. */
  executableCoveragePct: number;
  avgSpreadPct: number | null;
  /** Total slippage vs mid across legs (INR), executable legs only. */
  slippageInr: number;
  label: string;
}

export function quoteExecutionQuality(legs: StrategyLeg[]): QuoteExecutionQuality {
  if (legs.length === 0) {
    return { grade: 'N/A', executableCoveragePct: 0, avgSpreadPct: null, slippageInr: 0, label: 'No legs' };
  }
  const execLegs = legs.filter((l) => l.priceSource === 'EXECUTABLE' && l.spreadPct != null);
  const coverage = (execLegs.length / legs.length) * 100;
  const avgSpread =
    execLegs.length > 0
      ? execLegs.reduce((s, l) => s + (l.spreadPct as number), 0) / execLegs.length
      : null;
  const slippageInr = legs.reduce((s, l) => {
    if (l.priceSource !== 'EXECUTABLE' || l.midPrice == null) return s;
    return s + Math.abs(l.entryPrice - l.midPrice) * l.lots * l.lotSize;
  }, 0);
  let grade: QuoteExecutionQuality['grade'] = 'N/A';
  if (avgSpread !== null) {
    if (coverage < 100) grade = avgSpread <= 3 ? 'C' : 'D';
    else if (avgSpread <= 1.5) grade = 'A';
    else if (avgSpread <= 3.5) grade = 'B';
    else if (avgSpread <= 7) grade = 'C';
    else if (avgSpread <= 14) grade = 'D';
    else grade = 'F';
  }
  const label =
    avgSpread === null
      ? 'LTP-priced (no bid/ask captured — verify spreads before ordering)'
      : `Grade ${grade} • avg spread ${avgSpread.toFixed(1)}% • slippage vs mid ₹${Math.round(slippageInr).toLocaleString('en-IN')}${coverage < 100 ? ` • only ${Math.round(coverage)}% legs executable` : ''}`;
  return {
    grade,
    executableCoveragePct: Math.round(coverage),
    avgSpreadPct: avgSpread === null ? null : Math.round(avgSpread * 10) / 10,
    slippageInr: Math.round(slippageInr),
    label,
  };
}

/** @deprecated Use quoteExecutionQuality. */
export type BasketExecutionQuality = QuoteExecutionQuality;

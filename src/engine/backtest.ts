import type { ChargesConfig, StrategyLeg } from '../types/strategy';
import { calculateStrategyCharges } from './charges';
import { isValidCalendarExpiry } from './security-validation';

/** Parse one RFC 4180 CSV line (handles quoted commas and escaped quotes). */
export function parseCsvLine(line: string): string[] {
  const out: string[] = [];
  let cur = '';
  let inQuotes = false;
  for (let i = 0; i < line.length; i++) {
    const ch = line[i];
    if (inQuotes) {
      if (ch === '"') {
        if (line[i + 1] === '"') {
          cur += '"';
          i++;
        } else {
          inQuotes = false;
        }
      } else {
        cur += ch;
      }
    } else if (ch === '"') {
      inQuotes = true;
    } else if (ch === ',') {
      out.push(cur.trim());
      cur = '';
    } else {
      cur += ch;
    }
  }
  out.push(cur.trim());
  return out;
}

/**
 * Historical CSV import + backtest (Tier 3 #15).
 * CSV format (strict): date,symbol,spot,atm_iv_pct,straddle
 * One row per session. Backtest = defined-risk premium structures
 * approximated from straddle/IV with charges + slippage.
 * Limitations are part of the output: no intraday path, no real fills,
 * survivorship/lookahead risk if the CSV itself is cherry-picked.
 */

export interface HistoryRow {
  date: string;
  symbol: string;
  spot: number;
  atmIvPct: number;
  straddle: number;
}

export function parseHistoryCsv(text: string): { rows: HistoryRow[]; errors: string[] } {
  const errors: string[] = [];
  const rows: HistoryRow[] = [];
  const lines = text.split(/\r?\n/).map((l) => l.trim()).filter(Boolean);
  if (lines.length < 2) return { rows, errors: ['CSV needs a header plus at least one data row.'] };
  const header = parseCsvLine(lines[0]).map((h) => h.toLowerCase());
  const required = ['date', 'symbol', 'spot', 'atm_iv_pct', 'straddle'];
  for (const col of required) {
    if (!header.includes(col)) errors.push(`Missing column: ${col}`);
  }
  if (errors.length) return { rows, errors };
  const idx = Object.fromEntries(required.map((c) => [c, header.indexOf(c)]));
  const seen = new Set<string>();
  lines.slice(1).forEach((line, i) => {
    const parts = parseCsvLine(line);
    const rowNo = i + 2;
    if (parts.length !== header.length) {
      errors.push(`Row ${rowNo}: expected ${header.length} fields, got ${parts.length}.`);
      return;
    }
    const date = parts[idx.date];
    const symbol = parts[idx.symbol].toUpperCase();
    const spot = Number(parts[idx.spot]);
    const atmIvPct = Number(parts[idx.atm_iv_pct]);
    const straddle = Number(parts[idx.straddle]);
    if (!isValidCalendarExpiry(date)) {
      errors.push(`Row ${rowNo}: bad date "${date}" (want YYYY-MM-DD).`);
      return;
    }
    if (!/^[A-Z0-9&-]{1,20}$/.test(symbol)) {
      errors.push(`Row ${rowNo}: bad symbol "${symbol}".`);
      return;
    }
    if (!(spot > 0) || !(atmIvPct > 0 && atmIvPct < 300) || !(straddle > 0)) {
      errors.push(`Row ${rowNo}: spot/atm_iv_pct/straddle must be positive numbers.`);
      return;
    }
    const key = `${date}|${symbol}`;
    if (seen.has(key)) {
      errors.push(`Row ${rowNo}: duplicate ${key}.`);
      return;
    }
    seen.add(key);
    rows.push({ date, symbol, spot, atmIvPct, straddle });
  });
  rows.sort((a, b) => a.date.localeCompare(b.date));
  return { rows, errors };
}

export type BacktestFamily = 'iron_condor' | 'short_strangle_wings' | 'long_straddle';

export interface BacktestResult {
  /** This is a spot/ATM-IV approximation, not a genuine options backtest. */
  kind: 'SPOT_ATM_IV_APPROXIMATION_NOT_GENUINE_OPTIONS_BACKTEST';
  sufficient: boolean;
  family: BacktestFamily;
  trades: number;
  wins: number;
  winPct: number;
  totalPnl: number;
  expectancyPerTrade: number;
  maxDrawdown: number;
  walkForward: Array<{ period: string; trades: number; pnl: number }>;
  limitations: string[];
}

/**
 * Session-to-session approximation: enter at row t straddle, settle at
 * row t+1 spot move. Condor/strangle credit = 55% of straddle with wing
 * width = 1.2× straddle (defined risk); long straddle pays full straddle.
 * Charges + slippage (default 1.5% of premium) deducted every trade.
 */
export function backtestHistory(
  rows: HistoryRow[],
  family: BacktestFamily,
  lotSize: number,
  chargesCfg: ChargesConfig,
  slippagePctOfPremium = 1.5,
): BacktestResult {
  const bySymbol = new Map<string, HistoryRow[]>();
  for (const r of rows) {
    const arr = bySymbol.get(r.symbol) ?? [];
    arr.push(r);
    bySymbol.set(r.symbol, arr);
  }
  const pnls: Array<{ date: string; pnl: number }> = [];
  for (const series of bySymbol.values()) {
    for (let i = 0; i + 1 < series.length; i++) {
      const entry = series[i];
      const exit = series[i + 1];
      const move = Math.abs(exit.spot - entry.spot);
      const premium = entry.straddle;
      let grossPerUnit: number;
      if (family === 'long_straddle') {
        grossPerUnit = move - premium;
      } else {
        const credit = premium * 0.55;
        const wingWidth = premium * 1.2;
        const intrinsic = Math.max(0, move - premium * 0.5);
        grossPerUnit = credit - Math.min(intrinsic, wingWidth);
      }
      const legs: StrategyLeg[] =
        family === 'long_straddle'
          ? [0, 1].map((n) => ({
              id: `bt-${n}`, underlying: entry.symbol, expiry: exit.date,
              strike: entry.spot, optionType: n === 0 ? 'CE' : 'PE',
              action: 'BUY', lots: 1, lotSize,
              entryPrice: premium / 2, currentLtp: premium / 2, iv: entry.atmIvPct / 100,
              forwardPrice: entry.spot,
            }))
          : [
              { strike: entry.spot + premium * 0.25, optionType: 'CE' as const, action: 'SELL' as const },
              { strike: entry.spot + premium * 1.45, optionType: 'CE' as const, action: 'BUY' as const },
              { strike: entry.spot - premium * 0.25, optionType: 'PE' as const, action: 'SELL' as const },
              { strike: entry.spot - premium * 1.45, optionType: 'PE' as const, action: 'BUY' as const },
            ].map((spec, n) => ({
              id: `bt-${n}`, underlying: entry.symbol, expiry: exit.date,
              strike: spec.strike, optionType: spec.optionType,
              action: spec.action, lots: 1, lotSize,
              entryPrice: premium / 4, currentLtp: premium / 4, iv: entry.atmIvPct / 100,
              forwardPrice: entry.spot,
            }));
      const charges = calculateStrategyCharges(legs, chargesCfg).total;
      const slippage = (premium * lotSize * slippagePctOfPremium) / 100;
      pnls.push({ date: exit.date, pnl: Math.round(grossPerUnit * lotSize - charges - slippage) });
    }
  }
  pnls.sort((a, b) => a.date.localeCompare(b.date));
  const wins = pnls.filter((p) => p.pnl > 0).length;
  const totalPnl = pnls.reduce((a, p) => a + p.pnl, 0);
  let peak = 0, equity = 0, maxDrawdown = 0;
  for (const p of pnls) {
    equity += p.pnl;
    peak = Math.max(peak, equity);
    maxDrawdown = Math.max(maxDrawdown, peak - equity);
  }
  const periods = new Map<string, { trades: number; pnl: number }>();
  for (const p of pnls) {
    const period = p.date.slice(0, 7);
    const cur = periods.get(period) ?? { trades: 0, pnl: 0 };
    cur.trades += 1;
    cur.pnl += p.pnl;
    periods.set(period, cur);
  }
  return {
    kind: 'SPOT_ATM_IV_APPROXIMATION_NOT_GENUINE_OPTIONS_BACKTEST',
    sufficient: pnls.length >= 30,
    family,
    trades: pnls.length,
    wins,
    winPct: pnls.length ? Math.round((wins / pnls.length) * 1000) / 10 : 0,
    totalPnl,
    expectancyPerTrade: pnls.length ? Math.round(totalPnl / pnls.length) : 0,
    maxDrawdown,
    walkForward: [...periods.entries()].map(([period, v]) => ({ period, ...v })),
    limitations: [
      'SPOT/ATM-IV APPROXIMATION — not a genuine options backtest: no historical chain, no intraday path, no real fills.',
      pnls.length >= 30
        ? '>=30 sessions.'
        : `Insufficient sessions (${pnls.length}/30): descriptive only, not evidence of edge.`, 
      'Credit/wing assumptions (55% of straddle, 1.2× wing) are heuristics, not observed chain prices.',
      'Charges + slippage deducted, but gap-through-wing and liquidity risk are understated.',
      'Survivorship/lookahead: results are only as honest as the CSV you imported.',
      'Past backtest expectancy does not guarantee future profit.',
    ],
  };
}

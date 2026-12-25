import type { BuilderCapturedLeg, UnderlyingMarketState } from '../types/market';
import type { StrategyAnalytics, StrategyLeg } from '../types/strategy';
import { executableEntryPrice } from './executable-pricing';

/**
 * Live exit manager (Bundle B #5). Positions capture from Sensibull DOM
 * is partial: legs/expiry/strike/action/lots are real, entryPrice is
 * often 0 (not captured). MTM is then honestly unavailable, never invented.
 */

export function positionLegsFromCaptured(
  captured: BuilderCapturedLeg[],
  market: UnderlyingMarketState,
): StrategyLeg[] {
  const legs: StrategyLeg[] = [];
  captured.forEach((c, idx) => {
    if (c.instrumentType === 'FUT') return;
    const chain = market.chains[c.expiry];
    const contract = chain
      ? c.instrumentType === 'CE'
        ? chain.calls[c.strike]
        : chain.puts[c.strike]
      : undefined;
    legs.push({
      id: `pos-${c.expiry}-${c.strike}-${c.instrumentType}-${idx}`,
      underlying: c.underlying || market.underlying,
      expiry: c.expiry,
      strike: c.strike,
      optionType: c.instrumentType,
      action: c.action,
      lots: c.lots,
      lotSize: contract?.lotSize ?? c.lotSize,
      entryPrice: c.entryPrice,
      currentLtp: contract?.ltp ?? 0,
      iv: contract?.iv ?? 0.14,
      forwardPrice: chain?.futurePrice ?? market.spotPrice?.value ?? 0,
      tradingsymbol: c.tradingsymbol ?? contract?.tradingsymbol,
      bid: contract?.bid ?? null,
      ask: contract?.ask ?? null,
      priceSource: contract && contract.bid != null && contract.ask != null ? 'EXECUTABLE' : 'LTP',
      warnings: c.entryPrice > 0 ? [] : ['Entry price not captured — MTM unavailable'],
    });
  });
  return legs;
}

export interface PositionMtm {
  /** Null when any entry price is unknown (not captured). */
  mtmInr: number | null;
  currentValueInr: number;
  entryKnown: boolean;
  netPremium: number | null;
}

export function positionMtm(legs: StrategyLeg[]): PositionMtm {
  const entryKnown = legs.length > 0 && legs.every((l) => l.entryPrice > 0);
  let currentValue = 0;
  let mtm = 0;
  let netPremium = 0;
  for (const l of legs) {
    const sq = (l.action === 'BUY' ? 1 : -1) * l.lots * l.lotSize;
    const exitExec = executableEntryPrice(
      { bid: l.bid ?? null, ask: l.ask ?? null, ltp: l.currentLtp },
      l.action === 'BUY' ? 'SELL' : 'BUY',
    );
    currentValue += sq * exitExec.price;
    mtm += sq * (exitExec.price - l.entryPrice);
    netPremium += -sq * l.entryPrice;
  }
  return {
    mtmInr: entryKnown ? Math.round(mtm) : null,
    currentValueInr: Math.round(currentValue),
    entryKnown,
    netPremium: entryKnown ? Math.round(netPremium) : null,
  };
}

export interface ExitAlert {
  level: 'TP' | 'SL' | 'DELTA' | 'STRIKE' | 'TIME' | 'INFO';
  message: string;
}

export interface ExitRuleConfig {
  creditTpPct: number; // % of credit
  creditSlMultiple: number; // x credit loss
  debitTpPct: number;
  debitSlPct: number;
  deltaLimit: number; // |net delta| in qty units
}

export const DEFAULT_EXIT_RULES: ExitRuleConfig = {
  creditTpPct: 50,
  creditSlMultiple: 1,
  debitTpPct: 80,
  debitSlPct: 45,
  deltaLimit: 35,
};

export function evaluateExitRules(args: {
  legs: StrategyLeg[];
  analytics: StrategyAnalytics;
  spot: number;
  nowMs: number;
  rules?: ExitRuleConfig;
}): ExitAlert[] {
  const rules = args.rules ?? DEFAULT_EXIT_RULES;
  const alerts: ExitAlert[] = [];
  const mtm = positionMtm(args.legs);
  const a = args.analytics;

  if (mtm.mtmInr !== null && mtm.netPremium !== null && mtm.netPremium !== 0) {
    if (mtm.netPremium > 0) {
      const tp = (mtm.netPremium * rules.creditTpPct) / 100;
      const sl = -mtm.netPremium * rules.creditSlMultiple;
      if (mtm.mtmInr >= tp) alerts.push({ level: 'TP', message: `Take profit: MTM ₹${mtm.mtmInr.toLocaleString('en-IN')} ≥ ${rules.creditTpPct}% of credit ₹${mtm.netPremium.toLocaleString('en-IN')}.` });
      if (mtm.mtmInr <= sl) alerts.push({ level: 'SL', message: `Stop loss: MTM ₹${mtm.mtmInr.toLocaleString('en-IN')} ≤ −${rules.creditSlMultiple}× credit. Exit/adjust, do not hope.` });
    } else {
      const debit = Math.abs(mtm.netPremium);
      if (mtm.mtmInr >= (debit * rules.debitTpPct) / 100)
        alerts.push({ level: 'TP', message: `Take profit: MTM ₹${mtm.mtmInr.toLocaleString('en-IN')} ≥ ${rules.debitTpPct}% of debit.` });
      if (mtm.mtmInr <= -(debit * rules.debitSlPct) / 100)
        alerts.push({ level: 'SL', message: `Stop loss: MTM ₹${mtm.mtmInr.toLocaleString('en-IN')} ≤ −${rules.debitSlPct}% of debit.` });
    }
  } else if (args.legs.length > 0) {
    alerts.push({ level: 'INFO', message: 'Entry prices not captured from Positions tab — TP/SL MTM unavailable. Enter entry prices in Builder for live exit rules.' });
  }

  if (Math.abs(a.netGreeks.delta) > rules.deltaLimit) {
    alerts.push({ level: 'DELTA', message: `Net delta ${a.netGreeks.delta.toFixed(1)} exceeds ±${rules.deltaLimit} — directional risk too high for a neutral book.` });
  }
  for (const l of args.legs) {
    if (l.action !== 'SELL') continue;
    const touched = l.optionType === 'CE' ? args.spot >= l.strike : args.spot <= l.strike;
    if (touched) alerts.push({ level: 'STRIKE', message: `Short ${l.strike}${l.optionType} touched by spot ${Math.round(args.spot)} — exit/adjust rule triggered.` });
  }
  const ist = new Date(args.nowMs + 5.5 * 3600_000);
  const istMinutes = ist.getUTCHours() * 60 + ist.getUTCMinutes();
  if (a.daysToEvalExpiry <= 1 && istMinutes >= 15 * 60) {
    alerts.push({ level: 'TIME', message: `Time exit: expiry ${a.evalExpiry} and past 15:00 IST — close or explicitly accept expiry risk.` });
  } else if (a.daysToEvalExpiry <= 0.25) {
    alerts.push({ level: 'TIME', message: `Expiry today (${a.evalExpiry}): gamma/theta extreme — flat-by plan required.` });
  }
  return alerts;
}

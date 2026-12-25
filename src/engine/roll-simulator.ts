import type { UnderlyingMarketState } from '../types/market';
import type { ChargesConfig, MarginConfig, PricingConfig, StrategyAnalytics, StrategyLeg } from '../types/strategy';
import { analyzeStrategy } from './payoff';
import { calculateStrategyCharges } from './charges';
import { executableEntryPrice } from './executable-pricing';
import { positionMtm } from './exit-manager';

export interface RollComparison {
  actionLabel: string;
  originalLegs: StrategyLeg[];
  adjustedLegs: StrategyLeg[];
  original: StrategyAnalytics;
  adjusted: StrategyAnalytics;
  rollCashflow: number; // +credit, -debit to execute adjustment
  deltaShift: number;
  thetaShift: number;
  vegaShift: number;
  marginShift: number;
  popShift: number;
  /** Charges to close original + open adjusted (both legs of the roll). */
  rollCharges: number;
  /** P&L if closed now at executable prices, after close charges. Null if entry unknown. */
  closePnl: number | null;
  /** EV of holding original to expiry (analytics EV). */
  holdEv: number;
  /** EV of adjusted structure plus roll cashflow minus roll charges. */
  rollEv: number;
  verdict: 'ROLL' | 'CLOSE' | 'HOLD';
}

export function simulateRoll(
  originalLegs: StrategyLeg[],
  adjustedLegs: StrategyLeg[],
  actionLabel: string,
  market: UnderlyingMarketState,
  pricing: PricingConfig,
  charges: ChargesConfig,
  margin: MarginConfig,
): RollComparison {
  const primaryExp = market.selectedExpiry ?? Object.keys(market.chains).sort()[0];
  const chain = primaryExp ? market.chains[primaryExp] : undefined;
  const spotRef = market.spotPrice?.value ?? chain?.futurePrice ?? 1;
  const fwdRef = chain?.futurePrice || spotRef;

  const original = analyzeStrategy(originalLegs, spotRef, fwdRef, market.isIndex, pricing, charges, margin);
  const adjusted = analyzeStrategy(adjustedLegs, spotRef, fwdRef, market.isIndex, pricing, charges, margin);

  // Mark-to-market roll cashflow: close original at executable exit prices,
  // open adjusted at executable entry prices. (Previously entry-price based,
  // which fabricated cashflow whenever the market had moved.)
  const closeCash = originalLegs.reduce((sum, l) => {
    const sq = (l.action === 'BUY' ? 1 : -1) * l.lots * l.lotSize;
    const exit = executableEntryPrice(
      { bid: l.bid ?? null, ask: l.ask ?? null, ltp: l.currentLtp },
      l.action === 'BUY' ? 'SELL' : 'BUY',
    );
    return sum + sq * exit.price;
  }, 0);
  const openCash = adjustedLegs.reduce((sum, l) => {
    const sq = (l.action === 'BUY' ? 1 : -1) * l.lots * l.lotSize;
    const entry = executableEntryPrice(
      { bid: l.bid ?? null, ask: l.ask ?? null, ltp: l.currentLtp },
      l.action,
    );
    return sum - sq * entry.price;
  }, 0);
  const rollCharges =
    calculateStrategyCharges(originalLegs, charges).total +
    calculateStrategyCharges(adjustedLegs, charges).total;
  const mtm = positionMtm(originalLegs);
  const closeCharges = calculateStrategyCharges(originalLegs, charges).total;
  const closePnl = mtm.mtmInr !== null ? mtm.mtmInr - closeCharges : null;
  const rollCashflow = Math.round(closeCash + openCash);
  const holdEv = Math.round(original.expectedValue);
  const rollEv = Math.round(adjusted.expectedValue + rollCashflow - rollCharges);
  const best = Math.max(holdEv, rollEv, closePnl ?? -Infinity);
  const verdict = best === rollEv ? 'ROLL' : best === closePnl ? 'CLOSE' : 'HOLD';

  return {
    actionLabel,
    originalLegs,
    adjustedLegs,
    original,
    adjusted,
    rollCashflow,
    rollCharges: Math.round(rollCharges),
    closePnl,
    holdEv,
    rollEv,
    verdict,
    deltaShift: adjusted.netGreeks.delta - original.netGreeks.delta,
    thetaShift: adjusted.netGreeks.theta - original.netGreeks.theta,
    vegaShift: adjusted.netGreeks.vega - original.netGreeks.vega,
    marginShift: adjusted.margin.estimated - original.margin.estimated,
    popShift: adjusted.popPct - original.popPct,
  };
}

export function rollLegStrike(
  legs: StrategyLeg[],
  legId: string,
  stepDelta: number,
  market: UnderlyingMarketState,
): { nextLegs: StrategyLeg[]; label: string } | null {
  const target = legs.find((l) => l.id === legId);
  if (!target) return null;
  const chain = market.chains[target.expiry];
  if (!chain) return null;
  const map = target.optionType === 'CE' ? chain.calls : chain.puts;
  const strikes = Object.keys(map).map(Number).sort((a, b) => a - b);
  const idx = strikes.indexOf(target.strike);
  if (idx < 0) return null;
  const nextIdx = idx + stepDelta;
  if (nextIdx < 0 || nextIdx >= strikes.length) return null;
  const nextStrike = strikes[nextIdx];
  const c = map[nextStrike];
  if (!c) return null;

  const nextLegs = legs.map((l) =>
    l.id === legId
      ? {
          ...l,
          id: `${c.expiry}-${c.strike}-${c.optionType}-${l.action}-rolled`,
          strike: c.strike,
          entryPrice: c.ltp,
          currentLtp: c.ltp,
          iv: c.iv ?? l.iv,
          tradingsymbol: c.tradingsymbol,
          oi: c.oi,
          volume: c.volume,
        }
      : l,
  );
  return {
    nextLegs,
    label: `Roll ${target.strike}${target.optionType} → ${nextStrike}${target.optionType}`,
  };
}

export function rollLegNextExpiry(
  legs: StrategyLeg[],
  legId: string,
  market: UnderlyingMarketState,
): { nextLegs: StrategyLeg[]; label: string } | null {
  const target = legs.find((l) => l.id === legId);
  if (!target) return null;
  const expiries = Object.keys(market.chains).sort();
  const nextExp = expiries.find((e) => e > target.expiry);
  if (!nextExp) return null;
  const chain = market.chains[nextExp];
  const c = target.optionType === 'CE' ? chain.calls[target.strike] : chain.puts[target.strike];
  if (!c) return null;

  const nextLegs = legs.map((l) =>
    l.id === legId
      ? {
          ...l,
          id: `${c.expiry}-${c.strike}-${c.optionType}-${l.action}-rollout`,
          expiry: c.expiry,
          expiryLabel: c.expiryLabel,
          entryPrice: c.ltp,
          currentLtp: c.ltp,
          iv: c.iv ?? l.iv,
          forwardPrice: chain.futurePrice || l.forwardPrice,
          tradingsymbol: c.tradingsymbol,
        }
      : l,
  );
  return {
    nextLegs,
    label: `Roll Out ${target.strike}${target.optionType} → ${c.expiryLabel ?? nextExp}`,
  };
}

export function addProtectiveWing(
  legs: StrategyLeg[],
  legId: string,
  offsetStrikes: number,
  market: UnderlyingMarketState,
): { nextLegs: StrategyLeg[]; label: string } | null {
  const target = legs.find((l) => l.id === legId);
  if (!target || target.action !== 'SELL') return null;
  const chain = market.chains[target.expiry];
  if (!chain) return null;
  const map = target.optionType === 'CE' ? chain.calls : chain.puts;
  const strikes = Object.keys(map).map(Number).sort((a, b) => a - b);
  const idx = strikes.indexOf(target.strike);
  if (idx < 0) return null;
  const wingIdx = target.optionType === 'CE' ? idx + offsetStrikes : idx - offsetStrikes;
  if (wingIdx < 0 || wingIdx >= strikes.length) return null;
  const wingStrike = strikes[wingIdx];
  const c = map[wingStrike];
  if (!c) return null;

  const wingLeg: StrategyLeg = {
    id: `${c.expiry}-${c.strike}-${c.optionType}-BUY-wing-${Date.now()}`,
    underlying: c.underlying,
    expiry: c.expiry,
    expiryLabel: c.expiryLabel,
    strike: c.strike,
    optionType: c.optionType,
    action: 'BUY',
    lots: target.lots,
    lotSize: c.lotSize,
    entryPrice: c.ltp,
    currentLtp: c.ltp,
    iv: c.iv ?? target.iv,
    forwardPrice: chain.futurePrice || target.forwardPrice,
    tradingsymbol: c.tradingsymbol,
    oi: c.oi,
    volume: c.volume,
    isLiquid: c.isLiquid,
    warnings: c.liquidityWarnings,
  };
  return {
    nextLegs: [...legs, wingLeg],
    label: `Add Wing: BUY ${wingStrike}${c.optionType}`,
  };
}

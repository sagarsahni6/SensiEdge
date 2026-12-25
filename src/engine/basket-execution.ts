import type { ChargesConfig, StrategyLeg } from '../types/strategy';
import { calculateStrategyCharges } from './charges';
import { suggestedLimitPrice } from './executable-pricing';
import { getFreezeQtyForSymbol, sliceOrderByFreezeQty } from './order-slice';

/**
 * Basket execution quality (Tier 3 #13): leg sequencing (buy wings
 * first so naked risk never exists mid-basket), per-leg limit prices,
 * freeze-slice-aware order count in charges, exact-margin identity+TTL.
 */

export interface BasketStep {
  order: number;
  legId: string;
  label: string;
  action: 'BUY' | 'SELL';
  limitPrice: number | null;
  priceSource: 'EXECUTABLE' | 'LTP';
  slices: number;
  reason: string;
}

export interface BasketPlan {
  steps: BasketStep[];
  totalOrders: number;
  /** Charges with freeze-slice order count (brokerage per sliced order). */
  slicedCharges: number;
  unslicedCharges: number;
  warnings: string[];
}

export function planBasket(
  legs: StrategyLeg[],
  chargesCfg: ChargesConfig,
  freezeMap: Record<string, number>,
): BasketPlan {
  const warnings: string[] = [];
  // Buy legs (wings/protection) first, then sells; within group far OTM first.
  const sorted = [...legs].sort((a, b) => {
    if (a.action !== b.action) return a.action === 'BUY' ? -1 : 1;
    return Math.abs(b.strike - b.forwardPrice) - Math.abs(a.strike - a.forwardPrice);
  });
  let totalOrders = 0;
  const steps: BasketStep[] = sorted.map((l, i) => {
    const freezeQty = getFreezeQtyForSymbol(l.underlying, freezeMap);
    const summary = sliceOrderByFreezeQty(l.underlying, l.lots, l.lotSize, freezeMap);
    totalOrders += summary.slices.length;
    if (freezeQty === null) warnings.push(`${l.underlying}: freeze qty unknown — slice count is an estimate.`);
    if (summary.exceedsFreezeLimit) warnings.push(`${l.underlying}: single lot exceeds freeze limit — unorderable as-is.`);
    const limit = suggestedLimitPrice({ bid: l.bid ?? null, ask: l.ask ?? null, ltp: l.currentLtp }, l.action);
    return {
      order: i + 1,
      legId: l.id,
      label: `${l.action} ${l.lots}× ${l.strike}${l.optionType} ${l.expiry}`,
      action: l.action,
      limitPrice: limit,
      priceSource: l.priceSource ?? 'LTP',
      slices: summary.slices.length,
      reason:
        l.action === 'BUY'
          ? 'Protection first — never naked while basket fills.'
          : 'Short leg after wings are in place.',
    };
  });

  const unsliced = calculateStrategyCharges(legs, chargesCfg).total;
  // Extra sliced orders each incur per-order brokerage (+GST on brokerage).
  const extraOrders = Math.max(0, totalOrders - legs.length) * 2; // entry + exit
  const slicedCharges =
    unsliced + extraOrders * chargesCfg.brokeragePerOrder * (1 + chargesCfg.gstPct);
  if (extraOrders > 0) {
    warnings.push(`Freeze slicing: ${totalOrders} orders per side vs ${legs.length} legs — extra brokerage included.`);
  }
  if (legs.some((l) => (l.priceSource ?? 'LTP') === 'LTP')) {
    warnings.push('Some legs LTP-priced (no bid/ask captured) — limit prices are references, verify live quotes.');
  }
  return {
    steps,
    totalOrders,
    slicedCharges: Math.round(slicedCharges),
    unslicedCharges: Math.round(unsliced),
    warnings: [...new Set(warnings)],
  };
}

export interface ExactMarginRecord {
  strategyKey: string;
  total: number;
  fetchedAt: number;
}

export function strategyKey(legs: StrategyLeg[]): string {
  return legs
    .map((l) => `${l.underlying}|${l.expiry}|${l.strike}${l.optionType}|${l.action}|${l.lots}x${l.lotSize}`)
    .sort()
    .join(';');
}

/** Exact margin is only usable for the identical leg set within TTL. */
export function exactMarginUsable(
  record: ExactMarginRecord | null | undefined,
  legs: StrategyLeg[],
  nowMs: number,
  ttlMs = 30_000,
): { usable: boolean; reason: string } {
  if (!record) return { usable: false, reason: 'No exact margin fetched.' };
  if (record.strategyKey !== strategyKey(legs))
    return { usable: false, reason: 'Exact margin belongs to a different strategy — refetch.' };
  if (nowMs - record.fetchedAt > ttlMs)
    return { usable: false, reason: `Exact margin stale (>${Math.round(ttlMs / 1000)}s) — refetch before Builder.` };
  return { usable: true, reason: 'Exact margin matches this strategy and is fresh.' };
}

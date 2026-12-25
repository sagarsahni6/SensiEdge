import type { StrategyAnalytics, StrategyLeg } from '../types/strategy';
import { DEFAULT_FREEZE_QTY_MAP, sliceOrderByFreezeQty, type FreezeSliceSummary } from './order-slice';

export interface SizingConfig {
  accountCapital: number; // default ₹5,00,000
  maxRiskPctPerTrade: number; // default 1.0% (₹5,000)
  maxMarginUtilPct: number; // default 35% (₹1,75,000)
  kellyFraction: number; // default 0.25 (quarter Kelly)
}

export const DEFAULT_SIZING_CONFIG: SizingConfig = {
  accountCapital: 500_000,
  maxRiskPctPerTrade: 1.0,
  maxMarginUtilPct: 35,
  kellyFraction: 0.25,
};

export interface PositionSizingResult {
  recommendedLots: number;
  riskBudgetInr: number;
  marginBudgetInr: number;
  perLotRiskInr: number;
  perLotMarginInr: number;
  isUndefinedRiskStress: boolean;
  exceedsOneLotRisk: boolean;
  exceedsOneLotMargin: boolean;
  kellyPct: number | null; // null: not computed (binary Kelly on RN POP was fabricated precision)
  riskOfRuinPct: number | null; // null: not computed (no calibrated outcome distribution yet)
  freezeSlices: FreezeSliceSummary[];
  warnings: string[];
}

export function computePositionSizing(
  legs: StrategyLeg[],
  analytics: StrategyAnalytics,
  cfg: SizingConfig = DEFAULT_SIZING_CONFIG,
  freezeMap: Record<string, number> = DEFAULT_FREEZE_QTY_MAP,
): PositionSizingResult {
  const warnings: string[] = [];
  const baseLots = Math.max(1, Math.min(...legs.map((l) => l.lots || 1)));
  const capital = Math.max(10_000, cfg.accountCapital);
  const riskBudgetInr = (capital * Math.max(0.1, cfg.maxRiskPctPerTrade)) / 100;
  const marginBudgetInr = (capital * Math.max(5, Math.min(100, cfg.maxMarginUtilPct))) / 100;

  let perLotRiskInr: number;
  let isUndefinedRiskStress = false;
  if (!analytics.isUnlimitedLoss && analytics.maxLoss !== null && analytics.maxLoss > 0) {
    perLotRiskInr = analytics.maxLoss / baseLots;
  } else {
    // Undefined risk proxy: 2-sigma adverse move stress × base lot notional delta/gamma proxy
    isUndefinedRiskStress = true;
    const lotQty = legs[0]?.lotSize || 1;
    const move2Sd = analytics.expectedMove2Sd || analytics.spotRef * 0.03;
    const stressLoss = Math.max(
      analytics.margin.estimated * 0.28,
      Math.abs(analytics.netGreeks.delta) * move2Sd * 0.5 + move2Sd * lotQty * 0.22,
    );
    perLotRiskInr = Math.max(1000, stressLoss / baseLots);
    warnings.push('Undefined tail risk — sized using 2σ stress loss proxy.');
  }

  const perLotMarginInr = Math.max(1, analytics.margin.estimated / baseLots);
  const exceedsOneLotRisk = perLotRiskInr > riskBudgetInr;
  const exceedsOneLotMargin = perLotMarginInr > marginBudgetInr;
  if (exceedsOneLotRisk) {
    warnings.push(`1 lot risk (₹${Math.round(perLotRiskInr).toLocaleString('en-IN')}) exceeds ${cfg.maxRiskPctPerTrade}% cap (₹${Math.round(riskBudgetInr).toLocaleString('en-IN')}). Narrow wings or reduce lot size.`);
  }
  if (exceedsOneLotMargin) {
    warnings.push(`1 lot margin (₹${Math.round(perLotMarginInr).toLocaleString('en-IN')}) exceeds ${cfg.maxMarginUtilPct}% allocation cap.`);
  }

  // 1-lot lock, but recommend 0 (NO-TRADE) when even 1 lot breaches caps.
  const recommendedLots = exceedsOneLotRisk || exceedsOneLotMargin ? 0 : 1;
  if (recommendedLots === 0) {
    warnings.push('NO-TRADE: 1 lot breaches risk/margin caps — recommended size is 0 lots.');
  }

  const freezeSlices = legs.map((l) => {
    const scaledLots = Math.round((l.lots / baseLots) * recommendedLots);
    return sliceOrderByFreezeQty(l.underlying, scaledLots, l.lotSize, freezeMap);
  });

  return {
    recommendedLots,
    riskBudgetInr: Math.round(riskBudgetInr),
    marginBudgetInr: Math.round(marginBudgetInr),
    perLotRiskInr: Math.round(perLotRiskInr),
    perLotMarginInr: Math.round(perLotMarginInr),
    isUndefinedRiskStress,
    exceedsOneLotRisk,
    exceedsOneLotMargin,
    kellyPct: null,
    riskOfRuinPct: null,
    freezeSlices,
    warnings,
  };
}

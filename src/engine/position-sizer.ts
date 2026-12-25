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
  kellyPct: number; // conservative fractional Kelly allocation %
  riskOfRuinPct: number; // estimated % chance of 50% drawdown under negative-run stress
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

  // Always lock recommended strategy size to 1 lot only (base unit)
  const recommendedLots = 1;

  // Fractional Kelly %: f* = p - (1-p)/b, where b = reward/risk
  const p = Math.max(0.01, Math.min(0.99, analytics.popPct / 100));
  const q = 1 - p;
  const b = analytics.riskReward && analytics.riskReward > 0 ? analytics.riskReward : analytics.isUnlimitedProfit ? 2.0 : 0.5;
  const rawKelly = p - q / Math.max(0.1, b);
  const kellyPct = Math.max(0, Math.min(25, rawKelly * cfg.kellyFraction * 100));

  // Simple Risk-of-Ruin estimate based on edge per trade & fraction risked (50% drawdown barrier)
  const riskFrac = Math.max(0.002, Math.min(0.5, (perLotRiskInr * recommendedLots) / capital));
  const edge = p * Math.min(b, 5) - q;
  let riskOfRuinPct = 100;
  if (edge > 0) {
    const unitsToRuin = Math.max(1, 0.5 / riskFrac);
    const ratio = (1 - Math.min(0.95, edge / Math.max(1, b))) / (1 + Math.min(0.95, edge / Math.max(1, b)));
    riskOfRuinPct = Math.max(0, Math.min(100, Math.pow(ratio, unitsToRuin) * 100));
  } else if (rawKelly <= 0) {
    riskOfRuinPct = Math.min(99, 35 + Math.abs(rawKelly) * 60);
  }

  const freezeSlices = legs.map((l) => {
    const scaledLots = Math.max(1, Math.round((l.lots / baseLots) * recommendedLots));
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
    kellyPct: Math.round(kellyPct * 10) / 10,
    riskOfRuinPct: Math.round(riskOfRuinPct * 10) / 10,
    freezeSlices,
    warnings,
  };
}

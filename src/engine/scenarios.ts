import type { ExpiryChainData } from '../types/market';
import type { ChargesConfig, PricingConfig, ScenarioMatrix, StrategyLeg } from '../types/strategy';
import { calculateStrategyCharges } from './charges';
import { evaluatePortfolioPnlAt } from './payoff';
import { buildExpiryVolSmile, type ExpiryVolSmile } from './vol-surface';

export function buildScenarioMatrix(
  legs: StrategyLeg[],
  spotRef: number,
  targetDateIso: string,
  pricing: PricingConfig,
  chargesCfg: ChargesConfig,
  spotShiftsPct = [-5, -3, -2, -1, 0, 1, 2, 3, 5],
  ivShiftsPts = [-5, -2, 0, 2, 5],
  chainsByExpiry?: Record<string, ExpiryChainData>,
): ScenarioMatrix {
  const charges = calculateStrategyCharges(legs, chargesCfg);
  const nowMs = Date.now();
  const evalMs = Math.max(nowMs, Date.parse(`${targetDateIso}T10:00:00Z`) || nowMs);
  const spotPrices = spotShiftsPct.map((pct) => Math.round(spotRef * (1 + pct / 100) * 100) / 100);
  const smiles: Record<string, ExpiryVolSmile> = {};
  if (chainsByExpiry) {
    for (const l of legs) {
      if (!smiles[l.expiry] && chainsByExpiry[l.expiry]) {
        smiles[l.expiry] = buildExpiryVolSmile(chainsByExpiry[l.expiry]);
      }
    }
  }
  const cells = ivShiftsPts.map((ivShift) =>
    spotPrices.map(
      (s) => evaluatePortfolioPnlAt(legs, s, spotRef, evalMs, pricing, ivShift, smiles, nowMs) - charges.total,
    ),
  );
  return {
    spotShiftsPct,
    spotPrices,
    ivShiftsPts,
    cells,
    targetDateIso,
  };
}

import type { ExpiryChainData } from '../types/market';
import type {
  ChargesConfig,
  GreekCurvePoint,
  MarginConfig,
  PayoffCurvePoint,
  PricingConfig,
  StrategyAnalytics,
  StrategyLeg,
} from '../types/strategy';
import { priceBlack76 } from './black76';
import { calculateStrategyCharges } from './charges';
import { computeDaysToExpiry, computeYearsBetween, computeYearsToExpiry } from './dte';
import { buildImpliedDistribution, buildLognormalDistribution } from './implied-pdf';
import { estimateStrategyMargin } from './margin';
import { basketExecutionQuality } from './executable-pricing';
import { buildExpiryVolSmile, queryVolAtScenario, type ExpiryVolSmile } from './vol-surface';

export const DEFAULT_PRICING_CONFIG: PricingConfig = {
  riskFreeRate: 0.07,
  dayCountBasis: 'calendar365',
  volModel: 'sticky_delta',
  defaultTargetIvShiftPts: 0,
};

/** Normalise an IV that may arrive in percent form (12.5) vs decimal (0.125).
 *  Returns null when unusable so callers can flag the assumption. */
export function sanitizeIv(iv: number | null | undefined): number | null {
  if (iv === null || iv === undefined || !Number.isFinite(iv) || iv <= 0) return null;
  if (iv <= 3) return iv;
  if (iv <= 300) return iv / 100; // percent form
  return null;
}

function signedQty(leg: StrategyLeg): number {
  return (leg.action === 'BUY' ? 1 : -1) * leg.lots * leg.lotSize;
}

/**
 * Evaluate multi-leg portfolio gross P&L (INR) at a hypothetical underlying spot at `evalTimeMs`,
 * honoring the configured volatility smile dynamics (`sticky_delta`, `sticky_strike`, or `flat`).
 */
export function evaluatePortfolioPnlAt(
  legs: StrategyLeg[],
  simSpot: number,
  spotRef: number,
  evalTimeMs: number,
  pricing: PricingConfig,
  ivShiftPts = 0,
  smilesByExpiry?: Record<string, ExpiryVolSmile>,
): number {
  const spotRatio = spotRef > 0 ? simSpot / spotRef : 1;
  let total = 0;
  for (const leg of legs) {
    const qty = signedQty(leg);
    const tRem = computeYearsToExpiry(leg.expiry, evalTimeMs, pricing.dayCountBasis);
    const baseFwd = leg.forwardPrice || spotRef;
    const legFwd = Math.max(0.01, baseFwd * spotRatio);
    let value = 0;
    if (tRem <= 1e-7) {
      // Cash-settled options settle on spot: intrinsic uses simSpot, not the
      // basis-scaled forward (forward is only for pre-expiry valuation).
      value = leg.optionType === 'CE' ? Math.max(0, simSpot - leg.strike) : Math.max(0, leg.strike - simSpot);
    } else {
      const smile = smilesByExpiry?.[leg.expiry];
      const ivAdj = queryVolAtScenario(
        Math.max(0.01, sanitizeIv(leg.iv) ?? 0.14),
        leg.strike,
        baseFwd,
        legFwd,
        smile,
        pricing.volModel,
        ivShiftPts,
      );
      value = priceBlack76(
        legFwd,
        leg.strike,
        tRem,
        ivAdj,
        pricing.riskFreeRate,
        leg.optionType,
        pricing.dayCountBasis,
      ).price;
    }
    total += (value - leg.entryPrice) * qty;
  }
  return total;
}

/**
 * Evaluate portfolio Greeks across a simulated spot level (at `evalTimeMs`).
 */
function evaluatePortfolioGreeksAt(
  legs: StrategyLeg[],
  simSpot: number,
  spotRef: number,
  evalTimeMs: number,
  pricing: PricingConfig,
  ivShiftPts: number,
  smilesByExpiry?: Record<string, ExpiryVolSmile>,
): GreekCurvePoint {
  const spotRatio = spotRef > 0 ? simSpot / spotRef : 1;
  let delta = 0;
  let gamma = 0;
  let theta = 0;
  let vega = 0;
  let vanna = 0;
  let charm = 0;

  for (const leg of legs) {
    const sq = signedQty(leg);
    const tRem = Math.max(0, computeYearsToExpiry(leg.expiry, evalTimeMs, pricing.dayCountBasis));
    const baseFwd = leg.forwardPrice || spotRef;
    const legFwd = Math.max(0.01, baseFwd * spotRatio);
    const smile = smilesByExpiry?.[leg.expiry];
    const ivAdj = queryVolAtScenario(
      Math.max(0.01, sanitizeIv(leg.iv) ?? 0.14),
      leg.strike,
      baseFwd,
      legFwd,
      smile,
      pricing.volModel,
      ivShiftPts,
    );
    const g = priceBlack76(
      legFwd,
      leg.strike,
      tRem,
      ivAdj,
      pricing.riskFreeRate,
      leg.optionType,
      pricing.dayCountBasis,
    );
    delta += g.delta * sq;
    gamma += g.gamma * sq;
    theta += g.theta * sq;
    vega += g.vega * sq;
    vanna += (g.vanna ?? 0) * sq;
    charm += (g.charm ?? 0) * sq;
  }

  return {
    spot: Math.round(simSpot * 100) / 100,
    delta,
    gamma,
    theta,
    vega,
    vanna,
    charm,
  };
}

export function findBreakevens(points: Array<{ spot: number; pnl: number }>): number[] {
  const bes: number[] = [];
  const pushBe = (val: number) => {
    const rounded = Math.round(val * 100) / 100;
    if (bes.length === 0 || Math.abs(rounded - bes[bes.length - 1]) > 1.0) {
      bes.push(rounded);
    }
  };
  for (let i = 1; i < points.length; i++) {
    const p0 = points[i - 1];
    const p1 = points[i];
    if (Math.abs(p0.pnl) < 1e-6 && Math.abs(p1.pnl) < 1e-6) continue;
    if (Math.abs(p1.pnl) < 1e-6) {
      const next = points[i + 1];
      if ((p0.pnl < 0 && next && next.pnl > 0) || (p0.pnl > 0 && next && next.pnl < 0)) {
        pushBe(p1.spot);
      }
      continue;
    }
    if ((p0.pnl < 0 && p1.pnl > 0) || (p0.pnl > 0 && p1.pnl < 0)) {
      const frac = Math.abs(p0.pnl) / (Math.abs(p0.pnl) + Math.abs(p1.pnl));
      pushBe(p0.spot + frac * (p1.spot - p0.spot));
    }
  }
  return bes;
}

export function analyzeStrategy(
  legs: StrategyLeg[],
  spotRef: number,
  forwardRef: number,
  isIndex: boolean,
  pricing: PricingConfig,
  chargesCfg: ChargesConfig,
  marginCfg: MarginConfig,
  opts?: {
    nowMs?: number;
    targetDateIso?: string | null;
    targetDateMs?: number | null;
    targetIvShiftPts?: number;
    builderExactMargin?: number | null;
    exactMarginSource?: 'BUILDER' | 'EXACT_V4';
    atmIvOverride?: number | null;
    chainsByExpiry?: Record<string, ExpiryChainData>;
    smilesByExpiry?: Record<string, ExpiryVolSmile>;
    curvePoints?: number;
    skipGreekCurve?: boolean;
  },
): StrategyAnalytics {
  const nowMs = opts?.nowMs ?? Date.now();
  const safeSpot = Math.max(1, spotRef);
  const safeFwd = Math.max(1, forwardRef || spotRef);
  const sortedExpiries = Array.from(new Set(legs.map((l) => l.expiry))).sort();
  const evalExpiry = sortedExpiries[0] ?? new Date(nowMs).toISOString().slice(0, 10);
  const isMultiExpiry = sortedExpiries.length > 1;
  const daysToEval = computeDaysToExpiry(evalExpiry, nowMs, pricing.dayCountBasis);
  const tEval = Math.max(1e-5, computeYearsToExpiry(evalExpiry, nowMs, pricing.dayCountBasis));

  const targetDateMs = opts?.targetDateMs
    ? Math.max(nowMs, opts.targetDateMs)
    : opts?.targetDateIso
      ? Math.max(nowMs, Date.parse(`${opts.targetDateIso}T10:00:00Z`) || nowMs)
      : nowMs;
  const targetIvShiftPts = opts?.targetIvShiftPts ?? pricing.defaultTargetIvShiftPts;

  // Build or reuse smiles per expiry for Sticky-Delta / Sticky-Strike / Implied PDF
  const smiles: Record<string, ExpiryVolSmile> = { ...(opts?.smilesByExpiry ?? {}) };
  if (opts?.chainsByExpiry) {
    for (const exp of sortedExpiries) {
      if (!smiles[exp] && opts.chainsByExpiry[exp]) {
        smiles[exp] = buildExpiryVolSmile(opts.chainsByExpiry[exp]);
      }
    }
  }

  let netPremium = 0;
  let totalAbsQty = 0;
  let netDelta = 0;
  let netGamma = 0;
  let netTheta = 0;
  let netVega = 0;
  let netRho = 0;
  let netVanna = 0;
  let netCharm = 0;
  let netVomma = 0;
  let netSpeed = 0;
  let netCeQtyAtEval = 0;

  for (const leg of legs) {
    const sq = signedQty(leg);
    netPremium += -sq * leg.entryPrice;
    totalAbsQty += Math.abs(sq);
    if (leg.optionType === 'CE') netCeQtyAtEval += sq;

    const tLeg = Math.max(0, computeYearsToExpiry(leg.expiry, nowMs, pricing.dayCountBasis));
    const g = priceBlack76(
      leg.forwardPrice || safeFwd,
      leg.strike,
      tLeg,
      Math.max(0.01, sanitizeIv(leg.iv) ?? 0.14),
      pricing.riskFreeRate,
      leg.optionType,
      pricing.dayCountBasis,
    );
    netDelta += g.delta * sq;
    netGamma += g.gamma * sq;
    netTheta += g.theta * sq;
    netVega += g.vega * sq;
    netRho += (g.rho ?? 0) * sq;
    netVanna += (g.vanna ?? 0) * sq;
    netCharm += (g.charm ?? 0) * sq;
    netVomma += (g.vomma ?? 0) * sq;
    netSpeed += (g.speed ?? 0) * sq;
  }

  const charges = calculateStrategyCharges(legs, chargesCfg, undefined, safeSpot);
  const margin = estimateStrategyMargin(
    legs,
    isIndex,
    safeFwd,
    marginCfg,
    opts?.builderExactMargin,
    opts?.exactMarginSource ?? 'BUILDER',
  );

  const nearestAtmLeg = legs.length
    ? [...legs].sort((a, b) => Math.abs(a.strike - safeSpot) - Math.abs(b.strike - safeSpot))[0]
    : null;
  const atmIv =
    sanitizeIv(opts?.atmIvOverride) ??
    sanitizeIv(nearestAtmLeg?.iv) ??
    0.14;
  const sigma = Math.max(0.05, Math.min(2.0, atmIv));
  const stdMove = sigma * Math.sqrt(tEval);
  const minStrike = legs.length > 0 ? Math.min(...legs.map((l) => l.strike)) : safeSpot * 0.9;
  const maxStrike = legs.length > 0 ? Math.max(...legs.map((l) => l.strike)) : safeSpot * 1.1;

  const lowBound = Math.max(1, Math.min(minStrike * 0.92, safeFwd * Math.exp(-3.6 * stdMove)));
  const highBound = Math.max(maxStrike * 1.08, safeFwd * Math.exp(3.6 * stdMove));

  const nPts = opts?.curvePoints ?? 160;
  const evalExpiryMs = Date.parse(`${evalExpiry}T10:00:00Z`) || nowMs;
  const curve: PayoffCurvePoint[] = [];
  const greekCurves: GreekCurvePoint[] = [];

  for (let i = 0; i <= nPts; i++) {
    const spot = lowBound + ((highBound - lowBound) * i) / nPts;
    const expiryGross = evaluatePortfolioPnlAt(legs, spot, safeSpot, evalExpiryMs, pricing, 0, smiles);
    const t0Gross = evaluatePortfolioPnlAt(legs, spot, safeSpot, nowMs, pricing, 0, smiles);
    const targetGross = evaluatePortfolioPnlAt(legs, spot, safeSpot, targetDateMs, pricing, targetIvShiftPts, smiles);
    curve.push({
      spot: Math.round(spot * 100) / 100,
      expiryGross,
      expiryNet: expiryGross - charges.total,
      t0Net: t0Gross - charges.total,
      targetNet: targetGross - charges.total,
    });
    if (!opts?.skipGreekCurve && i % 2 === 0) {
      greekCurves.push(evaluatePortfolioGreeksAt(legs, spot, safeSpot, targetDateMs, pricing, targetIvShiftPts, smiles));
    }
  }

  // Exact structural strikes included for crisp corners on max P&L check
  const sampleSpots = new Set<number>(curve.map((c) => c.spot));
  legs.forEach((l) => sampleSpots.add(l.strike));
  sampleSpots.add(safeSpot);
  sampleSpots.add(lowBound);
  sampleSpots.add(highBound);
  const denseSorted = Array.from(sampleSpots).sort((a, b) => a - b);
  const exactPts = denseSorted.map((s) => ({
    spot: s,
    pnl: evaluatePortfolioPnlAt(legs, s, safeSpot, evalExpiryMs, pricing, 0, smiles) - charges.total,
  }));

  // Structural extremes: as spot -> infinity the P&L slope at any expiry
  // segment equals the net CE qty of legs alive at/after that expiry.
  // A negative slope in ANY segment (e.g. reverse calendar after the near
  // leg expires) is unlimited loss; positive is unlimited profit.
  let isUnlimitedProfit = false;
  let isUnlimitedLoss = false;
  for (const exp of sortedExpiries) {
    const slope = legs
      .filter((l) => l.expiry >= exp && l.optionType === 'CE')
      .reduce((sum, l) => sum + signedQty(l), 0);
    // Loss tail matters over the whole life (reverse calendar); profit is
    // reported at the eval horizon so calendars keep a finite maxProfit.
    if (exp === evalExpiry && slope > 0) isUnlimitedProfit = true;
    if (slope < 0) isUnlimitedLoss = true;
  }
  if (sortedExpiries.length === 0) {
    isUnlimitedProfit = netCeQtyAtEval > 0;
    isUnlimitedLoss = netCeQtyAtEval < 0;
  }

  // Extremes must include spot = 0 (naked short put tail) and a far upside
  // point (multi-expiry structures), not only the display grid.
  const extremeSpots = [0, ...denseSorted, safeSpot * 1.5, safeSpot * 2, safeSpot * 3];
  let maxPnl = -Infinity;
  let minPnl = Infinity;
  for (const s of extremeSpots) {
    const pnl = evaluatePortfolioPnlAt(legs, s, safeSpot, evalExpiryMs, pricing, 0, smiles) - charges.total;
    if (pnl > maxPnl) maxPnl = pnl;
    if (pnl < minPnl) minPnl = pnl;
  }

  const maxProfit = isUnlimitedProfit ? null : Number.isFinite(maxPnl) ? maxPnl : 0;
  const maxLoss = isUnlimitedLoss ? null : Number.isFinite(minPnl) ? Math.max(0, -minPnl) : 0;
  const breakevens = findBreakevens(exactPts);

  // Baseline Lognormal POP & Expected Value
  const lognDist = buildLognormalDistribution(safeFwd, tEval, sigma, 200);
  let lognPopProb = 0;
  let lognEv = 0;
  for (let i = 0; i < lognDist.gridSpots.length; i++) {
    const s = lognDist.gridSpots[i];
    const p = lognDist.probs[i];
    const pnl = evaluatePortfolioPnlAt(legs, s, safeSpot, evalExpiryMs, pricing, 0, smiles) - charges.total;
    if (pnl > 0) lognPopProb += p;
    lognEv += pnl * p;
  }
  const popLognormalPct = Math.max(0, Math.min(100, lognPopProb * 100));

  // Implied Risk-Neutral PDF (Breeden-Litzenberger) POP when smile has >= 7 points
  const evalSmile = smiles[evalExpiry];
  const impDist = buildImpliedDistribution(evalSmile, safeFwd, tEval, pricing.riskFreeRate, sigma, 200);
  let activePopPct = popLognormalPct;
  let activeEv = lognEv;
  if (impDist.model === 'PDF') {
    let pdfPopProb = 0;
    let pdfEv = 0;
    for (let i = 0; i < impDist.gridSpots.length; i++) {
      const s = impDist.gridSpots[i];
      const p = impDist.probs[i];
      if (p <= 0) continue;
      const pnl = evaluatePortfolioPnlAt(legs, s, safeSpot, evalExpiryMs, pricing, 0, smiles) - charges.total;
      if (pnl > 0) pdfPopProb += p;
      pdfEv += pnl * p;
    }
    activePopPct = Math.max(0, Math.min(100, pdfPopProb * 100));
    activeEv = pdfEv;
  }

  const riskReward =
    maxProfit !== null && maxLoss !== null && maxLoss > 0 ? maxProfit / maxLoss : null;
  const romPct =
    maxProfit !== null && margin.estimated > 0 ? (maxProfit / margin.estimated) * 100 : null;
  const thetaGammaRatio = Math.abs(netGamma) > 1e-8 ? netTheta / Math.abs(netGamma) : null;

  const baseRefLotQty = legs[0]?.lotSize || 1;
  return {
    netPremium,
    netPremiumPerUnit: totalAbsQty > 0 ? netPremium / baseRefLotQty : 0,
    maxProfit,
    maxLoss,
    isUnlimitedProfit,
    isUnlimitedLoss,
    breakevens,
    popPct: activePopPct,
    popLognormalPct,
    popModel: impDist.model,
    expectedMove1Sd: impDist.expectedMove1Sd,
    expectedMove2Sd: impDist.expectedMove2Sd,
    // Present-value EV: discount expiry P&L so a model-priced trade shows
    // EV ~= -charges instead of +rT x premium (risk-neutral POP/EV basis).
    expectedValue:
      Math.exp(-pricing.riskFreeRate * tEval) * activeEv +
      netPremium * (1 - Math.exp(-pricing.riskFreeRate * tEval)),
    riskReward,
    romPct,
    netGreeks: {
      delta: netDelta,
      gamma: netGamma,
      theta: netTheta,
      vega: netVega,
      rho: netRho,
      vanna: netVanna,
      charm: netCharm,
      vomma: netVomma,
      speed: netSpeed,
      iv: atmIv,
    },
    thetaGammaRatio,
    charges,
    margin,
    curve,
    greekCurves,
    evalExpiry,
    isMultiExpiry,
    daysToEvalExpiry: daysToEval,
    spotRef: safeSpot,
    forwardRef: safeFwd,
    execution: basketExecutionQuality(legs),
  };
}

export function getExpiryTimeSpanYears(
  nearExpiryIso: string,
  farExpiryIso: string,
  basis: PricingConfig['dayCountBasis'],
): number {
  return computeYearsBetween(nearExpiryIso, farExpiryIso, basis);
}

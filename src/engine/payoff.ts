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
import { quoteExecutionQuality } from './executable-pricing';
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
  nowMs?: number,
): number {
  const spotRatio = spotRef > 0 ? simSpot / spotRef : 1;
  let total = 0;
  for (const leg of legs) {
    const qty = signedQty(leg);
    const tRem = computeYearsToExpiry(leg.expiry, evalTimeMs, pricing.dayCountBasis);
    const baseFwd = leg.forwardPrice || spotRef;
    const tInitial = nowMs !== undefined ? computeYearsToExpiry(leg.expiry, nowMs, pricing.dayCountBasis) : 0;
    const legFwd =
      nowMs !== undefined && spotRef > 0 && baseFwd > 0 && tInitial > 0
        ? Math.max(0.01, simSpot * Math.pow(baseFwd / spotRef, Math.max(0, tRem) / tInitial))
        : Math.max(0.01, baseFwd * spotRatio);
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
  nowMs?: number,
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
    const tInitial = nowMs !== undefined ? computeYearsToExpiry(leg.expiry, nowMs, pricing.dayCountBasis) : 0;
    const legFwd =
      nowMs !== undefined && spotRef > 0 && baseFwd > 0 && tInitial > 0
        ? Math.max(0.01, simSpot * Math.pow(baseFwd / spotRef, Math.max(0, tRem) / tInitial))
        : Math.max(0.01, baseFwd * spotRatio);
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
  let lastNonZeroIdx = -1;
  for (let i = 0; i < points.length; i++) {
    const p = points[i];
    if (Math.abs(p.pnl) < 1e-6) continue;
    if (lastNonZeroIdx >= 0) {
      const prev = points[lastNonZeroIdx];
      if ((prev.pnl < 0 && p.pnl > 0) || (prev.pnl > 0 && p.pnl < 0)) {
        if (i - lastNonZeroIdx === 1) {
          const frac = Math.abs(prev.pnl) / (Math.abs(prev.pnl) + Math.abs(p.pnl));
          pushBe(prev.spot + frac * (p.spot - prev.spot));
        } else {
          // Flat zero plateau between prev and p: report its midpoint.
          const midSpot = 0.5 * (points[lastNonZeroIdx + 1].spot + points[i - 1].spot);
          pushBe(midSpot);
        }
      }
    }
    lastNonZeroIdx = i;
  }
  return bes;
}

/** Liquidity score from quote coverage/spread, OI, volume and quote age.
 *  Missing components are excluded and weights renormalized; with fewer
 *  than two measurable components the score is unavailable (null). */
export function computeLiquidityScore(
  legs: StrategyLeg[],
  nowMs: number,
): { score: number | null; notes: string[] } {
  const notes: string[] = [];
  if (legs.length === 0) return { score: null, notes: ['No legs.'] };
  const clamp100 = (v: number) => Math.max(0, Math.min(100, v));
  const components: Array<{ weight: number; value: number }> = [];

  const execLegs = legs.filter((l) => l.priceSource === 'EXECUTABLE' && l.spreadPct != null);
  const coverage = (execLegs.length / legs.length) * 100;
  components.push({ weight: 25, value: coverage });
  if (execLegs.length > 0) {
    const avgSpread = execLegs.reduce((sum, l) => sum + (l.spreadPct as number), 0) / execLegs.length;
    components.push({ weight: 30, value: clamp100(100 - avgSpread * 6) });
  } else {
    notes.push('Spread component unavailable (no bid/ask); liquidity partly unverified.');
  }
  const oiLegs = legs.filter((l) => l.oi !== undefined && l.oi !== null);
  if (oiLegs.length > 0) {
    const avg = oiLegs.reduce((sum, l) => {
      const lotsEq = (l.oi as number) / Math.max(1, l.lotSize);
      return sum + clamp100((Math.log10(lotsEq + 1) / 5) * 100);
    }, 0) / oiLegs.length;
    components.push({ weight: 20, value: avg });
  } else notes.push('OI component unavailable.');
  const volLegs = legs.filter((l) => l.volume !== undefined && l.volume !== null);
  if (volLegs.length > 0) {
    const avg = volLegs.reduce((sum, l) => {
      const lotsEq = (l.volume as number) / Math.max(1, l.lotSize);
      return sum + clamp100((Math.log10(lotsEq + 1) / 4) * 100);
    }, 0) / volLegs.length;
    components.push({ weight: 15, value: avg });
  } else notes.push('Volume component unavailable.');
  const ageLegs = legs.filter((l) => l.quoteUpdatedAt && l.quoteUpdatedAt > 0);
  if (ageLegs.length > 0) {
    const avgAgeSec =
      ageLegs.reduce((sum, l) => sum + Math.max(0, (nowMs - (l.quoteUpdatedAt as number)) / 1000), 0) /
      ageLegs.length;
    components.push({ weight: 10, value: clamp100(100 - Math.max(0, avgAgeSec - 30) * 0.5) });
  } else notes.push('Quote-age component unavailable (no quote timestamp).');

  if (components.length < 2) return { score: null, notes };
  const wSum = components.reduce((sum, c) => sum + c.weight, 0);
  const score = components.reduce((sum, c) => sum + c.value * c.weight, 0) / wSum;
  return { score: Math.round(score * 10) / 10, notes };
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
    dataUpdatedAt?: number;
    stale?: boolean;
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
    ? [...legs].sort((a, b) => Math.abs(a.strike - safeFwd) - Math.abs(b.strike - safeFwd))[0]
    : null;
  const marketAtmIv = sanitizeIv(opts?.atmIvOverride);
  const legIv = nearestAtmLeg && nearestAtmLeg.ivSource !== 'UNAVAILABLE'
    ? sanitizeIv(nearestAtmLeg.iv)
    : null;
  // 14% is an explicit modelling assumption when no market IV exists;
  // it is labelled ASSUMED everywhere it surfaces, never presented as data.
  const atmIv = marketAtmIv ?? legIv ?? 0.14;
  const anyAssumedIv =
    (marketAtmIv === null && legIv === null) ||
    legs.some((l) => l.ivSource === 'ASSUMED' || l.ivSource === 'UNAVAILABLE');
  const ivSource: StrategyAnalytics['ivSource'] =
    legs.length === 0 ? 'UNAVAILABLE' : anyAssumedIv ? 'ASSUMED' : 'MARKET';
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
    const expiryGross = evaluatePortfolioPnlAt(legs, spot, safeSpot, evalExpiryMs, pricing, 0, smiles, nowMs);
    const t0Gross = evaluatePortfolioPnlAt(legs, spot, safeSpot, nowMs, pricing, 0, smiles, nowMs);
    const targetGross = evaluatePortfolioPnlAt(legs, spot, safeSpot, targetDateMs, pricing, targetIvShiftPts, smiles, nowMs);
    curve.push({
      spot: Math.round(spot * 100) / 100,
      expiryGross,
      expiryNet: expiryGross - charges.total,
      t0Net: t0Gross - charges.total,
      targetNet: targetGross - charges.total,
    });
    if (!opts?.skipGreekCurve && i % 2 === 0) {
      greekCurves.push(evaluatePortfolioGreeksAt(legs, spot, safeSpot, targetDateMs, pricing, targetIvShiftPts, smiles, nowMs));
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
    pnl: evaluatePortfolioPnlAt(legs, s, safeSpot, evalExpiryMs, pricing, 0, smiles, nowMs) - charges.total,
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
    const pnl = evaluatePortfolioPnlAt(legs, s, safeSpot, evalExpiryMs, pricing, 0, smiles, nowMs) - charges.total;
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
    const pnl = evaluatePortfolioPnlAt(legs, s, safeSpot, evalExpiryMs, pricing, 0, smiles, nowMs) - charges.total;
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
      const pnl = evaluatePortfolioPnlAt(legs, s, safeSpot, evalExpiryMs, pricing, 0, smiles, nowMs) - charges.total;
      if (pnl > 0) pdfPopProb += p;
      pdfEv += pnl * p;
    }
    activePopPct = Math.max(0, Math.min(100, pdfPopProb * 100));
    activeEv = pdfEv;
  }

  const riskReward =
    maxProfit !== null && maxLoss !== null && maxLoss > 0 ? maxProfit / maxLoss : null;
  const rewardRiskLabel =
    riskReward !== null
      ? `${riskReward.toFixed(2)} : 1 (finite max profit / defined max loss)`
      : isUnlimitedProfit && !isUnlimitedLoss
        ? 'Unbounded max profit / defined max loss — Reward:Risk is not a finite number'
        : !isUnlimitedProfit && isUnlimitedLoss
          ? 'Finite max profit / undefined (unlimited) max loss — Reward:Risk unavailable, not infinity'
          : isUnlimitedProfit && isUnlimitedLoss
            ? 'Unbounded max profit and undefined max loss — Reward:Risk unavailable'
            : 'Reward:Risk unavailable (model max loss is zero or negative)';
  // ROI denominator: defined max loss when it exists, otherwise a
  // labelled margin estimate, otherwise unavailable. Never capital.
  const roiDenominator =
    maxLoss !== null && maxLoss > 0
      ? maxLoss
      : margin.estimated > 0
        ? margin.estimated
        : null;
  const roiDenominatorLabel =
    maxLoss !== null && maxLoss > 0
      ? 'defined max loss (1 base lot, incl. charges)'
      : margin.estimated > 0
        ? `margin estimate (${margin.source}; max loss undefined)`
        : 'unavailable (no defined max loss or margin estimate)';
  const roiPct =
    maxProfit !== null && roiDenominator !== null && roiDenominator > 0
      ? (maxProfit / roiDenominator) * 100
      : null;
  // romPct is retained for compatibility and now aliases roiPct; UI must
  // label it with roiDenominatorLabel, not as return on margin/capital.
  const romPct = roiPct;
  const thetaGammaRatio = Math.abs(netGamma) > 1e-8 ? netTheta / Math.abs(netGamma) : null;

  const expectedValueInr =
    Math.exp(-pricing.riskFreeRate * tEval) * activeEv +
    netPremium * (1 - Math.exp(-pricing.riskFreeRate * tEval));
  const expectedRoiPct =
    roiDenominator !== null && roiDenominator > 0
      ? (expectedValueInr / roiDenominator) * 100
      : null;

  const execQuality = quoteExecutionQuality(legs);
  const quoteQuality: StrategyAnalytics['quoteQuality'] =
    legs.length === 0
      ? 'UNAVAILABLE'
      : execQuality.executableCoveragePct >= 100
        ? 'EXECUTABLE'
        : execQuality.executableCoveragePct > 0
          ? 'PARTIAL'
          : 'LTP_ONLY';
  const liquidity = computeLiquidityScore(legs, nowMs);
  const dataUpdatedAt =
    opts?.dataUpdatedAt ??
    legs.reduce<number | undefined>(
      (min, l) => (l.dataUpdatedAt ? (min === undefined ? l.dataUpdatedAt : Math.min(min, l.dataUpdatedAt)) : min),
      undefined,
    );
  const stale = opts?.stale ?? false;
  const smilePoints = evalSmile?.points.length ?? 0;
  const popConfidence: StrategyAnalytics['popConfidence'] =
    legs.length === 0
      ? 'UNAVAILABLE'
      : ivSource === 'ASSUMED' || quoteQuality === 'LTP_ONLY' || stale
        ? 'LOW'
        : impDist.model === 'PDF' && smilePoints >= 12 && quoteQuality === 'EXECUTABLE'
          ? 'HIGH'
          : 'MEDIUM';
  const dataQuality: StrategyAnalytics['dataQuality'] =
    legs.length === 0
      ? 'UNAVAILABLE'
      : stale || quoteQuality === 'LTP_ONLY'
        ? 'LOW'
        : quoteQuality === 'EXECUTABLE' && ivSource === 'MARKET'
          ? 'HIGH'
          : 'MEDIUM';
  const popModelLabel =
    impDist.model === 'PDF'
      ? 'Risk-neutral implied PDF (Breeden-Litzenberger), complete-payoff POP'
      : 'Risk-neutral lognormal (Black-76 forward/IV), complete-payoff POP';
  const horizonLabel = isMultiExpiry
    ? `Evaluated at nearest expiry ${evalExpiry}; far legs valued by Black-76 at that horizon, not held to their own expiry.`
    : `Evaluated at expiry ${evalExpiry}.`;
  const popAssumptions = [
    `Terminal distribution centred on forward ${Math.round(safeFwd)} (spot ${Math.round(safeSpot)}), ATM IV ${(sigma * 100).toFixed(1)}%${ivSource === 'ASSUMED' ? ' (assumed — no market IV captured)' : ''}.`,
    horizonLabel,
    'POP/EV integrate the complete payoff after modelled charges; entry at executable bid/ask when captured, otherwise LTP.',
  ];
  const popLimitations = [
    'Risk-neutral POP is not a real-world win probability and is uncalibrated unless journal history (>=30 closed) says otherwise.',
    ...(impDist.diagnostics?.fallbackReason ? [impDist.diagnostics.fallbackReason] : []),
    ...(quoteQuality !== 'EXECUTABLE'
      ? ['Quotes are not fully executable; spreads/slippage may differ from LTP-based entry.']
      : []),
    ...(stale ? ['Underlying chain data is stale; metrics are labelled, not live.'] : []),
    charges.exitBasis ?? '',
  ].filter(Boolean);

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
    expectedValue: expectedValueInr,
    riskReward,
    rewardRiskLabel,
    romPct,
    roiPct,
    expectedRoiPct,
    roiDenominator,
    roiDenominatorLabel,
    popModelLabel,
    popConfidence,
    dataQuality,
    popAssumptions,
    popLimitations,
    liquidityScore: liquidity.score,
    liquidityNotes: liquidity.notes,
    quoteQuality,
    ivSource,
    popDataUpdatedAt: dataUpdatedAt,
    horizonLabel,
    expectedValueLabel:
      'Distribution expected value after modelled charges (risk-neutral, 1 base lot); not a profit forecast.',
    maxLossLabel: isUnlimitedLoss
      ? 'Undefined (unlimited) max loss — display only, not excluded'
      : `Defined max loss ₹${Math.round(maxLoss ?? 0).toLocaleString('en-IN')} (1 base lot, incl. charges)`,
    maxProfitLabel: isUnlimitedProfit
      ? 'Unbounded max profit'
      : `Max profit ₹${Math.round(maxProfit ?? 0).toLocaleString('en-IN')} (1 base lot, incl. charges)`, 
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
    execution: execQuality,
  };
}

export function getExpiryTimeSpanYears(
  nearExpiryIso: string,
  farExpiryIso: string,
  basis: PricingConfig['dayCountBasis'],
): number {
  return computeYearsBetween(nearExpiryIso, farExpiryIso, basis);
}

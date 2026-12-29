import type { OptionContract, UnderlyingMarketState } from '../types/market';
import {
  DEFAULT_SCORE_WEIGHTS,
  type ChargesConfig,
  type GeneratorFilters,
  type MarginConfig,
  type MarketBiasReport,
  type PricingConfig,
  type RankedStrategy,
  type StrategyFamilyId,
} from '../types/strategy';
import { analyzeMarketBias } from './bias';
import { computeYearsToExpiry } from './dte';
import { analyzeStrategy } from './payoff';
import { enumerateCandidates, STRATEGY_FAMILIES, type CandidateBlueprint } from './templates';
import { buildExpiryVolSmile, type ExpiryVolSmile } from './vol-surface';
import { assessFreshness, type FreshnessAssessment } from './freshness';
import { spreadPct as contractSpreadPct } from './executable-pricing';
import { rankOpportunities, selectWinnerCategories, type WinnerSelection } from './balanced-ranking';
import { classifyMarketRegime, type MarketRegimeReport } from './market-intelligence';

export interface GenerationRequest {
  market: UnderlyingMarketState;
  filters: GeneratorFilters;
  pricing: PricingConfig;
  charges: ChargesConfig;
  margin: MarginConfig;
  nowMs?: number;
  historicalAccuracyByFamily?: Record<string, number | null>;
  candidateBudget?: number;
}

export interface GenerationResult {
  gate?: FreshnessAssessment;
  bias: MarketBiasReport;
  regime?: MarketRegimeReport;
  strategies: RankedStrategy[];
  evaluatedCount: number;
  enumeratedCount: number;
  prunedCount: number;
  dedupedCount: number;
  invalidCount: number;
  budget: number;
  filteredOutCount: number;
  explicitFiltersApplied: string[];
  stale: boolean;
  staleReason?: string;
  winnerCategories: WinnerSelection[];
  notes: string[];
  generatedAt: number;
}

/**
 * Engine defaults: every family selected, 1-leg minimum (long call/put),
 * and no max-loss/margin/POP/R:R/liquidity/spread rejection. Those
 * filters exist only as explicit user choices when set in filters, and
 * are reported in explicitFiltersApplied with survivor counts.
 */
export const DEFAULT_GENERATOR_FILTERS: GeneratorFilters = {
  mode: 'auto',
  manualDirection: 'NEUTRAL',
  targetPriceLow: null,
  targetPriceHigh: null,
  targetDateIso: null,
  targetIvShiftPts: 0,
  enabledFamilies: STRATEGY_FAMILIES.filter((f) => f.defaultSelected).map((f) => f.id),
  primaryExpiry: null,
  secondaryExpiry: null,
  minLegs: 1,
  maxLegs: 6,
  lots: 1,
  maxLossCap: null,
  maxMarginCap: null,
  minPopPct: 0,
  minRiskReward: 0,
  enforceLiquidity: false,
  skipBlockedStrikes: true,
  minLtp: 0,
  minOi: 0,
  minVolume: 0,
  maxResults: 24,
  maxSpreadPct: 0,
  maxQuoteAgeSec: 0,
  freshnessMaxAgeSec: 30,
  weights: { ...DEFAULT_SCORE_WEIGHTS },
  candidateBudget: 1200,
};

function explicitFilters(filters: GeneratorFilters): string[] {
  const out: string[] = [];
  if (filters.maxLossCap !== null) out.push(`explicit user max-loss cap ₹${filters.maxLossCap}`);
  if (filters.maxMarginCap !== null) out.push(`explicit user margin cap ₹${filters.maxMarginCap}`);
  if (filters.minPopPct > 0) out.push(`explicit user minimum POP ${filters.minPopPct}%`);
  if (filters.minRiskReward > 0) out.push(`explicit user minimum Reward:Risk ${filters.minRiskReward}`);
  if (filters.enforceLiquidity) out.push('explicit user liquidity enforcement');
  if (filters.maxSpreadPct > 0) out.push(`explicit user max spread ${filters.maxSpreadPct}%`);
  if (filters.maxQuoteAgeSec > 0) out.push(`explicit user max quote age ${filters.maxQuoteAgeSec}s`);
  if (filters.minLegs > 1 || filters.maxLegs < 6) {
    out.push(`explicit user leg-count range ${filters.minLegs}-${filters.maxLegs}`);
  }
  if (filters.mode === 'manual' && filters.targetPriceLow !== null && filters.targetPriceHigh !== null) {
    out.push('explicit user manual target range');
  }
  return out;
}

function candidateKey(cand: CandidateBlueprint): string {
  const legs = cand.legs
    .map((l) => `${l.expiry}:${l.strike}${l.optionType}${l.action[0]}${l.lots}`)
    .sort()
    .join('|');
  return `${cand.family}|${legs}`;
}

/** Round-robin by family so a bounded budget never starves whole families. */
function pruneToBudget(
  candidates: CandidateBlueprint[],
  budget: number,
): { kept: CandidateBlueprint[]; prunedCount: number } {
  if (candidates.length <= budget) return { kept: candidates, prunedCount: 0 };
  const byFamily = new Map<StrategyFamilyId, CandidateBlueprint[]>();
  for (const c of candidates) {
    byFamily.set(c.family, [...(byFamily.get(c.family) ?? []), c]);
  }
  const queues = [...byFamily.values()];
  const kept: CandidateBlueprint[] = [];
  let progressed = true;
  while (kept.length < budget && progressed) {
    progressed = false;
    for (const q of queues) {
      if (kept.length >= budget) break;
      const next = q.shift();
      if (next) {
        kept.push(next);
        progressed = true;
      }
    }
  }
  return { kept, prunedCount: candidates.length - kept.length };
}

function validateCandidate(
  cand: CandidateBlueprint,
  market: UnderlyingMarketState,
  primaryExpiry: string,
  secondaryExpiry: string | null,
  forwardRef: number,
  nowMs: number,
  pricing: PricingConfig,
): string | null {
  if (cand.legs.length === 0) return 'no legs';
  const underlyings = new Set(cand.legs.map((l) => l.underlying.toUpperCase()));
  if (underlyings.size !== 1 || !underlyings.has(market.underlying.toUpperCase())) {
    return 'underlying mismatch';
  }
  for (const leg of cand.legs) {
    if (!Number.isFinite(leg.strike) || leg.strike <= 0) return 'invalid strike';
    if (!Number.isFinite(leg.lots) || leg.lots <= 0 || !Number.isInteger(leg.lots)) return 'invalid lots';
    if (!Number.isFinite(leg.lotSize) || leg.lotSize <= 0) return 'invalid lot size';
    if (!Number.isFinite(leg.entryPrice) || leg.entryPrice < 0) return 'invalid entry price';
    if (leg.expiry !== primaryExpiry && leg.expiry !== secondaryExpiry) return 'expiry mismatch';
    if (leg.bid != null && leg.ask != null && leg.ask < leg.bid) return 'crossed quote';
    const legFwd = leg.forwardPrice > 0 ? leg.forwardPrice : forwardRef;
    if (legFwd > 0) {
      const tLeg = Math.max(0, computeYearsToExpiry(leg.expiry, nowMs, pricing.dayCountBasis));
      const disc = Math.exp(-pricing.riskFreeRate * tLeg);
      const tol = Math.max(2, legFwd * 0.005);
      const intrinsic =
        disc *
        (leg.optionType === 'CE'
          ? Math.max(0, legFwd - leg.strike)
          : Math.max(0, leg.strike - legFwd));
      const upper = disc * (leg.optionType === 'CE' ? legFwd : leg.strike);
      if (leg.entryPrice < intrinsic - tol) return 'price below intrinsic (arbitrage/stale)';
      if (leg.entryPrice > upper + tol) return 'price above no-arbitrage bound';
    }
  }
  return null;
}

export function generateRankedStrategies(req: GenerationRequest): GenerationResult {
  const nowMs = req.nowMs ?? Date.now();
  const { market, filters, pricing, charges, margin } = req;
  const budget = Math.max(1, Math.floor(req.candidateBudget ?? filters.candidateBudget ?? 1200));
  const applied = explicitFilters(filters);
  const sortedExpiries = Object.keys(market.chains).sort();
  const primaryExp = filters.primaryExpiry && market.chains[filters.primaryExpiry]
    ? filters.primaryExpiry
    : market.selectedExpiry && market.chains[market.selectedExpiry]
      ? market.selectedExpiry
      : sortedExpiries[0];

  const bias = analyzeMarketBias(market, primaryExp);
  const empty = (notes: string[], gate?: FreshnessAssessment): GenerationResult => ({
    gate,
    bias,
    strategies: [],
    evaluatedCount: 0,
    enumeratedCount: 0,
    prunedCount: 0,
    dedupedCount: 0,
    invalidCount: 0,
    budget,
    filteredOutCount: 0,
    explicitFiltersApplied: applied,
    stale: false,
    winnerCategories: [],
    notes,
    generatedAt: nowMs,
  });
  if (!primaryExp) return empty([`No option chain loaded for ${market.underlying}.`]);

  const gate = assessFreshness(market, nowMs, filters.freshnessMaxAgeSec ?? 30, primaryExp);
  const identityReasons = gate.reasons.filter((r) => /mismatch|fusion|belongs to/i.test(r));
  if (identityReasons.length > 0) return empty(identityReasons, gate);
  const stale = !gate.ok;
  const staleReason = stale ? gate.reasons.join(' ') : undefined;

  const primary = market.chains[primaryExp];
  const secondaryExp =
    filters.secondaryExpiry && market.chains[filters.secondaryExpiry]
      ? filters.secondaryExpiry
      : sortedExpiries.find((e) => e > primaryExp) ?? null;
  const secondary = secondaryExp ? market.chains[secondaryExp] : null;
  const secondaryGate = secondaryExp
    ? assessFreshness(market, nowMs, filters.freshnessMaxAgeSec ?? 30, secondaryExp)
    : null;
  const spotRef = market.spotPrice?.value ?? primary.futurePrice;
  const fwdRef = primary.futurePrice > 0 ? primary.futurePrice : spotRef;
  const regime = classifyMarketRegime(market, [], primaryExp);

  const validCheck = (c: OptionContract): boolean => {
    if (!Number.isFinite(c.ltp) || c.ltp <= 0 || c.ltp < filters.minLtp) return false;
    if (!Number.isFinite(c.strike) || c.strike <= 0) return false;
    if (!Number.isFinite(c.lotSize) || c.lotSize <= 0) return false;
    if (c.underlying.toUpperCase() !== market.underlying.toUpperCase()) return false;
    if (filters.skipBlockedStrikes && c.isBlocked) return false;
    const sp = contractSpreadPct(c);
    if (sp !== null && filters.maxSpreadPct > 0 && sp > filters.maxSpreadPct) return false;
    const quoteTs = c.quoteUpdatedAt ?? c.updatedAt;
    if (filters.maxQuoteAgeSec > 0 && quoteTs > 0 && nowMs - quoteTs > filters.maxQuoteAgeSec * 1000) return false;
    if (filters.enforceLiquidity) {
      if (!c.isLiquid) return false;
      if (c.liquidityWarnings && c.liquidityWarnings.length > 0) return false;
      if (c.oi < filters.minOi) return false;
      if (c.volume < filters.minVolume) return false;
    }
    return true;
  };

  const smilesByExpiry: Record<string, ExpiryVolSmile> = {
    [primaryExp]: buildExpiryVolSmile(primary),
  };
  if (secondary && secondaryExp) {
    smilesByExpiry[secondaryExp] = buildExpiryVolSmile(secondary);
  }

  const activeFamilies: Set<StrategyFamilyId> =
    filters.enabledFamilies.length > 0
      ? new Set(filters.enabledFamilies)
      : new Set(STRATEGY_FAMILIES.map((f) => f.id));

  const enumerated = enumerateCandidates(primary, secondary, activeFamilies, 1, validCheck);
  const seen = new Set<string>();
  const deduped: CandidateBlueprint[] = [];
  let dedupedCount = 0;
  for (const cand of enumerated) {
    const key = candidateKey(cand);
    if (seen.has(key)) {
      dedupedCount += 1;
      continue;
    }
    seen.add(key);
    deduped.push(cand);
  }
  const { kept, prunedCount } = pruneToBudget(deduped, budget);

  let filteredOutCount = 0;
  let invalidCount = 0;
  const scored: RankedStrategy[] = [];

  for (const cand of kept) {
    if (cand.legs.length < filters.minLegs || cand.legs.length > filters.maxLegs) {
      filteredOutCount += 1;
      continue;
    }
    const invalid = validateCandidate(cand, market, primaryExp, secondaryExp, fwdRef, nowMs, pricing);
    if (invalid) {
      invalidCount += 1;
      continue;
    }

    const usesSecondary = Boolean(secondaryExp && cand.legs.some((l) => l.expiry === secondaryExp));
    const candStale = stale || Boolean(usesSecondary && secondaryGate && !secondaryGate.ok);
    const candStaleReason = candStale
      ? [
          ...(stale && staleReason ? [staleReason] : []),
          ...(usesSecondary && secondaryGate && !secondaryGate.ok ? secondaryGate.reasons : []),
        ].join(' ') || undefined
      : undefined;
    const candUpdatedAt = (() => {
      const tsPrimary = primary.updatedAt > 0 ? primary.updatedAt : undefined;
      if (usesSecondary && secondary && secondary.updatedAt > 0) {
        return tsPrimary !== undefined ? Math.min(tsPrimary, secondary.updatedAt) : secondary.updatedAt;
      }
      return tsPrimary;
    })();

    const analytics = analyzeStrategy(cand.legs, spotRef, fwdRef, market.isIndex, pricing, charges, margin, {
      nowMs,
      targetDateIso: filters.targetDateIso,
      targetIvShiftPts: filters.targetIvShiftPts,
      atmIvOverride: primary.atmIv,
      smilesByExpiry,
      curvePoints: 100,
      skipGreekCurve: true,
      dataUpdatedAt: candUpdatedAt,
      stale: candStale,
    });

    if (filters.maxLossCap !== null) {
      if (analytics.isUnlimitedLoss || (analytics.maxLoss !== null && analytics.maxLoss > filters.maxLossCap)) {
        filteredOutCount += 1;
        continue;
      }
    }
    if (filters.maxMarginCap !== null && analytics.margin.estimated > filters.maxMarginCap) {
      filteredOutCount += 1;
      continue;
    }
    if (analytics.popPct < filters.minPopPct) {
      filteredOutCount += 1;
      continue;
    }
    if (filters.minRiskReward > 0) {
      if (analytics.riskReward === null || analytics.riskReward < filters.minRiskReward) {
        filteredOutCount += 1;
        continue;
      }
    }
    if (filters.mode === 'manual' && filters.targetPriceLow !== null && filters.targetPriceHigh !== null) {
      const mid = 0.5 * (filters.targetPriceLow + filters.targetPriceHigh);
      const nearest = analytics.curve.reduce((best, p) =>
        Math.abs(p.spot - mid) < Math.abs(best.spot - mid) ? p : best,
      );
      if (nearest.targetNet <= 0 && nearest.expiryNet <= 0) {
        filteredOutCount += 1;
        continue;
      }
    }

    const id = `${market.underlying}-${cand.family}-${cand.legs
      .map((l) => `${l.expiry}:${l.strike}${l.optionType}${l.action[0]}${l.lots}`)
      .join('|')}`;
    const labels = [
      ...(cand.labels ?? []),
      ...(analytics.isUnlimitedLoss ? ['Undefined (unlimited) max loss'] : []),
      ...(analytics.isUnlimitedProfit ? ['Unbounded max profit'] : []),
      ...(candStale ? ['Stale data — excluded from winner categories'] : []),
      ...(analytics.quoteQuality === 'LTP_ONLY' ? ['Liquidity unverified (no bid/ask)'] : []),
      ...(analytics.ivSource === 'ASSUMED' ? ['Assumed IV'] : []),
    ];
    scored.push({
      id,
      name: cand.name,
      family: cand.family,
      category: cand.category,
      legs: cand.legs,
      analytics,
      score: {
        total: 0, pop: null, rewardRisk: null, expectedValue: null, roi: null,
        regimeFit: null, liquidity: null, historicalAccuracy: null, notes: [],
      },
      generatedAt: nowMs,
      rationale: `${cand.category} setup; ${regime.label.toLowerCase()}; POP ${analytics.popPct.toFixed(1)}% (${analytics.popModelLabel}).`,
      underlying: market.underlying,
      expiry: primaryExp,
      regimeLabel: regime.label,
      dataUpdatedAt: candUpdatedAt,
      stale: candStale,
      staleReason: candStaleReason,
      labels,
      regimeFitScore: regime.fitForFamily(cand.family, cand.category),
      historicalAccuracyScore: req.historicalAccuracyByFamily?.[cand.family] ?? null,
    });
  }

  const ranked = rankOpportunities(scored, filters.weights, {
    historicalAccuracyByFamily: req.historicalAccuracyByFamily,
  });
  const winnerCategories = selectWinnerCategories(ranked);
  const notes: string[] = [
    `Evaluated ${ranked.length} of ${enumerated.length} enumerated candidates (budget ${budget}, pruned ${prunedCount}, deduped ${dedupedCount}, invalid ${invalidCount}, explicit-filtered ${filteredOutCount}).`,
    ...(applied.length > 0
      ? [`Explicit user filters applied: ${applied.join('; ')}. Survivors: ${ranked.length}.`]
      : ['No max-loss/margin/POP/R:R/defined-risk exclusion applied.']),
    ...(stale ? [`Stale data labelled, not hidden: ${staleReason}`] : []),
    ...regime.caveats,
  ];

  return {
    gate,
    bias,
    regime,
    strategies: ranked.slice(0, Math.max(0, filters.maxResults)),
    evaluatedCount: ranked.length,
    enumeratedCount: enumerated.length,
    prunedCount,
    dedupedCount,
    invalidCount,
    budget,
    filteredOutCount,
    explicitFiltersApplied: applied,
    stale,
    staleReason,
    winnerCategories,
    notes,
    generatedAt: nowMs,
  };
}

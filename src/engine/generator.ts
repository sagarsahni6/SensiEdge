import type { OptionContract, UnderlyingMarketState } from '../types/market';
import type {
  ChargesConfig,
  GeneratorFilters,
  MarginConfig,
  MarketBiasReport,
  PricingConfig,
  RankedStrategy,
  ScoreBreakdown,
  StrategyFamilyId,
} from '../types/strategy';
import { analyzeMarketBias } from './bias';
import { analyzeStrategy } from './payoff';
import { enumerateCandidates } from './templates';
import { buildExpiryVolSmile, type ExpiryVolSmile } from './vol-surface';
import { assessFreshness, type FreshnessAssessment } from './freshness';
import { spreadPct as contractSpreadPct } from './executable-pricing';

export interface GenerationRequest {
  /** Journal-proven negative-expectancy family score penalties (n>=30 only). */
  familyScorePenalty?: Record<string, number>;
  market: UnderlyingMarketState;
  filters: GeneratorFilters;
  pricing: PricingConfig;
  charges: ChargesConfig;
  margin: MarginConfig;
  nowMs?: number;
}

export interface GenerationResult {
  gate?: FreshnessAssessment;
  bias: MarketBiasReport;
  strategies: RankedStrategy[];
  evaluatedCount: number;
  filteredOutCount: number;
  generatedAt: number;
}

function clamp(v: number, lo = 0, hi = 100): number {
  return Math.max(lo, Math.min(hi, v));
}

function computeScore(
  cand: ReturnType<typeof enumerateCandidates>[number],
  analytics: ReturnType<typeof analyzeStrategy>,
  bias: MarketBiasReport,
  filters: GeneratorFilters,
): ScoreBreakdown {
  const notes: string[] = [];

  // 1. POP score (0-100)
  const pop = clamp(analytics.popPct * 1.15);

  // 2. ROM / Expected Value quality
  const evNorm = analytics.margin.estimated > 0 ? (analytics.expectedValue / analytics.margin.estimated) * 100 : 0;
  const romPart = analytics.romPct !== null ? clamp(analytics.romPct * 2.2) : 55;
  const rrPart =
    analytics.riskReward !== null ? clamp(analytics.riskReward * 32) : analytics.isUnlimitedProfit ? 70 : 40;
  const romEv = clamp(romPart * 0.45 + rrPart * 0.35 + clamp(50 + evNorm * 8) * 0.2);

  // 3. OI Safety Score (short legs placed outside Call/Put OI walls)
  let oiSafety = 60;
  const shorts = cand.legs.filter((l) => l.action === 'SELL');
  if (shorts.length > 0 && (bias.callWallStrike !== null || bias.putWallStrike !== null)) {
    let wallScore = 0;
    for (const s of shorts) {
      if (s.optionType === 'CE' && bias.callWallStrike !== null) {
        if (s.strike >= bias.callWallStrike) {
          wallScore += 100;
          notes.push(`Short ${s.strike}CE ≥ Call Wall ${bias.callWallStrike}`);
        } else {
          const distPct = ((bias.callWallStrike - s.strike) / Math.max(1, bias.spot)) * 100;
          wallScore += clamp(80 - distPct * 22);
        }
      } else if (s.optionType === 'PE' && bias.putWallStrike !== null) {
        if (s.strike <= bias.putWallStrike) {
          wallScore += 100;
          notes.push(`Short ${s.strike}PE ≤ Put Wall ${bias.putWallStrike}`);
        } else {
          const distPct = ((s.strike - bias.putWallStrike) / Math.max(1, bias.spot)) * 100;
          wallScore += clamp(80 - distPct * 22);
        }
      } else {
        wallScore += 60;
      }
    }
    oiSafety = clamp(wallScore / shorts.length);
  }
  if (bias.maxPain !== null && analytics.breakevens.length >= 2) {
    const lo = Math.min(...analytics.breakevens);
    const hi = Math.max(...analytics.breakevens);
    if (bias.maxPain > lo && bias.maxPain < hi) {
      oiSafety = clamp(oiSafety + 12);
      notes.push(`Max Pain ${bias.maxPain} inside breakevens`);
    }
  }

  // 4. Greeks Quality aligned with IV regime
  let greeksQuality = 55;
  const theta = analytics.netGreeks.theta;
  const vega = analytics.netGreeks.vega;
  if (bias.volRegime === 'HIGH_IV') {
    if (theta > 0) greeksQuality += 22;
    if (vega < 0) greeksQuality += 18;
    if (theta > 0 && vega < 0) notes.push('Positive Theta & Short Vega fit High IVP');
  } else if (bias.volRegime === 'LOW_IV') {
    if (vega > 0) greeksQuality += 25;
    if (theta >= -150) greeksQuality += 12;
    if (vega > 0) notes.push('Long Vega fits Low IVP');
  } else {
    if (theta > 0) greeksQuality += 20;
    if (Math.abs(analytics.netGreeks.delta) < 12 * filters.lots) greeksQuality += 10;
  }
  // Directional alignment bonus
  const desiredDir = filters.mode === 'auto' ? bias.direction : filters.manualDirection;
  if (desiredDir === 'BULLISH' && (cand.category === 'BULLISH' || analytics.netGreeks.delta > 0)) {
    greeksQuality += 15;
  } else if (desiredDir === 'BEARISH' && (cand.category === 'BEARISH' || analytics.netGreeks.delta < 0)) {
    greeksQuality += 15;
  } else if (desiredDir === 'NEUTRAL' && cand.category === 'NEUTRAL') {
    greeksQuality += 15;
  }
  greeksQuality = clamp(greeksQuality);

  // 5. Liquidity & cost drag score
  const avgWarnings =
    cand.legs.reduce((s, l) => s + (l.warnings?.length ?? 0), 0) / Math.max(1, cand.legs.length);
  const chargeDragPct =
    analytics.maxProfit && analytics.maxProfit > 0
      ? (analytics.charges.total / analytics.maxProfit) * 100
      : 5;
  const avgSpread = analytics.execution?.avgSpreadPct ?? null;
  const spreadPenalty = avgSpread === null ? 6 : avgSpread * 2.2;
  if (avgSpread !== null && avgSpread > 5) notes.push(`Wide spreads avg ${avgSpread.toFixed(1)}% — entry quality ${analytics.execution?.grade}`);
  if (analytics.execution && analytics.execution.executableCoveragePct === 0) notes.push('LTP-priced: no bid/ask captured, verify spreads');
  const liquidityCost = clamp(100 - avgWarnings * 20 - chargeDragPct * 2.5 - spreadPenalty);

  const w = filters.weights;
  const wSum = w.pop + w.romEv + w.oiSafety + w.greeksQuality + w.liquidityCost || 1;
  const total =
    (pop * w.pop +
      romEv * w.romEv +
      oiSafety * w.oiSafety +
      greeksQuality * w.greeksQuality +
      liquidityCost * w.liquidityCost) /
    wSum;

  return {
    total: Math.round(total * 10) / 10,
    pop: Math.round(pop),
    romEv: Math.round(romEv),
    oiSafety: Math.round(oiSafety),
    greeksQuality: Math.round(greeksQuality),
    liquidityCost: Math.round(liquidityCost),
    notes: notes.slice(0, 3),
  };
}

export function generateRankedStrategies(req: GenerationRequest): GenerationResult {
  const nowMs = req.nowMs ?? Date.now();
  const { market, filters, pricing, charges, margin } = req;
  const sortedExpiries = Object.keys(market.chains).sort();
  const primaryExp = filters.primaryExpiry && market.chains[filters.primaryExpiry]
    ? filters.primaryExpiry
    : market.selectedExpiry && market.chains[market.selectedExpiry]
      ? market.selectedExpiry
      : sortedExpiries[0];

  const bias = analyzeMarketBias(market, primaryExp);
  if (!primaryExp) {
    return { bias, strategies: [], evaluatedCount: 0, filteredOutCount: 0, generatedAt: nowMs };
  }
  const gate = assessFreshness(market, nowMs, filters.freshnessMaxAgeSec ?? 30, primaryExp);
  if (!gate.ok) {
    return { gate, bias, strategies: [], evaluatedCount: 0, filteredOutCount: 0, generatedAt: nowMs };
  }

  const primary = market.chains[primaryExp];
  const secondaryExp =
    filters.secondaryExpiry && market.chains[filters.secondaryExpiry]
      ? filters.secondaryExpiry
      : sortedExpiries.find((e) => e > primaryExp) ?? null;
  const secondary = secondaryExp ? market.chains[secondaryExp] : null;
  const spotRef = market.spotPrice?.value ?? primary.futurePrice;
  const fwdRef = primary.futurePrice > 0 ? primary.futurePrice : spotRef;

  const validCheck = (c: OptionContract): boolean => {
    if (!Number.isFinite(c.ltp) || c.ltp < filters.minLtp) return false;
    const sp = contractSpreadPct(c);
    if (sp !== null && filters.maxSpreadPct > 0 && sp > filters.maxSpreadPct) return false;
    const quoteTs = c.quoteUpdatedAt ?? c.updatedAt;
    if (filters.maxQuoteAgeSec > 0 && quoteTs > 0 && nowMs - quoteTs > filters.maxQuoteAgeSec * 1000) return false;
    if (filters.skipBlockedStrikes && c.isBlocked) return false;
    if (filters.enforceLiquidity) {
      if (!c.isLiquid) return false;
      if (c.liquidityWarnings && c.liquidityWarnings.length > 0) return false;
      if (c.oi < filters.minOi) return false;
      if (c.volume < filters.minVolume) return false;
    }
    return true;
  };

  // Precompute smiles once per generation pass for fast Sticky-Delta & Implied-PDF scoring
  const smilesByExpiry: Record<string, ExpiryVolSmile> = {
    [primaryExp]: buildExpiryVolSmile(primary),
  };
  if (secondary && secondaryExp) {
    smilesByExpiry[secondaryExp] = buildExpiryVolSmile(secondary);
  }

  let activeFamilies: Set<StrategyFamilyId>;
  if (filters.enabledFamilies.length > 0) {
    activeFamilies = new Set(filters.enabledFamilies);
  } else {
    activeFamilies = new Set(bias.recommendedFamilies);
  }

  // Always construct strategies at base 1-lot scale (ratio/butterfly internals preserve 1:2 minimum unit)
  const lockedLots = 1;
  const candidates = enumerateCandidates(primary, secondary, activeFamilies, lockedLots, validCheck);
  let filteredOutCount = 0;
  const scored: RankedStrategy[] = [];

  for (const cand of candidates) {
    if (cand.legs.length < filters.minLegs || cand.legs.length > filters.maxLegs) {
      filteredOutCount += 1;
      continue;
    }

    const analytics = analyzeStrategy(cand.legs, spotRef, fwdRef, market.isIndex, pricing, charges, margin, {
      nowMs,
      targetDateIso: filters.targetDateIso,
      targetIvShiftPts: filters.targetIvShiftPts,
      atmIvOverride: primary.atmIv,
      smilesByExpiry,
      curvePoints: 100,
      skipGreekCurve: true,
    });

    // Hard constraints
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
      if (
        analytics.isUnlimitedLoss ||
        (analytics.riskReward !== null && analytics.riskReward < filters.minRiskReward)
      ) {
        filteredOutCount += 1;
        continue;
      }
    }

    // Manual target range filter: require positive P&L inside user's expected range midpoint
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

    const score = computeScore(cand, analytics, bias, filters);
    const penalty = req.familyScorePenalty?.[cand.family] ?? 0;
    if (penalty > 0) {
      score.total = Math.max(0, Math.round((score.total - penalty) * 10) / 10);
      score.notes = [`Journal demotion −${penalty.toFixed(0)} (proven negative expectancy)`, ...score.notes].slice(0, 3);
    }
    const id = `${cand.family}-${cand.legs.map((l) => `${l.expiry}:${l.strike}${l.optionType}${l.action[0]}${l.lots}`).join('|')}`;
    scored.push({
      id,
      name: cand.name,
      family: cand.family,
      category: cand.category,
      legs: cand.legs,
      analytics,
      score,
      generatedAt: nowMs,
      rationale: score.notes.join(' • ') || `${cand.category} setup matching ${bias.direction} / ${bias.volRegime.replace('_', ' ')}`,
    });
  }

  // Sort by composite score descending and deduplicate for diverse top results
  scored.sort((a, b) => b.score.total - a.score.total);
  const perFamilyCount = new Map<StrategyFamilyId, number>();
  const diverse: RankedStrategy[] = [];
  for (const s of scored) {
    const cnt = perFamilyCount.get(s.family) ?? 0;
    if (cnt >= 4) continue;
    perFamilyCount.set(s.family, cnt + 1);
    diverse.push(s);
    if (diverse.length >= filters.maxResults) break;
  }

  return {
    gate,
    bias,
    strategies: diverse,
    evaluatedCount: candidates.length,
    filteredOutCount,
    generatedAt: nowMs,
  };
}

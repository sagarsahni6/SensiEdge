import type { UnderlyingMarketState } from '../types/market';
import type { PricingConfig } from '../types/strategy';
import { analyzeMarketBias } from './bias';
import { computeDaysToExpiry } from './dte';
import { buildTermStructure } from './vol-surface';
import { getActiveEventFlags, type EventRiskFlag } from './watchlist';

export type EdgeArchetype =
  | 'HIGH_IV_SELLING'
  | 'LOW_IV_CALENDAR'
  | 'DIRECTIONAL_BREAKOUT'
  | 'EXPIRY_PIN'
  | 'NO_CLEAR_EDGE';

export interface OpportunityScore {
  symbol: string;
  isIndex: boolean;
  spot: number;
  expiry: string;
  dteDays: number;
  score: number | null; // 0-100, null when no archetype input is captured
  archetype: EdgeArchetype;
  direction: 'BULLISH' | 'BEARISH' | 'NEUTRAL' | 'VOLATILE';
  ivp: number | null;
  atmIvPct: number | null;
  termSlopePts: number | null;
  pcr: number | null;
  maxPain: number | null;
  callWall: number | null;
  putWall: number | null;
  skew25d: number | null;
  reasons: string[];
  warnings: string[];
  eventFlags: EventRiskFlag[];
  hasHighEventRisk: boolean;
  hasConflict: boolean;
  unavailableFactors: string[];
  caveats: string[];
  updatedAt: number;
}

function clamp(v: number, lo = 0, hi = 100): number {
  return Math.max(lo, Math.min(hi, v));
}

export function scoreUnderlyingOpportunity(
  market: UnderlyingMarketState,
  pricing: PricingConfig,
  eventFlags: EventRiskFlag[] = [],
  nowMs = Date.now(),
): OpportunityScore | null {
  const exp =
    market.selectedExpiry && market.chains[market.selectedExpiry]
      ? market.selectedExpiry
      : Object.keys(market.chains).sort()[0];
  const chain = exp ? market.chains[exp] : undefined;
  if (!exp || !chain) return null;

  const spot = market.spotPrice?.value ?? chain.futurePrice;
  if (!spot || spot <= 0) return null;

  const dteDays = Math.max(0, computeDaysToExpiry(exp, nowMs, pricing.dayCountBasis));
  const bias = analyzeMarketBias(market, exp);
  const term = buildTermStructure(market.chains, (e) => computeDaysToExpiry(e, nowMs, pricing.dayCountBasis));
  const activeEvents = getActiveEventFlags(market.underlying, eventFlags, nowMs, 5);
  const hasHighEventRisk = activeEvents.some((e) => e.severity === 'HIGH');

  const ivp = bias.ivp;
  const pcr = bias.pcr;
  const mp = bias.maxPain;
  const slope = term.slopePts;

  // Score each of the 4 opportunity archetypes independently
  // 1. High-IVP Selling Edge
  let sellScore: number | null = null;
  if (ivp !== null) {
    if (ivp >= 75) sellScore = 88;
    else if (ivp >= 60) sellScore = 76;
    else if (ivp >= 45) sellScore = 54;
    else sellScore = 30;
    if (bias.callWallStrike && bias.putWallStrike && bias.callWallStrike > spot && bias.putWallStrike < spot) {
      sellScore = clamp(sellScore + 10);
    }
  }

  // 2. Low-IVP Volatility / Calendar Edge
  let calScore: number | null = null;
  if (ivp !== null) {
    if (ivp <= 20) calScore = 84;
    else if (ivp <= 32) calScore = 72;
    else if (ivp <= 45) calScore = 52;
    else calScore = 30;
  }
  if (calScore !== null && slope !== null) {
    if (slope >= 2.0) calScore = clamp(calScore + 16);
    else if (slope >= 0.8) calScore = clamp(calScore + 10);
    else if (slope < -1.0) calScore = clamp(calScore - 15);
  }

  // 3. Directional Breakout / Momentum
  const hasExtremePcr = pcr !== null && (pcr >= 1.25 || pcr <= 0.68);
  const spotChg = market.spotChangePct?.value != null ? Math.abs(market.spotChangePct.value) : null;
  let dirScore: number | null = null;
  if (pcr !== null || spotChg !== null || bias.futuresBuildup !== 'UNKNOWN') {
    dirScore = 25;
    if (hasExtremePcr) dirScore += 28;
    if (bias.futuresBuildup === 'LONG_BUILDUP' || bias.futuresBuildup === 'SHORT_BUILDUP') dirScore += 20;
    if (spotChg !== null && spotChg >= 0.8) dirScore += 14;
    if (market.fiiDii?.fiiCashNet !== undefined && Math.abs(market.fiiDii.fiiCashNet) > 1000) {
      dirScore += 8;
    }
    dirScore = clamp(dirScore);
  }

  // 4. Expiry-Day Pin / Max-Pain Magnet
  let pinScore: number | null = null;
  if (dteDays <= 2.5 && mp !== null) {
    pinScore = 20;
    const mpDistPct = (Math.abs(spot - mp) / spot) * 100;
    if (dteDays <= 1.0 && mpDistPct <= 0.4) pinScore = 90;
    else if (mpDistPct <= 0.6) pinScore = 78;
    else if (mpDistPct <= 1.0) pinScore = 60;
    if (bias.callWallStrike && bias.putWallStrike && mp >= bias.putWallStrike && mp <= bias.callWallStrike) {
      pinScore = clamp(pinScore + 8);
    }
  }

  const archetypeScores: Array<{ id: EdgeArchetype; score: number | null }> = [
    { id: 'HIGH_IV_SELLING', score: sellScore },
    { id: 'LOW_IV_CALENDAR', score: calScore },
    { id: 'DIRECTIONAL_BREAKOUT', score: dirScore },
    { id: 'EXPIRY_PIN', score: pinScore },
  ];
  const rankedArchetypes = archetypeScores
    .filter((x): x is { id: EdgeArchetype; score: number } => x.score !== null)
    .sort((a, b) => b.score - a.score);
  const unavailableFactors = archetypeScores.filter((x) => x.score === null).map((x) => x.id);

  const winner = rankedArchetypes[0];
  const score: number | null = winner ? winner.score : null;
  const archetype: EdgeArchetype = winner && winner.score >= 50 ? winner.id : 'NO_CLEAR_EDGE';

  const reasons: string[] = [];
  const warnings: string[] = [];

  if (archetype === 'HIGH_IV_SELLING') {
    reasons.push(`Elevated IVP (${ivp?.toFixed(1) ?? '—'}) favors short premium & defined-risk condors.`);
  } else if (archetype === 'LOW_IV_CALENDAR') {
    reasons.push(
      `Low IVP (${ivp?.toFixed(1) ?? '—'})${slope !== null ? ` & term slope ${slope >= 0 ? '+' : ''}${slope.toFixed(1)}%` : ''} favors calendars/long vol.`,
    );
  } else if (archetype === 'DIRECTIONAL_BREAKOUT') {
    reasons.push(`PCR ${pcr?.toFixed(2) ?? '—'} & ${bias.direction} confluence favor directional spreads.`);
  } else if (archetype === 'EXPIRY_PIN') {
    reasons.push(`DTE ${dteDays.toFixed(1)}d & spot near Max Pain ${mp} favor pin/fly structures.`);
  } else {
    warnings.push('No dominant statistical edge across IVP, OI walls, or momentum.');
  }

  // Detect PCR vs OI-flow / Fut buildup conflict
  const oiFlow = bias.signals.find((s) => s.label === 'OI Chg Flow');
  const pcrSig = bias.signals.find((s) => s.label === 'PCR');
  const hasConflict = Boolean(
    oiFlow && pcrSig &&
      ((oiFlow.lean === 'BULL' && pcrSig.lean === 'BEAR') || (oiFlow.lean === 'BEAR' && pcrSig.lean === 'BULL')),
  );
  if (hasConflict) {
    warnings.push('Conflicting signals: PCR vs intraday OI flow disagree (labelled, not score-penalized).');
  }

  // Liquidity / warning penalty
  const allContracts = [...Object.values(chain.calls), ...Object.values(chain.puts)];
  const liquidCount = allContracts.filter((c) => c.isLiquid && !c.isBlocked && c.ltp >= 0.5).length;
  if (liquidCount < 10) {
    warnings.push(`Low option liquidity (${liquidCount} usable strikes).`);
  }
  if (hasHighEventRisk) {
    warnings.push(
      `High-impact event: ${activeEvents.map((e) => e.label).join(', ')} — context label only; no family is disabled.`,
    );
  }
  if (score === null) {
    warnings.push('Opportunity score unavailable: IVP/PCR/trend inputs not captured.');
  }

  return {
    symbol: market.underlying,
    isIndex: market.isIndex,
    spot,
    expiry: exp,
    dteDays,
    score: score === null ? null : Math.round(clamp(score)),
    archetype,
    direction: bias.direction,
    ivp,
    atmIvPct: bias.atmIvPct,
    termSlopePts: slope,
    pcr,
    maxPain: mp,
    callWall: bias.callWallStrike,
    putWall: bias.putWallStrike,
    skew25d: bias.ivSkew25d,
    reasons,
    warnings,
    eventFlags: activeEvents,
    hasHighEventRisk,
    hasConflict,
    unavailableFactors,
    caveats: [
      'Archetype score is a heuristic fit label, not a probability and not a ranking gate.',
      'PCR/Max Pain are open-interest calculations, not directional proof.',
    ],
    updatedAt: market.lastUpdatedAt || nowMs,
  };
}

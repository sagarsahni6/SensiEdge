import type { IntradaySnapshotRow, UnderlyingMarketState } from '../types/market';
import type {
  ChargesConfig,
  GeneratorFilters,
  MarginConfig,
  PricingConfig,
  RankedStrategy,
  StrategyFamilyId,
} from '../types/strategy';
import { predictGammaBlast, type GammaBlastReport } from './gamma-blast';
import { generateRankedStrategies } from './generator';
import { scoreUnderlyingOpportunity, type OpportunityScore } from './opportunity-ranker';
import { computePositionSizing, DEFAULT_SIZING_CONFIG, type PositionSizingResult, type SizingConfig } from './position-sizer';
import { DEFAULT_FREEZE_QTY_MAP } from './order-slice';
import { getActiveEventFlags, type EventRiskFlag } from './watchlist';
import { assessFreshness } from './freshness';
import { familyDemotions, type JournalEntry } from './journal';
import type { KillSwitchVerdict } from './risk-heat';

export type ProfileLabel =
  | 'BEST_OVERALL'
  | 'HIGH_POP_CONSERVATIVE'
  | 'MAX_ROM_AGGRESSIVE'
  | 'LOW_IV_HEDGE';

export interface StrategyExitPlan {
  style: 'CREDIT' | 'DEBIT' | 'CALENDAR';
  takeProfitLabel: string;
  takeProfitInr: number;
  stopLossLabel: string;
  stopLossInr: number;
  timeExitLabel: string;
  invalidationLabel: string;
}

export interface StrategyRecommendation {
  profile: ProfileLabel;
  profileTitle: string;
  strategy: RankedStrategy;
  sizing: PositionSizingResult;
  exitPlan: StrategyExitPlan;
  thesis: string[];
}

export interface AutoSuggestReport {
  verdict: 'HIGH_CONVICTION' | 'MODERATE' | 'NO_TRADE';
  verdictReasons: string[];
  focusedSymbol: string;
  opportunity: OpportunityScore | null;
  bestIndex: OpportunityScore | null;
  bestStock: OpportunityScore | null;
  allOpportunities: OpportunityScore[];
  recommendations: StrategyRecommendation[];
  gammaBlast: GammaBlastReport | null;
  macroNote: string | null;
  generatedAt: number;
}

const NAKED_SHORT_VOL_FAMILIES = new Set<StrategyFamilyId>([
  'short_straddle',
  'short_strangle',
  'call_ratio_spread',
  'put_ratio_spread',
  'jade_lizard',
  'reverse_jade_lizard',
]);

export function buildStrategyExitPlan(
  strategy: RankedStrategy,
  opp: OpportunityScore,
): StrategyExitPlan {
  const a = strategy.analytics;
  if (a.isMultiExpiry) {
    const debit = Math.max(1, Math.abs(Math.min(0, a.netPremium)));
    return {
      style: 'CALENDAR',
      takeProfitLabel: '30% of debit',
      takeProfitInr: Math.round(debit * 0.3),
      stopLossLabel: '35% of debit',
      stopLossInr: Math.round(debit * 0.35),
      timeExitLabel: `Close near-expiry (${a.evalExpiry}) by 15:00 IST`,
      invalidationLabel: a.breakevens.length >= 2
        ? `Spot exits ${Math.round(a.breakevens[0])}–${Math.round(a.breakevens[a.breakevens.length - 1])}`
        : 'IV crush > 3 pts on far leg',
    };
  }
  if (a.netPremium > 0) {
    const credit = a.netPremium;
    return {
      style: 'CREDIT',
      takeProfitLabel: '50% of credit',
      takeProfitInr: Math.round(credit * 0.5),
      stopLossLabel: '100% of credit (1× net credit loss)',
      stopLossInr: Math.round(credit),
      timeExitLabel: opp.dteDays <= 1 ? 'Exit expiry day by 15:00 IST' : 'Exit / review at DTE ≤ 1',
      invalidationLabel:
        opp.callWall && opp.putWall
          ? `Breach of Put Wall ${opp.putWall} or Call Wall ${opp.callWall}`
          : a.breakevens.length > 0
            ? `Spot crosses BE ${a.breakevens.map((b) => Math.round(b)).join(' / ')}`
            : 'Short strike tested',
    };
  }
  const debit = Math.max(1, Math.abs(a.netPremium));
  return {
    style: 'DEBIT',
    takeProfitLabel: '80% of debit',
    takeProfitInr: Math.round(debit * 0.8),
    stopLossLabel: '45% of debit',
    stopLossInr: Math.round(debit * 0.45),
    timeExitLabel: opp.dteDays <= 1 ? 'Exit expiry day by 14:45 IST' : 'Review if DTE drops < 2',
    invalidationLabel:
      opp.direction === 'BULLISH' && opp.putWall
        ? `Spot closes below Put Wall ${opp.putWall}`
        : opp.direction === 'BEARISH' && opp.callWall
          ? `Spot closes above Call Wall ${opp.callWall}`
          : a.breakevens.length > 0
            ? `Fails to hold BE ${Math.round(a.breakevens[0])}`
            : 'Momentum fades',
  };
}

function buildThesisBullets(
  strategy: RankedStrategy,
  opp: OpportunityScore,
  macroNote: string | null,
): string[] {
  const bullets: string[] = [];
  if (opp.reasons.length > 0) bullets.push(opp.reasons[0]);
  if (strategy.rationale) bullets.push(strategy.rationale);
  if (opp.callWall && opp.putWall) {
    bullets.push(`OI range anchored: Support ${opp.putWall} / Resistance ${opp.callWall}.`);
  }
  if (macroNote) bullets.push(macroNote);
  return bullets.slice(0, 4);
}

/**
 * Generates an executive "Auto-Suggest Best Index/Stock + Best Strategy" report
 * across all loaded/scanned underlyings, honoring NO-TRADE guardrails and Event Risk flags.
 */
export function buildAutoSuggestReport(
  underlyings: Record<string, UnderlyingMarketState>,
  focusedSymbolRaw: string | null,
  baseFilters: GeneratorFilters,
  pricing: PricingConfig,
  charges: ChargesConfig,
  margin: MarginConfig,
  sizingCfg: SizingConfig = DEFAULT_SIZING_CONFIG,
  eventFlags: EventRiskFlag[] = [],
  snapshotsBySymbol: Record<string, IntradaySnapshotRow[]> = {},
  freezeMap: Record<string, number> = DEFAULT_FREEZE_QTY_MAP,
  nowMs = Date.now(),
  journalEntries: JournalEntry[] = [],
  killSwitch: KillSwitchVerdict | null = null,
): AutoSuggestReport {
  const allOpportunities = Object.values(underlyings)
    .map((m) => scoreUnderlyingOpportunity(m, pricing, eventFlags, nowMs))
    .filter((x): x is OpportunityScore => x !== null)
    .sort((a, b) => b.score - a.score);

  const bestIndex = allOpportunities.find((o) => o.isIndex) ?? null;
  const bestStock = allOpportunities.find((o) => !o.isIndex) ?? null;
  const focusedSymbol =
    focusedSymbolRaw && underlyings[focusedSymbolRaw]
      ? focusedSymbolRaw
      : allOpportunities[0]?.symbol ?? '';

  const market = focusedSymbol ? underlyings[focusedSymbol] : undefined;
  const opportunity = allOpportunities.find((o) => o.symbol === focusedSymbol) ?? allOpportunities[0] ?? null;

  if (!market || !opportunity) {
    return {
      verdict: 'NO_TRADE',
      verdictReasons: ['No option chain loaded yet. Open Sensibull Option Chain or run the Universe Scanner.'],
      focusedSymbol,
      opportunity: null,
      bestIndex,
      bestStock,
      allOpportunities,
      recommendations: [],
      gammaBlast: null,
      macroNote: null,
      generatedAt: nowMs,
    };
  }

  if (killSwitch?.blocked) {
    return {
      verdict: 'NO_TRADE',
      verdictReasons: killSwitch.reasons,
      focusedSymbol,
      opportunity,
      bestIndex,
      bestStock,
      allOpportunities,
      recommendations: [],
      gammaBlast: null,
      macroNote: null,
      generatedAt: nowMs,
    };
  }

  // Macro FII/DII context if captured
  let macroNote: string | null = null;
  if (market.fiiDii) {
    const parts: string[] = [];
    if (market.fiiDii.fiiCashNet !== undefined) {
      parts.push(`FII Cash ${market.fiiDii.fiiCashNet >= 0 ? '+' : ''}₹${Math.round(market.fiiDii.fiiCashNet)}Cr`);
    }
    if (market.fiiDii.fiiIndexFutLongPct !== undefined) {
      parts.push(`FII Fut Long ${market.fiiDii.fiiIndexFutLongPct.toFixed(1)}%`);
    }
    if (parts.length > 0) macroNote = `Macro flow: ${parts.join(' • ')}`;
  }

  // Apply Event Risk Guard: strip naked short-vol on active HIGH-severity events
  const activeFlags = getActiveEventFlags(market.underlying, eventFlags, nowMs, 5);
  const blockNakedShortVol = activeFlags.some((f) => f.severity === 'HIGH' && f.skipNakedShortVol);

  const allowedFamilies = baseFilters.enabledFamilies.filter(
    (f) => !(blockNakedShortVol && NAKED_SHORT_VOL_FAMILIES.has(f)),
  );

  // Broad internal evaluation so all 4 profiles can pick from rich candidates
  const demotions = new Map<string, number>();
  for (const [fam, d] of familyDemotions(journalEntries)) demotions.set(fam, d.penalty);
  const scanRes = generateRankedStrategies({
    familyScorePenalty: Object.fromEntries(demotions),
    market,
    filters: {
      ...baseFilters,
      mode: 'auto',
      enabledFamilies: allowedFamilies,
      maxResults: 40,
      minPopPct: 0,
      minRiskReward: 0,
      maxLossCap: null,
      maxMarginCap: null,
    },
    pricing,
    charges,
    margin,
    nowMs,
  });

  // User risk caps are hard gates for recommendations (the broad scan above
  // only widens the candidate pool; it must not null the user's limits).
  const pool = scanRes.strategies.filter((s) => {
    const a = s.analytics;
    if (baseFilters.maxLossCap !== null && (a.isUnlimitedLoss || (a.maxLoss ?? Infinity) > baseFilters.maxLossCap)) return false;
    if (baseFilters.maxMarginCap !== null && a.margin.estimated > baseFilters.maxMarginCap) return false;
    if (a.popPct < baseFilters.minPopPct) return false;
    if (baseFilters.minRiskReward > 0 && (a.isUnlimitedLoss || (a.riskReward !== null && a.riskReward < baseFilters.minRiskReward))) return false;
    return true;
  });
  const gammaBlast = predictGammaBlast(market, snapshotsBySymbol[market.underlying] ?? [], pricing, charges, margin, {
    nowMs,
  });

  const pickedIds = new Set<string>();
  const recommendations: StrategyRecommendation[] = [];

  const pushProfile = (profile: ProfileLabel, profileTitle: string, candidate: RankedStrategy | undefined) => {
    if (!candidate) return;
    pickedIds.add(candidate.id);
    recommendations.push({
      profile,
      profileTitle,
      strategy: candidate,
      sizing: computePositionSizing(candidate.legs, candidate.analytics, sizingCfg, freezeMap),
      exitPlan: buildStrategyExitPlan(candidate, opportunity),
      thesis: buildThesisBullets(candidate, opportunity, macroNote),
    });
  };

  // 1. Best Overall
  pushProfile('BEST_OVERALL', 'Best Overall', pool[0]);

  // 2. High-POP Conservative (defined-risk, highest POP)
  const conservative = [...pool]
    .filter((s) => !pickedIds.has(s.id) && !s.analytics.isUnlimitedLoss && s.analytics.expectedValue >= -0.01 * Math.max(1, s.analytics.margin.estimated))
    .sort((a, b) => b.analytics.popPct - a.analytics.popPct)[0];
  pushProfile('HIGH_POP_CONSERVATIVE', 'High-POP Conservative', conservative);

  // 3. Max-ROM Aggressive (highest ROM / EV)
  const aggressive = [...pool]
    .filter((s) => !pickedIds.has(s.id) && !s.analytics.isUnlimitedLoss && s.analytics.expectedValue >= -0.01 * Math.max(1, s.analytics.margin.estimated) && s.analytics.romPct !== null && Number.isFinite(s.analytics.romPct))
    .sort((a, b) => (b.analytics.romPct ?? 0) - (a.analytics.romPct ?? 0))[0];
  pushProfile('MAX_ROM_AGGRESSIVE', 'Max-ROM Aggressive', aggressive);

  // 4. Low-IV / Hedge (positive Vega or multi-expiry or debit)
  const hedge = [...pool]
    .filter((s) => !pickedIds.has(s.id) && (s.analytics.netGreeks.vega > 0 || s.analytics.isMultiExpiry || s.analytics.netPremium < 0))
    .sort((a, b) => b.score.total - a.score.total)[0];
  pushProfile('LOW_IV_HEDGE', 'Low-IV / Hedge', hedge);

  const freshness = assessFreshness(market, nowMs, baseFilters.freshnessMaxAgeSec ?? 30);
  // NO-TRADE Safety Gate (< 55/100 score, conflict/illiquidity warnings, or zero valid candidates)
  const verdictReasons: string[] = [...opportunity.warnings, ...freshness.warnings];
  let verdict: AutoSuggestReport['verdict'] = 'HIGH_CONVICTION';
  if (!freshness.ok || recommendations.length === 0 || opportunity.score < 55) {
    verdict = 'NO_TRADE';
    if (!freshness.ok) verdictReasons.unshift(...freshness.reasons.map((r) => `Freshness gate: ${r}`));
    if (opportunity.score < 55) {
      verdictReasons.unshift(`Opportunity score (${opportunity.score}/100) is below the 55 safety threshold.`);
    }
    if (recommendations.length === 0) {
      verdictReasons.unshift('No liquid strategies survived filters / event-risk guards.');
    }
  } else if (opportunity.score < 72 || opportunity.hasConflict || opportunity.hasHighEventRisk) {
    verdict = 'MODERATE';
  }

  return {
    verdict,
    verdictReasons,
    focusedSymbol: market.underlying,
    opportunity,
    bestIndex,
    bestStock,
    allOpportunities,
    // NO-TRADE means no actionable cards: never render green Build buttons
    // under a NO-TRADE verdict.
    recommendations: verdict === 'NO_TRADE' ? [] : recommendations,
    gammaBlast,
    macroNote,
    generatedAt: nowMs,
  };
}

import type { IntradaySnapshotRow, UnderlyingMarketState } from '../types/market';
import type {
  ChargesConfig,
  GeneratorFilters,
  MarginConfig,
  PricingConfig,
  RankedStrategy,
} from '../types/strategy';
import { predictGammaBlast, type GammaBlastReport } from './gamma-blast';
import { generateRankedStrategies } from './generator';
import { scoreUnderlyingOpportunity, type OpportunityScore } from './opportunity-ranker';
import { getActiveEventFlags, type EventRiskFlag } from './watchlist';
import { assessFreshness } from './freshness';
import { historicalAccuracyByFamily, type JournalEntry } from './journal';
import { classifyMarketRegime, type MarketRegimeReport } from './market-intelligence';
import type { WinnerSelection } from './balanced-ranking';

/**
 * Decision-support advisor: ranked opportunities and independently
 * selected winner categories with reasons. It does not size positions,
 * plan exits, strip families on events, or suppress candidates behind
 * a verdict. Regime and event context are labels/fit scores only.
 * Maximum loss is display-only; undefined risk is labelled.
 */

export interface StrategyRecommendation {
  category: string;
  profile: string;
  profileTitle: string;
  strategy: RankedStrategy;
  thesis: string[];
  labels: string[];
}

export interface AutoSuggestReport {
  status: 'RANKED' | 'STALE_LABELLED' | 'NO_DATA';
  /** Compatibility alias for status; never a suppression verdict. */
  verdict: 'RANKED' | 'STALE_LABELLED' | 'NO_DATA';
  reasons: string[];
  verdictReasons: string[];
  focusedSymbol: string;
  opportunity: OpportunityScore | null;
  bestIndex: OpportunityScore | null;
  bestStock: OpportunityScore | null;
  allOpportunities: OpportunityScore[];
  recommendations: StrategyRecommendation[];
  winnerCategories: WinnerSelection[];
  regime: MarketRegimeReport | null;
  gammaBlast: GammaBlastReport | null;
  macroNote: string | null;
  evaluatedCount: number;
  generatedAt: number;
}

function thesisFor(
  strategy: RankedStrategy,
  category: string,
  regime: MarketRegimeReport,
  eventLabels: string[],
  macroNote: string | null,
): string[] {
  const a = strategy.analytics;
  const bullets = [
    `${category}: balanced score ${strategy.score.total.toFixed(1)}/100, POP ${a.popPct.toFixed(1)}% (${a.popModelLabel}, confidence ${a.popConfidence}).`,
    `EV ₹${Math.round(a.expectedValue).toLocaleString('en-IN')} after modelled costs (risk-neutral); ROI ${a.roiPct === null ? 'unavailable' : `${a.roiPct.toFixed(1)}%`} on ${a.roiDenominatorLabel}; ${a.rewardRiskLabel}.`,
    `${regime.label} (uncertainty ${regime.uncertainty})${regime.reasons[0] ? `: ${regime.reasons[0]}` : ''}`,
    ...(strategy.labels ?? []),
    ...eventLabels,
    ...(macroNote ? [macroNote] : []),
  ];
  return [...new Set(bullets)].slice(0, 6);
}

export function buildAutoSuggestReport(
  underlyings: Record<string, UnderlyingMarketState>,
  focusedSymbolRaw: string | null,
  baseFilters: GeneratorFilters,
  pricing: PricingConfig,
  charges: ChargesConfig,
  margin: MarginConfig,
  _legacyIgnoredA?: unknown,
  eventFlags: EventRiskFlag[] = [],
  snapshotsBySymbol: Record<string, IntradaySnapshotRow[]> = {},
  _legacyIgnoredB?: unknown,
  nowMs = Date.now(),
  journalEntries: JournalEntry[] = [],
  _legacyIgnoredC?: unknown,
): AutoSuggestReport {
  void _legacyIgnoredA;
  void _legacyIgnoredB;
  void _legacyIgnoredC;
  const allOpportunities = Object.values(underlyings)
    .map((m) => scoreUnderlyingOpportunity(m, pricing, eventFlags, nowMs))
    .filter((x): x is OpportunityScore => x !== null)
    .sort((a, b) => (b.score ?? -1) - (a.score ?? -1));

  const bestIndex = allOpportunities.find((o) => o.isIndex) ?? null;
  const bestStock = allOpportunities.find((o) => !o.isIndex) ?? null;
  const focusedSymbol =
    focusedSymbolRaw && underlyings[focusedSymbolRaw]
      ? focusedSymbolRaw
      : allOpportunities[0]?.symbol ?? Object.keys(underlyings)[0] ?? '';
  const market = focusedSymbol ? underlyings[focusedSymbol] : undefined;
  const opportunity = allOpportunities.find((o) => o.symbol === focusedSymbol) ?? null;

  const base = {
    focusedSymbol,
    opportunity,
    bestIndex,
    bestStock,
    allOpportunities,
    generatedAt: nowMs,
  };

  if (!market || Object.keys(market.chains).length === 0) {
    const reasons = ['No option chain loaded yet. Open Sensibull Option Chain or run the Universe Scanner.'];
    return {
      ...base,
      status: 'NO_DATA',
      verdict: 'NO_DATA',
      reasons,
      verdictReasons: reasons,
      recommendations: [],
      winnerCategories: [],
      regime: null,
      gammaBlast: null,
      macroNote: null,
      evaluatedCount: 0,
    };
  }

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

  const activeFlags = getActiveEventFlags(market.underlying, eventFlags, nowMs, 5);
  const eventLabels = activeFlags.map(
    (f) => `Event within 5d: ${f.label} (${f.dateIso}, ${f.severity}) — context label only; no family excluded.`,
  );

  const history = historicalAccuracyByFamily(journalEntries);
  const scanRes = generateRankedStrategies({
    market,
    filters: { ...baseFilters, mode: 'auto', maxResults: Number.MAX_SAFE_INTEGER },
    pricing,
    charges,
    margin,
    nowMs,
    historicalAccuracyByFamily: history,
  });
  const symSnaps = snapshotsBySymbol[market.underlying] ?? [];
  const regime = symSnaps.length > 0
    ? classifyMarketRegime(market, symSnaps)
    : scanRes.regime ?? classifyMarketRegime(market, []);
  const gammaBlast = predictGammaBlast(
    market,
    symSnaps,
    pricing,
    charges,
    margin,
    { nowMs },
  );
  const freshness = assessFreshness(market, nowMs, baseFilters.freshnessMaxAgeSec ?? 30);

  const byId = new Map(scanRes.strategies.map((s) => [s.id, s]));
  const recommendations: StrategyRecommendation[] = [];
  const seen = new Set<string>();
  if (!scanRes.stale) {
    for (const winner of scanRes.winnerCategories) {
      const strategy = byId.get(winner.strategyId);
      if (!strategy || seen.has(strategy.id)) continue;
      seen.add(strategy.id);
      recommendations.push({
        category: winner.category,
        profile: winner.category,
        profileTitle: winner.category,
        strategy,
        thesis: thesisFor(strategy, winner.category, regime, eventLabels, macroNote),
        labels: strategy.labels ?? [],
      });
    }
  } else {
    // Stale candidates are shown labelled, never crowned as winners.
    for (const strategy of scanRes.strategies.slice(0, 4)) {
      recommendations.push({
        category: 'Stale-labelled candidate (excluded from winners)',
        profile: 'Stale-labelled candidate (excluded from winners)',
        profileTitle: 'Stale-labelled candidate (excluded from winners)',
        strategy,
        thesis: thesisFor(strategy, 'Stale-labelled candidate', regime, eventLabels, macroNote),
        labels: strategy.labels ?? [],
      });
    }
  }

  const reasons = [
    ...scanRes.notes,
    ...eventLabels,
    ...regime.conflictingSignals,
    ...(freshness.ok ? [] : freshness.reasons),
    ...(opportunity?.warnings ?? []),
  ];
  const status: AutoSuggestReport['status'] =
    scanRes.strategies.length === 0 ? 'NO_DATA' : scanRes.stale ? 'STALE_LABELLED' : 'RANKED';

  return {
    ...base,
    status,
    verdict: status,
    reasons,
    verdictReasons: reasons,
    recommendations,
    winnerCategories: scanRes.winnerCategories,
    regime,
    gammaBlast,
    macroNote,
    evaluatedCount: scanRes.evaluatedCount,
  };
}

import type { UnderlyingMarketState } from '../types/market';
import type {
  ChargesConfig,
  GeneratorFilters,
  MarginConfig,
  PricingConfig,
  RankedStrategy,
} from '../types/strategy';
import { assessFreshness } from './freshness';
import { generateRankedStrategies } from './generator';
import { rankOpportunities, selectWinnerCategories, type WinnerSelection } from './balanced-ranking';
import type { EventRiskFlag } from './watchlist';
import { getActiveEventFlags } from './watchlist';

/**
 * Cross-symbol ranking: one balanced composite over every evaluated
 * candidate from every symbol. No capital budget, defined-risk filter
 * or opportunity-score gate. Undefined risk is labelled and ranked;
 * stale candidates are returned separately, labelled, and excluded
 * from winner categories. Event flags are labels, not exclusions.
 */

export interface GlobalTopPick {
  symbol: string;
  underlying: string;
  expiry: string;
  isIndex: boolean;
  strategy: RankedStrategy;
  normScore: number;
  popPct: number;
  expectedValue: number;
  roiPct: number | null;
  roiDenominatorLabel: string;
  margin: number;
  executionLabel: string;
  chainAgeSec: number | null;
  winnerCategories: string[];
  stale: boolean;
  labels: string[];
}

export interface GlobalRankingResult {
  top: GlobalTopPick[];
  staleCandidates: GlobalTopPick[];
  winners: WinnerSelection[];
  skipped: Array<{ symbol: string; reason: string }>;
  scannedSymbols: number;
  evaluatedCandidates: number;
  note: string;
}

export function rankGlobalTopStrategies(args: {
  underlyings: Record<string, UnderlyingMarketState>;
  baseFilters: GeneratorFilters;
  pricing: PricingConfig;
  charges: ChargesConfig;
  margin: MarginConfig;
  eventFlags?: EventRiskFlag[];
  topN?: number;
  nowMs?: number;
  historicalAccuracyByFamily?: Record<string, number | null>;
  /** Legacy argument accepted and ignored: capital never gates ranking. */
  capital?: number;
  maxLossPctCapital?: number;
}): GlobalRankingResult {
  const nowMs = args.nowMs ?? Date.now();
  const skipped: Array<{ symbol: string; reason: string }> = [];
  const all: RankedStrategy[] = [];
  const ageBySymbol = new Map<string, number | null>();
  const indexBySymbol = new Map<string, boolean>();

  for (const market of Object.values(args.underlyings)) {
    const symbol = market.underlying;
    indexBySymbol.set(symbol, market.isIndex);
    if (Object.keys(market.chains).length === 0) {
      skipped.push({ symbol, reason: 'no chain captured yet' });
      continue;
    }
    const gate = assessFreshness(
      market,
      nowMs,
      args.baseFilters.freshnessMaxAgeSec ?? 30,
      args.baseFilters.primaryExpiry,
    );
    ageBySymbol.set(symbol, gate.chainAgeSec);
    const identityReasons = gate.reasons.filter((r) => /mismatch|fusion|belongs to/i.test(r));
    if (identityReasons.length > 0) {
      skipped.push({ symbol, reason: `invalid data: ${identityReasons[0]}` });
      continue;
    }
    // Lot size must come from captured contracts; unknown lot size would
    // corrupt every INR metric, so skip and label instead of guessing.
    const exp = gate.expiry ?? Object.keys(market.chains).sort()[0];
    const chain = exp ? market.chains[exp] : undefined;
    const sampleLot = chain
      ? [...Object.values(chain.calls), ...Object.values(chain.puts)].find((c) => c.lotSize > 0)?.lotSize
      : undefined;
    if (!sampleLot || sampleLot <= 0 || (!market.isIndex && sampleLot <= 1)) {
      skipped.push({ symbol, reason: 'lot size unknown from capture (not guessed)' });
      continue;
    }
    const gen = generateRankedStrategies({
      market,
      filters: { ...args.baseFilters, mode: 'auto', maxResults: Number.MAX_SAFE_INTEGER },
      pricing: args.pricing,
      charges: args.charges,
      margin: args.margin,
      nowMs,
      historicalAccuracyByFamily: args.historicalAccuracyByFamily,
    });
    const eventLabels = getActiveEventFlags(symbol, args.eventFlags ?? [], nowMs, 5).map(
      (f) => `Event within 5d: ${f.label} (${f.dateIso}, ${f.severity}) — label only, no family excluded`,
    );
    for (const s of gen.strategies) {
      all.push({ ...s, labels: [...(s.labels ?? []), ...eventLabels] });
    }
    if (gen.strategies.length === 0) {
      skipped.push({ symbol, reason: gen.notes[0] ?? 'no candidates evaluated' });
    }
  }

  const ranked = rankOpportunities(all, args.baseFilters.weights, {
    historicalAccuracyByFamily: args.historicalAccuracyByFamily,
  });
  const winners = selectWinnerCategories(ranked);
  const toPick = (strategy: RankedStrategy): GlobalTopPick => ({
    symbol: strategy.underlying,
    underlying: strategy.underlying,
    expiry: strategy.expiry,
    isIndex: indexBySymbol.get(strategy.underlying) ?? false,
    strategy,
    normScore: strategy.score.total,
    popPct: strategy.analytics.popPct,
    expectedValue: strategy.analytics.expectedValue,
    roiPct: strategy.analytics.roiPct,
    roiDenominatorLabel: strategy.analytics.roiDenominatorLabel,
    margin: strategy.analytics.margin.estimated,
    executionLabel: strategy.analytics.execution?.label ?? 'LTP-priced',
    chainAgeSec: ageBySymbol.get(strategy.underlying) ?? null,
    winnerCategories: strategy.winnerCategories ?? [],
    stale: Boolean(strategy.stale),
    labels: strategy.labels ?? [],
  });

  const fresh = ranked.filter((s) => !s.stale);
  const stale = ranked.filter((s) => s.stale);
  const top = fresh.slice(0, args.topN ?? 5).map(toPick);
  return {
    top,
    staleCandidates: stale.slice(0, args.topN ?? 5).map(toPick),
    winners,
    skipped,
    scannedSymbols: Object.keys(args.underlyings).length,
    evaluatedCandidates: ranked.length,
    note: top.length
      ? `Top ${top.length} of ${ranked.length} evaluated candidates across symbols by the balanced score (POP/R:R/EV/ROI/market-fit/liquidity/history). Undefined risk labelled, not excluded; stale candidates listed separately and excluded from winners.`
      : stale.length
        ? 'Only stale candidates are available; they are listed labelled and excluded from winner categories rather than hidden.'
        : 'No candidates evaluated yet. Open Sensibull Option Chain or run the scanner.',
  };
}

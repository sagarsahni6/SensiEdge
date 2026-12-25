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
import { scoreUnderlyingOpportunity } from './opportunity-ranker';
import type { EventRiskFlag } from './watchlist';

/**
 * Global Top Strategy ranking across ALL scanned indices + stocks
 * (scope addition). Normalised in capital terms; NO-TRADE gate
 * (opportunity <55 or stale) means no top pick from that symbol.
 */

export interface GlobalTopPick {
  symbol: string;
  isIndex: boolean;
  strategy: RankedStrategy;
  opportunityScore: number;
  archetype: string;
  /** Normalised 0-100 composite (see formula in code; labelled heuristic). */
  normScore: number;
  popPct: number;
  evMarginPct: number;
  maxLossPctCapital: number | null;
  maxProfitPctCapital: number | null;
  maxProfitPctMargin: number | null;
  margin: number;
  executionLabel: string;
  chainAgeSec: number | null;
}

export interface GlobalRankingResult {
  top: GlobalTopPick[];
  skipped: Array<{ symbol: string; reason: string }>;
  scannedSymbols: number;
  note: string;
}

function clamp(v: number, lo = 0, hi = 100): number {
  return Math.max(lo, Math.min(hi, v));
}

export function rankGlobalTopStrategies(args: {
  underlyings: Record<string, UnderlyingMarketState>;
  baseFilters: GeneratorFilters;
  pricing: PricingConfig;
  charges: ChargesConfig;
  margin: MarginConfig;
  capital: number;
  maxLossPctCapital?: number;
  eventFlags?: EventRiskFlag[];
  topN?: number;
  nowMs?: number;
}): GlobalRankingResult {
  const nowMs = args.nowMs ?? Date.now();
  const maxLossPct = args.maxLossPctCapital ?? 3;
  const maxLossBudget = (args.capital * maxLossPct) / 100;
  const picks: GlobalTopPick[] = [];
  const skipped: Array<{ symbol: string; reason: string }> = [];

  for (const market of Object.values(args.underlyings)) {
    const symbol = market.underlying;
    if (Object.keys(market.chains).length === 0) {
      skipped.push({ symbol, reason: 'no chain captured yet' });
      continue;
    }
    const gate = assessFreshness(market, nowMs, args.baseFilters.freshnessMaxAgeSec ?? 30);
    if (!gate.ok) {
      skipped.push({ symbol, reason: `stale/mismatch: ${gate.reasons[0]}` });
      continue;
    }
    const opp = scoreUnderlyingOpportunity(market, args.pricing, args.eventFlags ?? [], nowMs);
    if (!opp) {
      skipped.push({ symbol, reason: 'no opportunity score (missing spot/chain)' });
      continue;
    }
    if (opp.score < 55) {
      skipped.push({ symbol, reason: `NO-TRADE: opportunity ${opp.score}/100 < 55` });
      continue;
    }
    // Lot size must come from captured contracts; unknown (<=1 for a stock)
    // would corrupt margin/max-loss, so skip and label instead of guessing.
    const chain = market.chains[opp.expiry];
    const sampleLot = chain
      ? [...Object.values(chain.calls), ...Object.values(chain.puts)][0]?.lotSize
      : undefined;
    if (!market.isIndex && (!sampleLot || sampleLot <= 1)) {
      skipped.push({ symbol, reason: 'lot size unknown from capture (not guessed)' });
      continue;
    }
    const gen = generateRankedStrategies({
      market,
      filters: {
        ...args.baseFilters,
        mode: 'auto',
        maxResults: 8,
        maxLossCap: args.baseFilters.maxLossCap ?? maxLossBudget,
      },
      pricing: args.pricing,
      charges: args.charges,
      margin: args.margin,
      nowMs,
    });
    const defined = gen.strategies.filter(
      (s) => !s.analytics.isUnlimitedLoss && s.analytics.maxLoss !== null,
    );
    if (defined.length === 0) {
      skipped.push({ symbol, reason: 'no defined-risk strategy within caps' });
      continue;
    }
    const best = defined[0];
    const a = best.analytics;
    const evMarginPct = a.margin.estimated > 0 ? (a.expectedValue / a.margin.estimated) * 100 : 0;
    const execScore =
      a.execution?.avgSpreadPct === null || a.execution?.avgSpreadPct === undefined
        ? 45
        : clamp(100 - a.execution.avgSpreadPct * 6);
    const maxLossPctCapital = a.maxLoss === null ? null : (a.maxLoss / args.capital) * 100;
    const normScore = clamp(
      0.38 * best.score.total +
        0.24 * clamp(50 + evMarginPct * 4) +
        0.2 * a.popPct +
        0.18 * execScore -
        Math.max(0, (maxLossPctCapital ?? 0) - maxLossPct) * 4,
    );
    picks.push({
      symbol,
      isIndex: market.isIndex,
      strategy: best,
      opportunityScore: opp.score,
      archetype: opp.archetype,
      normScore: Math.round(normScore * 10) / 10,
      popPct: a.popPct,
      evMarginPct: Math.round(evMarginPct * 10) / 10,
      maxLossPctCapital,
      maxProfitPctCapital: a.maxProfit === null ? null : (a.maxProfit / args.capital) * 100,
      maxProfitPctMargin: a.romPct,
      margin: a.margin.estimated,
      executionLabel: a.execution?.label ?? 'LTP-priced',
      chainAgeSec: gate.chainAgeSec,
    });
  }

  picks.sort((x, y) => y.normScore - x.normScore);
  const top = picks.slice(0, args.topN ?? 5);
  return {
    top,
    skipped,
    scannedSymbols: Object.keys(args.underlyings).length,
    note: top.length
      ? `Top ${top.length} across ${picks.length} eligible symbol(s), normalised by EV/margin, POP, spread quality and max loss % of ₹${args.capital.toLocaleString('en-IN')} capital. Heuristic ranking — POP is risk-neutral, verify bid/ask.`
      : 'NO-TRADE: no symbol passed freshness + opportunity ≥55 + defined-risk caps. No top pick is shown rather than forcing one.',
  };
}

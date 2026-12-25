import type { UnderlyingMarketState } from '../types/market';
import type {
  ChargesConfig,
  GeneratorFilters,
  MarginConfig,
  PricingConfig,
  RankedStrategy,
} from '../types/strategy';
import { generateRankedStrategies } from './generator';

/**
 * Target-spec solver (Bundle A #4): capital, max loss % of capital,
 * target profit % of capital, POP floor. Defined-risk only. Shows the
 * Pareto frontier and, when the spec is infeasible at 1 base lot, the
 * closest feasible trade with its POP cost stated plainly.
 * Percentages are on CAPITAL; margin % shown alongside in UI.
 */

export interface TargetSpec {
  capital: number;
  maxLossPctCapital: number;
  targetProfitPctCapital: number;
  popFloorPct: number;
  expiry?: string | null;
}

export const DEFAULT_TARGET_SPEC: TargetSpec = {
  capital: 500_000,
  maxLossPctCapital: 3,
  targetProfitPctCapital: 8,
  popFloorPct: 20,
  expiry: null,
};

export interface SolverCandidate {
  strategy: RankedStrategy;
  /** Base lots required (1 = current 1-base-lot lock; >1 is shown, not auto-applied). */
  lotsNeeded: number;
  maxLossPctCapital: number;
  maxProfitPctCapital: number | null;
  maxProfitPctMargin: number | null;
  popPct: number;
  meetsSpec: boolean;
  shortfall: string[];
}

export interface TargetSolverResult {
  spec: TargetSpec;
  feasible: SolverCandidate[];
  pareto: SolverCandidate[];
  closest: SolverCandidate | null;
  evaluatedCount: number;
  note: string;
}

function toCandidate(s: RankedStrategy, spec: TargetSpec): SolverCandidate | null {
  const a = s.analytics;
  if (a.isUnlimitedLoss || a.maxLoss === null || a.maxLoss <= 0) return null;
  const maxLossBudget = (spec.capital * spec.maxLossPctCapital) / 100;
  const targetProfit = (spec.capital * spec.targetProfitPctCapital) / 100;
  // Lots that reach target profit without breaching loss budget (integer).
  let lotsNeeded = 1;
  if (a.maxProfit !== null && a.maxProfit > 0 && a.maxProfit < targetProfit) {
    lotsNeeded = Math.ceil(targetProfit / a.maxProfit);
  }
  const scaledLoss = a.maxLoss * lotsNeeded;
  const scaledProfit = a.maxProfit === null ? null : a.maxProfit * lotsNeeded;
  const shortfall: string[] = [];
  if (scaledLoss > maxLossBudget)
    shortfall.push(
      `max loss ₹${Math.round(scaledLoss).toLocaleString('en-IN')} exceeds ${spec.maxLossPctCapital}% of capital (₹${Math.round(maxLossBudget).toLocaleString('en-IN')})`,
    );
  if (scaledProfit !== null && scaledProfit < targetProfit)
    shortfall.push(`max profit below ${spec.targetProfitPctCapital}% of capital target`);
  if (a.popPct < spec.popFloorPct)
    shortfall.push(`POP ${a.popPct.toFixed(0)}% below floor ${spec.popFloorPct}%`);
  if (lotsNeeded > 1) shortfall.push(`needs ${lotsNeeded} base lots (above 1-lot lock — manual decision)`);
  return {
    strategy: s,
    lotsNeeded,
    maxLossPctCapital: (scaledLoss / spec.capital) * 100,
    maxProfitPctCapital: scaledProfit === null ? null : (scaledProfit / spec.capital) * 100,
    maxProfitPctMargin:
      scaledProfit === null || a.margin.estimated <= 0
        ? null
        : (scaledProfit / (a.margin.estimated * lotsNeeded)) * 100,
    popPct: a.popPct,
    meetsSpec: shortfall.length === 0,
    shortfall,
  };
}

/** Non-dominated set on (POP up, profit% up, loss% down). */
export function paretoFrontier(cands: SolverCandidate[]): SolverCandidate[] {
  return cands.filter(
    (c) =>
      !cands.some(
        (o) =>
          o !== c &&
          o.popPct >= c.popPct &&
          (o.maxProfitPctCapital ?? Infinity) >= (c.maxProfitPctCapital ?? Infinity) &&
          o.maxLossPctCapital <= c.maxLossPctCapital &&
          (o.popPct > c.popPct ||
            (o.maxProfitPctCapital ?? 0) > (c.maxProfitPctCapital ?? 0) ||
            o.maxLossPctCapital < c.maxLossPctCapital),
      ),
  );
}

export function solveTargetSpec(args: {
  market: UnderlyingMarketState;
  baseFilters: GeneratorFilters;
  pricing: PricingConfig;
  charges: ChargesConfig;
  margin: MarginConfig;
  spec: TargetSpec;
  nowMs?: number;
}): TargetSolverResult {
  const { spec } = args;
  const gen = generateRankedStrategies({
    market: args.market,
    filters: {
      ...args.baseFilters,
      mode: 'auto',
      primaryExpiry: spec.expiry ?? args.baseFilters.primaryExpiry,
      maxResults: 60,
      minPopPct: 0,
      minRiskReward: 0,
      maxLossCap: null,
      maxMarginCap: null,
    },
    pricing: args.pricing,
    charges: args.charges,
    margin: args.margin,
    nowMs: args.nowMs,
  });
  if (gen.gate && !gen.gate.ok) {
    return {
      spec,
      feasible: [],
      pareto: [],
      closest: null,
      evaluatedCount: 0,
      note: `NO-TRADE — freshness gate: ${gen.gate.reasons.join(' ')}`,
    };
  }
  const cands = gen.strategies
    .map((s) => toCandidate(s, spec))
    .filter((c): c is SolverCandidate => c !== null);
  const feasible = cands
    .filter((c) => c.meetsSpec)
    .sort((a, b) => b.popPct - a.popPct || b.strategy.score.total - a.strategy.score.total);
  const pareto = paretoFrontier(cands).sort((a, b) => b.popPct - a.popPct).slice(0, 12);
  const closest =
    feasible[0] ??
    [...cands].sort((a, b) => {
      const score = (c: SolverCandidate) =>
        c.shortfall.length * 100 -
        Math.min(c.maxProfitPctCapital ?? 0, spec.targetProfitPctCapital) -
        c.popPct / 10 +
        Math.max(0, c.maxLossPctCapital - spec.maxLossPctCapital) * 5;
      return score(a) - score(b);
    })[0] ??
    null;
  const note = feasible.length
    ? `${feasible.length} defined-risk structure(s) meet −${spec.maxLossPctCapital}% / +${spec.targetProfitPctCapital}% on ₹${spec.capital.toLocaleString('en-IN')} capital at POP ≥ ${spec.popFloorPct}%. POP is risk-neutral, priced off executable/LTP as labelled.`
    : closest
      ? `No structure meets the full spec at 1 base lot. Closest: ${closest.strategy.name} — ${closest.shortfall.join('; ')}. Raising profit % on capital lowers POP; that trade-off is the cost, stated not hidden.`
      : 'No defined-risk candidates survived filters. NO-TRADE.';
  return { spec, feasible, pareto, closest, evaluatedCount: gen.evaluatedCount, note };
}

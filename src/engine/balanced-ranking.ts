import {
  DEFAULT_SCORE_WEIGHTS,
  type RankedStrategy,
  type ScoreBreakdown,
  type ScoreWeights,
} from '../types/strategy';

/**
 * Single balanced ranking used for single-symbol and cross-symbol lists.
 *
 * Factor definitions (each 0-100, or null = unavailable):
 * - pop: complete-payoff POP % directly.
 * - rewardRisk: finite max-profit/max-loss only, 100*rr/(rr+1).
 *   Unbounded/undefined ratios are unavailable, never scored as infinity.
 * - expectedValue: distribution EV after costs as % of the ROI denominator,
 *   50 + 5*evPct (so +10% expected return scores 100, -10% scores 0).
 * - roi: maximum-profit ROI % on the same labelled denominator,
 *   100*roi/(roi+25) for roi>0. This is potential, distinct from EV
 *   (expectation); POP is probability, distinct from both. No other
 *   composite (OI/Greeks/charge-drag) is layered on top, so correlated
 *   quantities are counted only where the specified weights name them.
 * - regimeFit / liquidity / historicalAccuracy: supplied scores, or null.
 *
 * Missing factors are excluded and the remaining weights renormalized;
 * the breakdown labels what was unavailable. Nothing is fabricated.
 * Maximum loss is display-only here: undefined-risk candidates are
 * ranked and labelled, never excluded. Stale candidates stay in the
 * ranked list labelled, but are excluded from winner categories.
 */

export type ScoreFactorKey = keyof ScoreWeights;

export const SCORE_FACTOR_KEYS: ScoreFactorKey[] = [
  'pop',
  'rewardRisk',
  'expectedValue',
  'roi',
  'regimeFit',
  'liquidity',
  'historicalAccuracy',
];

export const WINNER_CATEGORIES = [
  'Best Overall',
  'Highest POP',
  'Best Reward-to-Risk',
  'Highest Expected Value',
  'Best ROI',
  'Best Market Fit',
  'Best Liquidity',
] as const;

export type WinnerCategory = (typeof WINNER_CATEGORIES)[number];

export interface WinnerSelection {
  category: WinnerCategory;
  strategyId: string;
  underlying: string;
  expiry: string;
  name: string;
  family: string;
  value: number;
  valueLabel: string;
}

export interface RankOpportunitiesOptions {
  regimeFitById?: Record<string, number | null>;
  historicalAccuracyById?: Record<string, number | null>;
  historicalAccuracyByFamily?: Record<string, number | null>;
}

function clamp(v: number, lo = 0, hi = 100): number {
  return Math.max(lo, Math.min(hi, v));
}

function finiteOrNull(v: number | null | undefined): number | null {
  return v !== null && v !== undefined && Number.isFinite(v) ? v : null;
}

/** Normalize arbitrary user weights to sum 100; invalid entries become 0. */
export function normalizeScoreWeights(weights?: Partial<ScoreWeights> | null): ScoreWeights {
  const raw = SCORE_FACTOR_KEYS.map((k) => {
    const v = weights?.[k];
    return v !== undefined && Number.isFinite(v) && v > 0 ? v : 0;
  });
  const sum = raw.reduce((a, b) => a + b, 0);
  if (sum <= 0) return { ...DEFAULT_SCORE_WEIGHTS };
  const out = {} as ScoreWeights;
  SCORE_FACTOR_KEYS.forEach((k, i) => {
    out[k] = Math.round((raw[i] / sum) * 10000) / 100;
  });
  return out;
}

export interface FactorInputs {
  regimeFitScore?: number | null;
  historicalAccuracyScore?: number | null;
}

/** Compute the seven factor scores for one candidate (null = unavailable). */
export function scoreOpportunityFactors(
  candidate: RankedStrategy,
  weights: Partial<ScoreWeights> | ScoreWeights = DEFAULT_SCORE_WEIGHTS,
  inputs: FactorInputs = {},
): ScoreBreakdown {
  const a = candidate.analytics;
  const notes: string[] = [];

  const pop = finiteOrNull(a.popPct) !== null ? clamp(a.popPct) : null;

  let rewardRisk: number | null = null;
  if (a.riskReward !== null && Number.isFinite(a.riskReward) && a.riskReward >= 0) {
    rewardRisk = clamp((100 * a.riskReward) / (a.riskReward + 1));
  } else {
    notes.push(`Reward:Risk factor unavailable (${a.rewardRiskLabel}).`);
  }

  let expectedValue: number | null = null;
  if (a.expectedRoiPct !== null && Number.isFinite(a.expectedRoiPct)) {
    expectedValue = clamp(50 + a.expectedRoiPct * 5);
  } else if (a.roiDenominator !== null && a.roiDenominator > 0 && Number.isFinite(a.expectedValue)) {
    expectedValue = clamp(50 + ((a.expectedValue / a.roiDenominator) * 100) * 5);
  } else {
    notes.push('EV factor unavailable (no ROI denominator to scale expected value).');
  }

  let roi: number | null = null;
  if (a.roiPct !== null && Number.isFinite(a.roiPct)) {
    roi = a.roiPct <= 0 ? 0 : clamp((100 * a.roiPct) / (a.roiPct + 25));
  } else {
    notes.push(
      a.isUnlimitedProfit
        ? 'ROI factor unavailable (unbounded max profit has no finite ROI).'
        : 'ROI factor unavailable (no labelled denominator).',
    );
  }

  const regimeFitRaw = inputs.regimeFitScore ?? candidate.regimeFitScore ?? null;
  const regimeFit = finiteOrNull(regimeFitRaw) !== null ? clamp(regimeFitRaw as number) : null;
  if (regimeFit === null) notes.push('Market-fit factor unavailable (regime unclear or not supplied).');

  const liquidity = finiteOrNull(a.liquidityScore) !== null ? clamp(a.liquidityScore as number) : null;
  if (liquidity === null) notes.push('Liquidity factor unavailable (insufficient quote/OI/volume data).');

  const histRaw = inputs.historicalAccuracyScore ?? candidate.historicalAccuracyScore ?? null;
  const historicalAccuracy = finiteOrNull(histRaw) !== null ? clamp(histRaw as number) : null;
  if (historicalAccuracy === null) {
    notes.push('Historical-accuracy factor unavailable (needs >=30 closed journal samples).');
  }

  const factors: Record<ScoreFactorKey, number | null> = {
    pop,
    rewardRisk,
    expectedValue,
    roi,
    regimeFit,
    liquidity,
    historicalAccuracy,
  };

  const normalized = normalizeScoreWeights(weights);
  const unavailableFactors = SCORE_FACTOR_KEYS.filter((k) => factors[k] === null);
  const availableWeight = SCORE_FACTOR_KEYS.reduce(
    (sum, k) => sum + (factors[k] === null ? 0 : normalized[k]),
    0,
  );

  let total = 0;
  const weightsUsed = {} as ScoreWeights;
  for (const k of SCORE_FACTOR_KEYS) {
    weightsUsed[k] =
      factors[k] === null || availableWeight <= 0
        ? 0
        : Math.round((normalized[k] / availableWeight) * 10000) / 100;
    if (factors[k] !== null && availableWeight > 0) {
      total += ((factors[k] as number) * normalized[k]) / availableWeight;
    }
  }
  if (unavailableFactors.length > 0) {
    notes.push(
      `Unavailable factor(s) excluded and weights renormalized: ${unavailableFactors.join(', ')}.`,
    );
  }
  if (a.isUnlimitedLoss) notes.push('Undefined (unlimited) max loss — labelled, ranked, not excluded.');
  if (candidate.stale) notes.push(`Stale data${candidate.staleReason ? `: ${candidate.staleReason}` : ''} — excluded from winner categories.`);

  const round = (v: number | null) => (v === null ? null : Math.round(v * 10) / 10);
  return {
    total: Math.round(total * 10) / 10,
    pop: round(pop),
    rewardRisk: round(rewardRisk),
    expectedValue: round(expectedValue),
    roi: round(roi),
    regimeFit: round(regimeFit),
    liquidity: round(liquidity),
    historicalAccuracy: round(historicalAccuracy),
    notes: notes.slice(0, 6),
    weightsUsed,
    unavailableFactors,
  };
}

const QUALITY_RANK: Record<string, number> = { HIGH: 3, MEDIUM: 2, LOW: 1, UNAVAILABLE: 0 };
const QUOTE_RANK: Record<string, number> = { EXECUTABLE: 3, PARTIAL: 2, LTP_ONLY: 1, UNAVAILABLE: 0 };

/** Tie-breakers: data quality -> model confidence -> quote quality -> expected net P&L. */
export function compareTieBreakers(x: RankedStrategy, y: RankedStrategy): number {
  const dq = (QUALITY_RANK[y.analytics.dataQuality] ?? 0) - (QUALITY_RANK[x.analytics.dataQuality] ?? 0);
  if (dq !== 0) return dq;
  const mc = (QUALITY_RANK[y.analytics.popConfidence] ?? 0) - (QUALITY_RANK[x.analytics.popConfidence] ?? 0);
  if (mc !== 0) return mc;
  const qq = (QUOTE_RANK[y.analytics.quoteQuality] ?? 0) - (QUOTE_RANK[x.analytics.quoteQuality] ?? 0);
  if (qq !== 0) return qq;
  return y.analytics.expectedValue - x.analytics.expectedValue;
}

export function candidateDedupeKey(c: RankedStrategy): string {
  const legs = c.legs
    .map((l) => `${l.expiry}:${l.strike}${l.optionType}${l.action[0]}${l.lots}`)
    .sort()
    .join('|');
  return `${c.underlying}|${c.expiry}|${c.family}|${legs}`;
}

export function dedupeCandidates(candidates: RankedStrategy[]): RankedStrategy[] {
  const seen = new Set<string>();
  const out: RankedStrategy[] = [];
  for (const c of candidates) {
    const key = candidateDedupeKey(c);
    if (seen.has(key)) continue;
    seen.add(key);
    out.push(c);
  }
  return out;
}

function pickWinner(
  pool: RankedStrategy[],
  valueOf: (c: RankedStrategy) => number | null,
): { candidate: RankedStrategy; value: number } | null {
  let best: { candidate: RankedStrategy; value: number } | null = null;
  for (const c of pool) {
    const v = valueOf(c);
    if (v === null || !Number.isFinite(v)) continue;
    if (
      best === null ||
      v > best.value + 1e-9 ||
      (Math.abs(v - best.value) <= 1e-9 && compareTieBreakers(c, best.candidate) < 0)
    ) {
      best = { candidate: c, value: v };
    }
  }
  return best;
}

/**
 * Select each winner category independently from the full eligible set
 * (deduped, stale excluded). Categories never consume each other: the
 * same strategy may legitimately win several, and a category winner is
 * never merely the next row of a truncated list.
 */
export function selectWinnerCategories(candidates: RankedStrategy[]): WinnerSelection[] {
  const pool = dedupeCandidates(candidates.filter((c) => !c.stale));
  const defs: Array<{
    category: WinnerCategory;
    valueOf: (c: RankedStrategy) => number | null;
    label: (c: RankedStrategy, v: number) => string;
  }> = [
    {
      category: 'Best Overall',
      valueOf: (c) => c.score.total,
      label: (_c, v) => `Balanced score ${v.toFixed(1)}/100`,
    },
    {
      category: 'Highest POP',
      valueOf: (c) => c.analytics.popPct,
      label: (c, v) => `POP ${v.toFixed(1)}% (${c.analytics.popModelLabel})`,
    },
    {
      category: 'Best Reward-to-Risk',
      valueOf: (c) => c.analytics.riskReward,
      label: (_c, v) => `Reward:Risk ${v.toFixed(2)} : 1 (finite max profit / max loss)`,
    },
    {
      category: 'Highest Expected Value',
      valueOf: (c) => c.analytics.expectedValue,
      label: (_c, v) => `Expected value ₹${Math.round(v).toLocaleString('en-IN')} (1 base lot, risk-neutral, after costs)`,
    },
    {
      category: 'Best ROI',
      valueOf: (c) => c.analytics.roiPct,
      label: (c, v) => `Max-profit ROI ${v.toFixed(1)}% on ${c.analytics.roiDenominatorLabel}`,
    },
    {
      category: 'Best Market Fit',
      valueOf: (c) => c.score.regimeFit,
      label: (c, v) => `Market fit ${v.toFixed(0)}/100${c.regimeLabel ? ` (${c.regimeLabel})` : ''}`,
    },
    {
      category: 'Best Liquidity',
      valueOf: (c) => c.analytics.liquidityScore,
      label: (_c, v) => `Liquidity score ${v.toFixed(0)}/100`,
    },
  ];
  const out: WinnerSelection[] = [];
  for (const def of defs) {
    const picked = pickWinner(pool, def.valueOf);
    if (!picked) continue;
    out.push({
      category: def.category,
      strategyId: picked.candidate.id,
      underlying: picked.candidate.underlying,
      expiry: picked.candidate.expiry,
      name: picked.candidate.name,
      family: picked.candidate.family,
      value: picked.value,
      valueLabel: def.label(picked.candidate, picked.value),
    });
  }
  return out;
}

/**
 * Score, dedupe, sort and tag winner categories. One composite across
 * all symbols: no capital, defined-risk or opportunity gate is applied.
 */
export function rankOpportunities(
  candidates: RankedStrategy[],
  weights: Partial<ScoreWeights> | ScoreWeights = DEFAULT_SCORE_WEIGHTS,
  opts: RankOpportunitiesOptions = {},
): RankedStrategy[] {
  const scored = dedupeCandidates(candidates).map((c) => {
    const regimeFitScore = opts.regimeFitById?.[c.id] ?? c.regimeFitScore ?? null;
    const historicalAccuracyScore =
      opts.historicalAccuracyById?.[c.id] ??
      opts.historicalAccuracyByFamily?.[c.family] ??
      c.historicalAccuracyScore ??
      null;
    const withFactors: RankedStrategy = { ...c, regimeFitScore, historicalAccuracyScore };
    return {
      ...withFactors,
      score: scoreOpportunityFactors(withFactors, weights, {
        regimeFitScore,
        historicalAccuracyScore,
      }),
    };
  });
  scored.sort((x, y) => {
    if (Math.abs(y.score.total - x.score.total) > 1e-9) return y.score.total - x.score.total;
    return compareTieBreakers(x, y);
  });
  const winners = selectWinnerCategories(scored);
  const tagsById = new Map<string, string[]>();
  for (const w of winners) {
    tagsById.set(w.strategyId, [...(tagsById.get(w.strategyId) ?? []), w.category]);
  }
  return scored.map((c) => ({ ...c, winnerCategories: tagsById.get(c.id) ?? [] }));
}

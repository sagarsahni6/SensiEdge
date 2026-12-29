import type { RankedStrategy, StrategyLeg } from '../../types/strategy';

/**
 * UI-side shared contracts for the production upgrade.
 *
 * These mirror the engine/scanner contracts being landed in parallel
 * (balanced ScoreWeights/ScoreBreakdown, enriched StrategyAnalytics /
 * RankedStrategy, scanner runtime status). They are defined here so the
 * UI can code to the new shape before src/types is updated by the
 * coordinator; fields the old engine does not emit yet are optional and
 * rendered as "unavailable", never fabricated.
 */

export interface ScoreWeights {
  pop: number;
  rewardRisk: number;
  expectedValue: number;
  roi: number;
  regimeFit: number;
  liquidity: number;
  historicalAccuracy: number;
}

export const DEFAULT_SCORE_WEIGHTS: ScoreWeights = {
  pop: 25,
  rewardRisk: 20,
  expectedValue: 20,
  roi: 10,
  regimeFit: 10,
  liquidity: 10,
  historicalAccuracy: 5,
};

export const WEIGHT_KEYS = [
  'pop',
  'rewardRisk',
  'expectedValue',
  'roi',
  'regimeFit',
  'liquidity',
  'historicalAccuracy',
] as const;
export type WeightKey = (typeof WEIGHT_KEYS)[number];

export const WEIGHT_LABELS: Record<WeightKey, string> = {
  pop: 'POP',
  rewardRisk: 'Reward:Risk',
  expectedValue: 'Expected Value',
  roi: 'ROI',
  regimeFit: 'Regime fit',
  liquidity: 'Liquidity',
  historicalAccuracy: 'Historical accuracy',
};

export const WEIGHT_PRESETS: Array<{ id: string; label: string; weights: ScoreWeights }> = [
  { id: 'balanced', label: 'Balanced (default)', weights: { ...DEFAULT_SCORE_WEIGHTS } },
  {
    id: 'probability',
    label: 'Probability first',
    weights: { pop: 45, rewardRisk: 10, expectedValue: 15, roi: 5, regimeFit: 10, liquidity: 10, historicalAccuracy: 5 },
  },
  {
    id: 'payoff',
    label: 'Payoff first',
    weights: { pop: 10, rewardRisk: 30, expectedValue: 30, roi: 15, regimeFit: 5, liquidity: 5, historicalAccuracy: 5 },
  },
  {
    id: 'liquidity',
    label: 'Liquidity / regime',
    weights: { pop: 20, rewardRisk: 10, expectedValue: 15, roi: 5, regimeFit: 25, liquidity: 20, historicalAccuracy: 5 },
  },
];

/** Factors are 0-100, or null when the underlying data is unavailable. */
export type ScoreFactors = Record<WeightKey, number | null>;

export interface ScoreBreakdown {
  total: number;
  pop: number | null;
  rewardRisk: number | null;
  expectedValue: number | null;
  roi: number | null;
  regimeFit: number | null;
  liquidity: number | null;
  historicalAccuracy: number | null;
  notes: string[];
  weightsUsed?: ScoreWeights;
  unavailableFactors?: WeightKey[];
}

/** New StrategyAnalytics fields (all optional until the engine emits them). */
export interface AnalyticsExtras {
  rewardRiskLabel?: string;
  roiPct?: number | null;
  expectedRoiPct?: number | null;
  roiDenominator?: number | null;
  roiDenominatorLabel?: string;
  popModelLabel?: string;
  popConfidence?: string | number | null;
  dataQuality?: string | number | null;
  popAssumptions?: string[];
  popLimitations?: string[];
  liquidityScore?: number | null;
  quoteQuality?: string | number | null;
  ivSource?: string;
}

export type EnrichedStrategy = RankedStrategy & {
  underlying?: string;
  expiry?: string;
  winnerCategories?: string[];
  regimeLabel?: string;
  dataUpdatedAt?: number;
  analytics: RankedStrategy['analytics'] & AnalyticsExtras;
  score: RankedStrategy['score'] & Partial<ScoreBreakdown>;
};

/** Scanner runtime contract (service-worker managed pool). */
export type ScannerState = 'idle' | 'running' | 'paused' | 'stopping' | 'error' | 'auth_required';
export interface ScannerSymbolStatus {
  symbol: string;
  state: 'pending' | 'scanning' | 'ok' | 'stale' | 'failed' | 'skipped' | 'unavailable';
  updatedAt?: number;
  nextRefreshAt?: number;
  reason?: string;
}
export interface ScannerManagedTab {
  tabId?: number;
  symbol?: string;
  kind?: string;
  url?: string;
}
export interface ScannerStatus {
  state: ScannerState;
  configuredCount: number;
  scannedCount: number;
  staleCount: number;
  failedCount: number;
  poolSize: number;
  managedTabs: ScannerManagedTab[];
  symbols: ScannerSymbolStatus[];
  startedAt?: number;
  lastRefreshAt?: number;
  nextRefreshAt?: number;
  message?: string;
}

export function clamp100(v: number): number {
  return Math.max(0, Math.min(100, v));
}

/** Clamp negatives/non-finite to 0 and scale so the weights sum to 100. */
export function normalizeWeights(w: Partial<ScoreWeights> | null | undefined): ScoreWeights {
  const raw = WEIGHT_KEYS.map((k) => {
    const v = w?.[k];
    return typeof v === 'number' && Number.isFinite(v) && v > 0 ? v : 0;
  });
  const sum = raw.reduce((a, b) => a + b, 0);
  if (sum <= 0) return { ...DEFAULT_SCORE_WEIGHTS };
  const out = {} as ScoreWeights;
  WEIGHT_KEYS.forEach((k, i) => {
    out[k] = Math.round((raw[i] / sum) * 1000) / 10;
  });
  return out;
}

export function weightsSum(w: Partial<ScoreWeights>): number {
  return WEIGHT_KEYS.reduce((a, k) => a + (Number.isFinite(w[k]) ? Math.max(0, w[k] as number) : 0), 0);
}

export function validateWeightInput(raw: string): { ok: boolean; value: number; error?: string } {
  if (raw.trim() === '') return { ok: false, value: 0, error: 'Enter a number 0–100.' };
  const v = Number(raw);
  if (!Number.isFinite(v)) return { ok: false, value: 0, error: 'Not a number.' };
  if (v < 0 || v > 100) return { ok: false, value: v, error: 'Weight must be 0–100.' };
  return { ok: true, value: v };
}

/**
 * Balanced score from factor scores. Unavailable (null) factors are
 * excluded and the remaining weights renormalised — never substituted
 * with an arbitrary value. Returns total 0 with all factors unavailable.
 */
export function balancedScore(factors: ScoreFactors, weights: ScoreWeights): ScoreBreakdown {
  const normalized = normalizeWeights(weights);
  const unavailable = WEIGHT_KEYS.filter((k) => factors[k] === null || !Number.isFinite(factors[k] as number));
  const available = WEIGHT_KEYS.filter((k) => !unavailable.includes(k));
  const weightTotal = available.reduce((a, k) => a + normalized[k], 0);
  const notes: string[] = [];
  let total = 0;
  if (weightTotal > 0) {
    total = available.reduce((a, k) => a + (clamp100(factors[k] as number) * normalized[k]) / weightTotal, 0);
  } else {
    notes.push('No score factors available; balanced score is not meaningful.');
  }
  if (unavailable.length > 0) {
    notes.push(
      `Unavailable factor(s): ${unavailable.map((k) => WEIGHT_LABELS[k]).join(', ')} — excluded, remaining weights renormalised.`,
    );
  }
  return {
    total: Math.round(total * 10) / 10,
    pop: factors.pop,
    rewardRisk: factors.rewardRisk,
    expectedValue: factors.expectedValue,
    roi: factors.roi,
    regimeFit: factors.regimeFit,
    liquidity: factors.liquidity,
    historicalAccuracy: factors.historicalAccuracy,
    notes,
    weightsUsed: normalized,
    unavailableFactors: unavailable,
  };
}

/**
 * Derive factor scores from a strategy. Engine-provided factors win;
 * otherwise only transparent transforms of displayed metrics are used,
 * and regime/history stay null (unavailable) rather than invented.
 */
export function deriveFactors(s: EnrichedStrategy): ScoreFactors {
  const a = s.analytics;
  const sc = s.score;
  const num = (v: unknown): number | null =>
    typeof v === 'number' && Number.isFinite(v) ? clamp100(v) : null;

  const pop = num(sc.pop) ?? num(a.popPct);

  let rewardRisk = num(sc.rewardRisk);
  if (rewardRisk === null && a.riskReward !== null && Number.isFinite(a.riskReward) && a.riskReward > 0) {
    rewardRisk = clamp100(50 + 35 * Math.log2(a.riskReward));
  }

  const denominator =
    a.roiDenominator ?? (a.maxLoss !== null && a.maxLoss > 0 ? a.maxLoss : a.margin.estimated > 0 ? a.margin.estimated : null);
  let expectedValue = num(sc.expectedValue);
  if (expectedValue === null && denominator !== null && denominator > 0) {
    expectedValue = clamp100(50 + (a.expectedValue / denominator) * 100 * 2.5);
  }

  let roi = num(sc.roi);
  const roiPct = a.roiPct ?? a.romPct;
  if (roi === null && roiPct !== null && roiPct !== undefined && Number.isFinite(roiPct)) {
    roi = clamp100(50 + roiPct * 1.5);
  }

  let liquidity = num(sc.liquidity) ?? num(a.liquidityScore);
  if (liquidity === null && a.execution && a.execution.avgSpreadPct !== null && a.execution.avgSpreadPct !== undefined) {
    liquidity = clamp100(100 - a.execution.avgSpreadPct * 6);
  }

  return {
    pop,
    rewardRisk,
    expectedValue,
    roi,
    regimeFit: num(sc.regimeFit),
    liquidity,
    historicalAccuracy: num(sc.historicalAccuracy),
  };
}

export interface OpportunityRow {
  /** Stable row id: symbol + strategy id. */
  id: string;
  symbol: string;
  strategy: EnrichedStrategy;
  expiry: string;
  regimeLabel: string;
  generatedAt: number;
  dataUpdatedAt: number | null;
  factors: ScoreFactors;
  breakdown: ScoreBreakdown;
  winnerCategories: string[];
  stale: boolean;
}

export function opportunityId(symbol: string, strategyId: string): string {
  return `${symbol}::${strategyId}`;
}

export function toOpportunityRow(
  symbol: string,
  strategy: EnrichedStrategy,
  weights: ScoreWeights,
  opts: { dataUpdatedAt?: number | null; regimeLabel?: string; nowMs?: number; freshnessMaxAgeSec?: number } = {},
): OpportunityRow {
  const factors = deriveFactors(strategy);
  const breakdown = balancedScore(factors, weights);
  const dataUpdatedAt = opts.dataUpdatedAt ?? strategy.dataUpdatedAt ?? null;
  const now = opts.nowMs ?? Date.now();
  const maxAgeMs = (opts.freshnessMaxAgeSec ?? 30) * 1000;
  return {
    id: opportunityId(symbol, strategy.id),
    symbol,
    strategy,
    expiry: strategy.expiry ?? strategy.analytics.evalExpiry,
    regimeLabel: opts.regimeLabel ?? strategy.regimeLabel ?? 'Unclear',
    generatedAt: strategy.generatedAt,
    dataUpdatedAt,
    factors,
    breakdown,
    winnerCategories: [...(strategy.winnerCategories ?? [])],
    stale: dataUpdatedAt === null ? true : now - dataUpdatedAt > maxAgeMs,
  };
}

/** Instant re-rank from cached metrics when weights change (no regeneration). */
export function rerankOpportunities(rows: OpportunityRow[], weights: ScoreWeights): OpportunityRow[] {
  return rows
    .map((r) => ({ ...r, breakdown: balancedScore(r.factors, weights) }))
    .sort(compareByBalanced);
}

export function compareByBalanced(a: OpportunityRow, b: OpportunityRow): number {
  if (b.breakdown.total !== a.breakdown.total) return b.breakdown.total - a.breakdown.total;
  const dq = dataQualityRank(b) - dataQualityRank(a);
  if (dq !== 0) return dq;
  const conf = (r: OpportunityRow) => ({ HIGH: 3, MEDIUM: 2, LOW: 1, UNAVAILABLE: 0 }[r.strategy.analytics.popConfidence] ?? 0);
  if (conf(b) !== conf(a)) return conf(b) - conf(a);
  const quote = (r: OpportunityRow) => ({ EXECUTABLE: 3, PARTIAL: 2, LTP_ONLY: 1, UNAVAILABLE: 0 }[r.strategy.analytics.quoteQuality] ?? 0);
  if (quote(b) !== quote(a)) return quote(b) - quote(a);
  return b.strategy.analytics.expectedValue - a.strategy.analytics.expectedValue;
}

function dataQualityRank(r: OpportunityRow): number {
  const dq = r.strategy.analytics.dataQuality;
  if (typeof dq === 'number') return dq;
  if (typeof dq === 'string') {
    const u = dq.toUpperCase();
    if (u.includes('HIGH') || u === 'A') return 3;
    if (u.includes('MED') || u === 'B') return 2;
    if (u.includes('LOW') || u === 'C') return 1;
  }
  return r.stale ? 0 : 1;
}

/** Dedupe by symbol + expiry + family + normalised legs, keeping the best balanced score. */
export function dedupeOpportunities(rows: OpportunityRow[]): OpportunityRow[] {
  const byKey = new Map<string, OpportunityRow>();
  for (const r of rows) {
    const legs = r.strategy.legs
      .map((l) => `${l.expiry}:${l.strike}${l.optionType}${l.action}${l.lots}`)
      .sort()
      .join('|');
    const key = `${r.symbol}|${r.expiry}|${r.strategy.family}|${legs}`;
    const prev = byKey.get(key);
    if (!prev || compareByBalanced(r, prev) < 0) byKey.set(key, r);
  }
  return [...byKey.values()];
}

export const WINNER_LABELS = [
  'Best Overall',
  'Highest POP',
  'Best Reward-to-Risk',
  'Highest EV',
  'Best ROI',
  'Best Market Fit',
  'Best Liquidity',
] as const;

/**
 * Winner categories selected independently from the full evaluated set.
 * A category with no eligible row (e.g. no finite R:R) is simply absent —
 * winners are never fabricated and there is no forced Top 5.
 */
export function assignWinnerCategories(rows: OpportunityRow[]): OpportunityRow[] {
  const pick = (
    label: string,
    value: (r: OpportunityRow) => number | null,
    into: Map<string, string[]>,
  ) => {
    let best: OpportunityRow | null = null;
    let bestVal = -Infinity;
    for (const r of rows) {
      if (r.stale) continue; // stale rows stay listed/labelled, never win a category
      const v = value(r);
      if (v === null || !Number.isFinite(v)) continue;
      if (v > bestVal || (v === bestVal && best !== null && compareByBalanced(r, best) < 0)) {
        best = r;
        bestVal = v;
      }
    }
    if (best) {
      const list = into.get(best.id) ?? [];
      if (!list.includes(label)) list.push(label);
      into.set(best.id, list);
    }
  };
  const map = new Map<string, string[]>();
  if (rows.length > 0) {
    pick('Best Overall', (r) => r.breakdown.total, map);
    pick('Highest POP', (r) => r.strategy.analytics.popPct, map);
    pick('Best Reward-to-Risk', (r) => r.strategy.analytics.riskReward, map);
    pick('Highest EV', (r) => r.strategy.analytics.expectedValue, map);
    pick('Best ROI', (r) => r.strategy.analytics.roiPct ?? r.strategy.analytics.romPct, map);
    pick('Best Market Fit', (r) => r.factors.regimeFit, map);
    pick('Best Liquidity', (r) => r.factors.liquidity, map);
  }
  return rows.map((r) => ({
    ...r,
    winnerCategories: r.stale ? [] : (map.get(r.id) ?? []),
  }));
}

export type OpportunitySortKey =
  | 'balanced'
  | 'pop'
  | 'rewardRisk'
  | 'expectedValue'
  | 'roi'
  | 'maxProfit'
  | 'maxLoss'
  | 'liquidity'
  | 'updated'
  | 'symbol';

export interface OpportunityFilters {
  query: string;
  symbol: string; // '' = all
  expiry: string; // '' = all
  category: string; // '' = all (strategy category)
  minPopPct: number;
  minBalanced: number;
  risk: 'all' | 'defined' | 'undefined';
  freshOnly: boolean;
  winnersOnly: boolean;
  sortKey: OpportunitySortKey;
  sortDir: 'desc' | 'asc';
}

export const DEFAULT_OPPORTUNITY_FILTERS: OpportunityFilters = {
  query: '',
  symbol: '',
  expiry: '',
  category: '',
  minPopPct: 0,
  minBalanced: 0,
  risk: 'all',
  freshOnly: false,
  winnersOnly: false,
  sortKey: 'balanced',
  sortDir: 'desc',
};

function sortValue(r: OpportunityRow, key: OpportunitySortKey): number | null {
  const a = r.strategy.analytics;
  switch (key) {
    case 'balanced': return r.breakdown.total;
    case 'pop': return a.popPct;
    case 'rewardRisk': return a.riskReward;
    case 'expectedValue': return a.expectedValue;
    case 'roi': return a.roiPct ?? a.romPct;
    case 'maxProfit': return a.isUnlimitedProfit ? null : a.maxProfit;
    case 'maxLoss': return a.isUnlimitedLoss ? null : a.maxLoss;
    case 'liquidity': return r.factors.liquidity;
    case 'updated': return r.dataUpdatedAt;
    case 'symbol': return null;
  }
}

export function filterSortOpportunities(
  rows: OpportunityRow[],
  f: OpportunityFilters,
): OpportunityRow[] {
  const q = f.query.trim().toUpperCase();
  const filtered = rows.filter((r) => {
    const a = r.strategy.analytics;
    if (q && !`${r.symbol} ${r.strategy.name} ${r.strategy.family}`.toUpperCase().includes(q)) return false;
    if (f.symbol && r.symbol !== f.symbol) return false;
    if (f.expiry && r.expiry !== f.expiry) return false;
    if (f.category && r.strategy.category !== f.category) return false;
    if (a.popPct < f.minPopPct) return false;
    if (r.breakdown.total < f.minBalanced) return false;
    if (f.risk === 'defined' && a.isUnlimitedLoss) return false;
    if (f.risk === 'undefined' && !a.isUnlimitedLoss) return false;
    if (f.freshOnly && r.stale) return false;
    if (f.winnersOnly && r.winnerCategories.length === 0) return false;
    return true;
  });
  const dir = f.sortDir === 'asc' ? 1 : -1;
  return filtered.sort((a, b) => {
    if (f.sortKey === 'symbol') return dir * a.symbol.localeCompare(b.symbol);
    const va = sortValue(a, f.sortKey);
    const vb = sortValue(b, f.sortKey);
    // Nulls (unavailable / unlimited) always sort last, never as infinity.
    if (va === null && vb === null) return compareByBalanced(a, b);
    if (va === null) return 1;
    if (vb === null) return -1;
    if (va !== vb) return dir * (va - vb);
    return compareByBalanced(a, b);
  });
}

/** Configured universe: deduped indices + stocks. Count is always derived. */
export function configuredSymbols(indices: string[], stocks: string[]): string[] {
  const seen = new Set<string>();
  const out: string[] = [];
  for (const raw of [...indices, ...stocks]) {
    const sym = raw.trim().toUpperCase();
    if (sym && !seen.has(sym)) {
      seen.add(sym);
      out.push(sym);
    }
  }
  return out;
}

export function parseSymbolList(raw: string): string[] {
  return configuredSymbols([], raw.split(/[,\n]/));
}

/** Saved opportunity snapshot (persisted; survives regeneration). */
export interface SavedOpportunity {
  id: string;
  savedAt: number;
  symbol: string;
  name: string;
  family: string;
  category: string;
  expiry: string;
  regimeLabel: string;
  legs: StrategyLeg[];
  metrics: {
    popPct: number;
    popModelLabel: string;
    rewardRisk: number | null;
    rewardRiskLabel: string;
    expectedValue: number;
    roiPct: number | null;
    roiDenominatorLabel: string;
    maxProfit: number | null;
    maxLoss: number | null;
    isUnlimitedProfit: boolean;
    isUnlimitedLoss: boolean;
    netPremium: number;
    marginEstimated: number;
    marginSource: string;
    breakevens: number[];
    liquidityScore: number | null;
    dataQuality: string;
  };
  breakdown: ScoreBreakdown;
  weights: ScoreWeights;
  winnerCategories: string[];
  assumptions: string[];
  limitations: string[];
  generatedAt: number;
  dataUpdatedAt: number | null;
  sourceAgeSec: number | null;
  rationale: string;
}

export function snapshotOpportunity(row: OpportunityRow, savedAt = Date.now()): SavedOpportunity {
  const a = row.strategy.analytics;
  return {
    id: `${row.id}@${savedAt}`,
    savedAt,
    symbol: row.symbol,
    name: row.strategy.name,
    family: row.strategy.family,
    category: row.strategy.category,
    expiry: row.expiry,
    regimeLabel: row.regimeLabel,
    legs: row.strategy.legs.map((l) => ({ ...l })),
    metrics: {
      popPct: a.popPct,
      popModelLabel: a.popModelLabel ?? a.popModel,
      rewardRisk: a.riskReward,
      rewardRiskLabel: a.rewardRiskLabel ?? rewardRiskLabel(row),
      expectedValue: a.expectedValue,
      roiPct: a.roiPct ?? a.romPct,
      roiDenominatorLabel: a.roiDenominatorLabel ?? (a.roiPct !== undefined ? 'defined max loss / margin estimate' : 'margin estimate (ROM)'),
      maxProfit: a.maxProfit,
      maxLoss: a.maxLoss,
      isUnlimitedProfit: a.isUnlimitedProfit,
      isUnlimitedLoss: a.isUnlimitedLoss,
      netPremium: a.netPremium,
      marginEstimated: a.margin.estimated,
      marginSource: a.margin.source,
      breakevens: [...a.breakevens],
      liquidityScore: row.factors.liquidity,
      dataQuality: a.dataQuality === undefined || a.dataQuality === null ? 'unavailable' : String(a.dataQuality),
    },
    breakdown: row.breakdown,
    weights: row.breakdown.weightsUsed ?? { ...DEFAULT_SCORE_WEIGHTS },
    winnerCategories: [...row.winnerCategories],
    assumptions: [...(a.popAssumptions ?? [])],
    limitations: [...(a.popLimitations ?? [])],
    generatedAt: row.generatedAt,
    dataUpdatedAt: row.dataUpdatedAt,
    sourceAgeSec: row.dataUpdatedAt === null ? null : Math.max(0, Math.round((savedAt - row.dataUpdatedAt) / 1000)),
    rationale: row.strategy.rationale,
  };
}

/** Human R:R label that never renders null as infinity. */
export function rewardRiskLabel(row: OpportunityRow): string {
  const a = row.strategy.analytics;
  if (a.rewardRiskLabel) return a.rewardRiskLabel;
  if (a.riskReward !== null && Number.isFinite(a.riskReward)) return a.riskReward.toFixed(2);
  if (a.isUnlimitedLoss) return 'Undefined (unlimited loss)';
  if (a.isUnlimitedProfit) return 'Unlimited profit / defined loss';
  return 'Unavailable';
}

/**
 * Compact R:R for dense table cells. The full meaning stays available via
 * rewardRiskLabel() (tooltip + opportunity detail); this only shortens the
 * cell so it never wraps per-character. Semantics are unchanged.
 */
export function compactRewardRiskLabel(row: OpportunityRow): string {
  const a = row.strategy.analytics;
  if (a.riskReward !== null && Number.isFinite(a.riskReward)) {
    return `${a.riskReward.toFixed(2)} : 1`;
  }
  if (a.isUnlimitedLoss) return 'Undefined';
  if (a.isUnlimitedProfit) return 'Unlimited';
  return '—';
}

export function toggleCompareSelection(
  current: string[],
  id: string,
  max = 4,
): { ids: string[]; error?: string } {
  if (current.includes(id)) return { ids: current.filter((x) => x !== id) };
  if (current.length >= max) return { ids: current, error: `Compare holds at most ${max} snapshots.` };
  return { ids: [...current, id] };
}

/** Absolute IST timestamp, e.g. "28 Dec 2026, 22:31:05 IST". */
export function formatIst(ts: number | null | undefined): string {
  if (!ts || !Number.isFinite(ts)) return 'unavailable';
  const parts = new Intl.DateTimeFormat('en-IN', {
    timeZone: 'Asia/Kolkata',
    day: '2-digit',
    month: 'short',
    year: 'numeric',
    hour: '2-digit',
    minute: '2-digit',
    second: '2-digit',
    hour12: false,
  }).format(new Date(ts));
  return `${parts} IST`;
}

export function ageLabel(ts: number | null | undefined, nowMs = Date.now()): string {
  if (!ts || !Number.isFinite(ts)) return 'age unavailable';
  const sec = Math.max(0, Math.round((nowMs - ts) / 1000));
  if (sec < 60) return `${sec}s ago`;
  const m = Math.floor(sec / 60);
  if (m < 60) return `${m}m ago`;
  const h = Math.floor(m / 60);
  if (h < 24) return `${h}h ${m % 60}m ago`;
  return `${Math.floor(h / 24)}d ago`;
}

export function timestampWithAge(ts: number | null | undefined, nowMs = Date.now()): string {
  if (!ts) return 'unavailable';
  return `${formatIst(ts)} (${ageLabel(ts, nowMs)})`;
}

function csvEscape(v: string | number | null | undefined): string {
  if (typeof v === 'number' && Number.isFinite(v)) return String(v);
  let s = v === null || v === undefined ? '' : String(v);
  const isPlainNumber = /^-?\d+(?:\.\d+)?$/.test(s);
  if (!isPlainNumber && /^[ \t\r]*[=+\-@\t\r]/.test(s)) s = `'${s}`;
  if (/[",\n\r]/.test(s)) return `"${s.replace(/"/g, '""')}"`;
  return s;
}

export const OPPORTUNITY_CSV_HEADERS = [
  'Rank', 'Symbol', 'Strategy', 'Family', 'Expiry', 'POPPct', 'POPModel',
  'RewardRisk', 'RewardRiskLabel', 'ExpectedValueINR', 'ROIPct', 'ROIDenominator',
  'BalancedScore', 'MaxProfitINR', 'MaxLossINR', 'UndefinedRisk', 'Regime',
  'LiquidityScore', 'DataQuality', 'WinnerCategories', 'GeneratedAtIST',
  'DataUpdatedAtIST', 'Stale', 'WeightsUsed',
] as const;

/** Opportunity-table CSV (decision-support export; no order fields). */
export function buildOpportunityCsv(rows: OpportunityRow[]): string {
  const lines = [OPPORTUNITY_CSV_HEADERS.join(',')];
  rows.forEach((r, i) => {
    const a = r.strategy.analytics;
    const w = r.breakdown.weightsUsed ?? DEFAULT_SCORE_WEIGHTS;
    lines.push(
      [
        i + 1,
        r.symbol,
        r.strategy.name,
        r.strategy.family,
        r.expiry,
        a.popPct.toFixed(1),
        a.popModelLabel ?? a.popModel,
        a.riskReward === null ? '' : a.riskReward.toFixed(3),
        rewardRiskLabel(r),
        Math.round(a.expectedValue),
        a.roiPct === null || a.roiPct === undefined ? (a.romPct === null ? '' : a.romPct.toFixed(2)) : a.roiPct.toFixed(2),
        a.roiDenominatorLabel ?? 'margin estimate (ROM)',
        r.breakdown.total.toFixed(1),
        a.isUnlimitedProfit ? 'Unlimited' : a.maxProfit === null ? '' : Math.round(a.maxProfit),
        a.isUnlimitedLoss ? 'Undefined (unlimited)' : a.maxLoss === null ? '' : Math.round(a.maxLoss),
        a.isUnlimitedLoss ? 'yes' : 'no',
        r.regimeLabel,
        r.factors.liquidity === null ? '' : r.factors.liquidity.toFixed(0),
        a.dataQuality === undefined || a.dataQuality === null ? 'unavailable' : String(a.dataQuality),
        r.winnerCategories.join('; '),
        formatIst(r.generatedAt),
        r.dataUpdatedAt === null ? '' : formatIst(r.dataUpdatedAt),
        r.stale ? 'stale' : 'fresh',
        WEIGHT_KEYS.map((k) => `${k}=${w[k]}`).join(';'),
      ]
        .map(csvEscape)
        .join(','),
    );
  });
  return lines.join('\n');
}

import type { RankedStrategy, StrategyFamilyId } from '../types/strategy';

/**
 * Expectancy journal & calibration. Pure stats here; persistence lives
 * in background/snapshot-db.ts. Historical accuracy feeds ranking only
 * at >=30 closed samples, shrunk toward neutral; below that the factor
 * is unavailable and renormalized, never a penalty or demotion.
 */

export type JournalOutcome = 'OPEN' | 'TP' | 'SL' | 'EXPIRY' | 'MANUAL';

export interface JournalEntry {
  id?: number;
  /** Dedupe key: symbol|family|legs signature|IST date. */
  key: string;
  ts: number;
  symbol: string;
  expiry: string;
  family: StrategyFamilyId;
  name: string;
  profile?: string;
  score: number;
  popPct: number;
  expectedValue: number;
  maxProfit: number | null;
  maxLoss: number | null;
  margin: number;
  netPremium: number;
  regime: string;
  ivp: number | null;
  spotAtEntry: number;
  legsJson: string;
  outcome: JournalOutcome;
  closedTs?: number;
  realisedPnl?: number;
  exitSpot?: number;
}

export function journalKey(symbol: string, strategy: RankedStrategy, ts: number): string {
  const day = new Date(ts + 5.5 * 3600_000).toISOString().slice(0, 10);
  const legs = strategy.legs
    .map((l) => `${l.expiry}:${l.strike}${l.optionType}${l.action[0]}${l.lots}`)
    .sort()
    .join('|');
  return `${symbol}|${strategy.family}|${legs}|${day}`;
}

export function entryFromRecommendation(args: {
  symbol: string;
  strategy: RankedStrategy;
  profile?: string;
  regime: string;
  ivp: number | null;
  spot: number;
  ts: number;
}): JournalEntry {
  const a = args.strategy.analytics;
  return {
    key: journalKey(args.symbol, args.strategy, args.ts),
    ts: args.ts,
    symbol: args.symbol,
    expiry: a.evalExpiry,
    family: args.strategy.family,
    name: args.strategy.name,
    profile: args.profile,
    score: args.strategy.score.total,
    popPct: a.popPct,
    expectedValue: Math.round(a.expectedValue),
    maxProfit: a.maxProfit === null ? null : Math.round(a.maxProfit),
    maxLoss: a.maxLoss === null ? null : Math.round(a.maxLoss),
    margin: Math.round(a.margin.estimated),
    netPremium: Math.round(a.netPremium),
    regime: args.regime,
    ivp: args.ivp,
    spotAtEntry: args.spot,
    legsJson: JSON.stringify(args.strategy.legs),
    outcome: 'OPEN',
  };
}

export interface ExpectancyBucket {
  label: string;
  n: number;
  wins: number;
  winRatePct: number | null;
  expectancyInr: number | null;
  totalPnl: number;
  avgPopPct: number | null;
  /** Realised win rate minus predicted POP (calibration error, pts). */
  calibrationErrorPts: number | null;
  /** Mean squared POP forecast error; null with no closed samples. */
  brierScore: number | null;
  sufficient: boolean;
}

function bucket(label: string, rows: JournalEntry[]): ExpectancyBucket {
  const closed = rows.filter((r) => r.outcome !== 'OPEN' && r.realisedPnl !== undefined);
  const wins = closed.filter((r) => (r.realisedPnl as number) > 0).length;
  const totalPnl = closed.reduce((s, r) => s + (r.realisedPnl as number), 0);
  const avgPop = closed.length ? closed.reduce((s, r) => s + r.popPct, 0) / closed.length : null;
  const winRate = closed.length ? (wins / closed.length) * 100 : null;
  return {
    label,
    n: closed.length,
    wins,
    winRatePct: winRate === null ? null : Math.round(winRate * 10) / 10,
    expectancyInr: closed.length ? Math.round(totalPnl / closed.length) : null,
    totalPnl: Math.round(totalPnl),
    avgPopPct: avgPop === null ? null : Math.round(avgPop * 10) / 10,
    calibrationErrorPts:
      winRate === null || avgPop === null ? null : Math.round((winRate - avgPop) * 10) / 10,
    brierScore:
      closed.length === 0
        ? null
        : Math.round(
            (closed.reduce(
              (sum, r) => sum + ((r.popPct / 100) - ((r.realisedPnl as number) > 0 ? 1 : 0)) ** 2,
              0,
            ) / closed.length) * 10000,
          ) / 10000,
    sufficient: closed.length >= 30,
  };
}

export interface JournalStats {
  overall: ExpectancyBucket;
  byFamily: ExpectancyBucket[];
  bySymbol: ExpectancyBucket[];
  byRegime: ExpectancyBucket[];
  byScoreBucket: ExpectancyBucket[];
  byPopBucket: ExpectancyBucket[];
  openCount: number;
  closedCount: number;
}

function groupBy(rows: JournalEntry[], keyFn: (r: JournalEntry) => string): ExpectancyBucket[] {
  const map = new Map<string, JournalEntry[]>();
  for (const r of rows) {
    const k = keyFn(r);
    map.set(k, [...(map.get(k) ?? []), r]);
  }
  return [...map.entries()]
    .map(([label, rs]) => bucket(label, rs))
    .sort((a, b) => b.n - a.n);
}

export function computeJournalStats(entries: JournalEntry[]): JournalStats {
  const closed = entries.filter((r) => r.outcome !== 'OPEN' && r.realisedPnl !== undefined);
  return {
    overall: bucket('All', entries),
    byFamily: groupBy(entries, (r) => r.family),
    bySymbol: groupBy(entries, (r) => r.symbol),
    byRegime: groupBy(entries, (r) => r.regime || 'UNKNOWN'),
    byScoreBucket: groupBy(entries, (r) =>
      r.score < 55 ? 'score <55' : r.score < 70 ? 'score 55-69' : r.score < 85 ? 'score 70-84' : 'score 85+',
    ),
    byPopBucket: groupBy(entries, (r) =>
      r.popPct < 35 ? 'POP <35%' : r.popPct < 55 ? 'POP 35-54%' : r.popPct < 75 ? 'POP 55-74%' : 'POP 75%+',
    ),
    openCount: entries.filter((r) => r.outcome === 'OPEN').length,
    closedCount: closed.length,
  };
}

export const HISTORY_MIN_SAMPLES = 30;

/**
 * Shrunk historical-accuracy score (0-100) for one bucket, or null when
 * fewer than 30 closed samples exist. Shrinkage n/(n+30) pulls small
 * samples toward the neutral 50; calibration error and expectancy sign
 * move the score. This is the ranking history factor, nothing else.
 */
export function historicalAccuracyScore(bucketStats: ExpectancyBucket): number | null {
  if (bucketStats.n < HISTORY_MIN_SAMPLES) return null;
  const shrink = bucketStats.n / (bucketStats.n + 30);
  const calibration = (bucketStats.calibrationErrorPts ?? 0) * shrink;
  const expectancySign =
    bucketStats.expectancyInr === null ? 0 : Math.sign(bucketStats.expectancyInr) * 10 * shrink;
  const brierPenalty =
    bucketStats.brierScore === null ? 0 : Math.max(0, (bucketStats.brierScore - 0.25) * 40) * shrink;
  return Math.max(0, Math.min(100, Math.round((50 + calibration + expectancySign - brierPenalty) * 10) / 10));
}

export function historicalAccuracyByFamily(
  entries: JournalEntry[],
): Record<string, number | null> {
  const out: Record<string, number | null> = {};
  for (const b of groupBy(entries, (r) => r.family)) {
    out[b.label] = historicalAccuracyScore(b);
  }
  return out;
}

export interface CalibrationReport {
  overall: ExpectancyBucket;
  byFamily: ExpectancyBucket[];
  bySymbol: ExpectancyBucket[];
  byRegime: ExpectancyBucket[];
  byPopBucket: ExpectancyBucket[];
  sufficient: boolean;
  note: string;
}

/** Predicted-vs-realized calibration: Brier, error, POP buckets, splits. */
export function calibrationReport(entries: JournalEntry[]): CalibrationReport {
  const stats = computeJournalStats(entries);
  return {
    overall: stats.overall,
    byFamily: stats.byFamily,
    bySymbol: stats.bySymbol,
    byRegime: stats.byRegime,
    byPopBucket: stats.byPopBucket,
    sufficient: stats.overall.sufficient,
    note: stats.overall.sufficient
      ? 'Calibration based on >=30 closed samples; still shrunk toward neutral in ranking.'
      : `Insufficient closed samples (${stats.closedCount}/30): calibration is descriptive only and does not feed ranking.`,
  };
}

/** Score a closed entry from realised P&L; outcome label from sign/thresholds. */
export function closeEntry(
  entry: JournalEntry,
  realisedPnl: number,
  outcome: Exclude<JournalOutcome, 'OPEN'>,
  closedTs: number,
  exitSpot?: number,
): JournalEntry {
  return { ...entry, outcome, realisedPnl: Math.round(realisedPnl), closedTs, exitSpot };
}

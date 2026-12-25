import type { RankedStrategy, StrategyFamilyId } from '../types/strategy';

/**
 * Expectancy journal & calibration (Bundle A #3). Pure stats here;
 * persistence lives in background/snapshot-db.ts (Dexie v3).
 * Demotion requires >= 30 closed samples — never on tiny n.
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
  };
}

export interface JournalStats {
  overall: ExpectancyBucket;
  byFamily: ExpectancyBucket[];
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
  const closed = entries.filter((r) => r.outcome !== 'OPEN');
  return {
    overall: bucket('All', entries),
    byFamily: groupBy(entries, (r) => r.family),
    byRegime: groupBy(entries, (r) => r.regime || 'UNKNOWN'),
    byScoreBucket: groupBy(entries, (r) =>
      r.score < 55 ? 'score <55' : r.score < 70 ? 'score 55-69' : r.score < 85 ? 'score 70-84' : 'score 85+',
    ),
    byPopBucket: groupBy(entries, (r) =>
      r.popPct < 35 ? 'POP <35%' : r.popPct < 55 ? 'POP 35-54%' : r.popPct < 75 ? 'POP 55-74%' : 'POP 75%+',
    ),
    openCount: entries.length - closed.length,
    closedCount: closed.length,
  };
}

export const DEMOTION_MIN_SAMPLES = 30;

/**
 * Families with proven negative expectancy (>=30 closed). Returns a
 * score penalty map; empty until evidence exists.
 */
export function familyDemotions(entries: JournalEntry[]): Map<StrategyFamilyId, { penalty: number; n: number; expectancyInr: number }> {
  const out = new Map<StrategyFamilyId, { penalty: number; n: number; expectancyInr: number }>();
  for (const b of groupBy(entries, (r) => r.family)) {
    if (b.n >= DEMOTION_MIN_SAMPLES && b.expectancyInr !== null && b.expectancyInr < 0) {
      out.set(b.label as StrategyFamilyId, {
        penalty: Math.min(25, 10 + Math.abs(b.expectancyInr) / 200),
        n: b.n,
        expectancyInr: b.expectancyInr,
      });
    }
  }
  return out;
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

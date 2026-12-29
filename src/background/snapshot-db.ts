import Dexie, { type Table } from 'dexie';
import type { IntradaySnapshotRow, SnapshotDeltaWindow, UnderlyingMarketState } from '../types/market';
import type { BlastSignalLogRow } from '../engine/gamma-blast';
import type { JournalEntry, JournalOutcome } from '../engine/journal';

const MAX_ROWS_PER_SYMBOL = 5000;
const RETENTION_MS = 4 * 86400_000; // ~4 calendar days (~3 trading sessions)
const MIN_CAPTURE_INTERVAL_MS = 60_000;

class SensiEdgeDatabase extends Dexie {
  snapshots!: Table<IntradaySnapshotRow, number>;
  blastSignals!: Table<BlastSignalLogRow, number>;
  journal!: Table<JournalEntry, number>;

  constructor() {
    super('sensiedge_db');
    this.version(1).stores({
      snapshots: '++id, [underlying+ts], underlying, ts',
    });
    this.version(2).stores({
      snapshots: '++id, [underlying+ts], underlying, ts',
      blastSignals: '++id, [underlying+ts], underlying, ts, evaluated',
    });
    this.version(3).stores({
      snapshots: '++id, [underlying+ts], underlying, ts',
      blastSignals: '++id, [underlying+ts], underlying, ts, evaluated',
      journal: '++id, &key, symbol, family, ts, outcome',
    });
  }
}

export const db = new SensiEdgeDatabase();

const lastBlastLogByKey = new Map<string, number>();

export async function logBlastSignal(row: BlastSignalLogRow): Promise<boolean> {
  if (row.phase === 'DORMANT' || row.phase === 'COILING') return false;
  if (!Number.isFinite(row.spotAtSignal) || row.spotAtSignal <= 0 || !Number.isFinite(row.ts)) return false;
  const key = `${row.underlying}|${row.phase}`;
  let last = lastBlastLogByKey.get(key) ?? 0;
  if (last === 0) {
    const latest = await db.blastSignals
      .where('[underlying+ts]')
      .between([row.underlying, 0], [row.underlying, Number.MAX_SAFE_INTEGER])
      .reverse()
      .filter((r) => r.phase === row.phase)
      .first();
    if (latest) {
      last = latest.ts;
      lastBlastLogByKey.set(key, last);
    }
  }
  if (row.ts < last || row.ts - last < 15 * 60_000) return false;
  lastBlastLogByKey.set(key, row.ts);
  await db.blastSignals.add({ ...row, evaluated: false });
  // Prune signal log older than 30 days so it cannot grow unbounded.
  await db.blastSignals.where('ts').below(row.ts - 30 * 86400_000).delete();
  return true;
}

export async function updateBlastOutcomes(underlying: string, currentSpot: number, nowMs = Date.now()): Promise<void> {
  const openRows = await db.blastSignals
    .where('underlying')
    .equals(underlying)
    .filter((r) => !r.evaluated)
    .toArray();
  for (const r of openRows) {
    if (!r.id) continue;
    const rawMove =
      r.direction === 'UP'
        ? currentSpot - r.spotAtSignal
        : r.direction === 'DOWN'
          ? r.spotAtSignal - currentSpot
          : Math.abs(currentSpot - r.spotAtSignal);
    const ageMs = nowMs - r.ts;
    // Only moves inside the 45m evaluation window count. A spot update
    // arriving after the window (or next session) must not convert a
    // miss into a hit; it simply closes the row as evaluated.
    const withinWindow = ageMs <= 45 * 60_000;
    const bestMove = withinWindow ? Math.max(r.maxFavMovePts ?? 0, rawMove) : (r.maxFavMovePts ?? 0);
    const hitTarget = r.projectedMovePts !== null && r.projectedMovePts > 0 && bestMove >= r.projectedMovePts * 0.5;
    if (hitTarget || ageMs >= 45 * 60_000) {
      await db.blastSignals.update(r.id, {
        maxFavMovePts: Math.round(bestMove),
        evaluated: true,
        hit: hitTarget,
      });
    } else if (bestMove > (r.maxFavMovePts ?? 0)) {
      await db.blastSignals.update(r.id, { maxFavMovePts: Math.round(bestMove) });
    }
  }
}

export async function getBlastSignalStats(underlying?: string, limit = 60): Promise<{
  rows: BlastSignalLogRow[];
  evaluatedCount: number;
  hits: number;
  hitRatePct: number | null;
}> {
  const all = underlying
    ? await db.blastSignals.where('[underlying+ts]').between([underlying, 0], [underlying, Number.MAX_SAFE_INTEGER]).toArray()
    : await db.blastSignals.orderBy('ts').toArray();
  const rows = all.slice(-limit).reverse();
  // TWO_SIDED signals can 'hit' either way; exclude them from the directional hit rate.
  const evalRows = all.filter((r) => r.evaluated && r.direction !== 'TWO_SIDED');
  const hits = evalRows.filter((r) => r.hit).length;
  return {
    rows,
    evaluatedCount: evalRows.length,
    hits,
    hitRatePct: evalRows.length > 0 ? Math.round((hits / evalRows.length) * 1000) / 10 : null,
  };
}

const lastSavedBySymbol = new Map<string, number>();

export async function recordMarketSnapshot(state: UnderlyingMarketState): Promise<void> {
  const spotTs = state.spotPrice?.updatedAt ?? 0;
  if (!spotTs || !Number.isFinite(spotTs)) return;
  const ts = spotTs;
  let prev = lastSavedBySymbol.get(state.underlying) ?? 0;
  if (prev === 0) {
    const latest = await db.snapshots
      .where('[underlying+ts]')
      .between([state.underlying, 0], [state.underlying, Number.MAX_SAFE_INTEGER])
      .last();
    if (latest) {
      prev = latest.ts;
      lastSavedBySymbol.set(state.underlying, prev);
    }
  }
  if (ts - prev < MIN_CAPTURE_INTERVAL_MS) return;

  const spot = state.spotPrice?.value ?? 0;
  if (!Number.isFinite(spot) || spot <= 0) return;

  const primaryExpiry = state.selectedExpiry ?? Object.keys(state.chains).sort()[0];
  const chain = primaryExpiry ? state.chains[primaryExpiry] : undefined;
  const fut = chain?.futurePrice || spot;

  let totalCallOi = state.metrics.totalCallOi?.value ?? 0;
  let totalPutOi = state.metrics.totalPutOi?.value ?? 0;
  let callOiChg = state.metrics.callOiChange?.value ?? 0;
  let putOiChg = state.metrics.putOiChange?.value ?? 0;
  let callWallStrike: number | null = null;
  let maxCallOi = -1;
  let putWallStrike: number | null = null;
  let maxPutOi = -1;

  if (chain) {
    let sumCe = 0;
    let sumPe = 0;
    let sumCeChg = 0;
    let sumPeChg = 0;
    for (const c of Object.values(chain.calls)) {
      sumCe += c.oi;
      sumCeChg += c.oiChange;
      if (c.oi > maxCallOi) {
        maxCallOi = c.oi;
        callWallStrike = c.strike;
      }
    }
    for (const p of Object.values(chain.puts)) {
      sumPe += p.oi;
      sumPeChg += p.oiChange;
      if (p.oi > maxPutOi) {
        maxPutOi = p.oi;
        putWallStrike = p.strike;
      }
    }
    if (totalCallOi === 0 && sumCe > 0) totalCallOi = sumCe;
    if (totalPutOi === 0 && sumPe > 0) totalPutOi = sumPe;
    if (callOiChg === 0 && sumCeChg !== 0) callOiChg = sumCeChg;
    if (putOiChg === 0 && sumPeChg !== 0) putOiChg = sumPeChg;
  }

  let atmStraddleLtp = state.metrics.atmStraddleLtp?.value ?? null;
  if (atmStraddleLtp === null && chain && chain.atmStrike > 0) {
    const ce = chain.calls[chain.atmStrike]?.ltp;
    const pe = chain.puts[chain.atmStrike]?.ltp;
    if (ce !== undefined && pe !== undefined && ce > 0 && pe > 0) atmStraddleLtp = ce + pe;
  }

  const pcr =
    state.metrics.pcr?.value ??
    (totalCallOi > 0 && totalPutOi > 0 ? totalPutOi / totalCallOi : null);

  const atmIv =
    state.metrics.optionIv?.value ??
    (chain?.atmIv !== null && chain?.atmIv !== undefined ? chain.atmIv * 100 : null);

  const row: IntradaySnapshotRow = {
    underlying: state.underlying,
    ts,
    spot,
    fut,
    vix: state.metrics.indiaVix?.value ?? null,
    atmIv,
    ivp: state.metrics.ivp?.value ?? null,
    pcr,
    maxPain: state.metrics.maxPain?.value ?? null,
    totalCallOi,
    totalPutOi,
    callOiChg,
    putOiChg,
    atmStraddleLtp,
    callWallStrike,
    putWallStrike,
  };

  lastSavedBySymbol.set(state.underlying, ts);
  await db.snapshots.add(row);

  // Prune old rows globally and per symbol
  const cutoff = ts - RETENTION_MS;
  await db.snapshots.where('ts').below(cutoff).delete();

  const count = await db.snapshots.where('underlying').equals(state.underlying).count();
  if (count > MAX_ROWS_PER_SYMBOL) {
    const overflow = await db.snapshots
      .where('[underlying+ts]')
      .between([state.underlying, 0], [state.underlying, ts])
      .limit(count - MAX_ROWS_PER_SYMBOL)
      .primaryKeys();
    await db.snapshots.bulkDelete(overflow);
  }
}

export async function getSnapshots(underlying: string, limit = 500): Promise<IntradaySnapshotRow[]> {
  if (limit <= 0) return [];
  const rows = await db.snapshots
    .where('[underlying+ts]')
    .between([underlying, 0], [underlying, Number.MAX_SAFE_INTEGER])
    .toArray();
  return rows.slice(-limit);
}

export async function clearSnapshots(underlying?: string): Promise<void> {
  if (underlying) {
    await db.snapshots.where('underlying').equals(underlying).delete();
    lastSavedBySymbol.delete(underlying);
  } else {
    await db.snapshots.clear();
    lastSavedBySymbol.clear();
  }
}

export async function computeDeltas(underlying: string): Promise<SnapshotDeltaWindow[]> {
  const rows = await getSnapshots(underlying, 600);
  const windows: Array<{ mins: number; label: string }> = [
    { mins: 5, label: '5m' },
    { mins: 15, label: '15m' },
    { mins: 30, label: '30m' },
    { mins: 0, label: 'Session' },
  ];
  if (rows.length < 2) {
    return windows.map((w) => ({ windowMinutes: w.mins, label: w.label, available: false }));
  }

  const latest = rows[rows.length - 1];
  const IST_OFFSET_MS = 330 * 60_000;
  const istShifted = new Date(latest.ts + IST_OFFSET_MS);
  istShifted.setUTCHours(0, 0, 0, 0);
  const sessionStartMs = istShifted.getTime() - IST_OFFSET_MS;

  return windows.map((w) => {
    let base: IntradaySnapshotRow | undefined;
    if (w.mins === 0) {
      base = rows.find((r) => r.ts >= sessionStartMs) ?? rows[0];
    } else {
      const targetTs = latest.ts - w.mins * 60_000;
      const minAcceptableTs = Math.max(sessionStartMs, targetTs - Math.max(5 * 60_000, w.mins * 30_000));
      // Pick closest same-session row at or before targetTs within gap tolerance (never overnight close).
      for (let i = rows.length - 2; i >= 0; i--) {
        if (rows[i].ts < minAcceptableTs) break;
        if (rows[i].ts <= targetTs) {
          base = rows[i];
          break;
        }
      }
      if (!base) {
        const firstInSession = rows.find((r) => r.ts >= sessionStartMs);
        if (firstInSession && latest.ts - firstInSession.ts >= w.mins * 30_000) {
          base = firstInSession;
        }
      }
    }

    if (!base || base.ts === latest.ts) {
      return { windowMinutes: w.mins, label: w.label, available: false };
    }

    return {
      windowMinutes: w.mins,
      label: w.label,
      available: true,
      baseTs: base.ts,
      spotDelta: latest.spot - base.spot,
      pcrDelta: latest.pcr !== null && base.pcr !== null ? latest.pcr - base.pcr : undefined,
      ivDelta: latest.atmIv !== null && base.atmIv !== null ? latest.atmIv - base.atmIv : undefined,
      maxPainDelta: latest.maxPain !== null && base.maxPain !== null ? latest.maxPain - base.maxPain : undefined,
      callOiDelta:
        latest.totalCallOi > 0 && base.totalCallOi > 0
          ? latest.totalCallOi - base.totalCallOi
          : undefined,
      putOiDelta:
        latest.totalPutOi > 0 && base.totalPutOi > 0
          ? latest.totalPutOi - base.totalPutOi
          : undefined,
      atmStraddleDelta:
        latest.atmStraddleLtp !== null && base.atmStraddleLtp !== null
          ? latest.atmStraddleLtp - base.atmStraddleLtp
          : undefined,
    };
  });
}

export async function logJournalEntries(entries: JournalEntry[]): Promise<number> {
  let saved = 0;
  for (const e of entries) {
    try {
      const existing = await db.journal.where('key').equals(e.key).first();
      if (existing) continue;
      await db.journal.add({ ...e, outcome: 'OPEN' });
      saved += 1;
    } catch (err) {
      if (err && typeof err === 'object' && (err as { name?: string }).name === 'ConstraintError') {
        continue;
      }
      throw err;
    }
  }
  return saved;
}

export async function getJournalEntries(limit = 500): Promise<JournalEntry[]> {
  if (limit <= 0) return [];
  const all = await db.journal.orderBy('ts').toArray();
  return all.slice(-limit);
}

export async function closeJournalEntry(
  id: number,
  realisedPnl: number,
  outcome: Exclude<JournalOutcome, 'OPEN'>,
  exitSpot?: number,
): Promise<boolean> {
  if (!Number.isFinite(realisedPnl)) return false;
  const n = await db.journal.update(id, {
    outcome,
    realisedPnl: Math.round(realisedPnl),
    closedTs: Date.now(),
    exitSpot: exitSpot !== undefined && Number.isFinite(exitSpot) ? exitSpot : undefined,
  });
  return n > 0;
}

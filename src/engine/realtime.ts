import type { UnderlyingMarketState } from '../types/market';

/**
 * Real-time architecture (scope addition): Sensibull feed via open tabs
 * (WS ticks + API/DOM capture) -> service-worker broadcast throttled to
 * 1s -> UI recomputes Auto/Top-5/Scanner on hub change. This module
 * decides material change so heavy ranking reruns at most every ~1.5s
 * or on a material spot/IV move, and labels LIVE vs STALE honestly.
 * "Real-time" = Sensibull feed latency, not a direct exchange feed.
 */

export const REALTIME = {
  broadcastThrottleMs: 1000,
  minRecomputeMs: 1500,
  materialSpotMovePct: 0.05,
  materialIvMovePts: 0.3,
  rollingScanPacingMs: 500,
  rollingCacheMs: 5 * 60_000,
} as const;

export interface MarketFingerprint {
  symbol: string;
  spot: number;
  atmIvPct: number | null;
  chainUpdatedAt: number;
  tickCount: number;
}

export function fingerprint(market: UnderlyingMarketState): MarketFingerprint {
  const exp = market.selectedExpiry ?? Object.keys(market.chains).sort()[0];
  const chain = exp ? market.chains[exp] : undefined;
  return {
    symbol: market.underlying,
    spot: market.spotPrice?.value ?? chain?.futurePrice ?? 0,
    atmIvPct: chain?.atmIv != null ? chain.atmIv * 100 : null,
    chainUpdatedAt: chain?.updatedAt ?? 0,
    tickCount: market.tickCount,
  };
}

export function shouldRecompute(
  prev: MarketFingerprint | null,
  next: MarketFingerprint,
  lastComputeMs: number,
  nowMs: number,
): boolean {
  if (!prev || prev.symbol !== next.symbol) return true;
  if (next.chainUpdatedAt === prev.chainUpdatedAt && next.tickCount === prev.tickCount) return false;
  const spotMovePct =
    prev.spot > 0 ? (Math.abs(next.spot - prev.spot) / prev.spot) * 100 : Infinity;
  const ivMove =
    prev.atmIvPct !== null && next.atmIvPct !== null
      ? Math.abs(next.atmIvPct - prev.atmIvPct)
      : 0;
  const material =
    spotMovePct >= REALTIME.materialSpotMovePct || ivMove >= REALTIME.materialIvMovePts;
  if (material) return nowMs - lastComputeMs >= 500; // material: fast, still capped
  return nowMs - lastComputeMs >= REALTIME.minRecomputeMs;
}

export type LiveStatus = 'LIVE' | 'STALE' | 'NO_DATA';

export function liveStatus(
  market: UnderlyingMarketState | null | undefined,
  nowMs: number,
  maxAgeSec = 30,
): { status: LiveStatus; ageSec: number | null; label: string } {
  if (!market) return { status: 'NO_DATA', ageSec: null, label: 'NO DATA — open a Sensibull tab' };
  const exp = market.selectedExpiry ?? Object.keys(market.chains).sort()[0];
  const chain = exp ? market.chains[exp] : undefined;
  const ts = chain?.updatedAt ?? market.lastUpdatedAt;
  if (!ts) return { status: 'NO_DATA', ageSec: null, label: 'NO DATA — open a Sensibull tab' };
  const ageSec = Math.max(0, Math.round((nowMs - ts) / 1000));
  if (ageSec <= maxAgeSec)
    return { status: 'LIVE', ageSec, label: `LIVE • ${ageSec}s old (Sensibull feed via open tabs)` };
  return {
    status: 'STALE',
    ageSec,
    label: `STALE • ${ageSec}s old — labelled stale, excluded from winners (check Sensibull tabs)`,
  };
}

/** Rolling scan plan: symbols needing refresh, respecting 5m cache. */
export function rollingScanQueue(
  symbols: string[],
  underlyings: Record<string, UnderlyingMarketState>,
  nowMs: number,
  cacheMs = REALTIME.rollingCacheMs,
): { queue: string[]; cached: string[]; estSeconds: number } {
  const queue: string[] = [];
  const cached: string[] = [];
  for (const sym of symbols) {
    const existing = underlyings[sym];
    const fresh =
      existing &&
      nowMs - existing.lastUpdatedAt < cacheMs &&
      Object.keys(existing.chains).length > 0;
    if (fresh) cached.push(sym);
    else queue.push(sym);
  }
  return {
    queue,
    cached,
    estSeconds: Math.round(queue.length * (REALTIME.rollingScanPacingMs / 1000 + 0.7)),
  };
}

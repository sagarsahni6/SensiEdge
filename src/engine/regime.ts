import type { IntradaySnapshotRow, UnderlyingMarketState } from '../types/market';
import type { StrategyFamilyId } from '../types/strategy';
import { classifyMarketRegime, type MarketRegimeLabel } from './market-intelligence';

/**
 * Regime reporting delegates to market-intelligence. Regime is a graded
 * fit score with reasons/conflicts/uncertainty; it never blocks a
 * family. Snapshot replay is walk-forward over summary rows, labelled.
 */

export type Regime = MarketRegimeLabel;

export interface RegimeReport {
  symbol: string;
  regime: Regime;
  label: string;
  trendPct: number | null;
  ivChangePts: number | null;
  /** Families with fit >= 60 (preference only, not an allow-list). */
  preferredFamilies: StrategyFamilyId[];
  /** Always empty: regime fit never blocks families. */
  blockedFamilies: StrategyFamilyId[];
  familyFitScores: Partial<Record<StrategyFamilyId, number | null>>;
  reasons: string[];
  conflictingSignals: string[];
  uncertainty: 'LOW' | 'MEDIUM' | 'HIGH';
  caveats: string[];
  note: string;
}

export function classifyRegime(
  m: UnderlyingMarketState,
  snapshots: IntradaySnapshotRow[] = [],
): RegimeReport {
  const report = classifyMarketRegime(m, snapshots);
  const preferredFamilies = (
    Object.entries(report.familyFitScores) as Array<[StrategyFamilyId, number | null]>
  )
    .filter(([, fit]) => fit !== null && fit >= 60)
    .map(([family]) => family);
  return {
    symbol: m.underlying,
    regime: report.regime,
    label: report.label,
    trendPct: report.signals.trendPct,
    ivChangePts: report.signals.ivChangePts,
    preferredFamilies,
    blockedFamilies: [],
    familyFitScores: report.familyFitScores,
    reasons: report.reasons,
    conflictingSignals: report.conflictingSignals,
    uncertainty: report.uncertainty,
    caveats: report.caveats,
    note: `${report.label}; uncertainty ${report.uncertainty}. Fit is graded preference only — no family is blocked by regime.`,
  };
}

export interface ReplayStep {
  ts: number;
  spot: number;
  atmIv: number | null;
  pcr: number | null;
  maxPain: number | null;
  regimeAtStep: Regime;
}

/** Walk-forward replay over recorded summary snapshots (not full chains). */
export function replaySnapshots(
  m: UnderlyingMarketState,
  snapshots: IntradaySnapshotRow[],
): { steps: ReplayStep[]; note: string } {
  const rows = [...snapshots].sort((a, b) => a.ts - b.ts);
  const steps: ReplayStep[] = rows.map((r, i) => {
    const window = rows.slice(0, i + 1);
    const probe: UnderlyingMarketState = {
      ...m,
      spotPrice: { value: r.spot, source: 'API', updatedAt: r.ts },
      spotChangePct: null,
      chains: {},
      metrics: {
        ...(r.pcr !== null ? { pcr: { value: r.pcr, source: 'API', updatedAt: r.ts } } : {}),
        ...(r.maxPain !== null ? { maxPain: { value: r.maxPain, source: 'API', updatedAt: r.ts } } : {}),
        ...(r.atmIv !== null ? { optionIv: { value: r.atmIv, source: 'API', updatedAt: r.ts } } : {}),
      },
      oiProfile: [],
    };
    return {
      ts: r.ts, spot: r.spot, atmIv: r.atmIv, pcr: r.pcr, maxPain: r.maxPain,
      regimeAtStep: classifyRegime(probe, window).regime,
    };
  });
  return {
    steps,
    note: 'Replay uses recorded summary snapshots (spot/IV/PCR/max-pain), not full historical chains — regime walk-forward only, no backtest P&L claimed.',
  };
}

// ---- Expiry-day context (decision support only; no entry/exit gate) ----

export interface ZeroDteReport {
  symbol: string;
  isExpiryDay: boolean;
  istTime: string;
  /** Descriptive time-window label only; nothing is allowed/blocked. */
  windowLabel: string;
  pinStrike: number | null;
  /** No pin probability is fabricated; always null. */
  pinProbabilityPct: null;
  thetaClockNote: string;
  note: string;
}

export function zeroDteReport(
  m: UnderlyingMarketState,
  nowMs = Date.now(),
): ZeroDteReport {
  const exp = m.selectedExpiry ?? Object.keys(m.chains).sort()[0] ?? null;
  const ist = new Date(nowMs + 5.5 * 3600_000);
  const istDate = ist.toISOString().slice(0, 10);
  const istTime = `${String(ist.getUTCHours()).padStart(2, '0')}:${String(ist.getUTCMinutes()).padStart(2, '0')}`;
  const isExpiryDay = exp === istDate;
  const spot = m.spotPrice?.value ?? 0;
  const chain = exp ? m.chains[exp] : undefined;

  // Highest combined-OI strike near spot, reported as an OI fact only.
  let pinStrike: number | null = null;
  if (chain && spot > 0) {
    let bestOi = -1;
    for (const k of Object.keys(chain.calls).map(Number)) {
      if (Math.abs(k - spot) / spot > 0.03) continue;
      const oi = (chain.calls[k]?.oi ?? 0) + (chain.puts[k]?.oi ?? 0);
      if (oi > bestOi) { bestOi = oi; pinStrike = k; }
    }
  }

  return {
    symbol: m.underlying,
    isExpiryDay,
    istTime,
    windowLabel: isExpiryDay
      ? `Expiry day (${exp}); IST ${istTime}. Gamma/theta are elevated near expiry.`
      : `Not expiry day for ${m.underlying} (nearest ${exp ?? 'unknown'}).`,
    pinStrike,
    pinProbabilityPct: null,
    thetaClockNote: isExpiryDay
      ? 'Theta decays fastest in the final hours and gamma risk dominates; max loss remains display-only and undefined risk is labelled.'
      : 'Theta clock context applies on expiry day.',
    note: 'Expiry-day context only: no entry window, exit instruction or pin probability is asserted.',
  };
}

import type { IntradaySnapshotRow, UnderlyingMarketState } from '../types/market';
import type { StrategyFamilyId } from '../types/strategy';

/**
 * Regime engine + snapshot replay (Bundle C #9) and 0DTE module (#10).
 * Snapshots are summary rows (spot/IV/PCR/OI/walls), not full chains —
 * replay is walk-forward over those summaries, labelled as such.
 */

export type Regime = 'TREND_UP' | 'TREND_DOWN' | 'RANGE' | 'VOL_EXPANSION' | 'VOL_CRUSH' | 'UNKNOWN';

export interface RegimeReport {
  symbol: string;
  regime: Regime;
  trendPct: number | null;
  ivChangePts: number | null;
  allowedFamilies: StrategyFamilyId[];
  blockedFamilies: StrategyFamilyId[];
  note: string;
}

const NEUTRAL: StrategyFamilyId[] = ['iron_condor', 'iron_fly', 'short_strangle', 'call_calendar', 'put_calendar', 'call_diagonal', 'put_diagonal'];
const BULLISH: StrategyFamilyId[] = ['bull_put_spread', 'bull_call_spread', 'broken_wing_butterfly', 'jade_lizard'];
const BEARISH: StrategyFamilyId[] = ['bear_call_spread', 'bear_put_spread', 'broken_wing_butterfly', 'reverse_jade_lizard'];
const LONG_VOL: StrategyFamilyId[] = ['long_straddle', 'long_strangle', 'call_calendar', 'put_calendar', 'double_calendar'];

export function classifyRegime(
  m: UnderlyingMarketState,
  snapshots: IntradaySnapshotRow[] = [],
): RegimeReport {
  const rows = snapshots.filter((r) => r.spot > 0).sort((a, b) => a.ts - b.ts);
  const spot = m.spotPrice?.value ?? rows[rows.length - 1]?.spot ?? 0;
  let trendPct: number | null = null;
  let ivChangePts: number | null = null;
  if (rows.length >= 4 && spot > 0) {
    const first = rows[0].spot;
    trendPct = Math.round(((spot - first) / first) * 10000) / 100;
    const ivs = rows.filter((r) => r.atmIv !== null);
    if (ivs.length >= 2) {
      ivChangePts = Math.round(((ivs[ivs.length - 1].atmIv ?? 0) - (ivs[0].atmIv ?? 0)) * 10) / 10;
    }
  } else if (m.spotChangePct?.value != null) {
    trendPct = m.spotChangePct.value;
  }

  let regime: Regime = 'UNKNOWN';
  if (ivChangePts !== null && ivChangePts >= 2) regime = 'VOL_EXPANSION';
  else if (ivChangePts !== null && ivChangePts <= -2) regime = 'VOL_CRUSH';
  else if (trendPct !== null && trendPct >= 0.6) regime = 'TREND_UP';
  else if (trendPct !== null && trendPct <= -0.6) regime = 'TREND_DOWN';
  else if (trendPct !== null) regime = 'RANGE';

  const map: Record<Regime, { allowed: StrategyFamilyId[]; blocked: StrategyFamilyId[]; note: string }> = {
    TREND_UP: { allowed: [...BULLISH, 'call_diagonal'], blocked: ['iron_condor', 'short_strangle'], note: 'Trend up: bullish defined-risk; naked/neutral short vol fights the trend.' },
    TREND_DOWN: { allowed: [...BEARISH, 'call_diagonal'], blocked: ['iron_condor', 'short_strangle'], note: 'Trend down: bearish defined-risk; avoid neutral short vol.' },
    RANGE: { allowed: NEUTRAL, blocked: ['long_straddle', 'long_strangle'], note: 'Range: premium selling / calendars; long vol bleeds theta.' },
    VOL_EXPANSION: { allowed: LONG_VOL, blocked: ['short_straddle', 'short_strangle', 'iron_condor'], note: 'IV expanding: long vol / calendars; short vol is fighting vega.' },
    VOL_CRUSH: { allowed: NEUTRAL, blocked: ['long_straddle', 'long_strangle'], note: 'IV crushing: short vol defined-risk; long vol loses on vega.' },
    UNKNOWN: { allowed: [...NEUTRAL, ...BULLISH, ...BEARISH], blocked: [], note: 'Regime unknown (few snapshots) — all defined-risk families allowed, rely on POP/EV gates.' },
  };
  const entry = map[regime];
  return {
    symbol: m.underlying, regime, trendPct, ivChangePts,
    allowedFamilies: entry.allowed, blockedFamilies: entry.blocked, note: entry.note,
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
      spotChangePct: { value: 0, source: 'API', updatedAt: r.ts },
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

// ---- 0DTE module (#10) ----

export interface ZeroDteReport {
  symbol: string;
  isExpiryDay: boolean;
  istTime: string;
  entryAllowed: boolean;
  flatBy: string;
  pinStrike: number | null;
  pinProbabilityPct: number | null;
  thetaClockNote: string;
  gateReason: string;
}

export function zeroDteReport(
  m: UnderlyingMarketState,
  nowMs = Date.now(),
  entryCutoffIst = '14:30',
  flatByIst = '15:15',
): ZeroDteReport {
  const exp = m.selectedExpiry ?? Object.keys(m.chains).sort()[0] ?? null;
  const ist = new Date(nowMs + 5.5 * 3600_000);
  const istDate = ist.toISOString().slice(0, 10);
  const istMinutes = ist.getUTCHours() * 60 + ist.getUTCMinutes();
  const istTime = `${String(ist.getUTCHours()).padStart(2, '0')}:${String(ist.getUTCMinutes()).padStart(2, '0')}`;
  const [ch, cm] = entryCutoffIst.split(':').map(Number);
  const cutoff = ch * 60 + cm;
  const isExpiryDay = exp === istDate;
  const spot = m.spotPrice?.value ?? 0;
  const chain = exp ? m.chains[exp] : undefined;

  // Pin: max-pain-ish strike = max total OI strike near spot; probability
  // heuristic from distance in expected-move units (labelled heuristic).
  let pinStrike: number | null = null;
  let pinProbabilityPct: number | null = null;
  if (chain && spot > 0) {
    let bestOi = -1;
    for (const k of Object.keys(chain.calls).map(Number)) {
      const oi = (chain.calls[k]?.oi ?? 0) + (chain.puts[k]?.oi ?? 0);
      if (oi > bestOi) { bestOi = oi; pinStrike = k; }
    }
    if (pinStrike !== null && chain.atmIv != null) {
      const hoursLeft = Math.max(0.25, (15.5 * 60 - istMinutes) / 60);
      const sigma = spot * chain.atmIv * Math.sqrt(hoursLeft / (365 * 24));
      const dist = Math.abs(spot - pinStrike);
      pinProbabilityPct = Math.max(1, Math.min(80, Math.round(55 * Math.exp(-(dist * dist) / (2 * Math.max(1, sigma) ** 2)))));
    }
  }

  const entryAllowed = isExpiryDay && istMinutes < cutoff && istMinutes >= 9 * 60 + 20;
  const gateReason = !isExpiryDay
    ? `Not expiry day for ${m.underlying} (nearest ${exp ?? 'unknown'}) — 0DTE module idle.`
    : istMinutes < 9 * 60 + 20
      ? 'Before 09:20 IST — opening noise, 0DTE entries blocked.'
      : istMinutes >= cutoff
        ? `Past entry cut-off ${entryCutoffIst} IST — no new 0DTE entries; manage/flat by ${flatByIst}.`
        : `0DTE window open until ${entryCutoffIst} IST; flat by ${flatByIst}. Defined-risk only, 1 base lot.`;

  return {
    symbol: m.underlying, isExpiryDay, istTime, entryAllowed, flatBy: flatByIst,
    pinStrike, pinProbabilityPct,
    thetaClockNote: isExpiryDay
      ? 'Theta decays fastest in final 2 hours; gamma risk dominates — exits before flat-by, no naked shorts.'
      : 'Theta clock starts on expiry day.',
    gateReason,
  };
}

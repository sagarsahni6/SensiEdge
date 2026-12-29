import type { IntradaySnapshotRow, UnderlyingMarketState } from '../types/market';
import { getActiveEventFlags, type EventRiskFlag } from './watchlist';

/**
 * Edge Scanner (Bundle C #7, #8, #11): mispricing, event/IV-crush
 * playbook, relative value. All inputs are captured chain/snapshot data;
 * anything not captured is labelled unavailable, never fabricated.
 */

export interface MispricingRow {
  symbol: string;
  atmIvPct: number | null;
  realisedVolPct: number | null;
  /** IV - RV in vol points; positive = options rich vs realised. */
  volEdgePts: number | null;
  ivp: number | null;
  skewPts: number | null;
  skewLabel: string;
  termSlopePts: number | null;
  termLabel: string;
  parityBasisPts: number | null;
  parityLabel: string;
  score: number | null;
  notes: string[];
}

/** Annualised realised vol from snapshot spot series (dt-standardized log returns). */
export function realisedVolPct(rows: IntradaySnapshotRow[]): number | null {
  const spots = rows.filter((r) => r.spot > 0 && Number.isFinite(r.ts)).sort((a, b) => a.ts - b.ts);
  if (spots.length < 8) return null;
  const yearMs = 365 * 24 * 3600_000;
  const normRets: number[] = [];
  for (let i = 1; i < spots.length; i++) {
    const dt = spots[i].ts - spots[i - 1].ts;
    // Skip duplicate timestamps, overnight gaps (> 30m), or non-positive steps.
    if (dt <= 0 || dt > 30 * 60_000) continue;
    const dtYears = dt / yearMs;
    normRets.push(Math.log(spots[i].spot / spots[i - 1].spot) / Math.sqrt(dtYears));
  }
  if (normRets.length < 7) return null;
  const mean = normRets.reduce((a, b) => a + b, 0) / normRets.length;
  const variance = normRets.reduce((a, b) => a + (b - mean) ** 2, 0) / (normRets.length - 1);
  if (!Number.isFinite(variance) || variance < 0) return null;
  return Math.round(Math.sqrt(variance) * 1000) / 10;
}

function chainOf(m: UnderlyingMarketState) {
  const exp =
    m.selectedExpiry && m.chains[m.selectedExpiry]
      ? m.selectedExpiry
      : Object.keys(m.chains).sort()[0];
  return exp ? m.chains[exp] : undefined;
}

export function mispricingRow(
  m: UnderlyingMarketState,
  snapshots: IntradaySnapshotRow[] = [],
): MispricingRow {
  const chain = chainOf(m);
  const spot = m.spotPrice?.value ?? chain?.futurePrice ?? 0;
  const atmIvPct = chain?.atmIv != null ? Math.round(chain.atmIv * 1000) / 10 : null;
  const rv = realisedVolPct(snapshots);
  const volEdgePts =
    atmIvPct !== null && rv !== null ? Math.round((atmIvPct - rv) * 10) / 10 : null;
  const ivp = m.metrics.ivp?.value ?? null;
  const notes: string[] = [];

  // Skew: 5%-OTM put IV minus 5%-OTM call IV.
  let skewPts: number | null = null;
  if (chain && spot > 0) {
    const nearest = (map: Record<number, { iv: number | null }>, target: number) => {
      const ks = Object.keys(map).map(Number).sort((a, b) => Math.abs(a - target) - Math.abs(b - target));
      return ks.length ? map[ks[0]]?.iv ?? null : null;
    };
    const putIv = nearest(chain.puts, spot * 0.95);
    const callIv = nearest(chain.calls, spot * 1.05);
    if (putIv !== null && callIv !== null) skewPts = Math.round((putIv - callIv) * 1000) / 10;
  }
  const skewLabel =
    skewPts === null ? 'skew unavailable'
    : skewPts > 4 ? 'put skew rich — put spreads / broken-wing favoured over naked puts'
    : skewPts < 0 ? 'call skew rich — call spreads favoured'
    : 'skew normal';

  // Term structure: far ATM IV minus near ATM IV.
  let termSlopePts: number | null = null;
  const exps = Object.keys(m.chains).sort();
  if (exps.length >= 2) {
    const near = m.chains[exps[0]]?.atmIv;
    const far = m.chains[exps[exps.length - 1]]?.atmIv;
    if (near != null && far != null) termSlopePts = Math.round((far - near) * 1000) / 10;
  }
  const termLabel =
    termSlopePts === null ? 'term structure unavailable (need 2 expiries captured)'
    : termSlopePts < -1.5 ? 'backwardation — near IV rich, calendar/diagonal edge'
    : termSlopePts > 2 ? 'steep contango — far IV rich'
    : 'term structure flat';

  // Put-call parity / synthetic future basis at ATM: C - P + K vs future.
  let parityBasisPts: number | null = null;
  if (chain && spot > 0 && chain.futurePrice > 0) {
    const ks = Object.keys(chain.calls).map(Number).sort((a, b) => Math.abs(a - spot) - Math.abs(b - spot));
    const k = ks[0];
    const c = chain.calls[k];
    const p = chain.puts[k];
    if (c && p && c.ltp > 0 && p.ltp > 0) {
      const synthetic = c.ltp - p.ltp + k;
      parityBasisPts = Math.round(((synthetic - chain.futurePrice) / chain.futurePrice) * 10000);
    }
  }
  const parityLabel =
    parityBasisPts === null ? 'parity unavailable'
    : Math.abs(parityBasisPts) >= 15 ? `parity basis ${parityBasisPts}bp — check executable quotes before trusting (LTP noise common)`
    : 'parity normal';

  if (volEdgePts === null) notes.push('RV unavailable — need ≥8 snapshots; IV-vs-RV edge not scored.');
  if (ivp === null) notes.push('IVP not captured.');

  // Renormalized over captured components only; unavailable inputs do
  // not contribute a base score.
  const parts: Array<{ earned: number; max: number }> = [];
  if (volEdgePts !== null) parts.push({ earned: Math.min(40, Math.abs(volEdgePts) * 4), max: 40 });
  if (ivp !== null) parts.push({ earned: ivp >= 70 || ivp <= 25 ? 20 : 8, max: 20 });
  if (skewPts !== null) parts.push({ earned: Math.abs(skewPts) > 4 ? 15 : 0, max: 15 });
  if (termSlopePts !== null) parts.push({ earned: termSlopePts < -1.5 ? 15 : 0, max: 15 });
  if (parityBasisPts !== null) parts.push({ earned: Math.abs(parityBasisPts) >= 15 ? 10 : 0, max: 10 });
  const score = parts.length === 0
    ? null
    : Math.round((parts.reduce((a, x) => a + x.earned, 0) / parts.reduce((a, x) => a + x.max, 0)) * 100);

  return {
    symbol: m.underlying, atmIvPct, realisedVolPct: rv, volEdgePts, ivp,
    skewPts, skewLabel, termSlopePts, termLabel, parityBasisPts, parityLabel,
    score, notes,
  };
}

export function scanMispricing(
  underlyings: Record<string, UnderlyingMarketState>,
  snapshotsBySymbol: Record<string, IntradaySnapshotRow[]> = {},
): MispricingRow[] {
  return Object.values(underlyings)
    .map((m) => mispricingRow(m, snapshotsBySymbol[m.underlying] ?? []))
    .sort((a, b) => (b.score ?? -1) - (a.score ?? -1));
}

// ---- Event & IV-crush playbook (#8) ----

export interface EventPlaybook {
  symbol: string;
  activeEvents: EventRiskFlag[];
  expectedMovePct: number | null;
  straddlePct: number | null;
  ivCrushEstimatePts: number | null;
  suggestion: string;
}

export function eventPlaybook(
  m: UnderlyingMarketState,
  eventFlags: EventRiskFlag[],
  nowMs = Date.now(),
): EventPlaybook {
  const activeEvents = getActiveEventFlags(m.underlying, eventFlags, nowMs, 7);
  const chain = chainOf(m);
  const spot = m.spotPrice?.value ?? chain?.futurePrice ?? 0;
  let straddlePct: number | null = null;
  let expectedMovePct: number | null = null;
  if (chain && spot > 0) {
    const ks = Object.keys(chain.calls).map(Number).sort((a, b) => Math.abs(a - spot) - Math.abs(b - spot));
    const k = ks[0];
    const c = chain.calls[k];
    const p = chain.puts[k];
    if (c && p && c.ltp > 0 && p.ltp > 0) straddlePct = Math.round(((c.ltp + p.ltp) / spot) * 10000) / 100;
    if (chain.atmIv != null) {
      const dte = Math.max(0.25, (Date.parse(`${chain.expiry}T10:00:00Z`) - nowMs) / 86400_000);
      expectedMovePct = Math.round(chain.atmIv * Math.sqrt(dte / 365) * 10000) / 100;
    }
  }
  const hasHigh = activeEvents.some((f) => f.severity === 'HIGH');
  // Crush estimate: event premium share heuristic, labelled as estimate.
  const ivCrushEstimatePts =
    hasHigh && chain?.atmIv != null ? Math.round(chain.atmIv * 100 * 0.25 * 10) / 10 : null;
  const suggestion = hasHigh
    ? `HIGH event within 7d — context label only; no family is excluded. Calendar/diagonal structures fit event IV differently from short-vol; est. IV crush ~${ivCrushEstimatePts ?? '?'}pts post-event (heuristic, not a forecast).`
    : activeEvents.length > 0
      ? 'Event within 7d: check expiry vs event date; event is a label/fit input, not an exclusion.'
      : 'No flagged event within 7d (flags are user-maintained — add earnings/RBI/budget dates in watchlist).';
  return { symbol: m.underlying, activeEvents, expectedMovePct, straddlePct, ivCrushEstimatePts, suggestion };
}

// ---- Relative value (#11) ----

export interface RelativeValueRow {
  pair: string;
  ivSpreadPts: number;
  label: string;
  beta: number | null;
  hedgeNote: string;
}

/** Beta from aligned 5-minute bucketed snapshot spot returns; null if insufficient overlap. */
export function estimateBeta(
  stockRows: IntradaySnapshotRow[],
  indexRows: IntradaySnapshotRow[],
): number | null {
  const bucketMs = 300_000;
  const bucketLast = (rows: IntradaySnapshotRow[]): Map<number, number> => {
    const sorted = rows.filter((r) => r.spot > 0 && Number.isFinite(r.ts)).sort((a, b) => a.ts - b.ts);
    const map = new Map<number, number>();
    for (const r of sorted) map.set(Math.floor(r.ts / bucketMs), r.spot);
    return map;
  };
  const stockBuckets = bucketLast(stockRows);
  const indexBuckets = bucketLast(indexRows);
  const common = [...stockBuckets.keys()]
    .filter((k) => indexBuckets.has(k))
    .sort((a, b) => a - b);
  const pairs: Array<[number, number]> = [];
  for (let i = 1; i < common.length; i++) {
    const prevB = common[i - 1];
    const currB = common[i];
    // Skip multi-bucket gaps so return variance stays comparable across steps.
    if (currB - prevB !== 1) continue;
    const s0 = stockBuckets.get(prevB)!;
    const s1 = stockBuckets.get(currB)!;
    const i0 = indexBuckets.get(prevB)!;
    const i1 = indexBuckets.get(currB)!;
    if (s0 > 0 && s1 > 0 && i0 > 0 && i1 > 0) {
      pairs.push([Math.log(s1 / s0), Math.log(i1 / i0)]);
    }
  }
  if (pairs.length < 12) return null;
  const meanI = pairs.reduce((a, p) => a + p[1], 0) / pairs.length;
  const meanS = pairs.reduce((a, p) => a + p[0], 0) / pairs.length;
  let cov = 0, varI = 0;
  for (const [s, i] of pairs) {
    cov += (s - meanS) * (i - meanI);
    varI += (i - meanI) ** 2;
  }
  if (varI <= 0) return null;
  return Math.round((cov / varI) * 100) / 100;
}

export function relativeValue(
  underlyings: Record<string, UnderlyingMarketState>,
  snapshotsBySymbol: Record<string, IntradaySnapshotRow[]> = {},
): RelativeValueRow[] {
  const rows: RelativeValueRow[] = [];
  const ivOf = (sym: string) => {
    const m = underlyings[sym];
    const c = m ? chainOf(m) : undefined;
    return c?.atmIv != null ? c.atmIv * 100 : null;
  };
  const niftyIv = ivOf('NIFTY');
  for (const other of ['BANKNIFTY', 'FINNIFTY', 'MIDCPNIFTY', 'SENSEX', 'BANKEX']) {
    const iv = ivOf(other);
    if (niftyIv === null || iv === null) continue;
    const spread = Math.round((iv - niftyIv) * 10) / 10;
    rows.push({
      pair: `${other} − NIFTY`,
      ivSpreadPts: spread,
      label: Math.abs(spread) >= 2 ? 'IV spread wide — sell rich / buy cheap defined-risk' : 'IV spread normal',
      beta: null,
      hedgeNote: 'Index pair IV comparison only; any hedge structure is a manual decision-support choice at 1 base lot comparison.',
    });
  }
  if (niftyIv !== null) {
    for (const m of Object.values(underlyings)) {
      if (m.isIndex) continue;
      const iv = ivOf(m.underlying);
      if (iv === null) continue;
      const spread = Math.round((iv - niftyIv) * 10) / 10;
      if (Math.abs(spread) < 3) continue;
      const beta = estimateBeta(snapshotsBySymbol[m.underlying] ?? [], snapshotsBySymbol['NIFTY'] ?? []);
      rows.push({
        pair: `${m.underlying} − NIFTY`,
        ivSpreadPts: spread,
        label: spread > 0 ? 'stock IV rich vs index' : 'stock IV cheap vs index',
        beta,
        hedgeNote:
          beta !== null
            ? `Beta ≈ ${beta} from snapshots — index delta exposure is ~${Math.abs(beta)}× per unit stock delta (information only).`
            : 'Beta unavailable (need ≥12 aligned snapshots) — do not hedge blind.',
      });
    }
  }
  return rows.sort((a, b) => Math.abs(b.ivSpreadPts) - Math.abs(a.ivSpreadPts));
}

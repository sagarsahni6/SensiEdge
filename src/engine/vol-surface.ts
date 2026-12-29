import type { ExpiryChainData } from '../types/market';
import type { VolModel } from '../types/strategy';

export interface SmilePoint {
  strike: number;
  logMoneyness: number; // ln(strike / forward)
  iv: number; // decimal
}

export interface ExpiryVolSmile {
  expiry: string;
  forward: number;
  atmIv: number;
  points: SmilePoint[]; // sorted by strike ascending
}

export interface TermStructurePoint {
  expiry: string;
  label: string;
  dteDays: number;
  atmIvPct: number;
  forward: number;
}

export interface TermStructureSummary {
  points: TermStructurePoint[];
  slopePts: number | null; // far - near IV % pts
  regime: 'CONTANGO' | 'BACKWARDATION' | 'FLAT' | 'SINGLE';
}

/**
 * Build a blended OTM/ATM volatility smile from an expiry chain.
 * Uses PE IV for strikes below forward, CE IV for strikes above forward, average near ATM.
 */
export function buildExpiryVolSmile(chain: ExpiryChainData): ExpiryVolSmile {
  const fwd = chain.futurePrice > 0 ? chain.futurePrice : chain.atmStrike || 1;
  const strikes = Array.from(
    new Set([...Object.keys(chain.calls).map(Number), ...Object.keys(chain.puts).map(Number)]),
  ).sort((a, b) => a - b);

  const points: SmilePoint[] = [];
  for (const k of strikes) {
    if (k <= 0) continue;
    const ceIv = chain.calls[k]?.iv;
    const peIv = chain.puts[k]?.iv;
    let iv: number | null = null;
    if (k < fwd * 0.995) {
      iv = peIv && peIv > 0.01 ? peIv : ceIv && ceIv > 0.01 ? ceIv : null;
    } else if (k > fwd * 1.005) {
      iv = ceIv && ceIv > 0.01 ? ceIv : peIv && peIv > 0.01 ? peIv : null;
    } else {
      const vals = [ceIv, peIv].filter((v): v is number => v !== null && v !== undefined && v > 0.01);
      if (vals.length > 0) iv = vals.reduce((a, b) => a + b, 0) / vals.length;
    }
    if (iv === null || iv > 3.5) continue;
    points.push({
      strike: k,
      logMoneyness: Math.log(k / fwd),
      iv,
    });
  }

  const atmIv =
    chain.atmIv && chain.atmIv > 0.01
      ? chain.atmIv
      : points.length > 0
        ? points.reduce((best, p) => (Math.abs(p.strike - fwd) < Math.abs(best.strike - fwd) ? p : best), points[0]).iv
        : 0; // unavailable, not an assumed 14%

  return { expiry: chain.expiry, forward: fwd, atmIv, points };
}

/**
 * Piecewise linear interpolation in log-moneyness with flat wing clamping.
 */
export function interpolateSmileIv(smile: ExpiryVolSmile, logMoneyness: number): number {
  const pts = smile.points;
  if (pts.length === 0) return smile.atmIv;
  if (logMoneyness <= pts[0].logMoneyness) return pts[0].iv;
  if (logMoneyness >= pts[pts.length - 1].logMoneyness) return pts[pts.length - 1].iv;

  for (let i = 1; i < pts.length; i++) {
    const a = pts[i - 1];
    const b = pts[i];
    if (logMoneyness <= b.logMoneyness) {
      const span = b.logMoneyness - a.logMoneyness;
      if (span <= 1e-10) return a.iv;
      const t = (logMoneyness - a.logMoneyness) / span;
      return a.iv + t * (b.iv - a.iv);
    }
  }
  return smile.atmIv;
}

/**
 * Query effective leg IV at a simulated forward price `simForward` under the selected vol dynamics:
 * - `sticky_delta`: smile travels with spot (query IV at new log-moneyness ln(K / simForward))
 * - `sticky_strike`: each strike keeps its original IV fixed as spot moves
 * - `flat`: flat ATM IV shift
 */
export function queryVolAtScenario(
  baseLegIv: number,
  strike: number,
  baseForward: number,
  simForward: number,
  smile: ExpiryVolSmile | undefined,
  volModel: VolModel,
  ivShiftPts: number,
): number {
  const shift = ivShiftPts / 100;
  let sigma = baseLegIv;

  if (smile && smile.points.length >= 3 && simForward > 0 && strike > 0 && baseForward > 0) {
    if (volModel === 'sticky_delta') {
      const origM = Math.log(strike / baseForward);
      const newM = Math.log(strike / simForward);
      const ivAtOrig = interpolateSmileIv(smile, origM);
      const ivAtNew = interpolateSmileIv(smile, newM);
      // Apply smile delta relative to the leg's own market IV so T+0 at spotRef matches exact entry price!
      sigma = baseLegIv + (ivAtNew - ivAtOrig);
    } else if (volModel === 'sticky_strike') {
      sigma = baseLegIv;
    } else {
      if (smile.atmIv > 0) sigma = smile.atmIv;
    }
  } else if (volModel === 'flat' && smile && smile.atmIv > 0) {
    sigma = smile.atmIv;
  }

  return Math.max(0.01, Math.min(3.5, sigma + shift));
}

export function buildTermStructure(
  chains: Record<string, ExpiryChainData>,
  computeDays: (expiryIso: string) => number,
): TermStructureSummary {
  const expiries = Object.keys(chains).sort();
  const points: TermStructurePoint[] = [];

  for (const exp of expiries) {
    const ch = chains[exp];
    const smile = buildExpiryVolSmile(ch);
    const dte = Math.max(0, computeDays(exp));
    points.push({
      expiry: exp,
      label: ch.expiryLabel ?? exp.slice(5),
      dteDays: dte,
      atmIvPct: smile.atmIv * 100,
      forward: smile.forward,
    });
  }

  if (points.length < 2) {
    return { points, slopePts: null, regime: 'SINGLE' };
  }

  if (points.some((pt) => pt.atmIvPct <= 0)) {
    return { points, slopePts: null, regime: 'SINGLE' };
  }
  const near = points[0].atmIvPct;
  const far = points[points.length - 1].atmIvPct;
  const slopePts = far - near;
  const regime = slopePts > 0.6 ? 'CONTANGO' : slopePts < -0.6 ? 'BACKWARDATION' : 'FLAT';
  return { points, slopePts, regime };
}

import type { PopModel } from '../types/strategy';
import { normPdf, priceBlack76 } from './black76';
import { interpolateSmileIv, type ExpiryVolSmile } from './vol-surface';

export interface ImpliedDistribution {
  model: PopModel;
  forward: number;
  tYears: number;
  gridSpots: number[];
  probs: number[]; // discrete probabilities summing to ~1.0
  expectedMove1Sd: number;
  expectedMove2Sd: number;
  diagnostics?: {
    totalMassBeforeNormalization: number;
    mean: number;
    meanDeviationPct: number;
    fallbackReason?: string;
  };
}

/**
 * Gaussian kernel smoothing across a uniform call-price grid to suppress finite-difference noise
 * before applying Breeden-Litzenberger p(K) = e^{rT} * d²C/dK².
 */
function smoothArray(arr: number[], radius = 2): number[] {
  const n = arr.length;
  const out = new Array<number>(n);
  const weights: number[] = [];
  for (let d = -radius; d <= radius; d++) {
    weights.push(Math.exp(-0.5 * (d * d) / (radius * 0.75 * (radius * 0.75))));
  }
  for (let i = 0; i < n; i++) {
    let sum = 0;
    let wSum = 0;
    for (let d = -radius; d <= radius; d++) {
      const idx = i + d;
      if (idx < 0 || idx >= n) continue;
      const w = weights[d + radius];
      sum += arr[idx] * w;
      wSum += w;
    }
    out[i] = wSum > 0 ? sum / wSum : arr[i];
  }
  return out;
}

export function buildLognormalDistribution(
  forward: number,
  tYears: number,
  sigma: number,
  nSteps = 220,
): ImpliedDistribution {
  const safeF = Math.max(1, forward);
  const safeT = Math.max(1e-5, tYears);
  const safeSig = Math.max(0.04, Math.min(2.5, sigma));
  const zMin = -4.5;
  const zMax = 4.5;
  const dz = (zMax - zMin) / nSteps;

  const gridSpots: number[] = [];
  const rawProbs: number[] = [];
  let sum = 0;
  for (let i = 0; i <= nSteps; i++) {
    const z = zMin + i * dz;
    const s = safeF * Math.exp(-0.5 * safeSig * safeSig * safeT + safeSig * Math.sqrt(safeT) * z);
    const w = normPdf(z) * dz * (i === 0 || i === nSteps ? 0.5 : 1);
    gridSpots.push(s);
    rawProbs.push(w);
    sum += w;
  }
  const probs = rawProbs.map((p) => (sum > 0 ? p / sum : 0));
  const sd1 = safeF * safeSig * Math.sqrt(safeT);
  return {
    model: 'LOGN',
    forward: safeF,
    tYears: safeT,
    gridSpots,
    probs,
    expectedMove1Sd: sd1,
    expectedMove2Sd: sd1 * 2,
  };
}

/**
 * Build risk-neutral terminal distribution from an option chain's IV smile via Breeden-Litzenberger:
 *   p(K) = exp(rT) * d²C(K) / dK²
 * Automatically enforces non-negativity, normalizes total mass to 1.0, and falls back cleanly
 * to Lognormal when fewer than 7 valid smile points exist.
 */
export function buildImpliedDistribution(
  smile: ExpiryVolSmile | undefined,
  forward: number,
  tYears: number,
  rate: number,
  fallbackSigma: number,
  nSteps = 220,
): ImpliedDistribution {
  if (!smile || smile.points.length < 7 || tYears <= 1e-5 || forward <= 1) {
    const fallback = buildLognormalDistribution(forward, tYears, fallbackSigma, nSteps);
    fallback.diagnostics = {
      totalMassBeforeNormalization: 1,
      mean: forward,
      meanDeviationPct: 0,
      fallbackReason: !smile
        ? 'No IV smile captured; lognormal model used.'
        : `Only ${smile.points.length} smile points (<7); lognormal model used.`,
    };
    return fallback;
  }
  if (smile.forward <= 0 || Math.abs(smile.forward - forward) / forward > 0.01) {
    const fallback = buildLognormalDistribution(forward, tYears, fallbackSigma, nSteps);
    fallback.diagnostics = {
      totalMassBeforeNormalization: 1,
      mean: forward,
      meanDeviationPct: smile.forward > 0 ? ((smile.forward - forward) / forward) * 100 : 0,
      fallbackReason:
        smile.forward <= 0
          ? 'Smile forward unavailable or non-positive; lognormal model used.'
          : 'Smile forward disagrees with pricing forward by >1%; lognormal model used.',
    };
    return fallback;
  }

  const safeSig = Math.max(0.05, Math.min(2.0, smile.atmIv || fallbackSigma));
  const stdMove = safeSig * Math.sqrt(tYears);
  const kMin = Math.max(1, forward * Math.exp(-4.0 * stdMove));
  const kMax = forward * Math.exp(4.0 * stdMove);
  const dK = (kMax - kMin) / nSteps;
  const discInv = Math.exp(rate * tYears);

  const gridSpots: number[] = [];
  const rawCalls: number[] = [];
  for (let i = 0; i <= nSteps; i++) {
    const k = kMin + i * dK;
    gridSpots.push(k);
    const m = Math.log(k / smile.forward);
    const iv = Math.max(0.02, Math.min(3.0, interpolateSmileIv(smile, m)));
    rawCalls.push(priceBlack76(forward, k, tYears, iv, rate, 'CE').price);
  }

  // Smooth call prices lightly to stabilize 2nd derivative around strike knots
  const smoothCalls = smoothArray(rawCalls, 2);
  const probs = new Array<number>(nSteps + 1).fill(0);
  let totalMass = 0;

  for (let i = 1; i < nSteps; i++) {
    const d2C = (smoothCalls[i + 1] - 2 * smoothCalls[i] + smoothCalls[i - 1]) / (dK * dK);
    const density = Math.max(0, discInv * d2C);
    const p = density * dK;
    probs[i] = p;
    totalMass += p;
  }

  // Guard against degenerate/flat smile density
  if (!Number.isFinite(totalMass) || totalMass < 0.7 || totalMass > 1.35) {
    const fallback = buildLognormalDistribution(forward, tYears, fallbackSigma, nSteps);
    fallback.diagnostics = {
      totalMassBeforeNormalization: totalMass,
      mean: forward,
      meanDeviationPct: 0,
      fallbackReason: `Implied PDF mass ${totalMass.toFixed(2)} outside [0.70, 1.35]; lognormal model used.`,
    };
    return fallback;
  }

  let mean = 0;
  for (let i = 0; i <= nSteps; i++) {
    probs[i] /= totalMass;
    mean += gridSpots[i] * probs[i];
  }
  let variance = 0;
  for (let i = 0; i <= nSteps; i++) {
    const diff = gridSpots[i] - mean;
    variance += diff * diff * probs[i];
  }
  const sd1 = Math.sqrt(Math.max(0, variance));
  const meanDeviationPct = ((mean - forward) / forward) * 100;
  // Risk-neutral mean must sit near the forward; a materially shifted
  // PDF is a smile/differentiation artefact, not information.
  if (Math.abs(meanDeviationPct) > 2) {
    const fallback = buildLognormalDistribution(forward, tYears, fallbackSigma, nSteps);
    fallback.diagnostics = {
      totalMassBeforeNormalization: totalMass,
      mean,
      meanDeviationPct,
      fallbackReason: `Implied PDF mean deviates ${meanDeviationPct.toFixed(2)}% from forward; lognormal model used.`,
    };
    return fallback;
  }

  return {
    model: 'PDF',
    forward,
    tYears,
    gridSpots,
    probs,
    expectedMove1Sd: sd1,
    expectedMove2Sd: sd1 * 2,
    diagnostics: { totalMassBeforeNormalization: totalMass, mean, meanDeviationPct },
  };
}

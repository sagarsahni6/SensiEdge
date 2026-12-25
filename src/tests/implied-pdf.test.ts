import { describe, expect, it } from 'vitest';
import { buildImpliedDistribution, buildLognormalDistribution } from '../engine/implied-pdf';
import { buildExpiryVolSmile } from '../engine/vol-surface';
import type { ExpiryChainData, OptionContract } from '../types/market';

function makeSmileChain(skewSlope: number): ExpiryChainData {
  const fwd = 25300;
  const calls: Record<number, OptionContract> = {};
  const puts: Record<number, OptionContract> = {};
  for (let k = 24000; k <= 26600; k += 100) {
    const m = Math.log(k / fwd);
    const iv = Math.max(0.08, 0.14 - skewSlope * m + 0.8 * m * m);
    const base: OptionContract = {
      underlying: 'NIFTY',
      expiry: '2026-12-29',
      strike: k,
      optionType: 'CE',
      lotSize: 65,
      ltp: 50,
      oi: 100000,
      oiChange: 0,
      volume: 10000,
      iv,
      greeks: null,
      isLiquid: true,
      liquidityWarnings: [],
      source: 'API',
      updatedAt: 1,
    };
    calls[k] = { ...base, optionType: 'CE' };
    puts[k] = { ...base, optionType: 'PE' };
  }
  return { expiry: '2026-12-29', atmStrike: fwd, atmIv: 0.14, futurePrice: fwd, calls, puts, source: 'API', updatedAt: 1 };
}

describe('Breeden-Litzenberger Implied Risk-Neutral PDF', () => {
  it('normalizes to ~1.0, stays non-negative, and matches Lognormal on a flat smile', () => {
    const flatSmile = {
      expiry: '2026-12-29',
      forward: 25300,
      atmIv: 0.14,
      points: Array.from({ length: 15 }, (_, i) => {
        const strike = 24600 + i * 100;
        return { strike, logMoneyness: Math.log(strike / 25300), iv: 0.14 };
      }),
    };
    const T = 10 / 365;
    const pdf = buildImpliedDistribution(flatSmile, 25300, T, 0.07, 0.14, 200);
    const logn = buildLognormalDistribution(25300, T, 0.14, 200);

    expect(pdf.model).toBe('PDF');
    const sum = pdf.probs.reduce((a, b) => a + b, 0);
    expect(sum).toBeCloseTo(1.0, 5);
    expect(pdf.probs.every((p) => p >= 0)).toBe(true);
    // Prob(S > 25300) should agree closely between flat PDF & Lognormal
    const pdfAbove = pdf.probs.reduce((acc, p, i) => (pdf.gridSpots[i] > 25300 ? acc + p : acc), 0);
    const lognAbove = logn.probs.reduce((acc, p, i) => (logn.gridSpots[i] > 25300 ? acc + p : acc), 0);
    expect(Math.abs(pdfAbove - lognAbove)).toBeLessThan(0.025);
  });

  it('produces valid skewed distribution on a realistic NSE put-skewed smile', () => {
    const chain = makeSmileChain(0.45);
    const smile = buildExpiryVolSmile(chain);
    const pdf = buildImpliedDistribution(smile, 25300, 14 / 365, 0.07, 0.14, 200);
    expect(pdf.model).toBe('PDF');
    expect(pdf.expectedMove1Sd).toBeGreaterThan(200);
    expect(pdf.probs.reduce((a, b) => a + b, 0)).toBeCloseTo(1.0, 5);
  });

  it('falls back cleanly to LOGN when fewer than 7 smile points exist', () => {
    const sparse = {
      expiry: '2026-12-29',
      forward: 25300,
      atmIv: 0.14,
      points: [
        { strike: 25200, logMoneyness: -0.004, iv: 0.14 },
        { strike: 25300, logMoneyness: 0, iv: 0.14 },
        { strike: 25400, logMoneyness: 0.004, iv: 0.14 },
      ],
    };
    const res = buildImpliedDistribution(sparse, 25300, 7 / 365, 0.07, 0.14, 100);
    expect(res.model).toBe('LOGN');
  });
});

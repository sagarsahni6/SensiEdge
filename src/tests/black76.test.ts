import { describe, expect, it } from 'vitest';
import { priceBlack76, solveImpliedVolatility } from '../engine/black76';
import { computeDaysToExpiry, computeYearsToExpiry } from '../engine/dte';

describe('Black-76 pricing, Greeks & IV solver', () => {
  it('satisfies put-call parity within 1e-5', () => {
    const F = 25277;
    const K = 25300;
    const T = 5 / 365;
    const iv = 0.125;
    const r = 0.07;
    const c = priceBlack76(F, K, T, iv, r, 'CE');
    const p = priceBlack76(F, K, T, iv, r, 'PE');
    const lhs = c.price - p.price;
    const rhs = Math.exp(-r * T) * (F - K);
    expect(Math.abs(lhs - rhs)).toBeLessThan(1e-5);
  });

  it('matches analytical Greeks against central finite differences', () => {
    const F = 25300;
    const K = 25500;
    const T = 14 / 365;
    const iv = 0.14;
    const r = 0.07;
    const epsF = 1.0;
    const epsIv = 1e-4;
    const epsT = 1e-5;

    const base = priceBlack76(F, K, T, iv, r, 'CE', 'calendar365');
    const upF = priceBlack76(F + epsF, K, T, iv, r, 'CE');
    const dnF = priceBlack76(F - epsF, K, T, iv, r, 'CE');
    const fdDelta = (upF.price - dnF.price) / (2 * epsF);
    const fdGamma = (upF.price - 2 * base.price + dnF.price) / (epsF * epsF);

    const upIv = priceBlack76(F, K, T, iv + epsIv, r, 'CE');
    const dnIv = priceBlack76(F, K, T, iv - epsIv, r, 'CE');
    const fdVega1Pct = ((upIv.price - dnIv.price) / (2 * epsIv)) * 0.01;

    const shorterT = priceBlack76(F, K, T - epsT, iv, r, 'CE');
    const longerT = priceBlack76(F, K, T + epsT, iv, r, 'CE');
    const fdThetaPerDay = ((shorterT.price - longerT.price) / (2 * epsT)) / 365;

    expect(Math.abs(base.delta - fdDelta)).toBeLessThan(1e-4);
    expect(Math.abs(base.gamma - fdGamma)).toBeLessThan(1e-5);
    expect(Math.abs(base.vega - fdVega1Pct)).toBeLessThan(1e-3);
    expect(Math.abs(base.theta - fdThetaPerDay)).toBeLessThan(0.05);

    // Higher-order Greeks vs central finite differences
    const fdVanna = ((upIv.delta - dnIv.delta) / (2 * epsIv)) * 0.01;
    const fdVomma = ((upIv.vega - dnIv.vega) / (2 * epsIv)) * 0.01;
    const fdCharmPerDay = ((shorterT.delta - longerT.delta) / (2 * epsT)) / 365;
    const fdSpeed = (upF.gamma - dnF.gamma) / (2 * epsF);

    expect(Math.abs((base.vanna ?? 0) - fdVanna)).toBeLessThan(1e-4);
    expect(Math.abs((base.vomma ?? 0) - fdVomma)).toBeLessThan(1e-3);
    expect(Math.abs((base.charm ?? 0) - fdCharmPerDay)).toBeLessThan(1e-4);
    expect(Math.abs((base.speed ?? 0) - fdSpeed)).toBeLessThan(1e-6);
  });

  it('recovers implied volatility across ITM, ATM, OTM & short-DTE strikes', () => {
    const F = 25277;
    const r = 0.07;
    const cases: Array<[number, number, number, 'CE' | 'PE']> = [
      [25300, 5 / 365, 0.089, 'CE'],
      [24500, 12 / 365, 0.16, 'PE'],
      [26000, 30 / 365, 0.22, 'CE'],
      [25250, 1 / 365, 0.35, 'PE'],
    ];
    for (const [K, T, sigma, type] of cases) {
      const mkt = priceBlack76(F, K, T, sigma, r, type).price;
      const recovered = solveImpliedVolatility(mkt, F, K, T, r, type);
      expect(recovered).not.toBeNull();
      expect(Math.abs((recovered ?? 0) - sigma)).toBeLessThan(1e-5);
    }
  });

  it('computes IST-anchored calendar vs trading-day DTE', () => {
    const fromMs = Date.UTC(2026, 11, 24, 10, 0, 0); // 24 Dec 2026 15:30 IST
    const calDays = computeDaysToExpiry('2026-12-29', fromMs, 'calendar365');
    const trdDays = computeDaysToExpiry('2026-12-29', fromMs, 'trading252');
    expect(calDays).toBeCloseTo(5, 2);
    // Thu 24 -> Fri 25, Mon 28, Tue 29 = 3 weekdays
    expect(trdDays).toBeCloseTo(3, 1);
    expect(computeYearsToExpiry('2026-12-20', fromMs, 'calendar365')).toBe(0);
  });
});

import type { OptionGreeks, OptionType } from '../types/market';
import type { DayCountBasis } from '../types/strategy';
import { daysPerYearForBasis } from './dte';

const SQRT_2PI = Math.sqrt(2 * Math.PI);

/**
 * Standard normal PDF
 */
export function normPdf(x: number): number {
  return Math.exp(-0.5 * x * x) / SQRT_2PI;
}

/**
 * High-accuracy standard normal CDF (Abramowitz & Stegun 26.2.17 with error < 7.5e-8)
 */
export function normCdf(x: number): number {
  if (x < -10) return 0;
  if (x > 10) return 1;
  const k = 1 / (1 + 0.2316419 * Math.abs(x));
  const poly =
    k *
    (0.31938153 +
      k * (-0.356563782 + k * (1.781477937 + k * (-1.821255978 + 1.330274429 * k))));
  const val = 1 - normPdf(x) * poly;
  return x >= 0 ? val : 1 - val;
}

export interface Black76Result extends OptionGreeks {
  price: number;
  intrinsic: number;
  timeValue: number;
}

/**
 * Black-76 pricing & analytical Greeks for futures/forward-referenced options.
 * - `forward`: Futures/forward price (F)
 * - `strike`: Option strike (K)
 * - `tYears`: Time to expiry in years (T)
 * - `iv`: Annualized volatility as decimal (e.g. 0.125 for 12.5%)
 * - `rate`: Risk-free rate as decimal (e.g. 0.07)
 * - `optionType`: 'CE' | 'PE'
 * - `dayCountBasis`: affects per-day Theta scaling (365 or 252)
 */
export function priceBlack76(
  forward: number,
  strike: number,
  tYears: number,
  iv: number,
  rate: number,
  optionType: OptionType,
  dayCountBasis: DayCountBasis = 'calendar365',
): Black76Result {
  const intrinsic = optionType === 'CE' ? Math.max(0, forward - strike) : Math.max(0, strike - forward);
  const safeF = Math.max(1e-6, forward);
  const safeK = Math.max(1e-6, strike);

  if (tYears <= 1e-8 || iv <= 1e-6) {
    const disc = Math.exp(-rate * Math.max(0, tYears));
    const price = disc * intrinsic;
    const itm = optionType === 'CE' ? forward > strike : strike > forward;
    return {
      price,
      intrinsic,
      timeValue: Math.max(0, price - intrinsic),
      delta: optionType === 'CE' ? (itm ? disc : 0) : itm ? -disc : 0,
      gamma: 0,
      theta: 0,
      vega: 0,
      rho: 0,
      vanna: 0,
      charm: 0,
      vomma: 0,
      speed: 0,
      iv: Math.max(0, iv),
    };
  }

  const sqrtT = Math.sqrt(tYears);
  const volSqrtT = iv * sqrtT;
  const d1 = (Math.log(safeF / safeK) + 0.5 * iv * iv * tYears) / volSqrtT;
  const d2 = d1 - volSqrtT;
  const disc = Math.exp(-rate * tYears);
  const nd1 = normPdf(d1);

  const nd1Cdf = normCdf(d1);
  const nd2Cdf = normCdf(d2);
  const nNegD1 = normCdf(-d1);
  const nNegD2 = normCdf(-d2);

  const price =
    optionType === 'CE'
      ? disc * (safeF * nd1Cdf - safeK * nd2Cdf)
      : disc * (safeK * nNegD2 - safeF * nNegD1);

  const delta = optionType === 'CE' ? disc * nd1Cdf : -disc * nNegD1;
  const gamma = (disc * nd1) / (safeF * volSqrtT);

  // Annual theta = -dV/dT with F fixed
  const commonTerm = -(safeF * disc * nd1 * iv) / (2 * sqrtT);
  const rateTerm = rate * price;
  const thetaAnnual = commonTerm + rateTerm;
  const daysPerYear = daysPerYearForBasis(dayCountBasis);
  const theta = thetaAnnual / daysPerYear;

  // Vega per 1% IV change (0.01 volatility)
  const vega = 0.01 * safeF * disc * nd1 * sqrtT;

  // Rho per 1% interest rate change (0.01 rate) holding F fixed
  const rho = -0.01 * tYears * price;

  // Higher-order Black-76 Greeks
  // Vanna = dDelta / d(1% IV) = -(disc * n(d1) * d2 / iv) * 0.01
  const vanna = -0.01 * ((disc * nd1 * d2) / iv);
  // Charm = -dDelta / dT per day (unified for CE & PE in Black-76)
  const charm = (rate * delta + (disc * nd1 * d2) / (2 * tYears)) / daysPerYear;
  // Vomma (Volga) = d(vega_1%) / d(1% IV)
  const vomma = 0.01 * vega * ((d1 * d2) / iv);
  // Speed = dGamma / dF
  const speed = -(gamma / safeF) * (d1 / volSqrtT + 1);

  return {
    price: Math.max(0, price),
    intrinsic,
    timeValue: Math.max(0, price - intrinsic),
    delta,
    gamma,
    theta,
    vega,
    rho,
    vanna,
    charm,
    vomma,
    speed,
    iv,
  };
}

/**
 * Solve Black-76 implied volatility via Newton-Raphson with bisection fallback.
 * Returns annualized decimal volatility (e.g. 0.125) or null if price is outside arbitrage bounds.
 */
export function solveImpliedVolatility(
  marketPrice: number,
  forward: number,
  strike: number,
  tYears: number,
  rate: number,
  optionType: OptionType,
): number | null {
  if (
    !Number.isFinite(marketPrice) ||
    !Number.isFinite(forward) ||
    !Number.isFinite(strike) ||
    !Number.isFinite(tYears) ||
    !Number.isFinite(rate) ||
    tYears <= 1e-7 ||
    forward <= 0 ||
    strike <= 0 ||
    marketPrice <= 0
  ) {
    return null;
  }
  const disc = Math.exp(-rate * tYears);
  const intrinsicDisc = disc * (optionType === 'CE' ? Math.max(0, forward - strike) : Math.max(0, strike - forward));
  const upperBound = disc * (optionType === 'CE' ? forward : strike);
  if (marketPrice < intrinsicDisc - 1e-4 || marketPrice > upperBound + 1e-4) return null;
  // Price at (discounted) intrinsic carries no vol information (deep ITM):
  // IV is unidentifiable, return null instead of a fabricated guess.
  if (marketPrice - intrinsicDisc < 1e-6) return null;

  // 1. Newton-Raphson warm start
  let sigma = 0.2;
  for (let i = 0; i < 20; i++) {
    const res = priceBlack76(forward, strike, tYears, sigma, rate, optionType);
    const diff = res.price - marketPrice;
    if (Math.abs(diff) < 1e-7 && res.vega * 100 > 1e-4) return sigma;
    const vegaAbs = res.vega * 100; // per 1.0 sigma
    if (vegaAbs < 1e-7) break;
    const next = sigma - diff / vegaAbs;
    if (next <= 1e-4 || next > 5.0 || !Number.isFinite(next)) break;
    sigma = next;
  }

  // 2. Bracketed bisection fallback (guaranteed convergence)
  let lo = 1e-4;
  let hi = 5.0;
  const fLo = priceBlack76(forward, strike, tYears, lo, rate, optionType).price - marketPrice;
  const fHi = priceBlack76(forward, strike, tYears, hi, rate, optionType).price - marketPrice;
  if (fLo > 0 || fHi < 0) return null;

  for (let i = 0; i < 64; i++) {
    const mid = 0.5 * (lo + hi);
    const fMid = priceBlack76(forward, strike, tYears, mid, rate, optionType).price - marketPrice;
    if (Math.abs(fMid) < 1e-7 || hi - lo < 1e-7) return mid;
    if (fMid < 0) lo = mid;
    else hi = mid;
  }
  return 0.5 * (lo + hi);
}

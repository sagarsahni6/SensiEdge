import type { DayCountBasis } from '../types/strategy';

const IST_EXPIRY_HOUR_UTC = 10; // 15:30 IST === 10:00 UTC
const IST_EXPIRY_MIN_UTC = 0;

export function getExpiryTimestampMs(expiryIso: string): number {
  const m = expiryIso.match(/^(\d{4})-(\d{2})-(\d{2})$/);
  if (!m) throw new RangeError(`Invalid expiry date (expected YYYY-MM-DD): ${expiryIso}`);
  return Date.UTC(Number(m[1]), Number(m[2]) - 1, Number(m[3]), IST_EXPIRY_HOUR_UTC, IST_EXPIRY_MIN_UTC, 0, 0);
}

export function daysPerYearForBasis(basis: DayCountBasis): number {
  return basis === 'trading252' ? 252 : 365;
}

/**
 * Counts weekday trading fraction between startMs and endMs (IST 09:15 - 15:30 = 6.25 hrs).
 */
function tradingDaysBetween(startMs: number, endMs: number): number {
  if (endMs <= startMs) return 0;
  const totalCalDays = (endMs - startMs) / 86400_000;
  // Walk full days quickly (expiries are typically < 365 days away)
  let trading = 0;
  const stepMs = 86400_000;
  const startDay = new Date(startMs);
  startDay.setUTCHours(10, 0, 0, 0);

  if (totalCalDays <= 1.0) {
    const dow = new Date(endMs).getUTCDay();
    if (dow === 0 || dow === 6) return 0;
    return Math.min(1, totalCalDays * (24 / 6.25));
  }

  let cursor = startMs;
  const endDayStart = new Date(endMs);
  endDayStart.setUTCHours(0, 0, 0, 0);

  // Fractional first day
  const firstEnd = new Date(cursor);
  firstEnd.setUTCHours(10, 0, 0, 0); // 15:30 IST
  const dowFirst = firstEnd.getUTCDay();
  if (dowFirst !== 0 && dowFirst !== 6) {
    const remMs = firstEnd.getTime() - cursor;
    if (remMs > 0) {
      trading += Math.min(1, remMs / (6.25 * 3600_000));
    }
  }

  const nextDay = new Date(cursor);
  nextDay.setUTCDate(nextDay.getUTCDate() + 1);
  nextDay.setUTCHours(10, 0, 0, 0);
  let t = nextDay.getTime();
  while (t <= endMs) {
    const dow = new Date(t).getUTCDay();
    if (dow !== 0 && dow !== 6) trading += 1;
    t += stepMs;
  }
  return Math.max(0, trading);
}

export function computeYearsToExpiry(
  expiryIso: string,
  fromMs = Date.now(),
  basis: DayCountBasis = 'calendar365',
): number {
  const expMs = getExpiryTimestampMs(expiryIso);
  if (expMs <= fromMs) return 0;
  if (basis === 'trading252') {
    return Math.max(0, tradingDaysBetween(fromMs, expMs) / 252);
  }
  return Math.max(0, (expMs - fromMs) / (365 * 86400_000));
}

export function computeDaysToExpiry(
  expiryIso: string,
  fromMs = Date.now(),
  basis: DayCountBasis = 'calendar365',
): number {
  return computeYearsToExpiry(expiryIso, fromMs, basis) * daysPerYearForBasis(basis);
}

export function computeYearsBetween(
  fromIsoOrMs: string | number,
  expiryIso: string,
  basis: DayCountBasis = 'calendar365',
): number {
  const fromMs = typeof fromIsoOrMs === 'number' ? fromIsoOrMs : getExpiryTimestampMs(fromIsoOrMs);
  return computeYearsToExpiry(expiryIso, fromMs, basis);
}

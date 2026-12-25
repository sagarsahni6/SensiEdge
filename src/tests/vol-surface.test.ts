import { describe, expect, it } from 'vitest';
import { buildExpiryVolSmile, buildTermStructure, queryVolAtScenario } from '../engine/vol-surface';
import type { ExpiryChainData, OptionContract } from '../types/market';

function mkChain(expiry: string, fwd: number, atmIv: number, skewPer100 = 0.008): ExpiryChainData {
  const calls: Record<number, OptionContract> = {};
  const puts: Record<number, OptionContract> = {};
  for (let k = fwd - 600; k <= fwd + 600; k += 100) {
    const steps = (fwd - k) / 100; // positive for OTM puts
    const iv = Math.max(0.06, atmIv + steps * skewPer100);
    const base: OptionContract = {
      underlying: 'NIFTY',
      expiry,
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
  return { expiry, atmStrike: fwd, atmIv, futurePrice: fwd, calls, puts, source: 'API', updatedAt: 1 };
}

describe('Vol Surface: Sticky-Delta vs Sticky-Strike & Term Structure', () => {
  it('raises implied vol on downward spot shift under sticky-delta on a put-skewed smile', () => {
    const chain = mkChain('2026-12-29', 25300, 0.14, 0.01);
    const smile = buildExpiryVolSmile(chain);
    const baseIv = 0.14;
    // Strike 25300 when spot drops to 25000 becomes OTM/ITM shifted: ln(25300/25000) > 0 => lower IV side of negative skew
    const sdUp = queryVolAtScenario(baseIv, 25300, 25300, 25600, smile, 'sticky_delta', 0);
    const sdDn = queryVolAtScenario(baseIv, 25300, 25300, 25000, smile, 'sticky_delta', 0);
    const ssDn = queryVolAtScenario(baseIv, 25300, 25300, 25000, smile, 'sticky_strike', 0);

    expect(ssDn).toBeCloseTo(baseIv, 6);
    expect(sdUp).not.toBeCloseTo(sdDn, 3);
    expect(sdUp).toBeGreaterThan(sdDn); // market rally pulls strike toward put wing => higher IV in put-skewed smile
  });

  it('detects contango & backwardation term structure regimes', () => {
    const c1 = mkChain('2026-12-29', 25300, 0.11);
    const c2 = mkChain('2027-01-25', 25350, 0.15);
    const contango = buildTermStructure({ '2026-12-29': c1, '2027-01-25': c2 }, (e) => (e === '2026-12-29' ? 5 : 32));
    expect(contango.regime).toBe('CONTANGO');
    expect(contango.slopePts).toBeCloseTo(4.0, 1);

    const b1 = mkChain('2026-12-29', 25300, 0.19);
    const b2 = mkChain('2027-01-25', 25350, 0.14);
    const back = buildTermStructure({ '2026-12-29': b1, '2027-01-25': b2 }, (e) => (e === '2026-12-29' ? 5 : 32));
    expect(back.regime).toBe('BACKWARDATION');
    expect(back.slopePts).toBeCloseTo(-5.0, 1);
  });
});

import { describe, expect, it } from 'vitest';
import { priceBlack76 } from '../engine/black76';
import { DEFAULT_CHARGES_CONFIG } from '../engine/charges';
import { evaluateExitRules, positionLegsFromCaptured, positionMtm } from '../engine/exit-manager';
import { DEFAULT_MARGIN_CONFIG } from '../engine/margin';
import {
  builderGate,
  isOverlayAction,
  isSensibullSenderUrl,
  overlayStatusLabel,
  validateBuilderLegs,
  type DockState,
} from '../engine/overlay-gate';
import { analyzeStrategy, DEFAULT_PRICING_CONFIG } from '../engine/payoff';
import { computeRiskHeat, killSwitchGate, stressLab } from '../engine/risk-heat';
import { simulateRoll } from '../engine/roll-simulator';
import { DEFAULT_PROFIT_SETTINGS, type StrategyLeg } from '../types/strategy';
import type { ExpiryChainData, OptionContract, UnderlyingMarketState } from '../types/market';

const NOW = Date.UTC(2026, 11, 25, 10, 0, 0);
const EXP = '2026-12-29';

function leg(partial: Partial<StrategyLeg>): StrategyLeg {
  return {
    id: 'l', underlying: 'NIFTY', expiry: EXP, strike: 25300, optionType: 'CE',
    action: 'SELL', lots: 1, lotSize: 65, entryPrice: 100, currentLtp: 60, iv: 0.14,
    forwardPrice: 25300, bid: 59, ask: 61, priceSource: 'EXECUTABLE', ...partial,
  };
}

function mkMarket(): UnderlyingMarketState {
  const calls: Record<number, OptionContract> = {};
  const puts: Record<number, OptionContract> = {};
  for (let k = 24800; k <= 25800; k += 100) {
    const c = priceBlack76(25300, k, 4 / 365, 0.14, 0.07, 'CE');
    const p = priceBlack76(25300, k, 4 / 365, 0.14, 0.07, 'PE');
    const mk = (type: 'CE' | 'PE', price: number, greeks: typeof c): OptionContract => ({
      underlying: 'NIFTY', expiry: EXP, strike: k, optionType: type, lotSize: 65,
      ltp: Math.max(1, price), bid: Math.max(0.05, price - 1), ask: price + 1,
      oi: 1_000_000, oiChange: 0, volume: 100_000, iv: 0.14, greeks,
      isLiquid: true, liquidityWarnings: [], source: 'API', updatedAt: NOW,
    });
    calls[k] = mk('CE', c.price, c);
    puts[k] = mk('PE', p.price, p);
  }
  const chain: ExpiryChainData = {
    expiry: EXP, atmStrike: 25300, atmIv: 0.14, futurePrice: 25300,
    calls, puts, source: 'API', updatedAt: NOW,
  };
  return {
    underlying: 'NIFTY', isIndex: true,
    spotPrice: { value: 25300, source: 'API', updatedAt: NOW },
    spotChangePct: { value: 0, source: 'API', updatedAt: NOW },
    lotSize: 65, selectedExpiry: EXP, availableExpiries: [EXP],
    chains: { [EXP]: chain }, metrics: {}, oiProfile: [], sources: [],
    tickCount: 1, lastUpdatedAt: NOW,
  };
}

const condor = (): StrategyLeg[] => [
  leg({ id: 'a', strike: 25100, optionType: 'PE', entryPrice: 80, currentLtp: 30, bid: 29, ask: 31 }),
  leg({ id: 'b', strike: 24900, optionType: 'PE', action: 'BUY', entryPrice: 40, currentLtp: 12, bid: 11, ask: 13 }),
  leg({ id: 'c', strike: 25500, optionType: 'CE', entryPrice: 80, currentLtp: 30, bid: 29, ask: 31 }),
  leg({ id: 'd', strike: 25700, optionType: 'CE', action: 'BUY', entryPrice: 40, currentLtp: 12, bid: 11, ask: 13 }),
];

describe('Bundle B — exit manager', () => {
  it('MTM at executable exit prices; unknown entry = unavailable, never invented', () => {
    const mtm = positionMtm(condor());
    // shorts buy back at ask 31, longs sell at bid 11
    const expected = 65 * ((80 - 31) + (11 - 40) + (80 - 31) + (11 - 40));
    expect(mtm.mtmInr).toBe(expected);
    expect(mtm.netPremium).toBe(65 * (80 - 40 + 80 - 40));
    const unknown = positionMtm([leg({ entryPrice: 0 })]);
    expect(unknown.mtmInr).toBeNull();
    expect(unknown.entryKnown).toBe(false);
  });

  it('TP rule fires at >=50% of credit; strike touch fires', () => {
    const legs = condor();
    const analytics = analyzeStrategy(legs, 25300, 25300, true, DEFAULT_PRICING_CONFIG, DEFAULT_CHARGES_CONFIG, DEFAULT_MARGIN_CONFIG);
    const alerts = evaluateExitRules({ legs, analytics, spot: 25300, nowMs: NOW });
    expect(alerts.some((a) => a.level === 'TP')).toBe(true);
    const touched = evaluateExitRules({ legs, analytics, spot: 25600, nowMs: NOW });
    expect(touched.some((a) => a.level === 'STRIKE')).toBe(true);
  });

  it('captured positions convert with entry-gap warning', () => {
    const legs = positionLegsFromCaptured(
      [{ underlying: 'NIFTY', expiry: EXP, strike: 25300, instrumentType: 'CE', action: 'SELL', lots: 1, lotSize: 65, entryPrice: 0 }],
      mkMarket(),
    );
    expect(legs).toHaveLength(1);
    expect(legs[0].currentLtp).toBeGreaterThan(0);
    expect(legs[0].warnings?.join(' ')).toMatch(/not captured/);
  });
});

describe('Bundle B — roll mark-to-market + risk heat + kill switch', () => {
  it('roll cashflow uses current executable prices incl charges, verdict present', () => {
    const original = condor();
    const adjusted = condor().map((l) => ({ ...l, id: `${l.id}-r`, entryPrice: l.currentLtp }));
    const cmp = simulateRoll(original, adjusted, 'test', mkMarket(), DEFAULT_PRICING_CONFIG, DEFAULT_CHARGES_CONFIG, DEFAULT_MARGIN_CONFIG);
    expect(cmp.rollCharges).toBeGreaterThan(0);
    expect(cmp.closePnl).not.toBeNull();
    expect(['ROLL', 'CLOSE', 'HOLD']).toContain(cmp.verdict);
    // closing identical book and reopening it must cost spread+charges, not fabricate credit
    expect(cmp.rollCashflow).toBeLessThan(0);
  });

  it('risk heat aggregates and stress headroom = capital - margin - loss', () => {
    const legs = condor();
    const analytics = analyzeStrategy(legs, 25300, 25300, true, DEFAULT_PRICING_CONFIG, DEFAULT_CHARGES_CONFIG, DEFAULT_MARGIN_CONFIG);
    const book = { symbol: 'NIFTY', isIndex: true, spot: 25300, legs, analytics };
    const heat = computeRiskHeat([book], NOW);
    expect(heat.totalMargin).toBeGreaterThan(0);
    expect(heat.shocks).toHaveLength(8);
    const stress = stressLab([book], 500000, NOW);
    for (const row of stress) {
      expect(row.marginHeadroom).toBe(Math.round(500000 - heat.totalMargin + Math.min(0, row.pnl)));
    }
  });

  it('kill switch: daily loss / positions / pause block; drawdown ladder halves', () => {
    const s = DEFAULT_PROFIT_SETTINGS;
    expect(killSwitchGate({ capital: 500000, dailyPnl: -20000, openPositions: 1, drawdownPct: 0, manuallyPaused: false }, s).blocked).toBe(true);
    expect(killSwitchGate({ capital: 500000, dailyPnl: 0, openPositions: 4, drawdownPct: 0, manuallyPaused: false }, s).blocked).toBe(true);
    expect(killSwitchGate({ capital: 500000, dailyPnl: 0, openPositions: 0, drawdownPct: 0, manuallyPaused: true }, s).blocked).toBe(true);
    const ladder = killSwitchGate({ capital: 500000, dailyPnl: 0, openPositions: 0, drawdownPct: 6, manuallyPaused: false }, s);
    expect(ladder.blocked).toBe(false);
    expect(ladder.sizeMultiplier).toBe(0.5);
    expect(killSwitchGate({ capital: 500000, dailyPnl: 1000, openPositions: 1, drawdownPct: 1, manuallyPaused: false }, s).blocked).toBe(false);
  });
});

describe('Floating dock overlay gating', () => {
  const dock = (partial: Partial<DockState>): DockState => ({
    updatedAt: NOW, verdict: 'MODERATE', topPickLabel: 'NIFTY Iron Condor',
    selected: {
      name: 'Iron Condor', underlying: 'NIFTY',
      legs: [{ expiry: EXP, strike: 25500, optionType: 'CE', action: 'SELL', lots: 1, lotSize: 65, entryPrice: 80 }],
    },
    gatesPass: true, gateReason: '', alertsPaused: false, killSwitchBlocked: false, ...partial,
  });

  it('builder only when selected + fresh + gates pass + not NO-TRADE/kill', () => {
    expect(builderGate(dock({}), NOW).enabled).toBe(true);
    expect(builderGate(dock({ verdict: 'NO_TRADE' }), NOW).enabled).toBe(false);
    expect(builderGate(dock({ killSwitchBlocked: true }), NOW).enabled).toBe(false);
    expect(builderGate(dock({ selected: null }), NOW).enabled).toBe(false);
    expect(builderGate(dock({}), NOW + 61_000).enabled).toBe(false);
    expect(builderGate(null, NOW).enabled).toBe(false);
  });

  it('sender + action + leg validation reject page-forged input', () => {
    expect(isSensibullSenderUrl('https://web.sensibull.com/option-chain')).toBe(true);
    expect(isSensibullSenderUrl('https://evil.example.com/')).toBe(false);
    expect(isSensibullSenderUrl('https://web.sensibull.com.evil.com/')).toBe(false);
    expect(isOverlayAction('open-builder')).toBe(true);
    expect(isOverlayAction('place-order')).toBe(false);
    expect(validateBuilderLegs(dock({}).selected!.legs)).toBe(true);
    expect(validateBuilderLegs([{ expiry: 'x', strike: -1, optionType: 'CE', action: 'SELL', lots: 999, lotSize: 65 }])).toBe(false);
    expect(validateBuilderLegs('nope')).toBe(false);
  });

  it('status label honest: unavailable / stale NO-TRADE / live top pick', () => {
    expect(overlayStatusLabel({ chainAgeSec: null, verdict: null, topPickLabel: null })).toMatch(/UNAVAILABLE/);
    expect(overlayStatusLabel({ chainAgeSec: 90, verdict: 'MODERATE', topPickLabel: 'x' })).toMatch(/STALE.*NO-TRADE/);
    expect(overlayStatusLabel({ chainAgeSec: 5, verdict: 'NO_TRADE', topPickLabel: null })).toMatch(/LIVE.*NO-TRADE/);
    expect(overlayStatusLabel({ chainAgeSec: 5, verdict: 'MODERATE', topPickLabel: 'NIFTY Condor' })).toMatch(/Top: NIFTY Condor/);
  });
});

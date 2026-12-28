import { describe, expect, it } from 'vitest';
import {
  builderGate,
  isOverlayAction,
  isSensibullSenderUrl,
  overlayStatusLabel,
  validateBuilderLegs,
  type DockState,
} from '../engine/overlay-gate';

const NOW = Date.UTC(2026, 11, 25, 10, 0, 0);
const EXP = '2026-12-29';

describe('Floating dock overlay gating', () => {
  const dock = (partial: Partial<DockState>): DockState => ({
    updatedAt: NOW, verdict: 'MODERATE', topPickLabel: 'NIFTY Iron Condor',
    selected: {
      name: 'Iron Condor', underlying: 'NIFTY',
      legs: [{ expiry: EXP, strike: 25500, optionType: 'CE', action: 'SELL', lots: 1, lotSize: 65, entryPrice: 80 }],
    },
    gatesPass: true, gateReason: '', ...partial,
  });

  it('builder manual hand-off only when selected + fresh + freshness gate passes', () => {
    expect(builderGate(dock({}), NOW).enabled).toBe(true);
    expect(builderGate(dock({ verdict: 'NO_TRADE' }), NOW).enabled).toBe(true); // verdict label never blocks manual Builder
    expect(builderGate(dock({ gatesPass: false, gateReason: 'stale' }), NOW).enabled).toBe(false);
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

  it('status label honest: unavailable / stale / live top pick', () => {
    expect(overlayStatusLabel({ chainAgeSec: null, verdict: null, topPickLabel: null })).toMatch(/UNAVAILABLE/);
    expect(overlayStatusLabel({ chainAgeSec: 90, verdict: 'MODERATE', topPickLabel: 'x' })).toMatch(/STALE/);
    expect(overlayStatusLabel({ chainAgeSec: 5, verdict: 'NO_TRADE', topPickLabel: null })).toMatch(/LIVE/);
    expect(overlayStatusLabel({ chainAgeSec: 5, verdict: 'MODERATE', topPickLabel: 'NIFTY Condor' })).toMatch(/Top: NIFTY Condor/);
  });
});

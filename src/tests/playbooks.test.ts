import { describe, expect, it } from 'vitest';
import { applyPlaybook, BUILTIN_PLAYBOOKS } from '../engine/playbooks';
import { DEFAULT_GENERATOR_FILTERS as DEFAULT_FILTERS } from '../engine/generator';

describe('Playbooks', () => {
  it('ships 5 valid built-in starter playbooks and applies patches cleanly', () => {
    expect(BUILTIN_PLAYBOOKS.length).toBe(5);
    for (const pb of BUILTIN_PLAYBOOKS) {
      const merged = applyPlaybook(DEFAULT_FILTERS, pb);
      expect(merged.enabledFamilies.length).toBeGreaterThan(0);
      const w = merged.weights;
      expect(w.pop + w.rewardRisk + w.expectedValue + w.roi + w.regimeFit + w.liquidity + w.historicalAccuracy).toBeCloseTo(100, 0);
      expect(pb.patch.maxLossCap ?? null).toBeNull();
      expect(pb.patch.minPopPct ?? 0).toBe(0);
    }
  });
});

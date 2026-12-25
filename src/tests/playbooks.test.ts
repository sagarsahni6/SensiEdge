import { describe, expect, it } from 'vitest';
import { applyPlaybook, BUILTIN_PLAYBOOKS } from '../engine/playbooks';
import { DEFAULT_FILTERS } from '../store/useAppStore';

describe('Playbooks', () => {
  it('ships 5 valid built-in starter playbooks and applies patches cleanly', () => {
    expect(BUILTIN_PLAYBOOKS.length).toBe(5);
    for (const pb of BUILTIN_PLAYBOOKS) {
      const merged = applyPlaybook(DEFAULT_FILTERS, pb);
      expect(merged.enabledFamilies.length).toBeGreaterThan(0);
      expect(merged.weights.pop + merged.weights.romEv + merged.weights.oiSafety + merged.weights.greeksQuality + merged.weights.liquidityCost).toBeGreaterThan(0);
    }
  });
});

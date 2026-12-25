import type { GeneratorFilters } from '../types/strategy';

export interface StrategyPlaybook {
  id: string;
  name: string;
  description: string;
  isBuiltin: boolean;
  patch: Partial<GeneratorFilters>;
}

export const BUILTIN_PLAYBOOKS: StrategyPlaybook[] = [
  {
    id: 'builtin-expiry-theta',
    name: 'Expiry Theta Scalp',
    description: 'High-POP neutral decay around ATM/walls (Short Strangle, Iron Fly, Iron Condor).',
    isBuiltin: true,
    patch: {
      mode: 'auto',
      enabledFamilies: ['iron_fly', 'iron_condor', 'short_strangle', 'jade_lizard'],
      minPopPct: 55,
      maxLegs: 4,
      enforceLiquidity: true,
      skipBlockedStrikes: true,
      weights: { pop: 30, romEv: 20, oiSafety: 25, greeksQuality: 15, liquidityCost: 10 },
    },
  },
  {
    id: 'builtin-high-iv-condor',
    name: 'High-IV Weekly Condor',
    description: 'Defined-risk short-vol anchored outside dominant Call/Put OI walls.',
    isBuiltin: true,
    patch: {
      mode: 'auto',
      enabledFamilies: ['iron_condor', 'iron_fly', 'bull_put_spread', 'bear_call_spread'],
      minPopPct: 60,
      maxLegs: 4,
      enforceLiquidity: true,
      skipBlockedStrikes: true,
      weights: { pop: 25, romEv: 20, oiSafety: 30, greeksQuality: 15, liquidityCost: 10 },
    },
  },
  {
    id: 'builtin-low-iv-calendar',
    name: 'Low-IV Calendar Edge',
    description: 'Positive-Vega time spreads exploiting contango IV term structure.',
    isBuiltin: true,
    patch: {
      mode: 'auto',
      enabledFamilies: ['call_calendar', 'put_calendar', 'double_calendar', 'call_diagonal', 'put_diagonal'],
      minPopPct: 30,
      maxLegs: 4,
      enforceLiquidity: true,
      skipBlockedStrikes: true,
      weights: { pop: 20, romEv: 25, oiSafety: 15, greeksQuality: 25, liquidityCost: 15 },
    },
  },
  {
    id: 'builtin-directional-debit',
    name: 'Momentum Debit',
    description: 'Clean directional R:R setups when PCR & OI flow confirm trend.',
    isBuiltin: true,
    patch: {
      mode: 'auto',
      enabledFamilies: ['bull_call_spread', 'bear_put_spread', 'call_diagonal', 'put_diagonal', 'call_backspread', 'put_backspread'],
      minPopPct: 35,
      minRiskReward: 1.0,
      maxLegs: 3,
      enforceLiquidity: true,
      skipBlockedStrikes: true,
      weights: { pop: 20, romEv: 30, oiSafety: 15, greeksQuality: 20, liquidityCost: 15 },
    },
  },
  {
    id: 'builtin-conservative-defined',
    name: 'Conservative Defined-Risk',
    description: 'Strict ₹5,000 max-loss cap, zero naked legs, POP ≥ 60%.',
    isBuiltin: true,
    patch: {
      mode: 'auto',
      enabledFamilies: ['iron_condor', 'bull_put_spread', 'bear_call_spread', 'long_call_butterfly', 'long_put_butterfly'],
      maxLossCap: 5000,
      minPopPct: 60,
      maxLegs: 4,
      enforceLiquidity: true,
      skipBlockedStrikes: true,
      weights: { pop: 35, romEv: 15, oiSafety: 25, greeksQuality: 10, liquidityCost: 15 },
    },
  },
];

export function applyPlaybook(
  current: GeneratorFilters,
  playbook: StrategyPlaybook,
): GeneratorFilters {
  return {
    ...current,
    ...playbook.patch,
    weights: playbook.patch.weights
      ? { ...current.weights, ...playbook.patch.weights }
      : current.weights,
  };
}

import type { GeneratorFilters } from '../types/strategy';

/**
 * Playbooks are explicit user-selected family/weight presets. They carry
 * no hidden max-loss, margin, POP or R:R caps; balanced weights are
 * normalized by the ranking layer.
 */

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
      maxLegs: 4,
      enforceLiquidity: true,
      skipBlockedStrikes: true,
      weights: { pop: 30, rewardRisk: 15, expectedValue: 20, roi: 5, regimeFit: 15, liquidity: 10, historicalAccuracy: 5 },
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
      maxLegs: 4,
      enforceLiquidity: true,
      skipBlockedStrikes: true,
      weights: { pop: 25, rewardRisk: 20, expectedValue: 20, roi: 10, regimeFit: 10, liquidity: 10, historicalAccuracy: 5 },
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
      maxLegs: 4,
      enforceLiquidity: true,
      skipBlockedStrikes: true,
      weights: { pop: 20, rewardRisk: 15, expectedValue: 20, roi: 10, regimeFit: 20, liquidity: 10, historicalAccuracy: 5 },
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
      maxLegs: 3,
      enforceLiquidity: true,
      skipBlockedStrikes: true,
      weights: { pop: 15, rewardRisk: 25, expectedValue: 25, roi: 15, regimeFit: 10, liquidity: 5, historicalAccuracy: 5 },
    },
  },
  {
    id: 'builtin-conservative-defined',
    name: 'Defined-Risk Families (explicit)',
    description: 'Explicit user-selected defined-risk families only; no hidden max-loss/POP cap — max loss is display-only.',
    isBuiltin: true,
    patch: {
      mode: 'auto',
      enabledFamilies: ['iron_condor', 'bull_put_spread', 'bear_call_spread', 'long_call_butterfly', 'long_put_butterfly'],
      maxLegs: 4,
      enforceLiquidity: true,
      skipBlockedStrikes: true,
      weights: { pop: 35, rewardRisk: 20, expectedValue: 15, roi: 5, regimeFit: 10, liquidity: 10, historicalAccuracy: 5 },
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

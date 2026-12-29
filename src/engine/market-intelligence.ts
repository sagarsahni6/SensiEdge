import type { IntradaySnapshotRow, UnderlyingMarketState } from '../types/market';
import type { StrategyFamilyId } from '../types/strategy';
import { analyzeMarketBias } from './bias';

/**
 * Market-regime classification as decision support: a graded fit score
 * and reasons, never a family block or hidden threshold. Signals that
 * are not captured stay unavailable and raise uncertainty instead of
 * being replaced with invented values.
 */

export type MarketRegimeLabel =
  | 'strong bullish'
  | 'bullish'
  | 'neutral'
  | 'range-bound'
  | 'bearish'
  | 'strong bearish'
  | 'high volatility'
  | 'volatility expansion'
  | 'volatility contraction'
  | 'unclear';

export interface MarketRegimeSignals {
  trendPct?: number | null;
  ivChangePts?: number | null;
  ivp?: number | null;
  atmIvPct?: number | null;
  pcr?: number | null;
  maxPainDistancePct?: number | null;
  /** Sign/magnitude of net GEX if computed elsewhere; null = unavailable. */
  netGex?: number | null;
  spotChangePct?: number | null;
  biasDirection?: 'BULLISH' | 'BEARISH' | 'NEUTRAL' | 'VOLATILE' | null;
}

export interface MarketRegimeReport {
  regime: MarketRegimeLabel;
  label: string;
  reasons: string[];
  conflictingSignals: string[];
  uncertainty: 'LOW' | 'MEDIUM' | 'HIGH';
  uncertaintyReasons: string[];
  caveats: string[];
  signals: Required<{ [K in keyof MarketRegimeSignals]: MarketRegimeSignals[K] }>;
  /** Graded 0-100 fit per family, or null when the regime is unclear. */
  familyFitScores: Partial<Record<StrategyFamilyId, number | null>>;
  fitForFamily: (family: StrategyFamilyId, category?: string) => number | null;
}

const BULLISH_FAMILIES: StrategyFamilyId[] = [
  'long_call', 'bull_call_spread', 'bull_put_spread', 'jade_lizard',
  'call_ratio_spread', 'call_diagonal', 'call_backspread',
];
const BEARISH_FAMILIES: StrategyFamilyId[] = [
  'long_put', 'bear_put_spread', 'bear_call_spread', 'reverse_jade_lizard',
  'put_ratio_spread', 'put_diagonal', 'put_backspread',
];
const NEUTRAL_FAMILIES: StrategyFamilyId[] = [
  'iron_condor', 'iron_fly', 'short_strangle', 'short_straddle',
  'broken_wing_butterfly', 'long_call_butterfly', 'long_put_butterfly',
  'jade_lizard', 'reverse_jade_lizard',
];
const LONG_VOL_FAMILIES: StrategyFamilyId[] = [
  'long_straddle', 'long_strangle', 'call_backspread', 'put_backspread',
  'long_call', 'long_put',
];
const CALENDAR_FAMILIES: StrategyFamilyId[] = [
  'call_calendar', 'put_calendar', 'double_calendar', 'call_diagonal', 'put_diagonal',
];
const SHORT_VOL_FAMILIES: StrategyFamilyId[] = [
  'iron_condor', 'iron_fly', 'short_strangle', 'short_straddle',
  'bull_put_spread', 'bear_call_spread', 'jade_lizard', 'reverse_jade_lizard',
];

function clamp(v: number): number {
  return Math.max(0, Math.min(100, Math.round(v)));
}

/**
 * Graded family fit for a regime. Returns null for 'unclear' so the
 * ranking layer excludes and renormalizes the factor with a label.
 * Fit is a preference score only; low fit never blocks a family.
 */
export function familyFitForRegime(
  regime: MarketRegimeLabel,
  family: StrategyFamilyId,
  category?: string,
): number | null {
  if (regime === 'unclear') return null;
  const inList = (list: StrategyFamilyId[]) => list.includes(family);
  switch (regime) {
    case 'strong bullish':
      if (inList(BULLISH_FAMILIES)) return 90;
      if (inList(BEARISH_FAMILIES)) return 15;
      if (category === 'NEUTRAL') return 35;
      return 50;
    case 'bullish':
      if (inList(BULLISH_FAMILIES)) return 78;
      if (inList(BEARISH_FAMILIES)) return 28;
      if (category === 'NEUTRAL') return 52;
      return 55;
    case 'strong bearish':
      if (inList(BEARISH_FAMILIES)) return 90;
      if (inList(BULLISH_FAMILIES)) return 15;
      if (category === 'NEUTRAL') return 35;
      return 50;
    case 'bearish':
      if (inList(BEARISH_FAMILIES)) return 78;
      if (inList(BULLISH_FAMILIES)) return 28;
      if (category === 'NEUTRAL') return 52;
      return 55;
    case 'range-bound':
      if (inList(NEUTRAL_FAMILIES)) return 88;
      if (inList(CALENDAR_FAMILIES)) return 72;
      if (inList(LONG_VOL_FAMILIES)) return 30;
      return 50;
    case 'neutral':
      if (inList(NEUTRAL_FAMILIES)) return 70;
      if (inList(CALENDAR_FAMILIES)) return 65;
      return 55;
    case 'high volatility':
      if (inList(SHORT_VOL_FAMILIES)) return 72;
      if (inList(CALENDAR_FAMILIES)) return 62;
      if (inList(LONG_VOL_FAMILIES)) return 38;
      return 52;
    case 'volatility expansion':
      if (inList(LONG_VOL_FAMILIES)) return 88;
      if (inList(CALENDAR_FAMILIES)) return 70;
      if (inList(SHORT_VOL_FAMILIES)) return 25;
      return 50;
    case 'volatility contraction':
      if (inList(SHORT_VOL_FAMILIES)) return 85;
      if (inList(CALENDAR_FAMILIES)) return 55;
      if (inList(LONG_VOL_FAMILIES)) return 25;
      return 50;
    default:
      return null;
  }
}

export function classifyMarketRegimeFromSignals(input: MarketRegimeSignals): MarketRegimeReport {
  const signals: MarketRegimeReport['signals'] = {
    trendPct: input.trendPct ?? input.spotChangePct ?? null,
    ivChangePts: input.ivChangePts ?? null,
    ivp: input.ivp ?? null,
    atmIvPct: input.atmIvPct ?? null,
    pcr: input.pcr ?? null,
    maxPainDistancePct: input.maxPainDistancePct ?? null,
    netGex: input.netGex ?? null,
    spotChangePct: input.spotChangePct ?? null,
    biasDirection: input.biasDirection ?? null,
  };
  const reasons: string[] = [];
  const conflictingSignals: string[] = [];
  const uncertaintyReasons: string[] = [];
  const caveats: string[] = [];

  if (signals.pcr !== null) {
    caveats.push('PCR is an open-interest ratio, not directional proof; it can reflect hedging as well as writing.');
  }
  if (signals.maxPainDistancePct !== null) {
    caveats.push('Max Pain is a static OI calculation; price is not required to converge to it.');
  }
  if (signals.netGex !== null) {
    caveats.push('GEX assumes a dealer positioning sign convention; the true dealer book is not observed.');
  }

  const trend = signals.trendPct;
  const ivChange = signals.ivChangePts;
  const ivp = signals.ivp;

  let directional: MarketRegimeLabel | null = null;
  if (trend !== null) {
    if (trend >= 1.2) directional = 'strong bullish';
    else if (trend >= 0.35) directional = 'bullish';
    else if (trend <= -1.2) directional = 'strong bearish';
    else if (trend <= -0.35) directional = 'bearish';
    else if (Math.abs(trend) <= 0.15) directional = 'range-bound';
    else directional = 'neutral';
    reasons.push(`Trend ${trend >= 0 ? '+' : ''}${trend.toFixed(2)}% over the measured window.`);
  }
  if (signals.biasDirection === 'BULLISH' && directional && directional.includes('bearish')) {
    conflictingSignals.push('OI/PCR bias leans bullish while measured trend is bearish.');
  }
  if (signals.biasDirection === 'BEARISH' && directional && directional.includes('bullish')) {
    conflictingSignals.push('OI/PCR bias leans bearish while measured trend is bullish.');
  }
  if (signals.pcr !== null && trend !== null) {
    if (signals.pcr >= 1.25 && trend < -0.35) {
      conflictingSignals.push(`PCR ${signals.pcr.toFixed(2)} (often read bullish) conflicts with the downtrend.`);
    }
    if (signals.pcr <= 0.7 && trend > 0.35) {
      conflictingSignals.push(`PCR ${signals.pcr.toFixed(2)} (often read bearish) conflicts with the uptrend.`);
    }
  }

  let volRegime: MarketRegimeLabel | null = null;
  if (ivChange !== null && ivChange >= 1.5) {
    volRegime = 'volatility expansion';
    reasons.push(`ATM IV rose ${ivChange.toFixed(1)} pts over the measured window.`);
  } else if (ivChange !== null && ivChange <= -1.5) {
    volRegime = 'volatility contraction';
    reasons.push(`ATM IV fell ${Math.abs(ivChange).toFixed(1)} pts over the measured window.`);
  } else if (ivp !== null && ivp >= 75) {
    volRegime = 'high volatility';
    reasons.push(`IV percentile ${ivp.toFixed(0)} is elevated.`);
  }
  if (ivp !== null && ivp <= 20 && volRegime === null) {
    reasons.push(`IV percentile ${ivp.toFixed(0)} is low; long-vol structures pay less premium.`);
  }

  let regime: MarketRegimeLabel;
  const strongTrend = directional === 'strong bullish' || directional === 'strong bearish';
  if (volRegime === 'volatility expansion' && !strongTrend) regime = volRegime;
  else if (volRegime === 'volatility contraction' && !strongTrend) regime = volRegime;
  else if (directional !== null) regime = directional;
  else if (volRegime !== null) regime = volRegime;
  else regime = 'unclear';

  if (regime === 'unclear') {
    uncertaintyReasons.push('No measured trend or IV change is available; regime is unclear, not assumed neutral.');
  }
  if (trend === null) uncertaintyReasons.push('Trend window unavailable.');
  if (ivChange === null && ivp === null) uncertaintyReasons.push('IV change and IV percentile unavailable.');
  if (conflictingSignals.length > 0) uncertaintyReasons.push('Signals conflict (see conflictingSignals).');

  const uncertainty: MarketRegimeReport['uncertainty'] =
    regime === 'unclear' || conflictingSignals.length >= 2
      ? 'HIGH'
      : uncertaintyReasons.length > 0 || conflictingSignals.length === 1
        ? 'MEDIUM'
        : 'LOW';

  const allFamilies: StrategyFamilyId[] = [
    ...new Set([
      ...BULLISH_FAMILIES, ...BEARISH_FAMILIES, ...NEUTRAL_FAMILIES,
      ...LONG_VOL_FAMILIES, ...CALENDAR_FAMILIES, ...SHORT_VOL_FAMILIES,
    ]),
  ];
  const familyFitScores: Partial<Record<StrategyFamilyId, number | null>> = {};
  for (const f of allFamilies) {
    const fit = familyFitForRegime(regime, f);
    familyFitScores[f] = fit === null ? null : clamp(fit);
  }

  return {
    regime,
    label: regime === 'unclear' ? 'Unclear regime' : `${regime[0].toUpperCase()}${regime.slice(1)} regime`,
    reasons,
    conflictingSignals,
    uncertainty,
    uncertaintyReasons,
    caveats,
    signals,
    familyFitScores,
    fitForFamily: (family, category) => {
      const fit = familyFitForRegime(regime, family, category);
      return fit === null ? null : clamp(fit);
    },
  };
}

/** Classify from captured market state plus optional snapshot history. */
export function classifyMarketRegime(
  market: UnderlyingMarketState,
  snapshots: IntradaySnapshotRow[] = [],
  expiryHint?: string | null,
): MarketRegimeReport {
  const bias = analyzeMarketBias(market, expiryHint);
  const rows = snapshots
    .filter((r) => r.underlying.toUpperCase() === market.underlying.toUpperCase() && r.spot > 0 && Number.isFinite(r.ts))
    .sort((a, b) => a.ts - b.ts);
  let trendPct: number | null = market.spotChangePct?.value ?? null;
  let ivChangePts: number | null = null;
  if (rows.length >= 4) {
    const spot = market.spotPrice?.value ?? rows[rows.length - 1].spot;
    if (spot > 0 && rows[0].spot > 0) trendPct = ((spot - rows[0].spot) / rows[0].spot) * 100;
    const ivs = rows.filter((r) => r.atmIv !== null);
    if (ivs.length >= 2) {
      ivChangePts = (ivs[ivs.length - 1].atmIv as number) - (ivs[0].atmIv as number);
    }
  }
  const spot = bias.spot;
  return classifyMarketRegimeFromSignals({
    trendPct,
    spotChangePct: market.spotChangePct?.value ?? null,
    ivChangePts,
    ivp: bias.ivp,
    atmIvPct: bias.atmIvPct,
    pcr: bias.pcr,
    maxPainDistancePct:
      bias.maxPain !== null && spot > 0 ? ((bias.maxPain - spot) / spot) * 100 : null,
    biasDirection: bias.direction,
  });
}

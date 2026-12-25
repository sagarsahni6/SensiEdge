import type { ActionSide, OptionGreeks, OptionType } from './market';

export type DayCountBasis = 'calendar365' | 'trading252';
export type VolModel = 'sticky_delta' | 'sticky_strike' | 'flat';
export type PopModel = 'PDF' | 'LOGN';
export type BrokerPresetId = 'zerodha' | 'angel' | 'dhan' | 'upstox' | 'groww' | 'custom';
export type BiasDirection = 'BULLISH' | 'BEARISH' | 'NEUTRAL' | 'VOLATILE';
export type VolRegime = 'LOW_IV' | 'NORMAL_IV' | 'HIGH_IV';

export type StrategyFamilyId =
  | 'short_straddle'
  | 'short_strangle'
  | 'iron_fly'
  | 'iron_condor'
  | 'broken_wing_butterfly'
  | 'jade_lizard'
  | 'reverse_jade_lizard'
  | 'bull_call_spread'
  | 'bear_put_spread'
  | 'bull_put_spread'
  | 'bear_call_spread'
  | 'long_call_butterfly'
  | 'long_put_butterfly'
  | 'call_ratio_spread'
  | 'put_ratio_spread'
  | 'call_backspread'
  | 'put_backspread'
  | 'long_straddle'
  | 'long_strangle'
  | 'call_calendar'
  | 'put_calendar'
  | 'call_diagonal'
  | 'put_diagonal'
  | 'double_calendar'
  | 'custom';

export interface StrategyLeg {
  id: string;
  underlying: string;
  expiry: string; // ISO YYYY-MM-DD
  expiryLabel?: string;
  strike: number;
  optionType: OptionType;
  action: ActionSide;
  lots: number;
  lotSize: number;
  entryPrice: number; // per unit
  currentLtp: number; // per unit
  iv: number; // decimal e.g. 0.12
  forwardPrice: number;
  tradingsymbol?: string;
  oi?: number;
  volume?: number;
  greeks?: OptionGreeks;
  isLiquid?: boolean;
  warnings?: string[];
}

export interface ChargesConfig {
  preset: BrokerPresetId;
  brokeragePerOrder: number; // INR flat per executed order
  sttSellPct: number; // 0.0015 (0.15%)
  sttExercisePct: number; // 0.0015 (0.15%)
  exchangeTxnPct: number; // 0.0003553 (0.03553%)
  sebiPerCrore: number; // 10 INR per crore
  stampDutyBuyPct: number; // 0.00003 (0.003%)
  gstPct: number; // 0.18 (18%)
  includeRoundTrip: boolean;
  includeExerciseStt: boolean;
}

export interface MarginConfig {
  indexSpanPct: number; // e.g. 0.10 (10% notional)
  indexElmPct: number; // e.g. 0.02 (2% notional)
  stockSpanPct: number; // e.g. 0.16 (16% notional)
  stockElmPct: number; // e.g. 0.035 (3.5% notional)
  calendarHedgeDiscount: number; // e.g. 0.65 (65% offset on matched calendar short leg)
  spreadResidualBufferPct: number; // e.g. 0.03
  manualOverride?: number | null;
}

export interface PricingConfig {
  riskFreeRate: number; // e.g. 0.07
  dayCountBasis: DayCountBasis;
  volModel: VolModel;
  defaultTargetIvShiftPts: number; // IV pts e.g. 0, -2, +2
}

export interface ScoreWeights {
  pop: number;
  romEv: number;
  oiSafety: number;
  greeksQuality: number;
  liquidityCost: number;
}

export interface GeneratorFilters {
  mode: 'auto' | 'manual';
  manualDirection: BiasDirection;
  targetPriceLow: number | null;
  targetPriceHigh: number | null;
  targetDateIso: string | null;
  targetIvShiftPts: number;
  enabledFamilies: StrategyFamilyId[];
  primaryExpiry: string | null;
  secondaryExpiry: string | null; // for calendars/diagonals
  minLegs: number;
  maxLegs: number;
  lots: number;
  maxLossCap: number | null;
  maxMarginCap: number | null;
  minPopPct: number;
  minRiskReward: number;
  enforceLiquidity: boolean;
  skipBlockedStrikes: boolean;
  minLtp: number;
  minOi: number;
  minVolume: number;
  maxResults: number;
  weights: ScoreWeights;
}

export interface ChargesBreakdown {
  brokerage: number;
  stt: number;
  exchangeTxn: number;
  sebi: number;
  stampDuty: number;
  gst: number;
  total: number;
  entryOnlyTotal: number;
  roundTripTotal: number;
}

export interface MarginEstimate {
  estimated: number;
  source: 'EST' | 'BUILDER' | 'EXACT_V4' | 'MANUAL';
  spanApprox: number;
  exposureApprox: number;
  hedgeBenefit: number;
  peakRisk: number;
}

export interface GreekCurvePoint {
  spot: number;
  delta: number;
  gamma: number;
  theta: number;
  vega: number;
  vanna: number;
  charm: number;
}

export interface PayoffCurvePoint {
  spot: number;
  expiryGross: number;
  expiryNet: number;
  t0Net: number;
  targetNet: number;
}

export interface StrategyAnalytics {
  netPremium: number; // +credit, -debit (INR total)
  netPremiumPerUnit: number;
  maxProfit: number | null; // null => unlimited
  maxLoss: number | null; // null => unlimited
  isUnlimitedProfit: boolean;
  isUnlimitedLoss: boolean;
  breakevens: number[];
  popPct: number; // active model POP 0-100
  popLognormalPct: number; // baseline lognormal POP 0-100
  popModel: PopModel;
  expectedMove1Sd: number; // absolute INR points move around forward
  expectedMove2Sd: number;
  expectedValue: number; // INR
  riskReward: number | null; // maxProfit / maxLoss
  romPct: number | null; // (maxProfit / margin) * 100
  netGreeks: OptionGreeks;
  thetaGammaRatio: number | null;
  charges: ChargesBreakdown;
  margin: MarginEstimate;
  curve: PayoffCurvePoint[];
  greekCurves: GreekCurvePoint[];
  evalExpiry: string; // nearest leg expiry
  isMultiExpiry: boolean;
  daysToEvalExpiry: number;
  spotRef: number;
  forwardRef: number;
}

export interface ScoreBreakdown {
  total: number; // 0-100
  pop: number;
  romEv: number;
  oiSafety: number;
  greeksQuality: number;
  liquidityCost: number;
  notes: string[];
}

export interface RankedStrategy {
  id: string;
  name: string;
  family: StrategyFamilyId;
  category: 'NEUTRAL' | 'BULLISH' | 'BEARISH' | 'VOLATILITY' | 'MULTI_EXPIRY';
  legs: StrategyLeg[];
  analytics: StrategyAnalytics;
  score: ScoreBreakdown;
  generatedAt: number;
  rationale: string;
}

export interface MarketBiasReport {
  direction: BiasDirection;
  confidence: number; // 0-100
  volRegime: VolRegime;
  spot: number;
  callWallStrike: number | null;
  callWallOi: number;
  putWallStrike: number | null;
  putWallOi: number;
  topCallWalls: Array<{ strike: number; oi: number; oiChange: number }>;
  topPutWalls: Array<{ strike: number; oi: number; oiChange: number }>;
  pcr: number | null;
  maxPain: number | null;
  ivp: number | null;
  atmIvPct: number | null;
  ivSkew25d: number | null; // put25d - call25d in % pts
  futuresBuildup: 'LONG_BUILDUP' | 'SHORT_BUILDUP' | 'SHORT_COVERING' | 'LONG_UNWINDING' | 'UNKNOWN';
  recommendedFamilies: StrategyFamilyId[];
  signals: Array<{ label: string; value: string; lean: 'BULL' | 'BEAR' | 'NEUTRAL' | 'VOL' }>;
}

export interface ScenarioMatrix {
  spotShiftsPct: number[];
  spotPrices: number[];
  ivShiftsPts: number[];
  cells: number[][]; // [ivIdx][spotIdx] net P&L in INR
  targetDateIso: string;
}

export interface ExtensionSettings {
  pricing: PricingConfig;
  charges: ChargesConfig;
  margin: MarginConfig;
  freezeQtyMap: Record<string, number>;
  theme: 'dark' | 'light';
  throttleMs: number;
  autoRefreshSec: 0 | 15 | 30;
}

export interface StrategyExportV1 {
  schema: 'sensiedge-v1';
  exportedAt: string;
  underlying: string;
  name: string;
  family: StrategyFamilyId;
  legs: StrategyLeg[];
  notes?: string;
}

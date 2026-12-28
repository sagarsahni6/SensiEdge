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
  | 'long_call'
  | 'long_put'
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
  /** Executable pricing (Bundle A): entryPrice is ask (BUY) / bid (SELL) when available. */
  bid?: number | null;
  ask?: number | null;
  midPrice?: number;
  limitPrice?: number;
  spreadPct?: number | null;
  quoteUpdatedAt?: number;
  priceSource?: 'EXECUTABLE' | 'LTP';
  bidQty?: number | null;
  askQty?: number | null;
  ivSource?: 'MARKET' | 'ASSUMED' | 'UNAVAILABLE';
  dataUpdatedAt?: number;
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
  rewardRisk: number;
  expectedValue: number;
  roi: number;
  regimeFit: number;
  liquidity: number;
  historicalAccuracy: number;
}

/** Balanced default weights (sum 100). Configurable; always normalized before use. */
export const DEFAULT_SCORE_WEIGHTS: ScoreWeights = {
  pop: 25,
  rewardRisk: 20,
  expectedValue: 20,
  roi: 10,
  regimeFit: 10,
  liquidity: 10,
  historicalAccuracy: 5,
};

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
  /** Disclosed bounded candidate budget; pruning is round-robin by family. */
  candidateBudget?: number;
  /** Bundle A executable/freshness filters. maxSpreadPct applies only when bid/ask exists. */
  maxSpreadPct: number;
  maxQuoteAgeSec: number;
  freshnessMaxAgeSec: number;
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
  /** Distinct contracts (same contract/side legs share one order). */
  orderCount?: number;
  exitBasis?: string;
}

export interface MarginEstimate {
  estimated: number;
  source: 'EST' | 'BUILDER' | 'EXACT_V4' | 'MANUAL';
  spanApprox: number;
  exposureApprox: number;
  hedgeBenefit: number;
  peakRisk: number;
  label?: string;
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
  rewardRiskLabel: string;
  roiPct: number | null;
  expectedRoiPct: number | null;
  roiDenominator: number | null;
  roiDenominatorLabel: string;
  popModelLabel: string;
  popConfidence: 'HIGH' | 'MEDIUM' | 'LOW' | 'UNAVAILABLE';
  dataQuality: 'HIGH' | 'MEDIUM' | 'LOW' | 'UNAVAILABLE';
  popAssumptions: string[];
  popLimitations: string[];
  liquidityScore: number | null;
  quoteQuality: 'EXECUTABLE' | 'PARTIAL' | 'LTP_ONLY' | 'UNAVAILABLE';
  ivSource: 'MARKET' | 'ASSUMED' | 'UNAVAILABLE';
  popDataUpdatedAt?: number;
  horizonLabel?: string;
  expectedValueLabel?: string;
  liquidityNotes?: string[];
  maxLossLabel?: string;
  maxProfitLabel?: string;
  /** Quote execution quality vs mid; slippage already embedded in entry prices/EV. */
  execution?: {
    grade: string;
    executableCoveragePct: number;
    avgSpreadPct: number | null;
    slippageInr: number;
    label: string;
  };
}

export interface ScoreBreakdown {
  total: number; // 0-100
  /** Factor scores 0-100, or null when the factor data is unavailable.
   *  Unavailable factors are excluded and remaining weights renormalized. */
  pop: number | null;
  rewardRisk: number | null;
  expectedValue: number | null;
  roi: number | null;
  regimeFit: number | null;
  liquidity: number | null;
  historicalAccuracy: number | null;
  notes: string[];
  weightsUsed?: ScoreWeights;
  unavailableFactors?: string[];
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
  underlying: string;
  expiry: string;
  winnerCategories?: string[];
  regimeLabel?: string;
  dataUpdatedAt?: number;
  stale?: boolean;
  staleReason?: string;
  labels?: string[];
  regimeFitScore?: number | null;
  historicalAccuracyScore?: number | null;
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
  caveats?: string[];
  conflictingSignals?: string[];
  uncertainty?: 'LOW' | 'MEDIUM' | 'HIGH';
}

export interface ScenarioMatrix {
  spotShiftsPct: number[];
  spotPrices: number[];
  ivShiftsPts: number[];
  cells: number[][]; // [ivIdx][spotIdx] net P&L in INR
  targetDateIso: string;
}

export type AutoOpenMode = 'off' | 'when-needed' | 'startup-and-needed';

export interface AutoOpenSettings {
  mode: AutoOpenMode;
  optionChain: boolean;
  liveCharts: boolean;
  openInterest: boolean;
  pinTabs: boolean;
}

export const DEFAULT_AUTO_OPEN_SETTINGS: AutoOpenSettings = {
  mode: 'when-needed',
  optionChain: true,
  liveCharts: true,
  openInterest: true,
  pinTabs: false,
};

export interface ProfitSettings {
  autoOpen: AutoOpenSettings;
  freshnessMaxAgeSec: number;
  maxSpreadPct: number;
  maxQuoteAgeSec: number;
  alertsEnabled: boolean;
  dockCollapsed: boolean;
  dockCorner: 'bottom-right' | 'bottom-left' | 'top-right' | 'top-left';
}

export const DEFAULT_PROFIT_SETTINGS: ProfitSettings = {
  autoOpen: { ...DEFAULT_AUTO_OPEN_SETTINGS },
  freshnessMaxAgeSec: 30,
  maxSpreadPct: 20,
  maxQuoteAgeSec: 120,
  alertsEnabled: true,
  dockCollapsed: false,
  dockCorner: 'bottom-right',
};

export interface ExtensionSettings {
  profit: ProfitSettings;
  pricing: PricingConfig;
  charges: ChargesConfig;
  margin: MarginConfig;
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

export type OptionType = 'CE' | 'PE';
export type InstrumentType = 'CE' | 'PE' | 'FUT';
export type ActionSide = 'BUY' | 'SELL';

export type SensibullPageKind =
  | 'option-chain'
  | 'live-options-charts'
  | 'open-interest'
  | 'option-strategy-builder'
  | 'multi-straddle-strangle'
  | 'iv-chart'
  | 'fii-dii'
  | 'futures-options-data'
  | 'screener'
  | 'unknown';

export type DataSourceKind = 'API' | 'WS' | 'DOM';

export interface SourcedValue<T> {
  value: T;
  source: DataSourceKind;
  updatedAt: number;
  dataUpdatedAt?: number;
  receivedAt?: number;
  page?: SensibullPageKind;
  /** Identity stamps for fusion safety (Bundle A freshness gate). */
  underlying?: string;
  expiry?: string;
}

export interface OptionGreeks {
  delta: number;
  gamma: number;
  theta: number;
  vega: number;
  rho?: number;
  vanna?: number; // dDelta/dIV (per 1% IV move)
  charm?: number; // -dDelta/dT (per day)
  vomma?: number; // dVega/dIV (per 1% IV move)
  speed?: number; // dGamma/dF
  iv: number; // annualized decimal e.g. 0.125 for 12.5%
}

export interface OptionContract {
  token?: number;
  tradingsymbol?: string;
  underlying: string;
  expiry: string; // ISO YYYY-MM-DD
  expiryLabel?: string; // e.g. "29 Dec"
  expiryType?: 'weekly' | 'monthly' | string;
  strike: number;
  optionType: OptionType;
  lotSize: number;
  multiplier?: number;
  tickSize?: number;
  ltp: number;
  /** Executable quote when the source provides it; null/absent = unavailable, never fabricated. */
  bid?: number | null;
  ask?: number | null;
  bidQty?: number | null;
  askQty?: number | null;
  quoteUpdatedAt?: number;
  ltpChange?: number | null;
  intrinsicForward?: number | null;
  oi: number; // raw units (shares/contracts)
  oiChange: number; // raw units delta
  oiChangePct?: number | null;
  volume: number; // raw units
  iv: number | null; // annualized decimal e.g. 0.089
  greeks: OptionGreeks | null;
  isLiquid: boolean;
  isBlocked?: boolean;
  liquidityWarnings: string[];
  lastTradeTime?: string;
  source: DataSourceKind;
  updatedAt: number;
  dataUpdatedAt?: number;
  receivedAt?: number;
}

export interface ExpiryChainData {
  expiry: string; // ISO YYYY-MM-DD
  expiryLabel?: string;
  atmStrike: number;
  atmIv: number | null; // decimal
  futurePrice: number;
  futureToken?: number;
  futureSymbol?: string;
  futureOi?: number;
  futureOiChange?: number;
  maxOi?: number;
  calls: Record<number, OptionContract>; // keyed by strike
  puts: Record<number, OptionContract>;
  source: DataSourceKind;
  updatedAt: number;
  dataUpdatedAt?: number;
  receivedAt?: number;
  contentHash?: string;
  version?: number;
}

export interface InstrumentMeta {
  token: number;
  tradingsymbol: string;
  underlying: string;
  instrumentType: InstrumentType;
  strike: number;
  expiry: string;
  expiryType?: string;
  lotSize: number;
  tickSize?: number;
  multiplier: number;
}

export interface IntradayChartMetrics {
  pcr?: SourcedValue<number>;
  maxPain?: SourcedValue<number>;
  optionIv?: SourcedValue<number>; // percentage e.g. 8.9
  ivp?: SourcedValue<number>; // 0-100
  indiaVix?: SourcedValue<number>;
  indiaVixChange?: SourcedValue<number>;
  futOi?: SourcedValue<number>;
  futOiChange?: SourcedValue<number>;
  totalCallOi?: SourcedValue<number>;
  totalPutOi?: SourcedValue<number>;
  callOiChange?: SourcedValue<number>;
  putOiChange?: SourcedValue<number>;
  atmStraddleLtp?: SourcedValue<number>;
  atmStraddleChange?: SourcedValue<number>;
  atmStraddleStrike?: SourcedValue<number>;
  spotAtOpen?: SourcedValue<number>;
  lastRefreshedLabel?: SourcedValue<string>;
}

export interface OiProfilePoint {
  strike: number;
  callOi: number;
  putOi: number;
  callOiChange: number;
  putOiChange: number;
}

export interface BuilderCapturedLeg {
  tradingsymbol?: string;
  underlying: string;
  expiry: string;
  strike: number;
  instrumentType: InstrumentType;
  action: ActionSide;
  lots: number;
  lotSize: number;
  entryPrice: number;
}

export interface BuilderCapturedState {
  legs: BuilderCapturedLeg[];
  exactMargin?: number;
  spanMargin?: number;
  exposureMargin?: number;
  updatedAt: number;
}

export interface FiiDiiSummary {
  date?: string;
  fiiCashNet?: number;
  diiCashNet?: number;
  fiiIndexFutLongPct?: number;
  fiiIndexFutNet?: number;
  fiiIndexCallNet?: number;
  fiiIndexPutNet?: number;
  updatedAt: number;
}

export interface SourceHealth {
  tabId: number;
  page: SensibullPageKind;
  url: string;
  title: string;
  lastSource: DataSourceKind;
  lastUpdatedAt: number;
  underlying: string;
}

export interface UnderlyingMarketState {
  underlying: string;
  isIndex: boolean;
  spotPrice: SourcedValue<number> | null;
  spotChangePct: SourcedValue<number> | null;
  lotSize: number;
  selectedExpiry: string | null;
  observedExpiry?: string | null;
  userSelectedExpiry?: string | null;
  availableExpiries: string[];
  chains: Record<string, ExpiryChainData>; // keyed by ISO expiry
  metrics: IntradayChartMetrics;
  oiProfile: OiProfilePoint[];
  oiActiveTab?: string;
  builderState?: BuilderCapturedState;
  fiiDii?: FiiDiiSummary;
  sources: SourceHealth[];
  tickCount: number;
  lastUpdatedAt: number;
}

export interface HubStateSnapshot {
  activeUnderlying: string | null;
  underlyings: Record<string, UnderlyingMarketState>;
  connectedTabs: SourceHealth[];
  blockedStrikes: string[]; // keys: "UNDERLYING|EXPIRY|STRIKE|CE" or "UNDERLYING|STRIKE|CE" or tradingsymbol
  serverTime: number;
  invalidIngestCount?: number;
  lastIngestError?: string;
}

export interface IntradaySnapshotRow {
  id?: number;
  underlying: string;
  ts: number;
  spot: number;
  fut: number;
  vix: number | null;
  atmIv: number | null; // %
  ivp: number | null;
  pcr: number | null;
  maxPain: number | null;
  totalCallOi: number;
  totalPutOi: number;
  callOiChg: number;
  putOiChg: number;
  atmStraddleLtp: number | null;
  callWallStrike: number | null;
  putWallStrike: number | null;
}

export interface SnapshotDeltaWindow {
  windowMinutes: number;
  label: string;
  available: boolean;
  baseTs?: number;
  spotDelta?: number;
  pcrDelta?: number;
  ivDelta?: number;
  maxPainDelta?: number;
  callOiDelta?: number;
  putOiDelta?: number;
  atmStraddleDelta?: number;
}

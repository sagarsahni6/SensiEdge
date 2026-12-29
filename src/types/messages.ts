import type {
  BuilderCapturedState,
  DataSourceKind,
  ExpiryChainData,
  FiiDiiSummary,
  HubStateSnapshot,
  InstrumentMeta,
  IntradayChartMetrics,
  IntradaySnapshotRow,
  OiProfilePoint,
  OptionContract,
  SensibullPageKind,
  SnapshotDeltaWindow,
} from './market';
import type { BlastSignalLogRow } from '../engine/gamma-blast';
import type { JournalEntry, JournalOutcome } from '../engine/journal';
import type { OverlayAction } from '../engine/overlay-gate';
import type { AutoOpenStatus, AutoOpenTrigger } from '../engine/auto-open';
import type { ScannerStatus } from '../engine/scanner-controller';
import type { AiResult, AiSettings, AiSnapshot, AiStatus } from '../ai/types';

export type { ScannerStatus };

export type TapMessageKind =
  | 'live_derivative_prices'
  | 'instrument_metacache'
  | 'instrument_metacache_addon'
  | 'quotes_v2'
  | 'get_expiries'
  | 'oi_graph'
  | 'compute_strategy_chart'
  | 'calculate_margin_v3'
  | 'calculate_margin_v4'
  | 'calculate_margin_v5'
  | 'blocked_strikes'
  | 'ws_message'
  | 'ws_quote_batch'
  | 'ws_option_chain';

export interface ExactMarginResult {
  total: number;
  span: number;
  exposure: number;
  hedgeBenefit: number;
}

export interface MainTapPostMessage {
  source: 'sensiedge-tap';
  nonce: string;
  kind: TapMessageKind;
  url: string;
  payload: unknown;
  brokerId?: string;
  requestId?: string;
  ts: number;
}

export interface BridgeIngestEvent {
  type: 'INGEST';
  page: SensibullPageKind;
  url: string;
  title: string;
  source: DataSourceKind;
  underlying: string;
  spotPrice?: number | null;
  spotChangePct?: number | null;
  lotSize?: number;
  symbolLotSizes?: Record<string, number>;
  selectedExpiry?: string | null;
  availableExpiries?: string[];
  chain?: ExpiryChainData;
  chains?: Record<string, ExpiryChainData>;
  partialContracts?: OptionContract[];
  metas?: InstrumentMeta[];
  metrics?: IntradayChartMetrics;
  oiProfile?: OiProfilePoint[];
  oiActiveTab?: string;
  builderState?: BuilderCapturedState;
  fiiDii?: FiiDiiSummary;
  blockedStrikes?: string[];
  brokerId?: string;
  ts: number;
}

export interface BuilderRequestLeg {
  tradingsymbol?: string;
  expiry: string;
  strike: number;
  optionType: 'CE' | 'PE';
  action: 'BUY' | 'SELL';
  lots: number;
  lotSize: number;
  entryPrice: number;
  iv?: number;
}

export type RuntimeRequest =
  | BridgeIngestEvent
  | { type: 'GET_STATE' }
  | { type: 'SET_ACTIVE_UNDERLYING'; underlying: string }
  | { type: 'CLEAR_SNAPSHOTS'; underlying?: string }
  | { type: 'GET_SNAPSHOTS'; underlying: string; limit?: number }
  | { type: 'GET_DELTAS'; underlying: string }
  | { type: 'REQUEST_ACTIVE_FETCH'; tabId?: number; underlying: string; action: 'load_expiries' | 'fetch_chain'; url?: string }
  | { type: 'SCAN_SYMBOL'; underlying: string }
  | { type: 'FETCH_EXACT_MARGIN'; underlying: string; legs: BuilderRequestLeg[] }
  | { type: 'FETCH_BLOCKED_STRIKES' }
  | { type: 'LOG_BLAST_SIGNAL'; row: BlastSignalLogRow }
  | { type: 'GET_BLAST_SIGNALS'; underlying?: string; limit?: number }
  | { type: 'SEND_TO_BUILDER'; underlying: string; legs: BuilderRequestLeg[] }
  | { type: 'OPEN_SENSIBULL_SUITE'; underlying?: string }
  | {
      type: 'ENSURE_SENSIBULL_PAGES';
      underlying?: string;
      trigger: AutoOpenTrigger;
      manual?: boolean;
      manualScope?: 'configured' | 'core-suite';
      waitForLiveMs?: number;
      keepSeparate?: boolean;
      waitForMetrics?: boolean;
    }
  | { type: 'GET_AUTO_OPEN_STATUS'; underlying?: string }
  | { type: 'LOG_JOURNAL'; entries: JournalEntry[] }
  | { type: 'GET_JOURNAL'; limit?: number }
  | { type: 'CLOSE_JOURNAL'; id: number; realisedPnl: number; outcome: Exclude<JournalOutcome, 'OPEN'>; exitSpot?: number }
  | { type: 'GET_SCANNER_STATUS' }
  | { type: 'START_SCANNER'; symbols: string[]; poolSize?: number; intervalSec?: number }
  | { type: 'PAUSE_SCANNER' }
  | { type: 'RESUME_SCANNER' }
  | { type: 'STOP_SCANNER' }
  | { type: 'REFRESH_SYMBOL'; symbol: string }
  | { type: 'SET_SCANNER_POOL_SIZE'; poolSize: number }
  | { type: 'CLOSE_MANAGED_TABS' }
  | { type: 'OPEN_DASHBOARD' }
  | { type: 'AI_GET_STATUS'; settings: AiSettings }
  | { type: 'AI_SAVE_KEY'; settings: AiSettings; apiKey: string }
  | { type: 'AI_REMOVE_KEY'; settings: AiSettings }
  | { type: 'AI_TEST_CONNECTION'; settings: AiSettings }
  | { type: 'AI_RUN'; requestId: string; settings: AiSettings; snapshot: AiSnapshot }
  | { type: 'AI_CANCEL'; requestId: string }
  | { type: 'AI_CLEAR_CACHE'; settings: AiSettings }
  | { type: 'OVERLAY_STATUS' }
  | { type: 'OVERLAY_ACTION'; action: OverlayAction };

export type RuntimeResponse = (
  | { ok: true; state?: HubStateSnapshot }
  | { ok: true; snapshots?: IntradaySnapshotRow[]; deltas?: SnapshotDeltaWindow[] }
  | { ok: true; blastRows?: BlastSignalLogRow[]; evaluatedCount?: number; hits?: number; hitRatePct?: number | null }
  | { ok: true; fetched?: boolean; url?: string; message?: string; chainCount?: number; contractCount?: number; margin?: ExactMarginResult; blockedStrikes?: string[]; journalEntries?: JournalEntry[]; saved?: number; overlay?: Record<string, unknown>; autoOpen?: AutoOpenStatus; scanner?: ScannerStatus; aiStatus?: AiStatus; aiResult?: AiResult }
  | { ok: false; error: string; fallbackUrl?: string; scanner?: ScannerStatus; aiStatus?: AiStatus }
) & { aiStatus?: AiStatus; aiResult?: AiResult; message?: string };

export type AiPortMessage =
  | { type: 'AI_RUN_STREAM'; requestId: string; settings: AiSettings; snapshot: AiSnapshot }
  | { type: 'AI_CANCEL'; requestId: string };

export type AiPortEvent =
  | { type: 'AI_TOKEN'; requestId: string; delta: string; text: string }
  | { type: 'AI_DONE'; requestId: string; result: AiResult; status?: AiStatus }
  | { type: 'AI_ERROR'; requestId: string; error: string; status?: AiStatus };

export interface PortBroadcastMessage {
  type: 'STATE_UPDATE';
  state: HubStateSnapshot;
  scanner?: ScannerStatus;
}

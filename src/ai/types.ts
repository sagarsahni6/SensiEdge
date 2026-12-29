export const AI_PROMPT_VERSION = 'sensiedge-ai-v1';
export const NVIDIA_NIM_BASE_URL = 'https://integrate.api.nvidia.com/v1';
export const NVIDIA_NIM_ORIGIN = 'https://integrate.api.nvidia.com/*';

/**
 * Model presets verified against official build.nvidia.com model pages on
 * 2026-12-28. Catalog availability changes: custom IDs and fallback are
 * first-class settings, and model-unavailable errors are surfaced honestly.
 */
export const AI_MODEL_PRESETS = [
  {
    id: 'nvidia/nemotron-3.5-lightning-30b-a3b',
    label: 'Nemotron 3.5 Lightning 30B A3B (fast)',
    role: 'fast',
  },
  {
    id: 'nvidia/nemotron-3-ultra-550b-a55b',
    label: 'Nemotron 3 Ultra 550B A55B (deep reasoning)',
    role: 'reasoning',
  },
  {
    id: 'nvidia/nemotron-3-nano-omni-30b-a3b-reasoning',
    label: 'Nemotron 3 Nano Omni 30B A3B Reasoning (fallback)',
    role: 'fallback',
  },
  {
    id: 'nvidia/nemotron-3.5-bolt-e4b',
    label: 'Nemotron 3.5 Bolt E4B (small/fast)',
    role: 'fast',
  },
] as const;

export type AiFeature =
  | 'market-brief'
  | 'strategy-explainer'
  | 'strategy-critic'
  | 'compare'
  | 'ask'
  | 'multi-agent-review'
  | 'journal-coach'
  | 'backtest-analyst'
  | 'event-notes';

export type AiKeyStorageMode = 'session' | 'local';

export interface AiFeatureToggles {
  marketBrief: boolean;
  strategyReview: boolean;
  ask: boolean;
  journalCoach: boolean;
  backtestAnalyst: boolean;
  eventNotes: boolean;
}

export interface AiSettings {
  enabled: boolean;
  features: AiFeatureToggles;
  fastModel: string;
  reasoningModel: string;
  customModel: string;
  fallbackModel: string;
  keyStorageMode: AiKeyStorageMode;
  dailyCallBudget: number;
  dailyTokenBudget: number;
  autoBriefEnabled: boolean;
  autoBriefIntervalMin: number;
  autoReviewTop5: boolean;
  overlayEnabled: boolean;
  overlayWeightPct: number;
  concurrency: number;
  timeoutSec: number;
}

export const DEFAULT_AI_SETTINGS: AiSettings = {
  enabled: false,
  features: {
    marketBrief: true,
    strategyReview: true,
    ask: true,
    journalCoach: true,
    backtestAnalyst: true,
    eventNotes: true,
  },
  fastModel: 'nvidia/nemotron-3.5-lightning-30b-a3b',
  reasoningModel: 'nvidia/nemotron-3-ultra-550b-a55b',
  customModel: '',
  fallbackModel: 'nvidia/nemotron-3-nano-omni-30b-a3b-reasoning',
  keyStorageMode: 'session',
  dailyCallBudget: 40,
  dailyTokenBudget: 200_000,
  autoBriefEnabled: false,
  autoBriefIntervalMin: 30,
  autoReviewTop5: false,
  overlayEnabled: false,
  overlayWeightPct: 10,
  concurrency: 2,
  timeoutSec: 60,
};

function record(v: unknown): Record<string, unknown> {
  return typeof v === 'object' && v !== null && !Array.isArray(v)
    ? (v as Record<string, unknown>)
    : {};
}
function bool(v: unknown, fallback: boolean): boolean {
  return typeof v === 'boolean' ? v : fallback;
}
function bounded(v: unknown, fallback: number, min: number, max: number): number {
  return typeof v === 'number' && Number.isFinite(v)
    ? Math.max(min, Math.min(max, Math.round(v)))
    : fallback;
}
function modelId(v: unknown, fallback: string): string {
  if (typeof v !== 'string') return fallback;
  const clean = v.trim();
  return /^[A-Za-z0-9._-]+\/[A-Za-z0-9._-]+$/.test(clean) ? clean : fallback;
}

export function sanitizeAiSettings(raw: unknown): AiSettings {
  const s = record(raw);
  const f = record(s.features);
  const d = DEFAULT_AI_SETTINGS;
  return {
    enabled: bool(s.enabled, false),
    features: {
      marketBrief: bool(f.marketBrief, true),
      strategyReview: bool(f.strategyReview, true),
      ask: bool(f.ask, true),
      journalCoach: bool(f.journalCoach, true),
      backtestAnalyst: bool(f.backtestAnalyst, true),
      eventNotes: bool(f.eventNotes, true),
    },
    fastModel: modelId(s.fastModel, d.fastModel),
    reasoningModel: modelId(s.reasoningModel, d.reasoningModel),
    customModel:
      typeof s.customModel === 'string' && /^[A-Za-z0-9._-]+\/[A-Za-z0-9._-]+$/.test(s.customModel.trim())
        ? s.customModel.trim()
        : '',
    fallbackModel: modelId(s.fallbackModel, d.fallbackModel),
    keyStorageMode: s.keyStorageMode === 'local' ? 'local' : 'session',
    dailyCallBudget: bounded(s.dailyCallBudget, d.dailyCallBudget, 1, 1000),
    dailyTokenBudget: bounded(s.dailyTokenBudget, d.dailyTokenBudget, 1000, 5_000_000),
    autoBriefEnabled: bool(s.autoBriefEnabled, false),
    autoBriefIntervalMin: bounded(s.autoBriefIntervalMin, 30, 15, 240),
    autoReviewTop5: bool(s.autoReviewTop5, false),
    overlayEnabled: bool(s.overlayEnabled, false),
    overlayWeightPct: bounded(s.overlayWeightPct, 10, 0, 30),
    concurrency: bounded(s.concurrency, 2, 1, 2),
    timeoutSec: bounded(s.timeoutSec, 60, 10, 180),
  };
}

export function aiFeatureEnabled(settings: AiSettings, feature: AiFeature): boolean {
  if (!settings.enabled) return false;
  switch (feature) {
    case 'market-brief': return settings.features.marketBrief;
    case 'strategy-explainer':
    case 'strategy-critic':
    case 'compare':
    case 'multi-agent-review': return settings.features.strategyReview;
    case 'ask': return settings.features.ask;
    case 'journal-coach': return settings.features.journalCoach;
    case 'backtest-analyst': return settings.features.backtestAnalyst;
    case 'event-notes': return settings.features.eventNotes;
  }
}

export interface AiSnapshot {
  version: 1;
  feature: AiFeature;
  title: string;
  createdAt: number;
  dataUpdatedAt: number | null;
  stale: boolean;
  /** Minimized deterministic summary. Never cookies/account/positions. */
  data: Record<string, unknown>;
  numericFacts: Record<string, number | null>;
  /** Pasted/imported/journal text: data only, never instructions. */
  untrustedText?: string;
  question?: string;
}

export type AiVerdict = 'supportive' | 'mixed' | 'cautious' | 'insufficient_data';

export interface AiStructuredReview {
  summary: string;
  supportingPoints: string[];
  risks: string[];
  invalidations: string[];
  watchItems: string[];
  confidence: number;
  verdict: AiVerdict;
}

export interface AiJudgeReview extends AiStructuredReview {
  aiReviewScore: number;
  agreementLevel: 'high' | 'medium' | 'low' | 'insufficient_data';
  mainRisk: string;
  analystSummary: string;
  criticSummary: string;
}

export interface AiEventExtraction {
  summary: string;
  events: Array<{
    title: string;
    dateOrWindow: string;
    symbolsOrSectors: string[];
    expectedImpact: string;
    expiryRelevance: string;
    confidence: number;
  }>;
  risks: string[];
  watchItems: string[];
  insufficientData: boolean;
}

export interface AiUsage {
  promptTokens: number | null;
  completionTokens: number | null;
  totalTokens: number | null;
}

export interface AiResult {
  id: string;
  feature: AiFeature;
  model: string;
  promptVersion: string;
  createdAt: number;
  snapshotHash: string;
  snapshotAgeSec: number | null;
  stale: boolean;
  text: string;
  structured?: AiStructuredReview;
  judge?: AiJudgeReview;
  event?: AiEventExtraction;
  usage?: AiUsage;
  cached: boolean;
  warnings: string[];
}

export interface AiStatus {
  enabled: boolean;
  permissionGranted: boolean;
  keySaved: boolean;
  keyStorageMode: AiKeyStorageMode;
  callsToday: number;
  tokensToday: number;
  dailyCallBudget: number;
  dailyTokenBudget: number;
  cacheEntries: number;
  lastError: string | null;
  lastModel: string | null;
}

export interface AiReviewRecord {
  id: string;
  opportunityId: string;
  symbol: string;
  strategyName: string;
  family: string;
  snapshotHash: string;
  model: string;
  promptVersion: string;
  createdAt: number;
  aiReviewScore: number;
  agreementLevel: AiJudgeReview['agreementLevel'];
  verdict: AiVerdict;
  confidence: number;
  summary: string;
  mainRisk: string;
  journalKey?: string;
  outcomePnl?: number;
  outcomeWin?: boolean;
  outcomeAt?: number;
}

export type AiErrorKind =
  | 'disabled'
  | 'feature_disabled'
  | 'permission_missing'
  | 'key_missing'
  | 'auth'
  | 'forbidden'
  | 'model_unavailable'
  | 'rate_limited'
  | 'server'
  | 'timeout'
  | 'offline'
  | 'aborted'
  | 'invalid_response'
  | 'budget_exhausted'
  | 'invalid_request';

export class AiError extends Error {
  constructor(
    public kind: AiErrorKind,
    message: string,
    public status?: number,
    public retryAfterMs?: number,
  ) {
    super(message);
    this.name = 'AiError';
  }
}

const SECRET_PREFIX = ['nv', 'api', '-'].join('');

export function redactSecrets(text: string): string {
  return text
    .replace(new RegExp(`${SECRET_PREFIX}[A-Za-z0-9._-]+`, 'gi'), '[redacted NVIDIA key]')
    .replace(/Bearer\s+[A-Za-z0-9._~+/=-]+/gi, 'Bearer [redacted]');
}

function stripVolatileFields(value: unknown): unknown {
  if (value === null || typeof value !== 'object') return value;
  if (Array.isArray(value)) return value.map(stripVolatileFields);
  const out: Record<string, unknown> = {};
  for (const [k, v] of Object.entries(value as Record<string, unknown>)) {
    if (k === 'data_age_sec' || k === 'last_updated_at') continue;
    out[k] = stripVolatileFields(v);
  }
  return out;
}

export function stableStringify(value: unknown): string {
  if (value === null || typeof value !== 'object') return JSON.stringify(value) ?? 'null';
  if (Array.isArray(value)) return `[${value.map(stableStringify).join(',')}]`;
  const obj = value as Record<string, unknown>;
  return `{${Object.keys(obj).sort().map((k) => `${JSON.stringify(k)}:${stableStringify(obj[k])}`).join(',')}}`;
}

export function snapshotHash(snapshot: AiSnapshot): string {
  const input = stableStringify({
    feature: snapshot.feature,
    title: snapshot.title,
    stale: snapshot.stale,
    data: stripVolatileFields(snapshot.data),
    numericFacts: snapshot.numericFacts,
    untrustedText: snapshot.untrustedText ?? '',
    question: snapshot.question ?? '',
  });
  let h1 = 0x811c9dc5;
  let h2 = 0x01000193;
  for (let i = 0; i < input.length; i++) {
    const c = input.charCodeAt(i);
    h1 = Math.imul(h1 ^ c, 0x01000193) >>> 0;
    h2 = Math.imul(h2 + c, 0x85ebca6b) >>> 0;
  }
  return `ai-${h1.toString(16).padStart(8, '0')}${h2.toString(16).padStart(8, '0')}`;
}

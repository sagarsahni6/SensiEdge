import type {
  AiEventExtraction,
  AiJudgeReview,
  AiSnapshot,
  AiStructuredReview,
  AiVerdict,
} from './types';
import { redactSecrets } from './types';

function extractJson(text: string): unknown {
  const fence = /```(?:json)?\s*([\s\S]*?)```/i.exec(text);
  if (fence?.[1]) {
    try {
      return JSON.parse(fence[1].trim());
    } catch { /* fall through */ }
  }
  const cleaned = text.replace(/```(?:json)?/gi, '').trim();
  try {
    return JSON.parse(cleaned);
  } catch { /* fall through */ }
  const start = cleaned.indexOf('{');
  const end = cleaned.lastIndexOf('}');
  if (start >= 0 && end > start) {
    return JSON.parse(cleaned.slice(start, end + 1));
  }
  throw new Error('No JSON object in AI response.');
}

function record(v: unknown): Record<string, unknown> {
  if (!v || typeof v !== 'object' || Array.isArray(v)) throw new Error('AI response is not a JSON object.');
  return v as Record<string, unknown>;
}
function str(v: unknown, max = 1200): string {
  return typeof v === 'string' ? redactSecrets(v).slice(0, max) : '';
}
function strList(v: unknown): string[] {
  if (!Array.isArray(v)) return [];
  return v.filter((x): x is string => typeof x === 'string').map((x) => redactSecrets(x).slice(0, 500)).slice(0, 8);
}
function score(v: unknown): number {
  return typeof v === 'number' && Number.isFinite(v) ? Math.max(0, Math.min(100, Math.round(v))) : 0;
}
function verdict(v: unknown): AiVerdict {
  return v === 'supportive' || v === 'mixed' || v === 'cautious' || v === 'insufficient_data'
    ? v
    : 'insufficient_data';
}

export function parseStructuredReview(text: string): AiStructuredReview {
  const o = record(extractJson(text));
  const summary = str(o.summary);
  if (!summary) throw new Error('AI review missing summary.');
  return {
    summary,
    supportingPoints: strList(o.supporting_points ?? o.supportingPoints),
    risks: strList(o.risks),
    invalidations: strList(o.invalidations),
    watchItems: strList(o.watch_items ?? o.watchItems),
    confidence: score(o.confidence),
    verdict: verdict(o.verdict),
  };
}

export function parseJudgeReview(
  text: string,
  analyst: AiStructuredReview,
  critic: AiStructuredReview,
): AiJudgeReview {
  const o = record(extractJson(text));
  const base = parseStructuredReview(text);
  const rawScore = o.ai_review_score ?? o.aiReviewScore;
  if (typeof rawScore !== 'number' || !Number.isFinite(rawScore)) {
    throw new Error('Judge review missing numeric ai_review_score.');
  }
  const agreement = o.agreement_level ?? o.agreementLevel;
  if (agreement !== 'high' && agreement !== 'medium' && agreement !== 'low' && agreement !== 'insufficient_data') {
    throw new Error('Judge review missing valid agreement_level.');
  }
  return {
    ...base,
    aiReviewScore: Math.max(0, Math.min(100, Math.round(rawScore))),
    agreementLevel: agreement,
    mainRisk: str(o.main_risk ?? o.mainRisk, 500) || base.risks[0] || 'No main risk returned.',
    analystSummary: analyst.summary,
    criticSummary: critic.summary,
  };
}

export function parseEventExtraction(text: string): AiEventExtraction {
  const o = record(extractJson(text));
  const rawEvents = Array.isArray(o.events) ? o.events : [];
  return {
    summary: str(o.summary) || 'No event summary returned.',
    events: rawEvents.slice(0, 12).map((raw) => {
      const e = record(raw);
      return {
        title: str(e.title, 200) || 'Untitled event',
        dateOrWindow: str(e.date_or_window ?? e.dateOrWindow, 120) || 'Not specified',
        symbolsOrSectors: strList(e.symbols_or_sectors ?? e.symbolsOrSectors),
        expectedImpact: str(e.expected_impact ?? e.expectedImpact, 500),
        expiryRelevance: str(e.expiry_relevance ?? e.expiryRelevance, 500),
        confidence: score(e.confidence),
      };
    }),
    risks: strList(o.risks),
    watchItems: strList(o.watch_items ?? o.watchItems),
    insufficientData: o.insufficient_data === true || o.insufficientData === true,
  };
}

const FACT_PATTERNS: Array<{ key: string; label: string; pattern: RegExp; tolerance: number }> = [
  { key: 'popPct', label: 'POP', pattern: /\bPOP\b(?:\s*\([^)]{0,32}\))?[^0-9]{0,20}(-?\d+(?:\.\d+)?)\s*%/i, tolerance: 1.5 },
  { key: 'roiPct', label: 'ROI', pattern: /\bROI\b(?:\s*\([^)]{0,32}\))?[^0-9]{0,20}(-?\d+(?:\.\d+)?)\s*%/i, tolerance: 1.5 },
  { key: 'balancedScore', label: 'Balanced Score', pattern: /\bBalanced Score\b[^0-9]{0,20}(-?\d+(?:\.\d+)?)/i, tolerance: 1.5 },
  { key: 'expectedValue', label: 'EV', pattern: /\bEV\b[^0-9+-]{0,20}((?:-\s*(?:₹|Rs\.?|INR)\s*|(?:₹|Rs\.?|INR)\s*-?|-)[\d,]+(?:\.\d+)?|[\d,]+(?:\.\d+)?)/i, tolerance: 25 },
  { key: 'maxLoss', label: 'Max loss', pattern: /\bMax(?:imum)? loss\b[^0-9+-]{0,20}((?:-\s*(?:₹|Rs\.?|INR)\s*|(?:₹|Rs\.?|INR)\s*-?|-)[\d,]+(?:\.\d+)?|[\d,]+(?:\.\d+)?)/i, tolerance: 25 },
  { key: 'maxProfit', label: 'Max profit', pattern: /\bMax(?:imum)? profit\b[^0-9+-]{0,20}((?:-\s*(?:₹|Rs\.?|INR)\s*|(?:₹|Rs\.?|INR)\s*-?|-)[\d,]+(?:\.\d+)?|[\d,]+(?:\.\d+)?)/i, tolerance: 25 },
];

const MULTI_CANDIDATE_FEATURES = new Set<AiSnapshot['feature']>(['compare', 'market-brief', 'ask']);

/**
 * Cross-check labelled numbers in AI text against deterministic snapshot
 * facts. Mismatches become visible warnings; deterministic values win.
 */
export function numericCrossCheckWarnings(text: string, snapshot: AiSnapshot): string[] {
  const warnings: string[] = [];
  if (!MULTI_CANDIDATE_FEATURES.has(snapshot.feature)) {
    for (const fact of FACT_PATTERNS) {
      const expected = snapshot.numericFacts[fact.key];
      if (expected === null || expected === undefined) continue;
      const match = text.match(fact.pattern);
      if (!match) continue;
      const raw = match[1].replace(/(?:₹|Rs\.?|INR|,|\s)/gi, '');
      const quoted = Number(raw);
      if (!Number.isFinite(quoted)) continue;
      const tolerance = Math.max(fact.tolerance, Math.abs(expected) * 0.03);
      if (Math.abs(quoted - expected) > tolerance) {
        warnings.push(
          `AI quoted ${fact.label} ${quoted}, but deterministic snapshot value is ${expected}. Trust the snapshot.`,
        );
      }
    }
  }
  if (snapshot.stale) warnings.push('Snapshot data was STALE when this AI output was generated.');
  return warnings;
}

function findForbiddenKey(value: unknown, forbiddenLower: Set<string>): string | null {
  if (!value || typeof value !== 'object') return null;
  if (Array.isArray(value)) {
    for (const item of value) {
      const hit = findForbiddenKey(item, forbiddenLower);
      if (hit) return hit;
    }
    return null;
  }
  for (const [k, v] of Object.entries(value as Record<string, unknown>)) {
    if (forbiddenLower.has(k.toLowerCase())) return k;
    const hit = findForbiddenKey(v, forbiddenLower);
    if (hit) return hit;
  }
  return null;
}

function validTimestamp(v: unknown): number | null {
  return typeof v === 'number' && Number.isFinite(v) && Math.abs(v) <= 8.64e15 ? v : null;
}

export function validateAiSnapshot(raw: unknown): AiSnapshot {
  const o = record(raw);
  const features = [
    'market-brief', 'strategy-explainer', 'strategy-critic', 'compare', 'ask',
    'multi-agent-review', 'journal-coach', 'backtest-analyst', 'event-notes',
  ];
  if (typeof o.feature !== 'string' || !features.includes(o.feature)) {
    throw new Error('Invalid AI feature.');
  }
  const data = record(o.data);
  const serialized = JSON.stringify(data);
  if (serialized.length > 60_000) throw new Error('AI snapshot too large; summarize before sending.');
  const forbidden = new Set([
    'cookie', 'cookies', 'device_id', 'deviceid', 'brokerid', 'password',
    'access_token', 'session_token', 'refresh_token', 'id_token',
    'api_key', 'apikey', 'authorization', 'bearer', 'secret',
  ]);
  const badKey = findForbiddenKey(data, forbidden);
  if (badKey) {
    throw new Error(`AI snapshot contains forbidden field: ${badKey}`);
  }
  const numericFacts: Record<string, number | null> = {};
  for (const [k, v] of Object.entries(record(o.numericFacts))) {
    numericFacts[k] = typeof v === 'number' && Number.isFinite(v) ? v : null;
  }
  return {
    version: 1,
    feature: o.feature as AiSnapshot['feature'],
    title: str(o.title, 200) || 'SensiEdge snapshot',
    createdAt: validTimestamp(o.createdAt) ?? Date.now(),
    dataUpdatedAt: validTimestamp(o.dataUpdatedAt),
    stale: o.stale === true,
    data,
    numericFacts,
    untrustedText: typeof o.untrustedText === 'string' ? redactSecrets(o.untrustedText).slice(0, 20_000) : undefined,
    question: typeof o.question === 'string' ? redactSecrets(o.question).slice(0, 1000) : undefined,
  };
}

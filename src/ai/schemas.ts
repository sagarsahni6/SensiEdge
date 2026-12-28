import type {
  AiEventExtraction,
  AiJudgeReview,
  AiSnapshot,
  AiStructuredReview,
  AiVerdict,
} from './types';
import { redactSecrets } from './types';

function extractJson(text: string): unknown {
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
  const agreement = o.agreement_level ?? o.agreementLevel;
  return {
    ...base,
    aiReviewScore: score(o.ai_review_score ?? o.aiReviewScore),
    agreementLevel:
      agreement === 'high' || agreement === 'medium' || agreement === 'low'
        ? agreement
        : 'insufficient_data',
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
  { key: 'popPct', label: 'POP', pattern: /\bPOP\b[^0-9-]{0,24}(-?\d+(?:\.\d+)?)\s*%/i, tolerance: 1.5 },
  { key: 'roiPct', label: 'ROI', pattern: /\bROI\b[^0-9-]{0,24}(-?\d+(?:\.\d+)?)\s*%/i, tolerance: 1.5 },
  { key: 'balancedScore', label: 'Balanced Score', pattern: /\bBalanced Score\b[^0-9-]{0,24}(-?\d+(?:\.\d+)?)/i, tolerance: 1.5 },
  { key: 'expectedValue', label: 'EV', pattern: /\bEV\b[^0-9-]{0,24}(?:₹|Rs\.?|INR)?\s*(-?[\d,]+(?:\.\d+)?)/i, tolerance: 25 },
  { key: 'maxLoss', label: 'Max loss', pattern: /\bMax(?:imum)? loss\b[^0-9-]{0,24}(?:₹|Rs\.?|INR)?\s*(-?[\d,]+(?:\.\d+)?)/i, tolerance: 25 },
  { key: 'maxProfit', label: 'Max profit', pattern: /\bMax(?:imum)? profit\b[^0-9-]{0,24}(?:₹|Rs\.?|INR)?\s*(-?[\d,]+(?:\.\d+)?)/i, tolerance: 25 },
];

/**
 * Cross-check labelled numbers in AI text against deterministic snapshot
 * facts. Mismatches become visible warnings; deterministic values win.
 */
export function numericCrossCheckWarnings(text: string, snapshot: AiSnapshot): string[] {
  const warnings: string[] = [];
  for (const fact of FACT_PATTERNS) {
    const expected = snapshot.numericFacts[fact.key];
    if (expected === null || expected === undefined) continue;
    const match = text.match(fact.pattern);
    if (!match) continue;
    const quoted = Number(match[1].replace(/,/g, ''));
    if (!Number.isFinite(quoted)) continue;
    const tolerance = Math.max(fact.tolerance, Math.abs(expected) * 0.03);
    if (Math.abs(quoted - expected) > tolerance) {
      warnings.push(
        `AI quoted ${fact.label} ${quoted}, but deterministic snapshot value is ${expected}. Trust the snapshot.`,
      );
    }
  }
  if (snapshot.stale) warnings.push('Snapshot data was STALE when this AI output was generated.');
  return warnings;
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
  const forbidden = ['cookie', 'device_id', 'deviceId', 'brokerId', 'password', 'access_token', 'session_token'];
  for (const key of forbidden) {
    if (serialized.toLowerCase().includes(`"${key.toLowerCase()}"`)) {
      throw new Error(`AI snapshot contains forbidden field: ${key}`);
    }
  }
  const numericFacts: Record<string, number | null> = {};
  for (const [k, v] of Object.entries(record(o.numericFacts))) {
    numericFacts[k] = typeof v === 'number' && Number.isFinite(v) ? v : null;
  }
  return {
    version: 1,
    feature: o.feature as AiSnapshot['feature'],
    title: str(o.title, 200) || 'SensiEdge snapshot',
    createdAt: typeof o.createdAt === 'number' ? o.createdAt : Date.now(),
    dataUpdatedAt: typeof o.dataUpdatedAt === 'number' ? o.dataUpdatedAt : null,
    stale: o.stale === true,
    data,
    numericFacts,
    untrustedText: typeof o.untrustedText === 'string' ? o.untrustedText.slice(0, 20_000) : undefined,
    question: typeof o.question === 'string' ? o.question.slice(0, 1000) : undefined,
  };
}

import type { AiReviewRecord } from './types';

export const AI_CALIBRATION_MIN_SAMPLES = 30;

export interface AiCalibrationBucket {
  label: string;
  n: number;
  wins: number;
  winRatePct: number | null;
  avgAiScore: number | null;
  brierScore: number | null;
  sufficient: boolean;
}

export interface AiCalibrationReport {
  totalReviews: number;
  closedReviews: number;
  sufficient: boolean;
  overall: AiCalibrationBucket;
  byScoreBucket: AiCalibrationBucket[];
  byAgreement: AiCalibrationBucket[];
  overlayEligible: boolean;
  note: string;
}

function bucket(label: string, rows: AiReviewRecord[]): AiCalibrationBucket {
  const closed = rows.filter((r) => typeof r.outcomeWin === 'boolean');
  const wins = closed.filter((r) => r.outcomeWin).length;
  return {
    label,
    n: closed.length,
    wins,
    winRatePct: closed.length ? Math.round((wins / closed.length) * 1000) / 10 : null,
    avgAiScore: closed.length
      ? Math.round((closed.reduce((s, r) => s + r.aiReviewScore, 0) / closed.length) * 10) / 10
      : null,
    brierScore: closed.length
      ? Math.round(
          (closed.reduce(
            (s, r) => s + (r.aiReviewScore / 100 - (r.outcomeWin ? 1 : 0)) ** 2,
            0,
          ) / closed.length) * 10000,
        ) / 10000
      : null,
    sufficient: closed.length >= AI_CALIBRATION_MIN_SAMPLES,
  };
}

function group(rows: AiReviewRecord[], key: (r: AiReviewRecord) => string): AiCalibrationBucket[] {
  const map = new Map<string, AiReviewRecord[]>();
  for (const r of rows) map.set(key(r), [...(map.get(key(r)) ?? []), r]);
  return [...map.entries()].map(([label, rs]) => bucket(label, rs)).sort((a, b) => b.n - a.n);
}

export function aiCalibrationReport(records: AiReviewRecord[]): AiCalibrationReport {
  const closed = records.filter((r) => typeof r.outcomeWin === 'boolean');
  const overall = bucket('All AI reviews', records);
  const sufficient = closed.length >= AI_CALIBRATION_MIN_SAMPLES;
  const brierOk = overall.brierScore !== null && overall.brierScore < 0.25;
  return {
    totalReviews: records.length,
    closedReviews: closed.length,
    sufficient,
    overall,
    byScoreBucket: group(records, (r) =>
      r.aiReviewScore < 40 ? 'AI score <40'
        : r.aiReviewScore < 60 ? 'AI score 40-59'
          : r.aiReviewScore < 80 ? 'AI score 60-79'
            : 'AI score 80+',
    ),
    byAgreement: group(records, (r) => `Agreement ${r.agreementLevel}`),
    overlayEligible: sufficient && brierOk,
    note: !sufficient
      ? `Insufficient closed AI reviews (${closed.length}/${AI_CALIBRATION_MIN_SAMPLES}): AI overlay stays locked and calibration is descriptive only.`
      : brierOk
        ? 'AI calibration sample is sufficient and Brier score is better than 0.25; optional overlay may be enabled by the user.'
        : 'AI calibration sample is sufficient but Brier score is not better than 0.25; AI overlay stays locked.',
  };
}

/**
 * Optional display overlay. Balanced score itself is never mutated; this
 * returns a separate adjusted display score only when eligible + enabled.
 */
export function aiOverlayScore(args: {
  balancedScore: number;
  aiReviewScore: number | null;
  enabled: boolean;
  weightPct: number;
  calibration: AiCalibrationReport;
}): number | null {
  if (!args.enabled || !args.calibration.overlayEligible || args.aiReviewScore === null) return null;
  const w = Math.max(0, Math.min(30, args.weightPct)) / 100;
  return Math.round((args.balancedScore * (1 - w) + args.aiReviewScore * w) * 10) / 10;
}

export interface KnowledgeHit {
  id: string;
  title: string;
  snippet: string;
  score: number;
  source: 'ai-review' | 'journal' | 'doc';
}

/**
 * Deterministic local knowledge search. Chosen over NIM embeddings for v1:
 * no extra egress, no embedding-model dependency, works offline, and the
 * corpus is small. Semantic RAG can be revisited as an explicit opt-in.
 */
export function localKnowledgeSearch(
  query: string,
  docs: Array<{ id: string; title: string; text: string; source: KnowledgeHit['source'] }>,
  limit = 8,
): KnowledgeHit[] {
  const terms = [...new Set(query.toLowerCase().split(/[^a-z0-9]+/).filter((t) => t.length >= 2))];
  if (terms.length === 0) return [];
  return docs
    .map((doc) => {
      const titleLower = doc.title.toLowerCase();
      const textLower = doc.text.toLowerCase();
      const hay = `${titleLower} ${textLower}`;
      let score = 0;
      for (const term of terms) {
        if (titleLower.includes(term)) score += 3;
        score += hay.split(term).length - 1;
      }
      const bodyMatches = terms.map((t) => textLower.indexOf(t)).filter((i) => i >= 0);
      const first = bodyMatches.length > 0 ? Math.min(...bodyMatches) : 0;
      return {
        id: doc.id,
        title: doc.title,
        snippet: doc.text.slice(Math.max(0, first - 40), first + 220),
        score,
        source: doc.source,
      };
    })
    .filter((h) => h.score > 0)
    .sort((a, b) => b.score - a.score)
    .slice(0, limit);
}

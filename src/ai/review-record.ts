import { journalKey } from '../engine/journal';
import type { OpportunityRow } from '../ui/utils/opportunities';
import type { AiResult, AiReviewRecord } from './types';

export function reviewRecordFromResult(row: OpportunityRow, result: AiResult): AiReviewRecord | null {
  const judge = result.judge;
  if (!judge) return null;
  const structured = judge;
  return {
    id: `${row.id}::${result.snapshotHash}::${result.createdAt}`,
    opportunityId: row.id,
    symbol: row.symbol,
    strategyName: row.strategy.name,
    family: row.strategy.family,
    snapshotHash: result.snapshotHash,
    model: result.model,
    promptVersion: result.promptVersion,
    createdAt: result.createdAt,
    aiReviewScore: judge.aiReviewScore,
    agreementLevel: judge.agreementLevel,
    verdict: structured.verdict,
    confidence: structured.confidence,
    summary: structured.summary,
    mainRisk: judge.mainRisk,
    journalKey: journalKey(row.symbol, row.strategy, result.createdAt),
  };
}

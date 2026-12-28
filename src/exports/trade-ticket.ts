import type { StrategyAnalytics, StrategyLeg } from '../types/strategy';
import { formatIst, type ScoreWeights } from '../ui/utils/opportunities';

function fmtInr(v: number | null): string {
  if (v === null) return 'Unlimited';
  const sign = v < 0 ? '-' : '';
  return `${sign}₹${Math.abs(Math.round(v)).toLocaleString('en-IN')}`;
}

export interface StrategySummaryMeta {
  generatedAt?: number;
  dataUpdatedAt?: number | null;
  balancedScore?: number;
  weights?: ScoreWeights;
  regimeLabel?: string;
}

/**
 * Plain-text strategy summary for explicit copy/share. Decision-support
 * only: metrics, model, timestamp and weights — no order instructions.
 */
export function formatStrategySummary(
  name: string,
  underlying: string,
  legs: StrategyLeg[],
  analytics: StrategyAnalytics,
  rationale?: string,
  meta: StrategySummaryMeta = {},
): string {
  const a = analytics as StrategyAnalytics & {
    popModelLabel?: string;
    popConfidence?: string | number | null;
    dataQuality?: string | number | null;
    roiPct?: number | null;
    expectedRoiPct?: number | null;
    roiDenominatorLabel?: string;
    rewardRiskLabel?: string;
    popAssumptions?: string[];
    popLimitations?: string[];
  };
  const rr =
    a.rewardRiskLabel ??
    (analytics.riskReward !== null
      ? analytics.riskReward.toFixed(2)
      : analytics.isUnlimitedLoss
        ? 'Undefined (unlimited loss)'
        : analytics.isUnlimitedProfit
          ? 'Unlimited profit / defined loss'
          : 'Unavailable');
  const roi = a.roiPct ?? analytics.romPct;
  const lines = [
    `=== ${name} (${underlying}) ===`,
    `Generated: ${formatIst(meta.generatedAt ?? Date.now())}` +
      (meta.dataUpdatedAt ? ` | Data updated: ${formatIst(meta.dataUpdatedAt)}` : ' | Data updated: unavailable'),
    ...(meta.regimeLabel ? [`Regime: ${meta.regimeLabel}`] : []),
    ...legs.map(
      (l) =>
        `${l.action === 'BUY' ? 'BUY ' : 'SELL'} ${l.lots}x (${l.lots * l.lotSize} qty) ${l.expiryLabel ?? l.expiry} ${l.strike}${l.optionType} @ ₹${l.entryPrice.toFixed(2)} | IV ${(l.iv * 100).toFixed(1)}%`,
    ),
    '---',
    `Net ${analytics.netPremium >= 0 ? 'Credit' : 'Debit'}: ${fmtInr(Math.abs(analytics.netPremium))}`,
    `Max Profit: ${analytics.isUnlimitedProfit ? 'Unlimited' : fmtInr(analytics.maxProfit)}`,
    `Max Loss:   ${analytics.isUnlimitedLoss ? 'Undefined (unlimited)' : fmtInr(analytics.maxLoss)} (display only)`,
    `Breakevens: ${analytics.breakevens.length ? analytics.breakevens.map((b) => b.toFixed(1)).join(' / ') : 'None'}`,
    `POP (${a.popModelLabel ?? analytics.popModel}): ${analytics.popPct.toFixed(1)}% (LOGN: ${analytics.popLognormalPct.toFixed(1)}%)` +
      (a.popConfidence !== undefined && a.popConfidence !== null ? ` | POP confidence: ${a.popConfidence}` : '') +
      (a.dataQuality !== undefined && a.dataQuality !== null ? ` | Data quality: ${a.dataQuality}` : ''),
    `EV: ${fmtInr(analytics.expectedValue)} | R:R: ${rr} | ROI: ${roi === null || roi === undefined ? 'Unavailable' : `${roi.toFixed(1)}%`} (${a.roiDenominatorLabel ?? 'margin estimate (ROM)'})`,
    ...(meta.balancedScore !== undefined ? [`Balanced score: ${meta.balancedScore.toFixed(1)}`] : []),
    ...(meta.weights
      ? [`Weights: ${Object.entries(meta.weights).map(([k, v]) => `${k}=${v}`).join(', ')}`]
      : []),
    `1σ Exp Move: ±${Math.round(analytics.expectedMove1Sd)} pts | Margin (${analytics.margin.source}): ${fmtInr(analytics.margin.estimated)}`,
    `Greeks: Δ ${analytics.netGreeks.delta.toFixed(2)} | Θ ${analytics.netGreeks.theta.toFixed(0)}/d | ν ${analytics.netGreeks.vega.toFixed(0)} | Γ ${analytics.netGreeks.gamma.toFixed(4)}`,
    `Est Charges: ${fmtInr(analytics.charges.total)}`,
  ];
  if (a.popAssumptions?.length) lines.push(`POP assumptions: ${a.popAssumptions.join('; ')}`);
  if (a.popLimitations?.length) lines.push(`POP limitations: ${a.popLimitations.join('; ')}`);
  if (rationale) lines.push(`Note: ${rationale}`);
  lines.push('Decision-support only — no order placed. Verify live prices in Sensibull before any manual action.');
  lines.push(`Sensibull Builder: https://web.sensibull.com/option-strategy-builder?instrument_symbol=${encodeURIComponent(underlying)}`);
  return lines.join('\n');
}

import type { StrategyAnalytics, StrategyLeg } from '../types/strategy';
import {
  buildOpportunityCsv,
  formatIst,
  type OpportunityRow,
  type SavedOpportunity,
} from '../ui/utils/opportunities';

function csvEscape(v: string | number | null | undefined): string {
  if (typeof v === 'number' && Number.isFinite(v)) return String(v);
  let s = v === null || v === undefined ? '' : String(v);
  // Neutralise spreadsheet formula injection (=, +, -, @, tab/CR prefixes) without breaking plain numeric strings.
  const isPlainNumber = /^-?\d+(?:\.\d+)?$/.test(s);
  if (!isPlainNumber && /^[ \t\r]*[=+\-@\t\r]/.test(s)) s = `'${s}`;
  if (/[",\n\r]/.test(s)) return `"${s.replace(/"/g, '""')}"`;
  return s;
}

export function triggerDownload(filename: string, content: string, mime: string): void {
  const blob = new Blob([content], { type: mime });
  const url = URL.createObjectURL(blob);
  const a = document.createElement('a');
  a.href = url;
  a.download = filename;
  a.click();
  setTimeout(() => URL.revokeObjectURL(url), 1000);
}

/** Opportunity-table CSV export (metrics/model/timestamp/weights included). */
export function exportOpportunitiesCsv(rows: OpportunityRow[]): string {
  return buildOpportunityCsv(rows);
}

export interface StrategyCsvMeta {
  symbol?: string;
  generatedAt?: number;
  dataUpdatedAt?: number | null;
  weightsLabel?: string;
  balancedScore?: number;
  popModelLabel?: string;
  roiPct?: number | null;
  roiDenominatorLabel?: string;
  rewardRiskLabel?: string;
}

/**
 * Single-strategy CSV: a metrics header block (POP model, R:R, EV, ROI +
 * denominator, max profit/loss incl. undefined label, timestamp, weights)
 * followed by one row per leg. Decision-support only — no order fields.
 */
export function exportGenericStrategyCsv(
  name: string,
  legs: StrategyLeg[],
  analytics: StrategyAnalytics,
  meta: StrategyCsvMeta = {},
): string {
  const a = analytics as StrategyAnalytics & {
    popModelLabel?: string;
    roiPct?: number | null;
    roiDenominatorLabel?: string;
    rewardRiskLabel?: string;
  };
  const metricRows: Array<[string, string | number]> = [
    ['Strategy', name],
    ['Underlying', meta.symbol ?? legs[0]?.underlying ?? ''],
    ['GeneratedAtIST', meta.generatedAt ? formatIst(meta.generatedAt) : formatIst(Date.now())],
    ['DataUpdatedAtIST', meta.dataUpdatedAt ? formatIst(meta.dataUpdatedAt) : 'unavailable'],
    ['POPPct', analytics.popPct.toFixed(1)],
    ['POPModel', meta.popModelLabel ?? a.popModelLabel ?? analytics.popModel],
    [
      'RewardRisk',
      meta.rewardRiskLabel ??
        a.rewardRiskLabel ??
        (analytics.riskReward !== null
          ? analytics.riskReward.toFixed(2)
          : analytics.isUnlimitedLoss
            ? 'Undefined (unlimited loss)'
            : 'Unavailable'),
    ],
    ['ExpectedValueINR', Math.round(analytics.expectedValue)],
    ['ROIPct', meta.roiPct ?? a.roiPct ?? analytics.romPct ?? 'unavailable'],
    ['ROIDenominator', meta.roiDenominatorLabel ?? a.roiDenominatorLabel ?? 'margin estimate (ROM)'],
    ['BalancedScore', meta.balancedScore ?? 'unavailable'],
    ['WeightsUsed', meta.weightsLabel ?? 'unavailable'],
    ['MaxProfitINR', analytics.isUnlimitedProfit ? 'Unlimited' : analytics.maxProfit ?? 'unavailable'],
    ['MaxLossINR', analytics.isUnlimitedLoss ? 'Undefined (unlimited)' : analytics.maxLoss ?? 'unavailable'],
    ['NetPremiumINR', Math.round(analytics.netPremium)],
    ['MarginEstimateINR', Math.round(analytics.margin.estimated)],
    ['MarginSource', analytics.margin.source],
    ['EstChargesTotalINR', analytics.charges.total.toFixed(2)],
    ['Note', 'Decision-support only. No order placed. Verify live prices before any manual action.'],
  ];
  const headers = [
    'Underlying', 'Expiry', 'Tradingsymbol', 'Strike', 'OptionType', 'Action',
    'Lots', 'LotSize', 'Qty', 'EntryPrice', 'IVPct', 'Delta', 'Theta', 'Vega',
    'Gamma', 'OI', 'Volume',
  ];
  const rows = legs.map((l) => [
    l.underlying,
    l.expiry,
    l.tradingsymbol ?? `${l.underlying}-${l.expiry}-${l.strike}${l.optionType}`,
    l.strike,
    l.optionType,
    l.action,
    l.lots,
    l.lotSize,
    l.lots * l.lotSize,
    l.entryPrice.toFixed(2),
    (l.iv * 100).toFixed(2),
    l.greeks ? l.greeks.delta.toFixed(4) : '',
    l.greeks ? l.greeks.theta.toFixed(2) : '',
    l.greeks ? l.greeks.vega.toFixed(2) : '',
    l.greeks ? l.greeks.gamma.toFixed(6) : '',
    l.oi ?? '',
    l.volume ?? '',
  ]);
  return [
    ...metricRows.map(([k, v]) => [k, v].map(csvEscape).join(',')),
    '',
    headers.map(csvEscape).join(','),
    ...rows.map((r) => r.map(csvEscape).join(',')),
  ].join('\n');
}

/** Saved-snapshot CSV (cross-symbol compare export). */
export function exportSavedOpportunitiesCsv(saved: SavedOpportunity[]): string {
  const headers = [
    'Symbol', 'Strategy', 'Family', 'Expiry', 'POPPct', 'POPModel', 'RewardRisk',
    'ExpectedValueINR', 'ROIPct', 'ROIDenominator', 'BalancedScore',
    'MaxProfitINR', 'MaxLossINR', 'Regime', 'SavedAtIST', 'GeneratedAtIST',
    'DataUpdatedAtIST', 'SourceAgeSec', 'WeightsUsed',
  ];
  const lines = [headers.join(',')];
  for (const s of saved) {
    lines.push(
      [
        s.symbol,
        s.name,
        s.family,
        s.expiry,
        s.metrics.popPct.toFixed(1),
        s.metrics.popModelLabel,
        s.metrics.rewardRiskLabel,
        Math.round(s.metrics.expectedValue),
        s.metrics.roiPct === null ? '' : s.metrics.roiPct.toFixed(2),
        s.metrics.roiDenominatorLabel,
        s.breakdown.total.toFixed(1),
        s.metrics.isUnlimitedProfit ? 'Unlimited' : s.metrics.maxProfit ?? '',
        s.metrics.isUnlimitedLoss ? 'Undefined (unlimited)' : s.metrics.maxLoss ?? '',
        s.regimeLabel,
        formatIst(s.savedAt),
        formatIst(s.generatedAt),
        s.dataUpdatedAt === null ? '' : formatIst(s.dataUpdatedAt),
        s.sourceAgeSec ?? '',
        Object.entries(s.weights).map(([k, v]) => `${k}=${v}`).join(';'),
      ]
        .map(csvEscape)
        .join(','),
    );
  }
  return lines.join('\n');
}

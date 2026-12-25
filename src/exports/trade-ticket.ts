import type { StrategyAnalytics, StrategyLeg } from '../types/strategy';
import { DEFAULT_FREEZE_QTY_MAP, sliceOrderByFreezeQty } from '../engine/order-slice';

function fmtInr(v: number | null): string {
  if (v === null) return 'Unlimited';
  const sign = v < 0 ? '-' : '';
  return `${sign}₹${Math.abs(Math.round(v)).toLocaleString('en-IN')}`;
}

export function formatTradeTicket(
  name: string,
  underlying: string,
  legs: StrategyLeg[],
  analytics: StrategyAnalytics,
  rationale?: string,
  freezeMap: Record<string, number> = DEFAULT_FREEZE_QTY_MAP,
): string {
  const lines = [
    `=== ${name} (${underlying}) ===`,
    ...legs.map((l) => {
      const slicing = sliceOrderByFreezeQty(l.underlying, l.lots, l.lotSize, freezeMap);
      const splitInfo = slicing.requiresSplit ? ` [Split: ${slicing.label}]` : '';
      return `${l.action === 'BUY' ? 'BUY ' : 'SELL'} ${l.lots}x (${l.lots * l.lotSize} qty) ${l.expiryLabel ?? l.expiry} ${l.strike}${l.optionType} @ ₹${l.entryPrice.toFixed(2)} | IV ${(l.iv * 100).toFixed(1)}%${splitInfo}`;
    }),
    '---',
    `Net ${analytics.netPremium >= 0 ? 'Credit' : 'Debit'}: ${fmtInr(Math.abs(analytics.netPremium))}`,
    `Max Profit: ${analytics.isUnlimitedProfit ? 'Unlimited' : fmtInr(analytics.maxProfit)}`,
    `Max Loss:   ${analytics.isUnlimitedLoss ? 'Unlimited' : fmtInr(analytics.maxLoss)}`,
    `Breakevens: ${analytics.breakevens.length ? analytics.breakevens.map((b) => b.toFixed(1)).join(' / ') : 'None'}`,
    `POP (${analytics.popModel}): ${analytics.popPct.toFixed(1)}% (LOGN: ${analytics.popLognormalPct.toFixed(1)}%) | EV: ${fmtInr(analytics.expectedValue)} | R:R: ${analytics.riskReward !== null ? analytics.riskReward.toFixed(2) : '∞'}`,
    `1σ Exp Move: ±${Math.round(analytics.expectedMove1Sd)} pts | Margin (${analytics.margin.source}): ${fmtInr(analytics.margin.estimated)} | ROM: ${analytics.romPct !== null ? `${analytics.romPct.toFixed(1)}%` : '∞'}`,
    `Greeks: Δ ${analytics.netGreeks.delta.toFixed(2)} | Θ ${analytics.netGreeks.theta.toFixed(0)}/d | ν ${analytics.netGreeks.vega.toFixed(0)} | Γ ${analytics.netGreeks.gamma.toFixed(4)}`,
    `2nd Order: Vanna ${(analytics.netGreeks.vanna ?? 0).toFixed(2)} | Charm ${(analytics.netGreeks.charm ?? 0).toFixed(2)}/d | Vomma ${(analytics.netGreeks.vomma ?? 0).toFixed(2)}`,
    `Est Charges: ${fmtInr(analytics.charges.total)} (Brokerage ₹${analytics.charges.brokerage.toFixed(0)}, STT ₹${analytics.charges.stt.toFixed(0)}, GST ₹${analytics.charges.gst.toFixed(0)})`,
  ];
  if (rationale) lines.push(`Bias/OI Note: ${rationale}`);
  lines.push(`Sensibull Builder: https://web.sensibull.com/option-strategy-builder?instrument_symbol=${encodeURIComponent(underlying)}`);
  return lines.join('\n');
}

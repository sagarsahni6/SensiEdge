import type { ProfitSettings, StrategyAnalytics, StrategyLeg } from '../types/strategy';
import { DEFAULT_PRICING_CONFIG, evaluatePortfolioPnlAt } from './payoff';

/**
 * Portfolio risk heat + daily kill switch + stress lab (Bundle B #6, #12).
 */

export interface PositionBook {
  symbol: string;
  isIndex: boolean;
  spot: number;
  legs: StrategyLeg[];
  analytics: StrategyAnalytics;
}

export interface RiskHeat {
  totalMargin: number;
  netDelta: number;
  netGamma: number;
  netTheta: number;
  netVega: number;
  /** Delta notional across index books (correlated exposure proxy). */
  indexDeltaNotional: number;
  worstShockPnl: number;
  worstShockLabel: string;
  shocks: Array<{ label: string; pnl: number }>;
}

export function computeRiskHeat(books: PositionBook[], nowMs = Date.now()): RiskHeat {
  let totalMargin = 0, netDelta = 0, netGamma = 0, netTheta = 0, netVega = 0, indexDeltaNotional = 0;
  const shockDefs = [
    { label: 'Spot -3% / IV +5', spotPct: -3, ivPts: 5 },
    { label: 'Spot -2% / IV +3', spotPct: -2, ivPts: 3 },
    { label: 'Spot -1%', spotPct: -1, ivPts: 0 },
    { label: 'Spot +1%', spotPct: 1, ivPts: 0 },
    { label: 'Spot +2% / IV +3', spotPct: 2, ivPts: 3 },
    { label: 'Spot +3% / IV +5', spotPct: 3, ivPts: 5 },
    { label: 'IV crush -5', spotPct: 0, ivPts: -5 },
    { label: 'Gap -2% open', spotPct: -2, ivPts: 3 },
  ];
  const shocks = shockDefs.map((d) => ({ label: d.label, pnl: 0 }));
  for (const b of books) {
    totalMargin += b.analytics.margin.estimated;
    netDelta += b.analytics.netGreeks.delta;
    netGamma += b.analytics.netGreeks.gamma;
    netTheta += b.analytics.netGreeks.theta;
    netVega += b.analytics.netGreeks.vega;
    if (b.isIndex) indexDeltaNotional += b.analytics.netGreeks.delta * b.spot;
    shockDefs.forEach((d, i) => {
      const shockedSpot = b.spot * (1 + d.spotPct / 100);
      // P&L vs entry premium already inside evaluatePortfolioPnlAt (uses entryPrice).
      shocks[i].pnl += Math.round(
        evaluatePortfolioPnlAt(b.legs, shockedSpot, b.spot, nowMs, DEFAULT_PRICING_CONFIG, d.ivPts),
      );
    });
  }
  const worst = shocks.reduce((w, s) => (s.pnl < w.pnl ? s : w), shocks[0] ?? { label: '—', pnl: 0 });
  return {
    totalMargin: Math.round(totalMargin),
    netDelta: Math.round(netDelta * 10) / 10,
    netGamma: Math.round(netGamma * 100) / 100,
    netTheta: Math.round(netTheta),
    netVega: Math.round(netVega),
    indexDeltaNotional: Math.round(indexDeltaNotional),
    worstShockPnl: worst.pnl,
    worstShockLabel: worst.label,
    shocks,
  };
}

export interface KillSwitchState {
  capital: number;
  dailyPnl: number;
  openPositions: number;
  /** Peak-to-current drawdown % of capital. */
  drawdownPct: number;
  manuallyPaused: boolean;
}

export interface KillSwitchVerdict {
  blocked: boolean;
  reasons: string[];
  /** 1 = full size, 0.5 = half (drawdown ladder), 0 = blocked. */
  sizeMultiplier: number;
}

export function killSwitchGate(state: KillSwitchState, settings: ProfitSettings): KillSwitchVerdict {
  const reasons: string[] = [];
  let sizeMultiplier = 1;
  if (state.manuallyPaused) reasons.push('Alerts/trading manually paused (kill switch).');
  if (state.capital > 0) {
    const dailyLossPct = (-state.dailyPnl / state.capital) * 100;
    if (dailyLossPct >= settings.dailyLossLimitPct) {
      reasons.push(`Daily loss ${dailyLossPct.toFixed(2)}% of capital ≥ limit ${settings.dailyLossLimitPct}% — NO-TRADE for the day.`);
    }
    if (state.drawdownPct >= settings.drawdownStopPct) {
      reasons.push(`Drawdown ${state.drawdownPct.toFixed(1)}% ≥ stop ${settings.drawdownStopPct}% — NO-TRADE until review.`);
    } else if (state.drawdownPct >= settings.drawdownStopPct / 2) {
      sizeMultiplier = 0.5;
      reasons.push(`Drawdown ${state.drawdownPct.toFixed(1)}% ≥ half of stop — size halved (ladder).`);
    }
  }
  if (state.openPositions >= settings.maxPositions) {
    reasons.push(`Open positions ${state.openPositions} ≥ max ${settings.maxPositions}.`);
  }
  const blocked = reasons.some((r) => !r.includes('size halved'));
  return { blocked, reasons, sizeMultiplier: blocked ? 0 : sizeMultiplier };
}

export interface StressRow {
  label: string;
  pnl: number;
  /** Capital headroom after margin + stress loss; negative = margin call zone. */
  marginHeadroom: number;
}

export function stressLab(books: PositionBook[], capital: number, nowMs = Date.now()): StressRow[] {
  const heat = computeRiskHeat(books, nowMs);
  return heat.shocks.map((s) => ({
    label: s.label,
    pnl: s.pnl,
    marginHeadroom: Math.round(capital - heat.totalMargin + Math.min(0, s.pnl)),
  }));
}

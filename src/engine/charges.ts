import type { BrokerPresetId, ChargesBreakdown, ChargesConfig, StrategyLeg } from '../types/strategy';

export const BROKER_PRESETS: Record<BrokerPresetId, { label: string; brokeragePerOrder: number }> = {
  zerodha: { label: 'Zerodha', brokeragePerOrder: 20 },
  angel: { label: 'Angel One', brokeragePerOrder: 20 },
  dhan: { label: 'Dhan', brokeragePerOrder: 20 },
  upstox: { label: 'Upstox', brokeragePerOrder: 20 },
  groww: { label: 'Groww', brokeragePerOrder: 20 },
  custom: { label: 'Custom', brokeragePerOrder: 20 },
};

/**
 * Default 2026 NSE Options statutory charges (verified against Zerodha charge schedule):
 * - STT: 0.15% on sell-side premium (+ 0.15% on intrinsic value if exercised)
 * - NSE Exchange Transaction: 0.03553% of total premium turnover
 * - SEBI Turnover: ₹10 per crore (0.0001%)
 * - Stamp Duty: 0.003% on buy-side premium turnover
 * - GST: 18% on (Brokerage + Exchange Txn + SEBI)
 */
export const DEFAULT_CHARGES_CONFIG: ChargesConfig = {
  preset: 'zerodha',
  brokeragePerOrder: 20,
  sttSellPct: 0.0015,
  sttExercisePct: 0.0015,
  exchangeTxnPct: 0.0003553,
  sebiPerCrore: 10,
  stampDutyBuyPct: 0.00003,
  gstPct: 0.18,
  includeRoundTrip: true,
  includeExerciseStt: false,
};

function computeSideCharges(
  buyTurnover: number,
  sellTurnover: number,
  orderCount: number,
  cfg: ChargesConfig,
  exerciseIntrinsic = 0,
): { brokerage: number; stt: number; exchangeTxn: number; sebi: number; stampDuty: number; gst: number; total: number } {
  const totalTurnover = buyTurnover + sellTurnover;
  const brokerage = orderCount * cfg.brokeragePerOrder;
  const stt = sellTurnover * cfg.sttSellPct + (cfg.includeExerciseStt ? exerciseIntrinsic * cfg.sttExercisePct : 0);
  const exchangeTxn = totalTurnover * cfg.exchangeTxnPct;
  const sebi = (totalTurnover / 1e7) * cfg.sebiPerCrore;
  const stampDuty = buyTurnover * cfg.stampDutyBuyPct;
  const gst = (brokerage + exchangeTxn + sebi) * cfg.gstPct;
  const total = brokerage + stt + exchangeTxn + sebi + stampDuty + gst;
  return { brokerage, stt, exchangeTxn, sebi, stampDuty, gst, total };
}

export function calculateStrategyCharges(
  legs: StrategyLeg[],
  cfg: ChargesConfig = DEFAULT_CHARGES_CONFIG,
  exitPrices?: number[],
  spotRef?: number,
): ChargesBreakdown {
  let buyEntry = 0;
  let sellEntry = 0;
  let buyExit = 0;
  let sellExit = 0;
  let exerciseIntrinsic = 0;
  let exerciseOrderCount = 0;

  legs.forEach((leg, i) => {
    const qty = leg.lots * leg.lotSize;
    const entryTurn = Math.max(0, leg.entryPrice) * qty;
    const exitPrice = exitPrices ? Math.max(0, exitPrices[i] ?? leg.entryPrice) : Math.max(0, leg.entryPrice);
    const exitTurn = exitPrice * qty;

    if (leg.action === 'BUY') {
      buyEntry += entryTurn;
      const intrinsic =
        cfg.includeExerciseStt && spotRef && spotRef > 0
          ? leg.optionType === 'CE'
            ? Math.max(0, spotRef - leg.strike)
            : Math.max(0, leg.strike - spotRef)
          : 0;
      if (intrinsic > 0) {
        // Exercised ITM long legs incur exercise STT on intrinsic instead of sell-side exit STT/brokerage.
        exerciseIntrinsic += intrinsic * qty;
        exerciseOrderCount += 1;
      } else {
        sellExit += exitTurn; // closing a long is a sell
      }
    } else {
      sellEntry += entryTurn;
      buyExit += exitTurn; // closing a short is a buy
    }
  });

  // Brokerage is per executed order: legs on the same contract and side
  // (e.g. the 2-lot body of a butterfly) are one order, not two.
  const orderCount = new Set(
    legs.map((l) => `${l.underlying}|${l.expiry}|${l.strike}|${l.optionType}|${l.action}`),
  ).size;
  const exitOrderCount = Math.max(0, orderCount - exerciseOrderCount);
  const entry = computeSideCharges(buyEntry, sellEntry, orderCount, cfg);
  const exit = computeSideCharges(buyExit, sellExit, exitOrderCount, cfg, exerciseIntrinsic);

  const roundTripTotal = entry.total + exit.total;
  const active = cfg.includeRoundTrip
    ? {
        brokerage: entry.brokerage + exit.brokerage,
        stt: entry.stt + exit.stt,
        exchangeTxn: entry.exchangeTxn + exit.exchangeTxn,
        sebi: entry.sebi + exit.sebi,
        stampDuty: entry.stampDuty + exit.stampDuty,
        gst: entry.gst + exit.gst,
        total: roundTripTotal,
      }
    : entry;

  return {
    ...active,
    entryOnlyTotal: entry.total,
    roundTripTotal,
    orderCount,
    exitBasis: exitPrices
      ? 'Exit turnover from provided exit prices.'
      : 'Exit turnover approximated at entry prices; actual exit premium is unknown, so exit STT/turnover charges are estimates.',
  };
}

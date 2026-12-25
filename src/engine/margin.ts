import type { MarginConfig, MarginEstimate, StrategyLeg } from '../types/strategy';

export const DEFAULT_MARGIN_CONFIG: MarginConfig = {
  indexSpanPct: 0.1,
  indexElmPct: 0.02,
  stockSpanPct: 0.16,
  stockElmPct: 0.035,
  calendarHedgeDiscount: 0.65,
  spreadResidualBufferPct: 0.015,
  manualOverride: null,
};

/**
 * Calibrated local SPAN + Exposure + Hedge-Benefit estimator.
 * Overridden transparently when exact margin is captured from Sensibull Builder (`BUILDER`)
 * or edited by the user (`MANUAL`).
 */
export function estimateStrategyMargin(
  legs: StrategyLeg[],
  isIndex: boolean,
  forwardRef: number,
  cfg: MarginConfig = DEFAULT_MARGIN_CONFIG,
  builderExactMargin?: number | null,
  exactSource: 'BUILDER' | 'EXACT_V4' = 'BUILDER',
): MarginEstimate {
  if (cfg.manualOverride && cfg.manualOverride > 0) {
    return {
      estimated: cfg.manualOverride,
      source: 'MANUAL',
      spanApprox: cfg.manualOverride,
      exposureApprox: 0,
      hedgeBenefit: 0,
      peakRisk: cfg.manualOverride,
    };
  }

  if (builderExactMargin && builderExactMargin > 0) {
    return {
      estimated: builderExactMargin,
      source: exactSource,
      spanApprox: builderExactMargin,
      exposureApprox: 0,
      hedgeBenefit: 0,
      peakRisk: builderExactMargin,
    };
  }

  if (legs.length === 0) {
    return { estimated: 0, source: 'EST', spanApprox: 0, exposureApprox: 0, hedgeBenefit: 0, peakRisk: 0 };
  }

  const spanPct = isIndex ? cfg.indexSpanPct : cfg.stockSpanPct;
  const elmPct = isIndex ? cfg.indexElmPct : cfg.stockElmPct;

  let longPremium = 0;
  let shortPremium = 0;
  const shortCalls: Array<{ qty: number; strike: number; expiry: string }> = [];
  const longCalls: Array<{ qty: number; strike: number; expiry: string }> = [];
  const shortPuts: Array<{ qty: number; strike: number; expiry: string }> = [];
  const longPuts: Array<{ qty: number; strike: number; expiry: string }> = [];

  for (const leg of legs) {
    const qty = leg.lots * leg.lotSize;
    const prem = leg.entryPrice * qty;
    if (leg.action === 'BUY') {
      longPremium += prem;
      if (leg.optionType === 'CE') longCalls.push({ qty, strike: leg.strike, expiry: leg.expiry });
      else longPuts.push({ qty, strike: leg.strike, expiry: leg.expiry });
    } else {
      shortPremium += prem;
      if (leg.optionType === 'CE') shortCalls.push({ qty, strike: leg.strike, expiry: leg.expiry });
      else shortPuts.push({ qty, strike: leg.strike, expiry: leg.expiry });
    }
  }

  // Long-only strategy: capital required is just premium paid
  if (shortCalls.length === 0 && shortPuts.length === 0) {
    return {
      estimated: Math.max(0, longPremium),
      source: 'EST',
      spanApprox: 0,
      exposureApprox: 0,
      hedgeBenefit: 0,
      peakRisk: Math.max(0, longPremium),
    };
  }

  const calcSide = (
    shorts: Array<{ qty: number; strike: number; expiry: string }>,
    longs: Array<{ qty: number; strike: number; expiry: string }>,
    isCall: boolean,
  ): { rawSpan: number; rawElm: number; netReq: number; benefit: number } => {
    const remLongs = longs.map((l) => ({ ...l })).sort((a, b) => (isCall ? a.strike - b.strike : b.strike - a.strike));
    let rawSpan = 0;
    let rawElm = 0;
    let netReq = 0;

    for (const s of shorts) {
      let rem = s.qty;
      const notional = forwardRef * s.qty;
      rawSpan += notional * spanPct;
      rawElm += notional * elmPct;

      for (const l of remLongs) {
        if (rem <= 0) break;
        if (l.qty <= 0) continue;
        const matched = Math.min(rem, l.qty);
        const sameExp = l.expiry === s.expiry;
        if (sameExp) {
          const width = isCall ? Math.max(0, l.strike - s.strike) : Math.max(0, s.strike - l.strike);
          if (width > 0) {
            // Vertical credit/debit hedge: max spread width + small residual exposure buffer
            netReq += matched * width * (1 + cfg.spreadResidualBufferPct);
          } else {
            // Long leg is deeper ITM than short leg -> fully covered
            netReq += forwardRef * matched * cfg.spreadResidualBufferPct * 0.6;
          }
        } else if (l.expiry < s.expiry) {
          // Reverse calendar: hedge expires BEFORE the short — naked tail
          // after near expiry, so no hedge benefit at all.
          netReq += forwardRef * matched * (spanPct + elmPct);
        } else {
          // Calendar/diagonal: hedge discount plus adverse strike width
          // (diagonal width is real risk a pure calendar does not carry).
          const base = forwardRef * matched * (spanPct + elmPct);
          const width = isCall ? Math.max(0, l.strike - s.strike) : Math.max(0, s.strike - l.strike);
          netReq += Math.min(base, base * (1 - cfg.calendarHedgeDiscount) + matched * width);
        }
        rem -= matched;
        l.qty -= matched;
      }

      if (rem > 0) {
        // Naked residual short qty
        netReq += forwardRef * rem * (spanPct + elmPct);
      }
    }

    const gross = rawSpan + rawElm;
    return { rawSpan, rawElm, netReq, benefit: Math.max(0, gross - netReq) };
  };

  const ce = calcSide(shortCalls, longCalls, true);
  const pe = calcSide(shortPuts, longPuts, false);

  // One-side dominant offsetting (for Strangle / Straddle / Iron Condor / Iron Fly)
  const dominantReq = Math.max(ce.netReq, pe.netReq);
  const minorReq = Math.min(ce.netReq, pe.netReq);
  const isBothShort = shortCalls.length > 0 && shortPuts.length > 0;
  const bothSidesOffset = isBothShort ? minorReq * 0.32 : 0; // NSE recognises non-simultaneous breach
  const combinedNet = dominantReq + bothSidesOffset;

  // Net debit paid adds to capital locked up; credit slightly offsets display capital conservatively
  const netCashDebit = Math.max(0, longPremium - shortPremium);
  const estimated = Math.max(netCashDebit, combinedNet);
  const grossTotal = ce.rawSpan + ce.rawElm + pe.rawSpan + pe.rawElm;

  return {
    estimated: Math.round(estimated),
    source: 'EST',
    spanApprox: Math.round(ce.rawSpan + pe.rawSpan),
    exposureApprox: Math.round(ce.rawElm + pe.rawElm),
    hedgeBenefit: Math.round(Math.max(0, grossTotal - estimated)),
    peakRisk: Math.round(estimated),
  };
}

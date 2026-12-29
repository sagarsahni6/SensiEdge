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

function signedQty(leg: StrategyLeg): number {
  return (leg.action === 'BUY' ? 1 : -1) * leg.lots * leg.lotSize;
}

/** Gross intrinsic P&L (INR) if every leg settled at `spot`. */
function intrinsicPnlAt(legs: StrategyLeg[], spot: number): number {
  let total = 0;
  for (const leg of legs) {
    const intrinsic =
      leg.optionType === 'CE' ? Math.max(0, spot - leg.strike) : Math.max(0, leg.strike - spot);
    total += (intrinsic - leg.entryPrice) * signedQty(leg);
  }
  return total;
}

/**
 * Capital/margin estimator, labelled EST unless an exact Builder/manual
 * figure is supplied. Conventions:
 * - Long-only and net-debit defined structures: capital is the premium
 *   paid (max loss), never a width-based span figure.
 * - Net-credit defined structures: width minus credit (structural max
 *   loss) plus the configured residual buffer.
 * - Undefined structures: scenario loss at a +/-(SPAN+ELM) shock plus
 *   any naked tail left after a hedge leg expires (reverse calendar).
 * - Calendars/diagonals: net debit plus adverse strike width; the far
 *   long leg is real cover only while it outlives the short leg.
 * This is an estimate for ROI denominators and display, not an
 * exchange margin file and never a rejection filter.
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
      estimated: cfg.manualOverride, source: 'MANUAL',
      spanApprox: cfg.manualOverride, exposureApprox: 0, hedgeBenefit: 0,
      peakRisk: cfg.manualOverride, label: 'Manual margin override supplied by user.',
    };
  }
  if (builderExactMargin && builderExactMargin > 0) {
    return {
      estimated: builderExactMargin, source: exactSource,
      spanApprox: builderExactMargin, exposureApprox: 0, hedgeBenefit: 0,
      peakRisk: builderExactMargin,
      label: exactSource === 'BUILDER' ? 'Exact margin captured from Sensibull Builder.' : 'Exact margin (V4).',
    };
  }
  if (legs.length === 0) {
    return { estimated: 0, source: 'EST', spanApprox: 0, exposureApprox: 0, hedgeBenefit: 0, peakRisk: 0, label: 'No legs.' };
  }

  const spanPct = isIndex ? cfg.indexSpanPct : cfg.stockSpanPct;
  const elmPct = isIndex ? cfg.indexElmPct : cfg.stockElmPct;
  const fwd = forwardRef > 0 ? forwardRef : Math.max(...legs.map((l) => l.strike));

  let longPremium = 0;
  let shortPremium = 0;
  let hasShort = false;
  for (const leg of legs) {
    const prem = leg.entryPrice * leg.lots * leg.lotSize;
    if (leg.action === 'BUY') longPremium += prem;
    else { shortPremium += prem; hasShort = true; }
  }
  const netDebit = Math.max(0, longPremium - shortPremium);
  const netCredit = Math.max(0, shortPremium - longPremium);

  if (!hasShort) {
    return {
      estimated: Math.round(longPremium), source: 'EST', spanApprox: 0,
      exposureApprox: 0, hedgeBenefit: 0, peakRisk: Math.round(longPremium),
      label: 'Long-only: capital is premium paid.',
    };
  }

  const expiries = [...new Set(legs.map((l) => l.expiry))].sort();
  const singleExpiry = expiries.length === 1;

  // Structural extremes for single-expiry books (exact at strikes/0/tail).
  let structuralMaxLoss: number | null = null;
  let unlimitedLoss = false;
  if (singleExpiry) {
    const netCeQty = legs.filter((l) => l.optionType === 'CE').reduce((s, l) => s + signedQty(l), 0);
    unlimitedLoss = netCeQty < 0;
    const spots = [0, ...legs.map((l) => l.strike), fwd * 1.5, fwd * 2, fwd * 3];
    const minPnl = Math.min(...spots.map((s) => intrinsicPnlAt(legs, s)));
    structuralMaxLoss = unlimitedLoss ? null : Math.max(0, -minPnl);
  } else {
    // A short leg that outlives every same-type long hedge leaves a naked tail.
    for (const exp of expiries) {
      const slope = legs
        .filter((l) => l.expiry >= exp && l.optionType === 'CE')
        .reduce((s, l) => s + signedQty(l), 0);
      if (slope < 0) unlimitedLoss = true;
    }
  }

  // Scenario loss at SPAN+ELM shocks (intrinsic approximation).
  const shock = spanPct + elmPct;
  const scenarioSpots = [fwd * (1 - shock), fwd * (1 - shock / 2), fwd, fwd * (1 + shock / 2), fwd * (1 + shock)];
  const scenarioLoss = Math.max(0, -Math.min(...scenarioSpots.map((s) => intrinsicPnlAt(legs, s))));

  // Naked tail: short quantity not covered by a same-type long leg that
  // expires at or after the short leg.
  let nakedTailReq = 0;
  for (const type of ['CE', 'PE'] as const) {
    const longs = legs
      .filter((l) => l.action === 'BUY' && l.optionType === type)
      .map((l) => ({ qty: l.lots * l.lotSize, expiry: l.expiry, strike: l.strike }));
    for (const short of legs.filter((l) => l.action === 'SELL' && l.optionType === type)) {
      let rem = short.lots * short.lotSize;
      for (const long of longs) {
        if (rem <= 0) break;
        if (long.qty <= 0 || long.expiry < short.expiry) continue;
        const matched = Math.min(rem, long.qty);
        rem -= matched;
        long.qty -= matched;
      }
      if (rem > 0) nakedTailReq += fwd * rem * shock;
    }
  }

  let estimated: number;
  let label: string;
  if (singleExpiry && structuralMaxLoss !== null) {
    if (netDebit > 0 && netCredit === 0) {
      estimated = structuralMaxLoss;
      label = 'Net-debit defined structure: capital is debit paid (structural max loss).';
    } else {
      estimated = structuralMaxLoss * (1 + cfg.spreadResidualBufferPct);
      label = 'Net-credit defined structure: width minus credit plus residual buffer (estimate).';
    }
  } else if (!singleExpiry && !unlimitedLoss) {
    // Calendar/diagonal: debit plus adverse width between short/long strikes,
    // consuming each far long leg's remaining quantity once; include nakedTailReq
    // so reverse put calendars / put ratio calendars never estimate zero margin.
    let adverseWidth = 0;
    for (const type of ['CE', 'PE'] as const) {
      const farLongs = legs
        .filter((l) => l.action === 'BUY' && l.optionType === type)
        .map((l) => ({ expiry: l.expiry, strike: l.strike, remQty: l.lots * l.lotSize }));
      for (const short of legs.filter((l) => l.action === 'SELL' && l.optionType === type)) {
        let shortRem = short.lots * short.lotSize;
        for (const hedge of farLongs) {
          if (shortRem <= 0) break;
          if (hedge.remQty <= 0 || hedge.expiry <= short.expiry) continue;
          const matched = Math.min(shortRem, hedge.remQty);
          const width =
            type === 'CE'
              ? Math.max(0, hedge.strike - short.strike)
              : Math.max(0, short.strike - hedge.strike);
          adverseWidth += width * matched;
          shortRem -= matched;
          hedge.remQty -= matched;
        }
      }
    }
    // Scenario loss already contains the adverse width; adding both
    // would double-count. Capital is the larger of the views (incl. naked tail).
    estimated = Math.max(netDebit + adverseWidth - netCredit, scenarioLoss, netDebit, nakedTailReq);
    label = nakedTailReq > 0
      ? 'Multi-expiry book with uncovered short tail: SPAN+ELM tail estimate applied.'
      : 'Calendar/diagonal capital estimate: net debit plus adverse strike width (far leg valued conservatively).';
  } else {
    estimated = Math.max(netDebit, scenarioLoss, nakedTailReq);
    label = 'Undefined-risk margin estimate: SPAN+ELM scenario loss / naked tail (estimate, not exchange margin).';
  }

  const grossSpan = legs
    .filter((l) => l.action === 'SELL')
    .reduce((s, l) => s + fwd * l.lots * l.lotSize * spanPct, 0);
  const grossElm = legs
    .filter((l) => l.action === 'SELL')
    .reduce((s, l) => s + fwd * l.lots * l.lotSize * elmPct, 0);

  return {
    estimated: Math.round(estimated),
    source: 'EST',
    spanApprox: Math.round(grossSpan),
    exposureApprox: Math.round(grossElm),
    hedgeBenefit: Math.round(Math.max(0, grossSpan + grossElm - estimated)),
    peakRisk: Math.round(estimated),
    label,
  };
}

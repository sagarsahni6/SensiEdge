import type { ExpiryChainData, UnderlyingMarketState } from '../types/market';
import type { BiasDirection, MarketBiasReport, StrategyFamilyId, VolRegime } from '../types/strategy';

function pickClosestDeltaStrike(
  chain: ExpiryChainData,
  side: 'CE' | 'PE',
  targetAbsDelta: number,
): number | null {
  const map = side === 'CE' ? chain.calls : chain.puts;
  let bestIv: number | null = null;
  let bestDiff = Infinity;
  for (const c of Object.values(map)) {
    const d = c.greeks?.delta;
    const iv = c.iv;
    if (d === undefined || iv === null || iv <= 0) continue;
    const diff = Math.abs(Math.abs(d) - targetAbsDelta);
    if (diff < bestDiff) {
      bestDiff = diff;
      bestIv = iv * 100;
    }
  }
  return bestDiff <= 0.12 ? bestIv : null;
}

export function analyzeMarketBias(
  market: UnderlyingMarketState,
  primaryExpiry?: string | null,
): MarketBiasReport {
  const exp =
    primaryExpiry && market.chains[primaryExpiry]
      ? primaryExpiry
      : market.selectedExpiry && market.chains[market.selectedExpiry]
        ? market.selectedExpiry
        : Object.keys(market.chains).sort()[0];
  const chain = exp ? market.chains[exp] : undefined;
  const spot = market.spotPrice?.value ?? chain?.futurePrice ?? 0;

  const callWalls: Array<{ strike: number; oi: number; oiChange: number }> = [];
  const putWalls: Array<{ strike: number; oi: number; oiChange: number }> = [];
  let sumCeOi = 0;
  let sumPeOi = 0;
  let sumCeChg = 0;
  let sumPeChg = 0;

  if (chain) {
    for (const c of Object.values(chain.calls)) {
      sumCeOi += c.oi;
      sumCeChg += c.oiChange;
      if (c.oi > 0) callWalls.push({ strike: c.strike, oi: c.oi, oiChange: c.oiChange });
    }
    for (const p of Object.values(chain.puts)) {
      sumPeOi += p.oi;
      sumPeChg += p.oiChange;
      if (p.oi > 0) putWalls.push({ strike: p.strike, oi: p.oi, oiChange: p.oiChange });
    }
  }

  // Walls are side-constrained: a call wall below spot (or put wall above
  // spot) is not resistance/support and must not be reported as one.
  const sideCallWalls = spot > 0 ? callWalls.filter((w) => w.strike >= spot) : callWalls;
  const sidePutWalls = spot > 0 ? putWalls.filter((w) => w.strike <= spot) : putWalls;
  sideCallWalls.sort((a, b) => b.oi - a.oi);
  sidePutWalls.sort((a, b) => b.oi - a.oi);

  const topCallWalls = sideCallWalls.slice(0, 3);
  const topPutWalls = sidePutWalls.slice(0, 3);
  const callWallStrike = topCallWalls[0]?.strike ?? null;
  const callWallOi = topCallWalls[0]?.oi ?? 0;
  const putWallStrike = topPutWalls[0]?.strike ?? null;
  const putWallOi = topPutWalls[0]?.oi ?? 0;

  const pcr =
    market.metrics.pcr?.value ??
    (sumCeOi > 0 && sumPeOi > 0 ? sumPeOi / sumCeOi : null);
  const maxPain = market.metrics.maxPain?.value ?? null;
  const ivp = market.metrics.ivp?.value ?? null;
  const atmIvPct =
    market.metrics.optionIv?.value ??
    (chain?.atmIv !== null && chain?.atmIv !== undefined ? chain.atmIv * 100 : null);

  let ivSkew25d: number | null = null;
  if (chain) {
    const p25 = pickClosestDeltaStrike(chain, 'PE', 0.25);
    const c25 = pickClosestDeltaStrike(chain, 'CE', 0.25);
    if (p25 !== null && c25 !== null) ivSkew25d = p25 - c25;
  }

  // Score directional lean from multiple independent signals
  let bullPts = 0;
  let bearPts = 0;
  const signals: MarketBiasReport['signals'] = [];

  if (pcr !== null) {
    if (pcr >= 1.2) {
      bullPts += 2;
      signals.push({ label: 'PCR', value: pcr.toFixed(2), lean: 'BULL' });
    } else if (pcr <= 0.72) {
      bearPts += 2;
      signals.push({ label: 'PCR', value: pcr.toFixed(2), lean: 'BEAR' });
    } else {
      signals.push({ label: 'PCR', value: pcr.toFixed(2), lean: 'NEUTRAL' });
    }
  }

  const netCallChg = market.metrics.callOiChange?.value ?? sumCeChg;
  const netPutChg = market.metrics.putOiChange?.value ?? sumPeChg;
  if (netCallChg !== 0 || netPutChg !== 0) {
    if (netPutChg > netCallChg * 1.25 && netPutChg > 0) {
      bullPts += 2;
      signals.push({ label: 'OI Chg Flow', value: 'Put Writing', lean: 'BULL' });
    } else if (netCallChg > netPutChg * 1.25 && netCallChg > 0) {
      bearPts += 2;
      signals.push({ label: 'OI Chg Flow', value: 'Call Writing', lean: 'BEAR' });
    } else {
      signals.push({ label: 'OI Chg Flow', value: 'Balanced', lean: 'NEUTRAL' });
    }
  }

  if (maxPain !== null && spot > 0) {
    const diffPct = ((maxPain - spot) / spot) * 100;
    if (diffPct > 0.6) {
      bullPts += 1;
      signals.push({ label: 'Max Pain Pull', value: `${maxPain} (+${diffPct.toFixed(1)}%)`, lean: 'BULL' });
    } else if (diffPct < -0.6) {
      bearPts += 1;
      signals.push({ label: 'Max Pain Pull', value: `${maxPain} (${diffPct.toFixed(1)}%)`, lean: 'BEAR' });
    } else {
      signals.push({ label: 'Max Pain Pull', value: `${maxPain} (Pinned)`, lean: 'NEUTRAL' });
    }
  }

  const spotChg = market.spotChangePct?.value ?? 0;
  const futOiChg = market.metrics.futOiChange?.value ?? chain?.futureOiChange ?? 0;
  let futuresBuildup: MarketBiasReport['futuresBuildup'] = 'UNKNOWN';
  if (futOiChg !== 0 && spotChg !== 0) {
    if (spotChg > 0 && futOiChg > 0) {
      futuresBuildup = 'LONG_BUILDUP';
      bullPts += 1;
    } else if (spotChg < 0 && futOiChg > 0) {
      futuresBuildup = 'SHORT_BUILDUP';
      bearPts += 1;
    } else if (spotChg > 0 && futOiChg < 0) {
      futuresBuildup = 'SHORT_COVERING';
      bullPts += 0.5;
    } else {
      futuresBuildup = 'LONG_UNWINDING';
      bearPts += 0.5;
    }
    signals.push({
      label: 'Fut Buildup',
      value: futuresBuildup.replace(/_/g, ' '),
      lean:
        futuresBuildup === 'LONG_BUILDUP' || futuresBuildup === 'SHORT_COVERING'
          ? 'BULL'
          : 'BEAR',
    });
  }

  // Volatility regime from IVP
  let volRegime: VolRegime = 'NORMAL_IV';
  if (ivp !== null) {
    if (ivp < 25) volRegime = 'LOW_IV';
    else if (ivp > 65) volRegime = 'HIGH_IV';
    signals.push({
      label: 'IVP Regime',
      value: `${ivp.toFixed(1)} (${volRegime.replace('_', ' ')})`,
      lean: 'VOL',
    });
  }

  if (ivSkew25d !== null) {
    signals.push({
      label: '25Δ Skew',
      value: `${ivSkew25d >= 0 ? '+' : ''}${ivSkew25d.toFixed(1)}% pts`,
      lean: ivSkew25d > 3 ? 'BEAR' : 'NEUTRAL',
    });
  }

  const net = bullPts - bearPts;
  let direction: BiasDirection = 'NEUTRAL';
  if (net >= 2) direction = 'BULLISH';
  else if (net <= -2) direction = 'BEARISH';
  else if (volRegime === 'LOW_IV' && Math.abs(spotChg) > 1.2) direction = 'VOLATILE';

  // Confidence reflects how many independent signals were actually
  // captured and whether they agree; with no signals it is 0, not a floor.
  const signalCount = signals.length;
  const confidence =
    signalCount === 0
      ? 0
      : Math.min(90, Math.round(25 + signalCount * 8 + Math.abs(net) * 8));

  let recommendedFamilies: StrategyFamilyId[];
  if (direction === 'BULLISH') {
    recommendedFamilies =
      volRegime === 'LOW_IV'
        ? ['long_call', 'bull_call_spread', 'call_diagonal', 'call_backspread', 'bull_put_spread']
        : ['bull_put_spread', 'jade_lizard', 'long_call', 'bull_call_spread', 'put_ratio_spread'];
  } else if (direction === 'BEARISH') {
    recommendedFamilies =
      volRegime === 'LOW_IV'
        ? ['long_put', 'bear_put_spread', 'put_diagonal', 'put_backspread', 'bear_call_spread']
        : ['bear_call_spread', 'reverse_jade_lizard', 'long_put', 'bear_put_spread', 'call_ratio_spread'];
  } else if (direction === 'VOLATILE' || volRegime === 'LOW_IV') {
    recommendedFamilies = ['call_calendar', 'put_calendar', 'double_calendar', 'long_strangle', 'long_call_butterfly', 'iron_condor'];
  } else {
    recommendedFamilies = ['iron_condor', 'iron_fly', 'short_strangle', 'broken_wing_butterfly', 'jade_lizard', 'double_calendar'];
  }

  return {
    direction,
    confidence,
    volRegime,
    spot,
    callWallStrike,
    callWallOi,
    putWallStrike,
    putWallOi,
    topCallWalls,
    topPutWalls,
    pcr,
    maxPain,
    ivp,
    atmIvPct,
    ivSkew25d,
    futuresBuildup,
    recommendedFamilies,
    signals,
    caveats: [
      'PCR and Max Pain are open-interest calculations, not directional proof.',
      'Recommended families are regime-fit hints only; no family is blocked by bias.',
    ],
    conflictingSignals:
      bullPts > 0 && bearPts > 0
        ? [`Bullish signals (${bullPts} pts) and bearish signals (${bearPts} pts) are both present.`]
        : [],
    uncertainty: signals.length === 0 ? 'HIGH' : bullPts > 0 && bearPts > 0 ? 'MEDIUM' : 'LOW',
  };
}

import type { IntradaySnapshotRow, UnderlyingMarketState } from '../types/market';
import type { ChargesConfig, MarginConfig, PricingConfig, StrategyLeg } from '../types/strategy';
import { priceBlack76 } from './black76';
import { computeDaysToExpiry, computeYearsToExpiry } from './dte';
import { analyzeStrategy } from './payoff';

export type BlastPhase = 'DORMANT' | 'COILING' | 'PRIMED' | 'TRIGGERED_UP' | 'TRIGGERED_DOWN';
export type BlastDirection = 'UP' | 'DOWN' | 'TWO_SIDED';
export type BlastConfidenceTier = 'LOW' | 'MEDIUM' | 'HIGH';

export interface GexStrikePoint {
  strike: number;
  callGex: number; // INR gamma exposure per 1% move (positive)
  putGex: number; // INR gamma exposure per 1% move (negative)
  netGex: number; // callGex + putGex
  totalGammaOi: number; // OI * Gamma concentration (unsigned magnet score)
}

export interface BlastFactor {
  name: string;
  weightPct: number;
  score: number | null; // 0-100, null = unavailable (excluded, renormalized)
  detail: string;
}

export interface SuggestedBlastPlay {
  name: string;
  family: 'bull_call_spread' | 'bear_put_spread' | 'long_strangle' | 'call_backspread' | 'put_backspread';
  rationale: string;
  legs: StrategyLeg[];
  estDebit: number;
  maxLoss: number | null;
  targetMovePts: number | null;
}

export interface GammaBlastReport {
  underlying: string;
  expiry: string;
  dteDays: number;
  spot: number;
  blastScore: number; // 0-100 heuristic readiness score (not a probability)
  confidenceTier: BlastConfidenceTier;
  dataMode: 'LIVE-SERIES' | 'SNAPSHOT-ONLY';
  phase: BlastPhase;
  direction: BlastDirection;
  zeroGammaLevel: number | null;
  peakGammaStrike: number | null;
  callWallStrike: number | null;
  putWallStrike: number | null;
  triggerLevelUp: number | null;
  triggerLevelDown: number | null;
  projectedMovePts: number | null;
  straddleLtp: number | null;
  netGexTotal: number;
  factors: BlastFactor[];
  suppressionNotes: string[];
  gexByStrike: GexStrikePoint[];
  suggestedBlastPlay: SuggestedBlastPlay | null;
  generatedAt: number;
}

export interface BlastSignalLogRow {
  id?: number;
  underlying: string;
  expiry: string;
  ts: number;
  phase: BlastPhase;
  direction: BlastDirection;
  blastScore: number;
  spotAtSignal: number;
  projectedMovePts: number | null;
  evaluated?: boolean;
  maxFavMovePts?: number;
  hit?: boolean; // true if subsequent spot moved >= 50% of projectedMovePts in signaled direction
}

function clamp(v: number, lo = 0, hi = 100): number {
  return Math.max(lo, Math.min(hi, v));
}

interface GexStrikeInput { strike: number; ceOi: number; peOi: number; ceIv: number; peIv: number }

/**
 * Zero-gamma flip: spot level where TOTAL dealer GEX (repriced at that spot,
 * gamma recomputed per strike) crosses zero. Cumulative-by-strike GEX is a
 * different quantity and must not be used as the flip.
 */
function findZeroGammaFlip(
  inputs: GexStrikeInput[],
  spot: number,
  fwd: number,
  tYears: number,
  rate: number,
  basis: PricingConfig['dayCountBasis'],
): number | null {
  const totalGexAt = (s: number): number => {
    const f = s * (fwd / Math.max(1, spot));
    let total = 0;
    for (const inp of inputs) {
      const gCe = priceBlack76(f, inp.strike, tYears, inp.ceIv, rate, 'CE', basis).gamma;
      const gPe = priceBlack76(f, inp.strike, tYears, inp.peIv, rate, 'PE', basis).gamma;
      total += (inp.ceOi * gCe - inp.peOi * gPe) * s * s * 0.01;
    }
    return total;
  };
  const lo = spot * 0.95;
  const hi = spot * 1.05;
  const steps = 40;
  let prevS = lo;
  let prevV = totalGexAt(lo);
  let best: number | null = null;
  for (let i = 1; i <= steps; i++) {
    const s = lo + ((hi - lo) * i) / steps;
    const v = totalGexAt(s);
    if ((prevV < 0 && v >= 0) || (prevV > 0 && v <= 0)) {
      const frac = Math.abs(prevV) / (Math.abs(prevV) + Math.abs(v) || 1);
      const flip = prevS + frac * (s - prevS);
      if (best === null || Math.abs(flip - spot) < Math.abs(best - spot)) best = flip;
    }
    prevS = s;
    prevV = v;
  }
  return best === null ? null : Math.round(best);
}

/**
 * Multi-factor Gamma Blast / Short-Covering Squeeze Predictor.
 * Combines GEX & Zero-Gamma Flip, DTE/Gamma coil, IndexedDB 5m/15m OI unwinding velocity,
 * wall breakout proximity, volume/OI + IV surge, and intraday range compression,
 * with explicit false-positive suppression filters.
 */
export function predictGammaBlast(
  market: UnderlyingMarketState,
  snapshots: IntradaySnapshotRow[],
  pricing: PricingConfig,
  charges: ChargesConfig,
  margin: MarginConfig,
  opts?: { primaryExpiry?: string | null; nowMs?: number },
): GammaBlastReport | null {
  const nowMs = opts?.nowMs ?? Date.now();
  const exp = opts?.primaryExpiry ?? market.selectedExpiry ?? Object.keys(market.chains).sort()[0];
  const chain = exp ? market.chains[exp] : undefined;
  if (!exp || !chain) return null;

  const spot = market.spotPrice?.value ?? chain.futurePrice;
  const fwd = chain.futurePrice > 0 ? chain.futurePrice : spot;
  if (!spot || spot <= 0) return null;

  const dteDays = Math.max(0, computeDaysToExpiry(exp, nowMs, pricing.dayCountBasis));
  const tYears = Math.max(1e-4, computeYearsToExpiry(exp, nowMs, pricing.dayCountBasis));
  const atmIvAssumed = chain.atmIv == null;
  const atmIv = Math.max(0.05, chain.atmIv ?? 0.14); // labelled assumed when used

  const strikes = Array.from(
    new Set([...Object.keys(chain.calls).map(Number), ...Object.keys(chain.puts).map(Number)]),
  ).sort((a, b) => a - b);

  // 1. Strike-by-strike GEX Profile & Peak Gamma Strike
  const gexByStrike: GexStrikePoint[] = [];
  const gexInputs: GexStrikeInput[] = [];
  let netGexTotal = 0;
  let peakGammaStrike: number | null = null;
  let peakGammaOi = -1;
  let callWallStrike: number | null = null;
  let maxCallOi = -1;
  let putWallStrike: number | null = null;
  let maxPutOi = -1;
  let atmVolOiRatio = 0;
  let sumCallOiChg = 0;
  let sumPutOiChg = 0;
  let sumCallOi = 0;
  let sumPutOi = 0;

  for (const k of strikes) {
    const ce = chain.calls[k];
    const pe = chain.puts[k];
    const ceOi = ce?.oi ?? 0;
    const peOi = pe?.oi ?? 0;
    sumCallOi += ceOi;
    sumPutOi += peOi;
    sumCallOiChg += ce?.oiChange ?? 0;
    sumPutOiChg += pe?.oiChange ?? 0;

    // Walls must be on the breakout side: call wall at/above spot,
    // put wall at/below spot (max OI anywhere gives wrong-side triggers).
    if (k >= spot && ceOi > maxCallOi) {
      maxCallOi = ceOi;
      callWallStrike = k;
    }
    if (k <= spot && peOi > maxPutOi) {
      maxPutOi = peOi;
      putWallStrike = k;
    }

    const ceGamma =
      ce?.greeks?.gamma ??
      priceBlack76(fwd, k, tYears, ce?.iv && ce.iv > 0 ? ce.iv : atmIv, pricing.riskFreeRate, 'CE', pricing.dayCountBasis).gamma;
    const peGamma =
      pe?.greeks?.gamma ??
      priceBlack76(fwd, k, tYears, pe?.iv && pe.iv > 0 ? pe.iv : atmIv, pricing.riskFreeRate, 'PE', pricing.dayCountBasis).gamma;

    // GEX proxy scaled to INR per 1% spot move
    const callGex = ceOi * ceGamma * spot * spot * 0.01;
    const putGex = -(peOi * peGamma * spot * spot * 0.01);
    const netGex = callGex + putGex;
    const totalGammaOi = ceOi * ceGamma + peOi * peGamma;

    gexInputs.push({
      strike: k,
      ceOi,
      peOi,
      ceIv: ce?.iv && ce.iv > 0 ? ce.iv : atmIv,
      peIv: pe?.iv && pe.iv > 0 ? pe.iv : atmIv,
    });
    if (Math.abs(k - spot) / spot <= 0.05) {
      gexByStrike.push({ strike: k, callGex, putGex, netGex, totalGammaOi });
      netGexTotal += netGex;
    }
    if (totalGammaOi > peakGammaOi) {
      peakGammaOi = totalGammaOi;
      peakGammaStrike = k;
    }
    const atmRef = chain.atmStrike || spot;
    if (Math.abs(k - atmRef) / Math.max(1, atmRef) <= 0.01) {
      const rCe = ceOi > 0 ? (ce?.volume ?? 0) / ceOi : 0;
      const rPe = peOi > 0 ? (pe?.volume ?? 0) / peOi : 0;
      atmVolOiRatio = Math.max(atmVolOiRatio, rCe, rPe);
    }
  }

  const zeroGammaLevel = findZeroGammaFlip(gexInputs, spot, fwd, tYears, pricing.riskFreeRate, pricing.dayCountBasis);

  // ATM straddle
  const atmStrike =
    chain.atmStrike > 0
      ? chain.atmStrike
      : strikes.reduce((best, s) => (Math.abs(s - spot) < Math.abs(best - spot) ? s : best), strikes[0] ?? spot);
  const atmCe = chain.calls[atmStrike];
  const atmPe = chain.puts[atmStrike];
  const straddleLtp =
    market.metrics.atmStraddleLtp?.value ??
    (atmCe && atmPe ? atmCe.ltp + atmPe.ltp : null);

  // Factor 1: GEX Concentration & Flip Proximity (20%)
  let gexScore: number | null = null;
  if (zeroGammaLevel !== null) {
    const distFlipPct = (Math.abs(spot - zeroGammaLevel) / spot) * 100;
    if (distFlipPct <= 0.25) gexScore = 95;
    else if (distFlipPct <= 0.6) gexScore = 78;
    else if (distFlipPct <= 1.2) gexScore = 58;
    else gexScore = 40;
  }
  if (gexScore !== null && netGexTotal < 0) {
    gexScore = clamp(gexScore + 12);
  }

  // Factor 2: DTE Compression & ATM Gamma Coil (20%)
  let dteCoilScore = 20;
  if (dteDays <= 0.35) dteCoilScore = 98; // expiry afternoon gamma peak
  else if (dteDays <= 1.1) dteCoilScore = 88;
  else if (dteDays <= 2.5) dteCoilScore = 72;
  else if (dteDays <= 4.5) dteCoilScore = 48;
  else dteCoilScore = 18;
  const straddlePct = straddleLtp ? (straddleLtp / spot) * 100 : null;
  if (straddlePct !== null && straddlePct <= 0.75 && dteDays <= 2) {
    dteCoilScore = clamp(dteCoilScore + 8);
  }

  // Factor 3: Intraday OI Unwinding / Short-Covering Velocity (25%)
  const sortedSnaps = snapshots
    .filter((r) => r.underlying.toUpperCase() === market.underlying.toUpperCase() && Number.isFinite(r.ts))
    .sort((a, b) => a.ts - b.ts);
  const hasSeries =
    sortedSnaps.length >= 3 &&
    sortedSnaps[sortedSnaps.length - 1].ts - sortedSnaps[0].ts >= 10 * 60_000 &&
    nowMs - sortedSnaps[sortedSnaps.length - 1].ts <= 15 * 60_000;
  let unwindScore: number | null = null;
  let upSignal = 0;
  let downSignal = 0;
  let ceUnwindPct = 0;
  let peUnwindPct = 0;
  let pcrDelta = 0;
  let ivDeltaFromLow = 0;
  let rangeCompressionScore: number | null = null;
  let unwindDetail = 'Snapshot only — waiting for 5m/15m series';

  if (hasSeries) {
    const latest = sortedSnaps[sortedSnaps.length - 1];
    const base15 =
      [...sortedSnaps].reverse().find((r) => latest.ts - r.ts >= 10 * 60_000) ?? sortedSnaps[0];
    if (base15.totalCallOi > 0) {
      ceUnwindPct = ((latest.totalCallOi - base15.totalCallOi) / base15.totalCallOi) * 100;
    }
    if (base15.totalPutOi > 0) {
      peUnwindPct = ((latest.totalPutOi - base15.totalPutOi) / base15.totalPutOi) * 100;
    }
    if (latest.pcr !== null && base15.pcr !== null) {
      pcrDelta = latest.pcr - base15.pcr;
    }
    // Check IV ticking up from recent session low (gamma bidding)
    const recentIvs = sortedSnaps.map((r) => r.atmIv).filter((v): v is number => v !== null && v > 0);
    if (recentIvs.length >= 2 && latest.atmIv !== null) {
      ivDeltaFromLow = latest.atmIv - Math.min(...recentIvs);
    }
    // Intraday range compression vs straddle implied move
    const recentSpots = sortedSnaps.slice(-15).map((r) => r.spot);
    const range = Math.max(...recentSpots) - Math.min(...recentSpots);
    if (straddleLtp && straddleLtp > 0) {
      const ratio = range / straddleLtp;
      rangeCompressionScore = ratio <= 0.35 ? 92 : ratio <= 0.65 ? 72 : ratio <= 1.0 ? 50 : 28;
    }

    if (ceUnwindPct < -2 && peUnwindPct > 1) {
      upSignal += 2;
      unwindScore = clamp(72 + Math.abs(ceUnwindPct) * 3.5 + Math.max(0, pcrDelta) * 40);
      unwindDetail = `CE unwinding ${ceUnwindPct.toFixed(1)}% • PE writing +${peUnwindPct.toFixed(1)}%`;
    } else if (peUnwindPct < -2 && ceUnwindPct > 1) {
      downSignal += 2;
      unwindScore = clamp(72 + Math.abs(peUnwindPct) * 3.5 + Math.max(0, -pcrDelta) * 40);
      unwindDetail = `PE unwinding ${peUnwindPct.toFixed(1)}% • CE writing +${ceUnwindPct.toFixed(1)}%`;
    } else {
      unwindDetail = `CE ${ceUnwindPct >= 0 ? '+' : ''}${ceUnwindPct.toFixed(1)}% • PE ${peUnwindPct >= 0 ? '+' : ''}${peUnwindPct.toFixed(1)}%`;
      unwindScore = clamp(42 + Math.max(Math.abs(ceUnwindPct), Math.abs(peUnwindPct)) * 2);
    }
  } else {
    // Use chain intraday oiChange as static proxy
    const ceChgPct = sumCallOi > 0 ? (sumCallOiChg / sumCallOi) * 100 : 0;
    const peChgPct = sumPutOi > 0 ? (sumPutOiChg / sumPutOi) * 100 : 0;
    if (ceChgPct < -3 && peChgPct > 3) {
      upSignal += 1;
      unwindScore = 66;
      unwindDetail = `CE chg ${ceChgPct.toFixed(1)}% vs PE +${peChgPct.toFixed(1)}% (static)`;
    } else if (peChgPct < -3 && ceChgPct > 3) {
      downSignal += 1;
      unwindScore = 66;
      unwindDetail = `PE chg ${peChgPct.toFixed(1)}% vs CE +${ceChgPct.toFixed(1)}% (static)`;
    }
  }

  // Factor 4: Wall Breakout Proximity (15%)
  const distCallPct = callWallStrike ? ((callWallStrike - spot) / spot) * 100 : 99;
  const distPutPct = putWallStrike ? ((spot - putWallStrike) / spot) * 100 : 99;
  let wallScore: number | null = callWallStrike || putWallStrike ? 25 : null;
  if (distCallPct <= 0.15) {
    wallScore = 95;
    upSignal += 1.5;
  } else if (distPutPct <= 0.15) {
    wallScore = 95;
    downSignal += 1.5;
  } else if (Math.min(Math.abs(distCallPct), Math.abs(distPutPct)) <= 0.4) {
    wallScore = 78;
    if (Math.abs(distCallPct) < Math.abs(distPutPct)) upSignal += 0.7;
    else downSignal += 0.7;
  } else if (Math.min(Math.abs(distCallPct), Math.abs(distPutPct)) <= 0.9) {
    wallScore = 54;
  }

  // Factor 5: Volume/OI Ratio & IV Expansion Surge (10%)
  let surgeScore: number | null = sumCallOi > 0 || sumPutOi > 0 ? 30 : null;
  if (atmVolOiRatio >= 3.5) surgeScore = 90;
  else if (atmVolOiRatio >= 2.0) surgeScore = 72;
  else if (atmVolOiRatio >= 1.0) surgeScore = 54;
  if (surgeScore !== null && ivDeltaFromLow >= 0.8) surgeScore = clamp(surgeScore + 18);
  else if (surgeScore !== null && ivDeltaFromLow >= 0.3) surgeScore = clamp(surgeScore + 10);

  // Weighted composite score before false-positive penalties
  const factorParts: Array<{ score: number | null; weight: number }> = [
    { score: gexScore, weight: 0.2 },
    { score: dteCoilScore, weight: 0.2 },
    { score: unwindScore, weight: 0.25 },
    { score: wallScore, weight: 0.15 },
    { score: surgeScore, weight: 0.1 },
    { score: rangeCompressionScore, weight: 0.1 },
  ];
  const availableWeight = factorParts.reduce((sum, f) => sum + (f.score === null ? 0 : f.weight), 0);
  let rawScore = availableWeight > 0
    ? factorParts.reduce((sum, f) => sum + (f.score === null ? 0 : f.score * f.weight), 0) / availableWeight
    : 0;

  // Anti-False-Positive Suppression Filters
  const suppressionNotes: string[] = [];
  if (dteDays > 5) {
    rawScore -= 22;
    suppressionNotes.push(`Far DTE (${dteDays.toFixed(1)}d) — gamma convexity is weak.`);
  }
  if (hasSeries && ceUnwindPct < -4 && peUnwindPct < -4) {
    rawScore -= 18;
    suppressionNotes.push('Two-sided OI unwinding detected (possible theta/event wash, not squeeze).');
  }
  if (atmVolOiRatio < 0.2 && sumCallOi > 0) {
    rawScore -= 10;
    suppressionNotes.push('Low ATM Volume/OI turnover — weak institutional chase.');
  }
  const pcr = market.metrics.pcr?.value ?? (sumCallOi > 0 ? sumPutOi / sumCallOi : null);
  if (pcr !== null && upSignal > downSignal + 0.5 && pcr < 0.6) {
    rawScore -= 8;
    suppressionNotes.push(`PCR (${pcr.toFixed(2)}) conflicts with bullish wall break.`);
  } else if (pcr !== null && downSignal > upSignal + 0.5 && pcr > 1.35) {
    rawScore -= 8;
    suppressionNotes.push(`PCR (${pcr.toFixed(2)}) conflicts with bearish wall break.`);
  }

  const blastScore = Math.round(clamp(rawScore));
  const direction: BlastDirection =
    upSignal >= downSignal + 1 ? 'UP' : downSignal >= upSignal + 1 ? 'DOWN' : 'TWO_SIDED';

  let phase: BlastPhase = 'DORMANT';
  // TRIGGERED requires a live series: snapshot-only data caps at PRIMED.
  if (hasSeries && blastScore >= 76 && direction === 'UP' && distCallPct >= -0.15 && distCallPct <= 0.15) phase = 'TRIGGERED_UP';
  else if (hasSeries && blastScore >= 76 && direction === 'DOWN' && distPutPct >= -0.15 && distPutPct <= 0.15) phase = 'TRIGGERED_DOWN';
  else if (blastScore >= 68) phase = 'PRIMED';
  else if (blastScore >= 50) phase = 'COILING';

  const confidenceTier: BlastConfidenceTier =
    hasSeries && suppressionNotes.length === 0 ? 'HIGH' : hasSeries || blastScore >= 60 ? 'MEDIUM' : 'LOW';

  const projectedMovePts =
    straddleLtp && straddleLtp > 0
      ? Math.round(straddleLtp * (phase.startsWith('TRIGGERED') ? 1.45 : 1.15))
      : null;
  if (projectedMovePts === null) {
    suppressionNotes.push('Projected move unavailable: no ATM straddle captured (not estimated from spot).');
  }
  if (atmIvAssumed) {
    suppressionNotes.push('ATM IV unavailable: assumed IV used for gamma estimates and labelled.');
  }
  suppressionNotes.push('GEX assumes a dealer positioning sign convention; the true dealer book is not observed.');
  suppressionNotes.push('Blast score is a heuristic readiness label, not a probability.');

  // Build auto-linked gamma play using strike spacing adjacent to ATM (not deep-OTM strikes[1]-strikes[0])
  const atmIdx = strikes.indexOf(atmStrike);
  const pickStrike = (offset: number): number | undefined => {
    if (atmIdx >= 0 && strikes[atmIdx + offset] !== undefined) return strikes[atmIdx + offset];
    const localStep =
      atmIdx >= 0 && strikes[atmIdx + 1] !== undefined
        ? strikes[atmIdx + 1] - strikes[atmIdx]
        : atmIdx > 0
          ? strikes[atmIdx] - strikes[atmIdx - 1]
          : strikes.length >= 2
            ? strikes[1] - strikes[0]
            : 50;
    return atmStrike + localStep * offset;
  };
  const pickPlay = (): SuggestedBlastPlay | null => {
    const mkLeg = (k: number, side: 'CE' | 'PE', action: 'BUY' | 'SELL', mult = 1): StrategyLeg | null => {
      const c = side === 'CE' ? chain.calls[k] : chain.puts[k];
      if (!c || c.ltp <= 0) return null;
      return {
        id: `blast-${exp}-${k}-${side}-${action}`,
        underlying: c.underlying,
        expiry: exp,
        expiryLabel: chain.expiryLabel,
        strike: k,
        optionType: side,
        action,
        lots: mult,
        lotSize: c.lotSize,
        entryPrice: c.ltp,
        currentLtp: c.ltp,
        iv: c.iv && c.iv > 0 ? c.iv : atmIv,
        forwardPrice: fwd,
        tradingsymbol: c.tradingsymbol,
        oi: c.oi,
        volume: c.volume,
        isLiquid: c.isLiquid,
        warnings: c.liquidityWarnings,
      };
    };

    if (direction === 'UP') {
      const k2 = pickStrike(2);
      const l1 = mkLeg(atmStrike, 'CE', 'BUY');
      const l2 = k2 !== undefined ? mkLeg(k2, 'CE', 'SELL') : null;
      if (l1 && l2 && k2 !== undefined) {
        const a = analyzeStrategy([l1, l2], spot, fwd, market.isIndex, pricing, charges, margin, { nowMs, atmIvOverride: atmIv, skipGreekCurve: true });
        return {
          name: `Gamma Bull Call ${atmStrike}/${k2}C`,
          family: 'bull_call_spread',
          rationale: `Upside gamma trigger near ${callWallStrike ?? atmStrike}. Defined-risk debit spread controls theta if breakout stalls.`,
          legs: [l1, l2],
          estDebit: Math.abs(Math.min(0, a.netPremium)),
          maxLoss: a.maxLoss,
          targetMovePts: projectedMovePts,
        };
      }
    } else if (direction === 'DOWN') {
      const k2 = pickStrike(-2);
      const l1 = mkLeg(atmStrike, 'PE', 'BUY');
      const l2 = k2 !== undefined ? mkLeg(k2, 'PE', 'SELL') : null;
      if (l1 && l2 && k2 !== undefined) {
        const a = analyzeStrategy([l1, l2], spot, fwd, market.isIndex, pricing, charges, margin, { nowMs, atmIvOverride: atmIv, skipGreekCurve: true });
        return {
          name: `Gamma Bear Put ${atmStrike}/${k2}P`,
          family: 'bear_put_spread',
          rationale: `Downside gamma trigger near ${putWallStrike ?? atmStrike}. Defined-risk debit spread captures short-covering drop.`,
          legs: [l1, l2],
          estDebit: Math.abs(Math.min(0, a.netPremium)),
          maxLoss: a.maxLoss,
          targetMovePts: projectedMovePts,
        };
      }
    }
    const kp = pickStrike(-1);
    const kc = pickStrike(1);
    const lp = kp !== undefined ? mkLeg(kp, 'PE', 'BUY') : null;
    const lc = kc !== undefined ? mkLeg(kc, 'CE', 'BUY') : null;
    if (lp && lc && kp !== undefined && kc !== undefined) {
      const a = analyzeStrategy([lp, lc], spot, fwd, market.isIndex, pricing, charges, margin, { nowMs, atmIvOverride: atmIv, skipGreekCurve: true });
      return {
        name: `Coil Long Strangle ${kp}P/${kc}C`,
        family: 'long_strangle',
        rationale: `Two-sided gamma coil (Score ${blastScore}/100). Long OTM strangle captures explosive break either direction.`,
        legs: [lp, lc],
        estDebit: Math.abs(Math.min(0, a.netPremium)),
        maxLoss: a.maxLoss,
        targetMovePts: projectedMovePts,
      };
    }
    return null;
  };

  const factors: BlastFactor[] = [
    {
      name: 'GEX & Zero-Gamma Flip',
      weightPct: 20,
      score: gexScore === null ? null : Math.round(gexScore),
      detail: zeroGammaLevel ? `Flip ${zeroGammaLevel} • Net GEX ${netGexTotal >= 0 ? '+' : ''}${(netGexTotal / 1e7).toFixed(1)}Cr` : 'No flip in ±5%',
    },
    {
      name: 'DTE / Gamma Coil',
      weightPct: 20,
      score: Math.round(dteCoilScore),
      detail: `DTE ${dteDays.toFixed(2)}d${straddlePct !== null ? ` • Straddle ${straddlePct.toFixed(2)}%` : ''}`,
    },
    {
      name: 'OI Unwinding Velocity',
      weightPct: 25,
      score: unwindScore === null ? null : Math.round(unwindScore),
      detail: unwindDetail,
    },
    {
      name: 'Wall Breakout Proximity',
      weightPct: 15,
      score: wallScore === null ? null : Math.round(wallScore),
      detail: `CW ${callWallStrike ?? '—'} (${distCallPct.toFixed(2)}%) • PW ${putWallStrike ?? '—'} (${distPutPct.toFixed(2)}%)`,
    },
    {
      name: 'Vol/OI & IV Surge',
      weightPct: 10,
      score: surgeScore === null ? null : Math.round(surgeScore),
      detail: `ATM Vol/OI ${atmVolOiRatio.toFixed(2)}x${ivDeltaFromLow > 0 ? ` • IV +${ivDeltaFromLow.toFixed(1)}%` : ''}`,
    },
    {
      name: 'Range Compression',
      weightPct: 10,
      score: rangeCompressionScore === null ? null : Math.round(rangeCompressionScore),
      detail: hasSeries ? 'Measured from recent intraday snapshots' : 'Pending intraday snapshots',
    },
  ];

  return {
    underlying: market.underlying,
    expiry: exp,
    dteDays,
    spot,
    blastScore,
    confidenceTier,
    dataMode: hasSeries ? 'LIVE-SERIES' : 'SNAPSHOT-ONLY',
    phase,
    direction,
    zeroGammaLevel,
    peakGammaStrike,
    callWallStrike,
    putWallStrike,
    triggerLevelUp: callWallStrike ?? (zeroGammaLevel && zeroGammaLevel > spot ? zeroGammaLevel : null),
    triggerLevelDown: putWallStrike ?? (zeroGammaLevel && zeroGammaLevel < spot ? zeroGammaLevel : null),
    projectedMovePts,
    straddleLtp,
    netGexTotal,
    factors,
    suppressionNotes,
    gexByStrike,
    suggestedBlastPlay: phase !== 'DORMANT' ? pickPlay() : null,
    generatedAt: nowMs,
  };
}
